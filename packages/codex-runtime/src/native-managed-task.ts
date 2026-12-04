import { spawn } from 'node:child_process';
import { createConnection } from 'node:net';
import { join, dirname } from 'node:path';
import { createInterface } from 'node:readline';
import { TaskFault } from './native-task-types.js';

const directory = '/run/qizhi-native-fcc';
const fault = () => new TaskFault('节点的受管 Codex 隔离服务未能确认任务目录或进程状态。');
const sessions = new Map<string, {stop:()=>Promise<void>}>();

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
    const name=await nextLine();
    if (!/^job-[a-f0-9]{32}$/.test(name)) throw fault();
    const stage=join(directory,name), work=join(stage,'work');
    let stopped:Promise<void>|undefined;
    const stop=()=>stopped??=(async()=>{
      ctl.write('stop\n');
      if(await nextLine()!=='stopped') throw fault();
    })();
    sessions.set(work,{stop});
    return {stage,close:async()=>{
      try {await stop();ctl.write('release\n');if(await nextLine()!=='released')throw fault();}
      finally {sessions.delete(work);ctl.destroy();reader.close();}
    }};
  } catch(e) {ctl.destroy();reader.close();throw e;}
}

export function managedTaskProcess(work:string,settings:{allowImage:boolean;search:string;model?:string}) {
  if(!sessions.has(work)) throw fault();
  return spawn('/usr/bin/python3',['-I','-S',join(__dirname,'native-managed-launcher.py'),'relay',join(dirname(work),'app.sock'),JSON.stringify(settings)],
    {cwd:work,env:{},stdio:['pipe','pipe','ignore'],detached:true});
}
export async function quiesceManagedTask(work:string) { await sessions.get(work)?.stop(); }
