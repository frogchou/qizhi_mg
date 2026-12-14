import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { AppModule } from '../../apps/control-plane/src/app.module';
import { createControlPlaneDataSource } from '../../apps/control-plane/src/database/data-source';
import { TaskInputService } from '../../apps/control-plane/src/tasks/task-input.service';
import { TaskOrchestrationService } from '../../apps/control-plane/src/tasks/task-orchestration.service';
import { TransactionsService } from '../../apps/control-plane/src/transactions/transactions.service';
import { requiredTestDatabaseUrl } from './test-database';

const db=createControlPlaneDataSource(requiredTestDatabaseUrl());
const admin='isolated-admin';
const base='/v1/transactions';
const draft={name:'项目',description:'持续开发',directories:[{path:'docs',purpose:'项目资料'}]};
let app:NestFastifyApplication, root:string, service:TransactionsService;
function request(secret:string,url:string,body?:object,method:'POST'|'PATCH'|'GET'=body?'POST':'GET') {
  return app.inject({method,url,headers:{authorization:'Bearer '+secret},payload:body});
}
async function user(name:string) {
  const r=await request(admin,'/v1/tokens',{role:'user',name,purpose:'test',enabled:true,expiresAt:null,datasetIds:[]});
  expect(r.statusCode,r.body).toBe(201);
  const {secret,token}=r.json();
  return {secret:secret as string,id:token.id as string};
}
beforeAll(async()=>{
  root=await mkdtemp(join(tmpdir(),'mg-collaboration-'));
  await db.initialize(); await db.dropDatabase(); await db.runMigrations();
  app=await NestFactory.create(AppModule.register({dataSource:db,adminTokenHash:createHash('sha256').update(admin).digest('hex'),
    nodeManager:{requestSelfCheck:vi.fn(),syncReadyVersion:vi.fn()},
    taskRuntime:{workspaceRoot:root,ragflowBaseUrl:'',ragflowApiKey:'',datasetIds:[]}
  }),new FastifyAdapter(),{logger:false});
  await app.listen(0,'127.0.0.1');
  vi.spyOn(app.get(TaskOrchestrationService),'enqueue').mockImplementation(()=>undefined);
  service=app.get(TransactionsService);
});
afterAll(async()=>{await app?.close(); if(db.isInitialized) await db.destroy(); await rm(root,{recursive:true,force:true});});

it('protects personal history, confirms widening, transfers only authority, and removes participants safely',async()=>{
  const a=await user('创建人'), b=await user('接任人'), c=await user('组织同事');
  const people=(await request(a.secret,base+'/people')).json();
  expect(people).toContainEqual({id:b.id,name:'接任人'});
  expect((await request(a.secret,base,{...draft,scope:'everyone'})).statusCode).toBe(400);
  expect((await request(a.secret,base,{...draft,scope:'members',memberIds:['missing']})).statusCode).toBe(400);
  const create=await request(a.secret,base,draft);
  expect(create.statusCode,create.body).toBe(201);
  const tx=create.json(), url=base+'/'+tx.id;
  expect(tx).toMatchObject({scope:'personal',canManage:true,creator:{id:a.id},owner:{id:a.id},version:1});
  const patch=(who:string,body:object)=>request(who,url,body,'PATCH');
  for(const who of [admin,b.secret,c.secret]) expect((await request(who,url)).statusCode).toBe(404);
  const invite={scope:'members',memberIds:[b.id],version:1};
  expect((await patch(a.secret,invite)).statusCode).toBe(400);
  const joined=await patch(a.secret,{...invite,confirmSharing:true});
  expect(joined.statusCode,joined.body).toBe(200);
  expect(joined.json()).toMatchObject({version:2,members:[{id:b.id}]});
  expect((await patch(a.secret,invite)).statusCode).toBe(409);
  expect((await patch(b.secret,{status:'completed'})).statusCode).toBe(403);
  expect((await patch(a.secret,{transferTo:c.id,version:2})).statusCode).toBe(400);
  const handed=await patch(a.secret,{transferTo:b.id,version:2});
  expect(handed.json()).toMatchObject({creator:{id:a.id},owner:{id:b.id},members:[{id:a.id}],canManage:false});
  expect((await patch(a.secret,{status:'completed'})).statusCode).toBe(403);
  const publicTx=await patch(b.secret,{scope:'organization',version:3,confirmSharing:true});
  expect(publicTx.json()).toMatchObject({scope:'organization',members:[],version:4});
  expect((await request(c.secret,base)).json()).toContainEqual(expect.objectContaining({id:tx.id,canManage:false}));
  expect((await request(c.secret,url+'/tasks',{goal:'过期范围',version:3})).statusCode).toBe(409);
  const order=await request(c.secret,url+'/tasks',{goal:'修复测试',version:4});
  expect(order.statusCode,order.body).toBe(201);
  const narrow={scope:'personal',version:4};
  expect((await patch(b.secret,narrow)).statusCode).toBe(409);
  const task=order.json().taskId;
  await db.query("UPDATE tasks SET state='cancelled' WHERE id=$1",[task]);
  expect((await patch(b.secret,narrow)).json()).toMatchObject({scope:'personal',everShared:true});
  expect((await request(c.secret,url)).statusCode).toBe(404);
  expect((await request(c.secret,url+'/tasks',{goal:'再次开单'})).statusCode).toBe(404);
  await expect(db.query("UPDATE tasks SET state='running' WHERE id=$1",[task])).rejects.toMatchObject({code:'23514'});
  expect((await request(b.secret,url)).body).not.toContain('已停止：修复测试');
  expect((await patch(b.secret,{status:'completed'})).json().status).toBe('completed');
  expect((await request(b.secret,url+'/tasks',{goal:'已关闭'})).statusCode).toBe(409);
});

