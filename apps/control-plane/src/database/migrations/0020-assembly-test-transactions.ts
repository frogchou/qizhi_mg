import type { MigrationInterface, QueryRunner } from 'typeorm';

export class AssemblyTestTransactions1764259200000 implements MigrationInterface {
  async up(db: QueryRunner) {
    await db.query('ALTER TABLE factory_transactions ADD COLUMN test_candidate_id text UNIQUE REFERENCES assembly_candidates(id)');
  }
  async down(db: QueryRunner) {
    await db.query('ALTER TABLE factory_transactions DROP COLUMN test_candidate_id');
  }
}
