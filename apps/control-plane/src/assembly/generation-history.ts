import type { EntityManager } from 'typeorm';
import type { DraftConfig } from './rules.js';
import { publishedAssembly } from './upgrade.js';
import type { Snapshot } from './operations.js';

export function generationRequest(snapshot:Snapshot) {
  if(snapshot.optimizationFeedback===''&&(snapshot.fixedCaseSelection||snapshot.promoteFixedCase))
    return '本轮只按用户选择更新固定用例，沿用当前的实现、工作步骤和授权。';
  const last=snapshot.assistantTurnId?[...snapshot.messages].reverse().find(m=>m.role==='user'&&!m.sourceRunId)?.content:undefined;
  return snapshot.optimizationFeedback??snapshot.requestedChange??last??(snapshot.priorCandidateId?'':snapshot.description);
}

/** A failed generator can explain what to repair on retry. Bind it to the same editable specification. */
export async function latestGenerationFailure(m:EntityManager,draftId:string,config:DraftConfig,includeEarlierRevision=false) {
  const [latest]=await m.query(`SELECT o.id,o.state FROM assembly_operations o JOIN assembly_drafts d ON d.id=o.draft_id
    WHERE o.draft_id=$1 AND o.revision=d.revision AND o.kind='generate' AND o.snapshot->'config'=$2::jsonb
    ORDER BY o.created_at DESC,o.id DESC LIMIT 1`,[draftId,JSON.stringify(config)]);
  if(latest||!includeEarlierRevision)return latest?.state==='failed'?{repairOperationId:latest.id}:{};
  const [prior]=await m.query(`SELECT o.id,o.state FROM assembly_operations o JOIN assembly_drafts d ON d.id=o.draft_id
    WHERE o.draft_id=$1 AND o.revision<d.revision AND o.kind='generate'
    ORDER BY o.created_at DESC,o.id DESC LIMIT 1`,[draftId]);
  return prior?.state==='failed'?{repairOperationId:prior.id}:{};
}

/** Resolve the exact predecessor, evidence and fixed examples for either a manual or conversational generation. */
export async function generationHistory(m:EntityManager,id:string,config:DraftConfig,baseRelease:unknown,head?:string|null,legacyContract=false) {
  let prior,regression;
  const base=baseRelease?await publishedAssembly(m,baseRelease):null;
  [prior]=await m.query(`SELECT c.id,c.package_digest,c.config->>'agentId' AS agent,c.config->>'capability' AS capability,r.id AS run_id FROM assembly_candidates c
    LEFT JOIN LATERAL (SELECT id FROM assembly_runs WHERE candidate_id=c.id ORDER BY created_at DESC,id DESC LIMIT 1) r ON true
    WHERE c.draft_id=$1 `+(head===undefined?'':'AND c.id=$2 ')+
    'ORDER BY c.created_at DESC,c.id DESC LIMIT 1',head===undefined?[id]:[id,head]);
  if(!prior && base) prior={id:base.candidateId,package_digest:base.packageDigest,run_id:base.runId,agent:base.agentId,capability:config.capability};
  if(config.acceptanceModel==='package_expectations'&&!legacyContract){
    // The selected sealed head owns this suite even before its next trial. An older tested ancestor could resurrect a retired fixture.
    return {...await latestGenerationFailure(m,id,config,true),
      ...(prior&&{priorCandidateId:prior.id,priorPackageDigest:prior.package_digest}),
      ...(prior&&prior.agent===config.agentId&&prior.capability===config.capability&&{regressionCandidateId:prior.id,regressionPackageDigest:prior.package_digest})};
  }
  // A tested sibling can finish later than the selected head. Only inherit regression cases from its ancestors.
  // Candidates created before operation snapshots existed follow the former chronological order of their draft.
  [regression]=await m.query(`WITH RECURSIVE ancestors(id) AS (
    SELECT id FROM assembly_candidates WHERE id=$7
    UNION SELECT parent.id FROM ancestors a JOIN assembly_candidates child ON child.id=a.id
    LEFT JOIN assembly_operations op ON op.id=child.id AND op.kind='generate'
    JOIN LATERAL (SELECT p.id FROM assembly_candidates p WHERE
      (op.id IS NOT NULL AND p.id=op.snapshot->>'priorCandidateId') OR
      (op.id IS NULL AND p.draft_id=child.draft_id AND (p.created_at,p.id)<(child.created_at,child.id))
      ORDER BY p.created_at DESC,p.id DESC LIMIT 1) parent ON true
  ) SELECT c.id,c.package_digest FROM assembly_candidates c
    WHERE (c.draft_id=$1 OR c.id=$2)
    AND (c.id IN (SELECT id FROM ancestors) OR c.id=$2)
    AND c.config->>'agentId'=$4 AND c.config->>'capability'=$5 AND c.config->'criteria' <@ $6::jsonb
    AND EXISTS(SELECT 1 FROM assembly_runs r WHERE r.candidate_id=c.id AND (c.draft_id=$1 OR r.id=$3) AND
      CASE WHEN c.config->>'acceptanceModel'='package_expectations' AND r.assertions @> '[{"category":"platform"}]'
        THEN r.assertions @> '[{"category":"expectation","required":true,"passed":true}]'
        ELSE r.assertions @> '[{"required":true,"passed":true}]' END)
    ORDER BY (c.draft_id=$1) DESC,c.created_at DESC,c.id DESC LIMIT 1`,[id,base?.candidateId??null,base?.runId??null,config.agentId,config.capability,JSON.stringify(config.criteria),prior?.id??null]);
  return {
    ...await latestGenerationFailure(m,id,config,true),
    ...(prior?{priorCandidateId:prior.id,priorPackageDigest:prior.package_digest,priorRunId:prior.run_id}:{}),
    ...(regression?{regressionCandidateId:regression.id,regressionPackageDigest:regression.package_digest}:{})
  };
}