it('shares order files and accepted deliveries automatically while keeping personal execution records separate',async()=>{
  const a=await user('负责人'),b=await user('开发');
  const tx=(await request(a.secret,base,{...draft,scope:'members',memberIds:[b.id]})).json();
  const url=base+'/'+tx.id;
  const upload=await app.get(TaskInputService).stageUpload({ownerSubject:b.id,originalFilename:'spec.txt',stream:Readable.from(['spec'])});
  const order=await request(b.secret,url+'/tasks',{goal:'接口评审',acceptanceMode:'human_review',inputIds:[upload.id]});
  expect(order.statusCode,order.body).toBe(201);
  const taskId=order.json().taskId;
  const inputId=(await request(b.secret,'/v1/tasks/'+taskId)).json().inputs[0].id;
  const files=url+'/files/'+taskId;
  const participant=await request(a.secret,files);
  expect(participant.json()).toMatchObject({inputs:[{id:inputId,displayName:'spec.txt',canClassify:true}],artifacts:[]});
  expect((await request(b.secret,files)).json().inputs[0].canClassify).toBe(true);
  expect((await request(a.secret,files+'/inputs/'+inputId)).body).toBe('spec');
  expect((await request(admin,files)).statusCode).toBe(404);
  const other=(await request(a.secret,base,draft)).json();
  expect((await request(a.secret,base+'/'+other.id+'/files/'+taskId+'/inputs/'+inputId)).statusCode).toBe(404);
  expect((await service.context(tx.id)).files).toMatchObject([{orderSource:'inputs',title:'spec.txt'}]);
  expect((await service.context(tx.id,taskId)).files).toHaveLength(0);
  const patch={directories:[{path:'docs',purpose:'由参与人更新'},{path:'design',purpose:'设计'}],version:1};
  expect((await request(b.secret,url,patch,'PATCH')).statusCode).toBe(200);
  expect((await request(b.secret,url,{...patch,status:'completed'},'PATCH')).statusCode).toBe(403);
  const material={taskId,inputId,directory:'docs'};
  expect((await request(admin,url+'/materials',material)).statusCode).toBe(404);
  expect((await request(b.secret,url+'/materials',{...material,version:99})).statusCode).toBe(409);
  const registered=await request(a.secret,url+'/materials',material);
  expect(registered.statusCode,registered.body).toBe(201);
  expect(registered.json().memory[0].actor.id).toBe(a.id);
  const memoryId=registered.json().memory[0].id;
  expect((await request(a.secret,url+'/results/'+memoryId+'/0')).body).toBe('spec');
  await db.query("UPDATE tasks SET state='awaiting_review',planner_summary=$2 WHERE id=$1",[taskId,{mode:'direct_answer',summary:'私有交付'}]);
  const review=await request(b.secret,'/v1/tasks/'+taskId+'/review',{decision:'accept'});
  expect(review.statusCode,review.body).toBeLessThan(300);
  await db.query(`UPDATE transaction_memory SET summary='私有修订指令',snapshot=snapshot||$2::jsonb WHERE task_id=$1 AND kind='task_accepted'`,
    [taskId,JSON.stringify({workNotes:[{text:'内部尝试'}]})]);
  const mine=(await request(b.secret,url)).json();
  const delivery=mine.memory.find((row:{kind:string})=>row.kind==='task_accepted');
  expect(delivery).toMatchObject({actor:{id:b.id},shared:true,notes:[{text:'内部尝试'}]});
  const before=await request(a.secret,url);
  expect(before.json().tasks).toMatchObject([{requester:{id:b.id},mine:false,state:'accepted',shared:true}]);
  expect(before.body).toContain('私有交付');
  expect(before.body).not.toContain('私有修订指令');
  const file=url+'/results/'+delivery.id+'/0';
  expect((await request(a.secret,file)).body).toContain('私有交付');
  expect((await request(a.secret,url+'/pages/memory/'+delivery.id)).statusCode).toBe(200);
  expect((await service.context(tx.id)).files).toHaveLength(2);
  const publish={taskId,confirmSharing:true,revision:mine.tasks[0].revision};
  expect((await request(a.secret,url+'/publish',publish)).statusCode).toBe(409);
  expect((await request(b.secret,url+'/publish',{...publish,revision:123})).statusCode).toBe(409);
  const released=await request(b.secret,url+'/publish',publish);
  expect(released.statusCode,released.body).toBe(201);
  expect((await request(a.secret,file)).body).toContain('私有交付');
  expect((await request(a.secret,url)).body).not.toContain('内部尝试');
  const decision=url+'/decisions';
  expect((await request(b.secret,decision,{summary:'建议'})).statusCode).toBe(403);
  const initial=await request(a.secret,decision,{summary:'初版结论',taskId});
  expect(initial.statusCode,initial.body).toBe(201);
  const replacesId=initial.json().decisions[0].id;
  const current=await request(a.secret,decision,{summary:'已确认结论',replacesId,taskId});
  expect(current.json().decisions).toMatchObject([{summary:'已确认结论',replacesId,actor:{id:a.id},taskId}]);
  expect((await request(a.secret,decision,{summary:'过期更新',replacesId})).statusCode).toBe(409);
  const context=await service.context(tx.id);
  expect(context.files).toHaveLength(2);
  expect(JSON.stringify(context)).not.toMatch(/初版结论|内部尝试|私有修订指令/);
  expect(context.decisions).toHaveLength(1);
  const revoke=decision+'/'+current.json().decisions[0].id+'/revoke';
  expect((await request(a.secret,revoke,{})).json().decisions).toEqual([]);
  expect((await service.context(tx.id)).decisions).toEqual([]);
  expect((await request(a.secret,url,{version:1,scope:'members',memberIds:[]},'PATCH')).statusCode).toBe(200);
  expect((await request(b.secret,url+'/results/'+memoryId+'/0')).statusCode).toBe(404);
  expect((await request(b.secret,files+'/inputs/'+inputId)).statusCode).toBe(404);
  expect((await request(a.secret,files+'/inputs/'+inputId)).body).toBe('spec');
});

