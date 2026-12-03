import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { basename } from 'node:path';
import { safeId } from '../../codex-runtime/src/native-image-store.js';
import type { NativeTaskInput, NativeTaskResult, NativeTaskTool } from '../../codex-runtime/src/native-task-types.js';
import { capabilityParameters } from './capability-contracts.js';
import { atomicWrite, boundedJson, encoded, fileName, hash, readRegular } from './files.js';
import type { Action, Job } from './sdk.js';
import { checkedAction } from './turn.js';
import { quoteCreation } from './quote-result.js';
import { runtimeInputQuestionIssue } from './runtime-requirements.js';
import { object, type AssemblyResources, type ResourceBroker, type ResourceReceipt } from './types.js';

export type NativeTaskRunner=(input:NativeTaskInput)=>Promise<NativeTaskResult>;
type NativeTool=NativeTaskTool;
export type AuditReceipt=Pick<ResourceReceipt,'resource'|'effect'|'mode'|'provider'|'reason'> & {quoteCreated?:ReturnType<typeof quoteCreation>};
export function receiptAudit(receipt:ResourceReceipt):AuditReceipt {
  const quoteCreated=quoteCreation(receipt);
  return {resource:receipt.resource,mode:receipt.mode,effect:receipt.effect,
    ...(quoteCreated?{quoteCreated}:{}),
    ...(receipt.provider?{provider:receipt.provider}:{}),...(receipt.reason?{reason:receipt.reason.slice(0,1_000)}:{})};
}
const obj={additionalProperties:false};
const user=Type.Object({question:Type.String({minLength:1,maxLength:4_000}),title:Type.Optional(Type.String({minLength:1,maxLength:200}))},obj);
const files=Type.Optional(Type.Array(Type.Object({target:Type.String({pattern:'^[A-Za-z][A-Za-z0-9_.-]{0,159}$'}),
  path:Type.String({minLength:1,maxLength:2_000})},obj),{minItems:1,maxItems:8}));
const child=Type.Object({reason:Type.String({minLength:1,maxLength:1_000}),input:Type.Object({},{additionalProperties:true}),files},obj);
export type NativeWait={kind:'user';question:string;title?:string}|{kind:'capability';capability:string;reason:string;
  input:Record<string,unknown>;files?:{target:string;path:string}[]};
