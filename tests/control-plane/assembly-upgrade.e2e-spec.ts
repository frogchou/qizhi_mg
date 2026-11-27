import { withFixtureReviewer } from './assembly-review-fixture.js';
import { createHash, randomUUID } from 'node:crypto';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../../apps/control-plane/src/app.module.js';
import { AssemblyService } from '../../apps/control-plane/src/assembly/assembly.service.js';
import { normalizeDraft, type DraftConfig } from '../../apps/control-plane/src/assembly/rules.js';
import { createControlPlaneDataSource } from '../../apps/control-plane/src/database/data-source.js';
import { RegistryService } from '../../apps/control-plane/src/registry/registry.service.js';
import { seal } from '../../packages/assembled-agent/src/package.js';
import type { AssemblyResources, GeneratedAgency } from '../../packages/assembled-agent/src/types.js';
import type { CodexRunInput } from '../../packages/codex-runtime/src/index.js';
import { requiredTestDatabaseUrl } from './test-database.js';

const db = createControlPlaneDataSource(requiredTestDatabaseUrl());
const route = '/v1/factory/assemblies';
const headers = { authorization: 'Bearer assembly-upgrade-test' };
const runner = vi.fn<(input: CodexRunInput) => Promise<{lastMessage: string}>>();
const reviewing=withFixtureReviewer(runner);
let app: NestFastifyApplication, root: string;
const post = (path: string, payload: Record<string,unknown>) => app.inject({method:'POST', url:path, headers, payload});
const detail = async (id:string) => (await app.inject({method:'GET',url:route+'/'+id,headers})).json();
const oldRequest = '请比较两份有效报价。\n标明差额并保留原始币种。';
const baseConfig = (agentId: string, version = '1.0.0') => normalizeDraft({agentId, version,useRuntimeNative:false,
  displayName:'报价比较', description:'计算差额', capability:'enterprise.quote.compare',
  workflow:'读取报价，比较金额，交回差额。', criteria:['交回差额']});
const original: GeneratedAgency = {
  source:'export function run(job){const {first,second}=job.input;return {kind:"finish",output:{answer:String(second-first)}}}',
  inputFields:[{name:'first',type:'number',description:'第一份报价'},{name:'second',type:'number',description:'第二份报价'}],
  resultFields:[{name:'answer',type:'string',description:'两份报价的差额'}],
  cases:[{name:'原始固定样例',required:true,inputJson:'{"brief":"报价核对","first":36,"second":60}',files:[],replies:[],
    expect:[{path:'/output/answer',operator:'equals',valueJson:'"24"'}]}],
};
const rounded:GeneratedAgency={...original,source:original.source.replace('String(second-first)','String(Math.round((second-first)*100)/100)'),
  cases:[{...original.cases[0],name:'新增小数报价样例',inputJson:'{"brief":"报价核对","first":0.1,"second":0.3}',
    expect:[{path:'/output/answer',operator:'equals',valueJson:'"0.2"'}]}]};
const emptyResources: AssemblyResources = {skills:[],mcpTools:[]};

async function saveCandidate(id:string, draftId:string, revision:number, config:DraftConfig, packagePath:string,
  resources:AssemblyResources = emptyResources) {
  const sealed = await seal(packagePath, config, resources, original, original.source);
  const cachePath = join(root,'assembly','candidates',id);
  await db.query('INSERT INTO assembly_candidates(id,draft_id,revision,config,package_path,package_digest,resource_lock,build_environment) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
    [id,draftId,revision,config,cachePath,sealed.packageDigest,resources,sealed.buildEnvironment]);
  return sealed.packageDigest;
}

async function acceptedRun(candidateId:string, digest:string, feedback = '采用已认可样例的意见') {
  const taskId = randomUUID(), runId = randomUUID(), planId = randomUUID();
  await db.query("INSERT INTO tasks(id,goal,state,acceptance_mode,workspace_path,current_plan_version) VALUES($1,'核对差额','accepted','platform_auto',$2,1)",[taskId,root]);
  await db.query("INSERT INTO task_plans(id,task_id,version,plan,state) VALUES($1,$2,1,'{}','compiled')",[planId,taskId]);
  await db.query("INSERT INTO task_nodes(id,plan_id,node_key,state,agent_id,output) VALUES($1,$2,'candidate','completed','mg-assembly-trial',$3)",
    [randomUUID(),planId,{status:'succeeded'}]);
  await db.query('INSERT INTO task_acceptance_rounds(id,task_id,round,criteria,assessment) VALUES($1,$2,1,$3,$4)',
    [randomUUID(),taskId,JSON.stringify([{id:'diff',priority:'required'}]),{items:[{id:'diff',status:'met'}]}]);
  await db.query('INSERT INTO assembly_runs(id,candidate_id,task_id,package_digest,request_key,fingerprint,assertions,accepted,feedback) VALUES($1,$2,$3,$4,$1,$1,$5,true,$6)',
    [runId,candidateId,taskId,digest,JSON.stringify([{name:original.cases[0].name,passed:true,required:true}]),feedback]);
  return runId;
}

