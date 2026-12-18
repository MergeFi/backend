import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OnEvent } from '@nestjs/event-emitter';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  Bounty,
  Payment,
  Repository as RepositoryEntity,
} from '../common/entities';
import { AssetType, PaymentStatus } from '../common/enums';
import { AppConfig } from '../config/configuration';
import {
  heatmapRange,
  queryContributorCoreStats,
  queryPayoutHeatmap,
  queryTopClients,
} from '../common/stats/contributor-stats.sql';
import { ANALYTICS_PLATFORM_INVALIDATE_EVENT } from './analytics.events';
import { TtlCache } from './ttl-cache';

export interface ContributorAnalytics {
  lifetimeEarnings: number;
  repoCount: number;
  orgCount: number;
  mergeRate: number;
  avgReviewTimeHours: number;
  languages: Record<string, number>;
  heatmap: Array<{ date: string; count: number }>;
  topClients: Array<{ sponsorId: string; totalPaid: number }>;
}

export interface ContributorAnalyticsQuery {
  from?: string;
  to?: string;
}

export interface PlatformSummary {
  totalBounties: number;
  /** USDC only. XLM is never summed into this headline figure; see paidOutByAsset. */
  totalPaidOut: string;
  /** Confirmed payouts per asset, e.g. `{ USDC: 1200, XLM: 300 }`. */
  paidOutByAsset: Record<string, string>;
  totalRepos: number;
}

/**
 * Short TTL for GET /analytics/contributors/:userId (#1003). Keyed per
 * userId+range below so one contributor's cached figures never leak into
 * another's response.
 */
const CONTRIBUTOR_ANALYTICS_TTL_MS = 60_000;

@Injectable()
export class AnalyticsService {
  /**
   * In-process TTL cache for the platform summary (#1002, #788). It still
   * gives each replica its own copy and is invalidated independently on
   * each, but that is strictly better than re-running the aggregate queries
   * on every request when no CDN sits in front of this service — the
   * previous state before this fix. Behind a CDN, the controller's
   * `Cache-Control` header remains the primary (shared) cache; this is the
   * fallback for deployments without one.
   */
  private readonly platformSummaryCache: TtlCache<PlatformSummary>;

  /** One short-TTL cache entry per contributor so figures never cross users. */
  private readonly contributorAnalyticsCache = new Map<
    string,
    TtlCache<ContributorAnalytics>
  >();

  constructor(
    @InjectRepository(Bounty) private readonly bountyRepo: Repository<Bounty>,
    @InjectRepository(Payment)
    private readonly paymentRepo: Repository<Payment>,
    @InjectRepository(RepositoryEntity)
    private readonly repositoryRepo: Repository<RepositoryEntity>,
    configService: ConfigService<AppConfig>,
  ) {
    const { platformSummaryTtlMs } = configService.get('analytics', {
      infer: true,
    }) ?? { platformSummaryTtlMs: 60_000 };
    this.platformSummaryCache = new TtlCache<PlatformSummary>(
      platformSummaryTtlMs,
    );
  }

  async forContributor(
    userId: string,
    query: ContributorAnalyticsQuery = {},
  ): Promise<ContributorAnalytics> {
    const range = heatmapRange(query.from, query.to);
    const cacheKey = `${userId}:${query.from ?? ''}:${query.to ?? ''}`;
    let cache = this.contributorAnalyticsCache.get(cacheKey);
    if (!cache) {
      cache = new TtlCache<ContributorAnalytics>(CONTRIBUTOR_ANALYTICS_TTL_MS);
      this.contributorAnalyticsCache.set(cacheKey, cache);
    }

    return cache.getOrLoad(async () => {
      const [stats, heatmap, topClients] = await Promise.all([
        queryContributorCoreStats(this.bountyRepo, userId, this.paymentRepo),
        queryPayoutHeatmap(this.bountyRepo, userId, range, this.paymentRepo),
        queryTopClients(this.bountyRepo, userId, this.paymentRepo),
      ]);

      return {
        lifetimeEarnings: stats.lifetimeEarnings,
        repoCount: stats.repoCount,
        orgCount: stats.orgCount,
        mergeRate: stats.completionRate,
        avgReviewTimeHours: stats.avgReviewTimeHours,
        languages: stats.languages,
        heatmap,
        topClients,
      };
    });
  }

  /**
   * Platform-wide stats for the homepage, cached in-process for
   * `analytics.platformSummaryTtlMs` (default 60s, see #1002). The cache is
   * invalidated eagerly by `ANALYTICS_PLATFORM_INVALIDATE_EVENT` wherever a
   * bounty is created/paid or a repository is first tracked, so it is only
   * ever this stale for a cold replica that hasn't seen the event yet.
   */
  async platformSummary(): Promise<PlatformSummary> {
    return this.platformSummaryCache.getOrLoad(() =>
      this.loadPlatformSummary(),
    );
  }

  @OnEvent(ANALYTICS_PLATFORM_INVALIDATE_EVENT)
  invalidatePlatformSummary(): void {
    this.platformSummaryCache.invalidate();
  }

  private async loadPlatformSummary(): Promise<PlatformSummary> {
    // Sum what was actually paid out (confirmed Payment rows), not the
    // sponsor's pledge on Bounty.amount (#787). Grouped by asset so XLM is
    // never added into the USDC headline.
    const [totalBounties, paidRows, totalRepos] = await Promise.all([
      this.bountyRepo.count(),
      this.paymentRepo
        .createQueryBuilder('payment')
        .select('payment.asset', 'asset')
        .addSelect('COALESCE(SUM(payment.amount), 0)', 'total')
        .where('payment.status = :status', {
          status: PaymentStatus.CONFIRMED,
        })
        .andWhere('payment.isProtocolFee = false')
        .groupBy('payment.asset')
        .getRawMany<{ asset: AssetType; total: string }>(),
      this.repositoryRepo.count(),
    ]);

    // Amounts stay decimal strings from the database to the response. JS Number
    // rounds sums above 2^53 and fine-grained stroop values (#981).
    const paidOutByAsset: Record<string, string> = {};
    for (const row of paidRows) {
      paidOutByAsset[row.asset] = row.total;
    }

    return {
      totalBounties,
      totalPaidOut: paidOutByAsset[AssetType.USDC] ?? '0',
      paidOutByAsset,
      totalRepos,
    };
  }
}
