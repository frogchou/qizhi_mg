import type { MigrationInterface, QueryRunner } from 'typeorm';

export class ExternalAssemblyReceipt1764518400000 implements MigrationInterface {
  async up(db:QueryRunner) {
    await db.query(`ALTER TABLE assembly_releases ALTER COLUMN run_id DROP NOT NULL,
      ADD COLUMN external_trial_receipt jsonb,
      ADD CONSTRAINT assembly_release_one_trial CHECK ((run_id IS NULL) <> (external_trial_receipt IS NULL))`);
  }
  async down(db:QueryRunner) {
    // Restoring NOT NULL first prevents losing external trial evidence during downgrade.
    await db.query(`ALTER TABLE assembly_releases ALTER COLUMN run_id SET NOT NULL,
      DROP CONSTRAINT assembly_release_one_trial, DROP COLUMN external_trial_receipt`);
  }
}
