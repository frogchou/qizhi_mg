import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { AppModule } from '../../apps/control-plane/src/app.module.js';
import { normalizeDraft } from '../../apps/control-plane/src/assembly/rules.js';
import { signTrialReceipt } from '../../apps/control-plane/src/assembly-platform/receipt.js';
import { createControlPlaneDataSource } from '../../apps/control-plane/src/database/data-source.js';
import { RegistryService } from '../../apps/control-plane/src/registry/registry.service.js';
import { CapabilityCatalogService } from '../../apps/control-plane/src/planning/capability-catalog.service.js';
import { CodexPlannerService, type PlannerOutput } from '../../apps/control-plane/src/planning/codex-planner.service.js';
import type { NodeManagerLauncher } from '../../apps/control-plane/src/tasks/task-scheduler.service.js';
import { AssemblyResourcesService } from '../../apps/control-plane/src/assembly/resources.service.js';
import { compile, seal } from '../../packages/assembled-agent/src/package.js';
import type { GeneratedAgency } from '../../packages/assembled-agent/src/types.js';
import { archiveDirectory } from './platform-test-archive.js';
import { requiredTestDatabaseUrl } from './test-database.js';

const database=createControlPlaneDataSource(requiredTestDatabaseUrl());
const token='external-integrator-test';
const headers={authorization:'Bearer '+token};
const route='/v1/assembly-platform/releases';
let app:NestFastifyApplication;
let root:string;
const startInstance=vi.fn<NodeManagerLauncher['startInstance']>(async job=>({instanceId:job.instanceId,unitName:'fixture-'+job.instanceId}));

beforeAll(async()=>{
  root=await mkdtemp(join(tmpdir(),'assembly-promotion-'));
  vi.stubEnv('MG_ASSEMBLY_PLATFORM_TOKEN_SHA256',createHash('sha256').update(token).digest('hex'));
  vi.stubEnv('MG_ASSEMBLY_PLATFORM_ROLE','production');
  vi.stubEnv('MG_ASSEMBLY_PLATFORM_PROMOTION_KEY','test-environment-promotion-secret-1234');
  vi.stubEnv('MG_ASSEMBLY_IMAGE','sha256:'+'a'.repeat(64));
  await database.initialize(); await database.dropDatabase(); await database.runMigrations();
  const nodeManager={startInstance,async requestSelfCheck(){},async syncReadyVersion(){},async revokeVersion(){}};
  app=await NestFactory.create<NestFastifyApplication>(AppModule.register({dataSource:database,
    adminTokenHash:createHash('sha256').update('operator').digest('hex'),
    taskRuntime:{agentPackageRoot:join(root,'installed'),workspaceRoot:join(root,'tasks'),ragflowBaseUrl:'',ragflowApiKey:'',datasetIds:[]},
    nodeManager}),new FastifyAdapter(),{logger:false});
  await app.init();
});
afterAll(async()=>{
  await app?.close(); if(database.isInitialized)await database.destroy(); vi.unstubAllEnvs();
  if(root)await rm(root,{recursive:true,force:true});
});

async function publication(version:string,description='回传本次请求',agentId='portable-summary-test',capability='example.summary') {
  const config=normalizeDraft({agentId,version,displayName:'摘要测试',description,
    capability,workflow:'返回摘要',criteria:['返回文本'],useRuntimeNative:false});
  const pkgRoot=join(root,randomUUID());
  const generated:GeneratedAgency={source:'export function run(job){return {kind:"finish",output:{answer:job.input.brief}}}',
    inputFields:[],resultFields:[{name:'answer',type:'string',description:'摘要'}],cases:[]};
  const {packageDigest}=await seal(pkgRoot,config,{skills:[],mcpTools:[]},generated,compile(generated.source));
  const receipt=signTrialReceipt({agentId,version,packageDigest,trialId:randomUUID(),taskId:randomUUID(),acceptedAt:new Date().toISOString()});
  return {agentId,version,packageDigest,archiveBase64:await archiveDirectory(pkgRoot),receipt};
}

