import type { MigrationInterface, QueryRunner } from 'typeorm';

/** A repair may belong to a new draft while its evidence stays with the original test. */
export class RunOptimization1763740800000 implements MigrationInterface {
  async up(q:QueryRunner) {
    await q.query('ALTER TABLE assembly_operations ADD COLUMN optimization_run_id text REFERENCES assembly_runs(id)');
    await q.query(`CREATE UNIQUE INDEX assembly_operations_optimization_request
      ON assembly_operations(optimization_run_id,request_key) WHERE optimization_run_id IS NOT NULL`);
  }
  async down(q:QueryRunner) {
    await q.query('ALTER TABLE assembly_operations DROP COLUMN optimization_run_id');
  }
}