it('keeps task and memory pagination scoped to the selected transaction and viewer',async()=>{
  const a=await user('负责人'),b=await user('成员');
  const tx=(await request(a.secret,base,{...draft,scope:'members',memberIds:[b.id]})).json();
  const url=base+'/'+tx.id;
  await db.query(`INSERT INTO tasks(id,goal,acceptance_mode,state,workspace_path,transaction_id,owner_token_id)
    SELECT gen_random_uuid()::text,'开发'||n,'human_review','cancelled','test-'||n,$1,$2 FROM generate_series(1,52) n`,[tx.id,b.id]);
  await db.query(`INSERT INTO transaction_memory(transaction_id,kind,summary,transaction_status,actor_token_id,published,shared)
    SELECT $1,'layout_changed','历史'||n,'active',$2,true,true FROM generate_series(1,51) n`,[tx.id,a.id]);
  await db.query(`INSERT INTO transaction_memory(transaction_id,kind,summary,transaction_status,actor_token_id,published)
    VALUES($1,'task_failed','个人历史','active',$2,true)`,[tx.id,a.id]);
  const first=(await request(b.secret,url)).json();
  for(const [key,cursor] of [['memory',first.nextMemory],['tasks',first.nextTasks]]) {
    expect(first[key]).toHaveLength(50);
    const next=await request(b.secret,url+'/pages/'+key+'/'+cursor);
    expect(next.statusCode,next.body).toBe(200);
    const rows=[...first[key],...next.json().items];
    expect(new Set(rows.map(r=>r.id)).size).toBe(52);
    expect(next.json().next).toBeNull();
    expect(JSON.stringify(rows)).not.toContain('个人历史');
    if(key==='tasks')expect(rows.every(r=>r.mine && r.requester.id===b.id)).toBe(true);
  }
});
