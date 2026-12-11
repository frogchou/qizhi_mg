import { access, lstat, realpath, rename, writeFile } from 'node:fs/promises';
import { constants, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { InstanceLaunchSpec } from './supervisor.js';

const workspaces = () => resolve(process.env.MG_WORKSPACE_ROOT || '/home/middleground/data/workspaces');
const privateRoot = () => join(workspaces(),'.feishu-orders');
const runtimeRoot = () => resolve(process.env.MG_INSTANCE_RUNTIME_ROOT || '/home/middleground/data/runtime/instances');
const within = (parent:string,path:string) => {
  const delta = relative(parent,path);
  return !!delta && delta!=='..' && !delta.startsWith('..'+sep) && !isAbsolute(delta);
};

// Quote an item in systemd's path list without allowing separators, control characters or specifiers.
function mountPath(path:string) {
  if (!isAbsolute(path) || /[:\x00-\x1f\x7f]/.test(path)) throw new Error('无法安全装载此路径。');
  return '"'+path.replace(/\\/g,'\\\\').replace(/"/g,'\\"').replace(/%/g,'%%')+'"';
}
export function legacyWorkspaceMask(spec?: InstanceLaunchSpec) {
  if (spec && within(privateRoot(),resolve(spec.workingDirectory))) throw new Error('私有工单缺少隔离标识。');
  return '--property=InaccessiblePaths='+[privateRoot(),runtimeRoot(),join(dirname(workspaces()),'uploads')].map(path=>'-'+mountPath(path)).join(' ');
}

export type PrivateIdentity = {uid:string;gid:string};
const repo = resolve(__dirname,'../../../..');
const loginTool = join(__dirname,'worker-login.cjs');
// A synthetic root exposes executable OS components and public resolver/CA configuration.
// In particular it contains no host home, service EnvironmentFiles, Docker endpoints or other task data.
const osPaths = ['/bin','/sbin','/lib','/lib64','/usr/bin','/usr/sbin','/usr/lib','/usr/lib64','/usr/libexec','/usr/share',
  '/usr/local/bin','/usr/local/lib','/usr/local/share','/etc/passwd','/etc/group','/etc/nsswitch.conf','/etc/gai.conf',
  '/etc/resolv.conf','/etc/hosts','/etc/host.conf','/etc/services','/etc/protocols','/etc/ld.so.cache','/etc/localtime',
  '/etc/ssl/certs','/etc/fonts','/etc/alternatives'];

function asWorker(identity:PrivateIdentity,program:string,args:string[]) {
  try {
    return execFileSync('/usr/bin/setpriv',['--reuid='+identity.uid,'--regid='+identity.gid,'--clear-groups','--',program,...args],{
      env:{PATH:'/usr/local/bin:/usr/bin:/bin',LANG:'C.UTF-8'},cwd:'/',encoding:'utf8',stdio:['ignore','pipe','ignore'],timeout:10000,
    });
  } catch { throw new Error('无法载入飞书节点运行账号的登录或模型配置。'); }
}

function bind(source:string,target=source) {
  return '--property=BindReadOnlyPaths='+mountPath(source)+(source===target?'':':'+mountPath(target));
}

// A profile may define MCP tokens, unrelated agents or per-project instructions. Copy only scalar model settings.
const modelConfig = `import json, sys, tomllib
from urllib.parse import urlparse
with open(sys.argv[1], 'rb') as f: cfg=tomllib.load(f)
def line(key,value):
    if isinstance(value,(str,bool)) and len(str(value))<512: print(key+' = '+json.dumps(value,ensure_ascii=False))
for k in ('model','model_reasoning_effort','model_provider','model_verbosity'): line(k,cfg.get(k))
p=cfg.get('model_provider')
providers=cfg.get('model_providers',{})
v=providers.get(p) if isinstance(p,str) and isinstance(providers,dict) else None
if isinstance(v,dict):
    print('[model_providers.'+json.dumps(p)+']')
    for k in ('name','wire_api','requires_openai_auth'): line(k,v.get(k))
    url=v.get('base_url')
    if isinstance(url,str):
        u=urlparse(url)
        if u.scheme in ('https','http') and u.hostname and not (u.username or u.password or u.query or u.fragment): line('base_url',url)
`;

async function loginMounts(identity:PrivateIdentity) {
  const login = JSON.parse(asWorker(identity,process.execPath,[loginTool,'--feishu-login-paths'])) as {home:string;codexHome:string;executable:string|null};
  if (!isAbsolute(login.home) || dirname(login.home)===login.home || await realpath(login.home)!==login.home) throw new Error('飞书节点的系统账号主目录无效。');
  const source = process.env.MG_NODE_CODEX_HOME || login.codexHome;
  if (!isAbsolute(source) || dirname(source)===source) throw new Error('飞书节点的 Codex 登录目录无效。');
  const target = join(login.home,'.codex');
  const privateMount = (path:string) => '--property=TemporaryFileSystem='+mountPath(path)+':rw,mode=0700,uid='+identity.uid+',gid='+identity.gid;
  const options = [privateMount(login.home),privateMount(target)];
  for (const name of ['auth.json','config.toml','skills/.system/imagegen']) {
    const path = join(source,name);
    if (!existsSync(path)) continue;
    const stat = await lstat(path);
    if (await realpath(path)!==path || (name.startsWith('skills/') ? !stat.isDirectory() : !stat.isFile() || stat.nlink!==1))
      throw new Error('Codex 登录或运行依赖路径无效。');
    if (name==='config.toml') {
      const filtered=asWorker(identity,'/usr/bin/python3',['-I','-c',modelConfig,path]);
      if (!filtered) continue;
      const file = join(runtimeRoot(),'model-'+createHash('sha256').update(filtered).digest('hex')+'.toml');
      const tmp = file+'.'+randomUUID();
      await writeFile(tmp,filtered,{flag:'wx',mode:0o444});
      await rename(tmp,file);
      options.push(bind(file,join(target,name)));
    } else options.push(bind(path,join(target,name)));
  }
  const executable = login.executable;
  if (executable) {
    const pkg = executable.match(/^(.+\/node_modules\/@openai)\/codex\/bin\/codex\.js$/)?.[1];
    if (pkg) {
      for(const name of ['codex','codex-linux-x64','codex-linux-arm64']){
        const path=join(pkg,name);
        if(existsSync(path))options.push(bind(path));
      }
    } else options.push(bind(executable));
  }
  return {options,executable:executable??''};
}

/** Construct the node's filesystem entirely from its approved package, private task and login dependencies. */
export async function feishuWorkspaceView(spec:InstanceLaunchSpec,identity:PrivateIdentity) {
  if (process.platform!=='linux') throw new Error('飞书工单执行需要支持文件系统隔离的 Linux 节点。');
  if (!spec.isolatedTaskId || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(spec.isolatedTaskId))
    throw new Error('飞书工单隔离标识无效。');
  const task = join(privateRoot(),spec.isolatedTaskId);
  const node = resolve(spec.workingDirectory);
  const data = dirname(workspaces());
  if (dirname(data)===data || !/^(?:revisions\/[1-9]\d*\/)?nodes\/[^/]+$/.test(relative(task,node)) ||
      await realpath(node)!==node || await realpath(task)!==task) throw new Error('节点工作目录与本工单范围不符。');
  const runtime = runtimeRoot();
  if (resolve(spec.environmentFile)!==join(runtime,spec.instanceId+'.env')) throw new Error('本次租约的环境文件无效。');
  if (await realpath(runtime)!==runtime) throw new Error('飞书节点的租约目录无效。');
  const login = await loginMounts(identity);
  const snapshot=join(task,'shared-snapshot');
  if(existsSync(snapshot) && (await realpath(snapshot)!==snapshot || !(await lstat(snapshot)).isDirectory()))
    throw new Error('共享快照目录不属于当前工单。');
  const options = [
    '--property=TemporaryFileSystem=/:ro','--property=MountAPIVFS=yes',
    ...osPaths.filter(existsSync).map(path=>bind(path)),
    ...[loginTool,process.execPath,join(repo,'packages'),join(repo,'node_modules'),join(repo,'package.json'),
      join(repo,'tsconfig.json'),join(repo,'tsconfig.base.json')].map(path=>bind(path)),
    ...login.options, ...(existsSync(snapshot)?[bind(snapshot)]:[]),
    '--property=BindPaths='+mountPath(node),
    '--property=TemporaryFileSystem=/run:ro','--property=PrivateIPC=yes','--property=KeyringMode=private',
    '--property=PrivateTmp=yes','--property=PrivateDevices=yes','--property=ProtectSystem=strict',
    '--property=ProtectControlGroups=yes','--property=ProtectKernelTunables=yes','--property=ProtectKernelModules=yes',
    '--property=CapabilityBoundingSet=CAP_SYS_ADMIN CAP_SETUID CAP_SETGID CAP_SETPCAP','--property=UMask=0077',
  ];
  if (spec.packagePath) {
    const pkg = await realpath(spec.packagePath);
    if (pkg!==resolve(spec.packagePath) || within(workspaces(),pkg) || pkg===workspaces() || dirname(pkg)===pkg) throw new Error('智能体依赖包位置无效。');
    options.push(bind(pkg));
  }
  await Promise.all(['/usr/bin/unshare','/usr/bin/setpriv'].map(path=>access(path,constants.X_OK)));
  return {options,executable:login.executable};
}