async function published(config:DraftConfig, options:{legacy?:boolean;resources?:AssemblyResources;status?:string} = {}) {
  const {agentId, version} = config;
  const draftId = randomUUID(), id = randomUUID();
  const packagePath = join(root,'packages','mg-assembled-'+id);
  await db.query('INSERT INTO assembly_drafts(id,revision,description,config) VALUES($1,2,$2,$3)',
    [draftId,'发布后有人在原草稿填写的新需求',{...config,workflow:'发布后的编辑'}]);
  if (!options.legacy) {
    await db.query("INSERT INTO assembly_operations(id,draft_id,revision,kind,request_key,fingerprint,snapshot,state) VALUES($1,$2,1,'generate',$1,$1,$3,'completed')",
      [id,draftId,{description:oldRequest,config,messages:[]}]);
  }
  // The registered package survives removal of the intermediate candidate cache.
  const packageDigest = await saveCandidate(id,draftId,1,config,packagePath,options.resources);
  const runId = await acceptedRun(id,packageDigest);
  const state = options.status === 'registering' ? 'registering' : 'registered';
  await db.query('INSERT INTO assembly_releases(agent_id,version,candidate_id,run_id,package_digest,package_path,state,request_key) VALUES($1,$2,$3,$4,$5,$6,$7,$3)',
    [agentId,version,id,runId,packageDigest,packagePath,state]);
  if (state === 'registered') {
    const registry=app.get(RegistryService);
    await registry.discover(packagePath);
    if (options.status==='deleted') await registry.deleteVersion(agentId,version);
    else await registry.approve(agentId,version);
  }
  return {agentId,version,candidateId:id,runId,packageDigest};
}

async function openApplication() {
  const application=await NestFactory.create<NestFastifyApplication>(AppModule.register({dataSource:db,
      adminTokenHash:createHash('sha256').update('assembly-upgrade-test').digest('hex'),assemblyRunner:reviewing,
      taskRuntime:{workspaceRoot:join(root,'tasks'),agentPackageRoot:join(root,'packages'),ragflowBaseUrl:'',ragflowApiKey:'',datasetIds:[]},
      nodeManager:{requestSelfCheck:vi.fn(),syncReadyVersion:vi.fn(),revokeVersion:vi.fn()}}),new FastifyAdapter(),{logger:false});
  await application.init();
  return application;
}

