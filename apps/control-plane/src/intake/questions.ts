import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { projectQuestion, type QuestionDetails } from './material-templates.js';
import { eventDate, id, lock, origin, revision, type Body, type Chat, type Origin, type Sql } from './scope.js';

const currentQuestions = ` FROM task_interactions q JOIN tasks t ON t.id=q.task_id
  LEFT JOIN task_nodes n ON n.id=q.task_node_id
  LEFT JOIN task_plans p ON p.id=coalesce(q.task_plan_id,n.plan_id)
  LEFT JOIN task_revisions r ON r.task_id=t.id AND r.revision_number=t.revision_number
  WHERE q.task_id=$1 AND ((q.task_plan_id IS NULL AND q.task_node_id IS NULL) OR
    (p.task_id=t.id AND (n.id IS NULL OR n.plan_id=p.id) AND (t.current_plan_version IS NULL OR p.version=t.current_plan_version)))
  AND (t.revision_number=0 OR (r.plan_version=t.current_plan_version AND q.requested_at>=r.created_at))`;

type PendingRow = QuestionDetails & {accepting:boolean};
const activeStates = ['awaiting_user_input','planned','running'];
const questionDetails = `SELECT q.*,q.expires_at IS NOT NULL AND q.expires_at<=clock_timestamp() AS expired,
  (t.state='awaiting_user_input' OR (p.version=t.current_plan_version AND EXISTS (
    SELECT 1 FROM task_nodes waiting WHERE waiting.id=q.task_node_id AND waiting.state='awaiting_user_input' FOR SHARE OF waiting))) AS accepting,
  coalesce((SELECT jsonb_agg(jsonb_build_object('id',a.id,'filename',a.file_name) ORDER BY a.file_name,a.id)
    FROM task_artifacts a WHERE a.task_id=q.task_id AND a.task_node_id=q.task_node_id AND a.task_attempt_id=q.requested_by_attempt_id
      AND a.original_path ~ '^outputs/review-[1-9][0-9]*/'), '[]'::jsonb) AS review_files,
  ARRAY(SELECT DISTINCT field FROM feishu_materials m CROSS JOIN LATERAL (
      SELECT jsonb_object_keys(m.fields) AS field UNION ALL SELECT unnest(m.skipped_fields)) f
    WHERE m.interaction_id=q.id ORDER BY field) AS supplied_fields` + currentQuestions;

export async function checkReceiptRevision(db: Sql, taskId: string, interactionId: string) {
  const [found] = await db.query('SELECT 1'+currentQuestions+' AND q.id=$2 FOR SHARE OF q',[taskId,interactionId]);
  if (!found) throw new ConflictException('这张回执对应的工单修订已经变化。');
}

type QuestionTask = Pick<Origin,'task_id'|'state'>;

export async function pendingQuestions(db: Sql, task: QuestionTask) {
  if (!activeStates.includes(task.state)) return [];
  const rows = await db.query<PendingRow[]>(questionDetails+` AND q.state='pending' AND q.idempotency_key IS NULL
    AND (q.expires_at IS NULL OR q.expires_at>clock_timestamp()) ORDER BY q.requested_at,q.id FOR SHARE OF q`,[task.task_id]);
  return rows.filter(q => q.accepting);
}

export async function pendingQuestion(db: Sql, task: QuestionTask, interactionId: string, write=false) {
  if (!activeStates.includes(task.state)) throw new ConflictException('工单已离开待补料状态。');
  const [q] = await db.query<PendingRow[]>(questionDetails+' AND q.id=$2 FOR '+(write?'UPDATE':'SHARE')+' OF q',[task.task_id,interactionId]);
  if (!q) throw new NotFoundException('未找到此工单的待补项。');
  if (!q.accepting || q.state !== 'pending' || q.idempotency_key || q.expired) throw new ConflictException('待补项已经处理或过期。');
  return q;
}

export async function publicSources(db: Sql, task: Origin) {
  if (task.authorized_dataset_ids?.length) return false;
  const [restricted] = await db.query(`SELECT 1 WHERE EXISTS (
    SELECT 1 FROM task_inputs i WHERE i.task_id=$1 AND NOT EXISTS(
      SELECT 1 FROM feishu_task_inputs f WHERE f.input_id=i.id AND NOT f.private_content)
      AND NOT(i.provenance @> '{"feishuGroupMemory":true}') AND NOT(i.source_type='agent_artifact' AND i.provenance ? 'artifactId'))
    OR EXISTS (SELECT 1 FROM task_interactions q WHERE q.task_id=$1 AND q.answered_at IS NOT NULL
      AND coalesce(q.answered_by_subject,'') NOT LIKE 'feishu:%')
    OR EXISTS (SELECT 1 FROM task_interactions q JOIN feishu_materials m ON m.interaction_id=q.id
      WHERE q.task_id=$1 AND m.private_contribution)
    OR EXISTS (SELECT 1 FROM task_revisions r WHERE r.task_id=$1 AND r.revision_number<=$2
      AND NOT EXISTS (SELECT 1 FROM feishu_public_revisions f WHERE f.task_id=r.task_id AND f.revision=r.revision_number))`,
    [task.task_id,task.revision_number]);
  return !restricted;
}

