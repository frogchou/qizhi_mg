import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import type { DataSource } from 'typeorm';
import { CONTROL_PLANE_DATA_SOURCE } from '../registry/registry.service.js';
import { buildTaskDelivery } from '../tasks/delivery-content.js';
import { TaskArtifactService } from '../tasks/task-artifact.service.js';
import { publishFeishuMemory, revokeFeishuMemory } from '../transactions/feishu-memory.js';
import { projectQuestion } from './material-templates.js';
import { openPrivateQuestion, pendingQuestion, pendingQuestions, publicSources, questionOrigin, questionTarget } from './questions.js';
import { chatKey, id, lock, origin, revision, type Body, type Chat, type Origin, type Sql } from './scope.js';

type FileItem = {id:string;kind:'file';filename:string};
type TextItem = {id:string;kind:'text';text:string};
type Item = FileItem|TextItem;
type Stored = {id:string;body:string|null;artifact_id:string|null;filename:string|null;receipt_id:string|null};

async function deliverables(db: Sql, taskId: string): Promise<Item[]> {
  const [task] = await db.query('SELECT state,revision_number,current_plan_version,planner_summary FROM tasks WHERE id=$1',[taskId]);
  const plans = await db.query('SELECT id,version FROM task_plans WHERE task_id=$1 ORDER BY version',[taskId]);
  const nodes = await db.query(`SELECT n.id,n.plan_id,n.state,n.node_key,n.capability,n.output,n.depends_on FROM task_nodes n
    JOIN task_plans p ON p.id=n.plan_id WHERE p.task_id=$1 AND NOT EXISTS
    (SELECT 1 FROM task_capability_calls c WHERE c.child_node_id=n.id) ORDER BY n.created_at,n.id`,[taskId]);
  const artifacts = await db.query(`SELECT id,task_node_id,original_path,file_name,sha256,revision FROM task_artifacts
    WHERE task_id=$1 ORDER BY created_at,id`,[taskId]);
  const revisions = await db.query('SELECT revision_number,plan_version FROM task_revisions WHERE task_id=$1',[taskId]);
  const acceptanceRounds = await db.query('SELECT revision_number,round,assessment FROM task_acceptance_rounds WHERE task_id=$1',[taskId]);
  const result = buildTaskDelivery({task,plans,nodes,artifacts,revisions,acceptanceRounds});
  const files:FileItem[] = result.artifactIds.map(id => ({kind:'file',id,filename:artifacts.find((f:{id:string})=>f.id===id).file_name}));
  return [...result.answers.map((answer,i):TextItem=>({kind:'text',id:'text-'+i,text:answer.body})),...files];
}
async function released(db: Sql, c: Chat, task: Origin) {
  if (task.state !== 'accepted') return false;
  if (c.chatType === 'p2p') return true;
  return !!(await db.query('SELECT 1 FROM feishu_releases WHERE task_id=$1 AND revision=$2',[task.task_id,task.revision_number])).length;
}
async function manifest(db: Sql, task: Origin) {
  const key = [task.task_id,task.revision_number];
  const [newManifest] = await db.query(`INSERT INTO feishu_delivery_manifests(task_id,revision) VALUES($1,$2)
    ON CONFLICT DO NOTHING RETURNING task_id`,key);
  if (newManifest) {
    for (const item of await deliverables(db,task.task_id)) await db.query(`INSERT INTO feishu_delivery_items(task_id,revision,id,body,artifact_id,filename)
      VALUES($1,$2,$3,$4,$5,$6)`,[...key,item.id,item.kind==='text'?item.text:null,item.kind==='file'?item.id:null,item.kind==='file'?item.filename:null]);
  }
  return db.query<Stored[]>('SELECT id,body,artifact_id,filename,receipt_id FROM feishu_delivery_items WHERE task_id=$1 AND revision=$2 ORDER BY id',key);
}
function project(row: Stored):Item {
  return row.artifact_id ? {id:row.id,kind:'file',filename:row.filename!} : {id:row.id,kind:'text',text:row.body!};
}

