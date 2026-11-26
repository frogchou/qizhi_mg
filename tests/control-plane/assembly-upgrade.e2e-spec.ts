import { createHash, randomUUID } from 'node:crypto';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../../apps/control-plane/src/app.module.js';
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
let app: NestFastifyApplication, root: string;
const post = (path: string, payload: Record<string,unknown>) => app.inject({method:'POST', url:path, headers, payload});
const oldRequest = '请比较两份有效报价。\n标明差额并保留原始币种。';
const baseConfig = (agentId: string, version = '1.0.0') => normalizeDraft({agentId, version,
  displayName:'报价比较', description:'计算差额', capability:'enterprise.quote.compare',
  workflow:'读取报价，比较金额，交回差额。', criteria:['交回差额']});
const original: GeneratedAgency = {
  source:'export function run(){return {kind:"finish",output:{answer:"原规则"}}}',
  inputFields:[], resultFields:[{name:'answer',type:'string',description:'验收结果'}],
  cases:[{name:'原始固定样例',required:true,inputJson:'{"brief":"报价核对"}',files:[],replies:[],
    expect:[{path:'/output/answer',operator:'equals',valueJson:'"原规则"'}]}],
};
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

describe('upgrading an exact published assembly', () => {
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(),'assembly-upgrade-'));
    vi.stubEnv('MG_ASSEMBLY_ROOT',join(root,'assembly'));
    vi.stubEnv('MG_ASSEMBLY_IMAGE','sha256:'+'a'.repeat(64));
    await db.initialize(); await db.dropDatabase(); await db.runMigrations();
    app = await NestFactory.create(AppModule.register({dataSource:db,
      adminTokenHash:createHash('sha256').update('assembly-upgrade-test').digest('hex'),assemblyRunner:{run:runner},
      taskRuntime:{workspaceRoot:join(root,'tasks'),agentPackageRoot:join(root,'packages'),ragflowBaseUrl:'',ragflowApiKey:'',datasetIds:[]},
      nodeManager:{requestSelfCheck:vi.fn(),syncReadyVersion:vi.fn(),revokeVersion:vi.fn()}}),new FastifyAdapter(),{logger:false});
    await app.init();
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
    const legacy = await published(baseConfig('legacy-quote'),{legacy:true});
    expect((await post(route,{baseRelease:legacy,description:'客户端占位文字'})).json().description).toBe('计算差额');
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
    const generated = {...original,source:original.source.replace('原规则','新规则'),
      cases:[{...original.cases[0],name:'新增边界样例'}]};
    let generate!: () => void;
    runner.mockImplementationOnce(() => new Promise(resolve => { generate = () => resolve({lastMessage:JSON.stringify(generated)}); }));
    const pending = (await post(route+'/'+draft.id+'/generate',{revision:1,requestId:'regenerate'})).json();
    await vi.waitFor(() => expect(generate).toBeTypeOf('function'),{timeout:10000});
    const prompt = runner.mock.calls.at(-1)![0].prompt;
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
    expect(files.find(f => f.path === 'src/business.ts')).toMatchObject({previousContent:original.source,content:generated.source});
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
