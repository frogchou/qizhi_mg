import { ConflictException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { DataSource, EntityManager } from 'typeorm';
import type { Criterion, Finding } from '../tasks/delivery-acceptance.js';
import { fingerprint, type DraftConfig } from './rules.js';
import type { WorkspaceSelection } from './draft-workspaces.js';
import type { TrialStage } from '../../../../packages/assembled-agent/src/acceptance-policy.js';
import { normalizeDraft } from './rules.js';
import type { OperatorRegressionPlan } from '../../../../packages/assembled-agent/src/operator-regression.js';
import type { OperatorSource } from '../../../../packages/assembled-agent/src/operator-source.js';
import type { FixedCaseSelection, PromotedFixedCase } from '../../../../packages/assembled-agent/src/fixed-case-policy.js';

export type Snapshot={config:DraftConfig;description:string;messages:{role:string;content:string;sourceRunId?:string}[];taskId?:string;candidateId?:string;
  generateWhenReady?:boolean;assistantTurnId?:string;workspace?:WorkspaceSelection;requestedChange?:string;
  pendingRequirement?:{requirement:string;reason:string};
  optimizationFeedback?:string;priorReviewId?:string|null;fixedCaseSelection?:FixedCaseSelection;promoteFixedCase?:PromotedFixedCase;
  optimizationReview?:{criteria:Criterion[];findings:Finding[];state:string;reviewDecision:string|null;reviewRound:number|null;feedback:string|null};
  repairOperationId?:string;priorCandidateId?:string;priorPackageDigest?:string;priorRunId?:string;regressionCandidateId?:string;regressionPackageDigest?:string;
  inputIds?:string[];inputOwner?:string;input?:Record<string,unknown>;goal?:string;acceptanceStage?:TrialStage;regressionMigration?:OperatorRegressionPlan;operatorSource?:OperatorSource};
export type Operation={id:string;draft_id:string;revision:number;kind:'suggest'|'generate'|'trial';snapshot:Snapshot};
type Handler=(op:Operation,signal:AbortSignal,progress:(text:string)=>Promise<void>)=>Promise<void>;
export async function enqueue(manager:EntityManager,draftId:string,revision:number,kind:Operation['kind'],key:string,payload:unknown,snapshot:Snapshot,id=randomUUID()) {
  const digest=fingerprint(payload);
  if(kind==='generate') snapshot={...snapshot,config:normalizeDraft(snapshot.config)};
  const [op]=await manager.query(`INSERT INTO assembly_operations(id,draft_id,revision,kind,request_key,fingerprint,snapshot,optimization_run_id)
    VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8) ON CONFLICT(draft_id,kind,request_key) DO UPDATE SET request_key=excluded.request_key
    RETURNING id,state,fingerprint`,[id,draftId,revision,kind,key,digest,JSON.stringify(snapshot),snapshot.optimizationFeedback===undefined?null:snapshot.priorRunId]);
  if(op.fingerprint!==digest) throw new ConflictException('该请求编号已经用于不同的操作。');
  return {id:op.id as string,state:op.state as string};
}
export class AssemblyOperations {
  private timer?:NodeJS.Timeout;
  private scanning=false;
  private closing=false;
  private active=new Map<string,{controller:AbortController;done:Promise<void>}>();
  constructor(private db:DataSource,private handle:Handler) {}
  start() {
    if(!this.timer) {this.timer=setInterval(()=>this.kick(),2000);this.timer.unref();}
    this.kick();
  }
  kick() {
    if(this.closing||this.scanning||this.active.size>=2) return;
    this.scanning=true;
    void this.scan().catch(e=>console.error('[assembly] operation scan',errorText(e))).finally(()=>{this.scanning=false;});
  }
  private async scan() {
    const rows:Operation[]=await this.db.query("SELECT * FROM assembly_operations WHERE state IN ('queued','running') ORDER BY created_at LIMIT 8");
    for(const op of rows) {
      if(this.closing||this.active.size>=2) return;
      if(this.active.has(op.id)) continue;
      const controller=new AbortController();
      const done=this.run(op,controller).catch(e=>console.error('[assembly] operation',op.id,errorText(e))).finally(()=>this.active.delete(op.id));
      this.active.set(op.id,{controller,done});
    }
  }
  private async run(op:Operation,controller:AbortController) {
    // A connection-owned lock vanishes on process loss and prevents a second worker claiming the same job.
    const lock=this.db.createQueryRunner();
    let acquired=false;
    let probe:NodeJS.Timeout|undefined;
    try {
      await lock.connect();
      const [row]=await lock.query('SELECT pg_try_advisory_lock(hashtextextended($1,4413)) AS ok',[op.id]);
      if(!(acquired=row.ok)) return;
      const [,count]=await lock.query("UPDATE assembly_operations SET state='running',updated_at=now() WHERE id=$1 AND state IN ('queued','running')",[op.id]);
      if(!count) return;
      const progress=async(message:string)=>{
        const [,saved]=await this.db.query("UPDATE assembly_operations SET message=$2,updated_at=now() WHERE id=$1 AND state='running'",[op.id,message.slice(0,1400)]);
        if(!saved) controller.abort();
        controller.signal.throwIfAborted();
      };
      let checking=false;
      probe=setInterval(()=>{
        if(checking) return;
        checking=true;
        void this.db.query("SELECT state FROM assembly_operations WHERE id=$1",[op.id]).then(([s])=>{
          if(s?.state!=='running') controller.abort();
        }).catch(()=>{}).finally(()=>{checking=false;});
      },1500);probe.unref();
      try {
        await this.handle(op,controller.signal,progress);
        await this.db.query("UPDATE assembly_operations SET state='completed',updated_at=now() WHERE id=$1 AND state='running'",[op.id]);
      } catch(e) {
        if(this.closing&&controller.signal.aborted) return;
        const message=errorText(e);
        // A failed test must become visible together with its task state and the reason shown in the timeline.
        await lock.manager.transaction(async tx=>{
          const appendReply=op.snapshot.generateWhenReady||op.snapshot.assistantTurnId||op.snapshot.optimizationFeedback!==undefined;
          // Completion and cancellation also lock the draft before its operations.
          if(appendReply) await tx.query('SELECT id FROM assembly_drafts WHERE id=$1 FOR UPDATE',[op.draft_id]);
          const [,changed]=await tx.query("UPDATE assembly_operations SET state='failed',message=$2,updated_at=now() WHERE id=$1 AND state='running'",[op.id,message]);
          if(!changed) return;
          if(appendReply) {
            const reply={role:'assistant',content:(op.kind==='generate'?'生成失败。':'这轮装配未完成。')+message,operationId:op.id};
            await tx.query('UPDATE assembly_drafts SET messages=messages||$2::jsonb,updated_at=now() WHERE id=$1',[op.draft_id,JSON.stringify([reply])]);
          }
          if(op.kind!=='trial') return;
          await tx.query("UPDATE tasks SET state='failed', updated_at=now() WHERE id=$1 AND state='assembly_preparing'",[op.snapshot.taskId]);
          await tx.query(`INSERT INTO task_activity_events(task_id,kind,state,source,message,detail)
            SELECT id,'assembly_trial_failed','failed','control_plane',$2,'{}'::jsonb FROM tasks WHERE id=$1 AND state='failed'`,[op.snapshot.taskId,message]);
        });
        console.error('[assembly]',op.kind,op.id,message);
      }
    } finally {
      if(probe) clearInterval(probe);
      if(acquired) await lock.query('SELECT pg_advisory_unlock(hashtextextended($1,4413))',[op.id]).catch(()=>{});
      await lock.release();
    }
  }
  async stop(id:string) {
    const running=this.active.get(id);
    if(!running)return;
    running.controller.abort();
    await running.done;
  }
  async close() {
    this.closing=true;if(this.timer) clearInterval(this.timer);
    for(const {controller} of this.active.values()) controller.abort();
    await Promise.allSettled([...this.active.values()].map(v=>v.done));
  }
}
export function errorText(e:unknown) {
  return (e instanceof Error?e.message:'装配操作失败。').replace(/(?:Bearer\s+|(?:ragflow|sk)-)[a-zA-Z0-9._-]+/gi,'[已隐藏]').slice(0,1200);
}
