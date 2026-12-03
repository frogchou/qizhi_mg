import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { link, lstat, mkdir, readFile, realpath, unlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { quoteDescription, quoteDestination, quoteInput, quoteOutput, quoteToolId } from './quote-tool.js';
import { measure, measureInputSchema, openNamedStdio, type McpEffect, type OpenMcpTool, type StdioBinding } from './writing-mcp.js';
import { boundedText, digest, loadWritingCatalog, publicOption, type ResourceOption } from './writing-resources.js';
import {
  maxSkillFileBytes, maxSkillFiles, prepareSkillBundle, skillBundleDigest, skillLimit,
  type LockedSkillFile, type StoredSkillFile, type UploadedSkillFile,
} from './assembly-resources-skill.js';

export type { McpEffect };
export { skillLimit } from './assembly-resources-skill.js';
export type LockedSkill = { id:string; version:string; digest:string; content:string; files?:LockedSkillFile[] };
export type LockedMcpTool = {
  id:string; version:string; digest:string; toolId:string; effect:McpEffect; simulationToolId?:string;
  description?:string; destination?:string; inputSchema?:Record<string,unknown>; outputSchema?:Record<string,unknown>;
};
export type AssemblyResourceLock = { skills:LockedSkill[]; mcpTools:LockedMcpTool[] };
export type PinnedResources = { skills:ReadonlyArray<Omit<LockedSkill,'content'>>; mcpTools:readonly LockedMcpTool[] };
type JsonObject = Record<string,unknown>;
export const resourceId = '^[a-z][a-z0-9._-]{0,63}$';
export const resourceVersion = '^\\d+\\.\\d+\\.\\d+(?:[-+][0-9A-Za-z.-]+)?$';
export const resourceToken = (entry:{id:string;version:string}) => entry.id + '@' + entry.version;
export const sha256Pattern = /^[a-f0-9]{64}$/;

export function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, item:unknown) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a],[b]) => a < b ? -1 : a === b ? 0 : 1))
      : item);
}

async function blobDirectory(root:string, kind:'skills'|'files', create:boolean) {
  if (create) await mkdir(root, { recursive:true, mode:0o700 });
  const directory = join(await realpath(root), kind);
  if (create) await mkdir(directory, { recursive:true, mode:0o700 });
  if (!(await lstat(directory)).isDirectory()) throw new Error('技能仓库目录无效。');
  return directory;
}