type Target = {taskId?:string;interactionId:string;revision?:number;privateRef?:string;owner?:boolean;occurredAt?:Date};
type Grant = {task_id:string;interaction_id:string;revision:number;group_chat_id:string};

export function questionTarget(b: Body) {
  return {taskId:id(b.taskId,'taskId'),interactionId:id(b.interactionId,'interactionId'),revision:revision(b.revision),
    privateRef:b.privateRef===undefined?undefined:id(b.privateRef,'privateRef')};
}

export async function questionOrigin(db: Sql, c: Chat, target: Target) {
  let task: Origin;
  let expected = target.revision;
  if (target.privateRef) {
    if (c.chatType !== 'p2p') throw new ForbiddenException('请在原发起人的机器人单聊中打开此待补项。');
    const [grant] = await db.query<Grant[]>(`SELECT g.task_id,g.interaction_id,g.revision,o.chat_id AS group_chat_id
      FROM feishu_private_questions g JOIN feishu_origins o ON o.task_id=g.task_id AND o.binding_id=g.binding_id
      JOIN feishu_bindings b ON b.binding_id=g.binding_id AND b.dm_chat_id=g.dm_chat_id
      WHERE g.private_ref=$1 AND g.dm_chat_id=$2 AND o.app_id=$3 AND o.tenant_key=$4 AND o.open_id=$5 AND o.chat_type='group'`,
      [target.privateRef,c.chatId,c.appId,c.tenantKey,c.openId]);
    if (!grant || grant.interaction_id !== target.interactionId || (target.taskId !== undefined && grant.task_id !== target.taskId)) {
      throw new ForbiddenException('这张私聊卡不属于当前会话或待补项。');
    }
    if (expected !== undefined && expected !== grant.revision) throw new ConflictException('待补项修订已经变化。');
    expected = grant.revision;
    task = await origin(db,{...c,chatType:'group',chatId:grant.group_chat_id},grant.task_id,true,target.occurredAt);
  } else {
    if (!target.taskId) throw new NotFoundException('此会话中没有该工单。');
    task = await origin(db,c,target.taskId,target.owner,target.occurredAt);
  }
  if (expected !== undefined && task.revision_number !== expected) throw new ConflictException('工单修订已经变化，请使用最新工单卡。');
  return task;
}

export async function openPrivateQuestion(db: Sql, c: Chat, b: Body) {
  if (c.chatType !== 'group') throw new ForbiddenException('请从原群的待补卡打开。');
  const {taskId,interactionId,revision} = questionTarget(b);
  const dmChatId = id(b.dmChatId,'dmChatId'), occurredAt = eventDate(b.occurredAt);
  await lock(db,['private-question',c.appId,c.tenantKey,c.openId]);
  const task = await questionOrigin(db,c,{taskId,interactionId,revision,owner:true,occurredAt});
  const q = await pendingQuestion(db,task,interactionId);
  if (!projectQuestion(q,false,await publicSources(db,task)).privateOnly) throw new ConflictException('此待补项可在原群填写。');
  const [bound] = await db.query<{dm_chat_id:string|null}[]>('SELECT dm_chat_id FROM feishu_bindings WHERE binding_id=$1',[task.binding_id]);
  if (bound.dm_chat_id && bound.dm_chat_id !== dmChatId) throw new ForbiddenException('私聊与原发起人的绑定不匹配。');
  if (!bound.dm_chat_id) {
    // For a pre-migration binding the authenticated gateway resolves open_id to its real DM before calling here.
    await lock(db,['private-destination',c.appId,c.tenantKey,dmChatId]);
    const [other] = await db.query(`SELECT 1 WHERE EXISTS(SELECT 1 FROM feishu_groups WHERE app_id=$1 AND tenant_key=$2 AND chat_id=$3)
      OR EXISTS(SELECT 1 FROM feishu_bindings WHERE app_id=$1 AND tenant_key=$2 AND dm_chat_id=$3)`,[c.appId,c.tenantKey,dmChatId]);
    if (other) throw new ForbiddenException('私聊与原发起人的绑定不匹配。');
    await db.query('UPDATE feishu_bindings SET dm_chat_id=$2 WHERE binding_id=$1',[task.binding_id,dmChatId]);
  }
  const key = [taskId,interactionId,revision,task.binding_id,dmChatId];
  await db.query(`INSERT INTO feishu_private_questions(task_id,interaction_id,revision,binding_id,dm_chat_id)
    VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,key);
  const [grant] = await db.query<{privateRef:string}[]>(`SELECT private_ref AS "privateRef" FROM feishu_private_questions
    WHERE (task_id,interaction_id,revision,binding_id,dm_chat_id)=($1,$2,$3,$4,$5)`,key);
  return grant;
}
