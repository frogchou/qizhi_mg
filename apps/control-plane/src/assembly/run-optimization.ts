import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { EntityManager } from 'typeorm';
import { nextReleaseVersion } from '../registry/next-release-version.js';
import { enqueue, type Snapshot } from './operations.js';
import { completeConfig, field, fingerprint, required, type DraftConfig } from './rules.js';
import { optimizationNeedsFeedback, runView, type TrialRow } from './trials.js';
import { candidateSource, checkAssemblyTarget, upgradeDraft } from './upgrade.js';
import { latestGenerationFailure } from './generation-history.js';
import { DraftWorkspaces, frozenWorkspace, workspaceSelection } from './draft-workspaces.js';
import { checkFixedCasePolicy, fixedCaseSelection, promotionRequest } from './fixed-case-selection.js';

type Draft = {id:string;revision:number;description:string;config:DraftConfig;baseRelease:Pick<DraftConfig,'agentId'|'version'>|null;deletedAt:Date|null};
type Candidate = {id:string;revision:number;config:DraftConfig;releaseState:string|null;releaseAgent:string|null;releaseVersion:string|null;releaseRun:string|null};
type Receipt = {draftId:string;operationId:string;state:string;revision:number};
const completedTestStates = ['accepted','awaiting_review','failed','planning_failed','cancelled'];

async function repairTarget(m:EntityManager,draft:Draft,source:Candidate,packageDigest:string) {
  if(source.releaseState==='registering')
    throw new ConflictException('该版本正在登记，请等待登记完成后从测试记录优化。');
  if(source.releaseState==='registered') {
    // Publication takes the same identity lock. Concurrent repairs choose independent working versions.
    await m.query('SELECT pg_advisory_xact_lock(hashtextextended($1,914))',[source.releaseAgent]);
    const upgrade=await upgradeDraft(m,{agentId:source.releaseAgent,version:source.releaseVersion,candidateId:source.id,
      packageDigest,runId:source.releaseRun},undefined);
    const open=await m.query<{version:string}[]>(`SELECT DISTINCT config->>'version' AS version FROM assembly_drafts
      WHERE deleted_at IS NULL AND config->>'agentId'=$1`,[upgrade.config.agentId]);
    const reserved=new Set(open.map(d=>d.version));
    while(reserved.has(upgrade.config.version)) upgrade.config.version=nextReleaseVersion([upgrade.config.version],999_999_999);
    const id=randomUUID();
    await m.query('INSERT INTO assembly_drafts(id,description,config,base_release) VALUES($1,$2,$3::jsonb,$4::jsonb)',
      [id,upgrade.description,JSON.stringify(upgrade.config),JSON.stringify(upgrade.baseRelease)]);
    return {id,revision:1,config:upgrade.config,description:upgrade.description};
  }
  if(draft.deletedAt) throw new ConflictException('这份草稿已移除，请从已登记版本打开测试记录，或选择仍在编辑的草稿。');
  if(draft.revision!==source.revision || fingerprint(draft.config)!==fingerprint(source.config))
    throw new ConflictException('草稿在此次生成后已有修改，请在当前草稿重新生成并测试后再优化。');
  // Compare the actual sealed authorization and commission with the draft before reusing its revision.
  try {
    const files=await candidateSource(m,source.id,packageDigest);
    if(fingerprint(JSON.parse(files.find(f=>f.path==='assembly.json')!.content))!==fingerprint(draft.config)) throw new Error();
  } catch {
    throw new ConflictException('无法核验本次测试的封存包，请检查归档后重试。');
  }
  completeConfig(draft.config);
  await checkAssemblyTarget(m,draft.config,draft.baseRelease,true);
  return draft;
}

// Only the fields used by the generating model leave the selected review. Keep the limits of the acceptance protocol.
function snapshotReview(run:TrialRow):NonNullable<Snapshot['optimizationReview']> {
  const text=(value:unknown,length:number)=>typeof value==='string'?value.slice(0,length):'';
  return {
    criteria:run.criteria.slice(0,30).map(c=>({id:text(c.id,80),priority:c.priority,requirement:text(c.requirement,300),basis:text(c.basis,1500)})),
    findings:run.findings.slice(0,30).map(f=>({id:text(f.id,80),status:f.status,reason:text(f.reason,500),
      evidenceIds:Array.isArray(f.evidenceIds)?f.evidenceIds.slice(0,110).map(ref=>text(ref,18)):[]})),
    state:run.state,reviewDecision:run.reviewDecision,reviewRound:run.reviewRound,
    feedback:run.feedback===null?null:text(run.feedback,4000),
  };
}

