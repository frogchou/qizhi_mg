import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { Type, type Static } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';

const Id = Type.String({ pattern: '^[a-z][a-z0-9._-]{0,63}$' });
const Label = Type.String({ minLength: 1, maxLength: 160 });
const Description = Type.String({ minLength: 1, maxLength: 1000 });
const LocalPath = Type.String({ minLength: 1, maxLength: 2000 });
const Metadata = { id: Id, label: Label, description: Description };
const Skill = Type.Object({ ...Metadata, file: LocalPath }, { additionalProperties: false });
const StdioTool = Type.Object({
  ...Metadata, name: Type.String({ pattern: '^[a-zA-Z0-9._-]{1,128}$' }), command: LocalPath,
  access: Type.Literal('read'),
  revision: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
  args: Type.Optional(Type.Array(Type.String({ maxLength: 2000 }), { maxItems: 32 })),
  credentialFiles: Type.Optional(Type.Record(Type.String({ pattern: '^[A-Z][A-Z0-9_]{0,63}$' }), LocalPath)),
}, { additionalProperties: false });
const CatalogFile = Type.Object({
  skills: Type.Optional(Type.Array(Skill, { maxItems: 128 })),
  mcpTools: Type.Optional(Type.Array(StdioTool, { maxItems: 128 })),
}, { additionalProperties: false });

export type ResourceOption = { id: string; label: string; description: string };
export type ToolResource = Static<typeof StdioTool> | (ResourceOption & { builtin: 'measure_text' });
export type WritingCatalog = { skills: Map<string, Static<typeof Skill>>; mcpTools: Map<string, ToolResource> };
export type ResourceLocks = { skills: Record<string, string>; mcpTools: Record<string, string> };
export type CodexResources = {
  packageRoot: string;
  skills?: readonly string[];
  mcpTools?: readonly string[];
  locks?: ResourceLocks;
};

const installationRoot = resolve(__dirname, '../../..');
const defaultCatalog = join(installationRoot, '.secrets', 'writing-resources.json');
const skillLimit = 48 * 1024;
const selectedList = Type.Array(Id, { uniqueItems: true, maxItems: 16 });
export function digest(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}
export function publicOption({ id, label, description }: ResourceOption): ResourceOption {
  return { id, label, description };
}

/** This file is installed by the operator. The release API only accepts IDs. */
export async function loadWritingCatalog(file = process.env.MG_WRITING_RESOURCE_CATALOG || defaultCatalog): Promise<WritingCatalog> {
  const catalog: WritingCatalog = { skills: new Map(), mcpTools: new Map() };
  catalog.skills.set('editorial', {
    id: 'editorial', label: '长文编辑', description: '组织长文提纲、正文、证据和编辑复核。',
    file: join(installationRoot, 'agents/longform-writer-v1/skills/editorial/SKILL.md'),
  });
  catalog.mcpTools.set('writing.measure_text', {
    id: 'writing.measure_text', label: '篇幅统计', description: '计算草稿字数、非空白字符数和段落数。',
    builtin: 'measure_text',
  });
  if (!isAbsolute(file)) throw new Error('写作资源目录需要绝对路径。');
  let bytes: string;
  try { bytes = await boundedText(file, 256 * 1024); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' && file === defaultCatalog) return catalog;
    throw new Error('无法读取已配置的写作资源目录。');
  }
  let data: unknown;
  try { data = JSON.parse(bytes.replace(/^\uFEFF/, '')); } catch { throw new Error('写作资源目录 JSON 无效。'); }
  if (!Value.Check(CatalogFile, data)) throw new Error('写作资源目录格式无效。');
  for (const skill of data.skills ?? []) {
    if (catalog.skills.has(skill.id)) throw new Error('写作资源目录包含重复技能。');
    catalog.skills.set(skill.id, { ...skill, file: resolve(dirname(file), skill.file) });
  }
  for (const tool of data.mcpTools ?? []) {
    if (catalog.mcpTools.has(tool.id) || !isAbsolute(tool.command)) throw new Error('写作工具标识重复或程序路径无效。');
    const credentialFiles = Object.fromEntries(Object.entries(tool.credentialFiles ?? {}).map(([name, path]) =>
      [name, resolve(dirname(file), path)]));
    catalog.mcpTools.set(tool.id, { ...tool, args: tool.args ?? [], credentialFiles });
  }
  return catalog;
}

export async function boundedText(path: string, limit: number): Promise<string> {
  const meta = await lstat(path);
  if (!meta.isFile() || !meta.size || meta.size > limit) throw new Error('资源文件为空、过大或并非普通文件。');
  const data = await readFile(path);
  if (data.length > limit || data.includes(0)) throw new Error('资源文件大小或编码无效。');
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data);
}
export function selected<T>(ids: readonly string[] = [], catalog: Map<string, T>, kind: string): T[] {
  if (!Value.Check(selectedList, ids)) throw new Error(kind + '选择包含无效标识、重复项或超过 16 项。');
  return ids.map(id => {
    const entry = catalog.get(id);
    if (!entry) throw new Error('未登记的' + kind + '：' + id);
    return entry;
  });
}

// Lock tool identity and its reviewed configuration. Rotating credential file contents needs no new release.
export function toolDigest(tool: ToolResource): string {
  return digest(JSON.stringify('builtin' in tool ? [tool.id, tool.builtin, tool.description, 1] : [
    tool.id, tool.name, tool.access, tool.description, tool.revision ?? '', tool.command, tool.args ?? [], Object.entries(tool.credentialFiles ?? {}).sort(),
  ]));
}
export async function freezeWritingResources(staging: string, resources: Omit<CodexResources, 'packageRoot'>, catalog: WritingCatalog): Promise<ResourceLocks> {
  const skills = selected(resources.skills, catalog.skills, '技能');
  const tools = selected(resources.mcpTools, catalog.mcpTools, '工具');
  const entries = await Promise.all(skills.map(async skill => {
    const content = await boundedText(skill.file, skillLimit);
    const dir = join(staging, 'skills', skill.id);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'SKILL.md'), content, { flag: 'wx' });
    return [skill.id, digest(content)] as const;
  }));
  return { skills: Object.fromEntries(entries), mcpTools: Object.fromEntries(tools.map(tool => [tool.id, toolDigest(tool)])) };
}

/** Package skills remain usable if the factory's source skill later moves or changes. */
export async function resolveCodexResources(resources: CodexResources) {
  const root = await realpath(resources.packageRoot);
  const ids = resources.skills ?? [];
  if (!Value.Check(selectedList, ids)) throw new Error('无效的包内技能标识。');
  const instructions = await Promise.all(ids.map(async id => {
    const path = join(root, 'skills', id, 'SKILL.md');
    if (await realpath(path) !== path) throw new Error('包内技能不可经过符号链接。');
    const content = await boundedText(path, skillLimit);
    if (resources.locks && digest(content) !== resources.locks.skills[id]) throw new Error('技能内容已偏离发布版本：' + id);
    return { id, content };
  }));
  if (instructions.reduce((bytes, item) => bytes + Buffer.byteLength(item.content), 0) > 192 * 1024)
    throw new Error('所选技能正文总量超过 192 KiB。');
  const tools = resources.mcpTools?.length ? selected(resources.mcpTools, (await loadWritingCatalog()).mcpTools, '工具') : [];
  const bindings = tools.map(tool => {
    const sha256 = toolDigest(tool);
    if (resources.locks && resources.locks.mcpTools[tool.id] !== sha256) throw new Error('工具配置已偏离发布版本：' + tool.id);
    return { id: tool.id, sha256 };
  });
  return { instructions, bindings };
}
