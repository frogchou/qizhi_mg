import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { workOrderCapabilities } from '../../../../packages/agent-protocol/src/work-order-capabilities.js';
import { checkContract } from '../../../../packages/assembled-agent/src/business-contracts.js';
import { randomUUID } from 'node:crypto';
import { verifiedUntriggered } from '../tasks/delivery-acceptance.js';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { DataSource, EntityManager } from 'typeorm';
import type { TransactionsService } from '../transactions/transactions.service.js';
import { transactionBrief } from '../planning/transaction-inputs.js';
import { runAssertions } from '../../../../packages/assembled-agent/src/index.js';
import { sourceFiles, verifyCandidate } from '../../../../packages/assembled-agent/src/package.js';
import { toTypeBoxSchema } from '../planning/capability-schema.js';
import { authorizeIntake, lockAuthorizedPins } from '../tasks/capability-scope.js';
import type { Criterion, Finding } from '../tasks/delivery-acceptance.js';
import { TASK_INPUT_OWNER, type TaskInputService } from '../tasks/task-input.service.js';
import type { TaskActivityService } from '../observability/task-activity.service.js';
import type { TaskSchedulerService } from '../tasks/task-scheduler.service.js';
import type { TaskWorkspaceService } from '../tasks/task-workspace.service.js';
import type { TaskSessionService } from '../tasks/task-session.service.js';
import { enqueue, type Operation } from './operations.js';
import { nativeDeliveries, validNativeSession } from './native-delivery.js';
import { currentTrialPlan } from './trial-plan.js';
import { trialDeliveryGaps } from './trial-delivery-gaps.js';
import { assertTestedSnapshot, field, fingerprint, record, required, stringList, trialAgent, trialCapability, trialVersion, type Assertion, type DraftConfig } from './rules.js';

// Historical assessments can omit a collection or store JSON null. Empty collections
// supply no evidence and must not prevent the other trials in a draft from loading.
const jsonArray=(column:string)=>`CASE WHEN jsonb_typeof(${column})='array' THEN ${column} ELSE '[]'::jsonb END`;
const scriptEvents=`FROM task_nodes n JOIN task_plans p ON p.id=n.plan_id JOIN task_attempts a ON a.task_node_id=n.id
  JOIN task_events e ON e.instance_id=a.instance_id
  WHERE p.task_id=t.id AND ${currentTrialPlan} AND n.node_key='candidate' AND n.agent_id='mg-assembly-trial'
    AND e.event_type='progress' AND e.payload->>'stage'='assembly_runtime'`;
