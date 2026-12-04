import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { hash } from './files.js';
import type { IsolatedTurn } from './types.js';

export const containerProgram = readFileSync(join(__dirname,'container.cjs'),'utf8');
const lfProgram=containerProgram.replace(/\r\n/g,'\n');
const programs=new Map([containerProgram,lfProgram,lfProgram.replace(/\n/g,'\r\n')].map(program=>[hash(program),program]));
export const installedWorkerDigests=[...programs.keys()];
/** Execute the exact bytes pinned by a package, including its original checkout's line endings. */
export function lockedDockerTurn(digest:string):IsolatedTurn {
  const program=programs.get(digest);
  if (program===undefined) throw new Error('没有与封存摘要匹配的隔离执行程序。');
  return request=>runDocker(request,program);
}
export function pinnedImage():string {
  const image = process.env.MG_ASSEMBLY_IMAGE;
  if (!image || !/^sha256:[0-9a-f]{64}$/.test(image)) throw new Error('装配节点缺少已固定 SHA-256 的离线 Node 镜像。');
  return image;
}

/** No bind mounts, credentials, network, shell or user-supplied Docker arguments. */
export const dockerTurn:IsolatedTurn = request=>runDocker(request,containerProgram);
async function runDocker({image,code,job,signal}:Parameters<IsolatedTurn>[0],program:string) {
  if (image!==pinnedImage()) throw new Error('候选的执行镜像已变更。');
  signal?.throwIfAborted();
  const name = 'mg-assembly-'+randomUUID();
  const dockerHost = process.env.MG_ASSEMBLY_DOCKER_HOST;
  const hostArgs = dockerHost ? ['--host',dockerHost] : [];
  const args = [...hostArgs,'run','--rm','--name',name,'--pull=never','--network=none','--read-only','--cap-drop=ALL',
    '--security-opt=no-new-privileges','--pids-limit=32','--memory=192m','--memory-swap=192m',
    '--cpus=1','--user=65534:65534','--ulimit=nofile=64:64','--log-driver=none','--stop-timeout=1',
    '--interactive','--entrypoint=/usr/local/bin/node',image,'--max-old-space-size=80','-e',program];
  let interrupted = false;
  try {
    return await new Promise<unknown>((resolve,reject)=>{
      const child = spawn('docker',args,{stdio:['pipe','pipe','pipe'],windowsHide:true});
      const output:Buffer[] = [];
      let size = 0;
      let reason = '';
      const stop = (why:string) => {
        interrupted = true;
        reason ||= why;
        child.kill('SIGKILL');
      };
      const cancel = () => stop('候选执行已停止。');
      const timer = setTimeout(()=>stop('候选执行超时。'),35_000);
      const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort',cancel); };
      signal?.addEventListener('abort',cancel,{once:true});
      if (signal?.aborted) cancel();
      child.stderr.resume();
      child.stdin.on('error',()=>{ /* A failed Docker startup can close stdin. The exit status is authoritative. */ });
      child.stdout.on('data',(chunk:Buffer)=>{
        size += chunk.length;
        if (size>5*1024*1024) stop('候选输出超过上限。');
        else output.push(chunk);
      });
      child.once('error',()=>{ cleanup(); reject(new Error('无法启动节点的 Docker 服务。')); });
      child.once('close',status=>{
        cleanup();
        if (reason || status!==0) { reject(new Error(reason || '候选隔离执行失败，退出码 '+String(status)+'。')); return; }
        try { resolve(JSON.parse(Buffer.concat(output,size).toString('utf8'))); }
        catch { reject(new Error('候选返回的业务决定不是有效 JSON。')); }
      });
      child.stdin.end(JSON.stringify({code,job}));
    });
  } finally {
    // The Docker daemon owns the container even after the local CLI has been killed.
    if (interrupted) await promisify(execFile)('docker',[...hostArgs,'rm','--force',name],{timeout:5_000,windowsHide:true}).catch(()=>undefined);
  }
}
