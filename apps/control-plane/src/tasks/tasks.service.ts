import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import type { DataSource, EntityManager } from 'typeorm';

import { redactOperatorValue, TaskActivityService } from '../observability/task-activity.service.js';
import { CONTROL_PLANE_DATA_SOURCE } from '../registry/registry.service.js';
import { projectWorkflowStages } from './task-monitor.js';
import { workNoteFields } from './work-notes.js';
import { isAssemblyTrialSql, workOrderKindSql } from './work-order-context.js';
import { TaskOrchestrationService } from './task-orchestration.service.js';
import { TaskSessionService } from './task-session.service.js';
import { TaskWorkspaceService } from './task-workspace.service.js';
import { TaskArtifactService } from './task-artifact.service.js';
import { TaskSchedulerService } from './task-scheduler.service.js';
import { consoleInputOwner, feishuConsoleUploadSubject, TASK_INPUT_OWNER, TaskInputService, type TaskInputSummary } from './task-input.service.js';
import { taskVisibility, type TaskViewer } from '../config/task-visibility.js';
import { requireParticipant } from '../transactions/participants.js';
import { freezeFeishuMemory } from '../transactions/feishu-memory.js';
import { claimChannelReview, type ChannelReviewFence } from './feishu-review.js';
import { TaskInteractionService } from './task-interaction.service.js';
import { requestRevision, retryTrialRevision, type RevisionRequest } from './task-revision.js';
import { retryableTrialRevision } from '../assembly/trial-plan.js';
import { getFailedNodeRetryOptions, retryFailedNode } from './task-node-retry.js';
import { buildTaskDelivery } from './delivery-content.js';
import { CapabilityCatalogService } from '../planning/capability-catalog.service.js';
import { authorizeIntake, lockAuthorizedPins, type TaskAuthorization } from './capability-scope.js';

export const TASK_RUNTIME_CONFIG = Symbol('TASK_RUNTIME_CONFIG');
export type ExecutionMode = 'standard' | 'fully_autonomous';
export type IntakeSource = 'api' | 'console' | 'qizhi_desktop';
type TaskReceipt = {taskId:string;state:string};
export type ChannelTaskIntake = {
  goal: string; inputIds?: readonly string[]; uploadSubject: string;
  prepare: (manager: EntityManager, taskId: string) => Promise<
    {replay:TaskReceipt} | {ownerTokenId:string;transactionId?:string;scope?:TaskAuthorization}>;
  commit: (manager: EntityManager, taskId: string, frozenInputs: TaskInputSummary[]) => Promise<void>;
};
export type FeishuTaskIntake = ChannelTaskIntake;
export type TaskRuntimeConfig = {
  knowledge?: import('../knowledge/hub.js').KnowledgeHub;
  ragflowBaseUrl: string;
  ragflowApiKey: string;
  datasetIds: readonly string[];
  workspaceRoot: string;
  codexPlannerTimeoutMs?: number;
  callbackBaseUrl?: string;
  instanceRuntimeRoot?: string;
  agentPackageRoot?: string;
  taskInputMaxFileBytes?: number;
  taskInputMaxCount?: number;
  taskInputMaxTotalBytes?: number;
};

/** Owns user-facing task creation and approval; scheduling stays in TaskSchedulerService. */
@Injectable()
export class TaskService {
  public constructor(
    @Inject(CONTROL_PLANE_DATA_SOURCE) private readonly dataSource: DataSource,
    private readonly workspaces: TaskWorkspaceService,
    private readonly sessions: TaskSessionService,
    private readonly orchestration: TaskOrchestrationService,
    private readonly activities: TaskActivityService,
    private readonly artifacts: TaskArtifactService,
    private readonly scheduler: TaskSchedulerService,
    private readonly inputs: TaskInputService,
    private readonly interactions: TaskInteractionService,
    private readonly stopPreparation?:(taskId:string)=>Promise<void>,
  ) {}

  public async capabilityOptions() {
    return (await new CapabilityCatalogService(this.dataSource).listReady()).map(c => ({
      capability:c.capability, agentId:c.agentId,version:c.version,effect:c.effect,displayName:c.displayName,description:c.description,defaultDelegation:c.effect==='read',
    }));
  }

  public async createTask(goal: string, acceptanceMode = 'platform_auto', inputIds: readonly string[] = [], sourceSystem: IntakeSource = 'api',
    scope: TaskAuthorization = {}, transactionId?: string, requestKey?:string, ownerTokenId?:string, accessVersion?:unknown, executionMode:ExecutionMode='standard'): Promise<TaskReceipt> {
    if (!['api','console','qizhi_desktop'].includes(sourceSystem)) throw new BadRequestException('Unsupported intake channel.');
    if (executionMode==='fully_autonomous' && (sourceSystem!=='qizhi_desktop'||!ownerTokenId||acceptanceMode!=='platform_auto'))
      throw new BadRequestException('完全自主需要已登录的桌面用户和平台验收。');
    return this.createOrder(goal,acceptanceMode,inputIds,sourceSystem,scope,transactionId,requestKey,ownerTokenId,undefined,accessVersion,executionMode);
  }

  public createFeishuTask(submission: ChannelTaskIntake): Promise<TaskReceipt> {
    return this.createChannelTask('feishu',submission);
  }

  public createChannelTask(source: 'feishu'|'email'|'api'|'scheduled', submission: ChannelTaskIntake): Promise<TaskReceipt> {
    if (!submission.uploadSubject || submission.uploadSubject===TASK_INPUT_OWNER) throw new BadRequestException('渠道暂存引用须绑定会话及操作。');
    const mode = source==='api' || source==='scheduled' ? 'platform_auto' : 'human_review';
    return this.createOrder(submission.goal,mode,submission.inputIds??[],source,{},undefined,undefined,undefined,submission,undefined,
      source==='scheduled'?'fully_autonomous':'standard');
  }

