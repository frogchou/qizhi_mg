import {BadRequestException,ConflictException,Inject,Injectable,type OnModuleDestroy} from '@nestjs/common';
import type {DataSource,EntityManager} from 'typeorm';
import {CONTROL_PLANE_DATA_SOURCE} from '../registry/registry.service.js';
import {TaskSchedulerService} from '../tasks/task-scheduler.service.js';
import {TaskService} from '../tasks/tasks.service.js';
import {validateResponse,type TaskInteraction} from '../tasks/task-interaction.service.js';
import {readChannelDelivery} from '../tasks/delivery-content.js';
import type {Assessment,Criterion} from '../tasks/delivery-acceptance.js';
import type {ChannelReviewFence} from '../tasks/feishu-review.js';
import {autonomousAnswer,autonomousNote} from './answers.js';
import {blocked} from './access.js';
import {reviewDecision} from './review.js';

const failure={
  TOKEN_INACTIVE:'所属令牌已停用或到期，已停止自主执行。',
  ACCESS_REVOKED:'已失去执行该工单所需的权限，已停止自主执行。',
  ORDER_TIMEOUT:'完全自主工单超过 24 小时执行时限。',
  INTERACTION_LIMIT:'已达到 5 次自主回答上限，请完善工单要求后重新提交。',
  AUTHORIZATION_REQUIRED:'该操作需要额外授权或本人确认，完全自主模式不能代为授权。',
  MISSING_INPUT:'缺少无法自动补齐的必要资料，请提供资料后重新提交。',
  QUALITY_NOT_PASSED:'交付质量检查未通过，无法在原授权范围内自动返工。请查看工单质检记录。',
  MISSING_DELIVERY:'交付缺少必需内容或文件，未通过自主验收。',
  UNCERTAIN_DELIVERY:'缺少核实必需内容的证据，未通过自主验收。',
  ASSESSMENT_ERROR:'中台未能完成逐项核验，无法确认交付。',
  CORRECTION_LIMIT:'已自动补查或返工两次，仍未满足必需要求。',
  CORRECTION_FAILED:'当前缺项无法在原有授权或可用能力范围内修复。'
};
type Failure=keyof typeof failure;
type Order={id:string;owner:string;revision:number;state:string;lease:Date;blocked:Failure|null};
type Review={id:string;criteria:Criterion[];assessment:Assessment;decision:string|null;repairs:number;
  capabilities:string[];qualityFailed:boolean;canRevise:boolean};



// Limit claims to explicitly enrolled work. Some assembly trials also use qizhi_desktop.
// A question can exist while another node is still running. Wait for the issuing node to yield.
const claim=`WITH due AS (
  SELECT t.id,${blocked} AS blocked FROM tasks t JOIN console_tokens c ON c.id=t.owner_token_id
  WHERE t.execution_mode='fully_autonomous' AND t.state IN
    ('received','planning','planned','running','awaiting_user_input','awaiting_review','stopping')
    AND (t.autonomy_check_at IS NULL OR t.autonomy_check_at<=now())
    AND (t.state IN ('awaiting_review','stopping') OR (${blocked}) IS NOT NULL OR EXISTS (
      SELECT 1 FROM task_interactions q JOIN task_nodes n ON n.id=q.task_node_id
      WHERE q.task_id=t.id AND q.state IN ('pending','answered') AND n.state='awaiting_user_input'))
  ORDER BY t.autonomy_check_at NULLS FIRST,t.created_at LIMIT $1 FOR UPDATE OF t SKIP LOCKED
), claimed AS (
  UPDATE tasks t SET autonomy_check_at=date_trunc('milliseconds',clock_timestamp())+interval '1 minute'
    FROM due d WHERE t.id=d.id RETURNING t.id,t.owner_token_id AS owner,t.revision_number AS revision,
      t.state,t.autonomy_check_at AS lease,d.blocked
) SELECT * FROM claimed`;

async function check(db:EntityManager,o:Order) {
  const [current]=await db.query(`SELECT t.state,${blocked} AS blocked FROM tasks t JOIN console_tokens c ON c.id=t.owner_token_id
    WHERE t.id=$1 AND t.owner_token_id=$2 AND t.revision_number=$3 AND t.execution_mode='fully_autonomous'
      AND t.autonomy_check_at=$4 FOR UPDATE OF t FOR SHARE OF c`,[o.id,o.owner,o.revision,o.lease]);
  if (!current || current.blocked!==o.blocked || !['received','planning','awaiting_review','awaiting_user_input','planned','running'].includes(current.state))
    throw new ConflictException('工单状态或执行授权已变化。');
  return current.state as string;
}

