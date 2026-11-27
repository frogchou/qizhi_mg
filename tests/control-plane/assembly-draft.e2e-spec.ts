import { withFixtureReviewer } from './assembly-review-fixture.js';
import { createHash } from 'node:crypto';
import { mkdtemp,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter,type NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll,beforeAll,describe,expect,it,vi } from 'vitest';
import { AppModule } from '../../apps/control-plane/src/app.module.js';
import { AssemblyService } from '../../apps/control-plane/src/assembly/assembly.service.js';
import { createControlPlaneDataSource } from '../../apps/control-plane/src/database/data-source.js';
import { requiredTestDatabaseUrl } from './test-database.js';
import type { CodexRunInput } from '../../packages/codex-runtime/src/index.js';
const db=createControlPlaneDataSource(requiredTestDatabaseUrl());
const B='/v1/factory/assemblies',headers={authorization:'Bearer assembly-test'};
const post=(path:string,payload:Record<string,unknown>)=>app.inject({method:'POST',url:path,headers,payload});
let app:NestFastifyApplication,root:string;
const runner=vi.fn<(input:CodexRunInput)=>Promise<{lastMessage:string}>>();
const reviewing=withFixtureReviewer(runner);
describe('durable operator assembly drafts',()=>{
  beforeAll(async()=>{
    root=await mkdtemp(join(tmpdir(),'assembly-draft-'));
    vi.stubEnv('MG_ASSEMBLY_ROOT',join(root,'assembly'));
    await db.initialize();await db.dropDatabase();await db.runMigrations();
    app=await NestFactory.create(AppModule.register({dataSource:db,adminTokenHash:createHash('sha256').update('assembly-test').digest('hex'),
      assemblyRunner:reviewing,taskRuntime:{workspaceRoot:join(root,'tasks'),agentPackageRoot:join(root,'packages'),ragflowBaseUrl:'',ragflowApiKey:'',datasetIds:[]},
      nodeManager:{requestSelfCheck:vi.fn(),syncReadyVersion:vi.fn()}}),new FastifyAdapter(),{logger:false});
    await app.init();app.get(AssemblyService).start();
  });
  afterAll(async()=>{await app?.close();await db.destroy();vi.unstubAllEnvs();await rm(root,{recursive:true,force:true});});
  it('preserves concurrent human edits and replays the original operation exactly once',async()=>{
    const created=(await post(B,{description:'核对两份报价'})).json();
    expect(created.config.useRuntimeNative).toBe(true);
    const detail=async()=>(await app.inject({method:'GET',url:B+'/'+created.id,headers})).json();
    let finish:()=>void=()=>{};
    const proposed={...created.config,agentId:'quote-check',capability:'quote.check',description:'核对有效报价',displayName:'报价核对',criteria:['逐项比较'],workflow:'读取资料并交付差异。'};
    runner.mockImplementationOnce(()=>new Promise(r=>{finish=()=>r({lastMessage:JSON.stringify({kind:'draft',question:null,config:proposed})});}));
    const payload={revision:1,message:'给出差异',requestId:'suggest-once',generateWhenReady:true};
    const op=(await post(B+'/'+created.id+'/suggest',payload)).json();
    await vi.waitFor(()=>expect(runner).toHaveBeenCalledTimes(1),{timeout:10000});
    const edits=await Promise.all([1,2].map(n=>post(B+'/'+created.id+'/save',{revision:1,description:'新描述'+n,config:{...created.config,displayName:'人工名称'}})));
    expect(edits.map(v=>v.statusCode).sort()).toEqual([201,409]);
    expect((await post(B+'/'+created.id+'/suggest',payload)).json().id).toBe(op.id);
    expect((await post(B+'/'+created.id+'/suggest',{...payload,message:'另一操作'})).statusCode).toBe(409);
    finish();
    await vi.waitFor(async()=>expect((await detail()).operations[0].state).toBe('completed'),{timeout:8000});
    const d=await detail();expect(d.config.displayName).toBe('人工名称');expect(d.revision).toBe(2);
    expect(d.messages.filter((m:{operationId?:string})=>m.operationId===op.id)).toHaveLength(1);
    expect(d.messages.at(-1).proposal.capability).toBe('quote.check');
    expect(d.operations.some((op:{kind:string})=>op.kind==='generate')).toBe(false);
    expect((await post(B+'/'+created.id+'/delete',{revision:2})).statusCode).toBe(201);
    expect((await detail()).deletedAt).toBeTruthy();
    expect((await post(B+'/'+created.id+'/save',{revision:2,description:'保存'})).statusCode).toBe(404);
  });
  it('cancels the model and prevents a stopped operation updating the draft',async()=>{
    const d=(await post(B,{description:'尚待澄清的工作'})).json();
    let aborted=false;
    runner.mockImplementationOnce(({signal})=>new Promise((_ok,fail)=>{signal?.addEventListener('abort',()=>{aborted=true;fail(new Error('cancelled'));},{once:true});}));
    const op=(await post(B+'/'+d.id+'/suggest',{revision:1,requestId:'stop-test'})).json();
    await vi.waitFor(()=>expect(runner).toHaveBeenCalledTimes(2),{timeout:8000});
    await post(B+'/'+d.id+'/operations/'+op.id+'/stop',{});
    await vi.waitFor(()=>expect(aborted).toBe(true));
    const [record]=await db.query('SELECT state FROM assembly_operations WHERE id=$1',[op.id]);
    expect(record.state).toBe('cancelled');
  });

  it.runIf(process.env.MG_ASSEMBLY_TEST_DOCKER==='1')('keeps failed required checks and never dispatches the user sample',async()=>{
    const config={agentId:'example-price',version:'1.0.0',useRuntimeNative:false,capability:'example.price',displayName:'样例计价',description:'计算单项费用',
      workflow:'根据给定资料计算答复',criteria:['费用以整数交付'],skills:[],mcpTools:[],capabilities:[],datasetIds:[]};
    const draft=(await post(B,{description:'计算费用',config})).json();
    runner.mockResolvedValue({lastMessage:JSON.stringify({
      source:"export function run(){return {kind:'finish',output:{price:2}};}",
      inputFields:[],resultFields:[{name:'price',type:'integer',description:'费用'}],
      cases:[{name:'低费用',required:true,inputJson:'{"brief":"低费用"}',files:[],replies:[],expect:[{path:'/output/price',operator:'equals',valueJson:'2'}]},
        {name:'费用应为五',required:true,inputJson:'{"brief":"计算费用"}',files:[],replies:[],expect:[{path:'/output/price',operator:'equals',valueJson:'5'}]}],
    })});
    const operation=(await post(B+'/'+draft.id+'/generate',{revision:draft.revision,requestId:'make-test'})).json();
    await vi.waitFor(async()=>expect((await db.query('SELECT state FROM assembly_operations WHERE id=$1',[operation.id]))[0]?.state).toBe('completed'),{timeout:10000});
    const run=(await post(B+'/'+draft.id+'/runs',{candidateId:operation.id,goal:'实际用户样例',inputIds:[],requestId:'run-test'})).json();
    await vi.waitFor(async()=>expect((await db.query('SELECT state FROM assembly_operations WHERE id=$1',[run.id]))[0]?.state).toMatch(/^(completed|failed)$/),{timeout:15000});
    const [saved]=await db.query('SELECT t.state,r.assertions FROM assembly_runs r JOIN tasks t ON t.id=r.task_id WHERE r.id=$1',[run.id]);
    expect(saved.assertions).toEqual([expect.objectContaining({name:'低费用',passed:true}),expect.objectContaining({name:'费用应为五',required:true,passed:false})]);
    expect(await db.query('SELECT kind,message FROM task_activity_events WHERE task_id=$1 AND kind=$2',[run.taskId,'assembly_trial_failed']))
      .toEqual([expect.objectContaining({message:expect.stringContaining('费用应为五')})]);
    expect(saved.state).toBe('failed');
    expect(await db.query('SELECT j.id FROM task_attempts j JOIN task_nodes n ON n.id=j.task_node_id JOIN task_plans p ON p.id=n.plan_id WHERE p.task_id=$1',[run.taskId])).toEqual([]);
    const repair=(await post(B+'/'+draft.id+'/generate',{revision:draft.revision,requestId:'repair-test'})).json();
    expect((await db.query('SELECT snapshot FROM assembly_operations WHERE id=$1',[repair.id]))[0].snapshot.regressionCandidateId).toBe(operation.id);
    await vi.waitFor(async()=>expect((await db.query('SELECT state FROM assembly_operations WHERE id=$1',[repair.id]))[0].state).toBe('completed'),{timeout:15000});
  },30000);
  it('keeps a multi-turn consultation and queues one frozen candidate only after the brief is resolved',async()=>{
    if(!process.env.MG_ASSEMBLY_IMAGE) vi.stubEnv('MG_ASSEMBLY_IMAGE','sha256:'+'a'.repeat(64));
    const draft=(await post(B,{description:'生成工单计数助手',config:{useRuntimeNative:false}})).json();
    const route=B+'/'+draft.id;
    const detail=async()=>(await app.inject({method:'GET',url:route,headers})).json();
    const send=(revision:number,message:string,requestId:string)=>post(route+'/suggest',{revision,message,requestId,generateWhenReady:true});
    const finished=async(id:string)=>vi.waitFor(async()=>{
      const d=await detail();
      expect(d.operations.find((o:{id:string})=>o.id===id)?.state).toBe('completed');
    },{timeout:15000});
    runner.mockResolvedValueOnce({lastMessage:JSON.stringify({kind:'clarification',question:'需要按什么规则计数？',config:null})});
    const first=(await send(1,'生成工单计数助手','turn-1')).json();
    await finished(first.id);
    expect((await detail()).messages.map((m:{role:string})=>m.role)).toEqual(['user','assistant']);
    expect((await detail()).candidates).toEqual([]);
    const config={...draft.config,agentId:'count-requests',displayName:'工单计数',capability:'requests.count',description:'返回提交次数。',workflow:'读取输入，答复固定的一次提交。',criteria:['返回一次提交']};
    runner.mockImplementationOnce(async input=>{
      expect(input.prompt).toContain('需要按什么规则计数？');
      return {lastMessage:JSON.stringify({kind:'draft',reply:'已按一次提交一条工单整理。',config,question:null})};
    }).mockResolvedValueOnce({lastMessage:JSON.stringify({
      source:"export function run(){return {kind:'finish',output:{total:1}};}",inputFields:[],resultFields:[{name:'total',type:'integer',description:'次数'}],
      cases:[{name:'一次提交',required:true,inputJson:'{"brief":"检查"}',files:[],replies:[],expect:[{path:'/output/total',operator:'equals',valueJson:'1'}]}]
    })});
    const second=(await send(1,'一次提交计一条。','turn-2')).json();
    await finished(second.id);
    expect((await send(1,'一次提交计一条。','turn-2')).json().id).toBe(second.id);
    expect((await post(route+'/suggest',{revision:1,message:'一次提交计一条。',requestId:'turn-2'})).statusCode).toBe(409);
    await vi.waitFor(async()=>expect((await detail()).candidates).toHaveLength(1),{timeout:15000});
    const after=await detail(),candidate=after.candidates[0];
    expect(after.config).toEqual(config);
    expect(candidate.trialConcerns).toEqual([{line:1,reason:'需从工单确认交付。',verification:'用另一份输入查看工单。'}]);
    expect(after.messages).toContainEqual(expect.objectContaining({operationId:second.id,generationId:candidate.id,content:expect.stringContaining('已按一次提交')}));
    expect(after.messages.at(-1)).toMatchObject({candidateId:candidate.id});
    expect(after.operations.filter((o:{kind:string})=>o.kind==='generate')).toHaveLength(1);
    runner.mockResolvedValueOnce({lastMessage:JSON.stringify({kind:'answer',reply:'当前按每次提交计一条。',config:null,question:null})});
    const third=(await send(after.revision,'当前的计数规则是什么？','turn-3')).json();
    await finished(third.id);
    const consulted=await detail();
    expect(consulted.revision).toBe(after.revision);expect(consulted.candidates).toHaveLength(1);
    expect(consulted.messages.at(-1).content).toBe('当前按每次提交计一条。');
    const pinned='meeting-guide@1.0.0';
    expect((await post('/v1/factory/assembly-resources',{kind:'skill',id:'meeting-guide',version:'1.0.0',label:'会议说明',description:'登记规则',content:'# 编号规范'})).statusCode).toBe(201);
    runner.mockResolvedValueOnce({lastMessage:JSON.stringify({kind:'draft',reply:'建议选用会议规范。',question:null,config:{...config,skills:[pinned]}})});
    const fourth=(await send(after.revision,'建议一个可用的会议规范。','turn-4')).json();
    await finished(fourth.id);
    const suggested=await detail();
    expect(suggested.suggestions.skills).toEqual([pinned]);expect(suggested.config.skills).toEqual([]);
    expect(suggested.operations.filter((op:{kind:string})=>op.kind==='generate')).toHaveLength(1);
    expect(suggested.messages.at(-1).content).toContain('资源与权限');
  },35000);

});
