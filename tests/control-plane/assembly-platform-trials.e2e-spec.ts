import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { AppModule } from '../../apps/control-plane/src/app.module.js';
import { AssemblyOperations } from '../../apps/control-plane/src/assembly/operations.js';
import { AssemblyResourcesService } from '../../apps/control-plane/src/assembly/resources.service.js';
import { runEnvelope } from '../../packages/assembled-agent/src/execution.js';
import { readSnapshot, verifyCandidate } from '../../packages/assembled-agent/src/package.js';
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
  vi.stubEnv('MG_ASSEMBLY_PLATFORM_ROLE','unified');
  try {
    const {agentId,version,packageDigest,archiveBase64}=request;
    const promoted=await app.inject({method:'POST',url:'/v1/assembly-platform/releases',headers,
      payload:{agentId,version,packageDigest,archiveBase64,receipt:result.receipt}});
    expect(promoted.statusCode,promoted.body).toBe(201);
    expect(promoted.json()).toMatchObject({packageDigest,status:'pending_review'});
  } finally {vi.stubEnv('MG_ASSEMBLY_PLATFORM_ROLE','test');}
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

it.each(['trial-first','submission-first','concurrent'])('unified factory shares one candidate for %s trial and release requests',async order=>{
  vi.stubEnv('MG_ASSEMBLY_PLATFORM_ROLE','unified');
  try {
    const api='/v1/assembly-platform', agentId='single-factory-'+order;
    const contract=await app.inject({method:'GET',url:api+'/contract',headers});
    expect(contract.statusCode,contract.body).toBe(200);
    expect(contract.json()).toMatchObject({role:'production',supportedRoles:['test','production']});
    const source='export function run(job){return {kind:"finish",output:{answer:job.input.brief}}}';
    const dir=join(root,agentId);
    const {packageDigest}=await seal(dir,{...config,agentId},{skills:[],mcpTools:[]},{source,inputFields:[],resultFields:[],cases:[]},compile(source));
    const pkg={agentId,version:config.version,packageDigest,archiveBase64:await archiveDirectory(dir)};
    const trial=()=>post('',{...pkg,goal:'回显测试',requestId:randomUUID()});
    const submit=()=>app.inject({method:'POST',url:api+'/releases',headers,payload:{...pkg,submission:{mode:'manual_review',testState:'not_run'}}});
    const [first,second]=order==='concurrent'?await Promise.all([trial(),submit()]):
      order==='trial-first'?[await trial(),await submit()]:[await submit(),await trial()];
    for(const response of [first,second]) expect(response.statusCode,response.body).toBe(201);
    const rows=await db.query(`SELECT c.id FROM assembly_drafts d JOIN assembly_candidates c ON c.draft_id=d.id
      JOIN assembly_runs run ON run.candidate_id=c.id JOIN assembly_releases r ON r.candidate_id=c.id
      WHERE d.external_package_digest=$1`,[packageDigest]);
    expect(rows).toHaveLength(1);
    await verifyCandidate(join(root,'assembly','candidates',rows[0].id),packageDigest);
    await verifyCandidate(join(root,'installed','mg-assembled-external-'+packageDigest),packageDigest);
    const release=await app.inject({method:'GET',url:api+'/releases/'+agentId+'/'+config.version,headers});
    expect(release.json()).toMatchObject({packageDigest,status:'pending_review'});
    expect((await app.inject({method:'POST',url:'/v1/agents/'+agentId+'/versions/'+config.version+'/approve',headers})).statusCode).toBe(401);
  } finally {vi.stubEnv('MG_ASSEMBLY_PLATFORM_ROLE','test');}
},30_000);

