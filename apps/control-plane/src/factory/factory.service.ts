import type { ConsoleToken } from '../config/console-tokens.js';
import { Inject, Injectable } from '@nestjs/common';
import type { DataSource } from 'typeorm';
import { CONTROL_PLANE_DATA_SOURCE } from '../registry/registry.service.js';
import { TASK_RUNTIME_CONFIG, type TaskRuntimeConfig } from '../tasks/tasks.service.js';
import { FactoryChanges, formatCursor, parseCursor } from './factory-changes.js';
import { localAssetCounts, overview, overviewFacts } from './factory-overview.js';
import { agents, deliveries, monitor, productionLineInstances, quality, runtimeInventory, runtimeJobs, sources, tasks } from './factory-projections.js';
import { FactoryDatasets, FactoryResourceSampler } from './factory-resources.js';
import { integer, page, type FactoryQuery } from './factory-query.js';

const lists = { tasks, agents, quality, sources, deliveries, monitor };

@Injectable()
export class FactoryService {
  private readonly datasets: FactoryDatasets;
  private readonly sampler = new FactoryResourceSampler();
  private readonly changes: FactoryChanges;

  constructor(@Inject(CONTROL_PLANE_DATA_SOURCE) private readonly db: DataSource, @Inject(TASK_RUNTIME_CONFIG) config: TaskRuntimeConfig) {
    this.datasets = new FactoryDatasets(config);
    this.changes = new FactoryChanges(db);
  }

  private async catalog(token: ConsoleToken) {
    const catalog = await this.datasets.snapshot();
    if (token.role === 'admin') return catalog;
    const grants = new Set(token.datasetIds);
    const items = catalog.items.filter(d => grants.has(d.id) || grants.has('system:' + d.systemId));
    const { status, observedAt } = catalog.connection;
    const message = status === 'connected' ? 'RAGFlow 已连接。' :
      status === 'unconfigured' ? '尚未配置 RAGFlow 连接。' : 'RAGFlow 连接暂不可用。';
    return { items, connection: { status, observedAt, scope: 'configured' as const, message,
      configuredCount: items.length, visibleCount: status === 'connected' ? items.length : null, missingDatasetIds: [] } };
  }

  async overview(token: ConsoleToken) {
    const [watermarks, catalog] = await Promise.all([token.role === 'user' ? Promise.resolve(null) : this.changes.watermark(), this.catalog(token)]);
    const facts = await this.db.transaction('REPEATABLE READ', db => overviewFacts(db,token));
    return overview(facts, catalog.connection, watermarks ? formatCursor(watermarks) : '0.0');
  }

  list(name: keyof typeof lists, query: FactoryQuery, token: ConsoleToken) {
    const paging = page(query);
    return this.db.transaction('REPEATABLE READ', async db => lists[name](db,query,paging,token));
  }

  async assets(query: FactoryQuery, token: ConsoleToken) {
    const paging = page(query);
    const [catalog, assets] = await Promise.all([this.catalog(token),localAssetCounts(this.db.manager,token)]);
    const items=query.area&&catalog.systems?catalog.items.filter(item=>item.systemId===query.area):catalog.items;
    return { items: items.slice(paging.offset, paging.offset+paging.limit), total: query.area&&catalog.systems?items.length:catalog.connection.visibleCount,
      ...paging, ...(catalog.systems&&{systems:catalog.systems}), connection: catalog.connection, metrics: { inputCount: assets.inputs, artifactCount: assets.artifacts, sessionCount: assets.sessions },
      observedAt: catalog.connection.observedAt };
  }

  async runtimes(query: FactoryQuery, token: ConsoleToken) {
    const paging = page(query);
    if (query.area === 'line') return this.db.transaction('REPEATABLE READ', db => productionLineInstances(db,paging,token));
    const { jobs, inventory } = await this.db.transaction('REPEATABLE READ', async db => ({
      jobs: await runtimeJobs(db,query,paging,token), inventory: await runtimeInventory(db,token),
    }));
    const items = await Promise.all(jobs.items.map(async job => ({
      ...job, metrics: await this.sampler.sample(job.instanceId,job.unitName,job.state),
    })));
    return { ...jobs, inventory, items };
  }

  changesAfter(query: FactoryQuery, token: ConsoleToken, signal?: AbortSignal) {
    return this.changes.read(parseCursor(query.after), integer(query.waitMs, 0, 0, 25_000, 'waitMs'), token, signal);
  }
}
