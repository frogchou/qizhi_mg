import type { MigrationInterface, QueryRunner } from 'typeorm';

export class CandidateTrialConcerns1763827200000 implements MigrationInterface {
  async up(q:QueryRunner) {
    await q.query(`ALTER TABLE assembly_candidates ADD COLUMN trial_concerns jsonb NOT NULL DEFAULT '[]'::jsonb
      CHECK (jsonb_typeof(trial_concerns)='array')`);
  }
  async down(q:QueryRunner) {
    await q.query('ALTER TABLE assembly_candidates DROP COLUMN trial_concerns');
  }
}
