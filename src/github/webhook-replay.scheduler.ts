import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron, CronExpression } from '@nestjs/schedule';
import { DataSource } from 'typeorm';
import { AppConfig } from '../config/configuration';
import { ADVISORY_LOCK_IDS } from '../common/advisory-lock-ids';
import { runWithAdvisoryLock } from '../common/advisory-lock';
import { GithubWebhooksService } from './github-webhooks.service';

/**
 * Runs `GithubWebhooksService.replayFailedEvents()` on a schedule (#993).
 *
 * A delivery whose processing threw is stored with status FAILED and was never
 * retried, so a transient error (a DB or escrow failure) left the bounty state
 * transition undone until someone intervened. Mirrors `BountyExpiryScheduler`.
 */
@Injectable()
export class WebhookReplayScheduler {
  private readonly logger = new Logger(WebhookReplayScheduler.name);

  constructor(
    private readonly webhooks: GithubWebhooksService,
    private readonly configService: ConfigService<AppConfig, true>,
    @Optional() private readonly dataSource?: DataSource,
  ) {}

  @Cron(CronExpression.EVERY_10_MINUTES)
  async replayFailedWebhooks(): Promise<void> {
    if (!this.configService.get('schedulers', { infer: true }).enabled) {
      return;
    }

    const work = async (): Promise<void> => {
      const { attempted, recovered } =
        await this.webhooks.replayFailedEvents();
      if (attempted > 0) {
        this.logger.log(
          `Replayed ${attempted} failed webhook(s); ${recovered} now processed`,
        );
      }
    };

    // Fail-open only without an initialized DataSource (unit tests), as in the
    // other schedulers.
    if (!this.dataSource?.isInitialized) {
      await work();
      return;
    }

    const outcome = await runWithAdvisoryLock(
      this.dataSource,
      ADVISORY_LOCK_IDS.WEBHOOK_REPLAY,
      work,
    );
    if (!outcome.acquired) {
      this.logger.debug(
        'Skipping webhook replay: another instance holds advisory lock',
      );
    }
  }
}
