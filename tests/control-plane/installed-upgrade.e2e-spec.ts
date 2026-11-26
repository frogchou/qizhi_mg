import { createHash } from 'node:crypto';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { parse, stringify } from 'yaml';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../../apps/control-plane/src/app.module.js';
import { createControlPlaneDataSource } from '../../apps/control-plane/src/database/data-source.js';
import { OperationalLogger } from '../../apps/control-plane/src/observability/operational-logger.js';
import { RegistryService } from '../../apps/control-plane/src/registry/registry.service.js';
import { requiredTestDatabaseUrl } from './test-database.js';

const db = createControlPlaneDataSource(requiredTestDatabaseUrl());
const nodes = { requestSelfCheck: vi.fn(), syncReadyVersion: vi.fn(), revokeVersion: vi.fn() };
const auth = { authorization:'Bearer installed-upgrade-test' };
let app: NestFastifyApplication, root: string, registry: RegistryService;
const post = (payload: object) => app.inject({ method:'POST', url:'/v1/factory/releases', headers:auth, payload });
const editor = (id: string, version: string) => app.inject({ method:'GET', url:`/v1/factory/agents/${id}/versions/${version}/upgrade`, headers:auth });

async function installed(name: string, id: string, version: string, source = 'ragflow-knowledge-v1.1.0') {
  const dest = join(root,name);
  await cp(resolve('agents',source),dest,{recursive:true});
  const manifest = parse(await readFile(join(dest,'agent.yaml'),'utf8'));
  await writeFile(join(dest,'agent.yaml'),stringify({...manifest,agentId:id,version}));
  return dest;
}
const copyRequest = (id: string, baseVersion: string, version: string) => ({ intent:'upgrade' as const, agentId:id, baseVersion, version,
  displayName:'知识查询新版',capabilities:[{name:'knowledge.retrieve',description:'按所选版本的契约检索知识。'}] });