async function reviewerEntry(agentId:string,version:string) {
  const response=await app.inject({method:'GET',url:'/v1/factory/agents',query:{agentId,version},
    headers:{authorization:'Bearer operator'}});
  expect(response.statusCode,response.body).toBe(200);
  expect(response.json().total).toBe(1);
  return response.json().items[0];
}

it('promotes only the tested bytes once, exposes approval state and fences retired versions',async()=>{
  const first=await publication('1.0.0');
  const submit=(payload:typeof first)=>app.inject({method:'POST',url:route,headers,payload});
  const id=first.agentId;
  const results=await Promise.all([submit(first),submit(first)]);
  for(const result of results){
    expect(result.statusCode,result.body).toBe(201);
    expect(result.json()).toMatchObject({agentId:id,version:first.version,packageDigest:first.packageDigest,status:'pending_review'});
  }
  expect(await database.query('SELECT count(*)::int AS n FROM assembly_releases')).toEqual([{n:1}]);
  expect(await database.query('SELECT count(*)::int AS n FROM assembly_runs')).toEqual([{n:0}]);
  expect((await reviewerEntry(id,first.version)).assembly.submission).toEqual({mode:'verified_trial',
    trialId:first.receipt.trialId,taskId:first.receipt.taskId,acceptedAt:first.receipt.acceptedAt});
  // Existing signed evidence survives both migration directions before any manual submissions exist.
  await database.undoLastMigration();
  await database.runMigrations();
  expect((await reviewerEntry(id,first.version)).assembly.submission.mode).toBe('verified_trial');
  const other=await publication('1.0.0','同一版本的不同源码配置');
  expect(results.filter(r=>r.json().reused)).toHaveLength(1);
  const collision=await submit(other);
  expect(collision.statusCode).toBe(409);
  expect(collision.json()).toMatchObject({code:'assembly_version_occupied',nextVersion:'1.0.1',statusCode:409,
    message:expect.stringContaining('已登记该版本的其他生成包')});
  const registry=app.get(RegistryService);
  await registry.approve(id,first.version);
  const read=()=>app.inject({method:'GET',url:route+'/'+id+'/'+first.version,headers});
  expect((await read()).json().status).toBe('ready');
  const ready=app.get(CapabilityCatalogService), versions=[id+'@'+first.version];
  expect(await ready.listReady(versions)).toEqual(expect.arrayContaining([expect.objectContaining({agentId:id})]));
  expect((await submit(first)).json()).toMatchObject({status:'ready',reused:true});
  const publishedCode=join(root,'installed','mg-assembled-external-'+first.packageDigest,'dist','business.mjs');
  const originalBytes=await readFile(publishedCode);
  await writeFile(publishedCode,'changed after registration');
  expect((await submit(first)).statusCode).toBe(409);
  await writeFile(publishedCode,originalBytes);
  await registry.deleteVersion(id,first.version);
  expect((await read()).json().status).toBe('deleted');
  const retired=await submit(first);
  expect(retired.statusCode).toBe(409);
  expect(retired.json()).toMatchObject({code:'assembly_version_retired',nextVersion:'1.0.1'});
  expect((await submit(await publication('0.9.9'))).statusCode).toBe(409);
},30_000);

