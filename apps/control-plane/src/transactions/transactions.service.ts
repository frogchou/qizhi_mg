import { BadRequestException, ConflictException, NotFoundException, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { basename, dirname } from 'node:path';
import type { DataSource, EntityManager } from 'typeorm';
import type { CodexRunner } from '../../../../packages/codex-runtime/src/index.js';
import { atomicWrite, canonicalDirectory, ensureDirectory, hash, json, readRegular } from '../../../../packages/assembled-agent/src/files.js';
import { OperationalLogger } from '../observability/operational-logger.js';
import type { TaskArtifactService } from '../tasks/task-artifact.service.js';
import type { TaskWorkspaceService } from '../tasks/task-workspace.service.js';
import { initializeTransaction, projectDirectories, systemDirectories } from './initialize.js';
import { archiveAccepted, type PendingMemory } from './transaction-archive.js';
import { registerTransactionMaterial } from './materials.js';
import type { FactoryTransaction, TransactionContext, TransactionDirectory, TransactionMemory, TransactionResult, TransactionStatus } from './types.js';

const fields = 'id,name,description,status,directories,created_at AS "createdAt",updated_at AS "updatedAt"';
const memoryFields = `id,task_id AS "taskId",kind,summary,transaction_status AS "transactionStatus",results,created_at AS "createdAt",snapshot->'workNotes' AS notes`;
const historyPageSize = 50;
type HistoryRows = {
  tasks: {id:string;goal:string;state:string;createdAt:string};
  memory: TransactionMemory;
};
const stateLabels: Record<string,string> = {task_failed:'执行失败', task_planning_failed:'规划失败', task_cancelled:'已停止'};

export class TransactionsService implements OnApplicationBootstrap, OnModuleDestroy {
  private timer?: NodeJS.Timeout;
  private draining?: Promise<void>;

  constructor(private readonly db: DataSource, private readonly workspaces: TaskWorkspaceService,
    private readonly artifacts: TaskArtifactService, private readonly runner: CodexRunner,
    private readonly logger = new OperationalLogger()) {}

  onApplicationBootstrap() {
    this.timer = setInterval(()=>this.schedule(),10_000);
    this.timer.unref();
    this.schedule();
  }
  async onModuleDestroy() { clearInterval(this.timer); await this.draining; }
  private schedule() {
    if (this.draining) return;
    this.draining = this.recover().catch(()=>this.logger.warn('transactions','memory_queue_unavailable')).finally(()=>{ this.draining=undefined; });
  }
  private async recover() {
    const pending = await this.db.query<{id:string}[]>('SELECT DISTINCT transaction_id AS id FROM transaction_memory WHERE NOT published');
    for (const {id} of pending) {
      try { await this.flush(id); } catch { this.logger.warn('transactions','memory_publication_pending',{detail:{transactionId:id}}); }
    }
  }

  async list(owner?: string): Promise<FactoryTransaction[]> {
    return this.db.query(`SELECT ${fields} FROM factory_transactions WHERE test_candidate_id IS NULL AND owner_kind='personal' ${owner ? 'AND owner_token_id=$1' : ''} ORDER BY updated_at DESC,id`,owner ? [owner] : []);
  }

  /** The candidate owns this durable test history across independent trial requests and restarts. */
  async openCandidateTransaction(candidateId: string, displayName: string, version: string): Promise<string> {
    const name = `${displayName} v${version} 测试事务`;
    const description = '保存同一封存候选包的试跑工单、工作笔记和验收成果。';
    const id = await this.db.transaction(async manager => {
      const [created] = await manager.query<{id:string}[]>(`INSERT INTO factory_transactions
        (id,test_candidate_id,name,description,directories) VALUES($1,$2,$3,$4,$5::jsonb)
        ON CONFLICT(test_candidate_id) DO NOTHING RETURNING id`,
        [randomUUID(),candidateId,name,description,JSON.stringify(systemDirectories)]);
      if (created) {
        await this.addMemory(manager,created.id,'initialized','已建立测试事务：'+name,'active',
          {candidateId,description,directories:systemDirectories});
        return created.id;
      }
      const [existing] = await manager.query<{id:string}[]>('SELECT id FROM factory_transactions WHERE test_candidate_id=$1',[candidateId]);
      return existing.id;
    });
    // Committed ownership and pending memory survive a failed filesystem publication.
    await this.flush(id);
    return id;
  }

  async create(raw: unknown, owner?: string) {
    const draft = await initializeTransaction(this.runner,raw);
    const id = randomUUID();
    await this.db.transaction(async db=>{
      await db.query('INSERT INTO factory_transactions(id,name,description,directories,owner_token_id) VALUES($1,$2,$3,$4::jsonb,$5)',
        [id,draft.name,draft.description,JSON.stringify([...systemDirectories,...draft.directories]),owner ?? null]);
      await this.addMemory(db,id,'initialized','已建立事务：'+draft.name,'active',
        {originalDescription:draft.brief,description:draft.description,directories:[...systemDirectories,...draft.directories]});
    });
    return this.detail(id);
  }

  async update(id: string, raw: unknown) {
    const patch = raw as {status?:unknown;directories?:unknown} | null;
    if (!patch || (patch.status===undefined && patch.directories===undefined))
      throw new BadRequestException('请指定事务状态或资料目录。');
    const status = patch.status;
    if (status!==undefined && status!=='active' && status!=='completed') throw new BadRequestException('无效的事务状态。');
    const changes = patch.directories===undefined ? [] : projectDirectories(patch.directories);
    await this.db.transaction(async db=>{
      const current = await this.get(db,id,'factory_edit');
      const next = status ?? current.status;
      if (next!==current.status) {
        if (next==='completed') {
          const [open] = await db.query(`SELECT id FROM tasks WHERE transaction_id=$1
            AND state NOT IN ('accepted','failed','planning_failed','cancelled') LIMIT 1`,[id]);
          if (open) throw new ConflictException('事务中还有未结束的工单。');
        }
        await db.query('UPDATE factory_transactions SET status=$2,updated_at=now() WHERE id=$1',[id,next]);
        await this.addMemory(db,id,'status_changed',next==='active'?'已恢复事务，可继续提工单。':'事务已完成。',next,{previous:current.status,status:next});
      }
      const dirs = new Map(current.directories.map(d=>[d.path.toLowerCase(),d]));
      const changed: TransactionDirectory[] = [];
      for (const change of changes) {
        const old = dirs.get(change.path.toLowerCase());
        if (old && old.path!==change.path) throw new BadRequestException('资料目录大小写冲突。');
        if (old?.purpose!==change.purpose) { dirs.set(change.path.toLowerCase(),change); changed.push(change); }
      }
      if (changed.length) {
        if (next==='completed') throw new ConflictException('请先恢复事务，再调整目录。');
        const directories = [...dirs.values()];
        projectDirectories(directories.filter(d=>!systemDirectories.some(s=>s.path===d.path)));
        await db.query('UPDATE factory_transactions SET directories=$2::jsonb,updated_at=now() WHERE id=$1',[id,JSON.stringify(directories)]);
        await this.addMemory(db,id,'layout_changed','调整资料目录：'+changed.map(d=>d.path+'（'+d.purpose+'）').join('、'),next,
          {previous:current.directories,directories});
      }
    });
    return this.detail(id);
  }

  async detail(id: string) {
    let archivePending = 0;
    try { await this.flush(id); } catch (error) {
      const [row] = await this.db.query<{count:number}[]>(
        'SELECT count(*)::int AS count FROM transaction_memory WHERE transaction_id=$1 AND NOT published',[id]);
      if (!row?.count) throw error;
      archivePending = row.count;
      this.logger.warn('transactions','memory_publication_pending',{detail:{transactionId:id,pending:archivePending}});
    }
    const project = await this.get(this.db,id);
    const [tasks,memory] = await Promise.all([
      this.historyPage(id,'tasks'),
      this.historyPage(id,'memory'),
    ]);
    return {...project,tasks:tasks.items,memory:memory.items,nextTasks:tasks.next,nextMemory:memory.next,archivePending};
  }

  async page(id:string, kind:string, cursor:string) {
    if (kind !== 'tasks' && kind !== 'memory') throw new BadRequestException('历史页类型必须为 tasks 或 memory。');
    await this.get(this.db,id);
    return this.historyPage(id,kind,cursor.toLowerCase());
  }

  private async historyPage<K extends keyof HistoryRows>(id:string, kind:K, cursor?:string) {
    const table = kind === 'tasks' ? 'tasks' : 'transaction_memory';
    const columns = kind === 'tasks' ? 'id,goal,state,created_at AS "createdAt"' : memoryFields;
    const published = kind === 'memory' ? ' AND published' : '';
    const parameters = [id];
    let boundary = '';
    if (cursor) {
      // Keep PostgreSQL timestamp precision when several records share the same millisecond.
      const [anchor] = await this.db.query<{owner:string|null;time:string}[]>(`SELECT transaction_id AS owner,created_at::text AS time
        FROM ${table} WHERE id=$1${published}`,[cursor]);
      if (!anchor) throw new NotFoundException('历史记录游标不存在。');
      if (anchor.owner !== id.toLowerCase()) throw new BadRequestException('历史记录游标不属于当前事务。');
      parameters.push(anchor.time,cursor);
      boundary = ' AND (created_at,id) < ($2::timestamptz,$3)';
    }
    const items = await this.db.query<HistoryRows[K][]>(`SELECT ${columns} FROM ${table}
      WHERE transaction_id=$1${published}${boundary} ORDER BY created_at DESC,id DESC LIMIT ${historyPageSize+1}`,parameters);
    const more = items.length > historyPageSize;
    if (more) items.pop();
    return {items,next:more ? items[items.length-1].id : null};
  }
  async registerMaterial(id:string, body:unknown) {
    await this.db.transaction(async manager=>{
      await registerTransactionMaterial(manager,this.workspaces,id,body);
    });
    return this.detail(id);
  }
  async context(id: string): Promise<TransactionContext> {
    await this.flush(id);
    const transaction = await this.get(this.db,id);
    const [memory,results] = await Promise.all([
      this.db.query<TransactionMemory[]>(`SELECT ${memoryFields} FROM transaction_memory WHERE transaction_id=$1 AND published ORDER BY created_at DESC,id LIMIT 32`,[id]),
      this.db.query<{results:TransactionResult[]}[]>(`SELECT results FROM transaction_memory WHERE transaction_id=$1 AND published AND kind IN ('task_accepted','material_added') ORDER BY created_at DESC,id`,[id]),
    ]);
    return {...transaction,root:this.workspaces.transactionRoot(id),memory,files:results.flatMap(r=>r.results)};
  }

  async download(id: string, memoryId: string, index: number) {
    const [entry] = await this.db.query<{results:TransactionResult[]}[]>(
      'SELECT results FROM transaction_memory WHERE transaction_id=$1 AND id=$2 AND published',[id,memoryId]);
    const result = entry?.results[index];
    if (!result) throw new NotFoundException('事务成果不存在。');
    const bytes = await readRegular(this.workspaces.transactionRoot(id),result.path,result.sizeBytes);
    if (bytes.length!==result.sizeBytes || hash(bytes)!==result.sha256) throw new ConflictException('事务成果校验失败。');
    return {bytes,fileName:basename(result.path),mediaType:result.mediaType};
  }

  private async get(db: Pick<EntityManager,'query'>, id: string, lock?:'factory_edit'|'publish') {
    const [project] = await db.query<FactoryTransaction[]>(`SELECT ${fields} FROM factory_transactions WHERE id=$1 AND owner_kind='personal'
      ${lock==='factory_edit'?'AND test_candidate_id IS NULL':''} ${lock?'FOR UPDATE':''}`,[id]);
    if (!project) throw new NotFoundException('事务不存在。');
    return project;
  }
  private async addMemory(db: EntityManager, id:string, kind:string, summary:string, status:TransactionStatus, snapshot:unknown) {
    await db.query(`INSERT INTO transaction_memory(transaction_id,kind,summary,transaction_status,snapshot) VALUES($1,$2,$3,$4,$5::jsonb)`,
      [id,kind,summary,status,JSON.stringify(snapshot)]);
  }
  private flush(id: string) { return this.db.transaction(db=>this.publish(db,id)); }

  private async publish(db: EntityManager, id: string) {
    // A single owner publishes each transaction's files in event order. A rollback leaves
    // the pending row intact. Retrying writes the same paths from the verified archives.
    const project = await this.get(db,id,'publish');
    const events = await db.query<PendingMemory[]>(`SELECT ${memoryFields},snapshot FROM transaction_memory
      WHERE transaction_id=$1 AND NOT published ORDER BY created_at,id FOR UPDATE`,[id]);
    if (!events.length) return;
    const root = this.workspaces.transactionRoot(id);
    await mkdir(dirname(root),{recursive:true,mode:0o700});
    await canonicalDirectory(dirname(root));
    await ensureDirectory(dirname(root),id);
    for (const directory of project.directories) await ensureDirectory(root,directory.path);
    for (const event of events) {
      let summary = event.summary;
      let results: TransactionResult[] = event.results;
      if (event.kind==='task_accepted') ({summary,results} = await archiveAccepted(db,root,event,this.artifacts));
      else if (stateLabels[event.kind]) summary = stateLabels[event.kind]+'：'+summary;
      const record = {id:event.id,taskId:event.taskId,kind:event.kind,summary,transactionStatus:event.transactionStatus,
        createdAt:event.createdAt,results,...(event.notes?.length?{notes:event.notes}:{}),
        ...(event.kind.startsWith('task_')?{revision:event.snapshot.revision_number}:{change:event.snapshot})};
      await atomicWrite(root,'memory',event.id+'.json',json(record));
      await db.query('UPDATE transaction_memory SET summary=$2,results=$3::jsonb,published=true WHERE id=$1',[event.id,summary,JSON.stringify(results)]);
    }
    await db.query('UPDATE factory_transactions SET updated_at=clock_timestamp() WHERE id=$1',[id]);
    await atomicWrite(root,'memory','transaction.json',json(await this.get(db,id)));
  }
}

