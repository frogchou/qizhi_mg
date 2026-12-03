import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import type { DataSource, EntityManager } from 'typeorm';
import type { CompiledAgentCallNode, CompiledTaskPlan } from '../../../../packages/agent-protocol/src/index.js';
import { verifyCandidate } from '../../../../packages/assembled-agent/src/package.js';
import type { TaskWorkspaceService } from '../tasks/task-workspace.service.js';
import type { transactionBrief } from '../planning/transaction-inputs.js';
import { assertTestedSnapshot, trialAgent, trialCapability, trialVersion, type Assertion } from './rules.js';

const identity = {id:'candidate',type:'agent_call',capability:trialCapability,agentId:trialAgent,agentVersion:trialVersion} as const;
export type TrialSeal={candidateId:string;packageDigest:string};
export const declaredTrialArtifact = `n.node_key='candidate' AND n.agent_id='${trialAgent}' AND n.state='completed'
  AND n.output->>'status'='succeeded' AND n.output->'artifacts' @> jsonb_build_array(jsonb_build_object('path',a.original_path,'sha256',a.sha256))`;

// The original sample predates explicit plan seals. Revisions must be bound to both this run and its current review.
export const currentTrialPlan = `c.package_digest=r.package_digest AND (
  (t.revision_number=0 AND p.version=1) OR
  (p.version=t.current_plan_version AND p.plan->'assemblyTrial'=jsonb_build_object('candidateId',r.candidate_id,'packageDigest',r.package_digest)
    AND EXISTS(SELECT 1 FROM task_revisions v WHERE v.task_id=t.id AND v.revision_number=t.revision_number AND v.plan_version=p.version)))`;

type InitialPlan=CompiledTaskPlan & {planner:{intent:string;summary:string;deliverables:string[];assumptions:string[];risks:string[]}};
type ReviewContext={
  planVersion?:number|null;
  artifacts?:{node:string;inputId?:string}[];
  answers?:{node:string;answer?:string}[];
  assessment?:{items?:{status:string;reason:string}[];reportedGaps?:string[]}|null;
};
type SealedRevision={
  state:string;revisionNumber:number;planVersion:number|null;revisionId:string;candidateId:string;packageDigest:string;
  candidateDigest:string;packagePath:string;assertions:Assertion[];authorized:string[]|null;initial:InitialPlan;
  effectiveGoal:string;previousDelivery:ReviewContext;
};

/** Bind a terminal node retry to the sample's tested package, including first plans made before explicit seals. */
export async function verifiedTrialRetrySeal(manager:EntityManager,taskId:string,planId:string):Promise<TrialSeal|null> {
  const [run]=await manager.query<(TrialSeal & {id:string;candidateDigest:string;packagePath:string;assertions:Assertion[]})[]>(`SELECT r.candidate_id AS "candidateId",
    r.package_digest AS "packageDigest",r.assertions,c.id,c.package_digest AS "candidateDigest",c.package_path AS "packagePath"
    FROM tasks t JOIN task_plans p ON p.task_id=t.id AND p.id=$2
    JOIN task_plans original ON original.task_id=t.id AND original.version=1
    JOIN assembly_runs r ON r.task_id=t.id JOIN assembly_candidates c ON c.id=r.candidate_id
    JOIN assembly_drafts d ON d.id=c.draft_id AND d.deleted_at IS NULL
    WHERE t.id=$1 AND $3=ANY(t.authorized_capabilities) AND ${currentTrialPlan}
      AND original.plan->'nodes' @> $4::jsonb AND p.plan->'nodes' @> $4::jsonb
      AND (NOT (original.plan ? 'assemblyTrial') OR original.plan->'assemblyTrial'=
        jsonb_build_object('candidateId',r.candidate_id,'packageDigest',r.package_digest))
    FOR SHARE OF r,c,d,original`,[taskId,planId,trialCapability,JSON.stringify([identity])]);
  if(!run) return null;
  const seal={candidateId:run.candidateId,packageDigest:run.packageDigest};
  try {
    assertTestedSnapshot({id:run.id,packageDigest:run.candidateDigest},run);
    await verifyCandidate(run.packagePath,seal.packageDigest);
    return seal;
  } catch { return null; }
}

