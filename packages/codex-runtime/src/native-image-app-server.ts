import { execFile, spawn, type ChildProcessByStdio } from 'node:child_process';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { realpath } from 'node:fs/promises';
import type { Readable, Writable } from 'node:stream';
import { promisify } from 'node:util';
import { codexCommand, codexEnvironment } from './index.js';
import { ImageFault, nativeImageByteLimit, samePath } from './native-image-store.js';

type Wire = Record<string,unknown>;
export const record = (value:unknown):Wire =>
  value !== null && typeof value==='object' && !Array.isArray(value) ? value as Wire : {};
const exec = promisify(execFile);
const handshakeMs=30_000;
// Some CLI versions also put a base64 result in the image event. Parse bounded frames, then discard it.
const maxFrameBytes=2*nativeImageByteLimit+1024*1024;
const disabledFeatures=[
  'shell_tool','unified_exec','shell_snapshot','apps','plugins','remote_plugin','hooks','skill_mcp_dependency_install',
  // Codex uses its native tool host to dispatch imagegen. Shell and external tool grants are configured separately.
  'multi_agent','browser_use','browser_use_external','in_app_browser','computer_use',
  'tool_suggest','memories','view_image','artifact','enable_fanout','workspace_dependencies','remote_control',
];
export function checkCancellation(signal?:AbortSignal) {
  if(signal?.aborted) throw new ImageFault('原生图片任务已取消。');
}
/** Enumerate only config, without connecting to any inherited server. Empty TOML tables merge with inherited entries. */
async function launchArguments(command:string,prefix:string[],cwd:string,env:NodeJS.ProcessEnv,signal?:AbortSignal) {
  const overrides=[
    'project_doc_max_bytes=0','web_search="disabled"','notify=[]',
    'sandbox_mode="read-only"','approval_policy="never"',
    ...disabledFeatures.map(name=>'features.'+name+'=false'),
    'projects={'+JSON.stringify(cwd)+'={trust_level="untrusted"}}',
  ];
  const config=overrides.flatMap(override=>['-c',override]);
  let servers:unknown;
  try {
    const result=await exec(command,[...prefix,...config,'mcp','list','--json'],{cwd,env,signal,windowsHide:true,timeout:10_000,maxBuffer:2*1024*1024});
    servers=JSON.parse(result.stdout);
  } catch { checkCancellation(signal); throw new ImageFault('无法读取 Codex 的 MCP 配置，请检查本机 CLI 版本。'); }
  if(!Array.isArray(servers) || servers.length>512) throw new ImageFault('无法核对 Codex 的 MCP 范围。');
  for(const server of servers) {
    const name=record(server).name;
    if(typeof name!=='string' || !/^[A-Za-z0-9_-]{1,128}$/.test(name)) throw new ImageFault('无法核对 Codex 的 MCP 范围。');
    config.push('-c','mcp_servers.'+name+'.enabled=false');
  }
  return [...prefix,...config,'app-server'];
}

/** One local stdio connection. No protocol bodies or stderr are logged or forwarded. */
export class NativeImageAppServer {
  public observe?: (method:string,params:Wire)=>void;
  public interruptTarget?: {threadId:string;turnId:string};
  private id=0;
  private pieces:Buffer[]=[];
  private frameBytes=0;
  private rejected?:ImageFault;
  private rejectFailure!: (reason:ImageFault)=>void;
  private readonly failure=new Promise<never>((_,reject)=>{this.rejectFailure=reject;});
  private readonly closed:Promise<void>;
  private pending?: {id:number;method:string;resolve:(reply:Wire)=>void;reject:(error:Error)=>void};
  private readonly abort = () => this.fail(new ImageFault('原生图片任务已取消。'));