@Injectable()
export class FeishuDelivery {
  constructor(@Inject(CONTROL_PLANE_DATA_SOURCE) private db: DataSource, @Inject(TaskArtifactService) private artifacts: TaskArtifactService) {}
  async status(c: Chat, b: Body) {
    const taskId = id(b.taskId,'taskId'), forDelivery = b.forDelivery === true;
    return this.db.transaction(async db => {
      const task = await origin(db,c,taskId,forDelivery);
      const reviewing = task.state === 'awaiting_review';
      const release = await released(db,c,task);
      const [round] = reviewing || (forDelivery && release) ? await db.query(`SELECT id,decision FROM task_acceptance_rounds
        WHERE task_id=$1 AND revision_number=$2 ORDER BY round DESC LIMIT 1`,[taskId,task.revision_number]) : [];
      const questions = await pendingQuestions(db,task), personal = c.chatType === 'p2p';
      const show = personal || (questions.length > 0 && await publicSources(db,task));
      const interactions = questions.map(q=>projectQuestion(q,personal,show));
      // The original conversation can review the same primary deliverables as the desktop. Question grants remain separate.
      const preview = reviewing ? await deliverables(db,taskId) : [];
      const records = release ? await manifest(db,task) : [];
      const reviewItems = reviewing ? preview : forDelivery && release ? records.map(project) : undefined;
      const deliveries = records.filter(r => forDelivery ? !r.receipt_id : c.chatType==='p2p' || r.receipt_id).map(project);
      const text = preview.filter((i):i is TextItem=>i.kind==='text').map(i=>i.text).join('\n\n');
      const previewFiles = preview.filter((i):i is FileItem=>i.kind==='file').map(({id,filename})=>({id,filename}));
      return {taskId,state:task.state,revision:task.revision_number,reviewId:round && (reviewing ? !round.decision : round.decision==='accept') ? round.id : null,
        interactions,deliveries,...(reviewItems ? {reviewItems} : {}),...(text?{preview:text.slice(0,4000)}:{}),...(previewFiles.length?{previewFiles}:{})};
    });
  }
  async privateQuestion(c: Chat, b: Body) {
    return this.db.transaction(db => openPrivateQuestion(db,c,b));
  }
  async question(c: Chat, b: Body) {
    const target = questionTarget(b);
    return this.db.transaction(async db => {
      const task = await questionOrigin(db,c,target);
      const q = await pendingQuestion(db,task,target.interactionId), personal = c.chatType === 'p2p';
      return {interaction:projectQuestion(q,personal,personal || await publicSources(db,task))};
    });
  }
  async file(c: Chat, b: Body) {
    const taskId = id(b.taskId,'taskId'), number = revision(b.revision), itemId = id(b.deliveryId,'deliveryId');
    return this.db.transaction(async db => {
      if (b.interactionId !== undefined || b.privateRef !== undefined) {
        if (b.preview !== true) throw new BadRequestException('待补项文件须使用问题预览。');
        const target = questionTarget(b), task = await questionOrigin(db,c,{...target,owner:true});
        const q = await pendingQuestion(db,task,target.interactionId);
        if (c.chatType !== 'p2p' || !q.review_files.some(f => f.id===itemId)) throw new NotFoundException('此会话没有这份待确认文件。');
        return this.artifacts.openForDownload(taskId,itemId,db);
      }
      const task = await origin(db,c,taskId,true);
      if (task.revision_number !== number) throw new ConflictException('交付版本已经变化。');
      if (b.preview === true) {
        const files = task.state === 'awaiting_review' ? await deliverables(db,taskId) : [];
        if (!files.some(f => f.kind==='file' && f.id===itemId)) throw new NotFoundException('此会话没有这份预览。');
      } else {
        const items = await released(db,c,task) ? await manifest(db,task) : [];
        if (!items.some(f => f.artifact_id===itemId)) throw new NotFoundException('此会话没有该文件交付项。');
      }
      return this.artifacts.openForDownload(taskId,itemId,db);
    });
  }
  async receipt(c: Chat, b: Body) {
    const taskId = id(b.taskId,'taskId'), number = revision(b.revision), itemId = id(b.deliveryId,'deliveryId');
    const messageId = id(b.messageId,'messageId');
    return this.db.transaction(async db => {
      const task = await origin(db,c,taskId,true);
      if (task.revision_number !== number || !(await released(db,c,task))) throw new ConflictException('当前修订尚未获准交付。');
      const [item] = await db.query<Stored[]>('SELECT * FROM feishu_delivery_items WHERE task_id=$1 AND revision=$2 AND id=$3 FOR UPDATE',
        [taskId,number,itemId]);
      if (!item) throw new NotFoundException('交付项不存在。');
      if (item.receipt_id && item.receipt_id !== messageId) throw new ConflictException('交付项已有其他回执。');
      if (!item.receipt_id) {
        await lock(db,['receipt',c.appId,c.tenantKey,messageId]);
        const [used] = await db.query('SELECT 1 FROM feishu_delivery_items WHERE receipt_app_id=$1 AND receipt_tenant_key=$2 AND receipt_id=$3',
          [c.appId,c.tenantKey,messageId]);
        if (used) throw new ConflictException('此飞书回执已用于其他交付项。');
        await db.query('UPDATE feishu_delivery_items SET receipt_id=$4,receipt_app_id=$5,receipt_tenant_key=$6 WHERE task_id=$1 AND revision=$2 AND id=$3',
          [taskId,number,itemId,messageId,c.appId,c.tenantKey]);
        if (task.transaction_id) {
          await publishFeishuMemory(db,{transactionId:task.transaction_id,taskId,kind:'delivery',sourceKey:'delivery:'+taskId+':'+itemId,
            version:String(number),sourceMessageId:messageId,actorOpenId:task.open_id,receiptId:messageId,
            summary:item.body ?? item.filename!,...(item.artifact_id?{artifactId:item.artifact_id}:{})});
          const [withdrawn] = await db.query("SELECT 1 FROM feishu_withdrawals WHERE app_id=$1 AND tenant_key=$2 AND chat_id=$3 AND message_id=$4 AND version=''",
            [...chatKey(c),messageId]);
          if (withdrawn) await revokeFeishuMemory(db,task.transaction_id,messageId);
        }
      }
      return {received:true};
    });
  }
}
