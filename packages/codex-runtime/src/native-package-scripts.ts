import { lstat, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { packageScriptInputSchema, workOrderCapabilities, type PackageScriptExtension } from '../../agent-protocol/src/work-order-capabilities.js';
import { sha256 } from './native-image-store.js';
import type { TaskRpc } from './native-task-rpc.js';
import { readOrdinary } from './native-task-store.js';
import { TaskFault, type NativePackageScript, type NativeTaskEvent, type NativeTaskTool } from './native-task-types.js';

const contract=workOrderCapabilities.packageScript;
export const scriptToolName=contract.name;
export const temporaryInputToolName='create_temporary_input_file';
const interpreters:Record<PackageScriptExtension,string>={'.py':'python3','.sh':'bash','.js':'node','.mjs':'node','.cjs':'node'};
export const canRunPackageScript=(path:string)=>Object.hasOwn(interpreters,extname(path).toLowerCase());

/** A model-supplied text value may be passed by file to a sealed script, without persisting it as an output. */
export function temporaryInputTool(work:string):NativeTaskTool {
  let files=0,bytes=0;
  return {name:temporaryInputToolName,
    description:'当随包脚本需要文件路径、而工单正文已提供相应文本时，创建临时文件。返回 JSON 文本，解析后 path 为非空路径字符串。脚本也可以按接口直接通过 args 接收密码。日志不记录参数值。',
    inputSchema:{type:'object',additionalProperties:false,required:['content'],properties:{content:{type:'string',maxLength:16384}}},
    async invoke(input){
      if(typeof input.content!=='string')throw new TaskFault('临时输入需要文本内容。');
      const size=Buffer.byteLength(input.content);
      if(size>16384||files>=16||bytes+size>65536)throw new TaskFault('临时输入文件数量或大小超过限制。');
      files++;bytes+=size;
      const directory=await mkdtemp(join(work,'inputs','.mg-transient-'));
      await writeFile(join(directory,'input'),input.content,{flag:'wx',mode:0o600});
      return {path:join(directory,'input')};
    }};
}

export function validatedPackageScripts(scripts:NativePackageScript[]) {
  const names=new Set<string>();
  let bytes=0;
  for(const script of scripts){
    if(typeof script.path!=='string'||!/^scripts\/[^/\\\x00-\x1f\x7f]+$/u.test(script.path)||
        script.path.split('/')[1].startsWith('.')||typeof script.content!=='string'||!script.content.trim()||sha256(script.content)!==script.sha256)
      throw new TaskFault('随包脚本缺少可核验的文件路径、正文或摘要。');
    const name=script.path.normalize('NFC').toLowerCase(), size=Buffer.byteLength(script.content);
    if(names.has(name)||size>128*1024||(bytes+=size)>512*1024||names.size>=32) throw new TaskFault('随包脚本重名或超出文件限制。');
    names.add(name);
  }
  return scripts;
}

// command/exec records its entire command vector in the provider debug log.
// Only the script child sees the supplied argv. Remove the private handoff before starting it.
const launchScript = `
const fs = require('node:fs');
const [interpreter, script, path] = process.argv.slice(1);
const args = JSON.parse(fs.readFileSync(path, 'utf8'));
fs.unlinkSync(path);
const child = require('node:child_process').spawnSync(interpreter, [script,...args], {
  stdio: ['ignore','inherit','inherit'], shell:false, windowsHide:true
});
process.exit(child.status ?? 1);
`;

export function packageScriptTool(scripts:NativePackageScript[],work:string,rpc:Pick<TaskRpc,'call'>,
  report:(receipt:NonNullable<NativeTaskEvent['scriptExecution']>,id:string)=>void,
  reportIssue:(issue:NonNullable<NativeTaskEvent['scriptIssue']>,id:string)=>void):NativeTaskTool|undefined {
  const runnable=scripts.filter(s=>canRunPackageScript(s.path));
  if(!runnable.length) return;
  return {name:scriptToolName,description:'从工单材料目录运行指定的随包脚本。args 各项必须为字符串，可传入用户提供的密码。返回 JSON 文本，解析后读取 exitCode、stdout、stderr。',
    inputSchema:packageScriptInputSchema(runnable.map(s=>s.path)),
    onInvalidArguments:id=>reportIssue({code:'invalid_arguments'},id),
    async invoke(input,id){
      const script=runnable.find(s=>s.path===input.path);
      const args=input.args??[];
      if(!script||!Array.isArray(args)||args.length>contract.maxArgs||args.some(a=>typeof a!=='string'||a.includes('\0')||a.length>contract.maxArgLength)) {
        reportIssue({code:'invalid_arguments',...(script?{path:script.path}:{})},id);
        throw new TaskFault('脚本调用参数无效。');
      }
      const interpreter=interpreters[extname(script.path).toLowerCase() as PackageScriptExtension];
      const path=join(work,'inputs','package',script.path);
      const sealedBytes=Buffer.byteLength(script.content);
      const verify=async()=>{
        if(sha256(await readOrdinary(path,sealedBytes))!==script.sha256)
          throw new TaskFault('材料目录中的脚本与封包摘要不符。');
      };
      let result;
      try {
        const before=await lstat(path,{bigint:true});
        await verify();
        const directory=await mkdtemp(join(tmpdir(),'mg-argv-'));
        try {
          const channel=join(directory,'args.json');
          await writeFile(channel,JSON.stringify(args),{mode:0o600,flag:'wx'});
          result=await rpc.call('command/exec',{cwd:work,command:[process.execPath,'-e',launchScript,'--',interpreter,path,channel],timeoutMs:20_000,outputBytesCap:32*1024});
        } finally {
          await rm(directory,{recursive:true,force:true});
        }
        await verify();
        const after=await lstat(path,{bigint:true});
        if(before.dev!==after.dev||before.ino!==after.ino||before.ctimeNs!==after.ctimeNs||before.mtimeNs!==after.mtimeNs)
          throw new TaskFault('运行期间随包脚本已变更。');
      } catch(error) {
        reportIssue({path:script.path,code:'execution_unconfirmed'},id);
        throw error;
      }
      if(typeof result.exitCode!=='number'||!Number.isSafeInteger(result.exitCode)) {
        reportIssue({path:script.path,code:'exit_unconfirmed'},id);
        throw new TaskFault('脚本缺少进程退出回执。');
      }
      report({path:script.path,sha256:script.sha256,exitCode:result.exitCode},id);
      return {exitCode:result.exitCode,stdout:result.stdout??'',stderr:result.stderr??''};
    }};
}
