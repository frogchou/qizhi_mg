import type { TaskEnvelope } from '../../agent-protocol/src/index.js';
import { workOrderCapabilities, packageScriptInputSchema } from '../../agent-protocol/src/work-order-capabilities.js';
import type { NativeTaskTool } from '../../codex-runtime/src/native-task-types.js';
import { hash } from './files.js';
import type { Reply, WorkNote, WorkOrderContext } from './sdk.js';
import { object } from './types.js';

export function businessWorkOrderContext(context:TaskEnvelope['workOrderContext']):WorkOrderContext|undefined {
  if(!context)return;
  const notes=!!context.workNotes;
  const workFiles=context.kind==='transaction'&&context.transactionId?context.workFiles:undefined;
  const guide=[context.kind==='transaction'&&context.isAssemblyTrial?'本单已绑定当前候选包的测试事务。后续测试工单可复用已归档的记录和成果。':context.kind==='transaction'?'中台已绑定本单的事务。':context.kind==='assembly_trial'?'本单是独立装配试跑，没有绑定事务。':'本单为独立工单，没有绑定事务。',
    '中台绑定的输入可从 job.files 读取，文件的 path、name 和内容以本单清单为准。交付使用 finish 的 delivery 和 artifacts。',
    notes?'可用 append_work_note、list_work_notes 保存和续读本单的工作记录。':'',
    workFiles?'事务工作文件属于当前事务。业务程序通过 SDK 的事务工作文件操作读取及提交文件，工作区位置在 job.workOrderContext.workFiles。':'',
    context.kind==='transaction'?workOrderCapabilities.inputs.transaction_memory.description+workOrderCapabilities.inputs.transaction_files.description+
      '下一步从 job.reply.file 读取事务相对路径、内容、编码与摘要。':'',
    context.kind==='transaction'?'协作事务仅共享已发布的内容，工单笔记留在本单。优先采用有效的 decision 正式记忆。共享工作文件请勿写入私人资料和凭据。':''].filter(Boolean).join('\n');
  return {kind:context.kind,transactionId:context.transactionId,transactionName:context.transactionName,workNotes:notes,...(workFiles&&{workFiles}),guide};
}

function isWorkNote(value:unknown):value is WorkNote {
  return object(value)&&typeof value.id==='string'&&typeof value.text==='string'&&typeof value.nodeKey==='string'&&
    Number.isSafeInteger(value.revision)&&typeof value.createdAt==='string';
}
export function workNoteReply(kind:'append_work_note'|'list_work_notes',data:unknown):Reply {
  if(kind==='append_work_note'&&object(data)&&isWorkNote(data.note))return {kind,note:data.note};
  if(kind==='list_work_notes'&&object(data)&&Array.isArray(data.notes)&&data.notes.length<=16&&data.notes.every(isWorkNote)&&
    (data.next===undefined||typeof data.next==='string'))return {kind,notes:data.notes,...(data.next?{next:data.next}:{})};
  throw new Error('工单笔记回执缺少记录或来源信息。');
}

export function workNoteTools(envelope:TaskEnvelope,signal?:AbortSignal):NativeTaskTool[] {
  if(!envelope.workOrderContext?.workNotes)return [];
  async function post(action:'append'|'list',payload:Record<string,unknown>){
    const callback=new URL(envelope.callback.url), base='/internal/v1/instances/'+encodeURIComponent(envelope.instanceId)+'/';
    if(!['http:','https:'].includes(callback.protocol)||callback.username||callback.password||callback.pathname!==base+'events')
      throw new Error('工单笔记回调与节点租约不符。');
    const timeout=AbortSignal.timeout(30_000);
    const response=await fetch(new URL(base+'work-notes/'+action,callback.origin),{method:'POST',redirect:'error',
      headers:{'content-type':'application/json'},signal:signal?AbortSignal.any([signal,timeout]):timeout,
      body:JSON.stringify({...payload,leaseToken:envelope.leaseToken})});
    if(!response.ok){await response.body?.cancel();throw new Error('工单笔记请求失败（HTTP '+response.status+'）。');}
    return response.json();
  }
  return [{name:'append_work_note',description:'保存本工单的进展、观测或交接事项，续跑可读取。事务工单在终态按实际状态归档。',
    inputSchema:{type:'object',additionalProperties:false,required:['text'],properties:{text:{type:'string',minLength:1,maxLength:4000}}},
    invoke:({text},callId)=>post('append',{text,requestKey:'native-'+hash(JSON.stringify([envelope.taskNodeId,callId]))})},
    {name:'list_work_notes',description:'分页读取本工单已保存的笔记，最新在前；使用回执中的 next 继续翻页。',
      inputSchema:{type:'object',additionalProperties:false,properties:{before:{type:'string',format:'uuid'}}},
      invoke:({before})=>post('list',before?{before}:{})}];
}

