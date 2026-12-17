import {execFileSync} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {NestFactory} from '@nestjs/core';
import {FastifyAdapter,type NestFastifyApplication} from '@nestjs/platform-fastify';
import {afterAll,beforeAll,expect,it,vi} from 'vitest';
import type {InteractionRequest} from '../../packages/agent-protocol/src/index';
import * as scopes from '../../apps/control-plane/src/assembly/scopes';
import {KnowledgeController} from '../../apps/control-plane/src/knowledge/controllers';
import {AppModule} from '../../apps/control-plane/src/app.module';
import {AutonomyWorker} from '../../apps/control-plane/src/autonomy/worker';
import {createControlPlaneDataSource} from '../../apps/control-plane/src/database/data-source';
import {ScheduleWorker} from '../../apps/control-plane/src/schedules/worker';
import {readChannelDelivery} from '../../apps/control-plane/src/tasks/delivery-content';
import {TaskArtifactService} from '../../apps/control-plane/src/tasks/task-artifact.service';
import {TaskInteractionService} from '../../apps/control-plane/src/tasks/task-interaction.service';
import {TaskOrchestrationService} from '../../apps/control-plane/src/tasks/task-orchestration.service';
import {TaskSchedulerService} from '../../apps/control-plane/src/tasks/task-scheduler.service';
import {requiredTestDatabaseUrl} from './test-database';

let advance:(id:string)=>Promise<void>;
const db=createControlPlaneDataSource(requiredTestDatabaseUrl());
const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
const desktop={goal:'整理简报',sourceSystem:'qizhi_desktop',acceptanceMode:'platform_auto'};
const autonomous={...desktop,executionMode:'fully_autonomous'};
const confirm:InteractionRequest={
  kind:'confirmation',title:'核对',prompt:'是否继续当前方案？',responseTarget:'task.requirements',
  responseSchema:{type:'object',properties:{decision:{type:'string',enum:['reject','confirm']}},
    required:['decision'],additionalProperties:false}
};
let app:NestFastifyApplication,root:string,worker:AutonomyWorker;

beforeAll(async()=>{
  root=await mkdtemp(join(tmpdir(),'autonomy-'));
  await db.initialize();
  await db.dropDatabase();
  await db.runMigrations();
  app=await NestFactory.create<NestFastifyApplication>(AppModule.register({
    acceptanceRunner:{run:async({outputSchemaPath,prompt})=>({lastMessage:JSON.stringify({items:
      outputSchemaPath?.includes('criteria')?[{basis:'整理简报',priority:'required'}]:
        prompt.includes('简报已提交，记录编号123')?[{id:'R1',status:'met_with_warning',reason:'未独立核实提交回执。',evidenceIds:['E1']}]:
        [{id:'R1',status:'met',reason:'有实际正文',evidenceIds:['E1']}]})})},
    dataSource:db,adminTokenHash:hash(randomUUID()),nodeManager:{requestSelfCheck:vi.fn(),syncReadyVersion:vi.fn()},
    taskRuntime:{workspaceRoot:join(root,'work'),datasetIds:['mine','other'],ragflowBaseUrl:'',ragflowApiKey:''}
  }),new FastifyAdapter(),{logger:false,abortOnError:false});
  await app.init();
  // Drive the same durable questions and assessment rounds without launching a model or a node.
  vi.spyOn(app.get(TaskOrchestrationService),'enqueue').mockImplementation(()=>{});
  advance=app.get(TaskSchedulerService).advance.bind(app.get(TaskSchedulerService));
  vi.spyOn(app.get(TaskSchedulerService),'advance').mockResolvedValue(undefined);
  worker=app.get(AutonomyWorker);
});
afterAll(async()=>{
  await app?.close();
  if(db.isInitialized)await db.destroy();
  if(root)await rm(root,{recursive:true,force:true});
  vi.restoreAllMocks();
});