  private async createOrder(goal: string, acceptanceMode: string, inputIds: readonly string[], sourceSystem: IntakeSource|'feishu'|'email'|'scheduled',
    scope: TaskAuthorization, transactionId?: string, requestKey?:string, ownerTokenId?:string, submission?: ChannelTaskIntake,
    accessVersion?:unknown, executionMode:ExecutionMode='standard'): Promise<TaskReceipt> {
    if (!['platform_auto', 'human_review'].includes(acceptanceMode)) throw new Error('acceptanceMode must be platform_auto or human_review.');
    const taskId = randomUUID();
    if (requestKey !== undefined && (!transactionId || !/^[A-Za-z0-9._-]{1,160}$/.test(requestKey))) {
      throw new BadRequestException('事务工单的 Idempotency-Key 必须是 1 至 160 位的字母、数字、点、下划线或连字符。');
    }
    const requestHash = requestKey ? createHash('sha256').update(JSON.stringify([
      goal,acceptanceMode,inputIds,sourceSystem,scope.authorizedCapabilities?.slice().sort() ?? null,
      scope.authorizedDatasetIds?.slice().sort() ?? null,(scope.authorizedMcpTools ?? []).slice().sort(),
      ...(executionMode==='standard'?[]:[executionMode]), // Preserve legacy idempotency hashes.
    ])).digest('hex') : null;
    let preparingWorkspace = false;
    let frozenInputs: Awaited<ReturnType<TaskInputService['freezeForTask']>>;
    try {
      const subject = submission?.uploadSubject ?? consoleInputOwner(ownerTokenId);
      const creation = await this.inputs.withFrozenUploads(taskId, inputIds, subject, async (manager, freeze) => {
        let taskOwner = ownerTokenId;
        if (submission) {
          const prepared = await submission.prepare(manager,taskId);
          if ('replay' in prepared) return prepared;
          taskOwner = prepared.ownerTokenId;
          transactionId = prepared.transactionId;
          scope = prepared.scope ?? {};
        }
        if (transactionId !== undefined) {
          const [transaction] = await manager.query('SELECT status,access_version FROM factory_transactions WHERE id=$1 AND owner_kind=$2 AND test_candidate_id IS NULL ' +
            (requestKey || submission ? 'FOR UPDATE' : 'FOR SHARE'), [transactionId,submission?'channel_group':'personal']);
          if (!transaction) throw new NotFoundException('事务不存在。');
          // Membership can change after the HTTP guard. Recheck under the same lock used by edits.
          if (!submission) await requireParticipant(manager,transactionId,ownerTokenId);
          if (accessVersion !== undefined && transaction.access_version !== accessVersion)
            throw new ConflictException('事务参与范围或负责人已变更，请刷新后再提交工单。');
          if (requestKey) {
            const [prior] = await manager.query(`SELECT id,state,transaction_request_hash FROM tasks
              WHERE transaction_id=$1 AND transaction_request_key=$2 AND owner_token_id=$3`,[transactionId,requestKey,taskOwner]);
            if (prior) {
              if (prior.transaction_request_hash !== requestHash) throw new ConflictException('该 Idempotency-Key 已用于不同的工单内容。');
              return {replay:{taskId:String(prior.id),state:String(prior.state)}};
            }
          }
          if (transaction.status !== 'active') throw new ConflictException('事务已完成，请先重新打开再提工单。');
        }
        if (taskOwner) {
          const [owner] = await manager.query(`SELECT role,dataset_ids,enabled AND (expires_at IS NULL OR expires_at>clock_timestamp()) AS active
            FROM console_tokens WHERE id=$1 FOR SHARE`,[taskOwner]);
          if (!owner?.active || (submission && sourceSystem!=='api' && owner.role!=='user')) throw new NotFoundException('未找到有效的工单发起人。');
          if (owner.role==='user') {
            const allowed = new Set<string>(owner.dataset_ids);
            scope = {...scope, authorizedDatasetIds:scope.authorizedDatasetIds?.filter(id=>allowed.has(id)) ?? owner.dataset_ids};
          }
        }
        const {grants,versions} = await authorizeIntake(manager, scope);
        await lockAuthorizedPins(manager,versions,scope.authorizedMcpTools);
        const workspace = await this.workspaces.create({ id: taskId, goal, acceptanceMode, transactionId:submission?undefined:transactionId });
        preparingWorkspace = true;
        await manager.query(`INSERT INTO tasks (id, goal, acceptance_mode, state, workspace_path, source_system, authorized_capabilities,delegated_capabilities,authorized_dataset_ids,capability_versions,authorized_mcp_tools,transaction_id,transaction_request_key,transaction_request_hash,owner_token_id,execution_mode)
          VALUES ($1,$2,$3,'received',$4,$5,$6,$7,$8,$9::jsonb,$10,$11,$12,$13,$14,$15)`, [taskId, goal, acceptanceMode, workspace.root, sourceSystem,scope.authorizedCapabilities??null,grants,scope.authorizedDatasetIds??null,JSON.stringify(versions),scope.authorizedMcpTools??[],transactionId??null,requestKey??null,requestHash,taskOwner??null,executionMode]);
        const inputs = await freeze();
        if (submission) {
          await submission.commit(manager,taskId,inputs);
          if (transactionId) await freezeFeishuMemory(manager,this.workspaces,taskId,transactionId);
        }
        return {inputs};
      });
      if ('replay' in creation) {
        if (submission) {
          const pending = await this.dataSource.query("SELECT id FROM tasks WHERE id=$1 AND state IN ('received','planning')",[creation.replay.taskId]);
          if (pending.length) this.orchestration.enqueue(creation.replay.taskId);
        }
        return creation.replay;
      }
      frozenInputs = creation.inputs;
    } catch (error) {
      if (preparingWorkspace) await this.workspaces.removeTaskWorkspace(taskId, submission?undefined:transactionId);
      throw error;
    }
    await this.sessions.append(taskId, { kind: 'requirement_received', message: '已接收需求信号，正在由中台分析可用能力并编排任务。' });
    await this.activities.append({ taskId, kind: 'task_received', state: 'received', message: '已接收需求信号，任务工作目录已创建。', source: 'control_plane', detail:{sourceSystem,...(executionMode==='fully_autonomous'?{executionMode}:{})} });
    if (frozenInputs.length > 0) {
      await this.sessions.append(taskId, { kind: 'task_inputs_frozen', message: `已冻结 ${frozenInputs.length} 项任务私有资料，后续智能体仅可按编排授权读取。`, detail: { inputCount: frozenInputs.length, inputIds: frozenInputs.map((input) => input.id) } });
      await this.activities.append({ taskId, kind: 'task_inputs_frozen', state: 'received', message: `已冻结 ${frozenInputs.length} 项任务私有资料。`, detail: { inputCount: frozenInputs.length, inputs: frozenInputs.map((input) => ({ id: input.id, displayName: input.displayName, sha256: input.sha256 })) }, source: 'control_plane' });
    }
    const [, changed] = await this.dataSource.query(`UPDATE tasks SET state='planning', updated_at=now() WHERE id=$1 AND state='received'`, [taskId]);
    if (!changed) return { taskId, state: String((await this.getTask(taskId)).state) };
    this.orchestration.enqueue(taskId);
    return { taskId, state: 'planning' };
  }

