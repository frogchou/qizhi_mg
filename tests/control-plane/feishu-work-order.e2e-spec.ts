import {createHash} from 'node:crypto';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {NestFactory} from '@nestjs/core';
import {FastifyAdapter,type NestFastifyApplication} from '@nestjs/platform-fastify';
import {afterAll,beforeAll,expect,it,vi} from 'vitest';
import type {TaskEnvelope} from '../../packages/agent-protocol/src/index';
import {RagflowClient} from '../../packages/ragflow-client/src/client';
import {AppModule} from '../../apps/control-plane/src/app.module';
import {createControlPlaneDataSource} from '../../apps/control-plane/src/database/data-source';
import {CodexPlannerService,type PlannerOutput} from '../../apps/control-plane/src/planning/codex-planner.service';
import {RegistryService} from '../../apps/control-plane/src/registry/registry.service';
import type {NodeManagerLauncher} from '../../apps/control-plane/src/tasks/task-scheduler.service';
import {requiredTestDatabaseUrl} from './test-database';

const db=createControlPlaneDataSource(requiredTestDatabaseUrl());
const digest=(value:string)=>createHash('sha256').update(value).digest('hex');
const tenant={appId:'cli_work_order',tenantKey:'work-order-tenant'};
const actor={...tenant,chatType:'group',chatId:'project-group',openId:'ou_work_order'};
const admin='formal-order-admin',service='formal-order-intake', upstream='private-ragflow-credential';
const goal='根据已授权的华东项目资料编写中期报告', fact='东区样本完成率为 78%。';
const article='# 华东项目中期报告\n\n'+fact;
let app:NestFastifyApplication, root:string;
const nodes={requestSelfCheck:vi.fn(),syncReadyVersion:vi.fn(),stopInstance:vi.fn(),
  startInstance:vi.fn<NodeManagerLauncher['startInstance']>(async job=>({instanceId:job.instanceId,unitName:'mg-agent-'+job.instanceId}))};
const assess=vi.fn(async ({outputSchemaPath}:{outputSchemaPath?:string})=>({lastMessage:JSON.stringify({items:
  outputSchemaPath?.includes('criteria')?[{basis:goal,requirement:'交付中期报告',priority:'required'}]:
    [{id:'R1',status:'met',reason:'成稿引用本单检索证据',evidenceIds:['E1']}]})}));

function post(url:string,payload:object,token?:string) {
  return app.inject({method:'POST',url,payload,headers:token?{authorization:'Bearer '+token}:{}});
}
async function json(url:string,payload:object,token?:string) {
  const reply=await post(url,payload,token);
  expect(reply.statusCode,reply.body).toBeLessThan(300);
  return reply.json();
}
const channel=(operation:string,payload:object)=>json('/v1/intake/feishu/'+operation,payload,service);

async function launched(index:number,taskId:string,nodeKey:string,agentId:string) {
  await vi.waitFor(()=>expect(nodes.startInstance.mock.calls.length).toBeGreaterThan(index),{timeout:5000});
  const [job]=nodes.startInstance.mock.calls[index];
  expect(job).toMatchObject({agentId,workspacePath:join(root,'workspaces',taskId,'nodes',nodeKey)});
  expect(job).not.toHaveProperty('isolatedTaskId');
  const envelope=JSON.parse(await readFile(job.envelopePath,'utf8')) as TaskEnvelope;
  expect(envelope).toMatchObject({instanceId:job.instanceId,taskId,nodeWorkspacePath:job.workspacePath});
  return {job,envelope};
}
function result(envelope:TaskEnvelope,output:object,evidence:object[],artifacts:object[]) {
  return json(new URL(envelope.resultCallback!.url).pathname,{leaseToken:envelope.leaseToken,result:{
    protocolVersion:'v1',taskId:envelope.taskId,taskNodeId:envelope.taskNodeId,instanceId:envelope.instanceId,
    status:'succeeded',output,evidence,artifacts,risks:[],
  }});
}

beforeAll(async()=>{
  root=await mkdtemp(join(tmpdir(),'feishu-formal-order-'));
  vi.stubEnv('MG_INTAKE_SERVICE_TOKEN_SHA256',digest(service));
  vi.stubEnv('MG_FEISHU_APP_ID',tenant.appId);
  vi.stubEnv('MG_FEISHU_TENANT_KEY',tenant.tenantKey);
  await db.initialize(); await db.dropDatabase(); await db.runMigrations();
  app=await NestFactory.create(AppModule.register({dataSource:db,adminTokenHash:digest(admin),nodeManager:nodes,
    taskRuntime:{workspaceRoot:join(root,'workspaces'),ragflowBaseUrl:'http://ragflow.invalid',ragflowApiKey:upstream,datasetIds:['kb1','kb2']},
    acceptanceRunner:{run:assess}}),new FastifyAdapter(),{logger:false});
  await app.init();
  const registry=app.get(RegistryService);
  for(const [directory,id,version] of [['ragflow-knowledge-v1.1.0','ragflow-knowledge','1.1.0'],['longform-writer-v1','longform-writer','1.0.0']]){
    await registry.discover(resolve(__dirname,'../../agents',directory));
    expect(await registry.approve(id,version)).toEqual({status:'ready'});
  }
});
afterAll(async()=>{
  await app?.close();
  if(db.isInitialized) await db.destroy();
  if(root) await rm(root,{recursive:true,force:true});
  vi.restoreAllMocks(); vi.unstubAllEnvs();
});

