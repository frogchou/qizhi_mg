import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { AppModule } from '../../apps/control-plane/src/app.module.js';
import { AssemblyOperations } from '../../apps/control-plane/src/assembly/operations.js';
import { normalizeDraft } from '../../apps/control-plane/src/assembly/rules.js';
import { verifyTrialReceipt } from '../../apps/control-plane/src/assembly-platform/receipt.js';
import { createControlPlaneDataSource } from '../../apps/control-plane/src/database/data-source.js';
import { compile, seal } from '../../packages/assembled-agent/src/package.js';
import { archiveDirectory } from './platform-test-archive.js';
import { requiredTestDatabaseUrl } from './test-database.js';

const db=createControlPlaneDataSource(requiredTestDatabaseUrl());
const url='/v1/assembly-platform/trials', headers={authorization:'Bearer trial-integrator'};
const config=normalizeDraft({agentId:'integration-echo',version:'1.0.0',displayName:'摘要测试',capability:'integration.echo',
  description:'返回输入内容',workflow:'读取和返回所给内容',criteria:['返回答复'],useRuntimeNative:false,acceptanceModel:'package_expectations'});
let app:NestFastifyApplication,root:string;
let request:{agentId:string;version:string;packageDigest:string;archiveBase64:string;goal:string;requestId:string};
const post=(path:string,payload:Record<string,unknown>)=>app.inject({method:'POST',url:url+path,headers,payload});

beforeAll(async()=>{
  root=await mkdtemp(join(tmpdir(),'assembly-platform-trials-'));
  vi.stubEnv('MG_ASSEMBLY_PLATFORM_TOKEN_SHA256',createHash('sha256').update('trial-integrator').digest('hex'));
  vi.stubEnv('MG_ASSEMBLY_PLATFORM_ROLE','test');
  vi.stubEnv('MG_ASSEMBLY_PLATFORM_PROMOTION_KEY','isolated-test-promotion-key-with-32-bytes');
  vi.stubEnv('MG_ASSEMBLY_ROOT',join(root,'assembly'));
  vi.stubEnv('MG_ASSEMBLY_IMAGE','sha256:'+'a'.repeat(64));
  await db.initialize(); await db.dropDatabase(); await db.runMigrations();
  // The isolated HTTP test supplies persisted node results below. No worker is started.
  vi.spyOn(AssemblyOperations.prototype,'kick').mockImplementation(()=>{});
  app=await NestFactory.create<NestFastifyApplication>(AppModule.register({dataSource:db,adminTokenHash:createHash('sha256').update('operator').digest('hex'),
    taskRuntime:{agentPackageRoot:join(root,'installed'),workspaceRoot:join(root,'tasks'),ragflowBaseUrl:'',ragflowApiKey:'',datasetIds:[]},
    nodeManager:{requestSelfCheck:vi.fn(),syncReadyVersion:vi.fn()}}),new FastifyAdapter(),{logger:false});
  await app.init();
  const source='export function run(job){return {kind:"finish",output:{answer:job.input.brief}}}';
  const dir=join(root,'package');
  const {packageDigest}=await seal(dir,config,{skills:[],mcpTools:[]},{source,inputFields:[],resultFields:[],cases:[]},compile(source));
  request={agentId:config.agentId,version:config.version,packageDigest,archiveBase64:await archiveDirectory(dir),goal:'回显这项测试',requestId:randomUUID()};
});
afterAll(async()=>{
  await app?.close(); if(db.isInitialized) await db.destroy();
  vi.restoreAllMocks();vi.unstubAllEnvs();
  if(root) await rm(root,{recursive:true,force:true});
});

it('绑定一个外部封包，重试复用同一工单，复核当前交付后签出跨环境回执',async()=>{
  const [a,b]=await Promise.all([post('',request),post('',request)]);
  expect(a.statusCode,a.body).toBe(201);expect(b.statusCode,b.body).toBe(201);
  expect(a.json()).toEqual(b.json());
  const {trialId,taskId}=a.json();
  const [draft]=await db.query('SELECT id FROM assembly_drafts WHERE external_package_digest=$1',[request.packageDigest]);
  const legacy=await app.inject({method:'POST',url:'/v1/factory/assemblies/'+draft.id+'/delete',headers:{authorization:'Bearer operator'},payload:{revision:1}});
  expect(legacy.statusCode,legacy.body).toBe(409);
  expect((await post('',{...request,goal:'另一个样例'})).statusCode).toBe(409);
  expect((await post('',{...request,agentId:'other-agent'})).statusCode).toBe(400);
  const detail=()=>app.inject({method:'GET',url:url+'/'+trialId,headers});
  expect((await detail()).json()).toMatchObject({trialId,taskId,readyForPromotion:false});
  expect((await post('/'+trialId+'/accept',{})).statusCode).toBe(409);
  const reviewId=randomUUID(),planId=randomUUID();
  await db.query("UPDATE tasks SET state='awaiting_review',current_plan_version=1 WHERE id=$1",[taskId]);
  await db.query("INSERT INTO task_plans(id,task_id,version,state,plan) VALUES($1,$2,1,'compiled',$3)",[planId,taskId,{nodes:[]}]);
  await db.query("INSERT INTO task_nodes(id,plan_id,node_key,state,agent_id,output) VALUES($1,$2,'candidate','completed','mg-assembly-trial',$3)",
    [randomUUID(),planId,{status:'succeeded',delivery:{items:[{kind:'text',body:'实际交付的测试答复'}]}}]);
  await db.query("INSERT INTO task_acceptance_rounds(id,task_id,round,criteria,assessment) VALUES($1,$2,1,'[]',$3)",[reviewId,taskId,{items:[]}]);
  await db.query('UPDATE assembly_runs SET assertions=$1::jsonb WHERE id=$2',[JSON.stringify([{name:'输出',required:true,passed:true,message:'通过'}]),trialId]);
  expect((await post('/'+trialId+'/accept',{reviewId:randomUUID()})).statusCode).toBe(409);
  const approved=await post('/'+trialId+'/accept',{reviewId,feedback:'已核对实际答复'});
  expect(approved.statusCode,approved.body).toBe(201);
  const result=approved.json();
  expect(result.readyForPromotion).toBe(true);
  expect(verifyTrialReceipt(result.receipt,request)).toBe(true);
  expect(verifyTrialReceipt({...result.receipt,taskId:randomUUID()},request)).toBe(false);
  expect(verifyTrialReceipt({...result.receipt,other:true},request)).toBe(false);
  expect((await detail()).json().receipt).toEqual(result.receipt);
  expect((await db.query('SELECT count(*)::int AS n FROM assembly_platform_trial_requests'))[0].n).toBe(1);
},30_000);

it('试跑令牌不能访问其他工单，生产角色不能提交测试',async()=>{
  const missing=randomUUID();
  for (const tail of ['', '/task','/artifacts/foreign']) {
    const response=await app.inject({method:'GET',url:url+'/'+missing+tail,headers});
    expect(response.statusCode).toBe(404);
  }
  expect((await post('/'+missing+'/stop',{})).statusCode).toBe(404);
  vi.stubEnv('MG_ASSEMBLY_PLATFORM_ROLE','production');
  try {expect((await post('',request)).statusCode).toBe(403);}
  finally {vi.stubEnv('MG_ASSEMBLY_PLATFORM_ROLE','test');}
});
