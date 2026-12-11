import type { MigrationInterface, QueryRunner } from 'typeorm';

export class TransactionOwner1764777600000 implements MigrationInterface {
  async up(db: QueryRunner) {
    await db.query('ALTER TABLE factory_transactions ADD COLUMN owner_token_id text REFERENCES console_tokens(id)');
    await db.query('CREATE INDEX factory_transactions_owner_updated_idx ON factory_transactions(owner_token_id, updated_at DESC, id) WHERE owner_token_id IS NOT NULL');
  }
  async down(db: QueryRunner) {
    await db.query('ALTER TABLE factory_transactions DROP COLUMN owner_token_id');
  }
}