it('runs a bound group order through two reviewed providers, then releases the terminal article on acceptance',async()=>{
  const planner=vi.spyOn(app.get(CodexPlannerService),'plan').mockResolvedValue({
    intent:'检索并撰写',summary:'从授权数据集检索证据，向项目群交付报告',assumptions:[],risks:[],deliverables:['article.md'],
    nodeReasons:{research:'查阅项目样本',write:'整理有来源的报告'},plan:{version:'v1',nodes:[
      {id:'research',type:'agent_call',capability:'knowledge.retrieve',workspace:{mode:'isolated'},input:{query:goal,datasetIds:['kb1']}},
      {id:'write',type:'agent_call',capability:'document.longform.write',workspace:{mode:'isolated'},dependsOn:['research'],input:{brief:goal,referenceMaterials:[]},
        inputBindings:[{target:'referenceMaterials',fromNode:'research',source:'evidence',format:'evidence_markdown'}]},
      {id:'finish',type:'end',dependsOn:['write']},
    ]}} as PlannerOutput);
  const lookup=vi.spyOn(RagflowClient.prototype,'retrieveFromDataset').mockResolvedValue([
    {id:'chunk',datasetId:'kb1',documentId:'project',title:'中期统计',content:fact,similarity:1},
  ]);
  const user=await json('/v1/tokens',{name:'项目作者',role:'user',purpose:'正式飞书工单',enabled:true,expiresAt:null,datasetIds:['kb1']},admin);
  const pairing=await json('/v1/me/feishu/pair',{},user.secret);
  await channel('bind',{...actor,chatType:'p2p',chatId:'direct',codeDigest:digest(pairing.code)});
  await json('/v1/me/feishu/confirm',{id:pairing.id},user.secret);
  // Use the database clock so the simulated Feishu message is strictly after binding, even across hosts.
  const [clock]=await db.query<{stamp:Date}[]>("SELECT date_trunc('milliseconds',clock_timestamp()) + interval '1 millisecond' AS stamp");
  const occurredAt=clock.stamp.toISOString();
  await channel('group',{...actor,event:'join',occurredAt,displayName:'华东项目'});
  const {taskId}=await channel('create',{...actor,goal,messageId:'request-1',operationKey:'open-1',occurredAt});
  const first=await launched(0,taskId,'research','ragflow-knowledge');
  const [planning]=planner.mock.calls[0];
  expect(planning.task).toMatchObject({sourceSystem:'feishu',acceptanceMode:'human_review',transaction:{groupSnapshot:true}});
  expect(planning.capabilities.map(c=>c.capability).sort()).toEqual(['document.longform.write','knowledge.retrieve']);
  const [row]=await db.query('SELECT owner_token_id,authorized_dataset_ids,capability_versions FROM tasks WHERE id=$1',[taskId]);
  expect(row).toMatchObject({owner_token_id:user.token.id,authorized_dataset_ids:['kb1'],capability_versions:{'knowledge.retrieve':'ragflow-knowledge@1.1.0'}});
  const env=await readFile(first.job.environmentFile,'utf8');
  expect(env).toContain('/instances/'+first.envelope.instanceId+'/ragflow');
  expect(env).not.toContain(upstream);
  const ragflow='/internal/v1/instances/'+first.envelope.instanceId+'/ragflow/api/v1/retrieval';
  expect((await post(ragflow,{question:goal,dataset_ids:['kb2']},first.envelope.leaseToken)).statusCode).toBe(403);
  const retrieval=await json(ragflow,{question:goal,dataset_ids:['kb1']},first.envelope.leaseToken);
  expect(lookup).toHaveBeenCalledExactlyOnceWith(goal,'kb1');
  const evidence=[{source:'ragflow',datasetId:'kb1',documentId:'project',excerpt:retrieval.data.chunks[0].content}];
  await result(first.envelope,{query:goal,datasetIds:['kb1'],evidenceCount:1,matchedCount:1,omittedCount:0,truncatedEvidenceIndexes:[],
    gap:false,answer:fact,summary:fact},evidence,[]);
  const second=await launched(1,taskId,'write','longform-writer');
  expect(second.envelope.leaseToken).not.toBe(first.envelope.leaseToken);
  const refs=second.envelope.input.referenceMaterials as string[];
  expect(refs).toHaveLength(1);
  expect(await readFile(join(second.job.workspacePath,refs[0]),'utf8')).toContain(fact);
  await writeFile(join(second.job.workspacePath,'article.md'),article);
  await result(second.envelope,{answer:article,coverage:'complete',chapterCount:1,sources:[{id:'E1',source:'ragflow'}],
    gaps:[],deliveryArtifactPaths:['article.md']},evidence,[{path:'article.md',sha256:digest(article)}]);
  const status=await channel('status',{...actor,taskId,forDelivery:true});
  expect(status).toMatchObject({state:'awaiting_review',revision:0,reviewId:expect.any(String),deliveries:[]});
  expect(status.preview).toBe(article);
  expect(status.previewFiles).toEqual([{id:expect.any(String),filename:'article.md'}]);
  expect(assess).toHaveBeenCalled();
  await channel('review',{...actor,taskId,revision:0,reviewId:status.reviewId,decision:'accept',operationKey:'approve-1'});
  const accepted=await channel('status',{...actor,taskId,forDelivery:true});
  expect(accepted.state).toBe('accepted');
  const file=accepted.deliveries.find((item:{kind:string})=>item.kind==='file');
  expect(file).toMatchObject({filename:'article.md'});
  const attachment={...actor,taskId,revision:0,deliveryId:file.id};
  const download=await post('/v1/intake/feishu/file',attachment,service);
  expect(download.statusCode).toBeLessThan(300);
  expect(download.body).toBe(article);
  await channel('receipt',{...attachment,messageId:'delivered-file'});
  expect(await db.query("SELECT receipt_id FROM feishu_group_memory WHERE task_id=$1 AND kind='delivery'",[taskId])).toEqual([{receipt_id:'delivered-file'}]);
  expect(nodes.startInstance).toHaveBeenCalledTimes(2);
},20000);
