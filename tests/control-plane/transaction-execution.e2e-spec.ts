import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { createControlPlaneDataSource } from '../../apps/control-plane/src/database/data-source';
import { TransactionFilesController } from '../../apps/control-plane/src/internal/transaction-files.controller';
import { TransactionWorkFilesController } from '../../apps/control-plane/src/internal/transaction-work-files.controller';
import { TaskWorkspaceService } from '../../apps/control-plane/src/tasks/task-workspace.service';
import { requireTaskArchive } from '../../apps/control-plane/src/tasks/work-order-context';
import { requiredTestDatabaseUrl } from './test-database';

const db = createControlPlaneDataSource(requiredTestDatabaseUrl());
const transactionId=randomUUID(), actor='worker', task={transactionId,ownerTokenId:actor};
const instance='i', lease={leaseToken:'execution-lease'};
let root:string, files:TransactionFilesController;
const work = new TransactionWorkFilesController(db);
const sharedId=randomUUID(), privateId=randomUUID(), revokedId=randomUUID();
const bytes=Buffer.from('published');
const result={path:'results/public.txt',title:'public.txt',mediaType:'text/plain',
  sizeBytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')};

beforeAll(async()=>{
  root=await mkdtemp(join(tmpdir(),'transaction-execution-'));
  const workspaces=new TaskWorkspaceService({root,db});
  const archive=workspaces.transactionRoot(transactionId);
  await mkdir(join(archive,'results'),{recursive:true});
  await writeFile(join(archive,result.path),bytes);
  files=new TransactionFilesController(db,workspaces);
  await db.initialize();
  await db.dropDatabase();
  await db.runMigrations();
  await db.query(`INSERT INTO console_tokens(id,role,name,secret_hash) VALUES('worker','user','工单发起人','test-hash')`);
  await db.query(`INSERT INTO factory_transactions(id,name,description,directories,scope,ever_shared,owner_token_id)
    VALUES($1,'项目','研发','[]','members',true,'bootstrap-admin')`,[transactionId]);
  await db.query("INSERT INTO transaction_members(transaction_id,token_id) VALUES($1,'worker')",[transactionId]);
  await db.query(`INSERT INTO tasks(id,goal,acceptance_mode,state,workspace_path,transaction_id,owner_token_id)
    VALUES('test','任务','platform_auto','running',$1,$2,'worker')`,[root,transactionId]);
  await db.query("INSERT INTO task_plans(id,task_id,version,plan,state) VALUES('p','test',1,'{}','compiled')");
  await db.query("INSERT INTO task_nodes(id,plan_id,node_key,state) VALUES('n','p','write','running')");
  await db.query(`INSERT INTO task_attempts(id,task_node_id,instance_id,attempt_number,lease_token,lease_expires_at,state,transaction_work_files)
    VALUES('a','n',$1,1,$2,now()+interval '1 hour','leased',true)`,[instance,lease.leaseToken]);
  for (const id of [sharedId,privateId,revokedId]) {
    await db.query(`INSERT INTO transaction_memory(id,transaction_id,kind,transaction_status,summary,results,published,shared,revoked_at,snapshot)
      VALUES($1,$2,'task_accepted','active',$3,$4::jsonb,true,$5,$6,$7::jsonb)`,
      [id,transactionId,id===sharedId?'已发布':'不可见',JSON.stringify([result]),id!==privateId,id===revokedId?new Date():null,
        JSON.stringify({workNotes:[{text:'执行笔记'}]})]);
  }
});
afterAll(async()=>{
  if (db.isInitialized) await db.destroy();
  if (root) await rm(root,{recursive:true,force:true});
});

it('restricts memory, cursors and downloads to active published shares, never including work notes',async()=>{
  expect(await requireTaskArchive(db,task)).toBe(false);
  const memory=await files.memory(instance,lease);
  expect(memory.items).toMatchObject([{entryType:'summary',summary:'已发布'}]);
  expect(JSON.stringify(memory)).not.toContain('执行笔记');
  const fileId=sharedId+':0';
  expect((await files.list(instance,lease)).items).toMatchObject([{fileId}]);
  const reply={type:vi.fn().mockReturnThis(),header:vi.fn().mockReturnThis(),send:vi.fn()};
  await files.read(instance,{...lease,fileId},reply as never);
  expect(reply.send).toHaveBeenCalledWith(bytes);
  for (const id of [privateId,revokedId]) {
    const cursor=id+':0';
    await expect(files.memory(instance,{...lease,cursor})).rejects.toMatchObject({status:404});
    await expect(files.list(instance,{...lease,cursor})).rejects.toMatchObject({status:404});
    await expect(files.read(instance,{...lease,fileId:cursor},reply as never)).rejects.toMatchObject({status:404});
  }
});

it('lets an active worker read earlier unclassified uploads without exposing other task paths',async()=>{
  const rootPath=join(root,'transactions',transactionId,'tasks','earlier');
  await db.query(`INSERT INTO tasks(id,goal,acceptance_mode,state,workspace_path,transaction_id,owner_token_id)
    VALUES('earlier','前一单','platform_auto','running',$1,$2,'bootstrap-admin')`,[rootPath,transactionId]);
  try {
    const input='inputs/original/source.txt';
    await mkdir(join(rootPath,'inputs','original'),{recursive:true});
    await writeFile(join(rootPath,input),bytes);
    await db.query(`INSERT INTO task_inputs(id,task_id,source_type,display_name,original_filename,media_type,size_bytes,sha256,workspace_relative_path)
      VALUES('raw','earlier','uploaded_file','source.txt','source.txt','text/plain',$1,$2,$3)`,[bytes.length,result.sha256,input]);
    const listing=await files.list(instance,lease);
    const file=listing.items.find(r=>r.title==='source.txt')!;
    expect(file).toMatchObject({path:'tasks/earlier/inputs/original/source.txt',sha256:result.sha256});
    const reply={type:vi.fn().mockReturnThis(),header:vi.fn().mockReturnThis(),send:vi.fn()};
    await files.read(instance,{...lease,fileId:file.fileId},reply as never);
    expect(reply.send).toHaveBeenCalledWith(bytes);
    await db.query("UPDATE task_inputs SET workspace_relative_path='task.json' WHERE id='raw'");
    await expect(files.read(instance,{...lease,fileId:file.fileId},reply as never)).rejects.toMatchObject({status:409});
  } finally {
    await db.query("DELETE FROM tasks WHERE id='earlier'");
  }
});

it('paginates the complete text of a long decision without treating it as a delivery excerpt',async()=>{
  const id=randomUUID(),summary='有效'.repeat(1999)+'终稿';
  await db.query(`INSERT INTO transaction_memory(id,transaction_id,kind,transaction_status,summary,published,shared)
    VALUES($1,$2,'decision','active',$3,true,true)`,[id,transactionId,summary]);
  try {
    const memory=await files.memory(instance,lease);
    expect(memory.items).toContainEqual(expect.objectContaining({kind:'decision',summary,summaryTruncated:false}));
  } finally {await db.query('DELETE FROM transaction_memory WHERE id=$1',[id]);}
});

it('keeps versioned working files usable and rechecks authorization on existing leases',async()=>{
  const change={...lease,baseRevision:0,changes:[{path:'main.ts',contentBase64:bytes.toString('base64')}]};
  expect(await work.commit(instance,change)).toEqual({revision:1});
  expect((await work.checkout(instance,lease)).files).toMatchObject([{path:'main.ts'}]);
  await expect(work.commit(instance,{...change,changes:[{path:'other.ts',contentBase64:null}]})).rejects.toMatchObject({status:409});
  try {
    await db.query('DELETE FROM transaction_members WHERE transaction_id=$1',[transactionId]);
    await expect(requireTaskArchive(db,task)).rejects.toThrow();
    await expect(work.checkout(instance,lease)).rejects.toMatchObject({status:403});
    await expect(work.commit(instance,{...change,baseRevision:1})).rejects.toMatchObject({status:403});
    await expect(files.memory(instance,lease)).rejects.toMatchObject({status:403});
    await expect(files.list(instance,lease)).rejects.toMatchObject({status:403});
    await db.query("UPDATE factory_transactions SET scope='organization' WHERE id=$1",[transactionId]);
    expect(await requireTaskArchive(db,task)).toBe(false);
    expect((await work.checkout(instance,lease)).revision).toBe(1);
    await db.query("UPDATE console_tokens SET enabled=false WHERE id='worker'");
    await expect(files.list(instance,lease)).rejects.toMatchObject({status:403});
    await expect(requireTaskArchive(db,task)).rejects.toThrow();
  } finally {
    await db.query("UPDATE console_tokens SET enabled=true WHERE id='worker'");
    await db.query("UPDATE factory_transactions SET scope='members' WHERE id=$1",[transactionId]);
    await db.query("INSERT INTO transaction_members(transaction_id,token_id) VALUES($1,'worker')",[transactionId]);
  }
});
