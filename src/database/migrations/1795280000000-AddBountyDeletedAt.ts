import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Adds bounties.deletedAt (#1007). A Bounty carries state-transition and
 * payment history, so deleting one must preserve that audit trail instead
 * of a hard DELETE. Setting this column (TypeORM soft delete) keeps the row
 * and lets reads continue to exclude it by default.
 *
 * Partial index mirrors the pattern used by
 * AddBountySponsorIdStatusIndex1785200000000: most queries filter on
 * "deletedAt" IS NULL, so index only the live rows.
 */
export class AddBountyDeletedAt1795280000000 implements MigrationInterface {
  name = 'AddBountyDeletedAt1795280000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "bounties" ADD COLUMN IF NOT EXISTS "deletedAt" TIMESTAMPTZ NULL`,
    );
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "IDX_bounties_deletedAt"
      ON "bounties" ("deletedAt")
      WHERE "deletedAt" IS NULL
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS "IDX_bounties_deletedAt"`);
    await queryRunner.query(
      `ALTER TABLE "bounties" DROP COLUMN IF EXISTS "deletedAt"`,
    );
  }
}