@Injectable()
export class AutonomyWorker implements OnModuleDestroy {
  private timer?:NodeJS.Timeout;
  private stopped=false;
  private readonly active=new Set<Promise<void>>();
  constructor(@Inject(CONTROL_PLANE_DATA_SOURCE) private db:DataSource,
    @Inject(TaskService) private tasks:TaskService,@Inject(TaskSchedulerService) private scheduler:TaskSchedulerService) {}

  start(){
    const poll=async()=>{
      try { await this.runOnce(false); }
      catch { console.warn('完全自主工单扫描失败，将重试。'); }
      if (!this.stopped) this.timer=setTimeout(poll,2000).unref();
    };
    void poll();
  }
  async onModuleDestroy(){
    this.stopped=true;
    clearTimeout(this.timer);
    await Promise.allSettled(this.active);
  }

  async runOnce(wait=true){
    // Resuming one node can run a full assessment. Other orders must keep progressing.
    const capacity=16-this.active.size;
    if (capacity<=0) return;
    const due=await this.db.query<Order[]>(claim,[capacity]);
    const jobs=due.map(order=>{
      const job=this.process(order).finally(()=>this.active.delete(job));
      this.active.add(job);
      return job;
    });
    if (wait) await Promise.all(jobs);
  }

  private async process(order:Order){
      try {
        await this.advance(order);
        await this.db.query('UPDATE tasks SET autonomy_check_at=now() WHERE id=$1 AND autonomy_check_at=$2',[order.id,order.lease]);
      } catch {
        // Another writer may be stopping this order. An expired claim is safe to recover.
        console.warn('完全自主工单等待重新检查。',order.id);
      }
  }

  private async advance(o:Order){
    if (o.state==='stopping') { await this.tasks.stopTask(o.id); return; }
    if (o.blocked) return this.fail(o,o.blocked);
    if (o.state==='awaiting_review') return this.review(o);
    const interactions=await this.tasks.listInteractions(o.id);
    const answered=interactions.find(i=>i.state==='answered');
    if (answered) return this.scheduler.resumeInteraction(o.id,answered.id);
    const q=interactions.find(i=>i.state==='pending');
    if (!q) return;
    const key='autonomy-'+q.id;
    if (q.idempotencyKey && q.idempotencyKey!==key) return;
    if (q.resumeRound>=5 || interactions.filter(i=>i.state==='resumed').length>=5)
      return this.fail(o,'INTERACTION_LIMIT',q);
    const decision=autonomousAnswer(q);
    if ('error' in decision) return this.fail(o,decision.error,q);
    try { validateResponse(q.responseSchema,decision.response); }
    catch (e) {
      if (e instanceof BadRequestException) return this.fail(o,'MISSING_INPUT',q);
      throw e;
    }
    const authorize=async(db:EntityManager)=>{
      const state=await check(db,o);
      if (!['awaiting_user_input','running','planned'].includes(state)) throw new ConflictException();
      const [ready]=await db.query("SELECT 1 FROM task_nodes WHERE id=$1 AND state='awaiting_user_input'",[q.taskNodeId]);
      if (!ready) throw new ConflictException();
    };
    if (q.idempotencyKey===key) await this.db.transaction(async db=>{
      await authorize(db);
      await db.query("UPDATE task_interactions SET idempotency_key=NULL WHERE task_id=$1 AND id=$2 AND state='pending' AND idempotency_key=$3",[o.id,q.id,key]);
    });
    await this.tasks.respondToInteraction({taskId:o.id,interactionId:q.id,response:decision.response,
      message:autonomousNote,idempotencyKey:key},'autonomy',authorize);
  }

