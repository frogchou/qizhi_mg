import type { MigrationInterface, QueryRunner } from 'typeorm';

export class ManualAssemblySubmission1764604800000 implements MigrationInterface {
  async up(db: QueryRunner) {
    await db.query(`ALTER TABLE assembly_releases
      ADD COLUMN external_manual_submission jsonb,
      DROP CONSTRAINT assembly_release_one_trial,
      ADD CONSTRAINT assembly_release_one_source CHECK (num_nonnulls(run_id, external_trial_receipt, external_manual_submission) = 1)`);
  }

  async down(db: QueryRunner) {
    // The legacy constraint rejects downgrade if it would discard any manual evidence.
    await db.query(`ALTER TABLE assembly_releases
      ADD CONSTRAINT assembly_release_one_trial CHECK ((run_id IS NULL) <> (external_trial_receipt IS NULL)),
      DROP CONSTRAINT assembly_release_one_source, DROP COLUMN external_manual_submission`);
  }
}