it('schedules the same approved film package from desktop, Feishu direct chat and group chat',async()=>{
  const capability='media.keyframe.film', goal='制作一个定格动画视频', appId='cli_parity', tenantKey='test-parity';
  const sha=(s:string)=>createHash('sha256').update(s).digest('hex');
  const secret=randomUUID();
  vi.stubEnv('MG_INTAKE_SERVICE_TOKEN_SHA256',sha(secret));
  vi.stubEnv('MG_FEISHU_APP_ID',appId);vi.stubEnv('MG_FEISHU_TENANT_KEY',tenantKey);
  const request=async(url:string,body:object,credential:string)=>{
    const r=await app.inject({method:'POST',url,headers:{authorization:'Bearer '+credential},payload:body});
    expect(r.statusCode,r.body).toBeLessThan(300);
    return r.json();
  };
  const release=await publication('1.0.0',goal,'film-fixture',capability);
  await request(route,release,token);
  await app.get(RegistryService).approve(release.agentId,release.version);
  const user=await request('/v1/tokens',{name:'渠道一致性',role:'user',enabled:true,expiresAt:null,purpose:'测试',datasetIds:[]},'operator');
  const pair=await request('/v1/me/feishu/pair',{},user.secret);
  const dm={appId,tenantKey,chatType:'p2p',chatId:'oc_dm',openId:'ou_owner'};
  const group={...dm,chatType:'group',chatId:'oc_group'};
  const ch=(op:string,body:object)=>request('/v1/intake/feishu/'+op,body,secret);
  await ch('bind',{...dm,codeDigest:sha(pair.code)});
  await request('/v1/me/feishu/confirm',{id:pair.id},user.secret);
  await ch('group',{...group,event:'join',occurredAt:new Date().toISOString()});
  const planner=vi.spyOn(app.get(CodexPlannerService),'plan').mockResolvedValue({
    intent:goal,summary:goal,assumptions:[],risks:[],deliverables:['video.mp4'],nodeReasons:{film:goal},
    plan:{version:'v1',nodes:[{id:'film',type:'agent_call',capability,workspace:{mode:'isolated'},input:{brief:goal}},{id:'end',type:'end',dependsOn:['film']}]},
  } as PlannerOutput);
  try {
    for (const chat of [null,dm,group]) {
      const startCount=startInstance.mock.calls.length,planCount=planner.mock.calls.length;
      const {taskId}=chat ? await ch('create',{...chat,goal,operationKey:randomUUID(),messageId:randomUUID(),occurredAt:new Date().toISOString()}) :
        await request('/v1/tasks',{goal,sourceSystem:'qizhi_desktop',acceptanceMode:'human_review'},user.secret);
      await vi.waitFor(()=>expect(planner.mock.calls.length).toBeGreaterThan(planCount));
      expect(planner.mock.calls[planCount][0].capabilities).toContainEqual(expect.objectContaining({capability,agentId:release.agentId,version:release.version}));
      await vi.waitFor(()=>expect(startInstance.mock.calls.length).toBe(startCount+1),{timeout:5000});
      const [job]=startInstance.mock.calls[startCount];
      expect(job).toMatchObject({agentId:release.agentId,version:release.version});
      expect(job).not.toHaveProperty('isolatedTaskId');
      expect(JSON.parse(await readFile(job.envelopePath,'utf8'))).toMatchObject({taskId,input:{brief:goal}});
    }
  } finally {planner.mockRestore();}
},30_000);