  private async review(o:Order){
    const [r]=await this.db.query<Review[]>(`SELECT a.id,a.assessment,a.criteria,a.decision,
      (SELECT count(*)::int FROM task_acceptance_rounds WHERE task_id=t.id AND decision IN ('supplement','revise')) AS repairs,
      t.authorized_capabilities IS NULL AND cardinality(t.authorized_mcp_tools)=0 AS "canRevise",
      nodes.capabilities,nodes.failed AS "qualityFailed"
      FROM tasks t JOIN task_acceptance_rounds a ON a.task_id=t.id AND a.revision_number=t.revision_number
      CROSS JOIN LATERAL (
        SELECT array_agg(DISTINCT n.capability) FILTER (WHERE n.capability IS NOT NULL) AS capabilities,
          bool_or((n.capability='quality.define_and_verify' AND n.output#>>'{output,passed}'='false')
            OR (n.capability='presentation.create' AND
              ((n.output#>'{output,qa}' IS NOT NULL AND n.output#>'{output,qa,passed}' IS DISTINCT FROM 'true'::jsonb)
                OR n.output->'risks' ? 'presentation_qa_not_passed'))) AS failed
        FROM task_plans p JOIN task_nodes n ON n.plan_id=p.id WHERE p.task_id=t.id AND p.version=t.current_plan_version
      ) nodes
      WHERE t.id=$1 AND t.revision_number=$2 ORDER BY a.round DESC LIMIT 1`,[o.id,o.revision]);
    if (!r || r.decision) return this.fail(o,'ASSESSMENT_ERROR');
    const delivery=await readChannelDelivery(this.db,o.id);
    const result=reviewDecision(r.criteria,r.assessment,!!delivery.answers.length || delivery.files.some(f=>f.size>0));
    const fence:ChannelReviewFence={source:'autonomy',ownerTokenId:o.owner,revisionNumber:o.revision,
      authorize:async db=>{if (await check(db,o)!=='awaiting_review') throw new ConflictException();}};
    if (result==='error') return this.fail(o,'ASSESSMENT_ERROR');
    if (!r.qualityFailed && (result==='accept'||result==='subjective')) {
      const notes=[r.assessment.warning,result==='subjective'?'审美偏好未能客观核实。':''].filter(Boolean);
      if (notes.length) fence.note='通过但有提醒。'+notes.join(' ');
      await this.tasks.approveTask(o.id,r.id,fence);
      return;
    }
    if (r.repairs>=2) return this.fail(o,'CORRECTION_LIMIT');
    const caps=r.capabilities??[];
    try {
      // Preserve the original retrieval route. Never turn internal context into a web search.
      if (caps.length===1 && ['research.web','knowledge.retrieve'].includes(caps[0])) {
        await this.tasks.reviewTask(o.id,'supplement',r.id,fence);
        return;
      }
      // Only re-plan known content production workflows with no external-write or MCP grant.
      if (r.canRevise && caps.length && caps.every(c=>['presentation.create','document.analyze','quality.define_and_verify',
        'knowledge.retrieve','research.web'].includes(c)) && caps.some(c=>['presentation.create','document.analyze'].includes(c))) {
        await this.tasks.requestRevision(o.id,{decision:'revise',reviewId:r.id,
          message:'依据原始要求修复上一轮核验缺项，沿用已核实的内容和文件，不扩大授权。'},'autonomy-revise-'+r.id,fence);
        return;
      }
    } catch (error) {
      if (!(error instanceof ConflictException || error instanceof BadRequestException)) throw error;
      return this.fail(o,'CORRECTION_FAILED');
    }
    if(r.qualityFailed)return this.fail(o,'QUALITY_NOT_PASSED');
    return this.fail(o,result==='uncertain'?'UNCERTAIN_DELIVERY':'MISSING_DELIVERY');
  }

  private async fail(o:Order,code:Failure,q?:TaskInteraction) {
    // Store the reason under the stop lock. Recovery can drain instances after a crash
    // without classifying this as a user cancellation or sending a premature result.
    await this.tasks.stopTask(o.id,async db=>{
      const state=await check(db,o);
      if (!o.blocked && !q && state!=='awaiting_review') throw new ConflictException();
      if (q) {
        const [pending]=await db.query(`SELECT 1 FROM task_interactions WHERE task_id=$1 AND id=$2 AND state='pending'
          AND (idempotency_key IS NULL OR idempotency_key=$3) FOR UPDATE`,[o.id,q.id,'autonomy-'+q.id]);
        if (!pending) throw new ConflictException();
      }
      await db.query('UPDATE tasks SET autonomy_failure_code=$2,autonomy_failure_message=$3 WHERE id=$1',[o.id,code,failure[code]]);
    });
  }
}