/** Previous guide is retained solely to match already submitted native session receipts. */
export function previousNativeWorkspaceGuide(context:TaskEnvelope['workOrderContext'],files:{target?:string;path:string}[]) {
  if(!context)return '';
  const origin=context.kind==='transaction'?'本单归属事务 '+JSON.stringify({id:context.transactionId,name:context.transactionName})+'。':
    context.kind==='assembly_trial'?'本单是独立装配试跑，未绑定事务。':'本单为独立工单，未绑定事务。';
  const memory=files.find(f=>f.target==='transactionMemory');
  return [origin,context.kind==='transaction'&&context.isAssemblyTrial?'本单使用当前候选包的测试事务。跨工单交接文本可存为工单笔记，交付文件验收后可在后续试跑中读取。':'',
    '工作目录 /work；下发的文件清单中的 inputs/ 路径位于 /work/inputs/，只读。需要交付的文件写入 /work/outputs/。',
    memory?'本轮事务记忆快照为 /work/inputs/'+memory.path+'。':'',
    context.kind==='transaction'?'规划未预选的资料可用 middleground.list_transaction_files 列出，并用 read_transaction_file 读取；回执给出 /work/inputs/transaction-library/ 下的具体路径。更早的业务记录可分页调用 list_transaction_memory。':'仅使用本单资料。用户回复路径无法给本单绑定事务。',
    context.workNotes?'进展或交接要点用 middleground.append_work_note 保存。接手或续跑可用 list_work_notes 读取原工单笔记。':'',
    context.kind==='transaction'?'本单终态时中台将笔记按实际状态写入事务记忆，验收通过的交付由中台归档。':'本单笔记保存在本单中。',
    '运行时和包内步骤按本单实际授权工作。由中台管理资料路径，勿要求用户提供、绑定或挂载事务记忆目录。'].filter(Boolean).join('\n');
}

/** Reconstruct historical receipt hashes only. Current requests use describeNativeOrder. */
export function nativeWorkspaceGuide(context:TaskEnvelope['workOrderContext'],files:{target?:string;path:string}[],scriptPaths:readonly string[]=[]) {
  if(!context)return '';
  const {inputs,trialModes,packageScript}=workOrderCapabilities;
  const inTransaction=context.kind==='transaction';
  const origin=inTransaction?'本单归属事务 '+JSON.stringify({id:context.transactionId,name:context.transactionName})+'。':
    context.kind==='assembly_trial'?'本单为独立装配试跑。'+trialModes.standalone:'本单为独立工单。';
  const memory=files.find(f=>f.target==='transactionMemory');
  return [origin,inTransaction&&context.isAssemblyTrial?trialModes.test_transaction:'',
    inputs.node_network.description,'只读输入位于 /work/inputs/，需要交付的文件写入 /work/outputs/。',
    memory?'本轮事务记忆快照为 /work/inputs/'+memory.path+'。':'',
    inTransaction?'事务内可用 list_transaction_memory 读取已归档事件及笔记。事务记忆没有给脚本直接写入的跨单目录。':'',inTransaction?inputs.transaction_files.description:'',
    inTransaction&&context.transactionId&&context.workFiles?'本事务工作文件位于 /work/transaction-work。本轮可在其中新建、修改、删除事务文件，包括本事务需复用的私钥或配置；随包脚本也可直接读写。中台在原生会话正常结束时一次性保存更改，供同一事务后续工单使用；并发版本冲突会报告，交付给用户的成果仍写 /work/outputs/。':'',
    context.workNotes?inputs.work_notes.description:'',
    inTransaction?'本单可写输出用于交付文件。验收后的事务成果由中台归档，供后续工单领取。':'本单笔记与交付保存在本单中。',
    scriptPaths.length?packageScript.name+' 的本单参数定义 '+JSON.stringify(packageScriptInputSchema(scriptPaths))+'。'+packageScript.boundary:'',
  ].filter(Boolean).join('\n');
}
