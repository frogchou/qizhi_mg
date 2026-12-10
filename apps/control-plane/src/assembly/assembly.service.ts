import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, rename, rm, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import type { DataSource, EntityManager } from 'typeorm';
import { workOrderCapabilities } from '../../../../packages/agent-protocol/src/work-order-capabilities.js';
import { proposeConfig, generateCandidate } from '../../../../packages/assembled-agent/src/generator.js';
import { checkedOperatorPlan, migrateOperatorFixtures, observeOperatorTransports, type OperatorRegressionAudit, type OperatorRegressionPlan } from '../../../../packages/assembled-agent/src/operator-regression.js';
import { checkedOperatorSource, matchesSourceSelection, type OperatorSource } from '../../../../packages/assembled-agent/src/operator-source.js';
import { historicalGenerationMessage } from '../../../../packages/assembled-agent/src/generation-feedback.js';
import { readSnapshot, sourceFiles, verifyCandidate, compatibleEnvironment } from '../../../../packages/assembled-agent/src/package.js';
import type { CodexRunner } from '../../../../packages/codex-runtime/src/index.js';
import { FactoryDatasets, datasetChoices } from '../factory/factory-resources.js';
import type { TaskRuntimeConfig } from '../tasks/tasks.service.js';
import { CapabilityCatalogService } from '../planning/capability-catalog.service.js';
import type { NodeManagerClient, RegistryService } from '../registry/registry.service.js';
import type { AssemblyResourcesService } from './resources.service.js';
import { AssemblyOperations, enqueue, type Operation } from './operations.js';
import { fixedConfirmationPreview } from './quote-publication.js';
import { observeQuoteFixtureTransport } from './quote-fixture-transport.js';
import { enqueueRunOptimization } from './run-optimization.js';
import { checkFixedCasePolicy, fixedCaseBaseline, fixedCaseSelection } from './fixed-case-selection.js';
import { packageExpectations, type AssemblyConfig } from '../../../../packages/assembled-agent/src/types.js';
import { AssemblyTrials, runView, trialReport, verifyBusinessCriteria } from './trials.js';
import { assertPublishable, completeConfig, editedDraft, field, fingerprint, newDraft, record, required, selections } from './rules.js';
import { previousTrial } from './previous-inspection.js';
import { priorOfflineCheck, retryProposal, sameGenerationInput } from './retry-proposal.js';
import { generationHistory, generationRequest } from './generation-history.js';
import { completeAssistantTurn } from './assistant-turn.js';
import { DraftWorkspaces, frozenWorkspace, workspaceSelection } from './draft-workspaces.js';
import { NativeSkillCatalog } from './native-skills.js';
import { candidateSource, checkAssemblyTarget, matchesRelease, publishedAssembly, upgradeDraft } from './upgrade.js';

const draftFields='id,revision,description,config,suggestions,messages,base_release AS "baseRelease",updated_at AS "updatedAt"';
const candView=`SELECT c.id,c.revision,c.config,c.config->>'agentId' AS "agentId",c.config->>'version' AS version,c.package_digest AS "packageDigest",
  c.created_at AS "createdAt",c.build_environment AS "buildEnvironment",c.trial_concerns AS "trialConcerns",coalesce(v.status,rel.state) AS "releaseStatus",rel.run_id AS "publishedRunId"
  FROM assembly_candidates c LEFT JOIN assembly_releases rel ON rel.candidate_id=c.id LEFT JOIN agent_versions v ON v.agent_id=rel.agent_id AND v.version=rel.version`;
const emptyPath=(error:unknown)=>Boolean(error&&typeof error==='object'&&'code' in error&&error.code==='ENOENT');
async function exists(path:string) {try{return (await stat(path)).isDirectory();}catch(e){if(emptyPath(e))return false;throw e;}}
function revision(input:unknown) {if(!Number.isInteger(input)||Number(input)<1) throw new BadRequestException('需要草稿修订号。');return Number(input);}
function requireCurrent(draft:{revision:number},expected:number) {if(draft.revision!==expected) throw new ConflictException({message:'草稿已有更新，请刷新后再保存。',revision:draft.revision});}

