import type { MigrationInterface, QueryRunner } from 'typeorm';

export class AssemblyDraftWorkspace1763913600000 implements MigrationInterface {
  async up(db:QueryRunner) {
    await db.query(`ALTER TABLE assembly_drafts
      ADD COLUMN workspace_inputs jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(workspace_inputs)='array'),
      ADD COLUMN workspace_edit_request text NOT NULL DEFAULT '',
      ADD COLUMN workspace_candidate_id text REFERENCES assembly_candidates(id);
      UPDATE assembly_drafts d SET workspace_candidate_id=latest.id FROM
        (SELECT DISTINCT ON (draft_id) draft_id,id FROM assembly_candidates
         ORDER BY draft_id,created_at DESC,id DESC) latest WHERE latest.draft_id=d.id`);
  }
  async down(db:QueryRunner) {
    await db.query('ALTER TABLE assembly_drafts DROP COLUMN workspace_candidate_id, DROP COLUMN workspace_edit_request, DROP COLUMN workspace_inputs');
  }
}
