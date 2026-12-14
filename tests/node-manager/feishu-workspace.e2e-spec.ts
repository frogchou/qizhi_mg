import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, chown, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, expect, it, vi } from 'vitest';
import { configuredWorkerUid, SystemdSupervisor } from '../../apps/node-manager/src/supervisor/systemd.supervisor';
import { workspaceMounts } from '../../apps/node-manager/src/supervisor/workspace-mounts';

afterEach(() => vi.unstubAllEnvs());
const worker = process.env.MG_NODE_WORKER_USER || process.env.SUDO_USER;
const systemd = process.platform === 'linux' && process.getuid?.() === 0 && existsSync('/run/systemd/system') && worker && worker !== 'root';

it.skipIf(!systemd)('runs ordinary and stored Feishu jobs with the same OS login while protecting staged and other owners’ files', async () => {
  const uid = configuredWorkerUid(worker)!;
  const gid = Number(execFileSync('/usr/bin/id', ['-g','--',uid], {encoding:'utf8'}).trim());
  const home = execFileSync('getent', ['passwd',uid], {encoding:'utf8'}).split(':')[5];
  const root = await mkdtemp(join(tmpdir(),'shared-worker-'));
  const workspaces = join(root,'workspaces'), runtime = join(root,'runtime'), uploads = join(root,'uploads');
  vi.stubEnv('MG_WORKSPACE_ROOT',workspaces); vi.stubEnv('MG_INSTANCE_RUNTIME_ROOT',runtime);
  const order = join(workspaces,'.feishu-orders',randomUUID());
  const neighbor = join(workspaces,'.feishu-orders',randomUUID(),'other.txt');
  const snapshot = join(order,'shared-snapshot','approved.txt'), staged = join(uploads,'staged.txt');
  const desktop = join(workspaces,randomUUID(),'nodes','analysis','report.txt');
  const notes = join(workspaces,'transactions',randomUUID(),'notes.txt');
  const siblingNode = join(order,'nodes','previous','output.txt');
  const defaultStore = join(root,'knowledge-systems.json'), extraStore=join(root,'custom-store.json');
  vi.stubEnv('MG_KNOWLEDGE_FILE',extraStore);
  const supervisor = new SystemdSupervisor(undefined,uid);
  try {
    await chmod(root,0o755);
    for (const path of [dirname(snapshot),dirname(neighbor),dirname(desktop),dirname(notes),dirname(siblingNode),runtime,uploads]) await mkdir(path,{recursive:true});
    for (const file of [desktop,notes,siblingNode,defaultStore,extraStore]) await writeFile(file,'fixture');
    await Promise.all([writeFile(snapshot,'approved'),writeFile(neighbor,'other'),writeFile(staged,'upload')]);
    await chown(snapshot,Number(uid),gid);
    const transaction = join(workspaces,'transactions',randomUUID());
    const transactionIndex = join(transaction,'memory','transaction.json');
    await mkdir(dirname(transactionIndex),{recursive:true}); await writeFile(transactionIndex,'transaction');
    const personal = join(transaction,'tasks',randomUUID());
    for (const task of [join(workspaces,randomUUID()),order,personal,join(transaction,'tasks',randomUUID())]) {
      const instance=randomUUID(), node=join(task,'revisions','1','nodes','film'), env=join(runtime,instance+'.env');
      await mkdir(node,{recursive:true}); await chown(node,Number(uid),gid); await writeFile(env,'');
      const taskFile=join(task,'task.json'), stateFile=join(task,'state.json');
      await writeFile(taskFile,JSON.stringify({id:task})); await writeFile(stateFile,'state');
      const script = `const fs=require('fs');const [snapshot,neighbor,staged,lease,desktop,notes,siblingNode,defaultStore,extraStore,taskFile,stateFile,txIndex]=process.argv.slice(1);
        const readable=p=>{try{fs.readFileSync(p);return true}catch{return false}};
        const visible=readable(snapshot);
        const result={home:process.env.HOME,uid:process.getuid(),cwd:process.cwd(),task:JSON.parse(fs.readFileSync(taskFile)).id,
          state:fs.readFileSync(stateFile,'utf8'),transaction:readable(txIndex),sibling:readable(neighbor)||readable(siblingNode),
          desktop:readable(desktop),notes:readable(notes),credentials:readable(defaultStore)||readable(extraStore),
          staging:readable(staged)||readable(lease),shared:visible?fs.readFileSync(snapshot,'utf8'):null};
        if(visible){try{fs.writeFileSync(snapshot,'changed')}catch{}}
        fs.writeFileSync('result.json',JSON.stringify(result));`;
      try {
        await supervisor.start({instanceId:instance,workingDirectory:node,personalArchive:task===personal,environmentFile:env,command:[process.execPath,'-e',script,snapshot,neighbor,staged,env,desktop,notes,siblingNode,defaultStore,extraStore,taskFile,stateFile,transactionIndex]});
        const result=join(node,'result.json');
        for (let i=0;i<100 && !existsSync(result);i++) await delay(100);
        expect(JSON.parse(await readFile(result,'utf8'))).toEqual({home,uid:Number(uid),cwd:node,task,state:'state',transaction:task===personal,sibling:false,desktop:false,notes:false,credentials:false,staging:false,shared:task===order?'approved':null});
        expect(await readFile(snapshot,'utf8')).toBe('approved');
      } finally {await supervisor.stop(instance);}
    }
  } finally {await rm(root,{recursive:true,force:true});}
},30_000);

