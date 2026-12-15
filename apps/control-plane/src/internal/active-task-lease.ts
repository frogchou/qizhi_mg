import { ForbiddenException } from '@nestjs/common';
import type { EntityManager } from 'typeorm';

type WorkLease={taskId:string;attemptId:string;autonomous:boolean;nodeId:string;nodeKey:string;transactionId:string|null;revisionNumber:number;workFiles:boolean;personalArchive:boolean};
const active=`FROM tasks t JOIN task_plans p ON p.task_id=t.id JOIN task_nodes n ON n.plan_id=p.id JOIN task_attempts a ON a.task_node_id=n.id
  LEFT JOIN factory_transactions project ON project.id=t.transaction_id
  WHERE a.instance_id=$1 AND a.lease_token=$2 AND a.state='leased' AND a.lease_expires_at>clock_timestamp()
    AND t.state IN ('planned','running','awaiting_user_input') AND n.state IN ('leasing','running')
    AND (t.transaction_id IS NULL OR t.source_system='feishu' OR
      (project.owner_kind='personal' AND project.status='active' AND
        (NOT project.ever_shared OR (transaction_participant(project,t.owner_token_id) AND EXISTS (
          SELECT 1 FROM console_tokens tok WHERE tok.id=t.owner_token_id AND tok.enabled
            AND (tok.expires_at IS NULL OR tok.expires_at>clock_timestamp())
        )))))
    AND (t.current_plan_version IS NULL OR t.current_plan_version=p.version)`;

/** All scope comes from the live lease. Writers fence the task before rechecking and fencing its attempt. */
export async function activeTaskLease(db:EntityManager,instanceId:string,leaseToken:unknown,mode:'read'|'write'='read'):Promise<WorkLease>{
  const denied=()=>new ForbiddenException('当前执行租约无效或工单已经结束。');
  if(typeof leaseToken!=='string'||!leaseToken||leaseToken.length>512)throw denied();
  const args=[instanceId,leaseToken];
  if(mode==='write'){
    const locked=await db.query('SELECT t.id '+active+' FOR UPDATE OF t',args);
    if(!locked.length)throw denied();
  }
  const [row]=await db.query<WorkLease[]>(`SELECT t.id AS "taskId",a.id AS "attemptId",t.execution_mode='fully_autonomous' AS autonomous,CASE WHEN t.source_system='feishu' THEN NULL ELSE t.transaction_id END AS "transactionId",
    (project.owner_kind='personal' AND NOT project.ever_shared) IS TRUE AS "personalArchive",
    t.revision_number AS "revisionNumber",n.id AS "nodeId",n.node_key AS "nodeKey",a.transaction_work_files AS "workFiles" `+active+(mode==='write'?' FOR SHARE OF a,n':''),args);
  if(!row)throw denied();
  return row;
}
