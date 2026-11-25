import type { MigrationInterface, QueryRunner } from 'typeorm';

export class CapabilityCalls1763568000000 implements MigrationInterface {
  async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE tasks
      ADD COLUMN authorized_capabilities text[],
      ADD COLUMN delegated_capabilities text[] NOT NULL DEFAULT '{}',
      ADD COLUMN capability_versions jsonb NOT NULL DEFAULT '{}',
      ADD COLUMN authorized_dataset_ids text[]`);
    await q.query(`CREATE TABLE task_capability_calls (
      id text PRIMARY KEY,
      plan_id text NOT NULL REFERENCES task_plans(id),
      parent_node_id text NOT NULL REFERENCES task_nodes(id),
      parent_attempt_id text NOT NULL UNIQUE REFERENCES task_attempts(id),
      child_node_id text UNIQUE REFERENCES task_nodes(id),
      request_key text NOT NULL,
      capability text NOT NULL,
      reason text NOT NULL,
      input_grants jsonb NOT NULL DEFAULT '[]',
      checkpoint jsonb NOT NULL,
      state text NOT NULL CHECK(state IN ('waiting','returned','denied','cancelled')),
      explanation text,
      created_at timestamptz NOT NULL DEFAULT now(),
      settled_at timestamptz,
      UNIQUE(parent_node_id,request_key)
    )`);
    await q.query('CREATE INDEX idx_task_capability_calls_plan_state ON task_capability_calls(plan_id,state)');
  }
  async down(q: QueryRunner): Promise<void> {
    await q.query('DROP TABLE task_capability_calls');
    await q.query('ALTER TABLE tasks DROP COLUMN authorized_capabilities, DROP COLUMN delegated_capabilities, DROP COLUMN capability_versions, DROP COLUMN authorized_dataset_ids');
  }
}