type BridgeLog={requestSha256:string;receipts:AuditReceipt[];wait?:NativeWait};
export type NativeInputFile={path:string;bytes:Buffer;name:string;binding?:string;target?:string;mediaType?:string};
export function waitAction(wait:NativeWait,inputs:NativeInputFile[],resources:Job['resources']):Extract<Action,{kind:'user'|'capability'}> {
  if(wait.kind==='user')return wait;
  const files=wait.files?.map(binding=>{
    const file=inputs.find(f=>'inputs/'+f.path===binding.path);
    if(!file)throw new Error('能力请求只能转交本次已绑定的文件。');
    let name=basename(file.path);
    try{name=fileName(file.name);}catch{/* Long or unsafe display names retain their safe materialized name. */}
    return {target:binding.target,name,...encoded(file.bytes)};
  });
  const action={...wait,files};
  checkedAction(action,Type.Object({}));
  capabilityParameters(action,resources);
  return action;
}
function toolName(prefix:string,id:string) {
  return prefix+'_'+id.replace(/[^a-zA-Z0-9_-]/g,'_').slice(0,40)+'_'+hash(id).slice(0,8);
}
const ledgerBudget=1024*1024;
/** The ledger survives a completed provider turn whose final result has not yet been returned to the scheduler. */
export async function nativeBridge(input:{
  root:string;directory:string;requestSha256:string;resources:Job['resources'];pins:AssemblyResources['mcpTools'];
  files:NativeInputFile[];broker?:ResourceBroker;trial:boolean;onAudit:(receipt:AuditReceipt)=>Promise<void>|void;
}) {
  let log:BridgeLog={requestSha256:input.requestSha256,receipts:[]};
  try {log=JSON.parse((await readRegular(input.root,input.directory+'/bridge.json',ledgerBudget)).toString());}
  catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
  if(log.requestSha256!==input.requestSha256||!Array.isArray(log.receipts))throw new Error('已保存的原生工具请求与本轮授权不匹配。');
  const save=()=>atomicWrite(input.root,input.directory,'bridge.json',boundedJson(log,ledgerBudget,'原生工具回执'));
  const suspend=async(wait:NativeWait)=>{
    waitAction(wait,input.files,input.resources);
    log.wait=wait;await save();
    return {status:'waiting',message:'本轮已申请平台处理。请结束本轮，收到实际答复后再继续。'};
  };
  const tools:NativeTool[]=[];
  let queue=Promise.resolve(),fatal:unknown;
  function tool(name:string,description:string,inputSchema:Record<string,unknown>,invoke:NativeTool['invoke']) {
    tools.push({name,description,inputSchema,invoke:(args,callId)=>{
      const result=queue.then(()=>{
        if(fatal)throw fatal;
        if(!safeId(callId)||!object(args))throw new Error('原生工具调用缺少有效的参数或调用编号。');
        boundedJson(args,256*1024,'原生工具参数');
        if(log.wait)return {status:'waiting',message:'平台已登记本次等待。请结束本轮。'};
        return invoke(args,callId);
      });
      queue=result.then(()=>{},()=>{});
      return result;
    }});
  }
  tool('ask_user','向本工单用户询问会影响交付的缺项，登记后结束本轮。',user,async args=>{
    if(!Value.Check(user,args))throw new Error('请填写清楚的澄清问题。');
    const issue=runtimeInputQuestionIssue(args.question);
    if(issue)return {status:'unavailable',message:issue+' 如该能力是完成任务的必要条件，请报告阻塞；业务上尚需用户决定的事项可单独提问。'};
    return suspend({kind:'user',...args});
  });
  for(const capability of input.resources.capabilities){
    const entry=input.resources.catalog.find(c=>c.capability===capability);
    tool(toolName('cap',capability),'申请平台业务能力 '+capability+'。'+(entry?.description??'')+' 如需转交文件，files[].path 填本轮 inputs/ 的已绑定路径，input 中对应目标数组留空。',
      child,async args=>{
        if(!Value.Check(child,args))throw new Error('业务能力需要调用理由和输入对象。');
        return suspend({kind:'capability',capability,...args});
      });
  }
  for(const pin of input.pins){
    const token=pin.id+'@'+pin.version;
    tool(toolName('mcp',token),'企业 MCP '+token+'（'+pin.effect+'）。'+(pin.description??pin.toolId),
      pin.inputSchema??{type:'object',additionalProperties:true},async(args,callId)=>{
        if(!input.broker)throw new Error('缺少已选企业工具的节点授权。');
        if(log.receipts.length>=48)throw new Error('本轮企业工具回执超过 48 项。');
        const requestKey='assembly-native-'+hash(JSON.stringify([input.directory,callId])).slice(0,48);
        const receipt=await input.broker.invoke({token,requestKey,input:args});
        if(receipt.resource!==token||receipt.effect!==pin.effect || input.trial&&pin.effect==='external_write'&&receipt.mode==='real'){
          fatal=new Error('企业工具回执不符合本轮授权或模拟范围。');throw fatal;
        }
        if(receipt.confirmation)return suspend({kind:'user',...receipt.confirmation});
        const audit=receiptAudit(receipt);
        log.receipts.push(audit);
        try {await save();}catch(error){fatal=error;throw error;}
        await Promise.resolve().then(()=>input.onAudit(audit)).catch(()=>undefined);
        return {...audit,value:receipt.result??null};
      });
  }
  return {tools,async completed(){await queue;if(fatal)throw fatal;return log;}};
}