async function owner(){
  const id=randomUUID(),secret=randomUUID();
  await db.query(`INSERT INTO console_tokens(id,role,name,secret_hash,dataset_ids)
    VALUES($1,'user','测试用户',$2,ARRAY['mine'])`,[id,hash(secret)]);
  return {id,authorization:'Bearer '+secret};
}
type User=Awaited<ReturnType<typeof owner>>;
const post=(user:User,url:string,payload:Record<string,unknown>,key?:string)=>app.inject({
  method:'POST',url,payload,headers:{authorization:user.authorization,...(key?{'idempotency-key':key}:{})}
});
const get=(user:User,url:string)=>app.inject({method:'GET',url,headers:{authorization:user.authorization}});
async function order(user:User,body:Record<string,unknown>=autonomous){
  const r=await post(user,'/v1/tasks',body);
  expect(r.statusCode,r.body).toBe(201);
  return r.json().taskId as string;
}
async function task(id:string){
  const [row]=await db.query('SELECT * FROM tasks WHERE id=$1',[id]);
  return row;
}
async function ask(taskId:string,request=confirm,agent=false){
  const taskPlanId=randomUUID(),taskNodeId=randomUUID(),planNodeKey='clarify';
  await db.query("INSERT INTO task_plans(id,task_id,version,plan,state) VALUES($1,$2,1,'{}','compiled')",[taskPlanId,taskId]);
  await db.query(`INSERT INTO task_nodes(id,plan_id,node_key,node_type,state)
    VALUES($1,$2,$3,$4,'awaiting_user_input')`,[taskNodeId,taskPlanId,planNodeKey,agent?'agent_call':'human_interaction']);
  await db.query("UPDATE tasks SET state='awaiting_user_input',current_plan_version=1 WHERE id=$1",[taskId]);
  const input={taskId,taskPlanId,taskNodeId,planNodeKey,request};
  const interactions=app.get(TaskInteractionService);
  if(!agent)return interactions.requestPlanInteraction(input);
  const requestedByAttemptId=randomUUID();
  await db.query(`INSERT INTO task_attempts(id,task_node_id,instance_id,attempt_number,lease_token,lease_expires_at,state)
    VALUES($1,$2,$3,1,'test',now(),'yielded')`,[requestedByAttemptId,taskNodeId,randomUUID()]);
  return interactions.requestAgentInteraction({...input,requestedByAttemptId,
    checkpoint:{schemaVersion:1,resumeKey:'clarify',workspaceRelativePath:'resume.json',sha256:hash('resume')}});
}
async function review(taskId:string,status:'missing'|'met'|'error'|'uncertain',revision=0){
  const planId=randomUUID(),reviewId=randomUUID();
  const {goal,workspace_path:nodeWorkspace}=await task(taskId);
  await db.query("INSERT INTO task_plans(id,task_id,version,plan,state) VALUES($1,$2,1,'{}','compiled')",[planId,taskId]);
  if(revision)await db.query(`INSERT INTO task_revisions(id,task_id,revision_number,decision,message,upload_ids,
      input_ids,idempotency_key,effective_goal,previous_delivery,plan_version)
    VALUES($1,$2,$3,'revise','整理简报','{}','{}','revise','整理简报','{}',1)`,[randomUUID(),taskId,revision]);
  const visual=status==='uncertain';
  if(visual){
    const taskNodeId=randomUUID(),taskAttemptId=randomUUID(),svg='<svg xmlns="http://www.w3.org/2000/svg"><circle r="5"/></svg>';
    const artifacts=[{path:'preview.svg',sha256:hash(svg)}];
    await db.query("INSERT INTO task_nodes(id,plan_id,node_key,state,output) VALUES($1,$2,'draw','completed',$3)",
      [taskNodeId,planId,{status:'succeeded',output:{},artifacts}]);
    await db.query(`INSERT INTO task_attempts(id,task_node_id,instance_id,attempt_number,lease_token,lease_expires_at,state)
      VALUES($1,$2,$3,1,'test',now(),'completed')`,[taskAttemptId,taskNodeId,randomUUID()]);
    await writeFile(join(nodeWorkspace,artifacts[0].path),svg);
    await app.get(TaskArtifactService).archiveVerifiedArtifacts({taskId,taskNodeId,taskAttemptId,nodeWorkspace,artifacts});
  }
  await db.query(`UPDATE tasks SET state='awaiting_review',revision_number=$2,current_plan_version=1,
    planner_summary=$3 WHERE id=$1`,[taskId,revision,visual?{}:{mode:'direct_answer',summary:'简报正文'}]);
  const criteria=[{id:'R1',requirement:goal,basis:goal,priority:'required'}];
  const assessment={items:[{id:'R1',status:status==='error'?'uncertain':status,reason:visual?'画面审美需要判断':'核对正文',
      evidenceIds:status==='met'||visual?['E1']:[]}],review:status!=='met',reportedGaps:[],
    evidence:[visual?{id:'E1',node:'draw',source:'file',text:'preview.svg'}:{id:'E1',node:'answer',source:'answer',text:'简报正文'}],
    ...(status==='error'?{error:'未能核验'}:{})};
  await db.query(`INSERT INTO task_acceptance_rounds(id,task_id,round,revision_number,criteria,assessment)
    VALUES($1,$2,1,$3,$4::jsonb,$5)`,[reviewId,taskId,revision,JSON.stringify(criteria),assessment]);
  return reviewId;
}

async function runningResearch(user:User,body:Record<string,unknown>=autonomous){
  const id=await order(user,body),plan=randomUUID(),node=randomUUID(),attempt=randomUUID(),instance=randomUUID();
  await db.query("INSERT INTO task_plans(id,task_id,version,plan,state) VALUES($1,$2,1,$3,'compiled')",
    [plan,id,{version:'v1',nodes:[{id:'end',type:'end',dependsOn:['lookup']}]}]);
  await db.query("UPDATE tasks SET state='running',current_plan_version=1 WHERE id=$1",[id]);
  await db.query(`INSERT INTO task_nodes(id,plan_id,node_type,node_key,state,capability)
    VALUES($1,$2,'agent_call','lookup','running','enterprise.knowledge.research')`,[node,plan]);
  await db.query(`INSERT INTO task_attempts(id,task_node_id,instance_id,attempt_number,lease_token,lease_expires_at,state)
    VALUES($1,$2,$3,1,'lease',now()+interval '1 hour','leased')`,[attempt,node,instance]);
  const finish=async(output:Record<string,unknown>={})=>{
    const result={instanceId:instance,status:'succeeded',evidence:[],output:{text:'已查到 14 个库'},...output};
    await db.query("UPDATE task_attempts SET state='completed',result=$2 WHERE id=$1",[attempt,result]);
    await db.query("UPDATE task_nodes SET state='completed',output=$2 WHERE id=$1",[node,result]);
    return result;
  };
  return {id,node,plan,attempt,instance,finish};
}