/** Atomic creation makes simultaneous imports of the same body share a complete immutable file. */
async function storeBlob(directory:string, name:string, data:Buffer|string) {
  const temp = join(directory,'.'+randomUUID()+'.tmp');
  await writeFile(temp,data,{flag:'wx',mode:0o600});
  try {
    try { await link(temp,join(directory,name)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  } finally { await unlink(temp); }
}
export async function storeSkill(root:string, content:string):Promise<string> {
  const {digest:sha}=prepareSkillBundle(content);
  const directory=await blobDirectory(root,'skills',true);
  await storeBlob(directory,sha+'.md',content);
  await readSkill(root,sha);
  return sha;
}
export async function readSkill(root:string, sha:string) {
  if (!sha256Pattern.test(sha)) throw new Error('技能摘要无效。');
  const directory = await blobDirectory(root,'skills',false);
  const content = await boundedText(join(directory,sha+'.md'),skillLimit);
  if (digest(content) !== sha) throw new Error('技能正文与封存摘要不符。');
  return content;
}

type BundleRecord={digest:string;bodyDigest?:string;files?:readonly StoredSkillFile[]};
async function fileBytes(dir:string,sha:string) {
  if (!sha256Pattern.test(sha)) throw new Error('附件摘要无效。');
  const path=join(dir,sha), stat=await lstat(path);
  if (!stat.isFile() || stat.size>maxSkillFileBytes) throw new Error('随包文件无效或过大。');
  const bytes=await readFile(path);
  if (bytes.length>maxSkillFileBytes || digest(bytes)!==sha) throw new Error('附件内容与登记摘要不符。');
  return bytes;
}
export async function storeSkillBundle(root:string,content:string,uploads:readonly UploadedSkillFile[]=[]):Promise<BundleRecord> {
  if(Array.isArray(uploads) && !uploads.length)return {digest:await storeSkill(root,content)};
  const bundle=prepareSkillBundle(content,uploads);
  const bodyDir=await blobDirectory(root,'skills',true);
  await storeBlob(bodyDir,bundle.bodyDigest+'.md',content);
  const dir=await blobDirectory(root,'files',true);
  for (const file of bundle.files) await storeBlob(dir,file.sha256,Buffer.from(file.contentBase64,'base64'));
  const record:BundleRecord={digest:bundle.digest,bodyDigest:bundle.bodyDigest,files:bundle.files.map(({path,sha256})=>({path,sha256}))};
  await readSkillBundle(root,record);
  return record;
}
export async function readSkillBundle(root:string,record:BundleRecord) {
  const content=await readSkill(root,record.bodyDigest ?? record.digest);
  const files:LockedSkillFile[]=[];
  if (record.files?.length) {
    if(record.files.length>maxSkillFiles)throw new Error('随包文件超出数量限制。');
    const dir=await blobDirectory(root,'files',false);
    for (const {path,sha256} of record.files) {
      const bytes=await fileBytes(dir,sha256);
      files.push({path,sha256,contentBase64:bytes.toString('base64')});
    }
  }
  if (skillBundleDigest(content,files)!==record.digest)throw new Error('Skill 正文或随包资源与封存摘要不符。');
  return {content,files};
}

const pathValue = Type.String({minLength:1,maxLength:2000});
const providerSchema = Type.Object({
  id:Type.String({pattern:resourceId}), name:Type.String({pattern:'^[A-Za-z0-9._-]{1,128}$'}),
  label:Type.String({minLength:1,maxLength:160}), description:Type.String({minLength:1,maxLength:1000}),
  access:Type.Union([Type.Literal('read'),Type.Literal('simulate'),Type.Literal('external_write')]),
  destination:Type.Optional(Type.String({minLength:1,maxLength:300})), revision:Type.String({minLength:1,maxLength:128}),
  command:pathValue, args:Type.Optional(Type.Array(Type.String({maxLength:2000}),{maxItems:32})),
  credentialFiles:Type.Optional(Type.Record(Type.String({pattern:'^[A-Z][A-Z0-9_]{0,63}$'}),pathValue)),
  files:Type.Optional(Type.Array(Type.Object({file:pathValue,sha256:Type.String({pattern:sha256Pattern.source})},{additionalProperties:false}),{maxItems:32})),
},{additionalProperties:false});
const installedSchema = Type.Object({mcpTools:Type.Array(providerSchema,{maxItems:128})},{additionalProperties:false});
export type ProviderOption = ResourceOption & { effect:McpEffect; destination?:string };
type PrivateProvider = ProviderOption & { revision:string; transport:StdioBinding | 'measure_text' | 'simulate_receipt' | 'confirmed_quote'; files?:{file:string;sha256:string}[] };
export type AssemblyProviders = Awaited<ReturnType<typeof loadAssemblyProviders>>;
export type ProviderDefinition = ProviderOption & { digest:string; inputSchema:JsonObject; outputSchema?:JsonObject };
export function providerOption(value:ProviderOption):ProviderOption {
  return {...publicOption(value),effect:value.effect,...(value.destination && {destination:value.destination})};
}

/** Only an operator-installed catalog may name executable paths or credential references. */
export async function loadAssemblyProviders() {
  const writing = await loadWritingCatalog(), providers = new Map<string,PrivateProvider>();
  for (const tool of writing.mcpTools.values()) {
    providers.set(tool.id,{...publicOption(tool),effect:'read',revision:'builtin' in tool ? '1' : tool.revision ?? '',
      transport:'builtin' in tool ? tool.builtin : {name:tool.name,command:tool.command,args:tool.args,credentialFiles:tool.credentialFiles}});
  }
  const simulator = 'assembly.simulate_receipt';
  if (providers.has(simulator)) throw new Error('模拟适配器标识与已安装工具冲突。');
  providers.set(simulator,{id:simulator,label:'模拟回执',description:'记录本次预演的请求摘要并返回模拟回执。',effect:'simulate',revision:'1',transport:'simulate_receipt'});
  if (providers.has(quoteToolId)) throw new Error('语录发布标识与已安装工具冲突。');
  providers.set(quoteToolId,{id:quoteToolId,label:'发布已确认的语录',description:quoteDescription,effect:'external_write',
    destination:quoteDestination,revision:'1',transport:'confirmed_quote'});
  const seededTools = [...providers.keys()];
  const config = process.env.MG_ASSEMBLY_MCP_CATALOG;
  if (config) {
    if (!isAbsolute(config)) throw new Error('MCP 安装目录配置需要绝对路径。');
    let data:unknown;
    try { data=JSON.parse((await boundedText(config,256*1024)).replace(/^\uFEFF/,'')); }
    catch { throw new Error('无法读取 MCP 安装目录配置。'); }
    if (!Value.Check(installedSchema,data)) throw new Error('MCP 安装目录配置无效。');
    for (const tool of data.mcpTools) {
      if (providers.has(tool.id) || !isAbsolute(tool.command) || (tool.access === 'external_write' && !tool.destination?.trim()))
        throw new Error('MCP 安装标识、程序路径或写入目的地无效。');
      const credentialFiles = Object.fromEntries(Object.entries(tool.credentialFiles ?? {}).map(([key,path]) => [key,resolve(dirname(config),path)]));
      providers.set(tool.id,{...publicOption(tool),effect:tool.access,revision:tool.revision,destination:tool.destination,
        transport:{name:tool.name,command:tool.command,args:tool.args ?? [],credentialFiles},
        files:(tool.files ?? []).map(item => ({file:resolve(dirname(config),item.file),sha256:item.sha256}))});
    }
  }
  return { skills:writing.skills, providers, seededTools };
}

async function openInstalled(provider:PrivateProvider):Promise<OpenMcpTool> {
  if(provider.transport==='confirmed_quote')
    return {inputSchema:quoteInput,outputSchema:quoteOutput,async call(){throw new Error('语录发布需要中台校验当前工单、用户确认及配图。');},close(){}};
  if (provider.transport === 'measure_text')
    return {inputSchema:measureInputSchema,call:async input => measure(input),close(){}};
  if (provider.transport === 'simulate_receipt')
    return {inputSchema:{type:'object'},outputSchema:{type:'object',properties:{simulated:{type:'boolean'},requestDigest:{type:'string'}}},
      call:async input => ({content:[{type:'text',text:'模拟回执，本次请求仅用于预演。'}],
        structuredContent:{simulated:true,requestDigest:digest(stableJson(input))}}),close(){}};
  for (const file of provider.files ?? []) {
    if (!(await lstat(file.file)).isFile()) throw new Error('MCP 程序包需要普通文件。');
    const hash=createHash('sha256');
    for await (const bytes of createReadStream(file.file)) hash.update(bytes);
    if (hash.digest('hex') !== file.sha256) throw new Error('MCP 程序包摘要与已安装版本不符。');
  }
  return openNamedStdio(provider.transport,provider.effect);
}
function describe(provider:PrivateProvider, opened:OpenMcpTool):ProviderDefinition {
  const schemas = {inputSchema:opened.inputSchema,...(opened.outputSchema && {outputSchema:opened.outputSchema})};
  return {...providerOption(provider),...schemas,digest:digest(stableJson({provider,schemas}))};
}
export async function inspectAssemblyProvider(provider:PrivateProvider) {
  const opened=await openInstalled(provider);
  try { return describe(provider,opened); } finally { opened.close(); }
}
export async function openAssemblyProvider(provider:PrivateProvider, expectedDigest:string):Promise<OpenMcpTool> {
  const opened=await openInstalled(provider);
  if (describe(provider,opened).digest !== expectedDigest) { opened.close(); throw new Error('已安装 MCP 配置或工具声明发生变更，请登记新版本。'); }
  return opened;
}
