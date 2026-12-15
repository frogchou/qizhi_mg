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
import { activePeople, addMembers, audience, changeAudience, members, requireOwner, requireParticipant,
  type AudiencePatch, type ProjectAccess } from './participants.js';
import { recordDecision, revokeDecision, shareDelivery } from './publications.js';

const person=(key:string)=>`(SELECT json_build_object('id',c.id,'name',c.name) FROM console_tokens c WHERE c.id=${key})`;
const fields = `id,name,description,status,directories,created_at AS "createdAt",updated_at AS "updatedAt",
  scope,ever_shared AS "everShared",access_version AS version,${person('owner_token_id')} AS owner,${person('creator_token_id')} AS creator`;
const memoryProjection=(notes:string)=>`transaction_memory.id,task_id AS "taskId",kind,summary,transaction_status AS "transactionStatus",
  results,transaction_memory.created_at AS "createdAt", shared,shared_at AS "sharedAt",revoked_at AS "revokedAt",replaces_id AS "replacesId",
  ${person('actor_token_id')} AS actor,CASE WHEN ${notes} THEN snapshot->'workNotes' END AS notes`;
const memoryFields = `id,task_id AS "taskId",kind,summary,transaction_status AS "transactionStatus",results,created_at AS "createdAt",snapshot->'workNotes' AS notes`;
const historyPageSize = 50;
type HistoryRows = {
  tasks: {id:string;goal:string;state:string;executionMode:string;createdAt:string};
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

  people() { return activePeople(this.db); }

  async list(actor:string): Promise<FactoryTransaction[]> {
    return this.db.query(`SELECT ${fields},owner_token_id=$1 AS "canManage" FROM factory_transactions p
      WHERE transaction_participant(p,$1) ORDER BY updated_at DESC,id`,[actor]);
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

  async create(raw: unknown, owner: string) {
    const {scope,ids}=audience((raw??{}) as AudiencePatch,owner);
    const draft = await initializeTransaction(this.runner,raw);
    const id = randomUUID();
    await this.db.transaction(async db=>{
      const directories=[...systemDirectories,...draft.directories];
      await db.query(`INSERT INTO factory_transactions(id,name,description,directories,owner_token_id,creator_token_id,scope,ever_shared)
        VALUES($1,$2,$3,$4::jsonb,$5,$5,$6,$7)`,[id,draft.name,draft.description,JSON.stringify(directories),owner,scope,scope!=='personal']);
      await addMembers(db,id,ids);
      await this.addMemory(db,id,'initialized','已建立事务：'+draft.name,'active',
        {originalDescription:draft.brief,description:draft.description,directories,scope,ids},owner);
    });
    return this.detail(id,owner);
  }

  async update(id: string, raw: unknown, actor:string) {
    const patch = raw as (AudiencePatch & {status?:unknown;directories?:unknown}) | null;
    if (patch && (patch.scope!==undefined || patch.transferTo!==undefined || patch.memberIds!==undefined)) {
      if (patch.status!==undefined || patch.directories!==undefined)
        throw new BadRequestException('请单独修改参与范围或负责人。');
      await this.db.transaction(async db=>{
        const current=await this.get(db,id,'factory_edit',actor);
        requireOwner(current,actor);
        const change=await changeAudience(db,id,current,patch);
        await this.addMemory(db,id,change.kind,change.summary,current.status,change.snapshot,actor);
      });
      return this.detail(id,actor);
    }
    if (!patch || (patch.status===undefined && patch.directories===undefined))
      throw new BadRequestException('请指定事务状态或资料目录。');
    const status = patch.status;
    if (status!==undefined && status!=='active' && status!=='completed') throw new BadRequestException('无效的事务状态。');
    const changes = patch.directories===undefined ? [] : projectDirectories(patch.directories);
    await this.db.transaction(async db=>{
      const current = await this.get(db,id,'factory_edit',actor);
      if (status!==undefined) requireOwner(current,actor);
      if (changes.length && (status ?? current.status)!=='active') throw new ConflictException('请先恢复事务再修改目录。');
      if (patch.version!==undefined && current.version!==patch.version) throw new ConflictException('参与范围已变更，请刷新后再操作。');
      const next = status ?? current.status;
      if (next!==current.status) {
        if (next==='completed') {
          const [open] = await db.query(`SELECT id FROM tasks WHERE transaction_id=$1
            AND state NOT IN ('accepted','failed','planning_failed','cancelled') LIMIT 1`,[id]);
          if (open) throw new ConflictException('事务中还有未结束的工单。');
        }
        await db.query('UPDATE factory_transactions SET status=$2,updated_at=now() WHERE id=$1',[id,next]);
        await this.addMemory(db,id,'status_changed',next==='active'?'已恢复事务，可继续提工单。':'事务已完成。',next,{previous:current.status,status:next},actor);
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
          {previous:current.directories,directories},actor);
      }
    });
    return this.detail(id,actor);
  }

  async detail(id: string, actor:string) {
    let archivePending = 0;
    try { await this.flush(id); } catch (error) {
      const [row] = await this.db.query<{count:number}[]>(
        'SELECT count(*)::int AS count FROM transaction_memory WHERE transaction_id=$1 AND NOT published',[id]);
      if (!row?.count) throw error;
      archivePending = row.count;
      this.logger.warn('transactions','memory_publication_pending',{detail:{transactionId:id,pending:archivePending}});
    }
    return this.db.transaction('REPEATABLE READ',async db=>{
      const project = await this.get(db,id,undefined,actor);
      const tasks=await this.historyPage(db,id,'tasks',actor);
      const memory=await this.historyPage(db,id,'memory',actor);
      return {...project,canManage:project.owner?.id===actor,members:await members(db,id),
        tasks:tasks.items,memory:memory.items,decisions:await this.decisions(db,id),
        nextTasks:tasks.next,nextMemory:memory.next,archivePending};
    });
  }

  async page(id:string, kind:string, cursor:string, actor:string) {
    if (kind !== 'tasks' && kind !== 'memory') throw new BadRequestException('历史页类型必须为 tasks 或 memory。');
    return this.db.transaction('REPEATABLE READ',async db=>{
      await this.get(db,id,undefined,actor);
      return this.historyPage(db,id,kind,actor,cursor.toLowerCase());
    });
  }

  private async historyPage<K extends keyof HistoryRows>(db:EntityManager,id:string,kind:K,actor:string,cursor?:string) {
    const table = kind === 'tasks' ? 'tasks' : 'transaction_memory';
    // The original task goal and state are common progress. Only a deliberate release makes its answer visible.
    const columns = kind === 'tasks' ? `id,goal,state,execution_mode AS "executionMode",created_at AS "createdAt",revision_number AS revision,
      ${person('owner_token_id')} AS requester, coalesce(owner_token_id=$2,false) AS mine,
      EXISTS (SELECT 1 FROM transaction_memory m WHERE m.task_id=tasks.id AND m.kind='task_accepted'
        AND m.published AND m.shared AND m.snapshot->>'revision_number'=tasks.revision_number::text) AS shared`
      : memoryProjection('actor_token_id=$2 OR p.test_candidate_id IS NOT NULL');
    const filter = kind === 'memory' ? ' AND published AND (shared OR actor_token_id=$2 OR p.test_candidate_id IS NOT NULL)' : '';
    const source = kind === 'memory' ? `${table} JOIN factory_transactions p ON p.id=transaction_id` : table;
    const parameters = [id,actor];
    let boundary = '';
    if (cursor) {
      const args=kind==='tasks' ? [id,cursor] : [id,actor,cursor];
      const [anchor] = await db.query<{time:string}[]>(`SELECT ${table}.created_at::text AS time
        FROM ${source} WHERE transaction_id=$1 AND ${table}.id=${kind==='tasks'?'$2':'$3'} ${filter}`,args);
      if (!anchor) throw new NotFoundException('历史记录游标不存在。');
      parameters.push(anchor.time,cursor);
      boundary = ` AND (${table}.created_at,${table}.id) < ($3::timestamptz,$4)`;
    }
    const items = await db.query<HistoryRows[K][]>(`SELECT ${columns} FROM ${source}
      WHERE transaction_id=$1${filter}${boundary} ORDER BY ${table}.created_at DESC,${table}.id DESC LIMIT ${historyPageSize+1}`,parameters);
    const more = items.length > historyPageSize;
    if (more) items.pop();
    return {items,next:more ? items[items.length-1].id : null};
  }

  private async contribute(id:string,actor:string,body:unknown,write:(db:EntityManager,project:ProjectAccess)=>Promise<void>) {
    await this.db.transaction(async db=>{
      const project=await this.get(db,id,'factory_edit',actor);
      if (project.status!=='active') throw new ConflictException('请先恢复事务。');
      const version=(body as AudiencePatch|null)?.version;
      if (version!==undefined && project.version!==version) throw new ConflictException('事务参与范围已变更，请刷新后再提交。');
      await write(db,project);
    });
    return this.detail(id,actor);
  }
  registerMaterial(id:string, body:unknown, actor:string) {
    return this.contribute(id,actor,body,async db=>{
      await registerTransactionMaterial(db,this.workspaces,id,body,actor);
    });
  }
  async share(id:string,body:unknown,actor:string) {
    await this.flush(id);
    return this.contribute(id,actor,body,db=>shareDelivery(db,id,actor,body));
  }
  decision(id:string,body:unknown,actor:string,revokeId?:string) {
    return this.contribute(id,actor,body,(db,project)=>{
      requireOwner(project,actor);
      return revokeId ? revokeDecision(db,id,actor,revokeId) : recordDecision(db,id,actor,body);
    });
  }
  private decisions(db:EntityManager,id:string):Promise<TransactionMemory[]> {
    return db.query(`SELECT ${memoryProjection('false')} FROM transaction_memory
      WHERE transaction_id=$1 AND published AND shared AND kind='decision' AND revoked_at IS NULL ORDER BY created_at DESC,id`,[id]);
  }
  /** Every participant sees the same upload and output catalog. Do not expose execution logs or local storage paths. */
  async orderFiles(id:string,taskId:string,actor:string) {
    const rows=await this.db.query<Array<{kind:string|null;fileId:string;title:string;mediaType:string;sizeBytes:number;canClassify:boolean}>>(`
      SELECT f.kind,f.file_id AS "fileId",f.result->>'title' AS title,f.result->>'mediaType' AS "mediaType",
        (f.result->>'sizeBytes')::float8 AS "sizeBytes",coalesce(f.can_classify,false) AS "canClassify"
      FROM tasks t JOIN factory_transactions p ON p.id=t.transaction_id
      LEFT JOIN transaction_order_files f ON f.transaction_id=p.id AND f.task_id=t.id
      WHERE p.id=$1 AND t.id=$2 AND transaction_participant(p,$3) ORDER BY f.created_at DESC,f.file_id`,[id,taskId,actor]);
    if(!rows.length) throw new NotFoundException('事务中没有该工单。');
    return {
      inputs:rows.filter(r=>r.kind==='inputs').map(r=>({id:r.fileId,displayName:r.title,mediaType:r.mediaType,sizeBytes:r.sizeBytes,canClassify:r.canClassify})),
      artifacts:rows.filter(r=>r.kind==='artifacts').map(r=>({id:r.fileId,fileName:r.title,mediaType:r.mediaType,sizeBytes:r.sizeBytes})),
    };
  }

  async context(id: string, excludeOrder?:string): Promise<TransactionContext> {
    await this.flush(id);
    return this.db.transaction('REPEATABLE READ',async db=>{
      const transaction = await this.get(db,id);
      const visible = `transaction_id=$1 AND published AND revoked_at IS NULL ${transaction.everShared?'AND shared':''}`;
      const memory=await db.query<TransactionMemory[]>(`SELECT ${memoryProjection(transaction.everShared?'false':'true')}
        FROM transaction_memory WHERE ${visible} AND kind NOT IN ('decision','decision_revoked')
        ORDER BY created_at DESC,id LIMIT 32`,[id]);
      const results=await db.query<{results:TransactionResult[]}[]>(`SELECT results FROM transaction_file_index
        WHERE ${visible} AND (kind NOT IN ('inputs','artifacts') OR task_id IS DISTINCT FROM $2)
        ORDER BY created_at DESC,id`,[id,excludeOrder??null]);
      return {...transaction,root:this.workspaces.transactionRoot(id),memory,decisions:await this.decisions(db,id),
        files:results.flatMap(r=>r.results)};
    });
  }

  async download(id: string, memoryId: string, index: number,actor:string) {
    const [entry] = await this.db.query<{results:TransactionResult[]}[]>(
      `SELECT m.results FROM transaction_memory m JOIN factory_transactions p ON p.id=m.transaction_id
       WHERE m.transaction_id=$1 AND m.id=$2 AND m.published AND m.revoked_at IS NULL
       AND ((transaction_participant(p,$3) AND (m.shared OR m.actor_token_id=$3)) OR p.test_candidate_id IS NOT NULL)`,[id,memoryId,actor]);
    const result = entry?.results[index];
    if (!result) throw new NotFoundException('事务成果不存在。');
    const bytes = await readRegular(this.workspaces.transactionRoot(id),result.path,result.sizeBytes);
    if (bytes.length!==result.sizeBytes || hash(bytes)!==result.sha256) throw new ConflictException('事务成果校验失败。');
    return {bytes,fileName:basename(result.path),mediaType:result.mediaType};
  }

  private async get(db: Pick<EntityManager,'query'>, id: string, lock?:'factory_edit'|'publish',actor?:string) {
    const [project] = await db.query<(FactoryTransaction & ProjectAccess)[]>(`SELECT ${fields} FROM factory_transactions p
      WHERE id=$1 AND owner_kind='personal' ${lock==='factory_edit'?'AND test_candidate_id IS NULL':''}
      ${actor?'AND (transaction_participant(p,$2) OR p.test_candidate_id IS NOT NULL)':''}
      ${lock?'FOR UPDATE':''}`,actor?[id,actor]:[id]);
    if (!project) throw new NotFoundException('事务不存在。');
    if (lock==='factory_edit') await requireParticipant(db,id,actor);
    return project;
  }
  private async addMemory(db: EntityManager, id:string, kind:string, summary:string, status:TransactionStatus, snapshot:unknown,actor?:string) {
    await db.query(`INSERT INTO transaction_memory(transaction_id,kind,summary,transaction_status,snapshot,actor_token_id,shared)
      VALUES($1,$2,$3,$4,$5::jsonb,$6,true)`,[id,kind,summary,status,JSON.stringify(snapshot),actor??null]);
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
      if (event.kind==='task_accepted') {
        const archive=await archiveAccepted(db,root,event,this.artifacts);
        ({summary,results}=archive);
        event.snapshot.deliveryExcerpt=archive.excerpt;
      }
      else if (stateLabels[event.kind]) summary = stateLabels[event.kind]+'：'+summary;
      const record = {id:event.id,taskId:event.taskId,kind:event.kind,summary,transactionStatus:event.transactionStatus,
        createdAt:event.createdAt,results,...(event.notes?.length?{notes:event.notes}:{}),
        ...(event.kind.startsWith('task_')?{revision:event.snapshot.revision_number}:{change:event.snapshot})};
      await atomicWrite(root,'memory',event.id+'.json',json(record));
      await db.query(`UPDATE transaction_memory SET summary=$2,results=$3::jsonb,published=true,snapshot=$4,
        shared=shared OR kind='task_accepted',
        shared_at=CASE WHEN kind='task_accepted' THEN coalesce(shared_at,clock_timestamp()) ELSE shared_at END
        WHERE id=$1`,[event.id,summary,JSON.stringify(results),event.snapshot]);
    }
    await db.query('UPDATE factory_transactions SET updated_at=clock_timestamp() WHERE id=$1',[id]);
    await atomicWrite(root,'memory','transaction.json',json(await this.get(db,id)));
  }
}

