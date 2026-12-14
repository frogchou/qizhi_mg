import type { MigrationInterface, QueryRunner } from 'typeorm';

/** Use the frozen originals directly. No copies, per-file grants or backfill of file bytes. */
export class TransactionOrderFiles1765468800000 implements MigrationInterface {
  async up(db: QueryRunner) {
    await db.query(`CREATE VIEW transaction_order_files AS
      SELECT t.transaction_id, t.id AS task_id, t.owner_token_id, f.kind, f.file_id, f.created_at, f.can_classify,
        md5(f.kind || ':' || t.id || ':' || f.file_id)::uuid AS id,
        jsonb_build_object('path','tasks/' || t.id || '/' || replace(f.storage,chr(92),'/'),
          'orderSource',f.kind,'title',f.title,'mediaType',f.media_type,'sizeBytes',f.size_bytes,'sha256',f.sha256) AS result
      FROM tasks t JOIN factory_transactions p ON p.id=t.transaction_id
      JOIN LATERAL (
        SELECT 'inputs' AS kind, i.id::text AS file_id, i.created_at, i.workspace_relative_path AS storage,
          i.display_name AS title, i.media_type, i.size_bytes, i.sha256,
          (i.source_type<>'agent_artifact' AND i.source_ref ? 'uploadId'
           AND NOT (i.source_ref ?| ARRAY['transactionId','artifactId'])
           AND NOT (i.provenance ?| ARRAY['transactionId','artifactId','resultPath'])
           AND EXISTS (SELECT 1 FROM task_input_audits a WHERE a.task_id=t.id AND a.task_input_id=i.id AND a.action='frozen')) AS can_classify
        FROM task_inputs i WHERE i.task_id=t.id AND NOT (i.source_ref ? 'transactionId')
        UNION ALL
        SELECT 'artifacts',a.id::text,a.created_at,a.storage_path,a.file_name,a.media_type,a.size_bytes,a.sha256,false
        FROM task_artifacts a WHERE a.task_id=t.id
      ) f ON true
      WHERE p.owner_kind='personal' AND p.test_candidate_id IS NULL`);

    // Keep classifications and accepted copies as the canonical index entries once they exist.
    await db.query(`CREATE VIEW transaction_file_index AS
      SELECT id,transaction_id,task_id,kind,created_at,published,shared,revoked_at,results,snapshot->>'directory' AS directory
        FROM transaction_memory WHERE kind IN ('task_accepted','material_added')
      UNION ALL
      SELECT f.id, f.transaction_id, f.task_id, f.kind, f.created_at, true, true, NULL, jsonb_build_array(f.result), NULL
      FROM transaction_order_files f
      WHERE NOT EXISTS (SELECT 1 FROM transaction_memory m WHERE m.transaction_id=f.transaction_id
        AND m.task_id=f.task_id AND m.published AND m.shared AND m.revoked_at IS NULL AND
        ((f.kind='inputs' AND m.kind='material_added' AND m.snapshot->>'inputId'=f.file_id) OR
         (f.kind='artifacts' AND m.kind='task_accepted' AND m.results @> jsonb_build_array(jsonb_build_object('artifactId',f.file_id)))))`);

    // Old summaries may include private revision instructions. Only expose the original goal and delivery.
    await db.query(`UPDATE transaction_memory m SET shared=true, shared_at=clock_timestamp(),
      summary='已验收工单：'||t.goal||coalesce(chr(10)||nullif(m.snapshot->>'deliveryExcerpt',''),'')
      FROM tasks t JOIN factory_transactions p ON p.id=t.transaction_id
      WHERE m.task_id=t.id AND m.transaction_id=p.id AND m.kind='task_accepted' AND m.published
        AND NOT m.shared AND m.revoked_at IS NULL AND p.owner_kind='personal' AND p.test_candidate_id IS NULL`);
  }
  async down(db: QueryRunner) {
    // Published results stay shared when an older version is rolled back.
    await db.query('DROP VIEW transaction_file_index; DROP VIEW transaction_order_files');
  }
}