describe('factory installed version upgrades', () => {
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(),'installed-publication-'));
    await db.initialize(); await db.dropDatabase(); await db.runMigrations();
    app = await NestFactory.create(AppModule.register({dataSource:db,nodeManager:nodes,
      adminTokenHash:createHash('sha256').update('installed-upgrade-test').digest('hex'),
      taskRuntime:{workspaceRoot:root,agentPackageRoot:root,ragflowBaseUrl:'',ragflowApiKey:'',datasetIds:[]}}),new FastifyAdapter(),{logger:false});
    await app.init(); registry = app.get(RegistryService);
  });
  afterAll(async () => { await app?.close(); if (db.isInitialized) await db.destroy(); if (root) await rm(root,{recursive:true,force:true}); });

  it('upgrades the selected historical implementation above deleted history, preserves its code, replays and checks its own package on approval', async () => {
    const id = 'historical-provider';
    const old = await installed('original-old',id,'1.0.2','ragflow-knowledge-v1.0.2');
    await registry.discover(old);
    await registry.discover(await installed('original-latest',id,'1.1.0'));
    await registry.discover(await installed('retired-version',id,'2.0.0'));
    await registry.deleteVersion(id,'2.0.0');
    const url = `/v1/factory/agents/${id}/versions/1.0.2/upgrade`;
    expect((await app.inject({method:'GET',url})).statusCode).toBe(401);
    const selected = await editor(id,'1.0.2');
    expect(selected.statusCode).toBe(200);
    expect(selected.json()).toMatchObject({kind:'package',agentId:id,version:'1.0.2',nextVersion:'2.0.1',inputFields:['query'],resources:{},availablePackages:[]});
    expect(selected.payload).not.toMatch(/entryCommand|selfCheckCommand|node_modules|packagePath|src\/main/);
    const body = copyRequest(id,'1.0.2','2.0.1');
    expect((await post({...body,version:'1.1.1'})).statusCode).toBe(409);
    expect((await post({...body,instructions:'替换执行流程'})).statusCode).toBe(400);
    expect((await post({...body,capabilities:[{name:'other.scope',description:''}]})).statusCode).toBe(400);
    const published = await post(body);
    expect(published.json()).toEqual({agentId:id,version:'2.0.1',status:'pending_review'});
    const [row] = await db.query('SELECT manifest FROM agent_versions WHERE agent_id=$1 AND version=$2',[id,'2.0.1']);
    const dest = row.manifest.packagePath;
    expect(row.manifest).toMatchObject({installedUpgrade:{baseVersion:'1.0.2',packageDigest:expect.stringMatching(/^[0-9a-f]{64}$/)},capabilities:body.capabilities});
    expect((await readFile(join(dest,'src/run-task.ts'))).equals(await readFile(join(old,'src/run-task.ts')))).toBe(true);
    expect((await post(body)).json()).toEqual(published.json());
    expect((await post({...body,displayName:'其他发布'})).statusCode).toBe(409);
    expect(nodes.requestSelfCheck).not.toHaveBeenCalled();
    await writeFile(join(old,'src/run-task.ts'),'// Changed on the installed source after publication.');
    expect((await editor(id,'1.0.2')).statusCode).toBe(409);
    expect(await registry.approve(id,'2.0.1')).toEqual({status:'ready'});
    expect(nodes.requestSelfCheck).toHaveBeenCalledWith({agentId:id,version:'2.0.1',packagePath:dest});
    expect((await post(body)).json()).toEqual({agentId:id,version:'2.0.1',status:'ready'});
    const alias = join(root,'alternate-dir'); await cp(dest,alias,{recursive:true});
    await expect(registry.discover(alias,'system')).rejects.toThrow('目录或文件摘要');
    expect((await registry.list()).find(v => v.agentId === id && v.version === '2.0.1')?.status).toBe('ready');
    await writeFile(join(dest,'src/run-task.ts'),'// Modified independent copy.');
    expect((await post(body)).json()).toMatchObject({code:'package_digest_mismatch'});
    expect((await registry.list()).find(v => v.agentId === id && v.version === '2.0.1')?.status).toBe('self_check_failed');
    const filtered = await app.inject({method:'GET',url:'/v1/factory/agents?search=historical-provider&status=self_check_failed',headers:auth});
    expect(filtered.json().items).toContainEqual(expect.objectContaining({version:'2.0.1',integrityIssue:'package_digest_mismatch'}));
    await expect(registry.discover(dest,'system')).rejects.toThrow('目录或文件摘要');
    expect(nodes.revokeVersion).toHaveBeenCalledWith(id,'2.0.1');
    expect((await registry.list()).find(v => v.agentId === id && v.version === '2.0.1')?.status).toBe('self_check_failed');
    expect(await db.query("SELECT action FROM audit_events WHERE payload->>'agentId'=$1 AND action IN ('agent.package_upgraded','agent.package_digest_mismatch','agent.package_revoked') ORDER BY id",[id]))
      .toEqual([{action:'agent.package_upgraded'},{action:'agent.package_digest_mismatch'},{action:'agent.package_revoked'}]);
  });

  it('serializes independent publishers and fences a deleted base and a reserved target', async () => {
    const id = 'concurrent-provider';
    await registry.discover(await installed('concurrent-base',id,'1.0.0'));
    const request = copyRequest(id,'1.0.0','1.0.1');
    const otherProcess = new RegistryService(db,nodes,new OperationalLogger());
    const [left,right] = await Promise.all([registry.upgradeInstalled(root,request),otherProcess.upgradeInstalled(root,request)]);
    expect(left).toEqual(right);
    expect(await db.query("SELECT count(*)::int AS n FROM audit_events WHERE action='agent.package_upgraded' AND payload->>'agentId'=$1",[id])).toEqual([{n:1}]);
    await registry.deleteVersion(id,'1.0.1');
    expect((await post(request)).statusCode).toBe(409);
    await registry.deleteVersion(id,'1.0.0');
    expect((await editor(id,'1.0.0')).statusCode).toBe(409);
    expect((await post({...request,version:'2.0.0'})).statusCode).toBe(409);
  });

  it('offers a strictly newer installed implementation, reconciles watcher registration and rejects a different path for an occupied version', async () => {
    const id='replacement-provider';
    await registry.discover(await installed('initial-implementation',id,'1.0.0','ragflow-knowledge-v1.0.2'));
    const next = await installed('new-implementation',id,'2.0.0');
    await installed('other-identity','other-provider','3.0.0');
    const option = {packageName:'new-implementation',version:'2.0.0',displayName:'RAGFlow 授权知识查询'};
    expect((await editor(id,'1.0.0')).json().availablePackages).toEqual([option]);
    await registry.discover(next,'system');
    expect((await editor(id,'1.0.0')).json().availablePackages).toEqual([option]);
    expect((await post({intent:'upgrade',agentId:id,packageName:'new-implementation'})).json()).toEqual({agentId:id,version:'2.0.0',status:'pending_review'});
    expect((await editor(id,'2.0.0')).json()).toMatchObject({resources:{connections:['ragflow']},inputFields:expect.arrayContaining(['query','datasetIds'])});
    await installed('duplicate-implementation',id,'2.0.0');
    expect((await post({intent:'upgrade',agentId:id,packageName:'duplicate-implementation'})).statusCode).toBe(409);
    expect((await post({intent:'upgrade',agentId:id,packageName:'other-identity'})).statusCode).toBe(400);
    expect((await post({intent:'upgrade',template:'codex-text',agentId:id,version:'3.0.0',displayName:'模板',description:'文本',instructions:'无'})).statusCode).toBe(409);
  });

  it('projects the selected real writer profile and edits only its requested workflow text', async () => {
    const agentId = 'installed-writer';
    const created = await post({intent:'create',template:'codex-text',agentId,version:'1.0.0',displayName:'编辑台',description:'编写摘要',instructions:'标注出处。'});
    expect(created.statusCode).toBe(201);
    const prior = (await editor(agentId,'1.0.0')).json();
    expect(prior).toMatchObject({kind:'writing',instructions:'标注出处。'});
    const body = {intent:'upgrade',agentId,baseVersion:'1.0.0',version:'1.0.1',displayName:'编辑台二版',
      capabilities:prior.capabilities.map(({name,description}:{name:string;description:string}) => ({name,description})),instructions:'标注出处和时间。'};
    expect((await post(body)).json()).toEqual({agentId,version:'1.0.1',status:'pending_review'});
    expect((await editor(agentId,'1.0.1')).json()).toMatchObject({kind:'writing',instructions:body.instructions,displayName:body.displayName});
    expect((await editor(agentId,'1.0.0')).json().instructions).toBe('标注出处。');
    const options=await app.inject({method:'GET',url:'/v1/factory/assembly-options',headers:auth});
    expect(options.json().agents).toContainEqual(expect.objectContaining({agentId,version:'1.0.1',instructions:body.instructions}));
  });
});
