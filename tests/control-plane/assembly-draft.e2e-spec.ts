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
describe('durable operator assembly drafts',()=>{
  beforeAll(async()=>{
    root=await mkdtemp(join(tmpdir(),'assembly-draft-'));
    vi.stubEnv('MG_ASSEMBLY_ROOT',join(root,'assembly'));
    await db.initialize();await db.dropDatabase();await db.runMigrations();
    app=await NestFactory.create(AppModule.register({dataSource:db,adminTokenHash:createHash('sha256').update('assembly-test').digest('hex'),
      assemblyRunner:{run:runner},taskRuntime:{workspaceRoot:join(root,'tasks'),agentPackageRoot:join(root,'packages'),ragflowBaseUrl:'',ragflowApiKey:'',datasetIds:[]},
      nodeManager:{requestSelfCheck:vi.fn(),syncReadyVersion:vi.fn()}}),new FastifyAdapter(),{logger:false});
    await app.init();app.get(AssemblyService).start();
  });
  afterAll(async()=>{await app?.close();await db.destroy();vi.unstubAllEnvs();await rm(root,{recursive:true,force:true});});
  it('preserves concurrent human edits and replays the original operation exactly once',async()=>{
    const created=(await post(B,{description:'核对两份报价'})).json();
    const detail=async()=>(await app.inject({method:'GET',url:B+'/'+created.id,headers})).json();
    let finish:()=>void=()=>{};
    const proposed={...created.config,agentId:'quote-check',capability:'quote.check',description:'核对有效报价',displayName:'报价核对',criteria:['逐项比较'],workflow:'读取资料并交付差异。'};
    runner.mockImplementationOnce(()=>new Promise(r=>{finish=()=>r({lastMessage:JSON.stringify({kind:'draft',question:null,config:proposed})});}));
    const payload={revision:1,message:'给出差异',requestId:'suggest-once'};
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
});
