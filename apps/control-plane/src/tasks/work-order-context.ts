import type { TaskEnvelope } from '../../../../packages/agent-protocol/src/index.js';
import { workOrderDirectories } from '../../../../packages/agent-protocol/src/work-order-directories.js';

export type WorkOrderContext=NonNullable<TaskEnvelope['workOrderContext']>;
export const isAssemblyTrialSql='EXISTS(SELECT 1 FROM assembly_runs origin WHERE origin.task_id=tasks.id)';
export const workOrderKindSql=`CASE WHEN transaction_id IS NOT NULL THEN 'transaction'
  WHEN ${isAssemblyTrialSql} THEN 'assembly_trial' ELSE 'standalone' END`;

export function nodeWorkspaceGuide(context:WorkOrderContext,materials:Pick<TaskEnvelope,'taskInputs'|'artifactInputs'>,memoryPath?:string){
  const inTransaction=context.kind==='transaction';
  const workFiles=inTransaction && context.transactionId ? context.workFiles : undefined;
  return {kind:context.kind,transactionId:context.transactionId,transactionName:context.transactionName,
    description:inTransaction && context.isAssemblyTrial?'本单为候选包的测试事务工单，可复用同一候选在该测试事务中已归档的笔记和成果。':inTransaction?'本工单属于持续事务；可以引用该事务已发布的资料。':context.kind==='assembly_trial'?
      '本次为独立装配试跑，未绑定事务。试跑资料和笔记归此测试工单。':'本次为独立工单，资料和笔记归本单。',
    pathBase:'节点资料和交付路径相对于本节点工作目录。',directories:workOrderDirectories.node,
    ...(inTransaction && memoryPath ? {memoryPath} : {}),
    ...(workFiles?{workFiles:{...workFiles,transactionId:context.transactionId,
      description:'工作文件属于本事务。原生会话可在该位置读写事务文件，成功同步后其他获授权工单可继续修改。SDK 通过文件动作读写，其他节点使用当前租约领取副本并按修订号提交更改。'}}:{}),
    inputs:[...(materials.taskInputs??[]).map(f=>({name:f.displayName,path:f.path,sha256:f.sha256})),
      ...(materials.artifactInputs??[]).map(f=>({name:f.target,path:f.path,sha256:f.sha256}))],
    outputs:'outputs/ 用于本节点交付。工单验收后由中台归档选定的结果。',
    ...(context.workNotes?{notes:'工单笔记由中台即时保存，续跑可查。'+(inTransaction?'工单终态时记录进事务记忆，并保留当时的状态。':'笔记保存在本单。')}:{}),
    leaseOperations:[...(context.workNotes?['work-notes/list','work-notes/append']:[]),...(inTransaction?['transaction-files/list','transaction-files/read','transaction-memory/list']:[]),
      ...(workFiles?['transaction-work-files/checkout','transaction-work-files/commit']:[])],
  };
}
