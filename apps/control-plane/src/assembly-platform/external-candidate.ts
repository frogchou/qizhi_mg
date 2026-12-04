import { randomUUID } from 'node:crypto';
import type { EntityManager } from 'typeorm';
import type { extractCandidateArchive } from './archive.js';

export type ExternalPackage = Awaited<ReturnType<typeof extractCandidateArchive>>;

// Both endpoints can receive the same archive concurrently. Its digest owns one external draft and candidate.
export async function lockedExternalCandidate(tx:EntityManager,digest:string) {
  await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,8123))',[digest]);
  const [existing]=await tx.query<{draftId:string;candidateId:string}[]>(`SELECT d.id AS "draftId",c.id AS "candidateId"
    FROM assembly_drafts d JOIN assembly_candidates c ON c.draft_id=d.id AND c.package_digest=d.external_package_digest
    WHERE d.external_package_digest=$1`,[digest]);
  return existing;
}

export async function insertExternalCandidate(tx:EntityManager,candidateId:string,digest:string,path:string,pkg:ExternalPackage) {
  const draftId=randomUUID();
  await tx.query('INSERT INTO assembly_drafts(id,description,config,external_package_digest) VALUES($1,$2,$3,$4)',
    [draftId,pkg.config.description,pkg.config,digest]);
  await tx.query(`INSERT INTO assembly_candidates(id,draft_id,revision,config,package_path,package_digest,resource_lock,build_environment)
    VALUES($1,$2,1,$3,$4,$5,$6,$7)`,[candidateId,draftId,pkg.config,path,digest,pkg.resources,pkg.buildEnvironment]);
  await tx.query('UPDATE assembly_drafts SET workspace_candidate_id=$2 WHERE id=$1',[draftId,candidateId]);
  return {draftId,candidateId};
}