it('passes actual authorized catalog pages from this successful attempt to autonomous acceptance',async()=>{
  const u=await owner(),current=await runningResearch(u),other=await runningResearch(await owner());
  const scope=vi.spyOn(scopes,'assemblyScopes').mockResolvedValue([{current:true,config:{datasetIds:[],useRuntimeNative:true}}] as any);
  const call=vi.fn();
  const api=new KnowledgeController(db,{knowledge:{call}} as any);
  const list=async(instance:string,page:number,names:string[])=>{
    const data={items:names.map(name=>({name,systemId:'primary',documentCount:7,description:'DO-NOT-COPY'})),
      page,total:14,nextPage:page===3?null:page+1};
    call.mockResolvedValueOnce(data);
    expect(await api.invoke(instance,{leaseToken:'lease',tool:'knowledge_datasets_list',args:{page,pageSize:5}})).toEqual(data);
  };
  try {
    await list(other.instance,1,['OTHER-ORDER']);
    await other.finish();
    await list(current.instance,1,['OLD-ATTEMPT']);
    const fresh=randomUUID(),instance=randomUUID();
    await db.query("UPDATE task_attempts SET state='failed' WHERE id=$1",[current.attempt]);
    await db.query(`INSERT INTO task_attempts(id,task_node_id,instance_id,attempt_number,lease_token,lease_expires_at,state)
      VALUES($1,$2,$3,2,'lease',now()+interval '1 hour','leased')`,[fresh,current.node,instance]);
    for(const p of [1,2,2,3])await list(instance,p,Array.from({length:p===3?4:5},(_,i)=>'资料库'+((p-1)*5+i+1)));
    const output={instanceId:instance,status:'succeeded',evidence:[],output:{text:'已查到 14 个库'}};
    await db.query("UPDATE task_attempts SET state='completed',result=$2 WHERE id=$1",[fresh,output]);
    await db.query("UPDATE task_nodes SET state='completed',output=$2 WHERE id=$1",[current.node,output]);
    await advance(current.id);
    const [r]=await db.query('SELECT assessment FROM task_acceptance_rounds WHERE task_id=$1',[current.id]);
    const pages=r.assessment.evidence.filter((e:any)=>e.source.includes('knowledge_datasets_list'));
    expect(pages).toHaveLength(3);
    const text=pages.map((e:any)=>e.text).join('\n');
    expect(text).toContain('资料库1');
    expect(text).toContain('资料库14');
    expect(text).toContain('总数 14');
    expect(text).toContain('文档数 7');
    expect(text).not.toMatch(/OTHER-ORDER|OLD-ATTEMPT|DO-NOT-COPY/);
    await worker.runOnce();
    expect((await task(current.id)).state).toBe('accepted');
  } finally {scope.mockRestore()}
});

it('discards revoked knowledge responses and leaves standard orders without autonomous receipts',async()=>{
  const user=await owner(),auto=await runningResearch(user),standard=await runningResearch(user,desktop);
  const scope=vi.spyOn(scopes,'assemblyScopes').mockResolvedValue([{current:true,config:{datasetIds:[],useRuntimeNative:true}}] as any);
  const body={leaseToken:'lease',tool:'knowledge_datasets_list',args:{}};
  const page={page:1,nextPage:null,total:1,items:[{name:'test',documentCount:1}]};
  const call=vi.fn().mockResolvedValueOnce(page).mockImplementationOnce(async()=>{
    await db.query("UPDATE console_tokens SET dataset_ids='{}' WHERE id=$1",[user.id]);
    return page;
  });
  const api=new KnowledgeController(db,{knowledge:{call}} as any);
  try{
    expect(await api.invoke(standard.instance,body)).toEqual(page);
    await expect(api.invoke(auto.instance,body)).rejects.toThrow('授权已变更');
    expect(await db.query('SELECT id FROM task_knowledge_receipts WHERE attempt_id=ANY($1)',[[auto.attempt,standard.attempt]])).toEqual([]);
  }finally{scope.mockRestore()}
});

it('binds only declared, hash-verified upstream text and Markdown to an evidence consumer',async()=>{
  const r=await runningResearch(await owner()),home=(await task(r.id)).workspace_path;
  const path='outputs/逐页稿.md',body='## 第 10 页\n湾里庙步行街\n来源索引 01';
  await mkdir(join(home,'outputs'));
  await writeFile(join(home,path),body);
  await writeFile(join(home,'internal.md'),'PRIVATE-LOG');
  const artifacts=[{path,sha256:hash(body)},{path:'internal.md',sha256:hash('PRIVATE-LOG')}];
  const [file]=await app.get(TaskArtifactService).archiveVerifiedArtifacts({
    taskId:r.id,taskNodeId:r.node,taskAttemptId:r.attempt,nodeWorkspace:home,artifacts});
  const result=await r.finish({artifacts,delivery:{version:1,items:[
    {kind:'text',format:'markdown',body:'已查到石家庄的资料'},{kind:'file',path}]}});
  await writeFile(join(home,path),'MUTATED-WORKSPACE');
  const target=join(home,'ppt');
  const scheduler=app.get(TaskSchedulerService);
  const bind=()=>scheduler['materializeBindings']({id:r.id,executionMode:'fully_autonomous'} as any,
    {nodes:[{id:'ppt',type:'agent_call',inputBindings:[{source:'evidence',fromNode:'lookup',target:'referenceMaterials'}]}]} as any,
    {id:'ppt',nodeKey:'ppt',workspacePath:target,input:{}} as any,
    new Map([['lookup',{id:r.node,nodeKey:'lookup',state:'completed',output:result,capability:'enterprise.knowledge.research'} as any]]),false);
  const bound=await bind(),filePath=bound.artifactInputs[0]!.path;
  const content=await readFile(join(target,filePath),'utf8');
  expect(content).toContain(body);
  expect(content).toContain('已查到石家庄的资料');
  expect(content).not.toMatch(/PRIVATE-LOG|MUTATED-WORKSPACE|未检索到可用证据/);
  expect(bound.artifactInputs[0]!.sha256).toBe(hash(content));
  await writeFile(join(home,file!.storagePath),'TAMPERED');
  await expect(bind()).rejects.toThrow();
});

