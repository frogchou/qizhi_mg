import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {existsSync} from 'node:fs';
import {chmod,chown,mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {afterEach,expect,it,vi} from 'vitest';
import {SystemdSupervisor,configuredWorkerUid} from '../../apps/node-manager/src/supervisor/systemd.supervisor';

afterEach(()=>vi.unstubAllEnvs());
const worker = process.env.MG_NODE_ISOLATION_TEST_USER || process.env.MG_NODE_WORKER_USER || process.env.SUDO_USER;
const systemd = process.platform==='linux' && process.getuid?.()===0 && existsSync('/run/systemd/system') && worker && worker!=='root';

it.skipIf(!systemd)('launches the OS worker with only its own order, a read-only snapshot and no sibling workspaces',async()=>{
  const uid = configuredWorkerUid(worker)!;
  const gid = Number(execFileSync('/usr/bin/id',['-g','--',uid],{encoding:'utf8'}));
  const home = execFileSync('getent',['passwd',uid],{encoding:'utf8'}).split(':')[5]!;
  const root = await mkdtemp(join(tmpdir(),'feishu-node-'));
  const workspaces = join(root,'workspaces'),runtime = join(root,'runtime');
  vi.stubEnv('MG_WORKSPACE_ROOT',workspaces);
  vi.stubEnv('MG_INSTANCE_RUNTIME_ROOT',runtime);
  const id = randomUUID(), instance = randomUUID(), sibling = randomUUID();
  const task = join(workspaces,'.feishu-orders',id),node = join(task,'nodes','read-material');
  const snapshot = join(task,'shared-snapshot','approved.txt'), neighbor = join(workspaces,'.feishu-orders',sibling,'private.txt');
  const personal = join(workspaces,'transactions','other-group','notes.txt');
  const siblingNode = join(task,'nodes','another-attempt');
  const repo = resolve(__dirname,'../..'), pkg = join(repo,'agents','longform-writer-v1');
  const env = join(runtime,instance+'.env');
  const codex = join(root,'existing-codex'), previous = join(codex,'generated_images',sibling,'original.png');
  const sessions = join(codex,'sessions','old.jsonl'), history = join(codex,'history.jsonl');
  const homeSecret = join(home,'.feishu-private-fixture-'+instance), privateConfig = join(root,'control-plane.env');
  const rawImage = join(home,'.codex','generated_images',instance,'original.png');
  const privateHistory = join(home,'.codex','history.jsonl');
  vi.stubEnv('MG_NODE_CODEX_HOME',codex);
  const read = (path:string) => JSON.stringify(path);
  const check = `const fs=require('node:fs');
    const deny=(action)=>{try{action();return false}catch{return true}};
    const codex=process.env.CODEX_HOME;
    fs.mkdirSync(require('node:path').dirname(${read(rawImage)}),{recursive:true});
    fs.writeFileSync(${read(rawImage)},'new order image');
    fs.writeFileSync(${read(privateHistory)},'new order conversation');
    const result={content:fs.readFileSync(${read(snapshot)},'utf8'),sibling:deny(()=>fs.readFileSync(${read(neighbor)})),
      otherGroup:deny(()=>fs.readFileSync(${read(personal)})),immutable:deny(()=>fs.writeFileSync(${read(snapshot)},'bad')),
      hostPrivate:[${[previous,sessions,history,homeSecret,privateConfig,join(siblingNode,'envelope.json')].map(read).join(',')}].every(file=>deny(()=>fs.readFileSync(file))),
      package:fs.readFileSync(${read(join(pkg,'agent.yaml'))},'utf8').includes('agentId: longform-writer'),
      ownImage:fs.readFileSync(${read(rawImage)},'utf8'),auth:fs.readFileSync(codex+'/auth.json','utf8'),
      authReadOnly:deny(()=>fs.writeFileSync(codex+'/auth.json','changed')),config:fs.readFileSync(codex+'/config.toml','utf8'),
      runtime:deny(()=>fs.readFileSync(${read(env)})),uid:process.getuid(),pidOne:fs.readFileSync('/proc/1/comm','utf8').trim()};
    fs.writeFileSync('result.json',JSON.stringify(result));`;
  const supervisor = new SystemdSupervisor(undefined,uid);
  try {
    await chmod(root,0o755);
    for (const dir of [runtime,node,siblingNode,join(task,'shared-snapshot'),join(workspaces,'.feishu-orders',sibling),join(workspaces,'transactions','other-group'),
      join(codex,'generated_images',sibling),join(codex,'sessions')])
      await mkdir(dir,{recursive:true,mode:0o755});
    await Promise.all([writeFile(snapshot,'approved'),writeFile(neighbor,'sibling'),writeFile(personal,'private'),writeFile(env,''),
      writeFile(previous,'prior image'),writeFile(sessions,'prior conversation'),writeFile(history,'prior history'),writeFile(homeSecret,'manager secret'),
      writeFile(join(siblingNode,'envelope.json'),'other node lease'),
      writeFile(privateConfig,'SERVICE_SECRET=private'),writeFile(join(codex,'auth.json'),'fixture login',{mode:0o644}),
      writeFile(join(codex,'config.toml'),'model = "fixture-model"\n[mcp_servers.server]\nargs = ["fixture-secret"]\n',{mode:0o644})]);
    await chown(node,Number(uid),gid);
    await chown(snapshot,Number(uid),gid);
    // All fixture inputs are world-readable on the host. Only the mount namespace can hide them.
    await supervisor.start({instanceId:instance,isolatedTaskId:id,workingDirectory:node,environmentFile:env,packagePath:pkg,
      command:[join(repo,'node_modules','.bin','tsx'),'-e',check]});
    const result = join(node,'result.json');
    for(let i=0;i<100 && !existsSync(result);i++) await delay(100);
    const observed = JSON.parse(await readFile(result,'utf8'));
    expect(observed).toMatchObject({content:'approved',sibling:true,otherGroup:true,immutable:true,runtime:true,uid:Number(uid),
      package:true,hostPrivate:true,ownImage:'new order image',auth:'fixture login',authReadOnly:true,config:'model = "fixture-model"\n'});
    expect(existsSync(rawImage)).toBe(false);
    expect(observed.pidOne).not.toMatch(/systemd$/);
  } finally {
    await supervisor.stop(instance).catch(()=>undefined);
    await rm(homeSecret,{force:true});
    await rm(root,{recursive:true,force:true});
  }
},20000);

it('refuses an isolated job with no configured unprivileged execution identity',async()=>{
  const run=vi.fn();
  const supervisor = new SystemdSupervisor({run},'0');
  await expect(supervisor.start({instanceId:'safe-id',isolatedTaskId:randomUUID(),workingDirectory:'/tmp/no-job',
    environmentFile:'/tmp/no-job.env',command:['true']})).rejects.toThrow(/非 root/);
  expect(run).not.toHaveBeenCalled();
});
