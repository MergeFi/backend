import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Adds replay bookkeeping to `webhook_events` (#993).
 *
 * `replayAttempts` counts how many times a FAILED delivery has been replayed;
 * `lastReplayedAt` anchors the exponential backoff before the next attempt.
 */
export class AddWebhookEventReplayColumns1795300000000
  implements MigrationInterface
{
  name = 'AddWebhookEventReplayColumns1795300000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "webhook_events"
      ADD COLUMN IF NOT EXISTS "replayAttempts" integer NOT NULL DEFAULT 0
    `);
    await queryRunner.query(`
      ALTER TABLE "webhook_events"
      ADD COLUMN IF NOT EXISTS "lastReplayedAt" TIMESTAMP WITH TIME ZONE
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "webhook_events" DROP COLUMN IF EXISTS "lastReplayedAt"`,
    );
    await queryRunner.query(
      `ALTER TABLE "webhook_events" DROP COLUMN IF EXISTS "replayAttempts"`,
    );
  }
}
