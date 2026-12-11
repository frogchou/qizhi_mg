import type { EntityManager } from 'typeorm';
import { pendingQuestions } from '../intake/questions.js';
import { readChannelDelivery } from '../tasks/delivery-content.js';
import { replySubject } from './mail-queue.js';
import { emailQuestionGuide } from './orders-form.js';

type Sql=Pick<EntityManager,'query'>;
export type EmailTarget={taskId:string;kind:'task'|'question'|'review';revision:number;interactionId?:string;reviewId?:string|null};
export type EmailNotice={
  key:string;to:string;bindingId:string;target:EmailTarget;rootMessageId:string;subject:string;
  markdown:string;deliveryMarkdown?:string;files:{id:string;filename:string;size?:number}[];
};
export type NoticeRef=Pick<EmailNotice,'key'|'to'|'bindingId'|'target'>;
type Origin={
  task_id:string;binding_id:string;address:string;owner_token_id:string;root_message_id:string;
  subject:string;state:string;revision_number:number;
};
const liveOrigin=`FROM tasks t JOIN email_origins o ON o.task_id=t.id AND o.owner_token_id=t.owner_token_id
  JOIN email_bindings b ON b.id=o.binding_id AND b.address=o.address AND b.token_id=o.owner_token_id
  JOIN console_tokens u ON u.id=b.token_id
  WHERE t.source_system='email' AND u.role='user' AND u.enabled AND (u.expires_at IS NULL OR u.expires_at>clock_timestamp())`;

export async function orderOrigin(db:Sql,taskId:string,expected?:{bindingId:string;to:string;receivedAt?:Date}):Promise<Origin|undefined>{
  const args:unknown[]=[taskId];
  let match='';
  if(expected) {
    match=` AND b.id::text=$2 AND b.address=$3 AND ($4::timestamptz IS NULL OR
      (b.created_at<=$4 AND (u.expires_at IS NULL OR u.expires_at>$4)))`;
    args.push(expected.bindingId,expected.to,expected.receivedAt??null);
  }
  const [row]=await db.query<Origin[]>(`SELECT o.*,t.state,t.revision_number ${liveOrigin}
    AND t.id=$1${match} FOR SHARE OF t,u,b`,args);
  return row;
}
export async function orderPage(db:Sql,after:string,limit:number) {
  return db.query<Array<{task_id:string}>>(`SELECT o.task_id ${liveOrigin} AND t.id>$1 AND
    (t.state='awaiting_review' OR (t.state IN ('accepted','failed','planning_failed','cancelled') AND NOT EXISTS
      (SELECT 1 FROM email_outbox mail WHERE mail.kind='notice' AND mail.binding_id=o.binding_id
        AND mail.target->>'taskId'=t.id AND mail.target->>'revision'=t.revision_number::text
        AND mail.data->>'noticeKey'=concat(t.state,':',t.id,':',t.revision_number))) OR
     (t.state IN ('awaiting_user_input','planned','running') AND EXISTS
      (SELECT 1 FROM task_interactions q WHERE q.task_id=t.id AND q.state='pending' AND q.idempotency_key IS NULL)))
    ORDER BY o.task_id LIMIT $2`,[after,limit+1]);
}
export async function noticesForOrder(db:Sql,origin:Origin):Promise<EmailNotice[]> {
  const taskId=origin.task_id,revision=origin.revision_number;
  const base={to:origin.address,bindingId:origin.binding_id,rootMessageId:origin.root_message_id,subject:replySubject(origin.subject)};
  const label='工单 '+taskId+'（第 '+revision+' 版）';
  if(origin.state==='awaiting_review' || origin.state==='accepted') {
    const reviewing=origin.state==='awaiting_review';
    const [round]=reviewing ? await db.query(`SELECT id,decision FROM task_acceptance_rounds WHERE task_id=$1
      AND revision_number=$2 ORDER BY round DESC LIMIT 1`,[taskId,revision]) : [];
    if(reviewing && round?.decision)return [];
    const delivery=await readChannelDelivery(db,taskId);
    const deliveryMarkdown=delivery.answers.map(answer=>answer.body).join('\n\n');
    const reviewId=round?.id??null;
    const target:EmailTarget=reviewing?{kind:'review',taskId,revision,reviewId}:{kind:'task',taskId,revision};
    const headline=label+(reviewing?' 已完成制作，请审阅。\n\n请直接回复「通过」，或回复「要求修改」并写明修改意见。':' 已通过验收。');
    return [{...base,key:reviewing?'review:'+taskId+':'+revision+':'+(reviewId??'none'):'accepted:'+taskId+':'+revision,
      target,markdown:headline+(deliveryMarkdown?'\n\n'+deliveryMarkdown:''),
      ...(deliveryMarkdown?{deliveryMarkdown}:{}),files:delivery.files}];
  }
  if(['cancelled','failed','planning_failed'].includes(origin.state)) {
    const state=origin.state==='cancelled'?'已取消':origin.state==='planning_failed'?'编排失败':'执行失败';
    return [{...base,key:origin.state+':'+taskId+':'+revision,target:{kind:'task',taskId,revision},
      markdown:label+' '+state+'。你可以在栖知的工单详情中查看记录。',files:[]}];
  }
  const result:EmailNotice[]=[];
  for(const q of await pendingQuestions(db,origin)) {
    const files=q.review_files.length ? await db.query<EmailNotice['files']>(`SELECT id,file_name AS filename,size_bytes::float8 AS size
      FROM task_artifacts WHERE task_id=$1 AND id=ANY($2::text[]) ORDER BY file_name,id`,[taskId,q.review_files.map(f=>f.id)]) : [];
    result.push({...base,key:'question:'+taskId+':'+revision+':'+q.id,target:{kind:'question',taskId,revision,interactionId:q.id},
      markdown:[label+' 请补充资料。',q.title,q.prompt,emailQuestionGuide(q.response_schema)].join('\n\n'),files});
  }
  return result;
}
export async function currentNotice(db:Sql,ref:NoticeRef):Promise<EmailNotice|null>{
  const task=await orderOrigin(db,ref.target.taskId,ref);
  if(!task || task.revision_number!==ref.target.revision)return null;
  const notices=await noticesForOrder(db,task);
  return notices.find(n=>n.key===ref.key && n.target.kind===ref.target.kind &&
    n.target.interactionId===ref.target.interactionId && (n.target.reviewId??null)===(ref.target.reviewId??null))??null;
}