it('lists metadata, accepts a references-only archive, and resolves the real Skill and MCP under the matching lease',async()=>{
  const catalog='/v1/assembly-platform/resources/';
  const service=app.get(AssemblyResourcesService);
  const secretText='private registered skill body, absent from the ZIP and public directory';
  const skill=await service.register({kind:'skill',id:'receipt-rule',version:'1.0.0',label:'验收规则',description:'核对字数',content:secretText});
  const tool=await service.register({kind:'mcp',id:'receipt-count',version:'1.0.0',label:'计数',description:'统计文字',toolId:'writing.measure_text'});
  for (const [kind,resource] of [['skills',skill],['mcp-tools',tool]] as const) {
    const listing=await app.inject({method:'GET',url:catalog+kind,headers});
    expect(listing.statusCode).toBe(200);
    expect(listing.body).not.toContain(secretText);
    expect(listing.json().items).toContainEqual(expect.objectContaining({id:resource.token,token:resource.token,resourceId:resource.id,
      version:resource.version,digest:resource.digest,state:'active',available:true}));
    expect(listing.body).not.toContain('"destination"');expect(listing.body).not.toContain('"provider"');
    expect((await app.inject({method:'GET',url:catalog+kind})).statusCode).toBe(401);
  }
  const knowledge=await app.inject({method:'GET',url:catalog+'knowledge-bases',headers});
  expect(knowledge.json()).toMatchObject({items:[],connection:{status:'unconfigured'}});
  const cfg={...config,agentId:'reference-worker',skills:[skill.token],mcpTools:[tool.token]};
  const pin=({id,version,digest}:typeof skill)=>({id,version,digest});
  const refs={format:'platform-resource-refs/v1' as const,skills:[pin(skill)],mcpTools:[pin(tool)]};
  const dir=join(root,'ref-pkg'),source='export function run(job){return {kind:"finish",output:{answer:"done"}}}';
  const {packageDigest}=await seal(dir,cfg,refs,{source,inputFields:[],resultFields:[],cases:[]},compile(source));
  const files=await readSnapshot(dir,packageDigest);
  expect(JSON.parse(files.get('resources.lock.json')!.toString())).toEqual(refs);
  expect([...files.values()].some(bytes=>bytes.includes(secretText))).toBe(false);
  const submit=await post('',{...request,agentId:cfg.agentId,packageDigest,archiveBase64:await archiveDirectory(dir),requestId:randomUUID()});
  expect(submit.statusCode,submit.body).toBe(201);
  const {taskId}=submit.json();
  const plan=randomUUID(),node=randomUUID(),instance=randomUUID(),leaseToken=randomUUID();
  await db.query("UPDATE tasks SET state='running',current_plan_version=1 WHERE id=$1",[taskId]);
  await db.query("INSERT INTO task_plans(id,task_id,version,plan,state) VALUES ($1,$2,1,'{}','compiled')",[plan,taskId]);
  await db.query("INSERT INTO task_nodes(id,plan_id,node_key,state,agent_id,agent_version,capability) VALUES ($1,$2,'candidate','running','mg-assembly-trial','1.0.0','platform.assembly.trial')",[node,plan]);
  await db.query("INSERT INTO task_attempts(id,task_node_id,instance_id,lease_token,attempt_number,lease_expires_at,state) VALUES ($1,$2,$3,$4,1,now()+interval '1 hour','leased')",
    [randomUUID(),node,instance,leaseToken]);
  const internal='/internal/v1/instances/'+instance+'/assembly-resources/';
  const callback=(op:string,body:object)=>app.inject({method:'POST',url:internal+op,payload:{leaseToken,packageDigest,...body}});
  expect((await callback('resolve',{leaseToken:randomUUID()})).statusCode).toBe(403);
  expect((await callback('resolve',{packageDigest:'a'.repeat(64)})).statusCode).toBe(403);
  const actual=await callback('invoke',{token:tool.token,input:{text:'测试文字'},requestKey:'measure-one'});
  expect(actual.statusCode,actual.body).toBe(200);expect(actual.json()).toMatchObject({resource:tool.token,mode:'real'});
  const binding=(await app.inject({method:'GET',url:catalog+'mcp-tools',headers})).json().items.find((x:{id:string})=>x.id===tool.token);
  expect(binding.digest).toBe(tool.digest);
  expect(binding.outputSchema).toBeUndefined();
  expect(binding.resultContract).toMatchObject({encoding:'json-text',path:['content',0,'text']});
  const measured=actual.json().result;
  const counts=JSON.parse(measured.content[0].text);
  expect(Object.keys(counts).sort()).toEqual(Object.keys(binding.resultContract.schema.properties).sort());
  expect(counts).toEqual({words:expect.any(Number),nonWhitespaceCharacters:4,paragraphs:1});
  await app.listen(0,'127.0.0.1');
  const run=await runEnvelope({packagePath:dir,expectedDigest:packageDigest,trial:true,envelope:{
    protocolVersion:'v1',taskId,taskNodeId:node,instanceId:instance,attemptNumber:1,leaseToken,workspacePath:root,
    callback:{url:await app.getUrl()+'/internal/v1/instances/'+instance+'/events'},input:{brief:'测试'}},
    isolated:async({job})=>{
      expect(job.resources.skills).toContainEqual(expect.objectContaining({id:skill.id,content:secretText}));
      expect(job.resources.mcpTools).toContainEqual(expect.objectContaining({id:tool.id,effect:'read'}));
      return {kind:'finish',output:{answer:'done'}};
    }});
  expect(run.status).toBe('succeeded');
  await service.setState('skill',skill.id,skill.version,{state:'disabled'});
  const disabled=await callback('resolve',{});
  expect(disabled.statusCode).toBe(409);expect(disabled.body).toContain('skill/'+skill.token);
  expect((await app.inject({method:'GET',url:catalog+'skills',headers})).json().items).toContainEqual(
    expect.objectContaining({id:skill.token,state:'disabled',available:false}));
});
