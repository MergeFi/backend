import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { InjectRepository } from '@nestjs/typeorm';
import { ConfigService } from '@nestjs/config';
import { Request } from 'express';
import { Repository } from 'typeorm';
import { Octokit } from '@octokit/rest';
import { Repository as RepositoryEntity } from '../../common/entities';
import { User } from '../../common/entities';
import { GithubAccount } from '../../common/entities/github-account.entity';
import { UserRole } from '../../common/enums';
import { REPO_SCOPED_SYNC_KEY } from '../decorators/repo-scoped-sync.decorator';
import { AppConfig } from '../../config/configuration';

interface AuthenticatedRequest extends Request<{
  owner?: string;
  repo?: string;
}> {
  user?: { userId: string };
  /** Set when the guard allows a first claim; the sync handler records it (#776). */
  repoClaim?: { repositoryId: string; userId: string };
}

/**
 * Per-repository authorization for maintainer-only sync routes (#312).
 *
 * `RolesGuard` answers "is this user a maintainer?" and nothing about *which*
 * repositories they may act on, so a single MAINTAINER could sync any public
 * GitHub repository and spend the shared Octokit token's rate-limit budget on
 * repos this platform has no relationship with.
 *
 * `Repository.maintainerId` exists for exactly this scoping but was never read.
 * This guard enforces it:
 *
 *  - the repository is already tracked **and** names a maintainer → only that
 *    maintainer may sync it;
 *  - the repository is tracked but has no maintainer recorded → any maintainer
 *    may sync it (unchanged behaviour, and it lets the first claimant take it);
 *  - the repository is not tracked at all → a first-time sync is allowed only
 *    for a maintainer listed in the configured allowlist
 *    (`GITHUB_SYNC_ALLOWED_REPOS`, exact `owner/repo` entries), so an
 *    untracked repo cannot be introduced at will.
 */
@Injectable()
export class RepoScopeGuard implements CanActivate {
  /** Definitive GitHub push/admin answers, keyed by user and repository (#985). */
  private static readonly WRITE_CACHE_TTL_MS = 5 * 60_000;
  private static readonly WRITE_CACHE_MAX = 5_000;
  private readonly writeCache = new Map<
    string,
    { allowed: boolean; expiresAt: number }
  >();

  constructor(
    private readonly reflector: Reflector,
    @InjectRepository(User) private readonly userRepo: Repository<User>,
    @InjectRepository(RepositoryEntity)
    private readonly repositoryRepo: Repository<RepositoryEntity>,
    private readonly configService: ConfigService<AppConfig, true>,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const required = this.reflector.getAllAndOverride<boolean>(
      REPO_SCOPED_SYNC_KEY,
      [context.getHandler(), context.getClass()],
    );
    if (!required) return true;

    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    if (!request.user?.userId) {
      throw new ForbiddenException('Authentication is required');
    }

    const owner = request.params?.owner;
    const repo = request.params?.repo;
    if (!owner || !repo) {
      throw new NotFoundException('Repository owner and name are required');
    }
    const fullName = `${owner}/${repo}`;

    const user = await this.userRepo.findOne({
      where: { id: request.user.userId },
      select: { id: true, roles: true },
    });
    if (!user)
      throw new ForbiddenException('Authenticated user no longer exists');
    if (!user.roles.includes(UserRole.MAINTAINER)) {
      throw new ForbiddenException('Maintainer role required');
    }

    const tracked = await this.repositoryRepo.findOne({
      where: { fullName },
      select: { id: true, maintainerId: true },
    });

    // Untracked repository: only the allowlist may introduce a new one.
    if (!tracked) {
      if (this.isAllowlisted(fullName)) return true;
      throw new ForbiddenException(
        `First-time sync of ${fullName} is not permitted. ` +
          `Add it to GITHUB_SYNC_ALLOWED_REPOS or assign its maintainer first.`,
      );
    }

    // Tracked with an owner: that maintainer only.
    if (tracked.maintainerId) {
      if (tracked.maintainerId === user.id) return true;
      throw new ForbiddenException(
        `${fullName} is assigned to another maintainer`,
      );
    }

    // Tracked with no maintainer yet: the caller may claim it only if GitHub
    // confirms push or admin rights on the repository (#775). The guard only
    // decides. The claim is recorded by the sync handler after a successful
    // sync (#776), never from inside canActivate.
    const canWrite = await this.githubCanWrite(user.id, owner, repo);
    if (!canWrite) {
      throw new ForbiddenException(
        `You need push access to ${fullName} on GitHub to claim it`,
      );
    }
    request.repoClaim = { repositoryId: tracked.id, userId: user.id };
    return true;
  }

  /**
   * Asks GitHub, with the caller's own OAuth token, whether they can push to
   * the repository. Definitive answers are cached per user and repository for
   * five minutes, so a burst of requests costs one GitHub call (#985). A
   * revoked grant can therefore stay allowed for up to that window. Failures
   * are denials and are not cached, so a transient error is never remembered.
   */
  private async githubCanWrite(
    userId: string,
    owner: string,
    repo: string,
  ): Promise<boolean> {
    const key = `${userId}:${owner}/${repo}`.toLowerCase();
    const cached = this.writeCache.get(key);
    if (cached && cached.expiresAt > Date.now()) return cached.allowed;

    const account = await this.userRepo.manager
      .getRepository(GithubAccount)
      .createQueryBuilder('account')
      .addSelect('account.accessToken')
      .where('account.userId = :userId', { userId })
      .getOne();
    if (!account?.accessToken) return false;

    let allowed: boolean;
    try {
      const octokit = new Octokit({ auth: account.accessToken });
      const { data } = await octokit.repos.get({ owner, repo });
      allowed = Boolean(data.permissions?.push || data.permissions?.admin);
    } catch {
      return false;
    }
    this.rememberWriteAccess(key, allowed);
    return allowed;
  }

  private rememberWriteAccess(key: string, allowed: boolean): void {
    if (this.writeCache.size >= RepoScopeGuard.WRITE_CACHE_MAX) {
      const oldest = this.writeCache.keys().next().value;
      if (oldest !== undefined) this.writeCache.delete(oldest);
    }
    this.writeCache.set(key, {
      allowed,
      expiresAt: Date.now() + RepoScopeGuard.WRITE_CACHE_TTL_MS,
    });
  }

  /** Exact `owner/repo` entries from `GITHUB_SYNC_ALLOWED_REPOS`. */
  private isAllowlisted(fullName: string): boolean {
    const raw = this.configService.get('github', {
      infer: true,
    }).syncAllowedRepos;
    if (!raw) return false;
    return raw
      .split(',')
      .map((entry) => entry.trim().toLowerCase())
      .filter(Boolean)
      .includes(fullName.toLowerCase());
  }
}