export const runView=`SELECT r.id,r.candidate_id AS "candidateId",r.task_id AS "taskId",r.package_digest AS "packageDigest",c.package_digest AS "candidateDigest",t.state,r.feedback,r.accepted,
  c.config->>'acceptanceModel' AS "acceptanceModel",t.goal AS "sampleGoal",
  t.transaction_id AS "transactionId",CASE WHEN t.transaction_id IS NULL THEN 'standalone' ELSE 'test_transaction' END AS "trialMode",
  coalesce((SELECT jsonb_agg(jsonb_build_object('draftId',o.draft_id,'operationId',o.id,'revision',o.revision,
    'state',o.state,'feedback',o.snapshot->>'optimizationFeedback','createdAt',o.created_at) ORDER BY o.created_at DESC,o.id DESC)
    FROM assembly_operations o WHERE o.optimization_run_id=r.id),'[]'::jsonb) AS optimizations,
  ${jsonArray('r.assertions')} AS assertions,r.created_at AS "createdAt",${jsonArray('latest.criteria')} AS criteria,${jsonArray("latest.assessment->'items'")} AS findings,
  latest.id AS "reviewId",latest.round AS "reviewRound",latest.decision AS "reviewDecision",latest.decided_at AS "reviewDecidedAt",
  latest.assessment->>'stage' AS "acceptanceStage",latest.assessment->>'externalWrite' AS "externalWrite",
  ARRAY(SELECT e->>'id' FROM jsonb_array_elements(${jsonArray("latest.assessment->'evidence'")}) e
    WHERE e->>'source' <> '' AND e->>'source' !~ '^(trial-assertion|input|approved-config):') AS "reviewEvidenceIds",
  (EXISTS (SELECT 1 FROM task_artifacts a WHERE a.task_id=t.id AND a.task_node_id=sample.id AND
      sample.output->'artifacts' @> jsonb_build_array(jsonb_build_object('path',a.original_path,'sha256',a.sha256)))
    OR EXISTS (SELECT 1 FROM jsonb_array_elements(${jsonArray("sample.output->'delivery'->'items'")}) item
      WHERE item->>'kind'='text' AND btrim(item->>'body')<>'' OR item->>'kind'='operation' AND btrim(item->>'summary')<>'')
    OR EXISTS (SELECT 1 FROM jsonb_array_elements(${jsonArray("latest.assessment->'deliveries'")}) d
      WHERE d->>'node'='candidate' AND jsonb_typeof(d->'answer')='string' AND btrim(d->>'answer')<>'')) AS "hasReviewableDelivery",
  coalesce((SELECT jsonb_agg((coalesce(log.receipt,'{}'::jsonb)-'result') || jsonb_build_object('status',log.status,'requestKey',log.request_key) ORDER BY log.created_at)
    FROM assembly_tool_receipts log WHERE log.task_id=t.id AND (t.revision_number=0 OR EXISTS (
      SELECT 1 FROM task_nodes n JOIN task_plans p ON p.id=n.plan_id WHERE n.id=log.caller_id AND p.task_id=t.id AND ${currentTrialPlan}))),'[]'::jsonb) AS receipts,
  (sample.id IS NOT NULL) AS "candidateCompleted",
  coalesce((SELECT jsonb_agg(jsonb_build_object('path',e.payload->'scriptExecution'->'path','sha256',e.payload->'scriptExecution'->'sha256',
      'exitCode',e.payload->'scriptExecution'->'exitCode') ORDER BY e.occurred_at,e.sequence) ${scriptEvents}
      AND e.payload->>'runtimeStage'='package_script_completed' AND e.payload->'scriptExecution'->>'sha256' ~ '^[0-9a-f]{64}$'
      AND jsonb_typeof(e.payload->'scriptExecution'->'exitCode')='number'),'[]'::jsonb) AS "packageScriptExecutions",
  coalesce((SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object('code',e.payload->'scriptIssue'->'code','path',e.payload->'scriptIssue'->'path'))
      ORDER BY e.occurred_at,e.sequence) ${scriptEvents}
      AND e.payload->>'runtimeStage'='package_script_issue' AND e.payload->'scriptIssue'->>'code' IN ('invalid_arguments','execution_unconfirmed','exit_unconfirmed')
    ),'[]'::jsonb) AS "packageScriptIssues",
  (c.config ? 'useRuntimeNative' OR NOT coalesce(c.config->'nativeSkills' ? 'codex.imagegen',false) OR EXISTS (${nativeDeliveries('sample')})) AS "hasRequiredNativeImage",
  CASE WHEN c.config->'useRuntimeNative'='true'::jsonb THEN ${validNativeSession('sample')} END AS "hasRequiredNativeSession"
  FROM assembly_runs r JOIN tasks t ON t.id=r.task_id JOIN assembly_candidates c ON c.id=r.candidate_id
  LEFT JOIN LATERAL (SELECT n.id,n.output FROM task_nodes n JOIN task_plans p ON p.id=n.plan_id
    WHERE p.task_id=t.id AND ${currentTrialPlan} AND n.node_key='candidate' AND n.agent_id='mg-assembly-trial'
      AND n.state='completed' AND n.output->>'status'='succeeded' LIMIT 1) sample ON true
  LEFT JOIN LATERAL (SELECT id,round,criteria,assessment,decision,decided_at FROM task_acceptance_rounds
    WHERE task_id=t.id AND revision_number=t.revision_number ORDER BY round DESC LIMIT 1) latest ON true`;

