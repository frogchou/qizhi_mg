import {BadRequestException,Body,ConflictException,Controller,Get,Inject,NotFoundException,Param,Post,Query,UseGuards} from '@nestjs/common';
import type {DataSource,EntityManager} from 'typeorm';
import {CurrentToken,TokenAuthGuard} from '../config/auth.guard.js';
import type {ConsoleToken} from '../config/console-tokens.js';
import {CONTROL_PLANE_DATA_SOURCE} from '../registry/registry.service.js';
import {record,str} from '../intake/scope.js';
import {destinations,nextTime,type Channel,type Schedule} from './schedule.js';

const visible = '(s.owner_id=$1 OR $2::boolean)';
const scope = (user:ConsoleToken) => [user.id,user.role==='admin'];
async function find(db:Pick<EntityManager,'query'>, user:ConsoleToken, id:string, lock=false) {
  const [row]=await db.query<Schedule[]>(`SELECT s.* FROM order_schedules s WHERE ${visible} AND s.id::text=$3
    ${lock?'FOR UPDATE':''}`,[...scope(user),id]);
  if (!row) throw new NotFoundException('定时任务不存在。');
  return row;
}

@Controller('/v1/schedules')
@UseGuards(TokenAuthGuard)
export class ScheduleController {
  constructor(@Inject(CONTROL_PLANE_DATA_SOURCE) private db:DataSource) {}

  @Get() async list(@CurrentToken() user:ConsoleToken) {
    const [items,owners]=await Promise.all([
      this.db.query(`SELECT s.id,s.goal,s.cron,s.channels,s.enabled,s.version,s.owner_id AS "ownerId",
        s.next_at AS "nextAt",u.name AS "ownerName",a.name AS "updatedBy",s.updated_at AS "updatedAt",
        r.due_at AS "lastAt",r.error,t.state AS "lastState",t.execution_mode AS "executionMode",t.autonomy_failure_message AS "failureMessage"
        FROM order_schedules s JOIN console_tokens u ON u.id=s.owner_id JOIN console_tokens a ON a.id=s.updated_by
        LEFT JOIN LATERAL (SELECT due_at,task_id,error FROM schedule_runs WHERE schedule_id=s.id ORDER BY due_at DESC LIMIT 1) r ON true
        LEFT JOIN tasks t ON t.id=r.task_id WHERE ${visible} ORDER BY s.enabled DESC,s.next_at,s.id`,scope(user)),
      this.db.query(`SELECT u.id,u.name,e.id IS NOT NULL AS email,f.binding_id IS NOT NULL AS feishu
        FROM console_tokens u LEFT JOIN email_bindings e ON e.token_id=u.id
        LEFT JOIN feishu_bindings f ON f.token_id=u.id AND f.app_id=$3 AND f.tenant_key=$4
        WHERE (u.id=$1 OR $2::boolean) AND u.role='user' AND u.enabled AND (u.expires_at IS NULL OR u.expires_at>now())
        ORDER BY u.name,u.id`,[...scope(user),process.env.MG_FEISHU_APP_ID??'',process.env.MG_FEISHU_TENANT_KEY??''])
    ]);
    return {items,owners};
  }

  @Post() create(@CurrentToken() user:ConsoleToken,@Body() data:unknown) {
    return this.save(user,data);
  }
  @Post(':id') update(@CurrentToken() user:ConsoleToken,@Param('id') id:string,@Body() data:unknown) {
    return this.save(user,data,id);
  }

  private save(user:ConsoleToken,data:unknown,id?:string) {
    const body=record(data);
    return this.db.transaction(async db=>{
      const old=id ? await find(db,user,id,true) : undefined;
      if (old && old.version!==body.version) throw new ConflictException('该计划已更改，请刷新后重试。');
      const allowed=['cron','goal','channels','enabled',...(old?['version']:user.role==='admin'?['ownerId']:[])];
      if (Object.keys(body).some(k=>!allowed.includes(k))) throw new BadRequestException('包含不支持的定时任务字段。');
      const owner=old?.owner_id ?? (user.role==='admin'?str(body.ownerId,'所属用户'):user.id);
      const cron=str(body.cron??old?.cron,'执行时间',120).trim().replace(/\s+/g,' ');
      const goal=str(body.goal??old?.goal,'工单内容',20000).trim();
      const channels=body.channels??old?.channels;
      const enabled=body.enabled??old?.enabled??true;
      if (typeof enabled!=='boolean' || !Array.isArray(channels) || !channels.length || channels.length>2 ||
          new Set(channels).size!==channels.length || channels.some(c=>c!=='email' && c!=='feishu'))
        throw new BadRequestException('请检查启用状态和反馈方式。');
      const dest=await destinations(db,owner);
      if ((!old || enabled) && (!dest || channels.some((c:Channel)=>!dest[c])))
        throw new BadRequestException('请确认所属个人令牌有效，并已绑定所选反馈方式。');
      const [{now}]=await db.query('SELECT clock_timestamp() AS now');
      const next=nextTime(cron,now);
      const args=[owner,cron,goal,channels,enabled,next,user.id];
      const [saved]=old ? await db.query(`WITH changed AS (
        UPDATE order_schedules SET cron=$2,goal=$3,channels=$4,enabled=$5,next_at=$6,updated_by=$7,
          updated_at=now(),version=version+1 WHERE id=$8 AND owner_id=$1 RETURNING id,version,next_at
        ) SELECT id,version,next_at AS "nextAt" FROM changed`,[...args,old.id])
        : await db.query(`INSERT INTO order_schedules(owner_id,cron,goal,channels,enabled,next_at,updated_by)
          VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id,version,next_at AS "nextAt"`,args);
      return saved;
    });
  }

  @Get(':id/runs') async history(@CurrentToken() user:ConsoleToken,@Param('id') id:string,@Query('before') before?:string) {
    await find(this.db,user,id);
    if (before!==undefined && (typeof before!=='string' || !Number.isFinite(Date.parse(before)))) throw new BadRequestException('无效的分页时间。');
    const items=await this.db.query(`SELECT r.due_at AS "dueAt",r.started_at AS "startedAt",r.goal,r.channels,r.error,
        t.id AS "taskId",t.state,t.execution_mode AS "executionMode",t.autonomy_failure_message AS "failureMessage",t.updated_at AS "taskUpdatedAt",
        CASE WHEN r.email_binding IS NULL THEN 'cancelled' ELSE coalesce(m.state,CASE WHEN r.processed_at IS NULL THEN 'waiting' ELSE 'cancelled' END) END AS email,
        CASE WHEN r.feishu_binding IS NULL THEN 'cancelled' ELSE coalesce(f.state,CASE WHEN r.processed_at IS NULL THEN 'waiting' ELSE 'cancelled' END) END AS feishu
      FROM schedule_runs r LEFT JOIN tasks t ON t.id=r.task_id
      LEFT JOIN email_outbox m ON m.event_key='schedule:'||r.id::text
      LEFT JOIN LATERAL (SELECT state FROM schedule_feishu_messages WHERE run_id=r.id
        ORDER BY (state='sent'),part LIMIT 1) f ON true
      WHERE r.schedule_id=$1 AND ($2::timestamptz IS NULL OR r.due_at<$2)
      ORDER BY r.due_at DESC LIMIT 21`,[id,before?new Date(before):null]);
    return {items:items.slice(0,20),more:items.length>20};
  }
}
