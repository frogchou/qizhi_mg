import {BadRequestException,Body,Controller,Inject,Post,UseGuards} from '@nestjs/common';
import type {DataSource} from 'typeorm';
import {canDeliverScheduled} from './delivery-access.js';
import {FeishuServiceGuard,id,record,tenant} from '../intake/scope.js';
import {CONTROL_PLANE_DATA_SOURCE} from '../registry/registry.service.js';

@Controller('/v1/intake/feishu/scheduled')
@UseGuards(FeishuServiceGuard)
export class ScheduledFeishuController {
  constructor(@Inject(CONTROL_PLANE_DATA_SOURCE) private db:DataSource) {}

  // This claim is the point of no automatic retry. A lost response may mean Feishu accepted the text.
  @Post('next') next(@Body() data:unknown) {
    const {appId,tenantKey}=tenant(record(data));
    return this.db.transaction(async db=>{
      const [m]=await db.query(`SELECT m.id,m.run_id,m.body,r.feishu_binding,s.owner_id
        FROM schedule_feishu_messages m JOIN schedule_runs r ON r.id=m.run_id
        JOIN order_schedules s ON s.id=r.schedule_id
        WHERE m.state='queued' AND NOT EXISTS (SELECT 1 FROM schedule_feishu_messages prev
          WHERE prev.run_id=m.run_id AND prev.part<m.part AND prev.state<>'sent')
        ORDER BY m.created_at,m.part LIMIT 1 FOR UPDATE OF m SKIP LOCKED`);
      if (!m) return {message:null};
      const [b]=await db.query(`SELECT b.open_id FROM feishu_bindings b JOIN console_tokens u ON u.id=b.token_id
        WHERE b.app_id=$1 AND b.tenant_key=$2 AND b.binding_id=$3 AND u.id=$4 AND u.role='user'
        AND u.enabled AND (u.expires_at IS NULL OR u.expires_at>clock_timestamp()) FOR SHARE OF b,u`,
        [appId,tenantKey,m.feishu_binding,m.owner_id]);
      if (!b || !await canDeliverScheduled(db,m.run_id,'feishu',m.feishu_binding)) {
        await db.query("UPDATE schedule_feishu_messages SET state='cancelled' WHERE run_id=$1 AND state='queued'",[m.run_id]);
        return {message:null};
      }
      await db.query("UPDATE schedule_feishu_messages SET state='sending',started_at=now() WHERE id=$1",[m.id]);
      return {message:{id:m.id,openId:b.open_id,text:m.body}};
    });
  }

  @Post('finish') async finish(@Body() data:unknown) {
    const body=record(data);
    tenant(body);
    const outcome=body.outcome;
    if (outcome!=='sent' && outcome!=='unknown' && outcome!=='failed') throw new BadRequestException('无效的飞书回执。');
    const receipt=outcome==='sent'?id(body.receipt,'receipt'):null;
    const [updated]=await this.db.query(`WITH changed AS (
      UPDATE schedule_feishu_messages SET state=$2,receipt=$3
      WHERE id::text=$1 AND (state='sending' OR (state='unknown' AND $2='sent') OR state=$2)
      RETURNING id) SELECT id FROM changed`,[id(body.id,'id'),outcome,receipt]);
    return {recorded:!!updated};
  }
}
