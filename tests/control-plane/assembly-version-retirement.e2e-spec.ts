import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createControlPlaneDataSource } from '../../apps/control-plane/src/database/data-source.js';
import { agents } from '../../apps/control-plane/src/factory/factory-projections.js';
import { OperationalLogger } from '../../apps/control-plane/src/observability/operational-logger.js';
import { RegistryService } from '../../apps/control-plane/src/registry/registry.service.js';
import { seal } from '../../packages/assembled-agent/src/package.js';
import { requiredTestDatabaseUrl } from './test-database.js';

const db=createControlPlaneDataSource(requiredTestDatabaseUrl());
const nodes={requestSelfCheck:vi.fn(),syncReadyVersion:vi.fn(),revokeVersion:vi.fn()};
const registry=new RegistryService(db,nodes,new OperationalLogger());
let root:string;
const id='audited-version';
async function declare(version:string,folder=version,agentId=id) {
  const path=join(root,folder);
  await mkdir(join(path,'schemas'),{recursive:true});
  await writeFile(join(path,'agent.yaml'),[
    'protocolVersion: v1','agentId: '+agentId,'displayName: 例程','version: '+version,'runtime: native',
    'entryCommand: [node,run.js]','selfCheckCommand: node check.js','capabilities: [{name: enterprise.check}]',
  ].join('\n'));
  for(const name of ['input','result'])await writeFile(join(path,'schemas',name+'.schema.json'),'{"type":"object"}');
  return path;
}
describe('specific version retirement and declaration fences',()=>{
  beforeAll(async()=>{
    root=await mkdtemp(join(tmpdir(),'retire-version-'));
    await db.initialize();await db.dropDatabase();await db.runMigrations();
  });
  afterAll(async()=>{vi.unstubAllEnvs();if(db.isInitialized)await db.destroy();if(root)await rm(root,{recursive:true,force:true});});

  it('blocks frozen work before a plan exists and active dynamic calls, while permitting independent siblings',async()=>{
    const first=await declare('1.0.0'), second=await declare('2.0.0');
    await registry.discover(first);await registry.discover(second);
    await registry.approve(id,'1.0.0');await registry.approve(id,'2.0.0');
    await db.query("INSERT INTO tasks(id,goal,state,acceptance_mode,workspace_path,capability_versions) VALUES ('pinned','报价','received','platform_auto','/w',$1)",[JSON.stringify({'enterprise.check':id+'@2.0.0'})]);
    await expect(registry.deleteVersion(id,'2.0.0')).rejects.toMatchObject({response:{taskIds:['pinned']}});
    await db.query("UPDATE tasks SET state='accepted' WHERE id='pinned'");
    await db.query("INSERT INTO tasks(id,goal,state,acceptance_mode,workspace_path,current_plan_version) VALUES ('delegated','报价','running','platform_auto','/w',1)");
    await db.query("INSERT INTO task_plans(id,task_id,version,plan,state) VALUES ('plan','delegated',1,'{}','compiled')");
    await db.query("INSERT INTO task_nodes(id,plan_id,node_key,state,agent_id,agent_version) VALUES ('parent','plan','parent','awaiting_capability','parent','1.0.0'),('child','plan','child','completed',$1,'2.0.0')",[id]);
    await db.query("INSERT INTO task_attempts(id,task_node_id,instance_id,attempt_number,lease_token,lease_expires_at,state) VALUES ('parent-a','parent','parent-i',1,'x',now(),'yielded')");
    await db.query("INSERT INTO task_capability_calls(id,plan_id,parent_node_id,parent_attempt_id,child_node_id,request_key,capability,reason,checkpoint,state) VALUES ('c','plan','parent','parent-a','child','call','enterprise.check','核对','{}','waiting')");
    await expect(registry.deleteVersion(id,'2.0.0')).rejects.toMatchObject({response:{taskIds:['delegated']}});
    await db.query("UPDATE task_capability_calls SET state='returned'");
    nodes.revokeVersion.mockRejectedValueOnce(new Error('unavailable'));
    await expect(registry.deleteVersion(id,'2.0.0')).rejects.toMatchObject({status:503});
    expect(await registry.discover(second,'system')).toMatchObject({status:'deleting'});
    await registry.recoverVersionChanges();
    expect(await registry.deleteVersion(id,'2.0.0')).toMatchObject({agentId:id,version:'2.0.0',status:'deleted'});
    expect(await registry.discover(first,'system')).toMatchObject({status:'ready'});
    expect(await registry.discover(second,'system')).toMatchObject({status:'deleted'});
    expect(await registry.status(id)).toMatchObject({status:'active',versionCount:1});
    expect(await db.query("SELECT id FROM task_nodes WHERE agent_id=$1 AND agent_version='2.0.0'",[id])).toEqual([{id:'child'}]);
    await registry.deleteVersion(id,'1.0.0');
    expect(await registry.status(id)).toMatchObject({status:'active',versionCount:0});
    expect(await registry.discover(await declare('3.0.0'),'admin')).toMatchObject({status:'pending_review'});
  });

  it('refuses an unrecorded assembled directory and the private trial identity on declaration discovery',async()=>{
    const candidate=await declare('1.0.0','mg-assembled-00000000-0000-4000-8000-000000000001','attempted-package');
    await expect(registry.discover(candidate,'system')).rejects.toThrow();
    const renamed=await declare('1.0.0','unpublished-copy','attempted-package');
    for(const name of ['seal.json','resources.lock.json','assembly.json'])await writeFile(join(renamed,name),'{}');
    await expect(registry.discover(renamed,'admin')).rejects.toThrow();
    const fake=await declare('1.0.0','trial','mg-assembly-trial');
    await expect(registry.discover(fake,'admin')).rejects.toThrow();
    expect(await db.query("SELECT id FROM agent_versions WHERE agent_id IN ('mg-assembly-trial','attempted-package')")).toEqual([]);
  });

  it('quarantines a changed source, launch file or manifest and forwards the original sealed digest to both node operations',async()=>{
    vi.stubEnv('MG_ASSEMBLY_IMAGE','sha256:'+'a'.repeat(64));
    const agentId='sealed-quote',version='1.0.0',candidateId='00000000-0000-4000-8000-000000000012';
    const dir=join(root,'mg-assembled-'+candidateId);
    const config={agentId,version,displayName:'报价核对',description:'对比有效报价',workflow:'核对后交付',capability:'enterprise.quote',
      criteria:['给出差异'],skills:[],mcpTools:[],datasetIds:[],capabilities:[]};
    const source='export function run(){return {kind:"finish",output:{answer:"一致"}}}';
    const sealed=await seal(dir,config,{skills:[],mcpTools:[]},{inputFields:[],resultFields:[],source,cases:[]},source);
    await db.query("INSERT INTO assembly_drafts(id,description,config) VALUES ('seal-draft','报价',$1)",[JSON.stringify(config)]);
    await db.query("INSERT INTO assembly_candidates(id,draft_id,revision,config,package_path,package_digest,resource_lock,build_environment) VALUES ($1,'seal-draft',1,$2,'/candidate',$3,'{}','test')",
      [candidateId,JSON.stringify(config),sealed.packageDigest]);
    await db.query("INSERT INTO tasks(id,goal,state,acceptance_mode,workspace_path) VALUES ('seal-task','核对','accepted','platform_auto','/w')");
    await db.query("INSERT INTO assembly_runs(id,candidate_id,task_id,package_digest,request_key,fingerprint) VALUES ('seal-run',$1,'seal-task',$2,'run','f')",[candidateId,sealed.packageDigest]);
    await db.query("INSERT INTO assembly_releases(agent_id,version,candidate_id,run_id,package_digest,package_path,state,request_key) VALUES ($1,$2,$3,'seal-run',$4,$5,'registered','r')",
      [agentId,version,candidateId,sealed.packageDigest,dir]);
    await registry.discover(dir);
    await writeFile(join(dir,'src/business.ts'),'changed source');
    await expect(registry.approve(agentId,version)).rejects.toMatchObject({response:{code:'assembly_digest_mismatch'}});
    expect(nodes.requestSelfCheck).not.toHaveBeenCalledWith(expect.objectContaining({agentId}));
    await writeFile(join(dir,'src/business.ts'),source);
    expect(await registry.approve(agentId,version)).toEqual({status:'ready'});
    expect(nodes.requestSelfCheck).toHaveBeenCalledWith(expect.objectContaining({agentId,packageDigest:sealed.packageDigest}));
    expect(nodes.syncReadyVersion).toHaveBeenCalledWith(expect.objectContaining({agentId,packageDigest:sealed.packageDigest}));
    await expect(registry.discover(await declare(version,'different-dir',agentId),'admin')).rejects.toThrow();
    expect((await registry.list()).find(row=>row.agentId===agentId)?.status).toBe('ready');
    await writeFile(join(dir,'dist/business.mjs'),'changed executable');
    nodes.revokeVersion.mockRejectedValueOnce(new Error('temporarily unavailable'));
    nodes.syncReadyVersion.mockClear();
    await registry.synchronizeReadyCatalog();
    expect(nodes.syncReadyVersion).not.toHaveBeenCalledWith(expect.objectContaining({agentId}));
    expect((await registry.list()).find(row=>row.agentId===agentId)?.status).toBe('self_check_failed');
    expect((await agents(db.manager,{agentId},{limit:1,offset:0},{role:'admin',id:'bootstrap-admin'})).items[0]).toMatchObject({integrityIssue:'assembly_digest_mismatch',
      assembly:{candidateId,runId:'seal-run',draftId:'seal-draft',packageDigest:sealed.packageDigest}});
    await registry.recoverVersionChanges();
    expect((await db.query(`SELECT action FROM audit_events WHERE action IN ('agent.assembly_revoked','agent.assembly_revoke_retry_required')
      AND payload->>'agentId'=$1 ORDER BY id DESC LIMIT 1`,[agentId]))[0]).toEqual({action:'agent.assembly_revoked'});
    await writeFile(join(dir,'dist/business.mjs'),source);
    await registry.approve(agentId,version);
    const manifest=await readFile(join(dir,'agent.yaml'),'utf8');
    await writeFile(join(dir,'agent.yaml'),manifest.replace(agentId,'another-id'));
    await expect(registry.discover(dir,'system')).rejects.toThrow();
    expect((await registry.list()).find(row=>row.agentId===agentId)?.status).toBe('self_check_failed');
    expect((await registry.list()).find(row=>row.agentId==='another-id')).toBeUndefined();
    await writeFile(join(dir,'agent.yaml'),manifest);
    await db.query("UPDATE agent_versions SET manifest=jsonb_set(manifest,'{capabilities,0,effect}','\"read\"') WHERE agent_id=$1",[agentId]);
    await expect(registry.approve(agentId,version)).rejects.toMatchObject({response:{code:'assembly_digest_mismatch'}});
  });
});