it.skipIf(process.platform!=='linux')('requires an explicit personal grant to mount raw memory and result directories',async()=>{
  const root=await mkdtemp(join(tmpdir(),'workspace-archive-'));
  vi.stubEnv('MG_WORKSPACE_ROOT',root);
  const transaction=join(root,'transactions',randomUUID());
  const node=join(transaction,'tasks',randomUUID(),'nodes','research');
  try {
    for(const dir of [node,join(transaction,'memory'),join(transaction,'results')]) await mkdir(dir,{recursive:true});
    const shared=await workspaceMounts(node,'1001');
    const personal=await workspaceMounts(node,'1001',true);
    for(const dir of ['memory','results']){
      const mount='--property=BindReadOnlyPaths="'+join(transaction,dir)+'"';
      expect(shared).not.toContain(mount);
      expect(personal).toContain(mount);
    }
  } finally {await rm(root,{recursive:true,force:true});}
});

it.skipIf(process.platform !== 'linux')('mounts the same order metadata, approved materials and writable node for ordinary and legacy paths',async()=>{
  const root=await mkdtemp(join(tmpdir(),'channel-layout-'));
  vi.stubEnv('MG_WORKSPACE_ROOT',root);
  try {
    for (const base of [root,join(root,'.feishu-orders'),join(root,'transactions',randomUUID(),'tasks')]) {
      const task=join(base,randomUUID()), node=join(task,'nodes','research');
      await mkdir(node,{recursive:true});
      await writeFile(join(task,'task.json'),'{}');
      const args=await workspaceMounts(node,'1001');
      expect(args).toContain('--property=BindReadOnlyPaths="'+join(task,'task.json').replace(/\\/g,'\\\\')+'"');
      expect(args).toContain('--property=BindPaths="'+node.replace(/\\/g,'\\\\')+'"');
    }
  } finally {await rm(root,{recursive:true,force:true});}
});

it('requires a valid per-order node directory and ordinary worker for stored personal orders', async () => {
  const root=await realpath(await mkdtemp(join(tmpdir(),'shared-path-')));
  vi.stubEnv('MG_WORKSPACE_ROOT',root);
  const orders=join(root,'.feishu-orders');
  try {
    const node=join(orders,randomUUID(),'nodes','film');
    await mkdir(node,{recursive:true});
    await expect(workspaceMounts(node,'0')).rejects.toThrow(/非 root/);
    if (process.platform==='linux') {
      await symlink(root,join(dirname(dirname(node)),'shared-snapshot'));
      await expect(workspaceMounts(node,'1001')).rejects.toThrow(/快照目录/);
    }
    await expect(workspaceMounts(orders,'1001')).rejects.toThrow(/工作目录/);
    await expect(workspaceMounts(join(orders,'bad','nodes','film'),'1001')).rejects.toThrow(/工作目录/);
  } finally {await rm(root,{recursive:true,force:true});}
});
