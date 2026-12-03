import { spawn, type SpawnOptionsWithStdioTuple } from 'node:child_process';
import { lstat, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { TaskRpc } from './native-task-rpc.js';
import { checkSignal, TaskFault, wire } from './native-task-types.js';
import { currentNodeNetworkPolicy, launchWithNodeNetwork } from './node-network.js';

export const taskCwd = '/work', taskHome = '/private', permissionProfile = 'middleground-task';
// Protect enterprise resource grants and keep independent model threads inside the platform's delegation path.
// Ordinary native tools, including the code-mode tool host, retain their provider defaults.
export const disabledFeatures = ['apps','plugins','remote_plugin','hooks','skill_mcp_dependency_install','memories','multi_agent'];

export function nativeNetworkMode(): 'proxy' | 'direct' {
  const value=process.env.MG_NATIVE_NETWORK_MODE ?? 'proxy';
  // The runtime's direct transport is shared by both explicit host and legacy direct policies.
  if (value === 'host') return 'direct';
  if (value === 'proxy' && (process.env.MG_NATIVE_NETWORK_NAMESPACE?.trim() || process.env.MG_NATIVE_ALLOWED_DESTINATIONS?.trim())) {
    throw new TaskFault('命名执行网络需要 direct，IP/CIDR 目标清单可用于 host 或 direct。');
  }
  if (value==='proxy' || value==='direct') return value;
  throw new TaskFault('节点 MG_NATIVE_NETWORK_MODE 需要选择 proxy、direct 或 host。');
}

export function nativeWebSearch() {
  const mode = process.env.MG_NATIVE_WEB_SEARCH ?? 'live';
  if (!['cached','live','disabled'].includes(mode)) throw new TaskFault('节点 MG_NATIVE_WEB_SEARCH 需要选择 cached、live 或 disabled。');
  return mode;
}
async function installation() {
  if (process.platform !== 'linux') throw new TaskFault('原生任务需要支持 Linux 命名空间和 Codex 文件权限配置的节点。');
  let candidates: string[] = [];
  if (process.env.MG_NATIVE_CODEX_VENDOR) {
    if (!isAbsolute(process.env.MG_NATIVE_CODEX_VENDOR)) throw new TaskFault('节点 Codex 安装目录需要绝对路径。');
    candidates = [process.env.MG_NATIVE_CODEX_VENDOR];
  } else {
    const arch = process.arch === 'x64' ? 'x86_64' : process.arch === 'arm64' ? 'aarch64' : '';
    const pkg = 'codex-linux-'+process.arch, triple = arch+'-unknown-linux-musl';
    for (const dir of (process.env.PATH ?? '').split(delimiter).filter(isAbsolute)) {
      const binary = await realpath(join(dir,'codex')).catch(() => '');
      if (!binary) continue;
      const root = dirname(dirname(binary));
      candidates.push(root,join(root,'node_modules','@openai',pkg,'vendor',triple),join(root,'..',pkg,'vendor',triple));
    }
  }
  for (const candidate of candidates) {
    const vendor = await realpath(candidate).catch(() => '');
    if (!vendor) continue;
    const files = ['bin/codex','bin/codex-code-mode-host','codex-resources/bwrap'];
    if ((await Promise.all(files.map(f => stat(join(vendor,f)).then(s => s.isFile() && (s.mode & 0o111) !== 0).catch(() => false)))).every(Boolean))
      return vendor;
  }
  throw new TaskFault('节点找不到含 Codex、code-mode-host 和 bubblewrap 的 Linux 安装。');
}
function flags(options: string[]) { return options.flatMap(value => ['-c',value]); }
async function taskResolver(direct: boolean, namespace?: string) {
  if (namespace) {
    const handle = await lstat('/run/netns/' + namespace).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'EACCES') {
        throw new TaskFault('运行节点无法打开已配置的命名执行网络 ' + namespace + '，请核对 /run/netns。');
      }
      throw error;
    });
    if (!handle.isFile()) throw new TaskFault('运行节点的命名执行网络需要使用 /run/netns 下的网络命名空间挂载点。');
    const path = '/etc/netns/' + namespace + '/resolv.conf';
    try {
      if (!(await stat(path)).isFile()) throw new TaskFault('命名执行网络的 resolv.conf 需要为普通文件。');
      return await realpath(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  const resolver = await realpath('/etc/resolv.conf');
  // A host-local systemd-resolved stub is unavailable inside a separate execution network.
  return direct && resolver === '/run/systemd/resolve/stub-resolv.conf'
    ? realpath('/run/systemd/resolve/resolv.conf') : resolver;
}
export async function launchTask(work: string, home: string, allowImage: boolean, search: string, networkMode: ReturnType<typeof nativeNetworkMode>, signal?: AbortSignal) {
  checkSignal(signal);
  const policy = networkMode === 'direct' ? currentNodeNetworkPolicy() : undefined;
  const vendor = await installation();
  const resolverFile = await taskResolver(networkMode === 'direct', policy?.namespace);
  const args = [
    // Inner Codex needs to create a second namespace. Its setup capabilities exist only inside this new user
    // namespace. The command/exec preflight below checks that the actual tool process has zero capabilities.
    '--unshare-all','--share-net','--uid','0','--gid','0','--new-session','--die-with-parent','--clearenv',
    '--setenv','HOME','/home/task','--setenv','CODEX_HOME',taskHome,'--setenv','SHELL','/bin/bash',
    '--setenv','PATH','/opt/codex/bin:/opt/codex/codex-path:/opt/codex/codex-resources:/usr/local/bin:/usr/bin:/bin',
    '--setenv','LANG','C.UTF-8','--setenv','TMPDIR','/tmp',
    '--ro-bind','/usr/bin','/usr/bin','--ro-bind','/usr/lib','/usr/lib','--ro-bind-try','/usr/lib64','/usr/lib64',
    '--symlink','usr/bin','/bin','--symlink','usr/lib','/lib','--symlink','usr/lib64','/lib64',
    '--ro-bind',vendor,'/opt/codex','--ro-bind',await realpath(process.execPath),'/usr/local/bin/node',
    '--ro-bind',resolverFile,'/etc/resolv.conf',
  ];
  for (const path of ['/etc/ssl/certs','/etc/fonts','/usr/share/fonts','/usr/share/fontconfig',
    '/usr/share/ca-certificates','/usr/share/mime','/usr/share/zoneinfo','/usr/share/locale','/usr/share/git-core']) args.push('--ro-bind-try',path,path);
  args.push('--proc','/proc','--dev','/dev','--tmpfs','/tmp','--dir','/home/task','--bind',home,taskHome,'--bind',work,taskCwd,
    '--ro-bind',join(work,'inputs'),taskCwd+'/inputs','--ro-bind',join(work,'.agents'),taskCwd+'/.agents','--chdir',taskCwd);
  const fs = [ '":minimal"="read"', '"/work"="write"', '"/work/inputs"="read"', '"/work/.agents"="read"',
    '"/private/skills/.system"="read"', '"/opt/codex"="read"', '"/usr/local/bin/node"="read"', '"/tmp"="write"' ];
  if (networkMode==='direct') {
    // OpenSSH looks up the task UID with getpwuid(). Bind only this disposable identity.
    const passwd=join(dirname(work),'passwd');
    await writeFile(passwd,'task:x:0:0:Task:/home/task:/bin/bash\n',{flag:'wx',mode:0o444});
    args.push('--ro-bind',passwd,'/etc/passwd');
    fs.push('"/etc/passwd"="read"');
  }
  if (allowImage) fs.push('"/private/generated_images"="read"');
  else fs.push('"/private/skills/.system/imagegen"="deny"');
  const config = ['default_permissions="'+permissionProfile+'"','permissions.'+permissionProfile+'.filesystem={'+fs.join(',')+'}',
    'features.network_proxy='+String(networkMode==='proxy'),
    'permissions.'+permissionProfile+'.network='+(networkMode==='proxy'
      ? '{enabled=true,mode="full",domains={"*"="allow"},allow_local_binding=false,allow_upstream_proxy=false}' : '{enabled=true}'),
    'approval_policy="never"','cli_auth_credentials_store="ephemeral"',
    'web_search='+JSON.stringify(search),'project_doc_max_bytes=0','notify=[]','skills.include_instructions=true',
    ...disabledFeatures.map(f => 'features.'+f+'=false')];
  if (!allowImage) config.push('features.image_generation=false',
    'skills.config=[{path="/private/skills/.system/imagegen/SKILL.md",enabled=false}]');
  const model = process.env.MG_NATIVE_CODEX_MODEL;
  if (model) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/.test(model)) throw new TaskFault('节点设置的 Codex 模型名无效。');
    config.push('model='+JSON.stringify(model));
  }
  checkSignal(signal);
  const command=join(vendor,'codex-resources','bwrap');
  const argv=[...args,'/opt/codex/bin/codex',...flags(config),'app-server'];
  const options:SpawnOptionsWithStdioTuple<'pipe','pipe','ignore'>={cwd:work, env:{},stdio:['pipe','pipe','ignore'],detached:true};
  const child = policy ? launchWithNodeNetwork(command,argv,options,policy) : spawn(command,argv,options);
  return new TaskRpc(child,signal);
}

