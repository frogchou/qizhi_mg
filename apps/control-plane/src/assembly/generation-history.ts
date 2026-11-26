import type { EntityManager } from 'typeorm';
import type { DraftConfig } from './rules.js';
import { publishedAssembly } from './upgrade.js';

/** A failed generator can explain what to repair on retry. Bind it to the same editable specification. */
export async function latestGenerationFailure(m:EntityManager,draftId:string,config:DraftConfig) {
  const [latest]=await m.query(`SELECT o.id,o.state FROM assembly_operations o JOIN assembly_drafts d ON d.id=o.draft_id
    WHERE o.draft_id=$1 AND o.revision=d.revision AND o.kind='generate' AND o.snapshot->'config'=$2::jsonb
    ORDER BY o.created_at DESC,o.id DESC LIMIT 1`,[draftId,JSON.stringify(config)]);
  return latest?.state==='failed'?{repairOperationId:latest.id}:{};
}

/** Resolve the exact predecessor, evidence and fixed examples for either a manual or conversational generation. */
export async function generationHistory(m:EntityManager,id:string,config:DraftConfig,baseRelease:unknown) {
  let prior,regression;
  const base=baseRelease?await publishedAssembly(m,baseRelease):null;
  [prior]=await m.query(`SELECT c.id,c.package_digest,r.id AS run_id FROM assembly_candidates c
    LEFT JOIN LATERAL (SELECT id FROM assembly_runs WHERE candidate_id=c.id ORDER BY created_at DESC,id DESC LIMIT 1) r ON true
    WHERE c.draft_id=$1 ORDER BY c.created_at DESC,c.id DESC LIMIT 1`,[id]);
  if(!prior && base) prior={id:base.candidateId,package_digest:base.packageDigest,run_id:base.runId};
  [regression]=await m.query(`SELECT c.id,c.package_digest FROM assembly_candidates c
    WHERE (c.draft_id=$1 OR c.id=$2)
    AND c.config->>'agentId'=$4 AND c.config->>'capability'=$5 AND c.config->'criteria' <@ $6::jsonb
    AND EXISTS(SELECT 1 FROM assembly_runs r WHERE r.candidate_id=c.id AND (c.draft_id=$1 OR r.id=$3) AND
      r.assertions @> '[{"required":true,"passed":true}]')
    ORDER BY (c.draft_id=$1) DESC,c.created_at DESC,c.id DESC LIMIT 1`,[id,base?.candidateId??null,base?.runId??null,config.agentId,config.capability,JSON.stringify(config.criteria)]);
  return {
    ...await latestGenerationFailure(m,id,config),
    ...(prior?{priorCandidateId:prior.id,priorPackageDigest:prior.package_digest,priorRunId:prior.run_id}:{}),
    ...(regression?{regressionCandidateId:regression.id,regressionPackageDigest:regression.package_digest}:{})
  };
}
