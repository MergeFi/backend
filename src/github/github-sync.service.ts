import {
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { InjectRepository } from '@nestjs/typeorm';
import { Octokit } from '@octokit/rest';
import {
  FindOptionsRelations,
  Repository as TypeOrmRepository,
} from 'typeorm';
import { ANALYTICS_PLATFORM_INVALIDATE_EVENT } from '../analytics/analytics.events';
import { Issue, Repository } from '../common/entities';
import { IssueState } from '../common/enums';
import { GITHUB_OCTOKIT } from './octokit.provider';

const MAINTENANCE_LABELS = ['maintenance', 'dependencies', 'chore', 'docs'];

/**
 * Shape shared by a REST `issues.listForRepo` item and an `issues` webhook
 * payload's `issue` object — both are GitHub's Issue resource, so the same
 * guarded upsert (see upsertIssueRecord) can accept either directly.
 */
export interface RawGithubIssue {
  id: number | string;
  number: number;
  title: string;
  body?: string | null;
  state: string;
  labels?: Array<string | { name?: string | null }>;
  html_url: string;
  user?: { login?: string | null } | null;
  closed_at?: string | null;
  updated_at: string;
  pull_request?: unknown;
}

/**
 * Thrown when a sync is interrupted (e.g. rate-limit retries exhausted,
 * or a non-retryable error) partway through. Distinct from a generic Error
 * so callers/monitoring can tell "some issues may be missing, re-run this"
 * apart from a silent partial success — see #24. Re-running syncRepository/
 * syncIssues is always safe: every issue already persisted is skipped or
 * refreshed idempotently by upsertIssueRecord, so no work is duplicated and
 * no permanent gap is left by resuming.
 */
export class GithubSyncInterruptedError extends Error {
  constructor(
    public readonly owner: string,
    public readonly repo: string,
    public readonly issuesSyncedBeforeFailure: number,
    public readonly cause: Error,
  ) {
    super(
      `GitHub sync for ${owner}/${repo} was interrupted after persisting ` +
        `${issuesSyncedBeforeFailure} issue(s): ${cause.message}. ` +
        `Already-synced issues are safe; re-run the sync to resume — ` +
        `upserts are idempotent so no work will be duplicated.`,
    );
    this.name = 'GithubSyncInterruptedError';
  }
}

/**
 * Imports repositories, issues, and PR metadata from the GitHub REST API via
 * Octokit. Uses a static GITHUB_API_TOKEN for now (personal access token or
 * GitHub App installation token).
 *
 * The Octokit client (injected via GITHUB_OCTOKIT, see octokit.provider.ts)
 * is configured with retry + throttling plugins so primary/secondary rate
 * limits and transient 5xx/network errors back off and retry automatically
 * up to a hard ceiling, rather than throwing straight into syncIssues.
 *
 * TODO: move to a GitHub App installation-token flow (one token per
 * installation, refreshed automatically) instead of a single static token so
 * multiple orgs can be synced with least-privilege scopes.
 */
@Injectable()
export class GithubSyncService {
  private readonly logger = new Logger(GithubSyncService.name);

  constructor(
    @Inject(GITHUB_OCTOKIT) private readonly octokit: Octokit,
    @InjectRepository(Repository)
    private readonly repositoryRepo: TypeOrmRepository<Repository>,
    @InjectRepository(Issue)
    private readonly issueRepo: TypeOrmRepository<Issue>,
    @Optional() private readonly eventEmitter?: EventEmitter2,
  ) {}

  /**
   * Syncs one page of a repository's issues.
   *
   * Since the pagination cap (#129) each call handles exactly one page, so a
   * caller walking a 1,000-issue repo makes 10 sequential calls. Page 1 (and
   * any call for a repository we have no row for yet) fetches the repository
   * metadata from GitHub and upserts it; continuation pages reuse the
   * already-persisted `Repository` row instead, because the metadata
   * (stargazers, description, default branch) does not meaningfully change
   * between two calls made seconds apart (#314). Re-fetching it on every
   * continuation page doubled GitHub API usage — precisely in the large-repo
   * case the pagination cap exists to keep affordable.
   */
  /**
   * Records `userId` as the maintainer of a repository that has none (#776).
   * Conditional on maintainerId still being null, so a concurrent claim cannot
   * overwrite an earlier one.
   */
  async claimRepository(repositoryId: string, userId: string): Promise<void> {
    await this.repositoryRepo
      .createQueryBuilder()
      .update()
      .set({ maintainerId: userId })
      .where('id = :repositoryId AND "maintainerId" IS NULL', { repositoryId })
      .execute();
  }

  async syncRepository(
    owner: string,
    repo: string,
    page = 1,
    githubRepoId?: string,
  ): Promise<{ repository: Repository; synced: number; nextPage?: number }> {
    if (page > 1) {
      const existing = githubRepoId
        ? await this.repositoryRepo.findOne({ where: { githubRepoId } })
        : await this.repositoryRepo.findOne({
            where: { owner, name: repo },
          });
      if (existing) {
        this.logger.log(
          `Continuing sync of ${existing.owner}/${existing.name} at page ${page} from the ` +
            `persisted repository record (skipping the repos.get() refresh)`,
        );
        const result = await this.syncIssues(
          existing,
          existing.owner,
          existing.name,
          page,
        );
        return {
          repository: existing,
          synced: result.saved.length,
          nextPage: result.nextPage,
        };
      }
    }

    const repoResponse = await this.octokit.repos.get({ owner, repo });
    this.logRateLimitFromHeaders(
      `before ${owner}/${repo}`,
      repoResponse.headers,
    );

    const { data: repoData } = repoResponse;

    let repository = await this.repositoryRepo.findOne({
      where: { githubRepoId: String(repoData.id) },
    });
    const isNewRepository = !repository;

    if (
      repository &&
      (repository.owner !== repoData.owner.login ||
        repository.name !== repoData.name)
    ) {
      this.logger.log(
        `Detected renamed repository ${repository.owner}/${repository.name} -> ${repoData.owner.login}/${repoData.name} (githubRepoId=${repoData.id})`,
      );
    }

    const attrs = {
      githubRepoId: String(repoData.id),
      owner: repoData.owner.login,
      name: repoData.name,
      fullName: repoData.full_name,
      description: repoData.description ?? null,
      defaultBranch: repoData.default_branch,
      private: repoData.private,
      primaryLanguage: repoData.language ?? null,
      stargazersCount: repoData.stargazers_count ?? 0,
      lastSyncedAt: new Date(),
    };

    repository = repository
      ? this.repositoryRepo.merge(repository, attrs)
      : this.repositoryRepo.create(attrs);
    repository = await this.repositoryRepo.save(repository);
    if (isNewRepository) {
      this.eventEmitter?.emit(ANALYTICS_PLATFORM_INVALIDATE_EVENT);
    }

    const result = await this.syncIssues(
      repository,
      repository.owner,
      repository.name,
      page,
    );
    return {
      repository,
      synced: result.saved.length,
      nextPage: result.nextPage,
    };
  }

  /**
   * Pages through a repo's issues, persisting each page as soon as it's
   * fetched (rather than collecting the whole paginated result first) so a
   * rate-limit/network failure on a later page doesn't discard the issues
   * already fetched — those stay durably saved, and re-running the sync
   * resumes via the idempotent upsert below rather than starting over.
   *
   * When the repository has been synced before, only issues updated since
   * `lastSyncedAt` are requested, using GitHub's own `since` filter (#315).
   * Without it every periodic re-sync re-downloaded the repository's entire
   * issue history — thousands of already-current issues — purely to discover
   * none of them had changed, paying full pagination and rate-limit cost each
   * time.
   *
   * `since` is only applied to page 1, since the filter shifts the result set
   * and paginating past the first page would re-introduce the same full
   * history walk it is meant to avoid.
   *
   * To force a full re-read of everything (for example after `MAINTENANCE_LABELS`
   * changes, which alter `isMaintenanceType` on already-stored issues and so
   * cannot be picked up by an incremental window), clear the repository's
   * `lastSyncedAt` first — the next sync then runs unfiltered.
   */
  async syncIssues(
    repository: Repository,
    owner: string,
    repo: string,
    page = 1,
  ): Promise<{ saved: Issue[]; nextPage?: number }> {
    const saved: Issue[] = [];

    // An unparseable/absent timestamp must not silently disable the incremental
    // filter, so only a real Date narrows the request.
    const since =
      page === 1 && repository.lastSyncedAt instanceof Date
        ? repository.lastSyncedAt.toISOString()
        : undefined;

    if (since) {
      this.logger.log(
        `Incremental issue sync for ${owner}/${repo}: only issues updated since ${since}`,
      );
    }

    try {
      const response = await this.octokit.issues.listForRepo({
        owner,
        repo,
        state: 'all',
        per_page: 100,
        page,
        ...(since ? { since } : {}),
      });

      for (const raw of response.data as RawGithubIssue[]) {
        // Octokit returns PRs in the issues list too; skip those.
        if (raw.pull_request) continue;

        const { issue, applied } = await this.upsertIssueRecord(
          repository.id,
          raw,
        );
        if (applied) saved.push(issue);
      }
      this.logRateLimitFromHeaders(
        `after ${owner}/${repo} (page ${page})`,
        response.headers,
      );

      const hasNextPage = response.headers.link?.includes('rel="next"');

      this.logger.log(
        `Synced ${saved.length} issues for ${owner}/${repo} (page ${page})`,
      );
      return { saved, nextPage: hasNextPage ? page + 1 : undefined };
    } catch (err) {
      const cause = err as Error;
      this.logger.error(
        `GitHub sync interrupted for ${owner}/${repo} at page ${page} ` +
          `/ ${saved.length} issue(s) persisted: ${cause.message}`,
      );
      throw new GithubSyncInterruptedError(owner, repo, saved.length, cause);
    }
  }

  /**
   * Upserts a single issue, guarded by GitHub's own `updated_at`: if the
   * locally stored issue's `githubUpdatedAt` is already newer than the
   * incoming data, the write is skipped (`applied: false`) rather than
   * overwriting fresher data with stale data. Called by syncIssues for every
   * page fetched from the REST API, and by GithubWebhooksService for
   * `issues` webhook events — both write paths go through the same guard,
   * so whichever one has the freshest GitHub-side timestamp always wins
   * regardless of which one happens to run, or commit, second (#24).
   */
  async upsertIssueRecord(
    repositoryId: string,
    raw: RawGithubIssue,
  ): Promise<{ issue: Issue; applied: boolean }> {
    const githubIssueId = String(raw.id);
    const incomingUpdatedAt = new Date(raw.updated_at);

    const existing = await this.findIssueByGithubIdOrNull(githubIssueId);

    if (
      existing?.githubUpdatedAt &&
      existing.githubUpdatedAt.getTime() > incomingUpdatedAt.getTime()
    ) {
      this.logger.warn(
        `Skipping stale write for issue ${githubIssueId} (#${raw.number}): ` +
          `incoming updated_at ${raw.updated_at} is older than the stored ` +
          `${existing.githubUpdatedAt.toISOString()}`,
      );
      return { issue: existing, applied: false };
    }

    const labels = (raw.labels ?? []).map((l) =>
      typeof l === 'string' ? l : (l.name ?? ''),
    );
    const attrs = {
      repositoryId,
      githubIssueId,
      number: raw.number,
      title: raw.title,
      body: raw.body ?? null,
      state: raw.state as IssueState,
      labels,
      githubUrl: raw.html_url,
      authorLogin: raw.user?.login ?? null,
      isMaintenanceType: labels.some((l) =>
        MAINTENANCE_LABELS.includes(l.toLowerCase()),
      ),
      closedAt: raw.closed_at ? new Date(raw.closed_at) : null,
      githubUpdatedAt: incomingUpdatedAt,
    };

    const issue = existing
      ? this.issueRepo.merge(existing, attrs)
      : this.issueRepo.create(attrs);

    try {
      return { issue: await this.issueRepo.save(issue), applied: true };
    } catch (err: unknown) {
      const dbErr = err as { code?: string; message?: string };
      const isUniqueViolation =
        dbErr?.code === '23505' ||
        (typeof dbErr?.message === 'string' &&
          dbErr.message.toLowerCase().includes('unique constraint'));

      if (isUniqueViolation) {
        this.logger.warn(
          Concurrent insert detected for issue  (#);  +
            
e-fetching existing record to resolve race,
        );
        const reFetched = await this.issueRepo.findOne({
          where: { githubIssueId },
        });
        if (
          reFetched?.githubUpdatedAt &&
          reFetched.githubUpdatedAt.getTime() > incomingUpdatedAt.getTime()
        ) {
          return { issue: reFetched, applied: false };
        }
        if (reFetched) {
          const merged = this.issueRepo.merge(reFetched, attrs);
          return { issue: await this.issueRepo.save(merged), applied: true };
        }
      }
      throw err;
    }
  }

  async findRepositoryByGithubId(
    githubRepoId: string,
  ): Promise<Repository | null> {
    return this.repositoryRepo.findOne({ where: { githubRepoId } });
  }

  /** Fetches a single PR's merge status directly from the API (used by webhook fallback verification). */
  async getPullRequest(owner: string, repo: string, pullNumber: number) {
    const { data } = await this.octokit.pulls.get({
      owner,
      repo,
      pull_number: pullNumber,
    });
    return data;
  }

  /**
   * Looks up a tracked issue by its GitHub issue id, or null when it isn't
   * tracked yet. This is the read path shared by {@link findIssueByGithubId}
   * and the sync's own upsert, so an issue is never resolved by two different
   * queries (#311).
   */
  async findIssueByGithubIdOrNull(
    githubIssueId: string,
  ): Promise<Issue | null> {
    return this.issueRepo.findOne({ where: { githubIssueId } });
  }

  /**
   * Same lookup for callers that treat an untracked issue as an error rather
   * than as "not seen yet" (#311).
   */
  async findIssueByGithubId(githubIssueId: string): Promise<Issue> {
    const issue = await this.findIssueByGithubIdOrNull(githubIssueId);
    if (!issue)
      throw new NotFoundException(`Issue ${githubIssueId} not tracked`);
    return issue;
  }

  /**
   * Resolves an issue by the repository it belongs to and its in-repo number —
   * the lookup a linked issue in a pull_request body needs, where only the
   * number and the owning repository are known (#311). `relations` lets a
   * caller pull in what it needs alongside (the webhook path loads `bounty`).
   */
  async findIssueByRepoAndNumber(
    repositoryId: string,
    number: number,
    relations?: FindOptionsRelations<Issue>,
  ): Promise<Issue | null> {
    return this.issueRepo.findOne({
      where: { repositoryId, number },
      ...(relations ? { relations } : {}),
    });
  }

  /**
   * Logs remaining/limit for the core REST rate-limit budget from the
   * response headers of an already-made API call (#24, #62). Reads the
   * x-ratelimit-* headers that GitHub includes on every REST response
   * instead of issuing a dedicated rateLimit.get() request, which would
   * itself consume quota and accelerate the very exhaustion being monitored.
   */
  private logRateLimitFromHeaders(
    label: string,
    headers: Record<string, unknown>,
  ): void {
    const remaining = headers['x-ratelimit-remaining'];
    const limit = headers['x-ratelimit-limit'];
    const reset = headers['x-ratelimit-reset'];
    if (remaining != null && limit != null && reset != null) {
      const remainingText =
        typeof remaining === 'string' || typeof remaining === 'number'
          ? String(remaining)
          : 'unknown';
      const limitText =
        typeof limit === 'string' || typeof limit === 'number'
          ? String(limit)
          : 'unknown';
      this.logger.log(
        `[rate-limit ${label}] core: ${remainingText}/${limitText} remaining, ` +
          `resets at ${new Date(Number(reset) * 1000).toISOString()}`,
      );
    }
  }
}