/** Fixed local check, run by the same native command service/profile as model-issued commands. No model turn. */
export const isolationCheck = (networkMode:ReturnType<typeof nativeNetworkMode>) => [
  'import ctypes, os', 'c = ctypes.CDLL(None)', 'h = (ctypes.c_uint32 * 2)(0x20080522, 0)',
  'd = (ctypes.c_uint32 * 6)()', 'assert c.capget(ctypes.byref(h), ctypes.byref(d)) == 0 and not any(d)',
  'assert c.prctl(39, 0, 0, 0, 0) == 1', // PR_GET_NO_NEW_PRIVS
  'assert all(not os.path.exists(p) for p in ("/private/scope-sentinel", "/private/auth.json", "/root", "/home/middleground", "/proc/1", "/run/docker.sock"))',
  'assert os.path.isdir("/work/inputs") and os.path.isdir("/work/outputs")',
  'import tempfile', 'with tempfile.TemporaryFile(dir="/work/outputs") as f: f.write(b"test")',
  'try:', ' with tempfile.TemporaryFile(dir="/work/inputs"): pass',
  'except OSError: pass', 'else: raise AssertionError("input is writable")',
  'from urllib.request import getproxies',
  ...(networkMode==='proxy' ? ['assert getproxies().get("https"), "HTTPS proxy missing"'] : [
    'assert not any(getproxies().get(k) for k in ("http","https","all")), "Unexpected proxy configured for direct connections"',
    'import pwd', 'identity = pwd.getpwuid(os.getuid())',
    'assert identity.pw_name == "task" and identity.pw_dir == "/home/task", "Task identity missing"',
  ]),
  'print("task-scope-ok")',
].join('\n');

