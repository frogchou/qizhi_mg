import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, rename, rm, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import type { DataSource, EntityManager } from 'typeorm';
import { proposeConfig, generateCandidate } from '../../../../packages/assembled-agent/src/generator.js';
import { sourceFiles, verifyCandidate, compatibleEnvironment } from '../../../../packages/assembled-agent/src/package.js';
import type { CodexRunner } from '../../../../packages/codex-runtime/src/index.js';
import { FactoryDatasets } from '../factory/factory-resources.js';
import type { TaskRuntimeConfig } from '../tasks/tasks.service.js';
import { CapabilityCatalogService } from '../planning/capability-catalog.service.js';
import type { RegistryService } from '../registry/registry.service.js';
import type { AssemblyResourcesService } from './resources.service.js';
import { AssemblyOperations, enqueue, type Operation } from './operations.js';
import { AssemblyTrials, runView, verifyBusinessCriteria } from './trials.js';
import { assertPublishable, completeConfig, confirmedProposal, field, fingerprint, normalizeDraft, record, required } from './rules.js';

const draftFields='id,revision,description,config,suggestions,messages,base_release AS "baseRelease",updated_at AS "updatedAt"';
const candView=`SELECT c.id,c.revision,c.config,c.config->>'agentId' AS "agentId",c.config->>'version' AS version,c.package_digest AS "packageDigest",
  c.created_at AS "createdAt",c.build_environment AS "buildEnvironment",coalesce(v.status,rel.state) AS "releaseStatus",rel.run_id AS "publishedRunId"
  FROM assembly_candidates c LEFT JOIN assembly_releases rel ON rel.candidate_id=c.id LEFT JOIN agent_versions v ON v.agent_id=rel.agent_id AND v.version=rel.version`;
const emptyPath=(error:unknown)=>Boolean(error&&typeof error==='object'&&'code' in error&&error.code==='ENOENT');
async function exists(path:string) {try{return (await stat(path)).isDirectory();}catch(e){if(emptyPath(e))return false;throw e;}}
function revision(input:unknown) {if(!Number.isInteger(input)||Number(input)<1) throw new BadRequestException('需要草稿修订号。');return Number(input);}
function requireCurrent(draft:{revision:number},expected:number) {if(draft.revision!==expected) throw new ConflictException({message:'草稿已有更新，请刷新后再保存。',revision:draft.revision});}
function newer(a:string,b:string) {const left=a.split('.').map(Number),right=b.split('.').map(Number);for(let i=0;i<3;i++){if(left[i]!==right[i])return left[i]>right[i];}return false;}

