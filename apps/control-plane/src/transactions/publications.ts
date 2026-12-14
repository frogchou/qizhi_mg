import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { checkedText } from './initialize.js';
import { requireConfirmation } from './participants.js';

export async function shareDelivery(db:EntityManager,id:string,actor:string,body:unknown) {
  requireConfirmation(body);
  const fields=body as {taskId?:unknown;revision?:unknown};
  const taskId=checkedText(fields.taskId,'工单编号',160);
  if (!Number.isSafeInteger(fields.revision)) throw new BadRequestException('请指定要分享的成果修订号。');
  const [item]=await db.query(`SELECT m.id,m.shared,t.goal FROM tasks t JOIN transaction_memory m ON m.task_id=t.id
    WHERE t.id=$1 AND t.transaction_id=$2 AND t.owner_token_id=$3 AND t.state='accepted'
      AND m.kind='task_accepted' AND m.published AND m.transaction_id=$2
      AND m.snapshot->>'revision_number'=t.revision_number::text AND t.revision_number=$4
    ORDER BY m.created_at DESC,m.id DESC LIMIT 1 FOR SHARE OF t`,[taskId,id,actor,fields.revision]);
  if (!item) throw new ConflictException('只能分享本人当前已归档的验收成果，请刷新后重试。');
  if (item.shared) return;
  // A private archive can contain the revised request (effective_goal). Share only the original
  // visible goal, approved delivery excerpt and files, including for records from before migration.
  await db.query(`UPDATE transaction_memory SET shared=true,shared_at=clock_timestamp(),
    summary=$2||coalesce(E'\\n'||nullif(snapshot->>'deliveryExcerpt',''),'') WHERE id=$1`,
    [item.id,'已验收工单（修订 '+fields.revision+'）：'+item.goal]);
  await db.query(`INSERT INTO transaction_memory(transaction_id,task_id,kind,summary,transaction_status,actor_token_id,shared,snapshot)
    VALUES ($1,$2,'delivery_shared',$3,'active',$4,true,$5)`,
    [id,taskId,'已分享工单成果（修订 '+fields.revision+'）',actor,{memoryId:item.id,revision:fields.revision}]);
}

export async function revokeDecision(db:EntityManager,id:string,actor:string,memoryId:string) {
  const [old]=await db.query(`WITH revoked AS (UPDATE transaction_memory SET revoked_at=clock_timestamp()
    WHERE transaction_id=$1 AND id=$2 AND kind='decision' AND revoked_at IS NULL RETURNING id)
    SELECT id FROM revoked`,[id,memoryId]);
  if (!old) throw new ConflictException('该条正式记忆不存在或已失效，请刷新后重试。');
  await db.query(`INSERT INTO transaction_memory(transaction_id,kind,summary,transaction_status,actor_token_id,shared,snapshot)
    VALUES ($1,'decision_revoked','已废止一条正式记忆','active',$2,true,$3)`,[id,actor,{memoryId}]);
}

export async function recordDecision(db:EntityManager,id:string,actor:string,body:unknown) {
  const fields=body as {summary?:unknown;taskId?:unknown;replacesId?:unknown}|null;
  const summary=checkedText(fields?.summary,'正式记忆',4000);
  const taskId=fields?.taskId===undefined ? null : checkedText(fields.taskId,'来源工单',160);
  if (taskId) {
    const [source]=await db.query('SELECT 1 FROM tasks WHERE transaction_id=$1 AND id=$2',[id,taskId]);
    if (!source) throw new NotFoundException('未找到来源工单。');
  }
  const prior=fields?.replacesId;
  if (prior!==undefined) {
    if (typeof prior!=='string'||!/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(prior)) throw new BadRequestException('请指定有效的旧记忆。');
    await revokeDecision(db,id,actor,prior);
  }
  await db.query(`INSERT INTO transaction_memory(transaction_id,task_id,kind,summary,transaction_status,actor_token_id,shared,replaces_id)
    VALUES ($1,$2,'decision',$3,'active',$4,true,$5)`,[id,taskId,summary,actor,prior??null]);
}
