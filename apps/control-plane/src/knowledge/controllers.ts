import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Inject,
  Param,
  Post,
  ServiceUnavailableException,
  UseGuards,
} from '@nestjs/common';
import type { DataSource } from 'typeorm';
import { CONTROL_PLANE_DATA_SOURCE } from '../registry/registry.service.js';
import { TASK_RUNTIME_CONFIG, type TaskRuntimeConfig } from '../tasks/tasks.service.js';
import { AdminAuthGuard } from '../config/auth.guard.js';
import { activeTaskLease } from '../internal/active-task-lease.js';
import { nativeRuntimeEnabled } from '../assembly/native-skills.js';
import { assemblyScopes, runtimeNativeScope } from '../assembly/scopes.js';
import { taskDatasetScope } from './task-dataset-scope.js';

@Controller('/v1/factory/knowledge-systems')
@UseGuards(AdminAuthGuard)
export class KnowledgeAdminController {
  constructor(@Inject(TASK_RUNTIME_CONFIG) private config: TaskRuntimeConfig) {}
  @Get() list() {
    if (!this.config.knowledge) throw new ServiceUnavailableException();
    return this.config.knowledge.admin();
  }
  @Post() update(@Body() body: Record<string, unknown>) {
    if (!this.config.knowledge) throw new ServiceUnavailableException();
    return this.config.knowledge.manage(body);
  }
}

@Controller('/internal/v1/instances/:instanceId/knowledge')
export class KnowledgeController {
  constructor(
    @Inject(CONTROL_PLANE_DATA_SOURCE) private db: DataSource,
    @Inject(TASK_RUNTIME_CONFIG) private config: TaskRuntimeConfig,
  ) {}
  @Post() async invoke(
    @Param('instanceId') id: string,
    @Body() body: { leaseToken?: unknown; tool: string; args: unknown },
  ) {
    const lease = await activeTaskLease(this.db.manager, id, body?.leaseToken);
    const scopes = await assemblyScopes(this.db, lease.nodeId);
    if (!this.config.knowledge || !runtimeNativeScope(scopes, nativeRuntimeEnabled()))
      throw new ForbiddenException();
    const task = await taskDatasetScope(this.db, lease.taskId);
    const limits = scopes.map((s) => s.config.datasetIds).filter((ids) => ids.length);
    if (task.ids !== null) limits.push(task.ids);
    const result = await this.config.knowledge.call(body.tool, body.args, limits);
    await activeTaskLease(this.db.manager, id, body.leaseToken);
    if (task.ownerScoped) {
      const current = await taskDatasetScope(this.db, lease.taskId);
      if (task.ids?.some(dataset => !current.ids?.includes(dataset))) throw new ForbiddenException('知识库授权已变更。');
    }
    return result;
  }
}