  private readonly stops = new Map<string, Promise<{ state: 'cancelled'|'failed' }>>();

  public retryOptions(taskId:string) {
    return getFailedNodeRetryOptions(this.dataSource,taskId);
  }

  public async retryFailedNode(taskId:string,body:unknown) {
    const decision=await retryFailedNode(this.dataSource,this.sessions,taskId,body);
    try {
      if (!decision.replayed) {
        await this.activities.append({taskId,kind:'failed_node_retry_requested',state:'running',source:'control_plane',
          message:`管理员已选择从保留的工作目录重试 ${decision.capability}，本次使用 ${decision.agentId}@${decision.agentVersion}。`,
          detail:{nodeId:decision.nodeId,priorAttemptId:decision.expectedAttemptId,previousVersion:decision.previousVersion,agentVersion:decision.agentVersion}});
      }
    } finally { await this.scheduler.advance(taskId); }
    return decision;
  }

  public async stopTask(taskId: string, authorize?: (manager: EntityManager) => Promise<void>): Promise<{ state: 'cancelled'|'failed' }> {
    const previous = await this.dataSource.transaction(async manager => {
      const [task] = await manager.query<{state:string}[]>('SELECT state FROM tasks WHERE id=$1 FOR UPDATE',[taskId]);
      if (!task) throw new NotFoundException('Task not found.');
      // Authorize every caller while the decision is locked, including a retry of an existing stop.
      await authorize?.(manager);
      if (task.state === 'cancelled' || task.state === 'stopping') return task.state;
      if (!['received','assembly_preparing','planning','planned','running','awaiting_user_input','awaiting_review'].includes(task.state)) {
        throw new ConflictException({ code: 'task_already_finished', message: '任务已经结束。' });
      }
      await manager.query("UPDATE tasks SET state='stopping', updated_at=now() WHERE id=$1",[taskId]);
      return task.state;
    });
    if (previous === 'cancelled') return this.stops.get(taskId) ?? { state: 'cancelled' };
    if (previous !== 'stopping') {
      await this.activities.append({ taskId, kind: 'stop_requested', state: 'stopping', message: '已请求停止工单。', source: 'control_plane' });
    }
    const pending = this.stops.get(taskId);
    if (pending) return pending;
    const operation = this.finishStop(taskId).finally(() => this.stops.delete(taskId));
    this.stops.set(taskId, operation);
    return operation;
  }

  private async finishStop(taskId: string): Promise<{ state: 'cancelled'|'failed' }> {
    this.scheduler.abortAcceptance(taskId);
    const draining=this.orchestration.abort(taskId);
    try {
      await Promise.all([draining,this.stopPreparation?.(taskId),this.scheduler.stopActiveAttempts(taskId)]);
    } catch {
      const message = '节点管理服务未确认全部实例已停止，可重试停止任务。';
      await this.activities.append({ taskId, kind: 'stop_failed', state: 'stopping', message, source: 'control_plane' });
      throw new ConflictException({ code: 'task_stop_pending', message });
    }
    const finished = await this.dataSource.transaction(async (manager) => {
      const [task] = await manager.query("SELECT autonomy_failure_message FROM tasks WHERE id=$1 AND state='stopping' FOR UPDATE",[taskId]);
      if (!task) return null;
      await manager.query("UPDATE task_nodes SET state='cancelled', updated_at=now() WHERE plan_id IN (SELECT id FROM task_plans WHERE task_id=$1) AND state IN ('pending','leasing','running','awaiting_user_input','awaiting_capability','interrupted')", [taskId]);
      await manager.query("UPDATE task_capability_calls SET state='cancelled',settled_at=now() WHERE plan_id IN (SELECT id FROM task_plans WHERE task_id=$1) AND state='waiting'",[taskId]);
      await manager.query("UPDATE task_interactions SET state='cancelled' WHERE task_id=$1 AND state IN ('pending','answered')", [taskId]);
      await manager.query("UPDATE assembly_operations SET state='cancelled',message='用户已停止试跑',updated_at=now() WHERE kind='trial' AND snapshot->>'taskId'=$1 AND state IN ('queued','running')",[taskId]);
      // A failed unattended run drains active instances just like a user stop, but never publishes a cancellation.
      const state=task.autonomy_failure_message ? 'failed' as const : 'cancelled' as const;
      await manager.query("UPDATE tasks SET state=$2, updated_at=now() WHERE id=$1 AND state='stopping'", [taskId,state]);
      return {state,message:task.autonomy_failure_message ?? '工单已停止。'};
    });
    if (!finished) return {state:(await this.getTask(taskId)).state==='failed'?'failed':'cancelled'};
    const {state,message}=finished;
    const kind=state==='failed'?'autonomy_failed':'task_cancelled';
    await this.sessions.append(taskId, { kind, message });
    await this.sessions.writeStateSnapshot(taskId, { taskId, state, message });
    await this.activities.append({ taskId, kind, state, message, source: 'control_plane' });
    return {state};
  }

