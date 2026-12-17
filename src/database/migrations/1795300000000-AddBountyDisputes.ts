import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Dispute support (#1014): adds the `disputed` bounty status and the columns
 * that record who opened a dispute and how an admin resolved it.
 */
export class AddBountyDisputes1795300000000 implements MigrationInterface {
  name = 'AddBountyDisputes1795300000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TYPE "bounties_status_enum" ADD VALUE IF NOT EXISTS 'disputed'`,
    );
    await queryRunner.query(`
      ALTER TABLE "bounties"
      ADD COLUMN "disputeReason" varchar(2000),
      ADD COLUMN "disputedAt" timestamptz,
      ADD COLUMN "disputeResolution" varchar(16),
      ADD COLUMN "disputeResolvedAt" timestamptz
    `);
  }

  // Postgres cannot drop an enum value, so 'disputed' stays in the type on rollback.
  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "bounties"
      DROP COLUMN IF EXISTS "disputeResolvedAt",
      DROP COLUMN IF EXISTS "disputeResolution",
      DROP COLUMN IF EXISTS "disputedAt",
      DROP COLUMN IF EXISTS "disputeReason"
    `);
  }
}