export async function enqueueRunOptimization(m:EntityManager,sourceDraftId:string,runId:string,body:Record<string,unknown>,expected:number,workspaces:DraftWorkspaces):Promise<Receipt> {
  const key=required(body.requestId,'请求编号',160), candidateId=required(body.candidateId,'候选编号',100);
  const packageDigest=required(body.packageDigest,'包摘要',100), feedback=field(body.feedback,'优化意见',4000);
  const selection=fixedCaseSelection(body.fixedCaseSelection),promotion=promotionRequest(body.promoteFixedCase);
  const payload={runId,candidateId,packageDigest,revision:expected,feedback,...(body.reviewId!==undefined && {reviewId:body.reviewId}),
    ...(selection&&{fixedCaseSelection:selection}),...(promotion&&{promoteFixedCase:promotion})};
  const requestKey='optimize:'+key;
  const [draft]=await m.query<Draft[]>(`SELECT id,revision,description,config,base_release AS "baseRelease",deleted_at AS "deletedAt"
    FROM assembly_drafts WHERE id=$1 FOR UPDATE`,[sourceDraftId]);
  if(!draft) throw new NotFoundException('未找到该装配草稿。');
  const [saved]=await m.query<(Receipt & {fingerprint:string})[]>(`SELECT o.id AS "operationId",o.draft_id AS "draftId",o.revision,o.state,o.fingerprint
    FROM assembly_operations o JOIN assembly_runs r ON r.id=o.optimization_run_id JOIN assembly_candidates c ON c.id=r.candidate_id
    WHERE c.draft_id=$1 AND o.request_key=$2`,[sourceDraftId,requestKey]);
  if(saved) {
    if(saved.fingerprint!==fingerprint(payload)) throw new ConflictException('请求编号已用于不同的优化，请刷新测试记录后重试。');
    return {operationId:saved.operationId,draftId:saved.draftId,revision:saved.revision,state:saved.state};
  }
  if(draft.revision!==expected) throw new ConflictException('草稿已有更新，请刷新测试记录后再优化。');
  const [run]=await m.query<TrialRow[]>(runView+' WHERE c.draft_id=$1 AND r.id=$2 FOR SHARE OF r,t',[sourceDraftId,runId]);
  if(!run) throw new NotFoundException('未找到该草稿的测试记录。');
  if(run.candidateId!==candidateId || run.packageDigest!==packageDigest || run.candidateDigest!==packageDigest)
    throw new ConflictException('试跑记录与所选候选快照不匹配。');
  if(body.reviewId!==undefined && body.reviewId!==run.reviewId)
    throw new ConflictException('验收轮次已变化，请刷新测试记录后重试。');
  if(!completedTestStates.includes(run.state))
    throw new ConflictException('本次测试仍在进行，请等测试结束或出现验收结果后再优化。');
  if(!feedback && !promotion && !selection && optimizationNeedsFeedback(run))
    throw new BadRequestException('请填写希望改进的内容，再按本次测试反馈优化。');
  const [source]=await m.query<Candidate[]>(`SELECT c.id,c.revision,c.config,r.state AS "releaseState",r.agent_id AS "releaseAgent",
    r.version AS "releaseVersion",r.run_id AS "releaseRun" FROM assembly_candidates c
    LEFT JOIN assembly_releases r ON r.candidate_id=c.id WHERE c.id=$1`,[candidateId]);
  const target=await repairTarget(m,draft,source,packageDigest);
  await checkFixedCasePolicy(m,{candidateId,packageDigest},target.config,selection,promotion);
  if(target.id!==draft.id) await workspaces.inheritInputs(m,target.id,candidateId);
  const workspace=frozenWorkspace(await workspaceSelection(m,target.id));
  if(workspace.candidateId && workspace.candidateId!==candidateId)
    throw new ConflictException('当前草稿采用了另一次生成的代码，请从当前候选的测试记录发起优化。');
  const id=randomUUID();
  const message={role:'user',content:feedback || (selection||promotion?'请按本次选择更新版本固定用例。':'请根据这次测试的失败记录和验收发现优化。'),requestId:key,operationId:id,sourceRunId:runId};
  const op=await enqueue(m,target.id,target.revision,'generate',requestKey,payload,{
    config:target.config,description:target.description,messages:[message],workspace,priorCandidateId:candidateId,priorPackageDigest:packageDigest,
    priorRunId:runId,priorReviewId:run.reviewId,optimizationFeedback:feedback,optimizationReview:snapshotReview(run),
    regressionCandidateId:candidateId,regressionPackageDigest:packageDigest,...await latestGenerationFailure(m,target.id,target.config),
    ...(selection&&{fixedCaseSelection:selection}),...(promotion&&{promoteFixedCase:{...promotion,runId}}),
  },id);
  await m.query('UPDATE assembly_drafts SET messages=messages||$2::jsonb,updated_at=now() WHERE id=$1',[target.id,JSON.stringify([message])]);
  return {draftId:target.id,operationId:op.id,state:op.state,revision:target.revision};
}
