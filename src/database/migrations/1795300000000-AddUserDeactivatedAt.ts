import { MigrationInterface, QueryRunner } from 'typeorm';

/** Adds users.deactivatedAt for soft-deleted accounts (#995). */
export class AddUserDeactivatedAt1795300000000 implements MigrationInterface {
  name = 'AddUserDeactivatedAt1795300000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "deactivatedAt" TIMESTAMP WITH TIME ZONE NULL`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "users" DROP COLUMN IF EXISTS "deactivatedAt"`,
    );
  }
}
