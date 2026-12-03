import type { MigrationInterface, QueryRunner } from 'typeorm';

export class AssemblyPlatformTrials1764432000000 implements MigrationInterface {
  async up(db:QueryRunner) {
    await db.query(`ALTER TABLE assembly_drafts ADD COLUMN external_package_digest text UNIQUE;
      CREATE TABLE assembly_platform_trial_requests (
        request_key text PRIMARY KEY,
        fingerprint text NOT NULL,
        candidate_id text NOT NULL REFERENCES assembly_candidates(id),
        internal_request_key text NOT NULL UNIQUE,
        created_at timestamptz NOT NULL DEFAULT now()
      )`);
  }
  async down(db:QueryRunner) {
    await db.query('DROP TABLE assembly_platform_trial_requests; ALTER TABLE assembly_drafts DROP COLUMN external_package_digest');
  }
}