  public static async open(cwd:string,signal?:AbortSignal) {
    checkCancellation(signal);
    const {command,args:prefix}=codexCommand();
    const env=codexEnvironment();
    const args=await launchArguments(command,prefix,cwd,env,signal);
    checkCancellation(signal);
    const child=spawn(command,args,{cwd,env,stdio:['pipe','pipe','ignore'],windowsHide:true,detached:process.platform!=='win32'});
    return new NativeImageAppServer(child,signal);
  }
  private constructor(private readonly child:ChildProcessByStdio<Writable,Readable,null>,private readonly signal?:AbortSignal) {
    void this.failure.catch(()=>undefined);
    const disconnected=()=>this.fail(new ImageFault('Codex 图片会话在完成前断开。'));
    this.closed=new Promise(done=>child.once('close',()=>{disconnected();done();}));
    child.on('error',disconnected);
    child.stdin.on('error',disconnected);
    child.stdout.on('error',disconnected);
    child.stdout.on('end',disconnected);
    child.stdout.on('data',(chunk:Buffer)=>{
      if(this.rejected) return;
      try { this.receive(chunk); }
      catch(e) { this.fail(e instanceof ImageFault ? e : new ImageFault('Codex 图片会话返回了无法识别的协议记录。')); }
    });
    signal?.addEventListener('abort',this.abort,{once:true});
    if(signal?.aborted) this.abort();
  }
  private fail(error:ImageFault) {
    if(this.rejected) return;
    this.rejected=error;
    this.pieces=[];
    this.rejectFailure(error);
    this.pending?.reject(error);
  }
  private send(message:Wire) {
    this.child.stdin.write(JSON.stringify(message)+'\n');
  }
  private receive(chunk:Buffer) {
    let offset=0;
    while(offset<chunk.length && !this.rejected) {
      const newline=chunk.indexOf(10,offset);
      const piece=chunk.subarray(offset,newline<0 ? chunk.length : newline);
      this.frameBytes+=piece.length;
      if(this.frameBytes>maxFrameBytes) throw new ImageFault('Codex 图片协议记录超出读取上限。');
      this.pieces.push(piece);
      if(newline<0) return;
      const line=Buffer.concat(this.pieces,this.frameBytes).toString('utf8');
      this.pieces=[];
      this.frameBytes=0;
      offset=newline+1;
      if(line.trim()) this.message(record(JSON.parse(line)));
    }
  }
  private message(msg:Wire) {
    if(typeof msg.method==='string') {
      if(msg.id!==undefined) {
        if(!['number','string'].includes(typeof msg.id)) throw new ImageFault('Codex 图片会话请求编号无效。');
        const needsApproval=msg.method==='item/commandExecution/requestApproval' || msg.method==='item/fileChange/requestApproval';
        this.send(needsApproval ? {id:msg.id,result:{decision:'decline'}} : {id:msg.id,error:{code:-32601,message:'Unsupported in the native image session'}});
        throw new ImageFault('Codex 图片会话请求了未授权的工具或外部操作。');
      }
      this.observe?.(msg.method,record(msg.params));
      return;
    }
    if(!this.pending || msg.id!==this.pending.id) return;
    if(msg.error!=null || msg.result===null || typeof msg.result!=='object' || Array.isArray(msg.result)) {
      this.pending.reject(new ImageFault('Codex 图片协议调用失败（'+this.pending.method+'）。'));
    } else this.pending.resolve(record(msg.result));
  }
  public async call(method:string,params:Wire):Promise<Wire> {
    if(this.rejected) throw this.rejected;
    if(this.pending) throw new ImageFault('Codex 图片会话存在未完成的协议请求。');
    const id=++this.id;
    const timeout=setTimeout(()=>this.fail(new ImageFault('Codex 图片会话未确认协议请求（'+method+'）。')),handshakeMs);
    try {
      return await new Promise<Wire>((done,fail)=>{
        this.pending={id,method,resolve:done,reject:fail};
        this.send({id,method,params});
      });
    } finally { this.pending=undefined; clearTimeout(timeout); }
  }
  public waitFor<T>(promise:Promise<T>) { return Promise.race([promise,this.failure]); }
  public async discover(cwd:string) {
    const init=await this.call('initialize',{clientInfo:{name:'middleground_native_image',title:'原生图片任务',version:'1.0'}});
    this.send({method:'initialized'});
    const expectedHome=await realpath(resolve(process.env.CODEX_HOME || join(homedir(),'.codex')));
    if(typeof init.codexHome!=='string' || !isAbsolute(init.codexHome) || !samePath(await realpath(init.codexHome),expectedHome)) {
      throw new ImageFault('无法核对 Codex 原生图片存储目录。');
    }
    const config=record((await this.call('config/read',{cwd,includeLayers:false})).config);
    const features=record(config.features);
    if(config.web_search!=='disabled' || features.memories!==false || disabledFeatures.some(name=>features[name]===true) ||
      Object.values(record(config.mcp_servers)).some(server=>record(server).enabled!==false)) {
      throw new ImageFault('本机 Codex 无法隔离本次图片任务的工具。');
    }
    if(features.image_generation===false) throw new ImageFault('本机 Codex 已关闭原生图片生成。');
    let cursor:unknown=null;
    let nativeFeature=false;
    for(let page=0;page<16;page++) {
      const result=await this.call('experimentalFeature/list',{cursor,limit:128});
      if(!Array.isArray(result.data)) break;
      const image=result.data.map(record).find(feature=>feature.name==='image_generation');
      if(image) { nativeFeature=image.enabled===true; break; }
      if(typeof result.nextCursor!=='string' || !result.nextCursor || result.nextCursor===cursor) break;
      cursor=result.nextCursor;
    }
    if(!nativeFeature) throw new ImageFault('本机 Codex 版本或配置未提供已启用的原生图片生成功能。');
    const account=await this.call('account/read',{refreshToken:false});
    if(typeof record(account.account).type!=='string' && account.requiresOpenaiAuth!==false) throw new ImageFault('本机 Codex 尚未登录。');
    const {data}=await this.call('skills/list',{cwds:[cwd],forceReload:true});
    const entry=Array.isArray(data) && data.map(record).find(group=>typeof group.cwd==='string' && samePath(group.cwd,cwd));
    const skills=entry && Array.isArray(entry.skills) ? entry.skills.map(record) : [];
    const enabled=skills.filter(skill=>skill.scope==='system' && skill.name==='imagegen' && skill.enabled===true &&
      typeof skill.path==='string' && isAbsolute(skill.path));
    if(enabled.length!==1) throw new ImageFault('本机 Codex 缺少已启用的系统 imagegen 技能。');
    const path=enabled[0].path as string;
    const disabledSkills=skills.flatMap(skill=>typeof skill.path==='string' && skill.path!==path ? [{path:skill.path,enabled:false}] : []);
    return {home:expectedHome,path,disabledSkills};
  }
  private async waitForExit(ms:number) {
    let timer:NodeJS.Timeout|undefined;
    try { return await Promise.race([this.closed.then(()=>true),new Promise<boolean>(done=>{timer=setTimeout(()=>done(false),ms);})]); }
    finally { clearTimeout(timer); }
  }
  public async close() {
    this.signal?.removeEventListener('abort',this.abort);
    if(!this.child.stdin.destroyed && !this.child.stdin.writableEnded) {
      if(this.interruptTarget) this.send({id:++this.id,method:'turn/interrupt',params:this.interruptTarget});
      this.child.stdin.end();
    }
    if(await this.waitForExit(800)) return;
    const pid=this.child.pid;
    if(pid && process.platform==='win32') {
      const system=process.env.SystemRoot || process.env.WINDIR;
      if(system) await exec(join(system,'System32','taskkill.exe'),['/PID',String(pid),'/T','/F'],{windowsHide:true,timeout:2000}).catch(()=>undefined);
    } else if(pid) {
      try { process.kill(-pid,'SIGTERM'); } catch { /* Already exited. */ }
      if(await this.waitForExit(500)) return;
      try { process.kill(-pid,'SIGKILL'); } catch { /* Already exited. */ }
    }
    this.child.kill('SIGKILL');
    this.child.stdout.destroy();
    this.child.stdin.destroy();
    await this.waitForExit(500);
  }
}
