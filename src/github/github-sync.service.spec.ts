import { Logger } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Issue, Repository } from '../common/entities';
import {
  GithubSyncInterruptedError,
  GithubSyncService,
  RawGithubIssue,
} from './github-sync.service';
import { GITHUB_OCTOKIT } from './octokit.provider';

const RATE_LIMIT_HEADERS = {
  'x-ratelimit-limit': '5000',
  'x-ratelimit-remaining': '4999',
  'x-ratelimit-reset': '1234567890',
};

function issuePage(items: Array<Partial<RawGithubIssue>>) {
  return {
    data: items.map((item) => ({
      id: 1,
      number: 1,
      title: 'untitled',
      state: 'open',
      html_url: 'https://github.com/a/b/issues/1',
      updated_at: '2026-01-01T00:00:00Z',
      ...item,
    })),
    headers: RATE_LIMIT_HEADERS,
  };
}

describe('GithubSyncService', () => {
  let service: GithubSyncService;
  let octokit: {
    repos: { get: jest.Mock };
    pulls: { get: jest.Mock };
    issues: { listForRepo: jest.Mock };
    paginate: { iterator: jest.Mock };
  };
  let repositoryRepo: {
    findOne: jest.Mock;
    merge: jest.Mock;
    create: jest.Mock;
    save: jest.Mock;
  };
  let issueRepo: {
    findOne: jest.Mock;
    merge: jest.Mock;
    create: jest.Mock;
    save: jest.Mock;
  };
  let logSpy: jest.SpyInstance;
  let warnSpy: jest.SpyInstance;
  let errorSpy: jest.SpyInstance;

  beforeEach(async () => {
    octokit = {
      repos: { get: jest.fn() },
      pulls: { get: jest.fn() },
      issues: { listForRepo: jest.fn() },
      paginate: { iterator: jest.fn() },
    };
    repositoryRepo = {
      findOne: jest.fn().mockResolvedValue(null),
      merge: jest.fn((existing: object, attrs: Record<string, unknown>) => ({
        ...existing,
        ...attrs,
      })),
      create: jest.fn((attrs: Record<string, unknown>) => ({
        id: 'repo-1',
        ...attrs,
      })),
      save: jest.fn((repo: object) => Promise.resolve(repo)),
    };
    issueRepo = {
      findOne: jest.fn().mockResolvedValue(null),
      merge: jest.fn((existing: object, attrs: Record<string, unknown>) => ({
        ...existing,
        ...attrs,
      })),
      create: jest.fn((attrs: Record<string, unknown>) => ({
        id: `issue-${String(attrs.githubIssueId)}`,
        ...attrs,
      })),
      save: jest.fn((issue: object) => Promise.resolve(issue)),
    };

    logSpy = jest.spyOn(Logger.prototype, 'log').mockImplementation();
    warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        GithubSyncService,
        { provide: GITHUB_OCTOKIT, useValue: octokit },
        { provide: getRepositoryToken(Repository), useValue: repositoryRepo },
        { provide: getRepositoryToken(Issue), useValue: issueRepo },
        { provide: EventEmitter2, useValue: { emit: jest.fn() } },
      ],
    }).compile();

    service = module.get(GithubSyncService);
  });

  afterEach(() => {
    logSpy.mockRestore();
    warnSpy.mockRestore();
    errorSpy.mockRestore();
  });

  describe('syncIssues', () => {
    it('persists one page and skips pull requests', async () => {
      octokit.issues.listForRepo.mockResolvedValue(
        issuePage([
          {
            id: 1,
            number: 1,
            title: 'Issue one',
            updated_at: '2026-01-01T00:00:00Z',
          },
          { id: 2, number: 2, title: 'A PR', pull_request: {} },
        ]),
      );

      const repository = { id: 'repo-1' } as Repository;
      const { saved } = await service.syncIssues(repository, 'acme', 'widgets');

      expect(saved).toHaveLength(1);
      expect(saved.map((i) => i.title)).toEqual(['Issue one']);
      expect(issueRepo.save).toHaveBeenCalledTimes(1);
    });

    it('never persists issues that carry pull_request', async () => {
      octokit.issues.listForRepo.mockResolvedValue(
        issuePage([{ id: 9, number: 9, pull_request: { url: 'x' } }]),
      );

      const { saved } = await service.syncIssues(
        { id: 'repo-1' } as Repository,
        'acme',
        'widgets',
      );
      expect(saved).toHaveLength(0);
      expect(issueRepo.save).not.toHaveBeenCalled();
    });

    it('reports a nextPage when the response Link header says there is more', async () => {
      octokit.issues.listForRepo.mockResolvedValue({
        data: issuePage([{ id: 1, number: 1 }]).data,
        headers: {
          ...RATE_LIMIT_HEADERS,
          link: '<https://api.github.com/...&page=2>; rel="next"',
        },
      });

      const { nextPage } = await service.syncIssues(
        { id: 'repo-1' } as Repository,
        'acme',
        'widgets',
      );
      expect(nextPage).toBe(2);
    });

    it('keeps issues already persisted before a mid-page failure, and reports a resumable error', async () => {
      const rateLimitError = Object.assign(
        new Error('API rate limit exceeded'),
        { status: 429 },
      );

      octokit.issues.listForRepo.mockResolvedValue(
        issuePage([
          { id: 1, number: 1, title: 'Persisted before failure' },
          { id: 2, number: 2, title: 'Never reached' },
        ]),
      );
      // The first upsert succeeds and is durably saved; the second fails
      // partway through the same page, so the whole call is interrupted.
      issueRepo.save
        .mockImplementationOnce((issue: object) => Promise.resolve(issue))
        .mockImplementationOnce(() => Promise.reject(rateLimitError));

      await expect(
        service.syncIssues({ id: 'repo-1' } as Repository, 'acme', 'widgets'),
      ).rejects.toThrow(GithubSyncInterruptedError);

      // The issue upserted before the failure is durably saved, not discarded.
      expect(issueRepo.save).toHaveBeenCalledTimes(2);
      expect(issueRepo.save).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ title: 'Persisted before failure' }),
      );
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining('interrupted'),
      );
    });

    it('the thrown error clearly reports how many issues survived and that re-running is safe', async () => {
      const networkError = new Error('ECONNRESET');
      octokit.issues.listForRepo.mockResolvedValue(
        issuePage([
          { id: 1, number: 1 },
          { id: 2, number: 2 },
          { id: 3, number: 3 },
        ]),
      );
      issueRepo.save
        .mockImplementationOnce((issue: object) => Promise.resolve(issue))
        .mockImplementationOnce((issue: object) => Promise.resolve(issue))
        .mockImplementationOnce(() => Promise.reject(networkError));

      let caught: GithubSyncInterruptedError | undefined;
      try {
        await service.syncIssues(
          { id: 'repo-1' } as Repository,
          'acme',
          'widgets',
        );
      } catch (err) {
        caught = err as GithubSyncInterruptedError;
      }

      expect(caught).toBeInstanceOf(GithubSyncInterruptedError);
      expect(caught?.issuesSyncedBeforeFailure).toBe(2);
      expect(caught?.owner).toBe('acme');
      expect(caught?.repo).toBe('widgets');
      expect(caught?.message).toMatch(/safe to re-run|re-run the sync/i);
    });
  });

  describe('upsertIssueRecord — optimistic concurrency (#24)', () => {
    it('applies a write when there is no existing record', async () => {
      issueRepo.findOne.mockResolvedValue(null);
      const { applied } = await service.upsertIssueRecord('repo-1', {
        id: 1,
        number: 1,
        title: 'New issue',
        state: 'open',
        html_url: 'x',
        updated_at: '2026-01-01T00:00:00Z',
      });
      expect(applied).toBe(true);
      expect(issueRepo.save).toHaveBeenCalled();
    });

    it('rejects a stale write that arrives after a newer one, regardless of call order (sync after webhook)', async () => {
      const newer = new Date('2026-01-05T00:00:00Z');
      issueRepo.findOne.mockResolvedValue({
        id: 'issue-1',
        githubIssueId: '1',
        githubUpdatedAt: newer,
      });

      const { applied } = await service.upsertIssueRecord('repo-1', {
        id: 1,
        number: 1,
        title: 'Stale sync payload',
        state: 'open',
        html_url: 'x',
        updated_at: '2026-01-01T00:00:00Z', // older than `newer`
      });

      expect(applied).toBe(false);
      expect(issueRepo.save).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('Skipping stale write'),
      );
    });

    it('rejects a stale write that arrives after a newer one, regardless of call order (webhook after sync)', async () => {
      const newer = new Date('2026-02-01T00:00:00Z');
      issueRepo.findOne.mockResolvedValue({
        id: 'issue-1',
        githubIssueId: '1',
        githubUpdatedAt: newer,
      });

      const { applied } = await service.upsertIssueRecord('repo-1', {
        id: 1,
        number: 1,
        title: 'Delayed stale webhook retry',
        state: 'open',
        html_url: 'x',
        updated_at: '2026-01-15T00:00:00Z', // older than `newer`
      });

      expect(applied).toBe(false);
      expect(issueRepo.save).not.toHaveBeenCalled();
    });

    it('applies a write that is newer than the stored record', async () => {
      issueRepo.findOne.mockResolvedValue({
        id: 'issue-1',
        githubIssueId: '1',
        githubUpdatedAt: new Date('2026-01-01T00:00:00Z'),
      });

      const { applied } = await service.upsertIssueRecord('repo-1', {
        id: 1,
        number: 1,
        title: 'Fresh update',
        state: 'closed',
        html_url: 'x',
        updated_at: '2026-01-10T00:00:00Z',
      });

      expect(applied).toBe(true);
      expect(issueRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'Fresh update', state: 'closed' }),
      );
    });

    it('recovers gracefully from concurrent insert race (23505) and applies newer data (#376)', async () => {
      // 1st findOne returns null (race condition)
      // save throws unique violation 23505
      // 2nd findOne returns the racer row
      // 2nd save succeeds with merged record
      issueRepo.findOne
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({
          id: 'issue-1',
          githubIssueId: '1',
          githubUpdatedAt: new Date('2026-01-01T00:00:00Z'),
        });

      const uniqueViolationError = new Error('duplicate key value violates unique constraint');
      (uniqueViolationError as unknown as { code: string }).code = '23505';

      issueRepo.save
        .mockRejectedValueOnce(uniqueViolationError)
        .mockResolvedValueOnce({
          id: 'issue-1',
          githubIssueId: '1',
          title: 'Concurrent win',
          state: 'open',
          githubUpdatedAt: new Date('2026-01-10T00:00:00Z'),
        });

      const { applied } = await service.upsertIssueRecord('repo-1', {
        id: 1,
        number: 1,
        title: 'Concurrent win',
        state: 'open',
        html_url: 'x',
        updated_at: '2026-01-10T00:00:00Z',
      });

      expect(applied).toBe(true);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('Concurrent insert detected for issue 1'),
      );
      expect(issueRepo.findOne).toHaveBeenCalledTimes(2);
      expect(issueRepo.save).toHaveBeenCalledTimes(2);
    });

    it('recovers from concurrent insert race and skips write if racer row is newer (#376)', async () => {
      // 1st findOne returns null
      // save throws unique violation 23505
      // 2nd findOne returns a row fresher than our payload -> applied: false
      issueRepo.findOne
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({
          id: 'issue-1',
          githubIssueId: '1',
          githubUpdatedAt: new Date('2026-01-15T00:00:00Z'),
        });

      const uniqueViolationError = new Error('duplicate key value violates unique constraint');
      (uniqueViolationError as unknown as { code: string }).code = '23505';

      issueRepo.save.mockRejectedValueOnce(uniqueViolationError);

      const { applied } = await service.upsertIssueRecord('repo-1', {
        id: 1,
        number: 1,
        title: 'Stale concurrent payload',
        state: 'open',
        html_url: 'x',
        updated_at: '2026-01-10T00:00:00Z', // older than racer's Jan 15
      });

      expect(applied).toBe(false);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('Concurrent insert detected for issue 1'),
      );
      expect(issueRepo.findOne).toHaveBeenCalledTimes(2);
      expect(issueRepo.save).toHaveBeenCalledTimes(1); // not called again
    });
  });

  describe('syncRepository — rate-limit budget logging (#24, #62)', () => {
    it('logs rate-limit status from response headers before and after a sync', async () => {
      octokit.repos.get.mockResolvedValue({
        data: {
          id: 42,
          owner: { login: 'acme' },
          name: 'widgets',
          full_name: 'acme/widgets',
          default_branch: 'main',
          private: false,
        },
        headers: RATE_LIMIT_HEADERS,
      });
      octokit.issues.listForRepo.mockResolvedValue(issuePage([]));

      await service.syncRepository('acme', 'widgets');

      const rateLimitLogs = (logSpy.mock.calls as unknown[][])
        .map((call) => String(call[0]))
        .filter((msg) => msg.includes('rate-limit'));
      expect(rateLimitLogs.some((m) => m.includes('before'))).toBe(true);
      expect(rateLimitLogs.some((m) => m.includes('after'))).toBe(true);
    });

    it('still syncs successfully when response headers lack rate-limit fields', async () => {
      octokit.repos.get.mockResolvedValue({
        data: {
          id: 42,
          owner: { login: 'acme' },
          name: 'widgets',
          full_name: 'acme/widgets',
          default_branch: 'main',
          private: false,
        },
        headers: {},
      });
      octokit.issues.listForRepo.mockResolvedValue(issuePage([]));

      await expect(
        service.syncRepository('acme', 'widgets'),
      ).resolves.toBeDefined();
    });
  });

  describe('syncRepository — paginated continuation avoids a redundant repos.get() (#314)', () => {
    const PERSISTED_REPO = {
      id: 'repo-1',
      githubRepoId: '42',
      owner: 'acme',
      name: 'widgets',
      fullName: 'acme/widgets',
    } as unknown as Repository;

    it('reuses the persisted repository row and skips repos.get() on page > 1', async () => {
      repositoryRepo.findOne.mockResolvedValue(PERSISTED_REPO);
      octokit.issues.listForRepo.mockResolvedValue(issuePage([]));

      const result = await service.syncRepository('acme', 'widgets', 2);

      expect(octokit.repos.get).not.toHaveBeenCalled();
      expect(repositoryRepo.save).not.toHaveBeenCalled();
      expect(octokit.issues.listForRepo).toHaveBeenCalledWith(
        expect.objectContaining({ owner: 'acme', repo: 'widgets', page: 2 }),
      );
      expect(result.repository).toBe(PERSISTED_REPO);
    });

    it('still syncs and reports synced/nextPage on a continuation page', async () => {
      repositoryRepo.findOne.mockResolvedValue(PERSISTED_REPO);
      octokit.issues.listForRepo.mockResolvedValue(
        issuePage([{ id: 2, number: 2, title: 'Issue two' }]),
      );

      const result = await service.syncRepository('acme', 'widgets', 3);

      expect(result.synced).toBe(1);
      expect(issueRepo.save).toHaveBeenCalledTimes(1);
    });

    it('falls back to repos.get() on a continuation page for an untracked repository', async () => {
      repositoryRepo.findOne.mockResolvedValue(null);
      octokit.repos.get.mockResolvedValue({
        data: {
          id: 42,
          owner: { login: 'acme' },
          name: 'widgets',
          full_name: 'acme/widgets',
          default_branch: 'main',
          private: false,
        },
        headers: RATE_LIMIT_HEADERS,
      });
      octokit.issues.listForRepo.mockResolvedValue(issuePage([]));

      await service.syncRepository('acme', 'widgets', 2);

      expect(octokit.repos.get).toHaveBeenCalledWith({
        owner: 'acme',
        repo: 'widgets',
      });
      expect(repositoryRepo.create).toHaveBeenCalled();
    });

    it('still refreshes repository metadata on page 1 even when the row exists', async () => {
      repositoryRepo.findOne.mockResolvedValue(PERSISTED_REPO);
      octokit.repos.get.mockResolvedValue({
        data: {
          id: 42,
          owner: { login: 'acme' },
          name: 'widgets',
          full_name: 'acme/widgets',
          description: 'Widgets',
          default_branch: 'main',
          private: false,
          stargazers_count: 12,
        },
        headers: RATE_LIMIT_HEADERS,
      });
      octokit.issues.listForRepo.mockResolvedValue(issuePage([]));

      await service.syncRepository('acme', 'widgets', 1);

      expect(octokit.repos.get).toHaveBeenCalledWith({
        owner: 'acme',
        repo: 'widgets',
      });
      expect(repositoryRepo.merge).toHaveBeenCalledWith(
        PERSISTED_REPO,
        expect.objectContaining({ stargazersCount: 12, description: 'Widgets' }),
      );
    });

    it('updates owner and name via githubRepoId when a repository is renamed (#956)', async () => {
      const renamedRepo = {
        ...PERSISTED_REPO,
        owner: 'acme-new',
        name: 'widgets-v2',
        fullName: 'acme-new/widgets-v2',
      };
      repositoryRepo.findOne.mockResolvedValue({ ...PERSISTED_REPO });
      octokit.repos.get.mockResolvedValue({
        data: {
          id: 42,
          owner: { login: 'acme-new' },
          name: 'widgets-v2',
          full_name: 'acme-new/widgets-v2',
          description: 'Widgets',
          default_branch: 'main',
          private: false,
          stargazers_count: 15,
        },
        headers: RATE_LIMIT_HEADERS,
      });
      repositoryRepo.merge.mockReturnValue(renamedRepo);
      repositoryRepo.save.mockResolvedValue(renamedRepo);
      octokit.issues.listForRepo.mockResolvedValue(issuePage([]));

      await service.syncRepository('acme', 'widgets', 1);

      expect(repositoryRepo.findOne).toHaveBeenCalledWith({
        where: { githubRepoId: '42' },
      });
      expect(octokit.issues.listForRepo).toHaveBeenCalledWith(
        expect.objectContaining({
          owner: 'acme-new',
          repo: 'widgets-v2',
        }),
      );
    });
  });
});
