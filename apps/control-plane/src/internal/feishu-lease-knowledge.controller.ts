import { BadRequestException, Body, Controller, ForbiddenException, Get, Headers, Inject, Param, Post, Query } from '@nestjs/common';
import type { DataSource } from 'typeorm';
import { RagflowClient } from '../../../../packages/ragflow-client/src/client.js';
import { assemblyScopes } from '../assembly/scopes.js';
import { CONTROL_PLANE_DATA_SOURCE } from '../registry/registry.service.js';
import { TASK_RUNTIME_CONFIG, type TaskRuntimeConfig } from '../tasks/tasks.service.js';
import { activeTaskLease } from './active-task-lease.js';
import { taskDatasetScope } from '../knowledge/task-dataset-scope.js';

/** Compatibility endpoint for reviewed RAGFlow providers. The upstream key stays in the control plane. */
@Controller('/internal/v1/instances/:instanceId/ragflow/api/v1')
export class FeishuLeaseKnowledgeController {
  constructor(@Inject(CONTROL_PLANE_DATA_SOURCE) private db: DataSource,
    @Inject(TASK_RUNTIME_CONFIG) private config: TaskRuntimeConfig) {}

  private async grants(instanceId:string, authorization?:string) {
    const lease = await activeTaskLease(this.db.manager,instanceId,authorization?.match(/^Bearer (.+)$/i)?.[1]);
    const [provider] = await this.db.query(`SELECT n.id FROM task_nodes n
      JOIN agent_versions v ON v.agent_id=n.agent_id AND v.version=n.agent_version
      WHERE n.id=$1 AND (n.agent_id='ragflow-knowledge' OR (v.manifest->'resources'->'connections') ? 'ragflow')`,[lease.nodeId]);
    const task = await taskDatasetScope(this.db, lease.taskId);
    if (!provider || !task.ownerScoped) throw new ForbiddenException('此节点没有知识库租约。');
    const scopes = await assemblyScopes(this.db,lease.nodeId);
    const primary = this.config.knowledge ? (await this.config.knowledge.snapshot()).items.filter(d=>d.systemId==='primary').map(d=>d.id) : this.config.datasetIds;
    return (task.ids ?? []).filter(id=>primary.includes(id) && scopes.every(scope=>scope.config.datasetIds.includes(id)));
  }

  private client() { return new RagflowClient({baseUrl:this.config.ragflowBaseUrl,apiKey:this.config.ragflowApiKey}); }

  @Get('datasets')
  async datasets(@Param('instanceId') instanceId:string,@Headers('authorization') auth:string|undefined,@Query('id') id?:string) {
    const allowed = await this.grants(instanceId,auth);
    if (id!==undefined && !allowed.includes(id)) throw new ForbiddenException('知识库超出本节点范围。');
    const ids = id===undefined ? allowed : [id];
    const catalog = this.client();
    const items = await Promise.all(ids.map(dataset=>catalog.getDataset(dataset)));
    const current = await this.grants(instanceId,auth);
    return {code:0,data:items.filter(item=>item && current.includes(item.id))};
  }

  @Post('retrieval')
  async retrieve(@Param('instanceId') instanceId:string,@Headers('authorization') auth:string|undefined,
    @Body() body:{question?:unknown;dataset_ids?:unknown}) {
    const allowed = await this.grants(instanceId,auth);
    const ids = body?.dataset_ids;
    if (typeof body?.question!=='string' || !body.question.trim() || body.question.length>16000 || !Array.isArray(ids) ||
        !ids.length || ids.length>128 || new Set(ids).size!==ids.length) throw new BadRequestException('无效的知识库检索请求。');
    if (ids.some(id=>!allowed.includes(id))) throw new ForbiddenException('知识库超出本节点范围。');
    const question = body.question;
    const catalog = this.client();
    const batches = await Promise.all(ids.map(id=>catalog.retrieveFromDataset(question,id)));
    const current = await this.grants(instanceId,auth);
    if (ids.some(id=>!current.includes(id))) throw new ForbiddenException('知识库授权已变更。');
    return {code:0,data:{chunks:batches.flat().map(c=>({id:c.id,dataset_id:c.datasetId,document_id:c.documentId,
      document_keyword:c.title,content:c.content,similarity:c.similarity}))}};
  }
}
