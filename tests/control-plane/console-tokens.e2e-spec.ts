import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import multipart from '@fastify/multipart';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../../apps/control-plane/src/app.module';
import { createControlPlaneDataSource } from '../../apps/control-plane/src/database/data-source';
import { KnowledgeHub } from '../../apps/control-plane/src/knowledge/hub';
import { TaskArtifactService } from '../../apps/control-plane/src/tasks/task-artifact.service';
import { TaskInputService } from '../../apps/control-plane/src/tasks/task-input.service';
import { TaskOrchestrationService } from '../../apps/control-plane/src/tasks/task-orchestration.service';
import { requiredTestDatabaseUrl } from './test-database';

const admin = 'console-integration-test';
const db = createControlPlaneDataSource(requiredTestDatabaseUrl());
let app: NestFastifyApplication;
let root: string;
const fields = {role:'user',name:'同名用户',purpose:'接口测试',enabled:true,expiresAt:null,datasetIds:['one']};
function request(token:string,method:'GET'|'POST'|'PUT'|'PATCH',url:string,body?:Record<string,unknown>) {
  return app.inject({method,url,headers:{authorization:'Bearer '+token},payload:body});
}
async function issue(datasets:string[]) {
  const response = await request(admin,'POST','/v1/tokens',{...fields,datasetIds:datasets});
  expect(response.statusCode).toBe(201);
  return response.json<{token:{id:string};secret:string}>();
}
describe('console access tokens',() => {
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(),'mg-token-api-'));
    const adapter = () => ({
      datasets: async () => ['one','two'].map(id => ({id,name:id,documentCount:1,chunkCount:1})),
      documents: async () => ({items:[]}), read: async () => ({items:[]}),
      search: async () => ({items:[{chunkId:'c',documentId:'d',title:'文档',text:'内容'}]}),
    });
    const knowledge = new KnowledgeHub(join(root,'config.json'),{baseUrl:'http://fixture',apiKey:'fixture'},fetch,{ragflow:adapter});
    await db.initialize(); await db.dropDatabase(); await db.runMigrations();
    app = await NestFactory.create(AppModule.register({dataSource:db,adminTokenHash:createHash('sha256').update(admin).digest('hex'),
      nodeManager:{requestSelfCheck:vi.fn(),syncReadyVersion:vi.fn()},taskRuntime:{workspaceRoot:root,ragflowBaseUrl:'',ragflowApiKey:'',datasetIds:[],knowledge}
    }),new FastifyAdapter(),{logger:false});
    await app.register(multipart);
    await app.listen(0,'127.0.0.1');
    vi.spyOn(app.get(TaskOrchestrationService),'enqueue').mockImplementation(()=>undefined);
  });
  afterAll(async () => { await app?.close(); await db.destroy(); await rm(root,{recursive:true,force:true}); });

  it('binds both console and API orders, retains shared downloads and enforces direct dataset permissions',async () => {
    const a = await issue(['one']), b = await issue([]);
    expect((await request(a.secret,'GET','/v1/tokens')).statusCode).toBe(403);
    expect((await request(a.secret,'GET','/v1/factory/agents')).statusCode).toBe(403);
    expect((await request(a.secret,'GET','/v1/tasks/capability-options')).body).toBe((await request(admin,'GET','/v1/tasks/capability-options')).body);
    const listing = await request(admin,'GET','/v1/tokens');
    expect(listing.body).not.toContain(a.secret);
    expect(listing.body).not.toContain('secret_hash');
    const catalog = '/v1/knowledge/knowledge_datasets_list', search = '/v1/knowledge/knowledge_search';
    expect((await request(a.secret,'POST',catalog,{})).json().items.map((d:{id:string})=>d.id)).toEqual(['one']);
    expect((await request(b.secret,'POST',catalog,{})).json().items).toEqual([]);
    expect((await request(a.secret,'POST',search,{datasetId:'one',query:'材料'})).json().items[0].text).toBe('内容');
    expect((await request(a.secret,'POST',search,{datasetId:'two',query:'材料'})).statusCode).toBe(403);
    expect((await request(a.secret,'POST','/v1/tasks',{goal:'选库',authorizedDatasetIds:['two']})).statusCode).toBe(403);

    const upload = await app.get(TaskInputService).stageUpload({ownerSubject:a.token.id,originalFilename:'note.txt',stream:Readable.from(Buffer.from('shared input'))});
    const created = await request(a.secret,'POST','/v1/tasks',{goal:'普通工单',sourceSystem:'console',inputIds:[upload.id],ownerTokenId:b.token.id});
    expect(created.statusCode,created.body).toBe(201);
    const path = '/v1/tasks/'+created.json().taskId;
    const detail = (await request(a.secret,'GET',path)).json();
    expect(detail.task.owner_token_id).toBe(a.token.id);
    expect(detail.task.authorized_dataset_ids).toEqual(['one']);
    expect((await request(admin,'GET',path)).statusCode).toBe(200);
    expect((await request(b.secret,'GET','/v1/tasks')).json()).toEqual([]);
    expect((await request(b.secret,'GET',path)).statusCode).toBe(404);
    expect((await request(b.secret,'POST',path+'/stop')).statusCode).toBe(404);
    expect((await request(b.secret,'POST',path+'/events/stream-ticket')).statusCode).toBe(404);
    const inputUrl = path+'/inputs/'+detail.inputs[0].id+'/download';
    expect((await request(b.secret,'GET',inputUrl)).body).toBe('shared input');

    const ticket = (await request(a.secret,'POST',path+'/events/stream-ticket')).json().ticket;
    const stream = await fetch(await app.getUrl()+path+'/events/stream?ticket='+ticket,{signal:AbortSignal.timeout(4000)});
    expect(stream.status).toBe(200);
    const reader = stream.body!.getReader();
    await reader.read();
    const expired = await request(admin,'PUT','/v1/tokens/'+a.token.id,{...fields,expiresAt:'2020-01-01T00:00:00Z'});
    expect(expired.json().status).toBe('expired');
    expect((await reader.read()).done).toBe(true);
    expect((await request(a.secret,'GET',inputUrl)).statusCode).toBe(401);
    expect((await request(a.secret,'GET','/v1/session')).statusCode).toBe(401);
    expect((await request(admin,'GET',path)).json().task.state).toBe(detail.task.state);
    expect((await request(admin,'PUT','/v1/tokens/'+a.token.id,{...fields,name:'续期',datasetIds:['two']})).json().status).toBe('active');
    expect((await request(a.secret,'GET','/v1/tasks')).json()[0].id).toBe(detail.task.id);
    expect((await request(a.secret,'POST',search,{datasetId:'one',query:'材料'})).statusCode).toBe(403);
    const [stored] = await db.query('SELECT secret_hash FROM console_tokens WHERE id=$1',[a.token.id]);
    expect(stored.secret_hash).toBe(createHash('sha256').update(a.secret).digest('hex'));
  });

  it('scopes factory snapshots, operational lists and asset cards before pagination',async () => {
    const a = await issue(['one']), b = await issue([]);
    const order = await request(a.secret,'POST','/v1/tasks',{goal:'园区权限验证'});
    const id = order.json().taskId;
    await db.query("UPDATE tasks SET state='accepted' WHERE id=$1",[id]);
    const activeId = (await request(a.secret,'POST','/v1/tasks',{goal:'地图执行连线'})).json().taskId;
    await db.query("UPDATE tasks SET state='running', current_plan_version=1 WHERE id=$1",[activeId]);
    await db.query("INSERT INTO task_plans(id,task_id,version,plan,state) VALUES ('scope-plan',$1,1,'{}','compiled')",[activeId]);
    await db.query("INSERT INTO task_nodes(id,plan_id,node_key,state,agent_id,agent_version,capability) VALUES ('scope-node','scope-plan','lookup','running','demo','1.0.0','knowledge.retrieve')");
    await db.query("INSERT INTO task_attempts(id,task_node_id,instance_id,lease_token,attempt_number,lease_expires_at,state) VALUES ('scope-attempt','scope-node','scope-instance','scope-lease',1,now()+interval '1 hour','leased')");
    for (const [who, count] of [[a,1],[b,0]] as const) {
      const get = async (part:string) => {
        const r = await request(who.secret,'GET','/v1/factory/'+part);
        expect(r.statusCode,r.body).toBe(200);
        return r.json();
      };
      const snapshot = await get('overview');
      expect(snapshot.areas.delivery.count).toBe(count);
      expect(snapshot.recentActivities.every((e:{taskId:string})=>[id,activeId].includes(e.taskId) && count===1)).toBe(true);
      expect((await get('deliveries?limit=1')).total).toBe(count);
      expect((await get('monitor')).items.every((e:{taskId:string})=>[id,activeId].includes(e.taskId) && count===1)).toBe(true);
      expect(snapshot.areas.line.metrics.retrievingNodes).toBe(count);
      expect(snapshot.areas.runtime.metrics.active).toBe(count);
      const jobs = await get('runtimes');
      expect(jobs.total).toBe(count);
      expect(jobs.inventory.reduce((n:number,r:{activeCount:number})=>n+r.activeCount,0)).toBe(count);
      expect((await get('runtimes?area=line')).total).toBe(count);
      expect((await get('tasks?state=running')).total).toBe(count);
      const assets = await get('assets');
      expect(assets.items.map((d:{id:string})=>d.id)).toEqual(count?['one']:[]);
      expect(assets.connection.status).toBe('connected');
      expect(assets.connection.visibleCount).toBe(count);
      expect(assets.systems).toBeUndefined();
      expect((await request(who.secret,'GET','/v1/factory/changes')).statusCode).toBe(403);
    }
  });

  it('keeps transaction work, quality and delivery together for the owning user', async () => {
    const a = await issue([]), b = await issue([]);
    const create = async (token:string, name:string) => {
      const r = await request(token,'POST','/v1/transactions',{name,description:'事务归属验证',directories:[]});
      expect(r.statusCode,r.body).toBe(201);
      return r.json().id as string;
    };
    const id = await create(a.secret,'个人事务'), path = '/v1/transactions/'+id;
    const other = await create(b.secret,'另一用户的事务');
    const legacy = await create(admin,'原有事务');
    await db.query('UPDATE factory_transactions SET owner_token_id=NULL WHERE id=$1',[legacy]);
    expect((await request(a.secret,'GET','/v1/transactions')).json().map((t:{id:string})=>t.id)).toEqual([id]);
    expect((await request(admin,'GET',path)).statusCode).toBe(404);
    for (const inaccessible of [other,legacy])
      expect((await request(a.secret,'GET','/v1/transactions/'+inaccessible)).statusCode).toBe(404);
    for (const [method,suffix] of [['GET',''],['PATCH',''],['GET','/pages/tasks/'+id],['POST','/materials'],['POST','/tasks'],['GET','/results/'+id+'/0']] as const)
      expect((await request(b.secret,method,path+suffix)).statusCode).toBe(404);

    expect((await request(a.secret,'PATCH',path,{directories:[{path:'docs',purpose:'验收材料'}]})).statusCode).toBe(200);
    const staged = await app.inject({method:'POST',url:'/v1/task-inputs/uploads',
      headers:{authorization:'Bearer '+a.secret,'content-type':'multipart/form-data; boundary=upload'},
      payload:'--upload\r\nContent-Disposition: form-data; name="file"; filename="sample.txt"\r\nContent-Type: text/plain\r\n\r\nsample\r\n--upload--\r\n'});
    expect(staged.statusCode,staged.body).toBe(201);
    const upload = staged.json().upload;
    // A staging ID copied into another account's standalone or transaction order must not grant access.
    for (const endpoint of ['/v1/tasks','/v1/transactions/'+other+'/tasks'])
      expect((await request(b.secret,'POST',endpoint,{goal:'尝试使用他人上传',inputIds:[upload.id]})).statusCode).toBe(400);
    const created = await request(a.secret,'POST',path+'/tasks',{goal:'个人事务验收',acceptanceMode:'human_review',inputIds:[upload.id]});
    expect(created.statusCode,created.body).toBe(201);
    const taskId = created.json().taskId, taskPath='/v1/tasks/'+taskId;
    const detail=(await request(a.secret,'GET',taskPath)).json();
    expect(detail.task.transaction_id).toBe(id);
    expect(detail.task.authorized_dataset_ids).toEqual([]);
    const inputUrl=taskPath+'/inputs/'+detail.inputs[0].id+'/download';
    expect((await request(a.secret,'GET',inputUrl)).body).toBe('sample');
    for (const stranger of [admin,b.secret]) {
      for (const url of [taskPath,taskPath+'/interactions',inputUrl])
        expect((await request(stranger,'GET',url)).statusCode).toBe(404);
      for (const suffix of ['events/stream-ticket','stop','review','approve','retry-failed-node','inputs/uploads'])
        expect((await request(stranger,'POST',taskPath+'/'+suffix,{decision:'accept'})).statusCode).toBe(404);
      for (const url of ['/v1/tasks','/v1/factory/overview','/v1/factory/tasks','/v1/factory/monitor']) {
        const response = await request(stranger,'GET',url);
        expect(response.statusCode,response.body).toBe(200);
        expect(response.body).not.toContain(taskId);
      }
    }
    const changes=await request(admin,'GET','/v1/factory/changes');
    expect(changes.statusCode,changes.body).toBe(200);
    expect(changes.body).not.toContain(taskId);
    const material=await request(a.secret,'POST',path+'/materials',{taskId,inputId:detail.inputs[0].id,directory:'docs',confirmSharing:true});
    expect(material.statusCode,material.body).toBe(201);
    const archived=material.json().memory.find((m:{kind:string})=>m.kind==='material_added');
    expect((await request(a.secret,'GET',path+'/results/'+archived.id+'/0')).body).toBe('sample');
    await db.query("UPDATE tasks SET state='awaiting_review',planner_summary=$2 WHERE id=$1",[taskId,{mode:'direct_answer',summary:'验收测试交付'}]);
    const q='/v1/factory/quality?status=pending_review&limit=1';
    expect((await request(a.secret,'GET',q)).json().items[0].taskId).toBe(taskId);
    expect((await request(b.secret,'GET',q)).json().total).toBe(0);
    expect((await request(admin,'GET',q+'&taskId='+taskId)).json().total).toBe(0);
    expect((await request(b.secret,'POST',taskPath+'/review',{decision:'accept'})).statusCode).toBe(404);
    const accepted=await request(a.secret,'POST',taskPath+'/review',{decision:'accept'});
    expect(accepted.statusCode,accepted.body).toBeLessThan(300);
    expect((await request(a.secret,'GET','/v1/factory/deliveries')).json().items[0].taskId).toBe(taskId);
    expect((await request(a.secret,'GET',path)).json().tasks[0].state).toBe('accepted');
    expect((await request(admin,'GET','/v1/factory/deliveries?taskId='+taskId)).json().total).toBe(0);
    expect((await request(admin,'POST',path+'/tasks',{goal:'管理员代办'})).statusCode).toBe(404);
  });

  it('scopes simultaneous retries to each initiator and keeps even a manager out of member execution data',async () => {
    const member=await issue(['one']);
    const project=await request(admin,'POST','/v1/transactions',{name:'开发项目',description:'共同开发',directories:[],
      scope:'members',memberIds:[member.token.id],confirmSharing:true});
    expect(project.statusCode,project.body).toBe(201);
    const endpoint='/v1/transactions/'+project.json().id+'/tasks';
    expect((await request(member.secret,'POST',endpoint,{goal:'成员发生变化后尝试开单',version:project.json().version+1})).statusCode).toBe(409);
    const order=(secret:string,goal='制定测试计划')=>app.inject({method:'POST',url:endpoint,
      headers:{authorization:'Bearer '+secret,'idempotency-key':'same-in-different-accounts'},
      payload:{goal,version:project.json().version,ownerTokenId:'bootstrap-admin'}});
    const [first,second,retry]=await Promise.all([order(admin),order(member.secret),order(member.secret)]);
    for (const response of [first,second,retry]) expect(response.statusCode,response.body).toBe(201);
    const memberId=second.json().taskId;
    expect(memberId).not.toBe(first.json().taskId);
    expect(retry.json().taskId).toBe(memberId);
    expect((await order(member.secret,'另一个需求')).statusCode).toBe(409);
    const url='/v1/tasks/'+memberId;
    const memberTask=(await request(member.secret,'GET',url)).json().task;
    expect(memberTask).toMatchObject({owner_token_id:member.token.id,authorized_dataset_ids:['one']});
    expect((await request(admin,'GET',url)).statusCode).toBe(404);
    expect((await request(member.secret,'GET','/v1/tasks/'+first.json().taskId)).statusCode).toBe(404);
    expect((await request(admin,'POST',url+'/events/stream-ticket')).statusCode).toBe(404);
    expect((await request(admin,'POST',url+'/approve',{})).statusCode).toBe(404);
    expect((await request(admin,'GET','/v1/tasks')).body).not.toContain(memberId);
    expect((await request(admin,'GET','/v1/tasks')).body).toContain(first.json().taskId);

    // Use a verified private artifact so a missing file cannot hide a broken download policy.
    await db.query("INSERT INTO task_plans(id,task_id,version,plan,state) VALUES ('private-plan',$1,1,'{}','compiled')",[memberId]);
    await db.query("INSERT INTO task_nodes(id,plan_id,node_key,state) VALUES ('private-node','private-plan','write','completed')");
    await db.query(`INSERT INTO task_attempts(id,task_node_id,instance_id,lease_token,attempt_number,lease_expires_at,state)
      VALUES ('private-attempt','private-node','private-instance','private-lease',1,now()+interval '1 hour','completed')`);
    const bytes=Buffer.from('未发布测试草稿');
    await writeFile(join(memberTask.workspace_path,'draft.txt'),bytes);
    const [artifact]=await app.get(TaskArtifactService).archiveVerifiedArtifacts({
      taskId:memberId,taskNodeId:'private-node',taskAttemptId:'private-attempt',nodeWorkspace:memberTask.workspace_path,
      artifacts:[{path:'draft.txt',sha256:createHash('sha256').update(bytes).digest('hex')}]});
    const privateFile=url+'/artifacts/'+artifact.id;
    expect((await request(member.secret,'GET',privateFile)).body).toBe(bytes.toString());
    expect((await request(admin,'GET',privateFile)).statusCode).toBe(404);
    expect((await request(admin,'GET','/v1/factory/runtimes?taskId='+memberId)).json().total).toBe(0);
  });

  it('closes an open stream when its expiry time arrives and rejects an outstanding ticket',async () => {
    const a = await issue([]);
    const created = await request(a.secret,'POST','/v1/tasks',{goal:'到期测试'});
    const path = '/v1/tasks/'+created.json().taskId;
    const [{expiry}] = await db.query("SELECT clock_timestamp()+interval '1.5 seconds' AS expiry");
    await request(admin,'PUT','/v1/tokens/'+a.token.id,{...fields,expiresAt:expiry.toISOString()});
    const ticket = async () => (await request(a.secret,'POST',path+'/events/stream-ticket')).json().ticket;
    const pending = await ticket();
    const stream = await fetch(await app.getUrl()+path+'/events/stream?ticket='+await ticket(),{signal:AbortSignal.timeout(4000)});
    expect(stream.status).toBe(200);
    expect(await stream.text()).toContain('event: snapshot');
    expect((await request(a.secret,'GET',path)).statusCode).toBe(401);
    expect((await request(a.secret,'GET',path+'/events/stream?ticket='+pending)).statusCode).toBe(401);
  });

  it('applies expiry and disable to the original administrator without an environment fallback',async () => {
    const second = (await request(admin,'POST','/v1/tokens',{...fields,role:'admin'})).json();
    const url = '/v1/tokens/bootstrap-admin';
    expect((await request(second.secret,'PUT',url,{...fields,enabled:false})).json().status).toBe('disabled');
    expect((await request(admin,'GET','/v1/tokens')).statusCode).toBe(401);
    await request(second.secret,'PUT',url,fields);
    expect((await request(admin,'GET','/v1/session')).json().role).toBe('admin');
  });
});
