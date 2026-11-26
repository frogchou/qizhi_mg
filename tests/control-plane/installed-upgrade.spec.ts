import { chmod, cp, link, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parse, stringify } from 'yaml';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { declarationBytes, packageTree } from '../../apps/control-plane/src/registry/installed-package-files.js';
import { prepareUpgrade, readInstalledSource, upgradeRequest, type RegisteredPackage } from '../../apps/control-plane/src/registry/installed-upgrade-contract.js';
import { publishTextPackage } from '../../apps/control-plane/src/registry/managed-release.js';
import { readManagedProfile } from '../../packages/managed-text/src/profile.js';

async function snapshot(dir: string): Promise<RegisteredPackage> {
  const data = await declarationBytes(dir);
  return { ...parse(data.manifest.toString('utf8')), packagePath: dir,
    inputSchema: JSON.parse(data.input.toString('utf8')), resultSchema: JSON.parse(data.output.toString('utf8')) };
}

let tmp: string, root: string, dir: string, dest: string;
beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'installed-version-'));
  root = join(tmp, 'packages');
  dir = join(root, 'installed-provider');
  dest = join(root,'new-version');
  await mkdir(root);
  await cp(resolve('agents/ragflow-knowledge-v1.1.0'), dir, { recursive:true });
  await mkdir(dest);
});
afterEach(async () => { await rm(tmp, { recursive:true, force:true }); });

describe('upgrading an installed agent package', () => {
  it('keeps resources, immutable capability identity and effects, file contents, empty directories and execution permissions', async () => {
    const yaml = join(dir,'agent.yaml');
    const original = parse(await readFile(yaml, 'utf8'));
    original.entryCommand[1] = join(dir,'src/main.ts');
    original.capabilities.push({ name:'knowledge.review', description:'核对索引', effect:'compose' });
    await writeFile(yaml, stringify(original));
    const binary = Buffer.from([255,0,1,254]);
    await writeFile(join(dir,'src/native-tool'), binary);
    await chmod(join(dir,'src/native-tool'), 0o751);
    await mkdir(join(dir,'empty'));
    const base = await snapshot(dir);
    const source = await readInstalledSource(root, base, base.agentId, base.version);
    expect(source.public).toMatchObject({kind:'package', resources:{connections:['ragflow']}, runtime:'native', inputFields:expect.arrayContaining(['query','datasetIds']),
      capabilities:[{name:'knowledge.retrieve',effect:'read'}, {name:'knowledge.review',effect:'compose'}]});
    expect(JSON.stringify(source.public)).not.toContain(dir);
    const request = upgradeRequest({intent:'upgrade',agentId:base.agentId,baseVersion:base.version,version:'1.2.0',displayName:'知识核对',
      capabilities:[{name:'knowledge.review',description:'核对原始记录'},{name:'knowledge.retrieve',description:'直接检索'}]});
    const next = prepareUpgrade(source, request, dest);
    const digests = await packageTree(dir,{directory:dest,replacements:next.replacements,checked:source.checked});
    expect((await packageTree(dest)).packageDigest).toBe(digests.packageDigest);
    expect((await packageTree(dir)).packageDigest).toBe(digests.sourceDigest);
    expect(await snapshot(dest)).toMatchObject({version:'1.2.0',entryCommand:[original.entryCommand[0],join(dest,'src/main.ts')],selfCheckCommand:original.selfCheckCommand,
      resources:base.resources,capabilities:[{name:'knowledge.retrieve',effect:'read',description:'直接检索'},{name:'knowledge.review',effect:'compose',description:'核对原始记录'}],
      inputSchema:base.inputSchema,resultSchema:base.resultSchema});
    expect(await readFile(join(dest,'src/native-tool'))).toEqual(binary);
    expect((await lstat(join(dest,'src/native-tool'))).mode & 0o777).toBe((await lstat(join(dir,'src/native-tool'))).mode & 0o777);
    expect((await lstat(join(dest,'empty'))).isDirectory()).toBe(true);
    expect(await readFile(join(dest,'src/run-task.ts'))).toEqual(await readFile(join(dir,'src/run-task.ts')));
    expect(() => prepareUpgrade(source,{...request,capabilities:[{name:'other',description:''}]},dest)).toThrow('能力标识');
    expect(() => prepareUpgrade(source,{...request,instructions:'新的写作流程'},dest)).toThrow('程序实现');
    expect(() => upgradeRequest({...request,entryCommand:['other']} as never)).toThrow('只接受');
  });

  it('rejects a source outside the package root, altered declarations and filesystem links without following them', async () => {
    const base = await snapshot(dir);
    await expect(readInstalledSource(dest,base,base.agentId,base.version)).rejects.toThrow('登记声明');
    const file = join(dir,'agent.yaml');
    const yaml = await readFile(file, 'utf8');
    await writeFile(file, yaml.replace('runtime: native','runtime: codex'));
    await expect(readInstalledSource(root,base,base.agentId,base.version)).rejects.toThrow('登记声明');
    await writeFile(file, yaml);
    await link(join(dir,'src/main.ts'),join(dir,'linked-file'));
    await expect(packageTree(dir)).rejects.toThrow('登记声明');
    await rm(join(dir,'linked-file'));
    await symlink(dest,join(dir,'linked-dir'),process.platform === 'win32' ? 'junction' : 'dir');
    await expect(packageTree(dir)).rejects.toThrow('登记声明');
  });

  it('edits a real managed writer profile in its own package and keeps its frozen skill bytes and resource locks', async () => {
    const skillFile = join(tmp,'review.md');
    await writeFile(skillFile,'已审核的编辑规约');
    const data = {agentId:'review-desk',version:'1.0.0',displayName:'编辑台',description:'编写简报',instructions:'列出来源。',resources:{skills:['review']}};
    const name = await publishTextPackage(root,data,{skills:new Map([['review',{id:'review',label:'规约',description:'编辑规约',file:skillFile}]]),mcpTools:new Map()});
    const path = join(root,name);
    const base = await snapshot(path);
    const source = await readInstalledSource(root,base,base.agentId,base.version);
    expect(source.public).toMatchObject({kind:'writing',instructions:data.instructions,resources:data.resources});
    await writeFile(skillFile,'后来安装的新规约');
    const request = upgradeRequest({intent:'upgrade',agentId:data.agentId,baseVersion:data.version,version:'1.1.0',displayName:'编辑台',instructions:'列出来源并标注日期。',
      capabilities:[{name:base.capabilities[0].name,description:'编写来源可追溯的简报'}]});
    const next = prepareUpgrade(source,request,dest);
    await packageTree(path,{directory:dest,replacements:next.replacements,checked:source.checked});
    const profile = (await readManagedProfile(join(dest,'profile.json'),next.manifest.entryCommand![3])).profile;
    expect(profile).toEqual({...source.writing!.profile,instructions:request.instructions});
    expect(await readFile(join(dest,'skills/review/SKILL.md'),'utf8')).toBe('已审核的编辑规约');
    expect(next.manifest.selfCheckCommand).toContain(next.manifest.entryCommand![3]);
    expect((await readManagedProfile(join(path,'profile.json'),base.entryCommand![3])).profile.instructions).toBe('列出来源。');
  });
});