it.each([['not_run','2.0.0'],['failed','2.1.0'],['accepted','2.2.0']])('queues manual %s evidence once and withholds execution',async(testState,version)=>{
  const {receipt,...pkg}=await publication(version);
  const submit=(payload:Record<string,unknown>,authorization=headers.authorization)=>app.inject({
    method:'POST',url:route,headers:{authorization},payload});
  const submission={mode:'manual_review',testState,...(testState==='failed'?{trialId:'trial-a',businessReview:'needs_review'}:{})};
  const request={...pkg,submission};
  const forged={...receipt,signature:'0'.repeat(64)};
  expect((await submit(request,'Bearer operator')).statusCode).toBe(401);
  expect((await submit({...request,receipt:forged})).statusCode).toBe(400);
  expect((await submit({...pkg,receipt:forged})).statusCode).toBe(403);
  expect((await submit({...request,packageDigest:'0'.repeat(64)})).statusCode).toBe(400);
  expect((await submit({...pkg,receipt,packageDigest:'0'.repeat(64)})).statusCode).toBe(403);
  expect((await submit({...request,submission:{...submission,testState:'passed'}})).statusCode).toBe(400);
  expect((await submit({...request,submission:{...submission,signature:receipt.signature}})).statusCode).toBe(400);
  const results=await Promise.all([submit(request),submit(request)]);
  for(const res of results){
    expect(res.statusCode,res.body).toBe(201);
    expect(res.json()).toMatchObject({agentId:pkg.agentId,version,packageDigest:pkg.packageDigest,status:'pending_review'});
  }
  expect((await submit({...request,submission:{mode:'manual_review',testState:'stopped'}})).statusCode).toBe(201);
  expect((await submit({...pkg,receipt})).statusCode).toBe(201);
  expect((await submit({...pkg,receipt:forged})).statusCode).toBe(403);
  const otherPkg=await publication(version,'另一封存内容');
  expect(results.filter(r=>r.json().reused)).toHaveLength(1);
  const conflict=await submit(otherPkg);
  expect(conflict.statusCode).toBe(409);
  expect(conflict.json()).toMatchObject({code:'assembly_version_occupied',nextVersion:version.slice(0,-1)+'1'});
  const row=await reviewerEntry(pkg.agentId,version);
  expect(row).toMatchObject({status:'pending_review',approvedAt:null,assembly:{runId:null,packageDigest:pkg.packageDigest}});
  expect(row.assembly.submission).toEqual(submission);
  const records=await database.query('SELECT external_manual_submission,external_trial_receipt,run_id FROM assembly_releases WHERE agent_id=$1 AND version=$2',[pkg.agentId,version]);
  expect(records).toEqual([{external_manual_submission:submission,external_trial_receipt:null,run_id:null}]);
  await expect(database.query('UPDATE assembly_releases SET external_trial_receipt=$3 WHERE agent_id=$1 AND version=$2',[pkg.agentId,version,receipt]))
    .rejects.toMatchObject({code:'23514'});
  expect(await database.query("SELECT payload->>'submissionMode' AS mode FROM audit_events WHERE action='assembly.external_release_received' AND payload->>'agentId'=$1 AND payload->>'version'=$2",[pkg.agentId,version])).toEqual([{mode:'manual_review'}]);
  expect(await app.get(CapabilityCatalogService).listReady([pkg.agentId+'@'+version])).toEqual([]);
  expect(await database.query('SELECT count(*)::int AS n FROM assembly_runs')).toEqual([{n:0}]);
  expect((await app.inject({method:'POST',url:'/v1/agents/'+pkg.agentId+'/versions/'+version+'/approve',headers})).statusCode).toBe(401);
},30_000);

it('registers only references matching the production catalog, retaining its separate approval gate',async()=>{
  const resource=await app.get(AssemblyResourcesService).register({kind:'skill',id:'formal-rule',version:'1.0.0',label:'验收规则',
    description:'评估文字',content:'stored only on this control plane'});
  const config=normalizeDraft({agentId:'formal-references',version:'1.0.0',displayName:'验收',capability:'example.verify',
    description:'核对文本',workflow:'检查输入文本',criteria:['给出回执'],useRuntimeNative:false,skills:[resource.token]});
  const source='export function run(job){return {kind:"finish",output:{answer:"ok"}}}';
  async function submit(digest:string,manual=false) {
    const path=join(root,randomUUID());
    const pins={format:'platform-resource-refs/v1' as const,skills:[{id:resource.id,version:resource.version,digest}],mcpTools:[]};
    const {packageDigest}=await seal(path,config,pins,{source,inputFields:[],resultFields:[],cases:[]},compile(source));
    const identity={agentId:config.agentId,version:config.version,packageDigest};
    const receipt=signTrialReceipt({...identity,trialId:randomUUID(),taskId:randomUUID(),acceptedAt:new Date().toISOString()});
    const evidence=manual?{submission:{mode:'manual_review',testState:'not_run'}}:{receipt};
    return app.inject({method:'POST',url:route,headers,payload:{...identity,...evidence,archiveBase64:await archiveDirectory(path)}});
  }
  const mismatch=await submit('1'.repeat(64));expect(mismatch.statusCode,mismatch.body).toBe(409);
  expect(mismatch.body).toContain('skill/'+resource.token);
  const manualMismatch=await submit('1'.repeat(64),true);expect(manualMismatch.statusCode,manualMismatch.body).toBe(409);
  const accepted=await submit(resource.digest);expect(accepted.statusCode,accepted.body).toBe(201);
  expect(accepted.json().status).toBe('pending_review');
  const [candidate]=await database.query('SELECT resource_lock FROM assembly_candidates WHERE package_digest=$1',[accepted.json().packageDigest]);
  expect(candidate.resource_lock).toEqual({format:'platform-resource-refs/v1',skills:[{id:resource.id,version:resource.version,digest:resource.digest}],mcpTools:[]});
});

