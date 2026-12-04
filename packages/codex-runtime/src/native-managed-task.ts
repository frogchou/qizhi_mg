import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { createConnection } from 'node:net';
import { join, dirname } from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { TaskFault } from './native-task-types.js';

const directory = '/run/qizhi-native-fcc';
const sessionView = '/run/qizhi-native-session';
const fault = () => new TaskFault('节点的受管 Codex 隔离服务未能确认任务目录或进程状态。');
const sessions = new Map<string, {stop:()=>Promise<void>; token:string}>();

export function managedLauncher() {
  const selection=process.env.MG_NATIVE_TASK_LAUNCHER ?? 'bubblewrap';
  if (selection==='systemd') return true;
  if (selection==='bubblewrap') return false;
  throw new TaskFault('MG_NATIVE_TASK_LAUNCHER 需要选择 bubblewrap 或 systemd。');
}

export async function allocateManagedArea() {
  const ctl=createConnection(join(directory,'launch.sock'));
  const reader=createInterface({input:ctl,crlfDelay:Infinity});
  const messages=reader[Symbol.asyncIterator]();
  // The broker's control replies carry only a fixed token or its generated directory name.
  async function nextLine() {
    let timer:ReturnType<typeof setTimeout> | undefined;
    try {
      const result=await Promise.race([messages.next(),new Promise<never>((_,reject)=>{
        timer=setTimeout(()=>{ctl.destroy();reject(fault());},20_000);
      })]);
      if (result.done) throw fault();
      return result.value;
    } catch {throw fault();} finally {clearTimeout(timer);}
  }
  ctl.on('error',()=>reader.close());
  try {
    const claim=/^(job-[a-f0-9]{32}) ([a-f0-9]{64})$/.exec(await nextLine());
    if (!claim) throw fault();
    const [,name,token]=claim;
    const stage=join(sessionView,name), work=join(stage,'work');
    let stopped:Promise<void>|undefined;
    const stop=()=>stopped??=(async()=>{
      ctl.write('stop\n');
      if(await nextLine()!=='stopped') throw fault();
    })();
    sessions.set(work,{stop,token});
    return {stage,close:async()=>{
      try {await stop();ctl.write('release\n');if(await nextLine()!=='released')throw fault();}
      finally {sessions.delete(work);ctl.destroy();reader.close();}
    }};
  } catch(e) {ctl.destroy();reader.close();throw e;}
}

export function managedTaskProcess(work:string,settings:{allowImage:boolean;search:string;model?:string}) {
  const session=sessions.get(work);
  if(!session) throw fault();
  const child=spawn('/usr/bin/python3',['-I','-S',join(__dirname,'native-managed-launcher.py'),'relay'],
    {cwd:work,env:{},stdio:['pipe','pipe','ignore','pipe'],detached:true});
  const handshake=child.stdio[3] as Writable;
  handshake.on('error',()=>{});
  handshake.end(JSON.stringify({socket:join(dirname(work),'app.sock'),token:session.token,settings}));
  // Node's four-descriptor overload omits the three known stdio types.
  return child as ChildProcessByStdio<Writable,Readable,null>;
}
export async function quiesceManagedTask(work:string) { await sessions.get(work)?.stop(); }
