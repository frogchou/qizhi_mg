import {Inject,Injectable,type OnModuleDestroy} from '@nestjs/common';
import type {DataSource,EntityManager} from 'typeorm';
import {CONTROL_PLANE_DATA_SOURCE} from '../registry/registry.service.js';
import {TaskService} from '../tasks/tasks.service.js';
import {readChannelDelivery} from '../tasks/delivery-content.js';
import {queueMail} from '../email/mail-queue.js';
import {destinations,nextTime,type Schedule} from './schedule.js';

class Superseded extends Error {}
class Unavailable extends Error {}

async function lockDue(db:EntityManager,s:Schedule) {
  const [row]=await db.query(`SELECT clock_timestamp() AS now FROM order_schedules
    WHERE id=$1 AND version=$2 AND enabled AND next_at=$3 AND next_at<=now() FOR UPDATE`,[s.id,s.version,s.next_at]);
  if (!row) throw new Superseded();
  return row.now as Date;
}

async function saveRun(db:EntityManager,s:Schedule,now:Date,taskId:string|null,error:string|null,
                       email:string|null=null,feishu:string|null=null) {
  await db.query(`INSERT INTO schedule_runs(schedule_id,due_at,goal,channels,task_id,error,email_binding,feishu_binding,processed_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,CASE WHEN $5::text IS NULL THEN now() END)`,
    [s.id,s.next_at,s.goal,s.channels,taskId,error,email,feishu]);
  // Coalesce missed intervals into one order after downtime.
  await db.query('UPDATE order_schedules SET next_at=$2 WHERE id=$1',[s.id,nextTime(s.cron,now)]);
}

const terminal:Record<string,string>={accepted:'已通过验收',failed:'执行失败',planning_failed:'编排失败',cancelled:'已取消'};

@Injectable()
export class ScheduleWorker implements OnModuleDestroy {
  private timer?:NodeJS.Timeout;
  private stopped=false;
  constructor(@Inject(CONTROL_PLANE_DATA_SOURCE) private db:DataSource,@Inject(TaskService) private tasks:TaskService) {}

  start() {
    const poll=async()=>{
      try { await this.runOnce(); }
      catch { console.warn('定时任务扫描失败，将重试。'); }
      if (!this.stopped) this.timer=setTimeout(poll,5000).unref();
    };
    void poll();
  }
  onModuleDestroy() { this.stopped=true; clearTimeout(this.timer); }

  async runOnce() {
    const due=await this.db.query<Schedule[]>(`SELECT * FROM order_schedules
      WHERE enabled AND next_at<=now() ORDER BY next_at LIMIT 32`);
    for (const row of due) {
      try { await this.submit(row); }
      catch { console.warn('定时任务未能登记执行记录，将重试。',row.id); }
    }
    const finished=await this.db.query<{id:string}[]>(`SELECT r.id FROM schedule_runs r JOIN tasks t ON t.id=r.task_id
      WHERE r.processed_at IS NULL AND t.state=ANY($1) ORDER BY r.started_at LIMIT 64`,[Object.keys(terminal)]);
    for (const run of finished) {
      try { await this.publish(run.id); }
      catch { console.warn('定时工单结果入队失败，将重试。',run.id); }
    }
    await this.db.query(`UPDATE schedule_feishu_messages SET state='unknown'
      WHERE state='sending' AND started_at < now()-interval '5 minutes'`);
  }

  private async submit(s:Schedule) {
    let now:Date, email:string|null=null, feishu:string|null=null;
    try {
      await this.tasks.createChannelTask('scheduled',{
        goal:s.goal,uploadSubject:'schedule:'+s.id,
        prepare:async db=>{
          now=await lockDue(db,s);
          const dest=await destinations(db,s.owner_id);
          if (!dest) throw new Unavailable('所属令牌已停用或到期');
          if (s.channels.includes('email')) email=dest.email;
          if (s.channels.includes('feishu')) feishu=dest.feishu;
          if (!email && !feishu) throw new Unavailable('所选反馈方式均已解绑');
          return {ownerTokenId:s.owner_id};
        },
        commit:(db,taskId)=>saveRun(db,s,now,taskId,null,email,feishu)
      });
    } catch (error) {
      if (error instanceof Superseded) return;
      // The task may already have committed before post-creation logging failed.
      await this.db.transaction(async db=>{
        const current=await lockDue(db,s);
        await saveRun(db,s,current,null,error instanceof Unavailable?error.message:'创建工单失败');
      }).catch(e=>{if (!(e instanceof Superseded)) throw e;});
    }
  }

  private publish(id:string) {
    return this.db.transaction(async db=>{
      const [r]=await db.query(`SELECT r.*,s.owner_id,t.state,t.autonomy_failure_message,
          accepted.assessment->>'warning' AS warning, accepted.assessment->>'review'='true' AS subjective
        FROM schedule_runs r
        JOIN order_schedules s ON s.id=r.schedule_id
        JOIN tasks t ON t.id=r.task_id AND t.owner_token_id=s.owner_id AND t.source_system='scheduled'
        LEFT JOIN LATERAL (SELECT a.assessment FROM task_acceptance_rounds a
          WHERE a.task_id=t.id AND a.revision_number=t.revision_number AND a.decision='accept'
            AND t.execution_mode='fully_autonomous' AND t.state='accepted' ORDER BY a.round DESC LIMIT 1) accepted ON true
        WHERE r.id=$1 AND r.processed_at IS NULL FOR UPDATE OF r SKIP LOCKED FOR SHARE OF t`,[id]);
      if (!r || !terminal[r.state]) return;
      const dest=await destinations(db,r.owner_id);
      const email=dest?.email && dest.email===r.email_binding;
      const feishu=dest?.feishu && dest.feishu===r.feishu_binding;
      if (email || feishu) {
        const result=r.state==='accepted'?await readChannelDelivery(db,r.task_id):null;
        const subject='栖知定时工单 · '+terminal[r.state];
        const reason=r.autonomy_failure_message ?? (r.state==='failed'?'工单执行未完成，请查看工单中的节点记录。':
          r.state==='planning_failed'?'中台未能生成可执行的计划，请检查工单要求及可用能力。':'');
        const notes=[r.warning,r.subjective?'审美偏好未能客观核实。':''].filter(Boolean);
        const body=[subject,'工单 '+r.task_id,reason,notes.length?'通过但有提醒。'+notes.join(' '):'',...(result?.answers.map(a=>a.body)??[]),
          result?.files.length?'交付文件请在控制台下载：'+result.files.map(f=>f.filename).join('、'):'',
          '请在栖知控制台的「定时任务 → 执行记录」查看详情。此通知无需回复。'].filter(Boolean).join('\n\n');
        if (email && dest.address)
          await queueMail(db,'schedule:'+id,dest.address,dest.email,'note',null,null,{subject,markdown:body});
        if (feishu) {
          // Split on Unicode code points and keep each message below the text payload limit.
          const chars=Array.from(body);
          const parts=Math.ceil(chars.length/3000);
          const messages=Array.from({length:parts},(_,i)=>
            (parts>1?'（'+(i+1)+'/'+parts+'）\n':'')+chars.slice(i*3000,(i+1)*3000).join(''));
          await db.query(`INSERT INTO schedule_feishu_messages(run_id,part,body)
            SELECT $1,part,body FROM unnest($2::text[]) WITH ORDINALITY m(body,part)`,[id,messages]);
        }
      }
      await db.query('UPDATE schedule_runs SET processed_at=now() WHERE id=$1',[id]);
    });
  }
}