export class AssemblyService {
  private jobs:AssemblyOperations;
  private datasets:FactoryDatasets;
  readonly root:string;
  constructor(private db:DataSource,private runtime:TaskRuntimeConfig,private resources:AssemblyResourcesService,private registry:RegistryService,
    readonly trials:AssemblyTrials,private model?:CodexRunner) {
    this.root=process.env.MG_ASSEMBLY_ROOT||join(dirname(runtime.workspaceRoot),'assembly');
    this.datasets=new FactoryDatasets(runtime);
    this.jobs=new AssemblyOperations(db,(...args)=>this.execute(...args));
  }
  start(){this.jobs.start();void this.recoverReleases().catch(e=>console.error('[assembly] release recovery',e.message));}
  onModuleDestroy(){return this.jobs.close();}
  async options(){
    const [chosen,catalog,datasets]=await Promise.all([this.resources.options(),new CapabilityCatalogService(this.db).listReady(),this.datasets.snapshot()]);
    return {...chosen,capabilities:catalog.map(c=>({id:c.capability,label:c.displayName,description:c.description??'',version:c.version,effect:c.effect})),datasets:datasets.items,connection:datasets.connection};
  }
  async list(){return {items:await this.db.query('SELECT '+draftFields+' FROM assembly_drafts WHERE deleted_at IS NULL ORDER BY updated_at DESC')};}
  async create(raw:unknown){
    const body=record(raw),id=randomUUID();
    let config=normalizeDraft(body.config),base:null|{agentId:string;version:string}=null;
    if(body.baseRelease) {
      const ref=record(body.baseRelease);base={agentId:required(ref.agentId,'智能体标识',100),version:required(ref.version,'版本',60)};
      const [prior]=await this.db.query('SELECT c.config FROM assembly_releases r JOIN assembly_candidates c ON c.id=r.candidate_id WHERE r.agent_id=$1 AND r.version=$2',[base.agentId,base.version]);
      if(!prior) throw new ConflictException('该版本没有可复制的装配源码。');
      const version=base.version.split('.').map(Number);version[2]++;
      config=normalizeDraft({...prior.config,version:version.join('.'),...(body.config?record(body.config):{})});
    }
    const description=field(body.description,'原始需求')||config.description;
    await this.db.query('INSERT INTO assembly_drafts(id,description,config,base_release) VALUES($1,$2,$3::jsonb,$4::jsonb)',[id,description,JSON.stringify(config),base?JSON.stringify(base):null]);
    return this.detail(id);
  }
  private async draft(id:string,manager?:EntityManager){
    const [draft]=await (manager??this.db).query('SELECT '+draftFields+' FROM assembly_drafts WHERE id=$1 AND deleted_at IS NULL'+(manager?' FOR UPDATE':''),[id]);
    if(!draft) throw new NotFoundException('未找到该装配草稿。');return draft;
  }
  async detail(id:string){
    const [draft]=await this.db.query('SELECT '+draftFields+',deleted_at AS "deletedAt" FROM assembly_drafts WHERE id=$1',[id]);
    if(!draft)throw new NotFoundException('未找到该装配草稿。');
    const [ops,candidates,runs]=await Promise.all([
      this.db.query('SELECT id,revision,kind,state,message,created_at AS "createdAt",updated_at AS "updatedAt" FROM assembly_operations WHERE draft_id=$1 ORDER BY created_at DESC',[id]),
      this.db.query(candView+' WHERE c.draft_id=$1 ORDER BY c.created_at DESC',[id]),this.db.query(runView+' WHERE c.draft_id=$1 ORDER BY r.created_at DESC',[id])]);
    return {...draft,operations:ops,candidates,runs};
  }
  async save(id:string,raw:unknown) {
    const body=record(raw),expected=revision(body.revision),config=normalizeDraft(body.config),description=field(body.description,'原始需求');
    await this.db.transaction(async m=>{
      const draft=await this.draft(id,m);requireCurrent(draft,expected);
      if(fingerprint([description,config])===fingerprint([draft.description,draft.config])) return;
      await m.query('UPDATE assembly_drafts SET config=$2::jsonb,description=$3,revision=revision+1,updated_at=now() WHERE id=$1',[id,JSON.stringify(config),description]);
    });return this.detail(id);
  }
  async remove(id:string,raw:unknown) {
    const expected=revision(record(raw).revision);
    return this.db.transaction(async m=>{
      requireCurrent(await this.draft(id,m),expected);
      const active=await m.query(`SELECT id FROM assembly_operations WHERE draft_id=$1 AND state IN ('queued','running')
        UNION ALL SELECT r.id FROM assembly_runs r JOIN tasks t ON t.id=r.task_id JOIN assembly_candidates c ON c.id=r.candidate_id WHERE c.draft_id=$1 AND t.state NOT IN ('accepted','failed','cancelled','planning_failed','awaiting_review') LIMIT 1`,[id]);
      if(active.length) throw new ConflictException('请先停止该草稿仍在执行的操作或试跑。');
      await m.query('UPDATE assembly_drafts SET deleted_at=now() WHERE id=$1',[id]);return {id,state:'deleted'};
    });
  }
  async request(id:string,kind:'suggest'|'generate',raw:unknown) {
    const body=record(raw),expected=revision(body.revision),key=required(body.requestId,'请求编号',160);
    const message=kind==='suggest'?field(body.message,'补充说明'):'';
    const payload={revision:expected,message};
    const op=await this.db.transaction(async m=>{
      const draft=await this.draft(id,m);
      const [existing]=await m.query('SELECT id,state,fingerprint FROM assembly_operations WHERE draft_id=$1 AND kind=$2 AND request_key=$3',[id,kind,key]);
      if(existing){
        if(existing.fingerprint!==fingerprint(payload))throw new ConflictException('请求编号已用于不同操作。');
        return {id:existing.id,state:existing.state};
      }
      requireCurrent(draft,expected);
      if(kind==='generate') completeConfig(draft.config);
      if(kind==='suggest'&&!draft.description&&!message) throw new BadRequestException('请描述智能体要做的工作。');
      const messages=message?[...draft.messages,{role:'user',content:message,requestId:key}]:draft.messages;
      if(message) await m.query('UPDATE assembly_drafts SET messages=$2::jsonb,updated_at=now() WHERE id=$1',[id,JSON.stringify(messages)]);
      let prior,regression;
      if(kind==='generate'){
        [prior]=await m.query(`SELECT c.id,r.id AS run_id FROM assembly_candidates c
          LEFT JOIN LATERAL (SELECT id FROM assembly_runs WHERE candidate_id=c.id ORDER BY created_at DESC LIMIT 1) r ON true
          WHERE c.draft_id=$1 OR c.id=(SELECT candidate_id FROM assembly_releases WHERE agent_id=$2 AND version=$3)
          ORDER BY (c.draft_id=$1) DESC,c.created_at DESC LIMIT 1`,[id,draft.baseRelease?.agentId??null,draft.baseRelease?.version??null]);
        [regression]=await m.query(`SELECT c.id FROM assembly_candidates c
          WHERE (c.draft_id=$1 OR c.id=(SELECT candidate_id FROM assembly_releases WHERE agent_id=$2 AND version=$3))
          AND c.config->>'agentId'=$4 AND c.config->>'capability'=$5 AND c.config->'criteria' <@ $6::jsonb
          AND EXISTS(SELECT 1 FROM assembly_runs r WHERE r.candidate_id=c.id AND
            r.assertions @> '[{"required":true,"passed":true}]')
          ORDER BY c.created_at DESC LIMIT 1`,[id,draft.baseRelease?.agentId??null,draft.baseRelease?.version??null,draft.config.agentId,draft.config.capability,JSON.stringify(draft.config.criteria)]);
      }
      return enqueue(m,id,expected,kind,key,payload,{config:draft.config,description:draft.description,messages,...(prior?{priorCandidateId:prior.id,priorRunId:prior.run_id}: {}),...(regression?{regressionCandidateId:regression.id}:{})});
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
  async trial(id:string,raw:unknown){const result=await this.trials.create(id,raw);this.jobs.kick();return result;}
  private async execute(op:Operation,signal:AbortSignal,progress:(m:string)=>Promise<void>) {
    if(op.kind==='trial') return this.trials.prepare(op,signal,progress);
    const workspacePath=join(this.root,'operations',op.id);
    const {description,config,messages}=op.snapshot;
    if(op.kind==='suggest') {
      await progress('Codex 正在根据工作描述和可用资源整理业务流程。');
      const result=await proposeConfig({description,config,messages,options:await this.options(),workspacePath,signal,runner:this.model,onProgress:progress});
      await this.db.transaction(async m=>{
        const current=await this.draft(op.draft_id,m);
        const [job]=await m.query('SELECT state FROM assembly_operations WHERE id=$1 FOR UPDATE',[op.id]);
        if(job.state!=='running')return;
        const userMessages=(list:{role:string;content:string}[])=>list.filter(m=>m.role==='user');
        const stale=current.revision!==op.revision || fingerprint(userMessages(current.messages))!==fingerprint(userMessages(messages));
        const response=result.kind==='clarification'?result.question:stale?'此建议属于之前的草稿修订，已保留在记录中。':'工作说明已整理，可编辑流程、验收标准与资源选择。';
        const entry={role:'assistant',content:response,operationId:op.id,...(stale&&result.kind==='draft'?{proposal:result.config}:{})};
        if(result.kind==='draft'&&!stale) {
          const proposed=confirmedProposal(config,result.config);
          await m.query('UPDATE assembly_drafts SET config=$2::jsonb,suggestions=$3::jsonb,revision=revision+1,updated_at=now() WHERE id=$1',[op.draft_id,JSON.stringify(proposed.config),JSON.stringify(proposed.suggestions)]);
        }
        await m.query('UPDATE assembly_drafts SET messages=messages||$2::jsonb,updated_at=now() WHERE id=$1',[op.draft_id,JSON.stringify([entry])]);
        await m.query("UPDATE assembly_operations SET state='completed',message=$2,updated_at=now() WHERE id=$1",[op.id,response]);
      });return;
    }
    const packagePath=join(this.root,'candidates',op.id);
    const options=await this.options();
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
      let previous;
      if(op.snapshot.priorCandidateId) {
        const [c]=await this.db.query('SELECT package_path,package_digest FROM assembly_candidates WHERE id=$1',[op.snapshot.priorCandidateId]);
        const files=await sourceFiles(c.package_path,c.package_digest);
        const [r]=op.snapshot.priorRunId?await this.db.query(runView+' WHERE r.id=$1 AND c.id=$2',[op.snapshot.priorRunId,op.snapshot.priorCandidateId]):[];
        const failedNodes=r?await this.db.query(`SELECT n.node_key AS node,n.capability,left(n.output->'output'->>'message',1200) AS message
          FROM task_nodes n JOIN task_plans p ON p.id=n.plan_id WHERE p.task_id=$1 AND n.state='failed' ORDER BY n.created_at LIMIT 8`,[r.taskId]):[];
        const childReturns=r?await this.db.query(`SELECT n.capability,n.state,
            CASE WHEN jsonb_typeof(n.output->'evidence')='array' THEN jsonb_array_length(n.output->'evidence') ELSE 0 END AS "evidenceCount",
            CASE WHEN jsonb_typeof(n.output->'artifacts')='array' THEN jsonb_array_length(n.output->'artifacts') ELSE 0 END AS "artifactCount"
          FROM task_nodes n JOIN task_plans p ON p.id=n.plan_id
          WHERE p.task_id=$1 AND n.node_key<>'candidate' AND n.output IS NOT NULL ORDER BY n.created_at LIMIT 24`,[r.taskId]):[];
        previous={source:files.find(f=>f.path==='src/business.ts')!.content,cases:files.find(f=>f.path==='tests/cases.json')!.content,
          inputSchema:files.find(f=>f.path==='schemas/input.schema.json')!.content,resultSchema:files.find(f=>f.path==='schemas/result.schema.json')!.content,
          assertions:r?.assertions??[],findings:{review:r?.findings??[],failedNodes,childReturns,receipts:r?.receipts??[]},feedback:r?.feedback??''};
      }
      let regressionCases;
      if(op.snapshot.regressionCandidateId){
        const [base]=await this.db.query('SELECT package_path,package_digest FROM assembly_candidates WHERE id=$1',[op.snapshot.regressionCandidateId]);
        const files=await sourceFiles(base.package_path,base.package_digest);
        regressionCases=files.find(f=>f.path==='tests/cases.json')!.content;
      }
      const ready=await new CapabilityCatalogService(this.db).listReady();
      const capabilityCatalog=ready.filter(c=>config.capabilities.includes(c.capability)).map(({capability,description,effect,inputSchema,resultSchema})=>({capability,description,effect,inputSchema,resultSchema}));
      sealed=await generateCandidate({config,resources,workspacePath,packagePath,signal,runner:this.model,onProgress:progress,previous,regressionCases,capabilityCatalog});
    }
    await verifyCandidate(packagePath,sealed.packageDigest);signal.throwIfAborted();
    await this.db.transaction(async m=>{
      const [locked]=await m.query('SELECT state FROM assembly_operations WHERE id=$1 FOR UPDATE',[op.id]);
      if(locked.state!=='running') return;
      await m.query(`INSERT INTO assembly_candidates(id,draft_id,revision,config,package_path,package_digest,resource_lock,build_environment)
        VALUES($1,$2,$3,$4::jsonb,$5,$6,$7::jsonb,$8) ON CONFLICT(id) DO NOTHING`,[op.id,op.draft_id,op.revision,JSON.stringify(config),packagePath,sealed.packageDigest,JSON.stringify(resources),sealed.buildEnvironment]);
      await m.query("UPDATE assembly_operations SET state='completed',message='智能体已生成，代码、资源和测试用例已保存。',updated_at=now() WHERE id=$1",[op.id]);
    });
  }
  async source(draft:string,id:string) {
    const [c]=await this.db.query('SELECT c.*,d.base_release FROM assembly_candidates c JOIN assembly_drafts d ON d.id=c.draft_id WHERE c.draft_id=$1 AND c.id=$2',[draft,id]);
    if(!c)throw new NotFoundException('不存在该草稿的候选。');
    let [prior]=await this.db.query('SELECT * FROM assembly_candidates WHERE draft_id=$1 AND (created_at,id)<($2,$3) ORDER BY created_at DESC,id DESC LIMIT 1',[draft,c.created_at,c.id]);
    if(!prior&&c.base_release) [prior]=await this.db.query('SELECT c.* FROM assembly_releases r JOIN assembly_candidates c ON c.id=r.candidate_id WHERE r.agent_id=$1 AND r.version=$2',[c.base_release.agentId,c.base_release.version]);
    const files=await sourceFiles(c.package_path,c.package_digest);
    const previous=prior?await sourceFiles(prior.package_path,prior.package_digest):[];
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
      requireCurrent(draft,c.revision);
      const [run]=await m.query(runView+' WHERE r.id=$1 AND c.draft_id=$2 FOR SHARE OF r,t',[runId,draftId]);
      if(!run) throw new NotFoundException('试跑不属于本草稿。');
      assertPublishable({id:c.id,packageDigest:c.package_digest},run);verifyBusinessCriteria(run);
      if(!compatibleEnvironment(c.build_environment)) throw new ConflictException('运行环境已变化，请重新生成并试跑。');
      await this.resources.assertEnabled(c.resource_lock);
      await verifyCandidate(c.package_path,c.package_digest);
      // An agent identity previously owned by a native package cannot be superseded by an assembly draft.
      const versions=await m.query(`SELECT v.version,r.candidate_id FROM agent_versions v LEFT JOIN assembly_releases r ON r.agent_id=v.agent_id AND r.version=v.version WHERE v.agent_id=$1
        UNION SELECT version,candidate_id FROM assembly_releases WHERE agent_id=$1`,[agentId]);
      if(versions.some((v:{version:string;candidate_id?:string})=>!v.candidate_id||!newer(version,v.version))) throw new ConflictException('已存在同名智能体，请使用独立标识或更高的装配版本。');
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
