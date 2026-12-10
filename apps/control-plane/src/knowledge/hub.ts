import {
  BadRequestException,
  ForbiddenException,
  ServiceUnavailableException,
  ConflictException,
} from '@nestjs/common';
import { readFileSync } from 'node:fs';
import { mkdir, rename, writeFile, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { knowledgeToolset } from '../../../../packages/agent-protocol/src/knowledge-tools.js';
import { validateToolData } from '../assembly/resources.validation.js';
import { providers, type Adapter, type Connection, type Dataset } from './providers.js';

type System = Connection & {
  id: string;
  name: string;
  provider: string;
  enabled: boolean;
  allow?: readonly string[];
};
type Entry = Dataset & { systemId: string; configured: true };
type State = {
  id: string;
  name: string;
  provider: string;
  enabled: boolean;
  status: 'connected' | 'unavailable' | 'disabled';
  count: number;
  managed: boolean;
};
type Catalog = {
  systems: State[];
  items: Entry[];
  connection: {
    status: 'connected' | 'unavailable' | 'unconfigured';
    scope: 'configured';
    observedAt: string;
    configuredCount: number;
    visibleCount: number | null;
    missingDatasetIds: string[];
    message: string;
  };
};
type Args = {
  systemId?: string;
  keyword?: string;
  page?: number;
  pageSize?: number;
  datasetId: string;
  documentId: string;
  query: string;
  offset?: number;
};
function bad(): never {
  throw new BadRequestException('请检查系统标识、类型、连接地址及凭据。');
}
function unavailable(): never {
  throw new ServiceUnavailableException('知识库连接失败，请检查地址、凭据和服务状态。');
}
function paginate<T>(items: T[], page: number, pageSize: number, total = items.length) {
  return { items, page, total, nextPage: page * pageSize < total ? page + 1 : null };
}
export class KnowledgeHub {
  private systems: System[] = [];
  private cache?: { until: number; value: Promise<Catalog> };
  private saving = false;
  constructor(
    private file: string,
    primary?: Connection & { allow?: readonly string[] },
    private fetcher = globalThis.fetch,
    private adapters: Record<string, Adapter> = providers,
  ) {
    if (primary?.apiKey)
      this.systems.push({ ...primary, id: 'primary', name: 'RAGFlow', provider: 'ragflow', enabled: true });
    try {
      const saved = JSON.parse(readFileSync(file, 'utf8'));
      if (!Array.isArray(saved)) throw Error('知识库配置格式错误');
      this.systems.push(...saved);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw Error('无法加载知识库连接配置');
    }
  }
  private client(s: System) {
    return this.adapters[s.provider](s, this.fetcher);
  }
  snapshot(force = false) {
    if (!force && this.cache && this.cache.until > Date.now()) return this.cache.value;
    const value = this.discover(this.systems);
    this.cache = { until: Date.now() + 60000, value };
    return value;
  }
  private async discover(systems: System[]): Promise<Catalog> {
    const batches = await Promise.all(
      systems.map(async (s) => {
        const state: State = {
          id: s.id,
          name: s.name,
          provider: s.provider,
          enabled: s.enabled,
          status: 'disabled',
          count: 0,
          managed: s.id !== 'primary',
        };
        let entries: Entry[] = [];
        if (s.enabled)
          try {
            const data = await this.client(s).datasets();
            entries = data
              .filter((d) => !s.allow || s.allow.includes(d.id))
              .map((d) => ({
                ...d,
                configured: true,
                systemId: s.id,
                id: s.id === 'primary' ? d.id : s.id + ':' + d.id,
              }));
            state.status = 'connected';
            state.count = entries.length;
          } catch {
            state.status = 'unavailable';
          }
        return { state, entries };
      }),
    );
    const items = batches.flatMap((b) => b.entries),
      states = batches.map((b) => b.state);
    const active = states.filter((s) => s.enabled).length,
      ok = states.filter((s) => s.status === 'connected').length;
    const missingDatasetIds = systems.flatMap(
      (s) => s.allow?.filter((id) => !items.some((i) => i.id === id)) ?? [],
    );
    return {
      systems: states,
      items,
      connection: {
        status: ok ? 'connected' : active ? 'unavailable' : 'unconfigured',
        scope: 'configured',
        observedAt: new Date().toISOString(),
        configuredCount: items.length + missingDatasetIds.length,
        visibleCount: ok ? items.length : null,
        missingDatasetIds,
        message:
          '已连接 ' +
          ok +
          ' / ' +
          active +
          ' 个系统，发现 ' +
          items.length +
          ' 个可用知识库。' +
          (ok < active ? '部分连接不可用。' : ''),
      },
    };
  }
  async admin(force = false) {
    const catalog = await this.snapshot(force);
    return {
      providers: Object.keys(this.adapters),
      version: 1,
      tools: knowledgeToolset.map((t) => t.name),
      systems: catalog.systems.map((s) => ({ ...s, baseUrl: this.systems.find((x) => x.id === s.id)?.baseUrl })),
    };
  }
  async manage(raw: Record<string, unknown>) {
    if (raw?.action === 'refresh') return this.admin(true);
    if (this.saving) throw new ConflictException('另一项知识库配置正在保存。');
    const { id, action } = raw ?? {};
    if (typeof id !== 'string' || !/^([a-z][a-z0-9_-]{0,30})$/.test(id) || id === 'primary' || id === 'system')
      bad();
    const prev = this.systems.find((x) => x.id === id);
    this.saving = true;
    try {
      let next: System;
      if (action === 'disable' || action === 'enable') {
        if (!prev) bad();
        next = { ...prev, enabled: action === 'enable' };
      } else {
        const { provider, baseUrl, name, apiKey } = raw;
        if (
          (action !== 'save' && action !== 'test') ||
          typeof name !== 'string' ||
          !name.trim() ||
          name.length > 80 ||
          typeof provider !== 'string' ||
          !Object.hasOwn(this.adapters, provider) ||
          typeof baseUrl !== 'string' ||
          baseUrl.length > 1024
        )
          bad();
        let url: URL;
        try {
          url = new URL(baseUrl);
        } catch {
          bad();
        }
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash)
          bad();
        const address = url.href.replace(/\/+$/, '');
        const key = apiKey || (prev?.baseUrl === address && prev.provider === provider ? prev.apiKey : '');
        if (typeof key !== 'string' || !key.trim() || key.length > 4096 || /[\r\n]/.test(key)) bad();
        next = {
          id,
          name: name.trim(),
          baseUrl: address,
          provider,
          apiKey: key.trim(),
          enabled: prev?.enabled ?? true,
        };
        const data = await this.client(next).datasets().catch(unavailable);
        if (action === 'test') return { count: data.length };
      }
      const systems = [...this.systems.filter((x) => x.id !== id), next];
      if (systems.length > 32) bad();
      const tmp = this.file + '.' + randomUUID();
      try {
        await mkdir(dirname(this.file), { recursive: true });
        await writeFile(tmp, JSON.stringify(systems.filter((s) => s.id !== 'primary')), {
          mode: 0o600,
          flag: 'wx',
        });
        await rename(tmp, this.file);
      } finally {
        await rm(tmp, { force: true });
      }
      this.systems = systems;
      return await this.admin(true);
    } finally {
      this.saving = false;
    }
  }
  async call(tool: string, raw: unknown, limits: readonly (readonly string[])[]) {
    const spec = knowledgeToolset.find((x) => x.name === tool);
    if (!spec) throw new BadRequestException('未知知识库工具');
    validateToolData(spec.inputSchema, raw, '知识库参数');
    const args = raw as Args,
      { page = 1, pageSize = 5, offset = 0 } = args;
    const generation = this.systems;
    const catalog = await this.snapshot();
    if (generation !== this.systems) unavailable();
    const allowed = catalog.items.filter((d) =>
      limits.every((ids) => ids.includes(d.id) || ids.includes('system:' + d.systemId)),
    );
    const list = <T>(rows: T[]) =>
      paginate(rows.slice((page - 1) * pageSize, page * pageSize), page, pageSize, rows.length);
    if (tool === 'knowledge_systems_list')
      return list(
        catalog.systems
          .filter((s) => s.enabled)
          .map(({ id, name, provider, status }) => ({
            id,
            name,
            provider,
            status,
            count: allowed.filter((d) => d.systemId === id).length,
          }))
          .filter((s) => !limits.length || s.count),
      );
    if (catalog.systems.some((s) => s.enabled) && !catalog.systems.some((s) => s.status === 'connected'))
      unavailable();
    if (tool === 'knowledge_datasets_list')
      return list(
        allowed.filter(
          (d) =>
            (!args.systemId || args.systemId === d.systemId) &&
            (!args.keyword ||
              (d.name + ' ' + (d.description ?? '')).toLowerCase().includes(args.keyword.toLowerCase())),
        ),
      );
    const d = allowed.find((x) => x.id === args.datasetId),
      s = this.systems.find((x) => x.id === d?.systemId && x.enabled);
    if (
      !d &&
      catalog.systems.some(
        (sys) =>
          sys.status === 'unavailable' &&
          sys.id === (args.datasetId.includes(':') ? args.datasetId.split(':')[0] : 'primary'),
      )
    )
      unavailable();
    if (!d || !s) throw new ForbiddenException('知识库不可用或超出工单范围。');
    const id = s.id === 'primary' ? d.id : d.id.slice(s.id.length + 1);
    const client = this.client(s),
      paging = { page, pageSize };
    try {
      const result =
        tool === 'knowledge_documents_list'
          ? await client.documents(id, paging)
          : tool === 'knowledge_search'
            ? await client.search(id, args.query, paging)
            : await client.read(id, args.documentId, paging);
      if (!this.systems.includes(s)) unavailable();
      const items = result.items.slice(0, pageSize).map((x) => {
        const source = { datasetId: d.id, systemId: s.id, datasetName: d.name };
        if (!('text' in x)) return { ...x, ...source };
        const end = offset + Math.floor(12000 / pageSize);
        return { ...x, ...source, text: x.text.slice(offset, end), nextOffset: end < x.text.length ? end : null };
      });
      return {
        ...paginate(items, page, pageSize, result.total),
        ...(result.total === undefined && { total: null, nextPage: items.length === pageSize ? page + 1 : null }),
      };
    } catch {
      unavailable();
    }
  }
}
