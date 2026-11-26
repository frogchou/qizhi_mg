import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  HttpCode,
  Inject,
  NotFoundException,
  Optional,
  Param,
  Post,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { readdir, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { AdminAuthGuard } from '../config/auth.guard.js';
import { CapabilityCatalogService } from '../planning/capability-catalog.service.js';
import { loadWritingCatalog, publicOption } from '../../../../packages/codex-runtime/src/writing-resources.js';
import { CodexCliRunner, type CodexRunner } from '../../../../packages/codex-runtime/src/index.js';
import { ASSEMBLY_DRAFT_RUNNER, suggestAssembly, type DraftInput } from './assembly-draft.js';
import { TASK_RUNTIME_CONFIG, type TaskRuntimeConfig } from '../tasks/tasks.service.js';
import {
  declaredPackage,
  newer,
  packageKey,
  publishTextPackage,
  publishedTextProfile,
  templateDeclaration,
  type ReleaseRequest,
} from './managed-release.js';
import { RegistryService } from './registry.service.js';
import { installedUpgradePrefix } from './installed-package-files.js';

@Controller('/v1/factory')
@UseGuards(AdminAuthGuard)
export class FactoryReleaseController {
  private readonly root: string;
  private publication: Promise<void> = Promise.resolve();
  constructor(
    @Inject(RegistryService) private readonly registry: RegistryService,
    @Inject(TASK_RUNTIME_CONFIG) config: TaskRuntimeConfig,
    @Inject(CapabilityCatalogService) private readonly capabilities: CapabilityCatalogService,
    @Optional() @Inject(ASSEMBLY_DRAFT_RUNNER) private readonly draftRunner: CodexRunner = new CodexCliRunner(),
  ) {
    this.root = resolve(config.agentPackageRoot ?? join(process.cwd(), 'agents'));
  }

  @Post('assembly-drafts') @HttpCode(200)
  async draft(@Body() input: DraftInput, @Res({passthrough:true}) reply?:FastifyReply) {
    const cancellation=new AbortController();
    const disconnected=()=>cancellation.abort();
    reply?.raw.once('close',disconnected);
    try { return await suggestAssembly(input,await this.assemblyOptions(),this.draftRunner,cancellation.signal); }
    finally { reply?.raw.removeListener('close',disconnected); }
  }

  @Get('assembly-options')
  async assemblyOptions() {
    const [catalog, capabilities, versions] = await Promise.all([loadWritingCatalog(), this.capabilities.listReady(), this.registry.list(false,true)]);
    const latest = new Map<string, (typeof versions)[number]>();
    for (const row of versions) {
      if (['deleted', 'deleting'].includes(row.status)) continue;
      const prior = latest.get(row.agentId);
      if (!prior || newer(row.version, prior.version)) latest.set(row.agentId, row);
    }
    const profiles = await Promise.all([...latest.values()].map(async row => {
      try { return { ...(await publishedTextProfile(this.root, row.agentId, row.version, row.packagePath)), status: row.status }; }
      catch { return null; } // Native packages do not have a managed writing profile.
    }));
    return {
      skills: [...catalog.skills.values()].map(publicOption),
      mcpTools: [...catalog.mcpTools.values()].map(publicOption),
      preferredCapabilities: [...new Map(capabilities.map(c => [c.capability, {
        id: c.capability, label: c.displayName || c.capability, description: c.description ?? c.capability,
      }])).values()],
      agents: profiles.filter(row => row !== null),
    };
  }
  @Get('packages')
  async catalog() {
    const versions = await this.registry.list(true,true);
    const statuses = new Map(versions.map((row) => [row.agentId + '@' + row.version, row.status]));
    const registeredPaths = new Set(versions.map(row => row.packagePath));
    const root = await realpath(this.root);
    const entries = await readdir(root, { withFileTypes: true });
    const found = await Promise.all(
      entries
        .filter((e) => e.isDirectory() && packageKey.test(e.name) && (!e.name.startsWith(installedUpgradePrefix) || registeredPaths.has(join(root,e.name))))
        .map(async (e) => {
          try {
            const { manifest: m } = await declaredPackage(this.root, e.name);
            const status = statuses.get(m.agentId + '@' + m.version);
            if (status === 'deleted' || status === 'deleting') return null;
            return {
              packageName: e.name,
              agentId: m.agentId,
              version: m.version,
              displayName: m.displayName,
              status: status ?? null,
              declared: true,
            };
          } catch {
            return null;
          }
        }),
    );
    const items = found.filter((x) => x !== null).sort((a, b) => a.packageName.localeCompare(b.packageName));
    return { items, total: items.length };
  }

  @Post('releases')
  register(@Body() body: ReleaseRequest) {
    if (!body || !['create', 'upgrade'].includes(body.intent))
      throw new BadRequestException('发布意图应为 create 或 upgrade');
    const pending = this.publication.then(() => this.publish(body));
    this.publication = pending.then(
      () => undefined,
      () => undefined,
    );
    return pending;
  }

  private async publish(body: ReleaseRequest) {
    if (Object.hasOwn(body, 'baseVersion') || Object.hasOwn(body, 'capabilities')) return this.registry.upgradeInstalled(this.root, body);
    let packageName = body.packageName;
    let installedPath: string | undefined;
    let id: string, version: string;
    const draft = body.template === 'codex-text' ? templateDeclaration(body) : undefined;
    if (draft) {
      if (packageName) throw new BadRequestException('请选择模板或已部署的包');
      if (['entryCommand', 'selfCheckCommand', 'command', 'env', 'credentials', 'packageRoot', 'locks'].some(key => Object.hasOwn(body, key)))
        throw new BadRequestException('写作模板只接受职责与已登记的资源标识。');
      const preferences = draft.resources?.preferredCapabilities ?? [];
      if (preferences.length) {
        const ready = new Set((await this.capabilities.listReady()).map(c => c.capability));
        if (preferences.some(name => !ready.has(name))) throw new BadRequestException('能力偏好中含有未就绪的能力。');
      }
      ({ agentId: id, version } = draft);
    } else {
      if (Object.keys(body).some(key => !['intent','packageName','agentId'].includes(key))) throw new BadRequestException('已部署包只接受目录和对应的智能体标识。');
      if (typeof packageName !== 'string' || !packageKey.test(packageName))
        throw new BadRequestException('请选择有效的包目录');
      let pkg;
      try {
        pkg = await declaredPackage(this.root, packageName);
      } catch {
        throw new NotFoundException('指定包不存在或声明无效');
      }
      id = pkg.manifest.agentId;
      version = pkg.manifest.version;
      installedPath = pkg.dir;
      if (body.agentId !== undefined && body.agentId !== id)
        throw new BadRequestException('包的智能体标识与所选智能体不一致');
    }
    const history = (await this.registry.list(true,true)).filter((r) => r.agentId === id);
    if (history.some(r=>r.status==='deleting') && (await this.registry.status(id)).status==='deleting')
      throw new ConflictException({code:'agent_busy',message:'当前智能体正在删除。'});
    if(history.some(r=>r.status==='deleting' && r.version===version))throw new ConflictException('此版本正在删除。');
    const retired = history.filter(r=>r.status==='deleted');
    const versions = history.filter(r=>r.status!=='deleted');
    const restore = body.intent === 'create' && retired.length > 0 && !versions.length;
    // The same locked registration can reconcile a watcher discovery without executing the package.
    if (installedPath) {
      const record = await this.registry.discover(installedPath, 'admin', restore, { intent:body.intent, agentId:id, version });
      return {agentId:record.agentId,version:record.version,status:record.status};
    }
    const same = versions.find((r) => r.version === version);
    if (retired.some(r=>!newer(version,r.version))) throw new ConflictException('历史版本已删除，请发布严格高于所有已删除版本的新版本。');
    if (same) throw new ConflictException('该版本已登记，请选择新版本号');
    if (body.intent === 'create' && versions.length)
      throw new ConflictException('该智能体已存在，请使用升级');
    if (body.intent === 'upgrade' && (!versions.length || versions.some((r) => !newer(version, r.version))))
      throw new ConflictException('升级需选择已有智能体，并发布更高版本');
    if (draft && body.intent === 'upgrade') {
      const latest = versions.reduce((a,b) => newer(a.version,b.version) ? a : b);
      try { await publishedTextProfile(this.root,id,latest.version,latest.packagePath); }
      catch { throw new ConflictException('该智能体需要从所选安装版本或同身份的新版实现包升级。'); }
    }
    if (draft) packageName = await publishTextPackage(this.root, draft);
    const record = await this.registry.discover(join(await realpath(this.root), packageName!), 'admin', restore,
      {intent:body.intent,agentId:id,version});
    return { agentId: record.agentId, version: record.version, status: record.status };
  }

  @Get('agents/:agentId/status')
  status(@Param('agentId') id: string) { return this.registry.status(id); }

  @Get('agents/:agentId/versions/:version/upgrade')
  upgradeEditor(@Param('agentId') id: string, @Param('version') version: string) { return this.registry.upgradeEditor(this.root,id,version); }

  @Post('agents/:agentId/delete') @HttpCode(200)
  delete(@Param('agentId') id: string) { return this.registry.deleteAgent(id); }

  @Post('agents/:agentId/versions/:version/delete') @HttpCode(200)
  deleteVersion(@Param('agentId') id:string,@Param('version') version:string) {return this.registry.deleteVersion(id,version);}

  @Post('agents/:agentId/versions/:version/offline')
  offline(@Param('agentId') id: string, @Param('version') version: string) {
    return this.registry.offline(id, version);
  }
}