function newsPdf(){
  const text='BT /F1 12 Tf 72 700 Td (Actual source text inside the original newspaper.) Tj 0 -20 Td (https://example.test/story) Tj ET';
  const objects=['<< /Type /Catalog /Pages 2 0 R >>','<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>','<< /Length '+text.length+' >>\nstream\n'+text+'\nendstream'];
  let pdf='%PDF-1.4\n',xref='xref\n0 6\n0000000000 65535 f \n';
  for(const [i,obj] of objects.entries()){
    xref+=String(pdf.length).padStart(10,'0')+' 00000 n \n';
    pdf+=(i+1)+' 0 obj\n'+obj+'\nendobj\n';
  }
  return pdf+xref+'trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n'+pdf.length+'\n%%EOF\n';
}

it.each([true,false])('keeps a requested web brief alongside a verified PDF and respects file-only requests (%s)',async(both)=>{
  const u=await owner(),r=await runningResearch(u,{...autonomous,goal:both?'整理简报给我，并把原始内容保存成PDF文件给我。':'只交付一个整理简报的PDF文件。'});
  const home=(await task(r.id)).workspace_path;
  const summary='中文简报第一则 [S1]',url='https://example.test/story';
  await db.query("UPDATE task_nodes SET capability='research.web',agent_id='web-research' WHERE id=$1",[r.node]);
  await r.finish({output:{summary,coverage:'partial',sources:[{id:'S1',url,title:'Original'}]},
    evidence:[{source:url,title:summary,excerpt:'Actual source text inside the original newspaper.'}],
    artifacts:[{path:'research-report.md',sha256:hash('draft')},{path:'sources.json',sha256:hash('not for delivery')}]});
  const node=randomUUID(),attempt=randomUUID(),instanceId=randomUUID(),path='archive.pdf',bytes=newsPdf();
  const artifacts=[{path,sha256:hash(bytes)}];
  await db.query(`INSERT INTO task_nodes(id,plan_id,node_type,node_key,state,capability,depends_on,output)
    VALUES($1,$2,'agent_call','pdf','completed','software.development','["lookup"]'::jsonb,$3)`,
    [node,r.plan,{instanceId,status:'succeeded',output:{},artifacts,delivery:{version:1,items:[
      {kind:'text',body:'PDF 目录',format:'markdown'},{kind:'file',path}]}}]);
  await db.query(`INSERT INTO task_attempts(id,task_node_id,instance_id,attempt_number,lease_token,lease_expires_at,state)
    VALUES($1,$2,$3,1,'lease',now(),'completed')`,[attempt,node,instanceId]);
  await writeFile(join(home,path),bytes);
  await app.get(TaskArtifactService).archiveVerifiedArtifacts({taskId:r.id,taskNodeId:node,taskAttemptId:attempt,nodeWorkspace:home,artifacts});
  await advance(r.id);
  const [{assessment}]=await db.query('SELECT assessment FROM task_acceptance_rounds WHERE task_id=$1',[r.id]);
  const evidence=assessment.evidence.filter((e:any)=>e.source.startsWith('pdf:'));
  expect(evidence).toHaveLength(1);
  expect(evidence[0].text).toContain('Actual source text');
  expect(evidence[0].text).toContain(url);
  expect(assessment.evidence.find((e:any)=>e.source.startsWith('pdf-crosscheck:'))?.text).toContain('1/1 个来源网址，1/1 条引文');
  const delivery=await readChannelDelivery(db,r.id);
  expect(delivery.answers.some(a=>a.body.includes(summary))).toBe(both);
  expect(delivery.answers.map(a=>a.body)).toEqual(assessment.deliveries.map((a:any)=>a.answer));
  if(both)expect(delivery.answers[0]!.body).toContain(url);
  expect(delivery.files.map(f=>f.filename)).toEqual(['archive.pdf']);
  await worker.runOnce();
  expect((await task(r.id)).state).toBe('accepted');
});

