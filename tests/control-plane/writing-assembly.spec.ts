import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { parse } from 'yaml';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FactoryReleaseController } from '../../apps/control-plane/src/registry/factory-releases.controller.js';
import { readManagedProfile } from '../../packages/managed-text/src/profile.js';
import { resolveCodexResources } from '../../packages/codex-runtime/src/writing-resources.js';

const release = { intent:'create' as const, template:'codex-text' as const, agentId:'desk-writer', version:'1.0.0', displayName:'编辑台', description:'撰写通讯', instructions:'保留出处。',
  resources: {skills:['desk-style'],mcpTools:['writing.measure_text'],preferredCapabilities:['knowledge.retrieve']} };
let root: string, packages: string;
let versions: Array<{agentId:string;version:string;displayName:string;status:string}>;
const run = vi.fn();
let controller: FactoryReleaseController;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(),'assembly-release-')); packages = join(root,'packages');
  await mkdir(packages);
  await writeFile(join(root,'house.md'),'按原始采访分组。');
  const config = join(root,'installed.json');
  await writeFile(config,JSON.stringify({skills:[{id:'desk-style',label:'采访规范',description:'编辑规约',file:'house.md'}],
    mcpTools:[{id:'desk.lookup',label:'历史选题',description:'查询选题',name:'lookup',access:'read',command:process.execPath,args:['private-deployment-path'],credentialFiles:{DESK_SECRET:'private-credential-path'}}]}));
  vi.stubEnv('MG_WRITING_RESOURCE_CATALOG',config); versions=[]; run.mockReset();
  const registry = { list:async()=>versions, discover:async (path:string) => {
    const manifest=parse(await readFile(join(path,'agent.yaml'),'utf8')); const row={agentId:manifest.agentId,version:manifest.version,displayName:manifest.displayName,status:'pending_review'};
    versions.push(row); return row;
  }};
  controller=new FactoryReleaseController(registry as never,{agentPackageRoot:packages} as never,
    {listReady:async()=>[{capability:'knowledge.retrieve',description:'检索授权知识库',displayName:'检索员'}]} as never,{run});
});
afterEach(async()=>{vi.unstubAllEnvs(); await rm(root,{recursive:true,force:true});});

describe('factory writing assembly',()=>{
  it('publishes only a pending version, snapshots chosen skill bytes and restores its configuration for an upgrade',async()=>{
    const options=await controller.assemblyOptions();
    expect(options.skills.map(x=>x.id)).toEqual(['editorial','desk-style']);
    expect(JSON.stringify(options)).not.toMatch(/private-deployment-path|private-credential-path|DESK_SECRET|house\.md/);
    expect(await controller.register(release)).toMatchObject({version:'1.0.0',status:'pending_review'});
    const path=join(packages,'qizhi-desk-writer-v1.0.0'); const manifest=parse(await readFile(join(path,'agent.yaml'),'utf8'));
    expect(manifest).toMatchObject({protocolFeatures:['capability_calls','verified_files'],resources:release.resources,capabilities:[{name:'enterprise.desk_writer.write',effect:'compose'}]});
    const {profile}=await readManagedProfile(join(path,'profile.json'),manifest.entryCommand[3]);
    await writeFile(join(root,'house.md'),'新版源文件');
    expect((await resolveCodexResources({packageRoot:path,...profile.resources,locks:profile.locks})).instructions).toEqual([{id:'desk-style',content:'按原始采访分组。'}]);
    expect((await controller.assemblyOptions()).agents).toEqual([expect.objectContaining({instructions:'保留出处。',resources:release.resources})]);
    await controller.register({...release,intent:'upgrade',version:'1.0.1'});
    expect(await readFile(join(packages,'qizhi-desk-writer-v1.0.1/skills/desk-style/SKILL.md'),'utf8')).toBe('新版源文件');
    await writeFile(join(path,'skills/desk-style/SKILL.md'),'篡改');
    await expect(resolveCodexResources({packageRoot:path,...profile.resources,locks:profile.locks})).rejects.toThrow('偏离');
    await writeFile(join(path,'profile.json'),JSON.stringify({instructions:'篡改职责',resources:{}}));
    await expect(readManagedProfile(join(path,'profile.json'),manifest.entryCommand[3])).rejects.toThrow('偏离');
  });
  it('rejects unlisted resources, executable overrides, traversal and unknown capability preferences before registration',async()=>{
    for(const overrides of [
      {command:'bad'}, {resources:{mcpTools:[{command:'bad'}]}}, {resources:{skills:['../outside']}},
      {resources:{mcpTools:['unknown']}}, {resources:{preferredCapabilities:['unknown']}}, {packageName:'x',template:undefined,resources:{}},
    ]) await expect(controller.register({...release,...overrides} as never)).rejects.toThrow();
    expect(versions).toEqual([]);
  });
  it('stops the real runner signal when the requesting client leaves and removes the disconnect listener',async()=>{
    const raw=new EventEmitter();
    let entered!:()=>void;
    const running=new Promise<void>(resolve=>{entered=resolve;});
    run.mockImplementationOnce(async ({signal,timeoutMs})=>{
      expect(timeoutMs).toBeUndefined();entered();
      await new Promise<void>((_resolve,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
    });
    const draft=controller.draft({intent:'create',messages:[{role:'user',content:'起草写作配置'}]}, {raw} as never);
    await running;raw.emit('close');
    await expect(draft).rejects.toMatchObject({name:'AbortError'});
    expect(raw.listenerCount('close')).toBe(0);
  });

  it('asks a clarification and returns an editable catalog-limited draft without publishing it',async()=>{
    const user={role:'user' as const,content:'要一个新编辑'}; const reply={role:'assistant' as const,content:'面向哪类读者？'};
    run.mockResolvedValueOnce({lastMessage:JSON.stringify({kind:'clarification',question:reply.content})})
      .mockResolvedValueOnce({lastMessage:JSON.stringify({kind:'draft',...release,...release.resources})});
    expect(await controller.draft({intent:'create',messages:[user]})).toEqual({kind:'clarification',question:reply.content});
    expect(await controller.draft({intent:'create',messages:[user,reply,{role:'user',content:'客户。'}]})).toMatchObject({kind:'draft',draft:{agentId:'desk-writer',resources:release.resources}});
    expect(versions).toHaveLength(0);
    expect(run.mock.calls[0][0].resources).toEqual({packageRoot:expect.any(String)});
    expect(run.mock.calls[0][0].prompt).not.toMatch(/private-deployment-path|DESK_SECRET/);
    run.mockResolvedValueOnce({lastMessage:JSON.stringify({kind:'draft',...release,...release.resources,mcpTools:['root-admin']})});
    await expect(controller.draft({intent:'create',messages:[user]})).rejects.toThrow('有效的配置草案');
  });
});