type Account = {accessToken:string; chatgptAccountId:string};
function accountHome() { return resolve(process.env.CODEX_HOME || join(homedir(),'.codex')); }
export async function readTaskAccount(): Promise<Account> {
  try {
    const path = join(accountHome(),'auth.json');
    if ((await stat(path)).size > 128*1024) throw new Error();
    const auth = JSON.parse(await readFile(path,'utf8')), tokens = wire(auth.tokens);
    if ((auth.auth_mode != null && auth.auth_mode !== 'chatgpt') || auth.OPENAI_API_KEY || typeof tokens.access_token !== 'string' || !tokens.access_token ||
      typeof tokens.account_id !== 'string' || !tokens.account_id) throw new Error();
    return {accessToken:tokens.access_token, chatgptAccountId:tokens.account_id};
  } catch { throw new TaskFault('节点需要已登录的 Codex ChatGPT 文件凭据。'); }
}
const refreshes = new Map<string, Promise<Account>>();
/** Only this fixed, trusted control RPC may refresh the canonical login. No task prompt, tool, or workspace enters it. */
export async function refreshTaskAccount(previous: Account): Promise<Account> {
  const latest = await readTaskAccount();
  if (latest.chatgptAccountId !== previous.chatgptAccountId) throw new TaskFault('执行中节点登录账号已变更。');
  if (latest.accessToken !== previous.accessToken) return latest;
  const home = accountHome(), existing = refreshes.get(home);
  if (existing) return existing;
  const refresh = async () => {
    const vendor = await installation();
    const child = spawn(join(vendor,'bin','codex'), [...flags(['features.apps=false','features.plugins=false','features.remote_plugin=false','features.hooks=false','features.memories=false']),'app-server'],{
      cwd: home,env:{HOME:homedir(),CODEX_HOME:home,PATH:'/usr/bin:/bin',LANG:'C.UTF-8'},stdio:['pipe','pipe','ignore'],detached:true,
    });
    const control = new TaskRpc(child);
    try {
      await control.initialize();
      await control.call('account/read',{refreshToken:true});
      const account = await readTaskAccount();
      if (account.chatgptAccountId !== previous.chatgptAccountId) throw new TaskFault('节点登录账号与本次原生任务不符。');
      return account;
    } finally { await control.close(); }
  };
  const operation = refresh().finally(() => refreshes.delete(home));
  refreshes.set(home,operation);
  return operation;
}