export class AssemblyService {
  private jobs:AssemblyOperations;
  private datasets:FactoryDatasets;
  private native:NativeSkillCatalog;
  readonly root:string;
  readonly workspaces:DraftWorkspaces;
  constructor(private db:DataSource,private runtime:TaskRuntimeConfig,private resources:AssemblyResourcesService,private registry:RegistryService,
    readonly trials:AssemblyTrials,node:Pick<NodeManagerClient,'probeNative'>,private model?:CodexRunner) {
    this.root=process.env.MG_ASSEMBLY_ROOT||join(dirname(runtime.workspaceRoot),'assembly');
    this.workspaces=new DraftWorkspaces(db,this.root);
    this.datasets=new FactoryDatasets(runtime);
    this.native=new NativeSkillCatalog(node);
    this.jobs=new AssemblyOperations(db,(...args)=>this.execute(...args));
  }
  start(){this.jobs.start();void this.recoverReleases().catch(e=>console.error('[assembly] release recovery',e.message));}
  onModuleDestroy(){return this.jobs.close();}
  async knowledgeDirectory(){
    const {items,connection,systems}=await this.datasets.snapshot();
    return {items:datasetChoices({items,connection,systems}).map(d=>({id:d.id,token:d.id,kind:'knowledge-base',name:d.name,label:!d.id.startsWith('system:')&&systems?.length&&systems.length>1?(systems.find(s=>s.id===d.systemId)?.name??d.systemId)+' / '+d.name:d.name,description:d.description??'',
      version:null,state:'active',available:true,documentCount:d.documentCount,chunkCount:d.chunkCount})),
      connection:{status:connection.status,configuredCount:connection.configuredCount,visibleCount:connection.visibleCount}};
  }
  async options(includeCapabilitySchemas=false){
    const [chosen,catalog,datasets,nativeSkills,runtimeNative]=await Promise.all([this.resources.options(),new CapabilityCatalogService(this.db).listReady(),this.datasets.snapshot(),this.native.list(),this.native.runtime()]);
    return {...chosen,supportsPartialResourceSelections:true,nativeSkills,runtimeNative,capabilities:catalog.map(c=>({
      id:c.capability,label:c.displayName,description:c.description??'',version:c.version,effect:c.effect,
      ...(includeCapabilitySchemas && {agentId:c.agentId,inputSchema:c.inputSchema,resultSchema:c.resultSchema}),
    })),datasets:datasetChoices(datasets),connection:datasets.connection};
  }
  async list(){return {items:await this.db.query('SELECT '+draftFields+' FROM assembly_drafts WHERE deleted_at IS NULL AND external_package_digest IS NULL ORDER BY updated_at DESC')};}
  async create(raw:unknown){
    const body=record(raw),id=randomUUID();
    const upgrade=body.baseRelease==null?null:await upgradeDraft(this.db.manager,body.baseRelease,body.config);
    const config=upgrade?.config??newDraft(body.config);
    const description=upgrade?.description??(field(body.description,'原始需求')||config.description);
    if(!upgrade) await checkAssemblyTarget(this.db.manager,config,null);
    await this.db.transaction(async m=>{
      const autoSelect=upgrade?[]:selections.filter(key=>!Object.hasOwn(record(body.config??{}),key));
      await m.query('INSERT INTO assembly_drafts(id,description,config,base_release,suggestions) VALUES($1,$2,$3::jsonb,$4::jsonb,$5::jsonb)',
        [id,description,JSON.stringify(config),upgrade?.baseRelease??null,JSON.stringify({autoSelect})]);
      if(upgrade) await this.workspaces.inheritInputs(m,id,upgrade.baseRelease.candidateId);
    });
    await this.workspaces.view(id);
    return this.detail(id);
  }
  private async draft(id:string,manager?:EntityManager){
    const [draft]=await (manager??this.db).query('SELECT '+draftFields+',workspace_edit_request AS "workspaceEditRequest" FROM assembly_drafts WHERE id=$1 AND deleted_at IS NULL'+(manager?' FOR UPDATE':''),[id]);
    if(!draft) throw new NotFoundException('未找到该装配草稿。');return draft;
  }
  async detail(id:string){
    const [draft]=await this.db.query(`SELECT ${draftFields},deleted_at AS "deletedAt",coalesce(workspace_candidate_id,
      (SELECT r.candidate_id FROM assembly_releases r WHERE r.agent_id=assembly_drafts.base_release->>'agentId'
       AND r.version=assembly_drafts.base_release->>'version' AND r.state='registered')) AS "workspaceCandidateId"
      FROM assembly_drafts WHERE id=$1`,[id]);
    if(!draft)throw new NotFoundException('未找到该装配草稿。');
    const [ops,candidates,runs]=await Promise.all([
      this.db.query(`SELECT o.id,o.revision,o.kind,o.state,o.message,o.created_at AS "createdAt",o.updated_at AS "updatedAt",
        CASE WHEN r.id IS NOT NULL THEN jsonb_build_object('draftId',c.draft_id,'candidateId',r.candidate_id,'runId',r.id,
          'packageDigest',r.package_digest) END AS "optimizationSource"
        FROM assembly_operations o LEFT JOIN assembly_runs r ON r.id=o.optimization_run_id LEFT JOIN assembly_candidates c ON c.id=r.candidate_id
        WHERE o.draft_id=$1 ORDER BY o.created_at DESC`,[id]),
      this.db.query(candView+' WHERE c.draft_id=$1 ORDER BY c.created_at DESC',[id]),this.db.query(runView+' WHERE c.draft_id=$1 ORDER BY r.created_at DESC',[id])]);
    const messages=draft.messages.map((entry:{role:string;content:string})=>{
      if(entry.role!=='assistant'||!entry.content.startsWith('生成失败。'))return entry;
      const original=entry.content.slice('生成失败。'.length),message=historicalGenerationMessage(original);
      return message===original?entry:{...entry,content:message};
    });
    return {...draft,trialModes:Object.keys(workOrderCapabilities.trialModes),supportsFixedCaseSelection:true,supportsPartialResourceSelections:true,supportedRegressionMigrationVersions:[1],supportsWorkspaceBusinessSource:true,supportedInheritedContractVersions:[1],messages,operations:ops.map((op:{state:string;kind:string;message:string})=>op.kind==='generate'&&op.state==='failed'&&op.message
      ?{...op,message:historicalGenerationMessage(op.message)}:op),candidates,runs:runs.map(trialReport)};
  }
  async fixedCaseBaseline(id:string) {
    return {baseline:await fixedCaseBaseline(this.db.manager,await workspaceSelection(this.db.manager,id))};
  }
  async save(id:string,raw:unknown) {
    const body=record(raw),expected=revision(body.revision),description=field(body.description,'原始需求');
    await this.db.transaction(async m=>{
      const draft=await this.draft(id,m);requireCurrent(draft,expected);
      const config=editedDraft(body.config,draft.config);
      if(body.baseRelease!==undefined && !matchesRelease(body.baseRelease,draft.baseRelease))
        throw new BadRequestException('草稿的来源版本和发布记录不可更换。');
      const suggestions={...draft.suggestions};
      if(Array.isArray(suggestions.autoSelect))suggestions.autoSelect=suggestions.autoSelect.filter((key:typeof selections[number])=>
        !Object.hasOwn(record(body.config),key));
      if(fingerprint([description,config,suggestions])===fingerprint([draft.description,draft.config,draft.suggestions])) return;
      await checkAssemblyTarget(m,config,draft.baseRelease);
      let scope=draft.workspaceEditRequest;
      if(description!==draft.description) scope=description;
      else {
        const fields=(['description','workflow','criteria','capability'] as const).filter(key=>fingerprint(config[key]??null)!==fingerprint(draft.config[key]??null));
        if(fields.length) scope='依据本次手工修改的字段执行：'+JSON.stringify(Object.fromEntries(fields.map(key=>[key,config[key]])));
      }
      await m.query('UPDATE assembly_drafts SET config=$2::jsonb,description=$3,workspace_edit_request=$4,suggestions=$5::jsonb,revision=revision+1,updated_at=now() WHERE id=$1',
        [id,JSON.stringify(config),description,scope,JSON.stringify(suggestions)]);
    });return this.detail(id);
  }
  async remove(id:string,raw:unknown) {
    const expected=revision(record(raw).revision);
    return this.db.transaction(async m=>{
      const [draft]=await m.query('SELECT revision,deleted_at FROM assembly_drafts WHERE id=$1 FOR UPDATE',[id]);
      if(!draft) throw new NotFoundException('未找到该装配草稿。');
      requireCurrent(draft,expected);
      if(draft.deleted_at) return {id,state:'deleted'};
      // A trial owns its sealed package and work order. A question can stay open after the editor is archived.
      const blockers=await m.query<{kind:string;state:string;operationId:string|null;taskId:string|null}[]>(`
        SELECT o.kind,o.state,o.id AS "operationId",o.snapshot->>'taskId' AS "taskId"
        FROM assembly_operations o WHERE o.draft_id=$1 AND o.state IN ('queued','running')
        UNION ALL
        SELECT 'trial',t.state,NULL,t.id FROM assembly_runs r
        JOIN assembly_candidates c ON c.id=r.candidate_id JOIN tasks t ON t.id=r.task_id
        WHERE c.draft_id=$1
          AND NOT EXISTS (SELECT 1 FROM assembly_operations o WHERE o.id=r.id AND o.state IN ('queued','running'))
          AND (t.state NOT IN ('accepted','failed','cancelled','planning_failed','awaiting_review','awaiting_user_input')
            OR (t.state='awaiting_user_input' AND EXISTS (
              SELECT 1 FROM task_plans p JOIN task_nodes n ON n.plan_id=p.id WHERE p.task_id=t.id
              AND (n.state IN ('leasing','running') OR EXISTS (
                SELECT 1 FROM task_attempts a WHERE a.task_node_id=n.id AND a.state IN ('leased','stopping')
              ))
            )))
        ORDER BY 1,3,4`,[id]);
      if(blockers.length){
        const names=blockers.slice(0,3).map(b=>b.kind==='trial'
          ? '测试工单 '+(b.taskId??b.operationId)?.slice(0,8)+(b.state==='awaiting_user_input'?'（另有并行节点在执行）':'')
          : (b.kind==='suggest'?'装配助手 ':'智能体生成 ')+b.operationId?.slice(0,8));
        const directions=[];
        if(blockers.some(b=>b.kind==='trial'))directions.push('在「智能工厂 → 工单队列」查看或停止对应测试');
        if(blockers.some(b=>b.kind!=='trial'))directions.push('在「智能体组装 → 生成与助手记录」查看或停止对应操作');
        throw new ConflictException({statusCode:409,code:'assembly_draft_busy',blockers,
          message:'还有 '+blockers.length+' 项工作正在执行或排队，包括'+names.join('、')+'。可等其结束，或'+directions.join('，并')+'后删除编辑记录。'});
      }
      await m.query('UPDATE assembly_drafts SET deleted_at=now(),updated_at=now() WHERE id=$1',[id]);
      return {id,state:'deleted'};
    });
  }
  async request(id:string,kind:'suggest'|'generate',raw:unknown) {
    const body=record(raw),expected=revision(body.revision),key=required(body.requestId,'请求编号',160);
    const message=kind==='suggest'?field(body.message,'补充说明'):'';
    if (body.generateWhenReady!==undefined && (kind!=='suggest' || typeof body.generateWhenReady!=='boolean'))
      throw new BadRequestException('一键装配选项无效。');
    const generateWhenReady=body.generateWhenReady===true;
    const selection=fixedCaseSelection(body.fixedCaseSelection);
    if(body.promoteFixedCase!==undefined)throw new BadRequestException('请在具体的测试记录中选择要提升的回归场景。');
    if(selection&&(!(kind==='generate'||generateWhenReady)||body.regressionMigration!==undefined||body.operatorSource!==undefined))
      throw new BadRequestException('固定用例选择适用于按版本期望生成的智能体包。');
    let migration:OperatorRegressionPlan|undefined;
    if(body.regressionMigration!==undefined){
      if(kind!=='generate')throw new BadRequestException('只有显式生成请求可以附带回归协议迁移。');
      try{migration=checkedOperatorPlan(body.regressionMigration,id,expected);}
      catch(error){throw new BadRequestException(error instanceof Error?error.message:'回归协议申请无效。');}
    }
    let operatorSource:OperatorSource|undefined;
    if(body.operatorSource!==undefined){
      if(kind!=='generate')throw new BadRequestException('仅显式生成请求可选用工作区业务源码。');
      try{operatorSource=checkedOperatorSource(body.operatorSource);}
      catch(error){throw new BadRequestException((error as Error).message);}
    }
    const payload={revision:expected,message,...(generateWhenReady&&{generateWhenReady}),...(migration?{regressionMigration:migration}:{}),...(operatorSource?{operatorSource}:{}),...(selection&&{fixedCaseSelection:selection})};
    const op=await this.db.transaction(async m=>{
      const draft=await this.draft(id,m);
      const [existing]=await m.query('SELECT id,state,fingerprint FROM assembly_operations WHERE draft_id=$1 AND kind=$2 AND request_key=$3',[id,kind,key]);
      if(existing){
        if(existing.fingerprint!==fingerprint(payload))throw new ConflictException('请求编号已用于不同操作。');
        return {id:existing.id,state:existing.state};
      }
      requireCurrent(draft,expected);
      if(kind==='generate'){
        const pendingRequirement=draft.suggestions?.pendingRequirement;
        if(pendingRequirement)throw new ConflictException({code:'assembly_requirement_pending',pendingRequirement,
          message:`「${pendingRequirement.requirement}」仍待处理。${pendingRequirement.reason} 请在装配助手中确认如何调整这项要求。`});
        completeConfig(draft.config);
      }
      if(kind==='suggest'&&!draft.description&&!message) throw new BadRequestException('请描述智能体要做的工作。');
      const messages=message?[...draft.messages,{role:'user',content:message,requestId:key}]:draft.messages;
      if(message) await m.query('UPDATE assembly_drafts SET messages=$2::jsonb,updated_at=now() WHERE id=$1',[id,JSON.stringify(messages)]);
      const workspace=frozenWorkspace(await workspaceSelection(m,id));
      if(operatorSource&&!matchesSourceSelection(operatorSource,workspace))throw new ConflictException('选定源码与当前草稿工作区输入或前版摘要不同。');
      await checkFixedCasePolicy(m,workspace,draft.config,selection);
      const snapshot={config:draft.config,description:draft.description,messages,workspace,...(selection&&{fixedCaseSelection:selection})};
      if(kind==='suggest') return enqueue(m,id,expected,kind,key,payload,{...snapshot,...(generateWhenReady&&{generateWhenReady}),
        ...(draft.suggestions?.pendingRequirement&&{pendingRequirement:draft.suggestions.pendingRequirement})});
      await checkAssemblyTarget(m,draft.config,draft.baseRelease,true);
      const history=await generationHistory(m,id,draft.config,draft.baseRelease,workspace.candidateId,!!(migration||operatorSource));
      if(migration&&(migration.baseCandidateId!==workspace.candidateId||migration.baseCandidateId!==history.regressionCandidateId||
        migration.basePackageDigest!==history.priorPackageDigest||migration.basePackageDigest!==history.regressionPackageDigest||
        !draft.config.mcpTools.includes(migration.tool.token)))throw new ConflictException('迁移申请与当前工作区、回归来源或所选工具不符。');
      return enqueue(m,id,expected,kind,key,payload,{...snapshot,requestedChange:draft.workspaceEditRequest||(!workspace.candidateId?draft.description:''),
        ...history,...(migration?{regressionMigration:migration}:{}),...(operatorSource?{operatorSource}:{})});
    });this.jobs.kick();return op;
  }
  async stop(id:string,opId:string) {
    const [op]=await this.db.query('SELECT id,kind,state FROM assembly_operations WHERE id=$1 AND draft_id=$2',[opId,id]);
    if(!op) throw new NotFoundException('未找到该操作。');
    if(op.kind==='trial') throw new ConflictException('请通过试跑工单的停止操作同时终止所有节点。');
    await this.db.query("UPDATE assembly_operations SET state='cancelled',message='用户已停止操作',updated_at=now() WHERE id=$1 AND state IN ('queued','running')",[opId]);
    await this.jobs.stop(opId);return (await this.db.query('SELECT id,state FROM assembly_operations WHERE id=$1',[opId]))[0];
  }
  async stopTrialPreparation(taskId:string){
    const [rows]=await this.db.query("UPDATE assembly_operations SET state='cancelled',message='用户已停止测试。',updated_at=now() WHERE kind='trial' AND snapshot->>'taskId'=$1 AND state IN ('queued','running') RETURNING id",[taskId]);
    await Promise.all(rows.map((r:{id:string})=>this.jobs.stop(r.id)));
  }
  async trial(id:string,raw:unknown,inputOwner?:string){const result=await this.trials.create(id,raw,inputOwner);this.jobs.kick();return result;}
  async optimize(id:string,runId:string,raw:unknown) {
    const body=record(raw),expected=revision(body.revision);
    const result=await this.db.transaction(m=>enqueueRunOptimization(m,id,runId,body,expected,this.workspaces));
    this.jobs.kick();
    return result;
  }
  private async execute(op:Operation,signal:AbortSignal,progress:(m:string)=>Promise<void>) {
    if(op.kind==='trial') return this.trials.prepare(op,signal,progress);
    const workspacePath=join(this.root,'operations',op.id);
    const {description,config,messages}=op.snapshot;
    if(op.kind==='suggest') {
      await progress('Codex 正在根据工作描述和可用资源整理业务流程。');
      const workspace=op.snapshot.workspace?await this.workspaces.modelContext(op.draft_id,op.snapshot.workspace):undefined;
      const result=await proposeConfig({description,config,messages,options:await this.options(),workspace,workspacePath,signal,runner:this.model,onProgress:progress,
        ...(op.snapshot.pendingRequirement&&{pendingRequirement:op.snapshot.pendingRequirement})});
      await this.db.transaction(async m=>{
        const current=await this.draft(op.draft_id,m);
        const [job]=await m.query('SELECT state FROM assembly_operations WHERE id=$1 FOR UPDATE',[op.id]);
        if(job.state!=='running')return;
        await completeAssistantTurn(m,op,current,result);
      });return;
    }
    const packagePath=join(this.root,'candidates',op.id);
    const options=await this.options();
    for(const id of config.nativeSkills??[]) {
      const item=options.nativeSkills.find(s=>s.id===id);
      if(!item?.available) throw new ConflictException('生成所需的运行时能力暂不可用：'+id+'。'+(item?.reason??'请检查节点配置。'));
    }
    if(config.datasetIds.some(id=>!options.datasets.some(d=>d.id===id))) throw new ConflictException('无法确认所选知识库范围，请刷新知识库目录。');
    if(config.capabilities.some(id=>!options.capabilities.some(c=>c.id===id))) throw new ConflictException('所选业务能力已不在就绪目录。');
    const resources=await this.resources.lock(config);
    await progress('正在调用 Codex 生成业务源码与固定测试。');
    let sealed:{packageDigest:string;buildEnvironment:string};
    if(await exists(packagePath)) {
      const files=await sourceFiles(packagePath);
      const {readFile}=await import('node:fs/promises');
      const seal=JSON.parse(await readFile(join(packagePath,'seal.json'),'utf8'));
      if(fingerprint(JSON.parse(files.find(f=>f.path==='assembly.json')!.content))!==fingerprint(config)
        ||fingerprint(JSON.parse(files.find(f=>f.path==='resources.lock.json')!.content))!==fingerprint(resources)) throw new ConflictException('恢复时发现资源或工作说明与候选不一致。');
      sealed={packageDigest:seal.packageDigest,buildEnvironment:JSON.parse(files.find(f=>f.path==='build.json')!.content).id};
    } else {
      const repairId=op.snapshot.repairOperationId;
      const [rejected]=repairId?await this.db.query(`SELECT left(message,1200) AS reason,snapshot,revision FROM assembly_operations
        WHERE id=$1 AND draft_id=$2 AND revision<=$3 AND kind='generate' AND state='failed'`,[repairId,op.draft_id,op.revision]):[];
      const matchingFailure=rejected?.revision===op.revision&&sameGenerationInput(rejected.snapshot,op.snapshot)?rejected:undefined;
      const resumedAuthor=matchingFailure&&repairId?await retryProposal(this.root,repairId,matchingFailure,op.snapshot):undefined;
      const priorCheck=rejected&&repairId&&!resumedAuthor?await priorOfflineCheck(this.root,repairId,rejected.snapshot,op.snapshot):undefined;
      let previous,priorFiles;
      if(op.snapshot.priorCandidateId) {
        const files=await candidateSource(this.db.manager,op.snapshot.priorCandidateId,op.snapshot.priorPackageDigest);
        priorFiles=files;
        const diagnostics=await previousTrial(this.db,this.runtime.workspaceRoot,op.snapshot,op.snapshot.priorPackageDigest);
        const {nativeInstructions}=JSON.parse(files.find(f=>f.path==='build.json')!.content);
        previous={repairHint:resumedAuthor?undefined:matchingFailure?.reason,version:JSON.parse(files.find(f=>f.path==='assembly.json')!.content).version,packageDigest:op.snapshot.priorPackageDigest,runId:op.snapshot.priorRunId,source:files.find(f=>f.path==='src/business.ts')!.content,cases:files.find(f=>f.path==='tests/cases.json')!.content,
          ...(typeof nativeInstructions==='string'?{nativeInstructions}:{}),
          scripts:files.filter(file=>file.path.startsWith('scripts/')),
          inputSchema:files.find(f=>f.path==='schemas/input.schema.json')!.content,resultSchema:files.find(f=>f.path==='schemas/result.schema.json')!.content,
          ...diagnostics};
      }
      const caseSelection=op.snapshot.fixedCaseSelection;
      if(caseSelection&&(caseSelection.candidateId!==op.snapshot.regressionCandidateId||caseSelection.packageDigest!==op.snapshot.regressionPackageDigest))
        throw new ConflictException('所选用例的封包与本轮生成基线不一致，请刷新后重新选择。');
      let regressionCases,regressionRuntime,fixedCaseBase,operatorRegression:OperatorRegressionAudit|undefined;
      if(op.snapshot.regressionCandidateId){
        const files=op.snapshot.regressionCandidateId===op.snapshot.priorCandidateId&&priorFiles?priorFiles:
          await candidateSource(this.db.manager,op.snapshot.regressionCandidateId,op.snapshot.regressionPackageDigest);
        regressionCases=files.find(f=>f.path==='tests/cases.json')!.content;
        const originalConfig=JSON.parse(files.find(f=>f.path==='assembly.json')!.content);
        const originalBuild=JSON.parse(files.find(f=>f.path==='build.json')!.content);
        fixedCaseBase={candidateId:op.snapshot.regressionCandidateId,version:originalConfig.version as string};
        regressionRuntime={criteria:config.acceptanceModel==='package_expectations'&&!op.snapshot.regressionMigration&&!op.snapshot.operatorSource?packageExpectations(originalConfig as AssemblyConfig):originalConfig.criteria,nativeSkills:originalConfig.useRuntimeNative?['codex.imagegen']:originalConfig.nativeSkills??[],
          caseGrants:originalBuild.legacyCaseGrants??{}};
        if(op.snapshot.regressionMigration){
          const replacement=migrateOperatorFixtures({plan:op.snapshot.regressionMigration,draftId:op.draft_id,revision:op.revision,
            baseCandidateId:op.snapshot.regressionCandidateId,basePackageDigest:op.snapshot.regressionPackageDigest!,baseline:regressionCases,
            previousToolTokens:originalConfig.mcpTools,tools:resources.mcpTools,hostConfirmation:fixedConfirmationPreview});
          regressionCases=replacement.cases;operatorRegression=replacement.audit;
          await observeOperatorTransports(operatorRegression,resources.mcpTools,observeQuoteFixtureTransport);
        }
      }
      const ready=await new CapabilityCatalogService(this.db).listReady();
      const capabilityCatalog=ready.filter(c=>config.capabilities.includes(c.capability)).map(({capability,description,effect,inputSchema,resultSchema})=>({capability,description,effect,inputSchema,resultSchema}));
      let workspace;
      if(op.snapshot.workspace) {
        const selection=op.snapshot.workspace;
        if((selection.candidateId!==null || op.snapshot.optimizationFeedback===undefined) && selection.candidateId!==(op.snapshot.priorCandidateId??null))
          throw new ConflictException('生成基线和草稿中的代码版本不一致，请刷新后重试。');
        workspace=await this.workspaces.modelContext(op.draft_id,{...selection,candidateId:op.snapshot.priorCandidateId??null,
          packageDigest:op.snapshot.priorPackageDigest??null},priorFiles);
      }
      const requestedChange=generationRequest(op.snapshot);
      sealed=await generateCandidate({config,resources,nativeAvailable:options.runtimeNative?.available,workspace,requestedChange,workspacePath,packagePath,signal,runner:this.model,onProgress:progress,previous,regressionCases,regressionRuntime,operatorRegression,operatorSource:op.snapshot.operatorSource,capabilityCatalog,resumedAuthor,priorOfflineCheck:priorCheck,persistAttempts:true,
        optimizeFromTrial:op.snapshot.optimizationFeedback!==undefined,fixedCaseBase,keepFixedCaseNames:op.snapshot.fixedCaseSelection?.keepNames,promoteFixedCase:op.snapshot.promoteFixedCase});
    }
    const snapshot=await readSnapshot(packagePath,sealed.packageDigest);
    const trialConcerns=JSON.parse(snapshot.get('build.json')!.toString('utf8')).generality?.trialConcerns??[];
    signal.throwIfAborted();
    const promoted=await this.db.transaction(async m=>{
      const current=await workspaceSelection(m,op.draft_id,true);
      const [locked]=await m.query('SELECT state FROM assembly_operations WHERE id=$1 FOR UPDATE',[op.id]);
      if(locked.state!=='running') return false;
      await m.query(`INSERT INTO assembly_candidates(id,draft_id,revision,config,package_path,package_digest,resource_lock,build_environment,trial_concerns)
        VALUES($1,$2,$3,$4::jsonb,$5,$6,$7::jsonb,$8,$9::jsonb) ON CONFLICT(id) DO NOTHING`,[op.id,op.draft_id,op.revision,JSON.stringify(config),packagePath,sealed.packageDigest,JSON.stringify(resources),sealed.buildEnvironment,JSON.stringify(trialConcerns)]);
      const expectedHead=op.snapshot.workspace?op.snapshot.workspace.candidateId:(op.snapshot.priorCandidateId??null);
      const selected=current.revision===op.revision && current.candidateId===expectedHead;
      if(selected) await m.query("UPDATE assembly_drafts SET workspace_candidate_id=$2,workspace_edit_request='',updated_at=now() WHERE id=$1",[op.draft_id,op.id]);
      const summary=selected?'智能体已生成，当前工作区已更新。':'草稿在生成期间有更新。本次代码已存入生成记录，可在智能体测试中查看。';
      if(op.snapshot.assistantTurnId || op.snapshot.optimizationFeedback!==undefined) {
        const message={role:'assistant',content:selected?`《${config.displayName}》v${config.version} 已生成，可以测试这个版本。`:summary,operationId:op.id,candidateId:op.id};
        await m.query('UPDATE assembly_drafts SET messages=messages||$2::jsonb,updated_at=now() WHERE id=$1',[op.draft_id,JSON.stringify([message])]);
      }
      await m.query("UPDATE assembly_operations SET state='completed',message=$2,updated_at=now() WHERE id=$1",[op.id,summary]);
      return selected;
    });
    // The database head is durable. Reopening the workspace repeats this projection after interruption.
    if(promoted) await this.workspaces.view(op.draft_id);
  }
  async source(draft:string,id:string) {
    const [c]=await this.db.query(`SELECT c.id,c.created_at,d.base_release,op.id AS generation,
      op.snapshot->>'priorCandidateId' AS prior,op.snapshot->>'priorPackageDigest' AS "priorDigest"
      FROM assembly_candidates c JOIN assembly_drafts d ON d.id=c.draft_id
      LEFT JOIN assembly_operations op ON op.id=c.id AND op.draft_id=c.draft_id AND op.kind='generate'
      WHERE c.draft_id=$1 AND c.id=$2`,[draft,id]);
    if(!c)throw new NotFoundException('不存在该草稿的候选。');
    let prior=c.prior;
    // Legacy candidates may predate generation operation snapshots.
    if(!c.generation) {
      const [earlier]=await this.db.query('SELECT id FROM assembly_candidates WHERE draft_id=$1 AND (created_at,id)<($2,$3) ORDER BY created_at DESC,id DESC LIMIT 1',[draft,c.created_at,c.id]);
      prior=earlier?.id??(c.base_release?(await publishedAssembly(this.db.manager,c.base_release)).candidateId:null);
    }
    const [files,previous]=await Promise.all([candidateSource(this.db.manager,id),prior?candidateSource(this.db.manager,prior,c.priorDigest):[]]);
    return {files:[...new Set([...files,...previous].map(f=>f.path))].map(path=>({path,content:files.find(f=>f.path===path)?.content??'',...(prior?{previousContent:previous.find(f=>f.path===path)?.content??''}:{})}))};
  }
  async publish(draftId:string,raw:unknown) {
    const body=record(raw),candidateId=required(body.candidateId,'候选编号',100),runId=required(body.runId,'试跑编号',100),key=required(body.requestId,'请求编号',160);
    const release=await this.db.transaction(async m=>{
      const draft=await this.draft(draftId,m);
      const [c]=await m.query('SELECT * FROM assembly_candidates WHERE id=$1 AND draft_id=$2',[candidateId,draftId]);
      if(!c)throw new NotFoundException('未找到此次发布的候选。');
      const {agentId,version}=c.config;
      await m.query('SELECT pg_advisory_xact_lock(hashtextextended($1,914))',[agentId]);
      const [existing]=await m.query('SELECT * FROM assembly_releases WHERE agent_id=$1 AND version=$2',[agentId,version]);
      if(existing) {
        if(existing.candidate_id!==candidateId||existing.run_id!==runId)throw new ConflictException('该版本已绑定其他候选或试跑。');
        return existing;
      }
      if(draft.revision!==c.revision) throw new ConflictException('草稿在此次生成后已有修改，请选用当前草稿的生成记录并重新测试。');
      const [identity]=await m.query('SELECT lifecycle FROM agents WHERE id=$1 FOR SHARE',[agentId]);
      if(identity?.lifecycle==='deleting') throw new ConflictException('该智能体正在删除，请稍后重新发布。');
      if(draft.baseRelease) await publishedAssembly(m,draft.baseRelease);
      await checkAssemblyTarget(m,c.config,draft.baseRelease,true);
      const [run]=await m.query(runView+' WHERE r.id=$1 AND c.draft_id=$2 FOR SHARE OF r,t',[runId,draftId]);
      if(!run) throw new NotFoundException('试跑不属于本草稿。');
      assertPublishable({id:c.id,packageDigest:c.package_digest},run);verifyBusinessCriteria(run);
      if(!compatibleEnvironment(c.build_environment)) throw new ConflictException('运行环境已变化，请重新生成并试跑。');
      await this.resources.assertEnabled(c.resource_lock);
      await verifyCandidate(c.package_path,c.package_digest);
      const packagePath=resolve(this.runtime.agentPackageRoot??join(process.cwd(),'agents'),'mg-assembled-'+candidateId);
      const [row]=await m.query(`INSERT INTO assembly_releases(agent_id,version,candidate_id,run_id,package_digest,package_path,state,request_key)
        VALUES($1,$2,$3,$4,$5,$6,'registering',$7) RETURNING *`,[agentId,version,candidateId,runId,c.package_digest,packagePath,key]);
      return row;
    });
    return this.finishRelease(release);
  }
  private async finishRelease(rel:{package_path:string;package_digest:string;candidate_id:string;agent_id:string;version:string;state:string}) {
    const path=rel.package_path,digest=rel.package_digest;
    if(rel.state==='registering') {
      if(!await exists(path)) {
        await mkdir(dirname(path),{recursive:true});
        const temp=await mkdtemp(join(dirname(path),'.assembly-register-'));
        try {
          const stage=join(temp,'package');
          await cp(join(this.root,'candidates',rel.candidate_id),stage,{recursive:true,errorOnExist:true,force:false});
          await verifyCandidate(stage,digest);
          try{await rename(stage,path);}catch(e){if(!await exists(path))throw e;}
        } finally{await rm(temp,{recursive:true,force:true});}
      }
      await verifyCandidate(path,digest);
      await this.registry.discover(path,'admin',true);
      await this.db.query("UPDATE assembly_releases SET state='registered' WHERE candidate_id=$1",[rel.candidate_id]);
    }
    const [v]=await this.db.query('SELECT status FROM agent_versions WHERE agent_id=$1 AND version=$2',[rel.agent_id,rel.version]);
    return {agentId:rel.agent_id,version:rel.version,candidateId:rel.candidate_id,packageDigest:digest,state:v?.status??rel.state};
  }
  private async recoverReleases() {
    for(const rel of await this.db.query("SELECT * FROM assembly_releases WHERE state='registering' ORDER BY created_at")) {
      try{await this.finishRelease(rel);}catch(e){console.error('[assembly] pending release',rel.agent_id,rel.version,e instanceof Error?e.message:'恢复失败');}
    }
  }
}