it('restores a deleted external agent only for a newer reviewed submission, never a retired version',async()=>{
  const id='restore-external-test', registry=app.get(RegistryService);
  const submit=(payload:object)=>app.inject({method:'POST',url:route,headers,payload});
  const first=await publication('1.0.0','初版',id);
  expect((await submit(first)).statusCode).toBe(201);
  await registry.approve(id,'1.0.0');
  const {receipt,...pkg}=await publication('1.0.1','新版',id);
  const request={...pkg,submission:{mode:'manual_review',testState:'not_run'}};
  const identity=async()=> (await database.query('SELECT lifecycle,deleted_at FROM agents WHERE id=$1',[id]))[0];
  await registry.deleteAgent(id);
  const deleted=await identity();
  expect(deleted.lifecycle).toBe('deleted');
  expect((await submit(first)).json()).toMatchObject({code:'assembly_version_retired',nextVersion:'1.0.1'});
  expect((await submit(await publication('0.9.9','旧版',id))).json()).toMatchObject({code:'assembly_version_too_low',nextVersion:'1.0.1'});
  expect((await submit({...pkg,receipt:{...receipt,signature:'0'.repeat(64)}})).statusCode).toBe(403);
  expect(await identity()).toEqual(deleted);
  const results=await Promise.all([submit(request),submit(request)]);
  for(const response of results){
    expect(response.statusCode,response.body).toBe(201);
    expect(response.json()).toMatchObject({status:'pending_review',packageDigest:pkg.packageDigest});
  }
  expect(results.filter(r=>r.json().reused)).toHaveLength(1);
  expect(await identity()).toEqual({lifecycle:'active',deleted_at:null});
  expect(await reviewerEntry(id,'1.0.1')).toMatchObject({status:'pending_review',approvedAt:null});
  const catalog=app.get(CapabilityCatalogService);
  expect(await catalog.listReady([id+'@1.0.1'])).toEqual([]);
  expect(await database.query("SELECT payload->>'version' AS version FROM audit_events WHERE action='agent.restored' AND payload->>'agentId'=$1",[id])).toEqual([{version:'1.0.1'}]);
  await registry.approve(id,'1.0.1');
  expect(await database.query('SELECT version,status FROM agent_versions WHERE agent_id=$1 ORDER BY version',[id]))
    .toEqual([{version:'1.0.0',status:'deleted'},{version:'1.0.1',status:'ready'}]);
},30_000);

it('does not reopen an agent while node revocation is incomplete',async()=>{
  const id='deleting-external-test';
  const submit=(payload:object)=>app.inject({method:'POST',url:route,headers,payload});
  expect((await submit(await publication('1.0.0','初版',id))).statusCode).toBe(201);
  await database.query("UPDATE agents SET lifecycle='deleting' WHERE id=$1",[id]);
  const conflict=await submit(await publication('1.0.1','新版',id));
  expect(conflict.statusCode).toBe(409);
  expect(conflict.json()).toMatchObject({code:'assembly_agent_deleting',message:expect.stringContaining('删除完成')});
  expect(await database.query('SELECT version FROM assembly_releases WHERE agent_id=$1',[id])).toEqual([{version:'1.0.0'}]);
});