it('reads actual visible slide text in presentation order and ignores hidden or unreferenced XML files',async()=>{
  const r=await runningResearch(await owner()),home=(await task(r.id)).workspace_path;
  const path='presentation.pptx';
  const bytes=execFileSync(process.platform==='win32'?'python':'/usr/bin/python3',['-I','-c',`
import io,sys,zipfile
b=io.BytesIO()
with zipfile.ZipFile(b,'w') as z:
    z.writestr("ppt/presentation.xml",'<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="r2"/><p:sldId id="257" r:id="r1"/><p:sldId id="258" r:id="r3"/></p:sldIdLst></p:presentation>')
    z.writestr("ppt/_rels/presentation.xml.rels",'<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'+''.join('<Relationship Id="r%d" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide%d.xml"/>'%(i,i) for i in (1,2,3))+'</Relationships>')
    for i,name in enumerate(["sources","Wanlimiao","HIDDEN","UNUSED"],1):
        z.writestr('ppt/slides/slide%d.xml'%i, '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" show="%s"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>%s</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>'%('0' if i==3 else '1',name))
sys.stdout.buffer.write(b.getvalue())
`]);
  const artifacts=[{path,sha256:createHash('sha256').update(bytes).digest('hex')}];
  await writeFile(join(home,path),bytes);
  await app.get(TaskArtifactService).archiveVerifiedArtifacts({taskId:r.id,taskNodeId:r.node,taskAttemptId:r.attempt,nodeWorkspace:home,artifacts});
  await db.query("UPDATE task_nodes SET capability='presentation.create',agent_id='ppt-maker' WHERE id=$1",[r.node]);
  await r.finish({artifacts,output:{qa:{passed:true,slideCount:3}}});
  await advance(r.id);
  const [round]=await db.query('SELECT assessment FROM task_acceptance_rounds WHERE task_id=$1',[r.id]);
  const pages=round.assessment.evidence.filter((e:any)=>e.source.startsWith('pptx:'));
  const content=pages.map((e:any)=>e.text).join('\\n');
  expect(content).toMatch(/Wanlimiao[\s\S]*sources/);
  expect(content).not.toMatch(/HIDDEN|UNUSED/);
});

it('does not accept a positive assessment over an explicit failed PPT QA check',async()=>{
  const id=await order(await owner());
  await review(id,'met');
  await db.query(`INSERT INTO task_nodes(id,plan_id,node_key,state,capability,output)
    SELECT $1,id,'ppt','completed','presentation.create',$3 FROM task_plans WHERE task_id=$2`,
    [randomUUID(),id,{status:'succeeded',output:{text:'随附演示稿',qa:{passed:false}},risks:['presentation_qa_not_passed']}]);
  await db.query(`INSERT INTO task_nodes(id,plan_id,node_key,state,capability,output)
    SELECT $1,id,'lookup','completed','enterprise.knowledge.research',$3 FROM task_plans WHERE task_id=$2`,
    [randomUUID(),id,{status:'succeeded',output:{}}]);
  await worker.runOnce();
  expect(await task(id)).toMatchObject({state:'failed',autonomy_failure_code:'QUALITY_NOT_PASSED'});
});

it('passes even a positive scheduler assessment through the autonomous review before accepting',async()=>{
  const user=await owner();
  for (const body of [autonomous,desktop]){
    const id=await order(user,body);
    await db.query("INSERT INTO task_plans(id,task_id,version,plan,state) VALUES($1,$2,1,$3,'compiled')",
      [randomUUID(),id,{version:'v1',nodes:[{id:'finish',type:'end'}]}]);
    await db.query("UPDATE tasks SET state='planned',current_plan_version=1,planner_summary=$2 WHERE id=$1",
      [id,{mode:'direct_answer',summary:'简报正文'}]);
    await advance(id);
    expect((await task(id)).state).toBe(body===autonomous?'awaiting_review':'accepted');
    await worker.runOnce();
    expect((await task(id)).state).toBe('accepted');
    const [round]=await db.query('SELECT decision FROM task_acceptance_rounds WHERE task_id=$1',[id]);
    expect(round.decision).toBe(body===autonomous?'accept':null);
  }
});

it('narrows automatic revisions to the same production versions and preserves the goal',async()=>{
  const id=await order(await owner());
  const reviewId=await review(id,'missing');
  await db.query("UPDATE tasks SET delegated_capabilities=ARRAY['research.web','knowledge.retrieve'] WHERE id=$1",[id]);
  for (const cap of ['document.analyze','knowledge.retrieve'])
    await db.query(`INSERT INTO task_nodes(id,plan_id,node_key,capability,agent_id,agent_version,state,output)
      SELECT $2,id,$3,$3,'original','1.0.0','completed','{"status":"succeeded","output":{"summary":"草稿"}}'
      FROM task_plans WHERE task_id=$1`,[id,randomUUID(),cap]);
  await Promise.all([worker.runOnce(),worker.runOnce()]);
  expect(await task(id)).toMatchObject({state:'planning',revision_number:1,effective_goal:'整理简报',
    capability_versions:{'knowledge.retrieve':'original@1.0.0','document.analyze':'original@1.0.0'},
    delegated_capabilities:['knowledge.retrieve']});
  expect(await db.query('SELECT review_id,decision FROM task_revisions WHERE task_id=$1',[id]))
    .toEqual([{review_id:reviewId,decision:'revise'}]);
});

it('drains a failed autonomous plan before exposing its terminal state',async()=>{
  const id=await order(await owner()),plan=randomUUID();
  await db.query("INSERT INTO task_plans(id,task_id,version,plan,state) VALUES($1,$2,1,$3,'compiled')",
    [plan,id,{version:'v1',nodes:[{id:'finish',type:'end'}]}]);
  await db.query("INSERT INTO task_nodes(id,plan_id,node_key,capability,state) VALUES($1,$2,'compose','document.analyze','failed'),($3,$2,'sibling','knowledge.retrieve','running')",
    [randomUUID(),plan,randomUUID()]);
  await db.query("UPDATE tasks SET state='running',current_plan_version=1 WHERE id=$1",[id]);
  await advance(id);
  expect(await task(id)).toMatchObject({state:'stopping',autonomy_failure_code:'NODE_FAILED'});
  await worker.runOnce();
  expect((await task(id)).state).toBe('failed');
  expect(await db.query("SELECT state FROM task_nodes WHERE plan_id=$1 AND node_key='sibling'",[plan]))
    .toEqual([{state:'cancelled'}]);
});

