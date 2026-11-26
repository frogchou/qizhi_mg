import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createControlPlaneDataSource } from '../../apps/control-plane/src/database/data-source.js';
import { TaskWorkspaceService } from '../../apps/control-plane/src/tasks/task-workspace.service.js';
import { latestGenerationFailure } from '../../apps/control-plane/src/assembly/generation-history.js';
import { previousTrial } from '../../apps/control-plane/src/assembly/previous-inspection.js';
import { normalizeDraft } from '../../apps/control-plane/src/assembly/rules.js';
import type { Snapshot } from '../../apps/control-plane/src/assembly/operations.js';
import { requiredTestDatabaseUrl } from './test-database.js';

const db=createControlPlaneDataSource(requiredTestDatabaseUrl());
const digest='b'.repeat(64), draft=randomUUID(), candidate=randomUUID(), task=randomUUID(),run=randomUUID(),review=randomUUID();
let root:string, filePath:string;
const config=normalizeDraft({agentId:'field-notes',version:'1.0.0',displayName:'现场记录'});
const original:Snapshot={description:'按任意主题写记录',config,messages:[],priorCandidateId:candidate,priorPackageDigest:digest,priorRunId:run};
describe('evidence for the chosen assembly optimization',()=>{
  beforeAll(async()=>{
    root=await mkdtemp(join(tmpdir(),'assembly-feedback-'));
    await db.initialize();await db.dropDatabase();await db.runMigrations();
    const dir=await new TaskWorkspaceService({root}).create({id:task,goal:'旧样例',acceptanceMode:'platform_auto'});
    await db.query('INSERT INTO assembly_drafts(id,description,config) VALUES($1,$2,$3)',[draft,original.description,config]);
    await db.query("INSERT INTO assembly_candidates(id,draft_id,revision,config,package_path,package_digest,resource_lock,build_environment) VALUES($1,$2,1,$3,'/package',$4,'{}','environment')",[candidate,draft,config,digest]);
    await db.query("INSERT INTO tasks(id,goal,state,acceptance_mode,workspace_path) VALUES($1,'旧样例','awaiting_review','platform_auto',$2)",[task,dir.root]);
    await db.query('INSERT INTO assembly_runs(id,candidate_id,task_id,package_digest,request_key,fingerprint,feedback) VALUES($1,$2,$3,$4,$1,$1,$5)',[run,candidate,task,digest,'旧的验收意见']);
    await db.query("INSERT INTO assembly_operations(id,draft_id,revision,kind,request_key,fingerprint,snapshot,state) VALUES($1,$2,1,'trial',$1,$1,$3,'completed')",
      [run,draft,{candidateId:candidate,taskId:task,goal:'用户当时提交的春景',input:{audience:'少儿'}}]);
    const inputId=randomUUID(),inputHash='c'.repeat(64);
    await db.query("INSERT INTO task_inputs(id,task_id,source_type,display_name,original_filename,media_type,size_bytes,sha256,workspace_relative_path) VALUES($1,$2,'uploaded_file','spring.txt','spring.txt','text/plain',1,$3,'source/spring.txt')",[inputId,task,inputHash]);
    const plan=randomUUID(),node=randomUUID(),attempt=randomUUID(),file='交付中的春景记录',hash=createHash('sha256').update(file).digest('hex');
    await db.query("INSERT INTO task_plans(id,task_id,version,plan,state) VALUES($1,$2,1,$3,'compiled')",[plan,task,{nodes:[{id:'candidate',taskInputBindings:[{inputId}]}]}]);
    await db.query("INSERT INTO task_nodes(id,plan_id,node_key,state,agent_id,output) VALUES($1,$2,'candidate','completed','mg-assembly-trial',$3)",
      [node,plan,{status:'succeeded',output:{answer:'样例实际答复'},artifacts:[{path:'spring.txt',sha256:hash}]}]);
    await db.query("INSERT INTO task_attempts(id,task_node_id,instance_id,attempt_number,lease_token,lease_expires_at,state) VALUES($1,$2,$3,1,$4,now(),'completed')",
      [attempt,node,randomUUID(),randomUUID()]);
    const storage='artifacts/one/spring.txt';
    await mkdir(join(dir.root,'artifacts','one'),{recursive:true});filePath=join(dir.root,storage);await writeFile(filePath,file);
    await db.query('INSERT INTO task_artifacts(id,task_id,task_node_id,task_attempt_id,revision,original_path,storage_path,file_name,media_type,sha256,size_bytes) VALUES($1,$2,$3,$4,1,$5,$6,$5,$7,$8,$9)',
      [randomUUID(),task,node,attempt,'spring.txt',storage,'text/plain',hash,Buffer.byteLength(file)]);
    await db.query('INSERT INTO task_acceptance_rounds(id,task_id,round,criteria,assessment) VALUES($1,$2,1,$3,$4),($5,$2,2,$3,$6)',
      [review,task,'[]',{items:[],evidence:[{source:'input:spring.txt#'+inputHash.slice(0,12)+'-0',text:'本轮附件内容'}]},randomUUID(),{items:[],evidence:[{source:'input:spring.txt#'+inputHash.slice(0,12)+'-0',text:'随后另一轮的内容'}]}]);
  });
  afterAll(async()=>{if(db.isInitialized) await db.destroy();if(root) await rm(root,{recursive:true,force:true});});
  it('binds sample inputs, output, verified archive, user feedback and review to the exact original run',async()=>{
    const actual=await previousTrial(db,root,{...original,priorReviewId:review,optimizationFeedback:'根据题材变化'},digest);
    const serialized=JSON.stringify(actual.inspection);
    expect(actual.feedback).toBe('根据题材变化');
    for(const text of ['用户当时提交的春景','少儿','样例实际答复','交付中的春景记录','本轮附件内容']) expect(serialized).toContain(text);
    expect(serialized).not.toContain('随后另一轮的内容');
    await expect(previousTrial(db,root,{...original,priorCandidateId:randomUUID()},digest)).rejects.toThrow('不匹配');
  });
  it('keeps archive identity and excludes content that no longer matches the recorded hash',async()=>{
    await writeFile(filePath,'未归档的替换内容');
    const actual=await previousTrial(db,root,{...original,priorReviewId:null},digest);
    const serialized=JSON.stringify(actual.inspection);
    expect(serialized).toContain('spring.txt');expect(serialized).toContain('未取得可校验');
    expect(serialized).not.toContain('未归档的替换内容');
    expect(serialized).not.toContain('随后另一轮的内容');
  });
  it('allows a repair hint only from the latest failed generation for this draft, revision and entire configuration',async()=>{
    const record=async (state:string,snapshot:unknown,at:string,revision=1)=>{
      const id=randomUUID();
      await db.query(`INSERT INTO assembly_operations(id,draft_id,revision,kind,request_key,fingerprint,snapshot,state,created_at)
        VALUES($1,$2,$3,'generate',$1,$1,$4,$5,$6)`,[id,draft,revision,{config:snapshot},state,at]);
      return id;
    };
    const failed=await record('failed',config,'2026-09-01');
    await record('failed',{...config,description:'另一配置'},'2026-09-03');
    await record('failed',config,'2026-09-04',2);
    expect(await latestGenerationFailure(db.manager,draft,config)).toEqual({repairOperationId:failed});
    expect(await latestGenerationFailure(db.manager,randomUUID(),config)).toEqual({});
    await record('completed',config,'2026-09-05');
    expect(await latestGenerationFailure(db.manager,draft,config)).toEqual({});
  });
});
