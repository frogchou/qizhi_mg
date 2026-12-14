import type {MigrationInterface, QueryRunner} from 'typeorm';

export class ApiGatewayOrders1765555200000 implements MigrationInterface {
  async up(db:QueryRunner) {
    await db.query(`CREATE TABLE api_gateway_orders (
      task_id text PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
      owner_token_id text NOT NULL REFERENCES console_tokens(id),
      key_hash text, request_hash text NOT NULL,
      failure_code text, next_check_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE(owner_token_id,key_hash)
    );
    CREATE INDEX api_gateway_orders_due ON api_gateway_orders(next_check_at,task_id)`);
  }
  async down(db:QueryRunner) { await db.query('DROP TABLE api_gateway_orders'); }
}