it('allows explicit autonomy only for desktop submissions and keeps the token scope',async()=>{
  const user=await owner();
  expect((await get(user,'/v1/session')).json().supportsFullyAutonomous).toBe(true);
  const id=await order(user);
  expect(await task(id)).toMatchObject({owner_token_id:user.id,execution_mode:'fully_autonomous',
    source_system:'qizhi_desktop',authorized_dataset_ids:['mine']});
  expect((await get(await owner(),'/v1/tasks/'+id)).statusCode).toBe(404);
  for(const overrides of [{sourceSystem:'api'},{sourceSystem:'console'},{sourceSystem:'scheduled'},
      {executionMode:'invalid'},{acceptanceMode:'human_review'}]){
    expect((await post(user,'/v1/tasks',{...autonomous,...overrides})).statusCode).toBe(400);
  }
  expect((await post(user,'/v1/tasks',{...autonomous,authorizedDatasetIds:['other']})).statusCode).toBe(403);
  expect(await db.query('SELECT task_id FROM api_gateway_orders WHERE task_id=$1',[id])).toEqual([]);
});

it('includes execution mode in transaction retries and never publishes a missing requirement as accepted',async()=>{
  const user=await owner();
  const project=await post(user,'/v1/transactions',{name:'工作简报',description:'整理简报',directories:[]});
  expect(project.statusCode,project.body).toBe(201);
  const {id,version}=project.json(),path='/v1/transactions/'+id+'/tasks',key=randomUUID();
  const first=await post(user,path,{...autonomous,version},key);
  expect(first.statusCode,first.body).toBe(201);
  const taskId=first.json().taskId;
  expect((await post(user,path,{...autonomous,version},key)).json().taskId).toBe(taskId);
  expect((await post(user,path,{...desktop,version},key)).statusCode).toBe(409);
  await review(taskId,'missing');
  await worker.runOnce();
  expect(await task(taskId)).toMatchObject({state:'failed',autonomy_failure_message:expect.stringMatching(/\S/)});
  expect(await db.query("SELECT 1 FROM transaction_memory WHERE task_id=$1 AND kind='task_accepted'",[taskId])).toEqual([]);
});

it('answers once under concurrent scans without claiming older desktop, trial or gateway work',async()=>{
  const user=await owner(),id=await order(user),legacy=await order(user,desktop);
  const gateway=await post(user,'/v1/intake/api/orders',{requirement:'整理简报'});
  expect(gateway.statusCode,gateway.body).toBe(202);
  const q=await ask(id),manual=await ask(legacy),api=await ask(gateway.json().orderId);
  const answerPath='/v1/tasks/'+id+'/interactions/'+q.id+'/respond';
  expect((await post(user,answerPath,{response:{decision:'confirm'}},randomUUID())).statusCode).toBe(409);
  // Same source and acceptance mode as the desktop, with no execution mode on the assembly insert.
  const trial=randomUUID();
  await db.query(`INSERT INTO tasks(id,goal,source_system,acceptance_mode,state,workspace_path)
    VALUES($1,'装配试跑','qizhi_desktop','platform_auto','awaiting_review',$2)`,[trial,join(root,trial)]);
  await Promise.all([worker.runOnce(),worker.runOnce()]);
  await worker.runOnce();
  const answer=await app.get(TaskInteractionService).get(id,q.id);
  expect(answer).toMatchObject({state:'resumed',answer:{decision:'confirm'},idempotencyKey:'autonomy-'+q.id});
  const [row]=await db.query('SELECT answered_by_subject FROM task_interactions WHERE id=$1',[q.id]);
  expect(row.answered_by_subject).toBe('autonomy');
  expect(await db.query("SELECT 1 FROM task_activity_events WHERE task_id=$1 AND kind='autonomy_answered'",[id])).toHaveLength(1);
  expect(await db.query('SELECT 1 FROM task_interaction_messages WHERE interaction_id=$1 AND sequence=2',[q.id])).toHaveLength(1);
  expect(await db.query("SELECT 1 FROM task_interactions WHERE id=ANY($1) AND state='pending'",[[manual.id,api.id]])).toHaveLength(2);
  expect(await task(trial)).toMatchObject({execution_mode:'standard',state:'awaiting_review'});
  expect(await task(legacy)).toMatchObject({execution_mode:'standard',state:'awaiting_user_input'});
});

it('recovers a reserved agent answer during parallel execution and restores its checkpoint',async()=>{
  const user=await owner(),id=await order(user);
  const q=await ask(id,confirm,true);
  await db.query("UPDATE tasks SET state='running' WHERE id=$1",[id]);
  await db.query('UPDATE task_interactions SET idempotency_key=$2 WHERE id=$1',[q.id,'autonomy-'+q.id]);
  await worker.runOnce();
  const resume=await app.get(TaskInteractionService).resumeContextForNode({taskId:id,taskNodeId:q.taskNodeId!});
  expect(resume).toMatchObject({fromInteractionId:q.id,checkpoint:q.checkpoint,answers:[{response:{decision:'confirm'}}]});
});

