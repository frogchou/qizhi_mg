import { BadRequestException, ConflictException, Inject, Injectable } from '@nestjs/common';
import type { DataSource, EntityManager } from 'typeorm';
import { CONTROL_PLANE_DATA_SOURCE } from '../registry/registry.service.js';
import { TaskService } from '../tasks/tasks.service.js';
import { Command, digest, eventDate, id, origin, revision, str, tenant, type Body, type Chat } from './scope.js';

@Injectable()
export class FeishuOperations {
  constructor(@Inject(CONTROL_PLANE_DATA_SOURCE) private db: DataSource, @Inject(TaskService) private tasks: TaskService) {}
  async stop(c: Chat, b: Body) {
    const taskId = id(b.taskId,'taskId'), expectedRevision = revision(b.revision), occurredAt = eventDate(b.occurredAt);
    return this.tasks.stopTask(taskId, async manager => {
      const task = await origin(manager,c,taskId,true,occurredAt);
      if (task.revision_number !== expectedRevision) throw new ConflictException('工单修订已变化，请使用最新工单卡。');
    });
  }
  async review(c: Chat, b: Body) {
    const taskId = id(b.taskId,'taskId'), number = revision(b.revision), key = id(b.operationKey,'operationKey');
    const decision = b.decision;
    if ((decision !== 'accept' && decision !== 'revise') || !Object.hasOwn(b,'reviewId')) throw new BadRequestException('请提交验收决定和当前轮次。');
    const reviewId = b.reviewId === null ? undefined : id(b.reviewId,'reviewId');
    const message = b.message === undefined || b.message === '' ? undefined : str(b.message,'message',4000);
    const command = new Command<{state:string}>(c,'review',key,{taskId,number,reviewId,decision,message});
    const fence = {revisionNumber:number,key:'feishu-'+digest(key),releaseToGroup:c.chatType==='group' && decision==='accept',
      authorize:async (db: EntityManager) => {
        await origin(db,c,taskId,true);
        await command.prior(db);
      },
      committed:async (db: EntityManager) => {
        if (decision==='revise' && c.chatType==='group') await db.query('INSERT INTO feishu_public_revisions(task_id,revision) VALUES($1,$2)',[taskId,number+1]);
        await command.save(db,{state:decision==='accept'?'accepted':'planning'});
      }};
    if (decision === 'revise') return {state:(await this.tasks.requestRevision(taskId,{decision,reviewId,message},fence.key,fence)).state};
    return {state:(await this.tasks.reviewTask(taskId,'accept',reviewId,fence)).state};
  }
  async list(b: Body) {
    const {appId,tenantKey} = tenant(b);
    const after = b.after === undefined ? '' : id(b.after,'after'), limit = b.limit ?? 100;
    if (typeof limit !== 'number' || !Number.isInteger(limit) || limit<1 || limit>500) throw new BadRequestException('分页大小须为 1 到 500。');
    const items = await this.db.query(`SELECT o.task_id AS "taskId",o.app_id AS "appId",o.tenant_key AS "tenantKey",o.chat_id AS "chatId",
      o.chat_type AS "chatType",o.open_id AS "openId" FROM feishu_origins o JOIN tasks t ON t.id=o.task_id
      JOIN feishu_bindings b ON b.binding_id=o.binding_id AND b.app_id=o.app_id AND b.tenant_key=o.tenant_key AND b.open_id=o.open_id AND b.token_id=o.owner_token_id
      JOIN console_tokens u ON u.id=b.token_id AND u.role='user' AND u.enabled AND (u.expires_at IS NULL OR u.expires_at>clock_timestamp())
      LEFT JOIN feishu_groups g ON g.app_id=o.app_id AND g.tenant_key=o.tenant_key AND g.chat_id=o.chat_id
      WHERE o.app_id=$1 AND o.tenant_key=$2 AND o.task_id>$3 AND (o.chat_type='p2p' OR g.active)
      AND (t.state NOT IN ('accepted','planning_failed','failed','cancelled') OR t.updated_at>now()-interval '7 days'
        OR (t.state='accepted' AND (o.chat_type='p2p' OR EXISTS(SELECT 1 FROM feishu_releases r WHERE r.task_id=t.id AND r.revision=t.revision_number))
          AND (NOT EXISTS(SELECT 1 FROM feishu_delivery_manifests m WHERE m.task_id=t.id AND m.revision=t.revision_number)
            OR EXISTS(SELECT 1 FROM feishu_delivery_items i WHERE i.task_id=t.id AND i.revision=t.revision_number AND i.receipt_id IS NULL))))
      ORDER BY o.task_id LIMIT $4`,[appId,tenantKey,after,limit+1]);
    return {items:items.slice(0,limit),...(items.length>limit?{next:items[limit-1].taskId}:{})};
  }
  async heartbeat(b: Body) {
    const {appId,tenantKey} = tenant(b);
    if (typeof b.connected !== 'boolean' || !['available','unverified','mention_only'].includes(String(b.groupMessages))) {
      throw new BadRequestException('无效的渠道连接或权限状态。');
    }
    const details = b.details ?? [];
    if (!Array.isArray(details) || details.length>32) throw new BadRequestException('渠道诊断格式无效。');
    await this.db.query(`INSERT INTO feishu_gateway_health(app_id,tenant_key,connected,group_messages,details)
      VALUES($1,$2,$3,$4,$5) ON CONFLICT (app_id,tenant_key) DO UPDATE SET connected=excluded.connected,
      group_messages=excluded.group_messages,details=excluded.details,checked_at=clock_timestamp()`,
      [appId,tenantKey,b.connected,b.groupMessages,details.map(x=>str(x,'details',512))]);
    return {ok:true};
  }
}
