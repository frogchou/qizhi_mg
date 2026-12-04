import type { TaskEnvelope } from '../../agent-protocol/src/index.js';
import { nativeDirectoryGuide } from '../../agent-protocol/src/work-order-directories.js';

export function describeNativeOrder(context:TaskEnvelope['workOrderContext'], available:{
  archive:boolean; workingFiles:boolean; notes:boolean; memoryPath?:string;
}, legacyDirectoryGuide?:string) {
  const transaction=context?.kind==='transaction' ? context : undefined;
  const lines=[
    transaction ? '本单归属'+(transaction.isAssemblyTrial?'测试事务 ':'事务 ')+JSON.stringify({id:transaction.transactionId,name:transaction.transactionName})+'。'
      : context?.kind==='assembly_trial' ? '本单是独立试跑。' : context ? '本单是独立工单。' : '本单使用节点提供的工作区。',
    legacyDirectoryGuide ?? nativeDirectoryGuide,
  ];
  if(available.notes)lines.push('工单笔记可通过 append_work_note 和 list_work_notes 保存和续读。');
  if(transaction){
    if(available.memoryPath)lines.push('本轮事务记忆快照为 '+(legacyDirectoryGuide?'/work/':'')+'inputs/'+available.memoryPath+'。');
    if(available.archive)lines.push('事务历史和已归档成果可通过 list_transaction_memory、list_transaction_files 和 read_transaction_file 查询。');
    if(available.workingFiles && transaction.workFiles)
      lines.push('本事务的可编辑工作文件位于 '+(legacyDirectoryGuide?'/work/':'')+'transaction-work，原生会话正常完成时提交变更，供同一事务的后续工单使用。');
  }
  return lines.join('\n');
}