it('ends missing, privileged and repeated questions with specific failures and no answer',async()=>{
  const user=await owner(),ids=await Promise.all([order(user),order(user),order(user)]);
  await ask(ids[0],{...confirm,kind:'form',prompt:'请提供真实开票金额',responseSchema:{type:'object',
    properties:{invoiceTotal:{type:'number'}},required:['invoiceTotal'],additionalProperties:false}});
  await ask(ids[1],{...confirm,prompt:'是否授权对外发布到公众号？'});
  const fifth=await ask(ids[2]);
  await db.query('UPDATE task_interactions SET resume_round=5 WHERE id=$1',[fifth.id]);
  await worker.runOnce();
  for(const [i,code] of ['MISSING_INPUT','AUTHORIZATION_REQUIRED','INTERACTION_LIMIT'].entries()){
    const detail=(await get(user,'/v1/tasks/'+ids[i])).json();
    expect(detail.task).toMatchObject({state:'failed',autonomy_failure_code:code,autonomy_failure_message:expect.stringMatching(/\S/)});
  }
  expect(await db.query('SELECT 1 FROM task_interactions WHERE task_id=ANY($1) AND answer IS NOT NULL',[ids])).toEqual([]);
});

it('honours explicit stops, token revocation and the 24-hour deadline',async()=>{
  const user=await owner(),revoked=await owner();
  const timeout=await order(user),inactive=await order(revoked),stopped=await order(user);
  const scoped=await owner(),denied=await order(scoped);
  await ask(denied);
  await db.query("UPDATE console_tokens SET dataset_ids='{}' WHERE id=$1",[scoped.id]);
  await ask(inactive);
  await ask(stopped);
  expect((await post(user,'/v1/tasks/'+stopped+'/stop',{})).statusCode).toBe(200);
  await db.query("UPDATE tasks SET created_at=now()-interval '25 hours' WHERE id=$1",[timeout]);
  await db.query('UPDATE console_tokens SET enabled=false WHERE id=$1',[revoked.id]);
  await worker.runOnce();
  expect(await task(stopped)).toMatchObject({state:'cancelled',autonomy_failure_code:null});
  expect(await task(denied)).toMatchObject({state:'failed',autonomy_failure_code:'ACCESS_REVOKED'});
  expect(await task(timeout)).toMatchObject({state:'failed',autonomy_failure_code:'ORDER_TIMEOUT'});
  expect(await task(inactive)).toMatchObject({state:'failed',autonomy_failure_code:'TOKEN_INACTIVE'});
});

it('accepts a verified revision once, preserves manual review and fails a broken assessment',async()=>{
  const user=await owner(),ok=await order(user),bad=await order(user);
  const manual=await order(user,{...desktop,acceptanceMode:'human_review'});
  const reviewId=await review(ok,'met',1);
  for(const action of ['approve','review']){
    const r=await post(user,'/v1/tasks/'+ok+'/'+action,{reviewId,decision:'accept',revisionNumber:1});
    expect(r.statusCode,r.body).toBe(409);
  }
  await review(manual,'met');
  await review(bad,'error');
  await Promise.all([worker.runOnce(),worker.runOnce()]);
  expect((await task(ok)).state).toBe('accepted');
  expect(await db.query("SELECT decision FROM task_acceptance_rounds WHERE task_id=$1",[ok])).toEqual([{decision:'accept'}]);
  expect(await db.query("SELECT kind FROM task_activity_events WHERE task_id=$1 AND state='accepted'",[ok]))
    .toEqual([{kind:'autonomy_accepted'}]);
  expect((await get(user,'/v1/factory/quality?taskId='+ok)).json().items[0])
    .toMatchObject({executionMode:'fully_autonomous',acceptedBy:'automatic',verdict:'passed'});
  expect((await task(manual)).state).toBe('awaiting_review');
  expect(await task(bad)).toMatchObject({state:'failed',autonomy_failure_message:expect.stringMatching(/\S/)});
});

it('permits a subjective judgement with an actual artifact but preserves uncertain factual criteria',async()=>{
  const user=await owner();
  const aesthetic=await order(user,{...autonomous,goal:'画面美观'});
  const mixed=await order(user,{...autonomous,goal:'画面美观且包含统计数据'});
  await review(aesthetic,'uncertain');
  await review(mixed,'uncertain');
  await worker.runOnce();
  expect((await task(aesthetic)).state).toBe('accepted');
  expect((await get(user,'/v1/factory/quality?taskId='+aesthetic)).json().items[0])
    .toMatchObject({acceptedBy:'automatic',verdict:'uncertain'});
  expect(await task(mixed)).toMatchObject({state:'failed',autonomy_failure_code:'UNCERTAIN_DELIVERY'});
});

it.each([autonomous,desktop,{...desktop,acceptanceMode:'human_review'}])('keeps acceptance warnings and respects the original mode %j',async body=>{
  const user=await owner(),current=await runningResearch(user,body);
  await current.finish({output:{text:'简报已提交，记录编号123'}});
  await advance(current.id);
  await worker.runOnce();
  const manual=body.acceptanceMode==='human_review';
  const detail=(await get(user,'/v1/tasks/'+current.id)).json();
  expect(detail.task.state).toBe(manual?'awaiting_review':'accepted');
  expect(detail.acceptanceRounds).toMatchObject([{assessment:{warning:'未独立核实提交回执。',review:false}}]);
  if(!manual) {
    const events=await db.query("SELECT message FROM task_activity_events WHERE task_id=$1 AND state='accepted'",[current.id]);
    expect(events.some((e:{message:string})=>e.message.includes('通过但有提醒。未独立核实提交回执。'))).toBe(true);
  }
});