/** Only a failed, uncompiled revision of an actual sealed test can be retried from the work order. */
export async function retryableTrialRevision(db:DataSource|EntityManager,taskId:string) {
  const [revision]=await db.query<{id:string;revisionNumber:number}[]>(`SELECT v.id,v.revision_number AS "revisionNumber"
    FROM tasks t JOIN task_revisions v ON v.task_id=t.id AND v.revision_number=t.revision_number
    JOIN assembly_runs r ON r.task_id=t.id JOIN assembly_candidates c ON c.id=r.candidate_id AND c.package_digest=r.package_digest
    JOIN task_plans original ON original.task_id=t.id AND original.version=1
    WHERE t.id=$1 AND t.state='planning_failed' AND v.plan_version IS NULL AND $2=ANY(t.authorized_capabilities)
      AND original.plan->'nodes' @> $3::jsonb AND r.assertions @> '[{"required":true,"passed":true}]'::jsonb
      AND NOT r.assertions @> '[{"required":true,"passed":false}]'::jsonb`,[taskId,trialCapability,JSON.stringify([identity])]);
  return revision??null;
}

/** The sample's first compiled plan owns its input fields. A new review owns only its feedback and explicitly granted files. */
export async function compileTrialRevision(db:DataSource,workspaces:TaskWorkspaceService,taskId:string,revisionNumber:number,signal?:AbortSignal,transaction?:ReturnType<typeof transactionBrief>):Promise<CompiledTaskPlan> {
  return db.transaction(async manager=>{
    // A second control plane may have committed the plan while we waited for this lock.
    await manager.query('SELECT id FROM tasks WHERE id=$1 FOR UPDATE',[taskId]);
    const [trial]=await manager.query<SealedRevision[]>(`SELECT t.state,t.revision_number AS "revisionNumber",t.authorized_capabilities AS authorized,
      v.id AS "revisionId",v.plan_version AS "planVersion",v.effective_goal AS "effectiveGoal",v.previous_delivery AS "previousDelivery",
      r.candidate_id AS "candidateId",r.package_digest AS "packageDigest",r.assertions,c.package_path AS "packagePath",
      c.package_digest AS "candidateDigest",p.plan AS initial
      FROM tasks t JOIN assembly_runs r ON r.task_id=t.id JOIN assembly_candidates c ON c.id=r.candidate_id
      JOIN task_plans p ON p.task_id=t.id AND p.version=1 JOIN task_revisions v ON v.task_id=t.id AND v.revision_number=$2
      LEFT JOIN factory_transactions ft ON ft.id=t.transaction_id
      WHERE t.id=$1 AND t.transaction_id IS NOT DISTINCT FROM $3::uuid AND (ft.id IS NULL OR ft.test_candidate_id=c.id)`,[taskId,revisionNumber,transaction?.id??null]);
    if(!trial) throw new Error('该试跑缺少首轮计划或本次修订记录。');
    const seal={candidateId:trial.candidateId,packageDigest:trial.packageDigest};
    assertTestedSnapshot({id:trial.candidateId,packageDigest:trial.candidateDigest},trial);
    if(!trial.authorized?.includes(trialCapability)) throw new Error('工单缺少原试跑能力授权。');
    if(trial.planVersion!==null) {
      const [saved]=await manager.query<{plan:CompiledTaskPlan}[]>(`SELECT plan FROM task_plans WHERE task_id=$1 AND version=$2 AND plan->'assemblyTrial'=$3::jsonb`,
        [taskId,trial.planVersion,JSON.stringify(seal)]);
      if(!saved) throw new Error('已保存的试跑修订计划与原候选不符。');
      return saved.plan;
    }
    if(trial.state!=='planning'||trial.revisionNumber!==revisionNumber) throw new Error('试跑修订状态已变化。');
    const base=trial.initial.nodes?.find((n):n is CompiledAgentCallNode=>n.type==='agent_call'&&n.id===identity.id&&
      n.capability===trialCapability&&'agentId' in n&&n.agentId===trialAgent&&n.agentVersion===trialVersion);
    if(!base) throw new Error('首轮计划缺少已固定的候选试跑节点。');
    signal?.throwIfAborted();
    await verifyCandidate(trial.packagePath,trial.packageDigest);
    const revisions=await manager.query<{input_ids:string[]}[]>(`SELECT input_ids FROM task_revisions WHERE task_id=$1 AND revision_number<=$2 ORDER BY revision_number`,[taskId,revisionNumber]);
    const previous=trial.previousDelivery;
    // Older revision snapshots included every archived file, even after another attempt replaced that delivery.
    const recordedFiles=(previous.artifacts??[]).flatMap(a=>a.node==='candidate'&&a.inputId?[a.inputId]:[]);
    const priorFiles=recordedFiles.length?await manager.query<{id:string}[]>(`SELECT i.id FROM task_inputs i
      JOIN task_artifacts a ON a.id=i.provenance->>'artifactId' AND a.task_id=i.task_id AND a.sha256=i.sha256
      JOIN task_nodes n ON n.id=a.task_node_id JOIN task_plans p ON p.id=n.plan_id
      WHERE i.task_id=$1 AND i.id=ANY($2::text[]) AND i.source_type='agent_artifact' AND p.task_id=i.task_id
        AND p.version=coalesce($3,(SELECT max(version) FROM task_plans WHERE task_id=$1)) AND ${declaredTrialArtifact}
      ORDER BY array_position($2::text[],i.id)`,[taskId,recordedFiles,previous.planVersion??null]):[];
    const inputIds=[...new Set([...(base.taskInputBindings??[]).map(b=>b.inputId),...revisions.flatMap(v=>v.input_ids),
      ...priorFiles.map(f=>f.id)])];
    const available=await manager.query<{id:string}[]>('SELECT id FROM task_inputs WHERE task_id=$1 AND id=ANY($2::text[])',[taskId,inputIds]);
    if(available.length!==inputIds.length) throw new Error('原工单缺少修订指定的冻结附件。');
    const {items,reportedGaps}=previous.assessment??{};
    const findings=[...(Array.isArray(items)?items:[]).filter(f=>f&&['missing','uncertain'].includes(f.status)).map(f=>f.reason),
      ...(Array.isArray(reportedGaps)?reportedGaps:[])].filter(reason=>typeof reason==='string'&&reason.trim());
    const lastAnswer=previous.answers?.find(a=>a.node==='candidate')?.answer;
    const brief=[trial.effectiveGoal,...(findings.length?['上一轮待核对的问题',...new Set(findings)]:[]),
      ...(lastAnswer?['上一轮候选提交的答复',lastAnswer]:[])].join('\n');
    const planner={...trial.initial.planner,summary:`用同一封存候选按第 ${revisionNumber} 次修订重做样例。`};
    const compiled={version:'v1' as const,revisionNumber,assemblyTrial:seal,...(transaction?{transaction}:{}),planner,nodeReasons:{candidate:planner.summary},nodes:[
      {...identity,dependsOn:[],workspace:{mode:'isolated' as const},input:{...base.input,brief,referenceMaterials:[]},
        taskInputBindings:inputIds.map(inputId=>({inputId,target:'referenceMaterials',format:'task_input_paths' as const}))},
      {id:'end',type:'end' as const,dependsOn:['candidate']}]};
    const [{version}]=await manager.query<{version:number}[]>('SELECT max(version)+1 AS version FROM task_plans WHERE task_id=$1',[taskId]);
    const path=await workspaces.resolveTaskPath(taskId,`plans/compiled-plan-v${version}.json`);
    await writeFile(path,JSON.stringify(compiled,null,2)+'\n',{mode:0o600});
    signal?.throwIfAborted();
    await manager.query("INSERT INTO task_plans(id,task_id,version,plan,state) VALUES($1,$2,$3,$4::jsonb,'compiled')",[randomUUID(),taskId,version,JSON.stringify(compiled)]);
    await manager.query('UPDATE task_revisions SET plan_version=$2 WHERE id=$1',[trial.revisionId,version]);
    await manager.query("UPDATE tasks SET state='planned',current_plan_version=$2,planner_summary=$3::jsonb,updated_at=now() WHERE id=$1",[taskId,version,JSON.stringify(planner)]);
    return compiled;
  });
}
