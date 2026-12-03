import type { MigrationInterface, QueryRunner } from 'typeorm';

export class TaskWorkNotes1764172800000 implements MigrationInterface {
  async up(db: QueryRunner) {
    await db.query(`CREATE TABLE task_work_notes (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), task_id text NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      task_node_id text NOT NULL REFERENCES task_nodes(id), node_key text NOT NULL, revision integer NOT NULL,
      request_key text NOT NULL, body text NOT NULL CHECK(char_length(body) BETWEEN 1 AND 4000),
      created_at timestamptz NOT NULL DEFAULT clock_timestamp(), memory_id uuid REFERENCES transaction_memory(id),
      UNIQUE(task_node_id,request_key)
    )`);
    await db.query('CREATE INDEX task_work_notes_history ON task_work_notes(task_id,created_at,id)');
    // Claim the exact notes present at the transition, in its transaction. A failed
    // attempt can reopen before publication, including without a revision bump.
    await db.query(`CREATE OR REPLACE FUNCTION capture_task_work_notes() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        WITH captured AS (
          UPDATE task_work_notes SET memory_id=NEW.id
          WHERE task_id=NEW.task_id AND memory_id IS NULL AND revision <= (NEW.snapshot->>'revision_number')::integer
          RETURNING id,body,node_key,revision,created_at
        ), bundle AS (
          SELECT jsonb_agg(jsonb_build_object('id',id,'text',body,'nodeKey',node_key,'revision',revision,'createdAt',created_at)
            ORDER BY created_at,id) AS notes FROM captured
        )
        UPDATE transaction_memory m SET snapshot=m.snapshot || jsonb_build_object('workNotes',b.notes)
          FROM bundle b WHERE m.id=NEW.id AND b.notes IS NOT NULL;
        RETURN NEW;
      END $$`);
    await db.query(`CREATE TRIGGER capture_task_work_notes AFTER INSERT ON transaction_memory FOR EACH ROW
      WHEN (NEW.task_id IS NOT NULL AND NEW.kind IN ('task_accepted','task_failed','task_planning_failed','task_cancelled'))
      EXECUTE FUNCTION capture_task_work_notes()`);
  }
  async down(db: QueryRunner) {
    await db.query('DROP TRIGGER capture_task_work_notes ON transaction_memory');
    await db.query('DROP FUNCTION capture_task_work_notes()');
    await db.query('DROP TABLE task_work_notes');
  }
}
