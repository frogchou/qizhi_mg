import { lstat, mkdtemp, writeFile } from 'node:fs/promises';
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
    description:'当随包脚本需要文件路径、而工单正文已提供相应文本时，创建本次会话的临时输入文件并返回路径。内容由模型提供，不是专用凭据管理；不要把敏感内容写入命令参数、交付物或事务文件。',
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

export function packageScriptTool(scripts:NativePackageScript[],work:string,rpc:Pick<TaskRpc,'call'>,
  report:(receipt:NonNullable<NativeTaskEvent['scriptExecution']>,id:string)=>void,
  reportIssue:(issue:NonNullable<NativeTaskEvent['scriptIssue']>,id:string)=>void):NativeTaskTool|undefined {
  const runnable=scripts.filter(s=>canRunPackageScript(s.path));
  if(!runnable.length) return;
  return {name:scriptToolName,description:'从工单材料目录运行指定的随包脚本。平台核对封包摘要并记录退出码。',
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
        result=await rpc.call('command/exec',{cwd:work,command:[interpreter,path,...args],timeoutMs:20_000,outputBytesCap:32*1024});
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
      return {exitCode:result.exitCode,stdout:result.stdout,stderr:result.stderr};
    }};
}