describe('upgrading an exact published assembly', () => {
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(),'assembly-upgrade-'));
    vi.stubEnv('MG_ASSEMBLY_ROOT',join(root,'assembly'));
    vi.stubEnv('MG_ASSEMBLY_IMAGE','sha256:'+'a'.repeat(64));
    await db.initialize(); await db.dropDatabase(); await db.runMigrations();
    app=await openApplication();
  });
  afterAll(async () => {
    await app?.close(); if (db.isInitialized) await db.destroy();
    vi.unstubAllEnvs(); if (root) await rm(root,{recursive:true,force:true});
  });

  it('opens the original commission and sealed public selections even when higher releases were retired or are still registering', async () => {
    const agentId = 'history-quote';
    const config = {...baseConfig(agentId),skills:['currency'],mcpTools:['lookup'],datasetIds:['quotes'],capabilities:['knowledge.lookup']};
    const content = '保留原币种';
    const base = await published(config,{resources:{skills:[{id:'currency',version:'1.2.0',content,
      digest:createHash('sha256').update(content).digest('hex')}],mcpTools:[{id:'lookup',version:'3',digest:'b'.repeat(64),toolId:'local.lookup',effect:'read'}]}});
    await published({...baseConfig(agentId,'1.5.0'),displayName:'其他版本'});
    await published(baseConfig(agentId,'2.0.0'),{status:'deleted'});
    expect((await post(route,{baseRelease:{agentId,version:base.version}})).json().config.version).toBe('2.0.1');
    await published(baseConfig(agentId,'2.3.10'),{status:'registering'});
    const ref = {agentId,version:base.version};
    for (const payload of [{baseRelease:ref},{baseRelease:ref,description:'基于历史版本升级。'}]) {
      const created = await post(route,payload);
      expect(created.statusCode,created.body).toBe(201);
      expect(created.json()).toMatchObject({description:oldRequest,baseRelease:base,
        config:{...config,version:'2.3.11',skills:['currency@1.2.0'],mcpTools:['lookup@3']}});
    }
    const legacy = await published(normalizeDraft({...baseConfig('legacy-quote'),useRuntimeNative:undefined}),{legacy:true});
    expect((await post(route,{baseRelease:legacy,description:'客户端占位文字'})).json()).toMatchObject({description:'计算差额',config:{useRuntimeNative:true}});
    const [frozen]=await db.query('SELECT config FROM assembly_candidates WHERE id=$1',[legacy.candidateId]);
    expect(frozen.config).not.toHaveProperty('useRuntimeNative');
    const prerelease = await published(baseConfig('preview-quote','1.1.0-rc.2'),{legacy:true});
    await db.query('UPDATE assembly_drafts SET revision=1,description=$2 WHERE id=(SELECT draft_id FROM assembly_candidates WHERE id=$1)',
      [prerelease.candidateId,'仍保存在同一修订的原始委托']);
    expect((await post(route,{baseRelease:prerelease})).json()).toMatchObject({description:'仍保存在同一修订的原始委托',
      config:{agentId:prerelease.agentId,version:'1.1.0'}});
  });

  it('carries the published source, fixed cases and accepted run even after a different run and an overlapping generation', async () => {
    const base = await published(baseConfig('regression-quote'));
    await acceptedRun(base.candidateId,base.packageDigest,'后来的另一场试跑');
    const draft = (await post(route,{baseRelease:{agentId:base.agentId,version:base.version}})).json();
    let generate!: () => void;
    runner.mockImplementationOnce(() => new Promise(resolve => { generate = () => resolve({lastMessage:JSON.stringify(rounded)}); }));
    const pending = (await post(route+'/'+draft.id+'/generate',{revision:1,requestId:'regenerate'})).json();
    await vi.waitFor(() => expect(generate).toBeTypeOf('function'),{timeout:10000});
    const prompt=reviewing.historyInputs.at(-1)!.prompt;
    expect(prompt).toContain('采用已认可样例的意见');
    expect(prompt).not.toContain('后来的另一场试跑');
    // A sibling generation finishes while the first one's model is still running.
    const sibling = randomUUID();
    const siblingPath = join(root,'assembly','candidates',sibling);
    const siblingDigest = await saveCandidate(sibling,draft.id,1,draft.config,siblingPath);
    generate();
    await vi.waitFor(async () => expect((await db.query('SELECT state FROM assembly_operations WHERE id=$1',[pending.id]))[0]?.state).toBe('completed'),{timeout:10000});
    const result = await app.inject({method:'GET',url:route+'/'+draft.id+'/candidates/'+pending.id+'/source',headers});
    expect(result.statusCode,result.body).toBe(200);
    const files: {path:string;content:string;previousContent?:string}[] = result.json().files;
    expect(files.find(f => f.path === 'src/business.ts')).toMatchObject({previousContent:original.source,content:rounded.source});
    expect(JSON.parse(files.find(f => f.path === 'assembly.json')!.previousContent!).version).toBe('1.0.0');
    expect(JSON.parse(files.find(f => f.path === 'tests/cases.json')!.content)).toContainEqual(original.cases[0]);
    // Even a replaced archive and catalog digest must not change an already frozen source comparison.
    const replaceArchive = (path:string,digest:string) => db.transaction(async manager => {
      await manager.query('UPDATE assembly_releases SET package_path=$2,package_digest=$3 WHERE candidate_id=$1',
        [base.candidateId,path,digest]);
      await manager.query('UPDATE assembly_candidates SET package_digest=$2 WHERE id=$1',[base.candidateId,digest]);
    });
    await replaceArchive(siblingPath,siblingDigest);
    try {
      const changed = await app.inject({method:'GET',url:route+'/'+draft.id+'/candidates/'+pending.id+'/source',headers});
      expect(changed.statusCode).toBe(409);
    } finally {
      await replaceArchive(join(root,'packages','mg-assembled-'+base.candidateId),base.packageDigest);
    }
  },15000);

  it('keeps competing drafts independent, fences a renamed or stale target and preserves the ready version through publication', async () => {
    const base = await published(baseConfig('competing-quote'));
    const ref = {agentId:base.agentId,version:base.version};
    const [first, second] = await Promise.all([post(route,{baseRelease:ref}),post(route,{baseRelease:ref})]);
    const drafts = [first.json(),second.json()];
    expect(drafts.map(d => d.config.version)).toEqual(['1.0.1','1.0.1']);
    const save = (changes:Record<string,unknown>) => post(route+'/'+drafts[0].id+'/save',
      {revision:1,description:oldRequest,config:{...drafts[0].config,...changes}});
    const repoint = await post(route+'/'+drafts[0].id+'/save',
      {revision:1,description:oldRequest,config:drafts[0].config,baseRelease:{...base,runId:'another-run'}});
    expect(repoint.statusCode).toBe(400);
    expect((await save({agentId:'renamed-quote'})).statusCode).toBe(400);
    const obsolete = await save({version:'1.0.0'});
    expect(obsolete.statusCode).toBe(409);
    expect(obsolete.json()).toMatchObject({statusCode:409,code:'assembly_version_too_low',nextVersion:'1.0.1',
      message:expect.stringContaining('1.0.1')});
    expect((await save({version:'invalid'})).statusCode).toBe(400);
    const publications = await Promise.all(drafts.map(async draft => {
      const id = randomUUID();
      const digest = await saveCandidate(id,draft.id,1,draft.config,join(root,'assembly','candidates',id));
      const runId = await acceptedRun(id,digest);
      return {path:route+'/'+draft.id+'/publish',body:{candidateId:id,runId,requestId:'publish'}};
    }));
    const responses = await Promise.all(publications.map(p => post(p.path,p.body)));
    expect(responses.map(v => v.statusCode).sort()).toEqual([201,409]);
    const winner = responses.findIndex(r => r.statusCode === 201);
    expect(responses[winner].json()).toMatchObject({agentId:ref.agentId,version:'1.0.1',state:'pending_review'});
    expect((await post(publications[winner].path,publications[winner].body)).json()).toEqual(responses[winner].json());
    expect(await db.query('SELECT version,status FROM agent_versions WHERE agent_id=$1 ORDER BY version',[ref.agentId]))
      .toEqual([{version:'1.0.0',status:'ready'},{version:'1.0.1',status:'pending_review'}]);
    expect((await post(route+'/'+drafts[1-winner].id+'/generate',{revision:1,requestId:'obsolete'})).statusCode).toBe(409);
  });

  it('rejects an ordinary assembly claiming an installed package identity', async () => {
    const dir = join(root,'packages','document-analysis');
    await cp(join(process.cwd(),'agents','document-analysis'),dir,{recursive:true});
    const registry = app.get(RegistryService);
    const {agentId,version} = await registry.discover(dir);
    await registry.approve(agentId,version);
    expect((await post(route,{config:baseConfig(agentId,'2.0.0')})).statusCode).toBe(409);
  });

  it('optimizes the chosen test of an archived release in a fresh draft, retaining independent edits and approvals', async () => {
    const base=await published(baseConfig('archived-feedback'));
    const [{draft_id:source}]=await db.query('SELECT draft_id FROM assembly_candidates WHERE id=$1',[base.candidateId]);
    const selected=await acceptedRun(base.candidateId,base.packageDigest,'原来的验收说明');
    const later=await acceptedRun(base.candidateId,base.packageDigest,'另一场试跑的专用备注');
    const [{task_id:task}]=await db.query('SELECT task_id FROM assembly_runs WHERE id=$1',[selected]);
    const finding={id:'diff',status:'missing',reason:'本次报价差额带有浮点尾数',evidenceIds:[]};
    await db.query('UPDATE task_acceptance_rounds SET assessment=$2 WHERE task_id=$1',[task,{items:[finding]}]);
    await db.query("UPDATE tasks SET state='awaiting_review' WHERE id=$1",[task]);
    await db.query('UPDATE assembly_runs SET accepted=false WHERE id=$1',[selected]);
    await db.query('UPDATE assembly_drafts SET deleted_at=now() WHERE id=$1',[source]);
    await published(baseConfig(base.agentId,'1.1.0'));
    const editing=(await post(route,{baseRelease:base,config:{datasetIds:['separate-draft-only']}})).json();
    expect(editing.config.version).toBe('1.1.1');
    const originalDraft=await detail(source);
    const reviewId=originalDraft.runs.find((r:{id:string})=>r.id===selected).reviewId;
    const repair=route+'/'+source+'/runs/'+selected+'/optimize';
    const request={candidateId:base.candidateId,packageDigest:base.packageDigest,reviewId,revision:originalDraft.revision,
      feedback:'请将差额四舍五入到分',requestId:'repair-archived',config:{datasetIds:['unapproved'],capabilities:['unapproved.write']}};
    runner.mockResolvedValueOnce({lastMessage:JSON.stringify(rounded)});
    const starts=await Promise.all([post(repair,request),post(repair,request)]);
    for(const response of starts) expect(response.statusCode,response.body).toBe(201);
    const receipt=starts[0].json();
    expect(starts[1].json()).toMatchObject({draftId:receipt.draftId,operationId:receipt.operationId,revision:1});
    expect(receipt.draftId).not.toBe(source);
    expect(receipt.draftId).not.toBe(editing.id);
    await vi.waitFor(async()=>expect((await detail(receipt.draftId)).candidates.map((c:{id:string})=>c.id)).toEqual([receipt.operationId]),{timeout:12000});
    const prompt=reviewing.historyInputs.at(-1)!.prompt;
    expect(prompt).toContain(request.feedback);
    expect(prompt).toContain(finding.reason);
    expect(prompt).not.toContain('另一场试跑的专用备注');
    expect(runner.mock.calls.at(-1)![0].prompt).not.toContain(finding.reason);
    const upgraded=await detail(receipt.draftId);
    expect(upgraded).toMatchObject({baseRelease:base,description:oldRequest,config:{...baseConfig(base.agentId,'1.1.2'),datasetIds:[]},runs:[]});
    expect(upgraded.operations).toMatchObject([{id:receipt.operationId,kind:'generate',state:'completed',
      optimizationSource:{draftId:source,candidateId:base.candidateId,runId:selected,packageDigest:base.packageDigest}}]);
    expect(upgraded.messages.at(-1)).toMatchObject({candidateId:receipt.operationId});
    const comparison=await app.inject({method:'GET',url:route+'/'+upgraded.id+'/candidates/'+receipt.operationId+'/source',headers});
    expect(comparison.json().files).toContainEqual({path:'src/business.ts',previousContent:original.source,content:rounded.source});
    expect((await detail(editing.id)).config).toEqual(editing.config);
    const persisted=await detail(source);
    expect(persisted.deletedAt).toBeTruthy();
    expect(persisted.messages).toEqual(originalDraft.messages);
    expect(persisted.runs.find((r:{id:string})=>r.id===selected)).toMatchObject({accepted:false,feedback:'原来的验收说明',state:'awaiting_review',
      reviewId,reviewDecision:null,findings:[finding],optimizations:[{...receipt,state:'completed',feedback:request.feedback}]});
    expect(persisted.runs.find((r:{id:string})=>r.id===later).optimizations).toEqual([]);
    expect(await db.query('SELECT version,status FROM agent_versions WHERE agent_id=$1 ORDER BY version',[base.agentId]))
      .toEqual([{version:'1.0.0',status:'ready'},{version:'1.1.0',status:'ready'}]);
    expect(await db.query('SELECT candidate_id,run_id,package_digest FROM assembly_releases WHERE agent_id=$1 AND version=$2',[base.agentId,base.version]))
      .toEqual([{candidate_id:base.candidateId,run_id:base.runId,package_digest:base.packageDigest}]);
    expect((await post(route+'/'+receipt.draftId+'/publish',{candidateId:receipt.operationId,runId:selected,requestId:'no-carried-approval'})).statusCode).toBe(404);
    expect((await post(repair,{...request,feedback:'另一份意见'})).statusCode).toBe(409);
    expect((await post(route+'/'+source+'/runs/'+later+'/optimize',request)).statusCode).toBe(409);
  },20000);

  it('recovers a queued repair after restart and retains the selected failed checks without a manual comment', async () => {
    const draft=(await post(route,{config:baseConfig('resume-feedback')})).json(), id=randomUUID();
    const digest=await saveCandidate(id,draft.id,1,draft.config,join(root,'assembly','candidates',id));
    const runId=await acceptedRun(id,digest);
    const [{task_id:taskId}]=await db.query('SELECT task_id FROM assembly_runs WHERE id=$1',[runId]);
    const check={name:'含税金额',required:true,passed:false,message:'含税金额与基准不符'};
    const review={items:[{id:'diff',status:'missing',reason:'排队时发现缺少含税合计',evidenceIds:[]}]};
    await db.query('UPDATE assembly_runs SET accepted=false,feedback=NULL,assertions=$2 WHERE id=$1',[runId,JSON.stringify([check])]);
    await db.query("UPDATE tasks SET state='failed' WHERE id=$1",[taskId]);
    await db.query('UPDATE task_acceptance_rounds SET assessment=$2 WHERE task_id=$1',[taskId,review]);
    const {reviewId}=(await detail(draft.id)).runs[0];
    await app.get(AssemblyService).onModuleDestroy();
    const path=route+'/'+draft.id+'/runs/'+runId+'/optimize';
    const body={candidateId:id,packageDigest:digest,revision:1,reviewId,requestId:'resume-repair'};
    const first=await post(path,body);
    expect(first.statusCode,first.body).toBe(201);
    const result=first.json();
    expect(result).toMatchObject({draftId:draft.id,state:'queued',revision:1});
    expect((await detail(draft.id)).candidates).toHaveLength(1);
    await db.query("INSERT INTO task_acceptance_rounds(id,task_id,round,criteria,assessment) VALUES($1,$2,2,'[]',$3)",
      [randomUUID(),taskId,{items:[{id:'new',status:'uncertain',reason:'后来另一轮的独有意见'}]}]);
    await app.close();
    app=await openApplication();
    runner.mockResolvedValueOnce({lastMessage:JSON.stringify(rounded)});
    app.get(AssemblyService).start();
    await vi.waitFor(async()=>expect((await detail(draft.id)).operations[0].state).toBe('completed'),{timeout:12000});
    const prompt=reviewing.historyInputs.at(-1)!.prompt;
    expect(prompt).toContain(review.items[0].reason);
    expect(prompt).not.toContain('后来另一轮的独有意见');
    const after=await detail(draft.id);
    expect(after.candidates.map((c:{id:string})=>c.id)).toContain(result.operationId);
    expect(after.runs).toMatchObject([{id:runId,accepted:false,feedback:null,state:'failed',assertions:[check],
      optimizations:[{operationId:result.operationId,feedback:'',state:'completed'}]}]);
    expect((await post(path,body)).json()).toEqual({...result,state:'completed'});
    const saved=await post(route+'/'+draft.id+'/save',{revision:1,description:'另一份编辑',config:draft.config});
    expect(saved.statusCode).toBe(201);
    expect((await post(path,body)).json()).toEqual({...result,state:'completed'});
    expect((await post(path,{...body,feedback:'换一份修复内容'})).statusCode).toBe(409);
    expect((await detail(draft.id)).operations).toHaveLength(1);
    expect(await db.query('SELECT version FROM assembly_releases WHERE candidate_id=$1',[result.operationId])).toEqual([]);
  },20000);

  it('rejects stale, foreign, in-progress and undiagnosed selections before creating any repair', async () => {
    const draft=(await post(route,{config:baseConfig('guard-feedback')})).json(), id=randomUUID();
    const digest=await saveCandidate(id,draft.id,1,draft.config,join(root,'assembly','candidates',id));
    const run=await acceptedRun(id,digest);
    const [{task_id:task}]=await db.query('SELECT task_id FROM assembly_runs WHERE id=$1',[run]);
    const path=route+'/'+draft.id+'/runs/'+run+'/optimize';
    const request={candidateId:id,packageDigest:digest,revision:1,feedback:'写清币种',requestId:'guard'};
    expect((await post(path,{...request,feedback:' '})).statusCode).toBe(400);
    for(const change of [{candidateId:'different'},{packageDigest:'different'},{revision:2},{reviewId:'different'}])
      expect((await post(path,{...request,...change})).statusCode).toBe(409);
    const other=(await post(route,{config:baseConfig('other-feedback')})).json();
    expect((await post(route+'/'+other.id+'/runs/'+run+'/optimize',request)).statusCode).toBe(404);
    await db.query("UPDATE tasks SET state='running' WHERE id=$1",[task]);
    expect((await post(path,request)).statusCode).toBe(409);
    await db.query("UPDATE tasks SET state='accepted' WHERE id=$1",[task]);
    const edit=await post(route+'/'+draft.id+'/save',{revision:1,description:'新委托',config:{...draft.config,datasetIds:['private-new-selection']}});
    expect(edit.statusCode).toBe(201);
    expect((await post(path,{...request,revision:2})).statusCode).toBe(409);
    expect((await post(route+'/'+draft.id+'/delete',{revision:2})).statusCode).toBe(201);
    expect((await post(path,{...request,revision:2})).statusCode).toBe(409);
    expect((await detail(draft.id)).runs[0]).toMatchObject({accepted:true,feedback:'采用已认可样例的意见',optimizations:[]});
    expect((await detail(draft.id)).operations).toEqual([]);
  });

  it('keeps the optimization feedback when generation fails without changing the approved test',async()=>{
    const draft=(await post(route,{config:baseConfig('failed-feedback')})).json(),id=randomUUID();
    const digest=await saveCandidate(id,draft.id,1,draft.config,join(root,'assembly','candidates',id));
    const run=await acceptedRun(id,digest,'原测试已经认可');
    const path=route+'/'+draft.id+'/runs/'+run+'/optimize';
    const request={candidateId:id,packageDigest:digest,revision:1,feedback:'每一项都显示币种',requestId:'failed-request'};
    runner.mockRejectedValueOnce(new Error('生成期间模型连接中断'));
    const started=await post(path,request);
    expect(started.statusCode,started.body).toBe(201);
    const {operationId}=started.json();
    await vi.waitFor(async()=>expect((await detail(draft.id)).operations[0].state).toBe('failed'),{timeout:8000});
    const history=await detail(draft.id);
    expect(history.runs).toMatchObject([{accepted:true,feedback:'原测试已经认可',state:'accepted',
      optimizations:[{operationId,feedback:request.feedback,state:'failed'}]}]);
    expect(history.candidates.map((c:{id:string})=>c.id)).toEqual([id]);
    expect(history.messages.at(-1)).toMatchObject({operationId,content:expect.stringContaining('生成期间模型连接中断')});
    expect((await post(path,request)).json()).toEqual({operationId,draftId:draft.id,revision:1,state:'failed'});
  },12000);

  it('refuses an unregistered or damaged publication before leaving a repair draft',async()=>{
    for(const status of ['registering','ready']) {
      const base=await published(baseConfig('integrity-feedback-'+status),{status});
      const [{draft_id:source}]=await db.query('SELECT draft_id FROM assembly_candidates WHERE id=$1',[base.candidateId]);
      const file=join(root,'packages','mg-assembled-'+base.candidateId,'src','business.ts');
      const originalBytes=await readFile(file);
      try {
        if(status==='ready') await writeFile(file,'changed after approval');
        const response=await post(route+'/'+source+'/runs/'+base.runId+'/optimize',
          {revision:2,candidateId:base.candidateId,packageDigest:base.packageDigest,requestId:'integrity',feedback:'改进差额说明'});
        expect(response.statusCode,response.body).toBe(409);
        expect(await db.query("SELECT id FROM assembly_drafts WHERE config->>'agentId'=$1",[base.agentId])).toEqual([{id:source}]);
        expect((await detail(source)).runs[0].optimizations).toEqual([]);
      } finally {
        if(status==='ready') await writeFile(file,originalBytes);
      }
    }
  });

  it('uses the current work order decision for uncertain delivery, then recognizes and publishes the sealed run exactly once', async () => {
    const draft=(await post(route,{config:baseConfig('reviewed-artwork')})).json();
    const id=randomUUID();
    const digest=await saveCandidate(id,draft.id,1,draft.config,join(root,'assembly','candidates',id));
    const runId=await acceptedRun(id,digest);
    const path=route+'/'+draft.id;
    const [{task_id:taskId}]=await db.query('SELECT task_id FROM assembly_runs WHERE id=$1',[runId]);
    const [previous]=await db.query('SELECT id FROM task_acceptance_rounds WHERE task_id=$1',[taskId]);
    const reviewId=randomUUID();
    const criteria=[{id:'R1',priority:'required',requirement:'画面能体现诗意'}];
    const assessment={items:[{id:'R1',status:'uncertain',reason:'需要核对画面',evidenceIds:['E12']}],
      evidence:[{id:'E12',node:'candidate',source:'artifact:painting.png',text:'该工单的已归档图片'}],deliveries:null};
    await db.query('UPDATE assembly_runs SET accepted=false,feedback=NULL WHERE id=$1',[runId]);
    await db.query("UPDATE tasks SET state='awaiting_review' WHERE id=$1",[taskId]);
    await db.query("UPDATE task_acceptance_rounds SET decision='accept',decided_at=now() WHERE id=$1",[previous.id]);
    await db.query('INSERT INTO task_acceptance_rounds(id,task_id,round,criteria,assessment) VALUES($1,$2,2,$3,$4)',
      [reviewId,taskId,JSON.stringify(criteria),assessment]);
    const read=async()=>(await app.inject({method:'GET',url:path,headers})).json().runs[0];
    const recognize=(body:Record<string,unknown>)=>post(path+'/runs/'+runId+'/accept',body);
    const submit=()=>post(path+'/publish',{candidateId:id,runId,requestId:'submit-reviewed'});
    expect(await read()).toMatchObject({state:'awaiting_review',accepted:false,reviewId,reviewDecision:null,
      reviewRound:2,businessReview:{status:'needs_review',criteriaIds:['R1']}});
    expect((await recognize({feedback:'通过'})).statusCode).toBe(409);
    expect((await submit()).statusCode).toBe(409);
    expect((await post('/v1/tasks/'+taskId+'/review',{decision:'accept',reviewId})).statusCode).toBe(201);
    expect(await read()).toMatchObject({state:'accepted',accepted:false,reviewDecision:'accept',reviewDecidedAt:expect.any(String),
      businessReview:{status:'human_confirmed',criteriaIds:['R1']},findings:assessment.items});
    expect((await submit()).statusCode).toBe(409);
    for (const mismatch of [{candidateId:'other'},{packageDigest:'other'},{reviewId:previous.id}])
      expect((await recognize({feedback:'通过',...mismatch})).statusCode).toBe(409);
    const body={candidateId:id,packageDigest:digest,reviewId,feedback:'已查看图片，画面体现诗意。'};
    const recognized=await Promise.all([recognize(body),recognize(body)]);
    expect(recognized.map(r=>r.statusCode)).toEqual([201,201]);
    expect(await read()).toMatchObject({accepted:true,feedback:body.feedback,findings:assessment.items});
    expect(await db.query("SELECT kind FROM task_activity_events WHERE task_id=$1 AND kind='trial_user_accepted'",[taskId]))
      .toEqual([{kind:'trial_user_accepted'}]);
    expect((await submit()).json()).toMatchObject({candidateId:id,packageDigest:digest,state:'pending_review'});
    expect(await db.query('SELECT run_id FROM assembly_releases WHERE candidate_id=$1',[id])).toEqual([{run_id:runId}]);
  });

  it('keeps historical null assessments readable and blocks recognition of stale evidence or broken fixed checks', async () => {
    const draft=(await post(route,{config:baseConfig('incomplete-artwork')})).json(), id=randomUUID();
    const digest=await saveCandidate(id,draft.id,1,draft.config,join(root,'assembly','candidates',id));
    const runId=await acceptedRun(id,digest), path=route+'/'+draft.id;
    const [{task_id:taskId}]=await db.query('SELECT task_id FROM assembly_runs WHERE id=$1',[runId]);
    const read=async()=>(await app.inject({method:'GET',url:path,headers})).json().runs[0];
    const accept=()=>post(path+'/runs/'+runId+'/accept',{feedback:'通过'});
    await db.query('UPDATE assembly_runs SET accepted=false WHERE id=$1',[runId]);
    const setAssessment=(assessment:unknown)=>db.query("UPDATE task_acceptance_rounds SET decision='accept',assessment=$2 WHERE task_id=$1",[taskId,assessment]);
    const uncertain={id:'diff',status:'uncertain',evidenceIds:['E1']};
    await setAssessment({items:[uncertain],evidence:null,deliveries:{}});
    expect((await read()).businessReview.status).toBe('no_evidence');
    expect((await accept()).statusCode).toBe(409);
    await setAssessment({items:[uncertain],evidence:[{id:'E1',source:'trial-assertion:numeric',node:'candidate'}],
      deliveries:[{node:'someone-else',answer:'另一节点的内容'}]});
    expect((await read()).businessReview.status).toBe('no_evidence');
    await setAssessment({items:[{...uncertain,status:'missing'}],deliveries:[{node:'candidate',answer:'不完整的交付'}]});
    expect((await read()).businessReview.status).toBe('missing');
    expect((await accept()).statusCode).toBe(409);
    await setAssessment({items:[uncertain],deliveries:[{node:'candidate',answer:'可人工核对的交付'}]});
    await db.query("UPDATE tasks SET revision_number=1 WHERE id=$1",[taskId]);
    expect((await read()).businessReview.status).toBe('candidate_incomplete');
    expect((await accept()).statusCode).toBe(409);
    await db.query("UPDATE tasks SET revision_number=0 WHERE id=$1",[taskId]);
    await db.query("UPDATE assembly_runs SET package_digest='another-package' WHERE id=$1",[runId]);
    expect((await accept()).statusCode).toBe(409);
    await db.query('UPDATE assembly_runs SET package_digest=$2,assertions=$3 WHERE id=$1',
      [runId,digest,JSON.stringify([{name:'留白比例',required:true,passed:false,message:'/blankRegions 不符'}])]);
    expect((await accept()).statusCode).toBe(409);
    expect((await post(path+'/publish',{candidateId:id,runId,requestId:'wrong'})).statusCode).toBe(409);
    expect((await read()).accepted).toBe(false);
  });
});