  public async listTasks(viewer: TaskViewer): Promise<unknown[]> {
    return this.dataSource.query(`SELECT id, goal, state, execution_mode AS "executionMode", source_system AS "sourceSystem", transaction_id AS "transactionId", acceptance_mode AS "acceptanceMode", created_at AS "createdAt", updated_at AS "updatedAt" FROM tasks t
      WHERE ${taskVisibility(viewer,'$1')} ORDER BY created_at DESC LIMIT 50`, [viewer.id]);
  }

  public async getTaskDetail(taskId: string): Promise<unknown> {
    const row = (await this.dataSource.query<Record<string, unknown>[]>(`SELECT tasks.*,${workOrderKindSql} AS "workOrderKind",${isAssemblyTrialSql} AS "isAssemblyTrial" FROM tasks WHERE id = $1`, [taskId]))[0];
    if (!row) throw new NotFoundException('Task not found.');
    const {workOrderKind,isAssemblyTrial,...task}=row;
    const plans = await this.dataSource.query<Record<string, unknown>[]>(`SELECT * FROM task_plans WHERE task_id=$1 ORDER BY version DESC`, [taskId]);
    const nodes = await this.dataSource.query<Record<string, unknown>[]>(`SELECT n.*,c.parent_node_id,parent.node_key AS parent_node_key,
      v.manifest->>'runtime' AS runtime FROM task_nodes n JOIN task_plans p ON p.id=n.plan_id
      LEFT JOIN task_capability_calls c ON c.child_node_id=n.id LEFT JOIN task_nodes parent ON parent.id=c.parent_node_id
      LEFT JOIN agent_versions v ON v.agent_id=n.agent_id AND v.version=n.agent_version WHERE p.task_id=$1 ORDER BY n.created_at`, [taskId]);
    const capabilityCalls = await this.dataSource.query(`SELECT c.id,c.plan_id AS "planId",parent.node_key AS "parentKey",child.node_key AS "childKey",
      c.capability,c.request_key AS "requestKey",c.reason,c.state,c.explanation,c.created_at AS "createdAt",c.settled_at AS "settledAt",child.state AS "childState"
      FROM task_capability_calls c JOIN task_plans p ON p.id=c.plan_id JOIN task_nodes parent ON parent.id=c.parent_node_id
      LEFT JOIN task_nodes child ON child.id=c.child_node_id WHERE p.task_id=$1 ORDER BY c.created_at`,[taskId]);
    // A lease token is an instance credential, never an operator-facing
    // diagnostic field. Explicit columns keep future table changes from
    // accidentally exposing it in the browser response.
    const attempts = await this.dataSource.query<Record<string, unknown>[]>(`SELECT a.id, a.task_node_id, a.instance_id, a.attempt_number, a.lease_expires_at, a.state, a.created_at, a.updated_at, a.unit_name, a.last_heartbeat_at, a.result_received_at FROM task_attempts a JOIN task_nodes n ON n.id=a.task_node_id JOIN task_plans p ON p.id=n.plan_id WHERE p.task_id=$1 ORDER BY a.created_at`, [taskId]);
    const events = (await this.dataSource.query<Record<string, unknown>[]>(`SELECT e.* FROM task_events e JOIN task_attempts a ON a.instance_id=e.instance_id JOIN task_nodes n ON n.id=a.task_node_id JOIN task_plans p ON p.id=n.plan_id WHERE p.task_id=$1 ORDER BY e.occurred_at, e.sequence`, [taskId])).map((event) => ({ ...event, payload: redactOperatorValue(event.payload) }));
    const activities = await this.activities.listAfter(taskId);
    const artifacts = (await this.artifacts.list(taskId)).map(({ storagePath: _storagePath, ...artifact }) => artifact);
    const inputs = await this.inputs.listForTask(taskId);
    const interactions = await this.interactions.listForTask(taskId);
    const notes=await this.dataSource.query(`SELECT ${workNoteFields} FROM task_work_notes WHERE task_id=$1 ORDER BY created_at DESC,id DESC`,[taskId]);
    const acceptanceRounds=await this.dataSource.query('SELECT id,round,revision_number,criteria,assessment,decision,created_at,decided_at FROM task_acceptance_rounds WHERE task_id=$1 ORDER BY round',[taskId]);
    const revisions=await this.dataSource.query(`SELECT id,revision_number AS "revisionNumber",decision,message,input_ids AS "inputIds",review_id AS "reviewId",
      plan_version AS "planVersion",effective_goal AS "effectiveGoal",previous_delivery AS "previousDelivery",created_at AS "createdAt"
      FROM task_revisions WHERE task_id=$1 ORDER BY revision_number`,[taskId]);
    const latest=acceptanceRounds.filter((r:{revision_number:number})=>r.revision_number===task.revision_number).at(-1);
    const currentReviewId=task.state==='awaiting_review' && latest && !latest.decision ? latest.id : null;
    const retryableTrialRevisionId=task.state==='planning_failed'?(await retryableTrialRevision(this.dataSource,taskId))?.id??null:null;
    const questions=interactions.map(q=>({...q,previewArtifactIds:q.state==='pending' && q.requestedByAttemptId
      ? artifacts.filter(f=>f.taskAttemptId===q.requestedByAttemptId && f.taskNodeId===q.taskNodeId &&
          /^outputs\/review-[1-9]\d*\//.test(f.originalPath)).map(f=>f.id) : []}));
    const delivery = buildTaskDelivery({task,plans,nodes:nodes.filter(n=>!n.parent_node_id),artifacts,revisions,acceptanceRounds,interactions:questions});
    return { workOrderKind, isAssemblyTrial, ...(task.source_system==='feishu'?{intakeChatType:task.transaction_id?'group':'p2p'}:{}), notes, delivery, capabilityCalls, acceptanceRounds, revisions, currentReviewId, retryableTrialRevisionId, task, planSummary: task.planner_summary, plans, nodes, attempts, events, activities, artifacts, inputs, interactions: questions.map((interaction) => ({ id: interaction.id, previewArtifactIds: interaction.previewArtifactIds, taskNodeId: interaction.taskNodeId, planNodeKey: interaction.planNodeKey, source: interaction.source, kind: interaction.kind, title: interaction.title, prompt: interaction.prompt, responseSchema: interaction.responseSchema, responseTarget: interaction.responseTarget, state: interaction.state, answer: interaction.answer, answerMessage: interaction.answerMessage, requestedAt: interaction.requestedAt, answeredAt: interaction.answeredAt, resumedAt: interaction.resumedAt })), workflow: projectWorkflowStages({ task, nodes, attempts, events, interactions }) };
  }

  public async listInteractions(taskId: string) {
    await this.getTask(taskId);
    return this.interactions.listForTask(taskId);
  }

  public async getInteraction(taskId: string, interactionId: string) {
    return this.interactions.get(taskId, interactionId);
  }

  public async respondToInteraction(input: { taskId: string; interactionId: string; response: Record<string, unknown>; message?: string; inputIds?: readonly string[]; idempotencyKey: string }, actorSubject='administrator', authorize?:(db:EntityManager)=>Promise<void>): Promise<{ interactionId: string; state: 'resuming' }> {
    const accepted = await this.interactions.respond({ ...input, actorSubject, authorize });
    await this.scheduler.resumeInteraction(input.taskId, input.interactionId);
    return { interactionId: accepted.interaction.id, state: 'resuming' };
  }

  public async cancelInteraction(taskId: string, interactionId: string, actorSubject = TASK_INPUT_OWNER): Promise<{ interactionId: string; state: 'cancelled' }> {
    const cancelled = await this.interactions.cancel({ taskId, interactionId, actorSubject });
    await this.stopTask(taskId);
    return { interactionId: cancelled.id, state: 'cancelled' };
  }

  public async downloadArtifact(taskId: string, artifactId: string) {
    return this.artifacts.openForDownload(taskId, artifactId);
  }

  public async downloadInput(taskId: string, inputId: string, actorSubject = TASK_INPUT_OWNER) {
    return this.inputs.openForDownload(taskId, inputId, actorSubject);
  }

  public async consoleUploadSubject(taskId:string,owner:string) {
    const task = await this.getTask(taskId);
    if (task.execution_mode==='fully_autonomous') throw new ConflictException('完全自主工单由中台处理交互。');
    if (task.source_system!=='feishu' && task.source_system!=='email') return consoleInputOwner(owner);
    if (task.owner_token_id!==owner) throw new NotFoundException('工单不存在。');
    return task.source_system==='email' ? 'console-email:'+owner+':'+taskId : feishuConsoleUploadSubject(owner,taskId);
  }

  public async requestRevision(taskId: string, request: RevisionRequest, key: string|undefined, fence?: ChannelReviewFence) {
    if (fence?.ownerTokenId && !fence.authorize && Array.isArray(request.inputIds) && request.inputIds.length)
      fence = {...fence,uploadSubject:await this.consoleUploadSubject(taskId,fence.ownerTokenId)};
    return requestRevision(taskId,request,key,this.inputs,this.orchestration,this.artifacts,fence);
  }
  public retryTrialRevision(taskId:string,body:Record<string,unknown>,key:string|undefined) {
    return retryTrialRevision(taskId,body,key,this.dataSource,this.orchestration);
  }

  public async approveTask(taskId: string, reviewId?:string, fence?: ChannelReviewFence): Promise<{ state: 'accepted'; decision: 'accept' }> {
    return this.reviewTask(taskId, 'accept',reviewId,fence) as Promise<{ state: 'accepted'; decision: 'accept' }>;
  }

  public async reviewTask(taskId: string, decision: 'accept' | 'rework' | 'supplement', reviewId?:string, fence?: ChannelReviewFence): Promise<{ state: 'accepted' | 'running' | 'planning'; decision: 'accept' | 'rework' | 'supplement' }> {
    if (decision!=='accept') {
      const task = await this.getTask(taskId);
      if (task.execution_mode==='fully_autonomous' && fence?.source!=='autonomy')
        throw new ConflictException('完全自主工单由中台处理验收。');
      if (task.source_system==='feishu' || task.source_system==='email') {
        await this.requestRevision(taskId,{decision:decision==='rework'?'revise':'amend',reviewId,
          message:decision==='supplement'?'请补充本轮验收中列出的待完善项。':undefined},fence?.key,fence);
        return {state:'planning',decision};
      }
      return decision==='supplement' ? this.supplementTask(taskId,reviewId,fence) : this.reworkTask(taskId,reviewId);
    }
    const applied = await this.dataSource.transaction(async manager=>{
      const [task] = await manager.query('SELECT id,state,source_system,execution_mode,owner_token_id,transaction_id,revision_number FROM tasks WHERE id=$1 FOR UPDATE',[taskId]);
      if (!task) throw new NotFoundException('工单不存在。');
      const claim = await claimChannelReview(manager,task,decision,reviewId,fence);
      if (claim==='replay') return false;
      if (task.state!=='awaiting_review') throw new ConflictException('任务不在待验收状态。');
      const [latest]=await manager.query('SELECT id,decision FROM task_acceptance_rounds WHERE task_id=$1 AND revision_number=(SELECT revision_number FROM tasks WHERE id=$1) ORDER BY round DESC LIMIT 1',[taskId]);
      if((latest?.id??null)!==(reviewId??null) || latest?.decision) throw new ConflictException('验收轮次已变化，请刷新页面。');
      if(latest) await manager.query("UPDATE task_acceptance_rounds SET decision='accept',decided_at=now() WHERE id=$1",[latest.id]);
      await manager.query("UPDATE tasks SET state='accepted',updated_at=now() WHERE id=$1",[taskId]);
      if (claim==='claimed' && task.transaction_id && fence?.releaseToGroup===true) {
        await manager.query('INSERT INTO feishu_releases(task_id,revision) VALUES($1,$2) ON CONFLICT DO NOTHING',[task.id,task.revision_number]);
      }
      if (claim==='claimed') await fence?.committed?.(manager);
      return true;
    });
    if (!applied) return {state:'accepted',decision:'accept'};
    const autonomous=fence?.source==='autonomy';
    const automatic=fence?.source==='api'||autonomous;
    const kind=autonomous?'autonomy_accepted':automatic?'api_auto_accepted':'human_accepted';
    const message=autonomous?'中台已完成自主验收。'+(fence.note??''):automatic?'API 网关已自动接收当前交付。':'管理员已确认验收结果。';
    await this.sessions.append(taskId, { kind, message });
    await this.sessions.writeStateSnapshot(taskId, { taskId, state: 'accepted', message });
    await this.activities.append({ taskId, kind, state: 'accepted', message: automatic?message:'管理员已确认当前交付。', source: 'control_plane' });
    return { state: 'accepted', decision: 'accept' };
  }

  private async supplementTask(taskId:string,reviewId?:string,fence?:ChannelReviewFence):Promise<{state:'running';decision:'supplement'}> {
    const round=await this.dataSource.transaction(async manager=>{
      const [task]=await manager.query('SELECT id,execution_mode,source_system,owner_token_id,revision_number,coalesce(effective_goal,goal) AS goal,state,planner_summary FROM tasks WHERE id=$1 FOR UPDATE',[taskId]);
      if(!task) throw new NotFoundException('Task not found.');
      const [latest]=await manager.query('SELECT * FROM task_acceptance_rounds WHERE task_id=$1 AND revision_number=(SELECT revision_number FROM tasks WHERE id=$1) ORDER BY round DESC LIMIT 1',[taskId]);
      if(task.state!=='awaiting_review' || !latest || latest.id!==reviewId || latest.decision) throw new ConflictException('验收轮次已变化，请刷新页面。');
      if (task.execution_mode==='fully_autonomous')
        await claimChannelReview(manager,task,'supplement',reviewId,fence);
      // Keep internal evidence and task-private materials on the knowledge-base route.
      const [scope]=await manager.query(`SELECT
        EXISTS(SELECT 1 FROM task_inputs WHERE task_id=$1) OR
        EXISTS(SELECT 1 FROM task_nodes n JOIN task_plans p ON p.id=n.plan_id WHERE p.task_id=$1 AND n.capability IS NOT NULL AND n.capability <> 'research.web')
        AS internal`,[taskId]);
      const capability = scope.internal ? 'knowledge.retrieve' : 'research.web';
      let autonomousPin:string|undefined;
      if (fence?.source==='autonomy') {
        const [other]=await manager.query(`SELECT 1 FROM task_nodes n JOIN task_plans p ON p.id=n.plan_id
          WHERE p.task_id=$1 AND n.capability IS NOT NULL AND n.capability<>$2 LIMIT 1`,[taskId,capability]);
        if (other) throw new ConflictException('自动补查不能改变原检索范围。');
        const versions=await manager.query(`SELECT DISTINCT n.agent_id||'@'||n.agent_version AS pin FROM task_nodes n
          JOIN task_plans p ON p.id=n.plan_id WHERE p.task_id=$1 AND n.capability=$2`,[taskId,capability]);
        if (versions.length!==1 || !versions[0].pin) throw new ConflictException('无法确定原检索版本。');
        autonomousPin=versions[0].pin;
      }
      const [grant] = await manager.query('SELECT authorized_capabilities,capability_versions FROM tasks WHERE id=$1',[taskId]);
      if(grant.authorized_capabilities && !grant.authorized_capabilities.includes(capability)) throw new ConflictException('补查能力超出本任务授权范围。');
      const [agent]=await manager.query(`SELECT agent_id,version FROM agent_versions
        WHERE status='ready' AND manifest->'capabilities' @> $1::jsonb
        AND ($2::boolean OR manifest->'inputSchema'->'properties' ? 'requirements') AND ($3::text IS NULL OR id=$3)
        ORDER BY approved_at DESC NULLS LAST,created_at DESC LIMIT 1 FOR SHARE`,[JSON.stringify([{name:capability}]),scope.internal,autonomousPin??grant.capability_versions[capability]??null]);
      if(!agent) throw new ConflictException('本任务所需资料范围内没有可用的补查能力。');
      const assessment=latest.assessment;
      const criteria=latest.criteria as Array<{id:string;requirement:string;priority:string}>;
      const requested=assessment.items.filter((i:{status:string})=>i.status!=='met'&&i.status!=='not_applicable').map((i:{id:string;reason:string})=>{
        const criterion=criteria.find(c=>c.id===i.id);
        return (criterion?.requirement??i.id)+' — '+i.reason;
      });
      const gaps=[...requested,...assessment.reportedGaps];
      if(assessment.error) gaps.push(assessment.error);
      if(!gaps.length) throw new ConflictException('本轮没有待补查项。');
      const previous=await manager.query(`SELECT n.node_key,n.output->'output'->>'summary' AS summary FROM task_nodes n JOIN task_plans p ON p.id=n.plan_id WHERE p.task_id=$1 AND n.output->'output' ? 'summary' ORDER BY n.created_at`,[taskId]);
      const requirements=['针对以下缺项补查，结合已交付答复与证据。已有证据沿用并复核时间、地点和来源，不能将本轮当前日期代替任务创建时间。',...gaps.slice(0,12),
        '前次答复：'+[task.planner_summary?.mode==='direct_answer' ? task.planner_summary.summary : '', ...previous.map((n:{summary:string})=>n.summary)].join('\n').slice(-5000),
        '前次证据（编号、来源、摘录）：'+assessment.evidence.slice(-35).map((p:{id:string;source:string;text:string})=>
          [p.id,p.source,p.text.slice(0,400)].join(' ')).join('\n').slice(0,14000)];
      const input=scope.internal ? {query:[task.goal,...requirements].join('\n')} : {query:task.goal.slice(0,5000),requirements,language:'zh-CN'};
      const node={id:'supplement-'+randomUUID(),type:'agent_call',capability,agentId:agent.agent_id,agentVersion:agent.version,
        dependsOn:[],workspace:{mode:'isolated'},input};
      await manager.query("UPDATE task_acceptance_rounds SET decision='supplement',decided_at=now(),supplement_node=$2::jsonb WHERE id=$1",[latest.id,JSON.stringify(node)]);
      await manager.query("UPDATE tasks SET state='planned',updated_at=now() WHERE id=$1",[taskId]);
      return latest.round;
    });
    const message=fence?.source==='autonomy'?'中台已针对缺项发起自动补查。':'管理员要求继续补查，已将原需求、前次答复、证据及缺项交给新的研究节点。';
    await this.sessions.append(taskId,{kind:'supplement_requested',message,detail:{round}});
    await this.activities.append({taskId,kind:'supplement_requested',state:'planned',message,detail:{round},source:'control_plane'});
    await this.scheduler.advance(taskId);
    return {state:'running',decision:'supplement'};
  }

  private async reworkTask(taskId: string,reviewId?:string): Promise<{ state: 'running'|'planning'; decision: 'rework' }> {
    const task = (await this.dataSource.query<Array<{ id: string; state: string; revision_number:number }>>(`SELECT id, state,revision_number FROM tasks WHERE id=$1`, [taskId]))[0];
    if (!task) throw new NotFoundException('Task not found.');
    if (task.state !== 'awaiting_review') throw new ConflictException('Task is not awaiting a human review decision.');
    const nodes = await this.dataSource.query<Array<Record<string, unknown>>>(`SELECT n.id, n.node_key, n.state, n.input, n.output, n.capability, n.depends_on FROM task_nodes n JOIN task_plans p ON p.id=n.plan_id WHERE p.task_id=$1 AND p.version=(SELECT max(version) FROM task_plans WHERE task_id=$1) AND NOT EXISTS (SELECT 1 FROM task_capability_calls c WHERE c.child_node_id=n.id) ORDER BY n.created_at`, [taskId]);
    const quality = nodes.find((node) => text(node.capability) === 'quality.define_and_verify' && qualityFailed(record(node.output)));
    if (!quality) throw new ConflictException('Only a failed quality result may be reworked.');
    const pptKey = strings(quality.depends_on).find((dependency) => nodes.find((node) => text(node.node_key) === dependency && text(node.capability) === 'presentation.create'));
    const ppt = pptKey ? nodes.find((node) => text(node.node_key) === pptKey) : undefined;
    if (!ppt) {
      const feedback = text(record(record(quality.output).output).summary) || '请根据上一版质检意见修订对应的交付文档。';
      await this.requestRevision(taskId,{decision:'revise',message:feedback.slice(0,4000),reviewId},'quality-revision-'+task.revision_number);
      return {state:'planning',decision:'rework'};
    }
    const [pptAttempt, qualityAttempt] = await Promise.all([this.latestAttempt(text(ppt.id)), this.latestAttempt(text(quality.id))]);
    if (!pptAttempt || !qualityAttempt) throw new ConflictException('The failed delivery does not have a retained execution record.');
    const [pptArtifacts, qualityArtifacts] = await Promise.all([this.artifacts.listForAttempt(taskId, pptAttempt.id), this.artifacts.listForAttempt(taskId, qualityAttempt.id)]);
    const previousPresentation = pptArtifacts.find((artifact) => artifact.originalPath === 'presentation.pptx');
    const assessment = qualityArtifacts.find((artifact) => artifact.originalPath === 'quality-assessment.json');
    const criteria = qualityArtifacts.find((artifact) => artifact.originalPath === 'acceptance-criteria.json');
    if (!previousPresentation || !assessment || !criteria) throw new ConflictException('The failed delivery is missing its archived PPT or quality materials.');
    const cycle = pptAttempt.attemptNumber + 1;
    const [pptFile, assessmentFile, criteriaFile] = await Promise.all([
      this.artifacts.openForDownload(taskId, previousPresentation.id), this.artifacts.openForDownload(taskId, assessment.id), this.artifacts.openForDownload(taskId, criteria.id),
    ]);
    const pptNodeKey = text(ppt.node_key);
    await Promise.all([
      this.workspaces.clearNodeReworkOutputs(taskId, pptNodeKey, PPT_REWORK_OUTPUTS,task.revision_number),
      this.workspaces.clearNodeReworkOutputs(taskId, text(quality.node_key), QUALITY_REWORK_OUTPUTS,task.revision_number),
    ]);
    const presentationPath = await this.workspaces.writeNodeReworkInput(taskId, pptNodeKey, `previous-presentation-${cycle}.pptx`, pptFile.content,task.revision_number);
    const assessmentPath = await this.workspaces.writeNodeReworkInput(taskId, pptNodeKey, `previous-quality-assessment-${cycle}.json`, assessmentFile.content,task.revision_number);
    const criteriaPath = await this.workspaces.writeNodeReworkInput(taskId, pptNodeKey, `previous-acceptance-criteria-${cycle}.json`, criteriaFile.content,task.revision_number);
    const failureSummary = qualitySummary(record(quality.output));
    const contextPath = await this.workspaces.writeNodeReworkInput(taskId, pptNodeKey, `retry-context-${cycle}.md`, reworkContext(cycle, failureSummary, presentationPath, assessmentPath, criteriaPath),task.revision_number);
    const plan = await this.currentPlan(taskId);
    const pptInput = reworkInput(plan, pptNodeKey, [presentationPath, assessmentPath, criteriaPath, contextPath]);
    const qualityInput = staticInput(plan, text(quality.node_key));
    await this.workspaces.writeReworkSnapshot(taskId, cycle, { taskId, cycle, decision: 'rework', pptNode: pptNodeKey, qualityNode: text(quality.node_key), sourceAttempt: pptAttempt.attemptNumber, qualityAttempt: qualityAttempt.attemptNumber, failureSummary, inputs: [presentationPath, assessmentPath, criteriaPath, contextPath] },task.revision_number);
    await this.dataSource.transaction(async (manager) => {
      await manager.query(`UPDATE task_nodes SET state='pending', input=$2::jsonb, output=NULL, updated_at=now() WHERE id=$1`, [ppt.id, JSON.stringify(pptInput)]);
      await manager.query(`UPDATE task_nodes SET state='pending', input=$2::jsonb, output=NULL, updated_at=now() WHERE id=$1`, [quality.id, JSON.stringify(qualityInput)]);
      const [, changed] = await manager.query(`UPDATE tasks SET state='planned', updated_at=now() WHERE id=$1 AND state='awaiting_review'`, [taskId]);
      if (!changed) throw new ConflictException('任务状态已更改。');
    });
    await this.sessions.append(taskId, { kind: 'human_rework_requested', message: '管理员已确认根据质检意见返工；上一版交付和验收材料已带入新的 PPT 任务。', detail: { cycle, pptNode: pptNodeKey, qualityNode: text(quality.node_key) } });
    await this.sessions.writeStateSnapshot(taskId, { taskId, state: 'planned', message: '管理员已发起基于质检意见的返工。', reworkCycle: cycle });
    await this.activities.append({ taskId, kind: 'human_rework_requested', state: 'planned', message: '管理员已发起返工，已将上一版交付和质检意见传入 PPT 智能体。', detail: { cycle, nodeKey: pptNodeKey }, source: 'control_plane' });
    await this.scheduler.advance(taskId);
    return { state: 'running', decision: 'rework' };
  }

  private async latestAttempt(nodeId: string): Promise<{ id: string; attemptNumber: number } | undefined> {
    const rows = await this.dataSource.query<Array<{ id: string; attemptNumber: number }>>(`SELECT id, attempt_number AS "attemptNumber" FROM task_attempts WHERE task_node_id=$1 AND state='completed' AND result IS NOT NULL ORDER BY attempt_number DESC LIMIT 1`, [nodeId]);
    return rows[0];
  }

  private async getTask(taskId: string): Promise<Record<string, unknown>> {
    const rows = await this.dataSource.query<Record<string, unknown>[]>(`SELECT * FROM tasks WHERE id=$1`, [taskId]);
    if (!rows[0]) throw new NotFoundException('Task not found.');
    return rows[0];
  }

  private async currentPlan(taskId: string): Promise<Record<string, unknown>> {
    const rows = await this.dataSource.query<Array<{ plan: unknown }>>(`SELECT plan FROM task_plans WHERE task_id=$1 ORDER BY version DESC LIMIT 1`, [taskId]);
    if (!rows[0]) throw new ConflictException('Task has no executable plan.');
    return record(rows[0].plan);
  }
}

function record(value: unknown): Record<string, unknown> { return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}; }
function text(value: unknown): string { return typeof value === 'string' ? value : ''; }
function strings(value: unknown): string[] { return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []; }
function qualityFailed(output: Record<string, unknown>): boolean { return output.status === 'succeeded' && record(output.output).passed === false; }
function qualitySummary(output: Record<string, unknown>): string { const value = record(output.output); const findings = Array.isArray(value.findings) ? value.findings.map((finding) => text(record(finding).message)).filter(Boolean) : []; return [text(value.summary), ...findings].filter(Boolean).join('；') || '质量验收未通过，请根据验收报告逐项改进。'; }
function staticInput(plan: Record<string, unknown>, nodeKey: string): Record<string, unknown> { const node = Array.isArray(plan.nodes) ? plan.nodes.find((item) => text(record(item).id) === nodeKey) : undefined; if (!node) throw new ConflictException(`Plan node ${nodeKey} is missing.`); return structuredClone(record(record(node).input)); }
function reworkInput(plan: Record<string, unknown>, nodeKey: string, materialPaths: string[]): Record<string, unknown> { const input = staticInput(plan, nodeKey); input.referenceMaterials = [...strings(input.referenceMaterials), ...materialPaths]; return input; }
function reworkContext(cycle: number, summary: string, presentation: string, assessment: string, criteria: string): string { return `# 第 ${cycle} 轮返工上下文\n\n管理员已确认基于上一版交付和质检意见返工。必须先阅读以下任务本地材料，再重新生成 presentation.pptx；不得忽略未通过原因。\n\n- 上一版 PPT：${presentation}\n- 质量验收报告：${assessment}\n- 验收标准：${criteria}\n\n## 必须解决的质检问题\n\n${summary}\n\n新的交付必须保留可追溯资料，并明确无法证实的事实。\n`; }

const PPT_REWORK_OUTPUTS = [
  '.mg-codex-last-message.txt', '.mg-codex-stdout.log', '.mg-codex-stderr.log',
  'presentation.pptx', 'ppt-qa.json', 'qa-notes.md', 'result.json', 'rendered',
] as const;
const QUALITY_REWORK_OUTPUTS = [
  '.mg-codex-last-message.txt', '.mg-codex-stdout.log', '.mg-codex-stderr.log',
  'quality-assessment.json', 'acceptance-criteria.json', 'acceptance-report.md', 'result.json', 'audit',
] as const;
