import type {MigrationInterface,QueryRunner} from 'typeorm';

export class AutonomousOrders1765728000000 implements MigrationInterface {
  async up(db:QueryRunner) {
    // In-flight orders retain their original interaction contract.
    await db.query(`
      ALTER TABLE tasks
        ADD COLUMN execution_mode text NOT NULL DEFAULT 'standard',
        ADD COLUMN autonomy_check_at timestamptz,
        ADD COLUMN autonomy_failure_code text,
        ADD COLUMN autonomy_failure_message text,
        ADD CONSTRAINT autonomous_order_scope CHECK (execution_mode='standard' OR
          (execution_mode='fully_autonomous' AND owner_token_id IS NOT NULL AND source_system IS NOT NULL
          AND source_system IN ('qizhi_desktop','scheduled') AND acceptance_mode='platform_auto'));
      CREATE INDEX autonomous_orders_due ON tasks(autonomy_check_at,created_at)
        WHERE execution_mode='fully_autonomous' AND state IN
          ('received','planning','planned','running','awaiting_user_input','awaiting_review','stopping');
    `);
  }

  async down(db:QueryRunner) {
    await db.query(`DROP INDEX autonomous_orders_due;
      ALTER TABLE tasks DROP CONSTRAINT autonomous_order_scope,DROP COLUMN execution_mode,
        DROP COLUMN autonomy_check_at,DROP COLUMN autonomy_failure_code,DROP COLUMN autonomy_failure_message`);
  }
}
