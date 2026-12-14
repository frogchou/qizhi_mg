import {BadRequestException,ConflictException,Inject,Injectable,type OnModuleDestroy} from '@nestjs/common';
import type {DataSource,EntityManager} from 'typeorm';
import {ConsoleTokens} from '../config/console-tokens.js';
import {CONTROL_PLANE_DATA_SOURCE} from '../registry/registry.service.js';
import {type TaskInteraction,validateResponse} from '../tasks/task-interaction.service.js';
import {TaskSchedulerService} from '../tasks/task-scheduler.service.js';
import {TaskService} from '../tasks/tasks.service.js';
import {automaticAnswer,automaticNote} from '../../../api-gateway/src/answers.js';

type DueOrder={id:string;owner:string;state:string;revision:number;review:string|null};
const takeDue=`WITH due AS (
  SELECT g.task_id FROM api_gateway_orders g
    JOIN tasks t ON t.id=g.task_id AND t.owner_token_id=g.owner_token_id AND t.source_system='api'
    JOIN console_tokens c ON c.id=g.owner_token_id AND c.enabled AND (c.expires_at IS NULL OR c.expires_at>now())
    WHERE g.next_check_at<=now() AND (
      t.state='awaiting_review' OR (t.state='stopping' AND g.failure_code IS NOT NULL)
      OR (t.state IN ('awaiting_user_input','running','planned') AND EXISTS (
        SELECT 1 FROM task_interactions i WHERE i.task_id=t.id AND i.state IN ('pending','answered'))))
    ORDER BY g.next_check_at,g.task_id LIMIT 16 FOR UPDATE OF g SKIP LOCKED
), claimed AS (
  UPDATE api_gateway_orders g SET next_check_at=now()+interval '1 minute'
    FROM due WHERE g.task_id=due.task_id RETURNING g.task_id,g.owner_token_id
)
SELECT t.id,t.state,g.owner_token_id AS owner,t.revision_number AS revision,
  (SELECT id FROM task_acceptance_rounds WHERE task_id=t.id AND revision_number=t.revision_number
    ORDER BY round DESC LIMIT 1) AS review
  FROM claimed g JOIN tasks t ON t.id=g.task_id`;

/** Runs beside TaskService so an unattended order never needs a stored bearer credential. */
@Injectable()
export class ApiOrderWorker implements OnModuleDestroy {
  private timer?:NodeJS.Timeout;
  private stopped=false;
  constructor(@Inject(CONTROL_PLANE_DATA_SOURCE) private db:DataSource,
    @Inject(TaskService) private tasks:TaskService,@Inject(TaskSchedulerService) private scheduler:TaskSchedulerService,
    @Inject(ConsoleTokens) private tokens:ConsoleTokens){}

  start(){
    const poll=async()=>{
      try{await this.runOnce();}catch{console.warn('API 网关暂时无法检查工单，将重试。');}
      if(!this.stopped)this.timer=setTimeout(poll,2000).unref();
    };
    void poll();
  }
  onModuleDestroy(){this.stopped=true;clearTimeout(this.timer);}

  async runOnce(){
    const orders=await this.db.query<DueOrder[]>(takeDue);
    await Promise.all(orders.map(async order=>{
      try{
        await this.advance(order);
        await this.db.query('UPDATE api_gateway_orders SET next_check_at=now() WHERE task_id=$1',[order.id]);
      }catch{
        // Leave the lease until expiry, e.g. during a concurrent stop or a temporary DB outage.
        console.warn('API 网关自动处理暂未完成，将重新核对工单。',order.id);
      }
    }));
  }

  private async advance(order:DueOrder){
    const {id,owner,state}=order;
    await this.tokens.byId(owner);
    if(state==='awaiting_review'){
      await this.tasks.approveTask(id,order.review??undefined,{source:'api',ownerTokenId:owner,
        revisionNumber:order.revision,authorize:manager=>this.checkOwner(manager,order)});
      return;
    }
    if(state==='stopping'){
      await this.tasks.stopTask(id,manager=>this.checkOwner(manager,order));
      return;
    }
    const interactions=await this.tasks.listInteractions(id);
    const answered=interactions.find(q=>q.state==='answered');
    if(answered){await this.scheduler.resumeInteraction(id,answered.id);return;}
    const q=interactions.find(q=>q.state==='pending');
    if(!q)return;
    const key='api-'+q.id;
    if(q.idempotencyKey && q.idempotencyKey!==key)return;
    if(q.resumeRound>=5 || interactions.filter(item=>item.state==='resumed').length>=5)
      return this.fail(order,q,'INTERACTION_LIMIT');
    const decision=automaticAnswer(q);
    if('error' in decision)return this.fail(order,q,decision.error);
    try{validateResponse(q.responseSchema,decision.response);}
    catch(error){
      if(error instanceof BadRequestException)return this.fail(order,q,'MISSING_INPUT');
      throw error;
    }
    // A prior crash can leave a pending reservation. Never clear another writer's key.
    if(q.idempotencyKey===key)await this.db.query(`UPDATE task_interactions SET idempotency_key=NULL
      WHERE task_id=$1 AND id=$2 AND state='pending' AND idempotency_key=$3`,[id,q.id,key]);
    await this.tasks.respondToInteraction({taskId:id,interactionId:q.id,response:decision.response,
      message:automaticNote,idempotencyKey:key},'api-gateway');
  }

  private async checkOwner(manager:EntityManager,order:DueOrder){
    const [active]=await manager.query(`SELECT 1 FROM api_gateway_orders g
      JOIN tasks t ON g.task_id=t.id AND g.owner_token_id=t.owner_token_id
      JOIN console_tokens c ON c.id=g.owner_token_id
      WHERE t.id=$1 AND t.source_system='api' AND g.owner_token_id=$2 AND c.enabled
        AND (c.expires_at IS NULL OR c.expires_at>clock_timestamp()) FOR SHARE OF c`,[order.id,order.owner]);
    if(!active)throw new ConflictException('工单归属已变化。');
  }

  private async fail(order:DueOrder,q:TaskInteraction,code:string){
    // Mark the gateway failure and request cancellation under the same task lock.
    await this.tasks.stopTask(order.id,async manager=>{
      await this.checkOwner(manager,order);
      const [pending]=await manager.query(`SELECT 1 FROM task_interactions
        WHERE task_id=$1 AND id=$2 AND state='pending' AND (idempotency_key IS NULL OR idempotency_key=$3)
        FOR UPDATE`,[order.id,q.id,'api-'+q.id]);
      if(!pending)throw new ConflictException('交互已变化。');
      await manager.query('UPDATE api_gateway_orders SET failure_code=$2 WHERE task_id=$1',[order.id,code]);
    });
  }
}