it('includes the actual warning in a scheduled delivery without mislabeling it as aesthetic',async()=>{
  const user=await owner(),schedules=app.get(ScheduleWorker);
  await db.query('INSERT INTO email_bindings(token_id,address) VALUES($1,$2)',[user.id,user.id+'@example.org']);
  const created=await post(user,'/v1/schedules',{goal:'整理简报',cron:'0 10 * * *',channels:['email']});
  const id=created.json().id;
  await db.query("UPDATE order_schedules SET next_at=date_trunc('minute',now()) WHERE id=$1",[id]);
  await schedules.runOnce();
  const [run]=await db.query('SELECT * FROM schedule_runs WHERE schedule_id=$1',[id]);
  const reviewId=await review(run.task_id,'met');
  await db.query("UPDATE task_acceptance_rounds SET assessment=assessment||$2::jsonb WHERE id=$1",[reviewId,{warning:'未独立核实提交回执。'}]);
  await worker.runOnce();
  await schedules.runOnce();
  await schedules.runOnce();
  const rows=await db.query('SELECT data FROM email_outbox WHERE event_key=$1',['schedule:'+run.id]);
  expect(rows).toHaveLength(1);
  expect(rows[0].data.markdown).toContain('通过但有提醒。未独立核实提交回执。');
  expect(rows[0].data.markdown).not.toContain('审美');
});

it('forces scheduled runs into autonomy and delivers a specific failure reason once',async()=>{
  const user=await owner(),schedules=app.get(ScheduleWorker);
  await db.query('INSERT INTO email_bindings(token_id,address) VALUES($1,$2)',[user.id,user.id+'@example.org']);
  const created=await post(user,'/v1/schedules',{goal:'整理简报',cron:'0 10 * * *',channels:['email']});
  expect(created.statusCode,created.body).toBe(201);
  const id=created.json().id;
  await db.query("UPDATE order_schedules SET next_at=date_trunc('minute',now()) WHERE id=$1",[id]);
  await schedules.runOnce();
  const [run]=await db.query('SELECT * FROM schedule_runs WHERE schedule_id=$1',[id]);
  expect(await task(run.task_id)).toMatchObject({source_system:'scheduled',execution_mode:'fully_autonomous'});
  await ask(run.task_id,{...confirm,prompt:'是否授权对外发布到公众号？'});
  await worker.runOnce();
  await schedules.runOnce();
  await schedules.runOnce();
  const failed=await task(run.task_id);
  expect(failed).toMatchObject({state:'failed',autonomy_failure_code:'AUTHORIZATION_REQUIRED'});
  const rows=await db.query('SELECT data FROM email_outbox WHERE event_key=$1',['schedule:'+run.id]);
  expect(rows).toHaveLength(1);
  expect(rows[0].data.markdown).toContain(failed.autonomy_failure_message);
});

it('keeps web and internal lookups separate and stops after two unsuccessful supplements',async()=>{
  const user=await owner();
  const lookups=[
    {id:await order(user),capability:'research.web',agentId:'researcher'},
    {id:await order(user),capability:'knowledge.retrieve',agentId:'retriever'}
  ];
  for(const {id,capability,agentId} of lookups){
    await review(id,'missing');
    await db.query("INSERT INTO agents(id,display_name) VALUES($1,$2)",[agentId,capability]);
    await db.query(`INSERT INTO agent_versions(id,agent_id,version,status,manifest,approved_at)
      VALUES($1,$2,'1.0.0','ready',$3,now())`,[agentId+'@1.0.0',agentId,
      {capabilities:[{name:capability}],inputSchema:{properties:{requirements:{type:'array'}}}}]);
    await db.query(`INSERT INTO task_nodes(id,plan_id,node_key,capability,agent_id,agent_version,state,output)
      SELECT $2,id,'lookup',$3,$4,'1.0.0','completed','{"status":"succeeded","output":{"summary":"简报草稿"}}'
      FROM task_plans WHERE task_id=$1`,[id,randomUUID(),capability,agentId]);
  }
  for(const round of [1,2]){
    await worker.runOnce();
    for(const {id,capability,agentId} of lookups){
      const [previous]=await db.query('SELECT decision,supplement_node FROM task_acceptance_rounds WHERE task_id=$1 AND round=$2',[id,round]);
      expect(previous).toMatchObject({decision:'supplement',supplement_node:{capability,agentId}});
      expect((await task(id)).state).toBe('planned');
      // Replay the same gap as the next assessment without invoking a real agent.
      await db.query(`INSERT INTO task_acceptance_rounds(id,task_id,round,revision_number,criteria,assessment)
        SELECT $2,task_id,round+1,revision_number,criteria,assessment FROM task_acceptance_rounds
        WHERE task_id=$1 AND round=$3`,[id,randomUUID(),round]);
      await db.query("UPDATE tasks SET state='awaiting_review' WHERE id=$1",[id]);
    }
  }
  await worker.runOnce();
  for(const {id} of lookups){
    expect(await task(id)).toMatchObject({state:'failed',autonomy_failure_code:'CORRECTION_LIMIT'});
  }
});
