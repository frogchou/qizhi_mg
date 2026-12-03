import type { MigrationInterface,QueryRunner } from 'typeorm';

export class AssemblyCriterionPolicies1764000000000 implements MigrationInterface {
  async up(db:QueryRunner) {
    await db.query("ALTER TABLE assembly_candidates ADD COLUMN legacy_criterion_policies jsonb CHECK (jsonb_typeof(legacy_criterion_policies)='array')");
  }
  async down(db:QueryRunner) {
    await db.query('ALTER TABLE assembly_candidates DROP COLUMN legacy_criterion_policies');
  }
}