type TrialAssessment = {
  acceptanceModel?:string|null;
  state:string;candidateCompleted:boolean;reviewDecision:string|null;reviewEvidenceIds:string[];hasReviewableDelivery:boolean;hasRequiredNativeImage?:boolean;hasRequiredNativeSession?:boolean|null;
  criteria:{id:string;priority:string;source?:string;when?:string}[];findings:{id:string;status:string;evidenceIds?:string[]}[];
};
export type TrialRow = Omit<TrialAssessment,'criteria'|'findings'> & {
  sampleGoal:string;
  id:string;candidateId:string;taskId:string;packageDigest:string;candidateDigest:string;feedback:string|null;accepted:boolean;
  criteria:Criterion[];findings:Finding[];assertions:Assertion[];createdAt:Date;
  reviewId:string|null;reviewRound:number|null;reviewDecidedAt:Date|null;receipts:unknown[];
  optimizations:{draftId:string;operationId:string;revision:number;state:string;feedback:string;createdAt:string}[];
};
const reviewErrors = {
  native_file_missing:'缺少与本次 Codex 生图回执匹配的归档 PNG，请恢复运行时能力后重新测试。',
  native_session_missing:'缺少与本次成功执行相符的 Codex 原生会话记录，请查看执行日志后重新测试。',
  candidate_incomplete:'没有本次生成版本执行成功的记录，请重新测试。',
  no_criteria:'缺少必需的样例验收条件，请核对工作说明后重新测试。',
  missing:'样例缺少必需的交付内容，请按逐项意见修正后重新测试。',
  unassessed:'样例缺少必需条件的核验记录，请核对工单后重新测试。',
  no_evidence:'本次样例缺少可供人工核对的交付或证据，请补充样例后重新测试。',
  needs_review:'必需项待人工核实，请查看交付成果，在本轮工单确认验收后再认可测试结果。',
} as const;
type BusinessStatus = keyof typeof reviewErrors | 'met' | 'human_confirmed';
export function businessReview(run:TrialAssessment): {status:BusinessStatus;criteriaIds:string[]} {
  if(!run.candidateCompleted) return {status:'candidate_incomplete',criteriaIds:[]};
  if(run.hasRequiredNativeSession===false) return {status:'native_session_missing',criteriaIds:[]};
  if(run.hasRequiredNativeImage===false) return {status:'native_file_missing',criteriaIds:[]};
  const required=run.criteria.filter(c=>c.priority==='required');
  if(!required.length&&run.acceptanceModel==='package_expectations'&&run.hasReviewableDelivery){
    return {status:run.state==='accepted'&&run.reviewDecision==='accept'?'human_confirmed':'needs_review',criteriaIds:[]};
  }
  if(!required.length) return {status:'no_criteria',criteriaIds:[]};
  const findings=new Map(run.findings.map(f=>[f.id,f]));
  const applicable=required.filter(c=>!verifiedUntriggered(c,findings.get(c.id),run.reviewEvidenceIds));
  if(!applicable.length)return {status:'no_criteria',criteriaIds:required.map(c=>c.id)};
  const unresolved=applicable.filter(c=>findings.get(c.id)?.status!=='met').map(c=>c.id);
  if(!unresolved.length) return {status:'met',criteriaIds:[]};
  const missing=unresolved.filter(id=>findings.get(id)?.status==='missing');
  if(missing.length) return {status:'missing',criteriaIds:missing};
  const unassessed=unresolved.filter(id=>findings.get(id)?.status!=='uncertain');
  if(unassessed.length) return {status:'unassessed',criteriaIds:unassessed};
  const withoutEvidence=unresolved.filter(id=>!run.hasReviewableDelivery &&
    !findings.get(id)?.evidenceIds?.some(e=>run.reviewEvidenceIds.includes(e)));
  if(withoutEvidence.length) return {status:'no_evidence',criteriaIds:withoutEvidence};
  return {status:run.state==='accepted' && run.reviewDecision==='accept'?'human_confirmed':'needs_review',criteriaIds:unresolved};
}
export function verifyBusinessCriteria(run:TrialAssessment) {
  const {status}=businessReview(run);
  if(status!=='met' && status!=='human_confirmed') throw new ConflictException(reviewErrors[status]);
}
export function optimizationNeedsFeedback(run:{state:string;assertions:{passed:boolean}[];findings:{status:string}[]}) {
  return !['failed','planning_failed'].includes(run.state)
    && !run.assertions.some(check=>check.passed===false)
    && !run.findings.some(item=>item.status==='missing' || item.status==='uncertain');
}
export function trialReport(row:TrialRow) {
  const {candidateDigest,reviewEvidenceIds,hasReviewableDelivery,sampleGoal,...result}=row;
  return {...result,businessReview:businessReview(row),deliveryGaps:trialDeliveryGaps(sampleGoal,row.criteria,row.findings),
    optimizationNeedsFeedback:optimizationNeedsFeedback(row)};
}
export class AssemblyTrials {
  constructor(private db:DataSource,private workspaces:TaskWorkspaceService,private inputs:TaskInputService,private sessions:TaskSessionService,
    private scheduler:TaskSchedulerService,private activities:TaskActivityService,private assemblyRoot:string,private transactions:TransactionsService,
    private resources:import('./resources.service.js').AssemblyResourcesService) {}
  async create(draftId:string,raw:unknown,inputOwner=TASK_INPUT_OWNER) {
    const body=record(raw),candidateId=required(body.candidateId,'候选编号',80),requestKey=required(body.requestId,'请求编号',160);
    const goal=required(body.goal,'样例需求'),inputIds=stringList(body.inputIds,'测试附件',100),input=record(body.input??{});
    const acceptanceStage=body.acceptanceStage;
    const trialMode=body.trialMode===undefined?'standalone':body.trialMode;
    if(typeof trialMode!=='string'||!Object.hasOwn(workOrderCapabilities.trialModes,trialMode)) throw new BadRequestException('请选择独立试跑或在测试事务中试跑。');
    if(Object.hasOwn(body,'transactionId')) throw new BadRequestException('测试事务由中台按封存候选绑定。');
    if(acceptanceStage!==undefined&&acceptanceStage!=='preview'&&acceptanceStage!=='submit')throw new BadRequestException('历史试跑阶段参数无效。');
    if(Object.hasOwn(input,'referenceMaterials')||Object.hasOwn(input,'brief')) throw new BadRequestException('需求和附件请分别通过 goal 和 inputIds 提交。');
    // Omitting the default preserves request-key replay for older desktop clients.
    const payload={candidateId,goal,inputIds,input,...(acceptanceStage==='submit'?{acceptanceStage}: {}),
      ...(trialMode==='test_transaction'?{trialMode}:{})},digest=fingerprint(payload);
    const [candidate]=await this.db.query(`SELECT c.* FROM assembly_candidates c JOIN assembly_drafts d ON d.id=c.draft_id
      WHERE c.id=$1 AND c.draft_id=$2 AND d.deleted_at IS NULL`,[candidateId,draftId]);
    if(!candidate) throw new NotFoundException('没有找到候选快照。');
    const previous=await this.replayed(candidateId,requestKey,digest);
    if(previous) return previous;
    const files=await sourceFiles(candidate.package_path,candidate.package_digest);
    const inputSchema=JSON.parse(files.find(f=>f.path==='schemas/input.schema.json')!.content);
    try {
      checkContract(toTypeBoxSchema(inputSchema),{...input,brief:goal,referenceMaterials:[]},'测试输入');
    } catch(error) {
      throw new BadRequestException(error instanceof Error?error.message:'测试输入与当前智能体的字段约定不符。');
    }
    const config:DraftConfig=candidate.config;
    const {grants,versions}=await authorizeIntake(this.db,{authorizedCapabilities:config.capabilities});
    const runId=randomUUID(),taskId=randomUUID();
    const transactionId=trialMode==='test_transaction'?await this.transactions.openCandidateTransaction(candidateId,config.displayName,config.version):null;
    let prepared=false;
    try {
      const result=await this.db.transaction(async manager=>{
        await manager.query('SELECT pg_advisory_xact_lock(hashtextextended($1,812))',[candidateId+':'+requestKey]);
        const existing=await this.replayed(candidateId,requestKey,digest,manager);
        if(existing) return existing;
        const [draft]=await manager.query('SELECT id FROM assembly_drafts WHERE id=$1 AND deleted_at IS NULL FOR SHARE',[draftId]);
        if(!draft) throw new NotFoundException('草稿已移除。');
        await lockAuthorizedPins(manager,versions);
        const workspace=await this.workspaces.create({id:taskId,goal,acceptanceMode:'platform_auto',transactionId:transactionId??undefined});
        prepared=true;
        await manager.query(`INSERT INTO tasks(id,goal,acceptance_mode,state,workspace_path,source_system,authorized_capabilities,delegated_capabilities,authorized_dataset_ids,capability_versions,authorized_mcp_tools,transaction_id)
          VALUES($1,$2,'platform_auto','assembly_preparing',$3,'qizhi_desktop',$4,$5,$6,$7::jsonb,$8,$9)`,
          [taskId,goal,workspace.root,[trialCapability,...grants],grants,config.useRuntimeNative&&!config.datasetIds.length?null:config.datasetIds,JSON.stringify(versions),config.mcpTools,transactionId]);
        await manager.query(`INSERT INTO assembly_runs(id,candidate_id,task_id,package_digest,request_key,fingerprint) VALUES($1,$2,$3,$4,$5,$6)`,[runId,candidateId,taskId,candidate.package_digest,requestKey,digest]);
        await enqueue(manager,draftId,candidate.revision,'trial',runId,payload,{description:'',config,messages:[],taskId,candidateId,goal,inputIds,input,
          ...(inputOwner!==TASK_INPUT_OWNER && {inputOwner}),
          ...(acceptanceStage&&config.acceptanceModel!=='package_expectations'?{acceptanceStage}: {})},runId);
        return {id:runId,taskId,state:'assembly_preparing',trialMode,transactionId};
      });
      prepared=false;
      if(result.taskId===taskId) await this.activities.append({taskId,kind:'trial_received',state:'assembly_preparing',source:'control_plane',message:'已建立测试工单，正在保存样例附件并检查智能体的固定用例。',detail:{candidateId,trialMode,transactionId}});
      return result;
    } catch(error) {
      if(prepared) await this.workspaces.removeTaskWorkspace(taskId,transactionId??undefined);
      throw error;
    }
  }
  private async replayed(candidate:string,key:string,digest:string,db:Pick<EntityManager,'query'>=this.db) {
    const [run]=await db.query(`SELECT r.id,r.task_id AS "taskId",r.fingerprint,t.state,t.transaction_id AS "transactionId" FROM assembly_runs r JOIN tasks t ON t.id=r.task_id WHERE r.candidate_id=$1 AND r.request_key=$2`,[candidate,key]);
    if(!run) return;
    if(run.fingerprint!==digest) throw new ConflictException('请求编号已用于不同样例。');
    return {id:run.id,taskId:run.taskId,state:run.state,transactionId:run.transactionId,trialMode:run.transactionId?'test_transaction':'standalone'};
  }
  async prepare(op:Operation,signal:AbortSignal,progress:(m:string)=>Promise<void>) {
    const {taskId,candidateId,goal,inputIds,input}=op.snapshot;
    if(!taskId||!candidateId||!goal) throw new Error('试跑记录缺少候选或工单。');
    const [c]=await this.db.query(`SELECT c.*,t.transaction_id AS "transactionId" FROM assembly_candidates c
      JOIN assembly_runs r ON r.candidate_id=c.id AND r.package_digest=c.package_digest
      JOIN tasks t ON t.id=r.task_id LEFT JOIN factory_transactions ft ON ft.id=t.transaction_id
      WHERE c.id=$1 AND r.id=$2 AND t.id=$3 AND (t.transaction_id IS NULL OR ft.test_candidate_id=c.id)`,[candidateId,op.id,taskId]);
    if(!c) throw new Error('工单与试跑候选或测试事务归属不符。');
    const platformFailure=async(error:unknown)=>{
      signal.throwIfAborted();
      if(c.config.acceptanceModel==='package_expectations'){
        const failure:Assertion={category:'platform',required:true,passed:false,name:'智能体包平台规范',
          message:error instanceof Error?error.message:'无法读取或执行本次封存包。'};
        await this.db.query('UPDATE assembly_runs SET assertions=$2::jsonb WHERE id=$1',[op.id,JSON.stringify([failure])]);
      }
      throw error;
    };
    await verifyCandidate(c.package_path,c.package_digest).catch(platformFailure);
    const transaction=c.transactionId?transactionBrief(await this.transactions.context(c.transactionId)):undefined;
    await this.inputs.withFrozenUploads(taskId,inputIds??[],op.snapshot.inputOwner??TASK_INPUT_OWNER,async(manager,freeze)=>{
      const [task]=await manager.query('SELECT state FROM tasks WHERE id=$1',[taskId]);
      if(task.state!=='assembly_preparing') return;
      const [saved]=await manager.query('SELECT id FROM task_plans WHERE task_id=$1',[taskId]);
      if(saved) return;
      const files=await freeze();
      const summary={intent:'assembly_trial',summary:'使用选定的智能体包执行本次样例。',deliverables:[goal],assumptions:[],risks:[]};
      const plan={version:'v1',revisionNumber:0,...(transaction?{transaction}:{}),planner:summary,nodeReasons:{candidate:'使用本次生成的代码和工单样例测试智能体。'},nodes:[
        {id:'candidate',type:'agent_call',capability:trialCapability,agentId:trialAgent,agentVersion:trialVersion,dependsOn:[],
          input:{...input,brief:goal,referenceMaterials:[]},taskInputBindings:files.map(f=>({inputId:f.id,target:'referenceMaterials',format:'task_input_paths'})),workspace:{mode:'isolated'}},
        {id:'end',type:'end',dependsOn:['candidate']}]};
      await manager.query("INSERT INTO task_plans(id,task_id,version,plan,state) VALUES($1,$2,1,$3::jsonb,'compiled')",[randomUUID(),taskId,JSON.stringify(plan)]);
      await manager.query('UPDATE tasks SET current_plan_version=1,planner_summary=$2::jsonb WHERE id=$1',[taskId,JSON.stringify(summary)]);
      await writeFile(await this.workspaces.resolveTaskPath(taskId,'plans/compiled-plan-v1.json'),JSON.stringify(plan,null,2)+'\n',{mode:0o600});
    });
    const [run]=await this.db.query('SELECT t.state,r.assertions FROM assembly_runs r JOIN tasks t ON t.id=r.task_id WHERE r.id=$1',[op.id]);
    if(run.state==='assembly_preparing') {
      let assertions: Awaited<ReturnType<typeof runAssertions>> = run.assertions;
      if(!assertions.length) {
        await progress('正在逐项运行智能体的固定测试。');
        assertions=await runAssertions({packagePath:c.package_path,expectedDigest:c.package_digest,workspacePath:join(this.assemblyRoot,'tests',op.id),
          resolveResources:refs=>this.resources.resolvePins(refs),signal,onProgress:progress}).catch(platformFailure);
        signal.throwIfAborted();
        await this.db.query('UPDATE assembly_runs SET assertions=$2::jsonb WHERE id=$1',[op.id,JSON.stringify(assertions)]);
        await this.activities.append({taskId,kind:'trial_assertions',state:'assembly_preparing',source:'control_plane',message:'固定测试已完成，可查看各项检查结果。',detail:{assertions}});
      }
      const requiredChecks=assertions.filter(check=>check.required);
      const failures=requiredChecks.filter(check=>!check.passed);
      if(!requiredChecks.length || failures.length) {
        const reason=failures.length
          ? failures.slice(0,3).map(check=>check.name+'（'+check.message+'）').join('、')
          : '没有可验证的必需测试';
        throw new Error('实际样例未启动。请修正智能体并重新生成。固定测试未通过：'+reason);
      }
      signal.throwIfAborted();
      const [,advanced]=await this.db.query("UPDATE tasks SET state='planned',updated_at=now() WHERE id=$1 AND state='assembly_preparing'",[taskId]);
      if(!advanced) return;
      await this.sessions.append(taskId,{kind:'trial_dispatch',message:'代码与固定测试已核验，开始执行用户样例。',detail:{candidateId}});
    }
    await this.scheduler.advance(taskId);
  }
  async accept(draft:string,id:string,raw:unknown) {
    const body=record(raw??{}),feedback=field(body.feedback,'验收意见',4000);
    return this.db.transaction(async manager=>{
      const [editable]=await manager.query('SELECT id FROM assembly_drafts WHERE id=$1 AND deleted_at IS NULL FOR SHARE',[draft]);
      if(!editable) throw new NotFoundException('未找到该装配草稿。');
      const [r]=await manager.query(runView+' WHERE c.draft_id=$1 AND r.id=$2 FOR UPDATE OF r,t',[draft,id]);
      if(!r) throw new NotFoundException('未找到该工单。');
      if((body.candidateId!==undefined && body.candidateId!==r.candidateId) ||
        (body.packageDigest!==undefined && body.packageDigest!==r.packageDigest))
        throw new ConflictException('试跑记录与所选候选快照不匹配。');
      if(body.reviewId!==undefined && body.reviewId!==r.reviewId)
        throw new ConflictException('验收轮次已变化，请刷新测试记录后重试。');
      assertTestedSnapshot({id:r.candidateId,packageDigest:r.candidateDigest},r);
      if(!['accepted','awaiting_review'].includes(r.state)) throw new ConflictException('试跑尚未完成。');
      const recognizesCurrent=r.acceptanceModel==='package_expectations'&&r.state==='awaiting_review'&&
        body.reviewId===r.reviewId&&body.candidateId===r.candidateId&&body.packageDigest===r.packageDigest&&businessReview(r).status==='needs_review';
      if(!recognizesCurrent)verifyBusinessCriteria(r);
      if(r.accepted && r.state==='accepted') return {accepted:true,state:r.state,feedback:r.feedback};
      if(r.state==='awaiting_review') {
        const [,changed]=await manager.query("UPDATE task_acceptance_rounds SET decision='accept',decided_at=now() WHERE id=$1 AND task_id=$2 AND decision IS NULL",[r.reviewId,r.taskId]);
        if(!changed) throw new ConflictException('验收轮次已变化，请刷新测试记录后重试。');
        await manager.query("UPDATE tasks SET state='accepted',updated_at=now() WHERE id=$1",[r.taskId]);
      }
      await manager.query('UPDATE assembly_runs SET accepted=true,feedback=$2 WHERE id=$1',[id,feedback]);
      await manager.query("INSERT INTO task_activity_events(task_id,kind,state,message,source) VALUES($1,'trial_user_accepted','accepted','装配者认可了本次样例交付。','control_plane')",[r.taskId]);
      return {accepted:true,state:'accepted',feedback};
    });
  }
}
