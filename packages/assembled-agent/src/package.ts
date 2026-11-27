import { Value } from '@sinclair/typebox/value';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import ts from 'typescript';
import { stringify } from 'yaml';
import { AgentManifestSchema, type AgentManifest } from '../../agent-protocol/src/index.js';
import { toTypeBoxSchema } from '../../../apps/control-plane/src/planning/capability-schema.js';
import { skillBundleDigest } from '../../codex-runtime/src/assembly-resources-skill.js';
import { publicCapabilityCatalog } from './capability-contracts.js';
import { candidateContracts } from './business-contracts.js';
import type { GeneralityAudit } from './generality.js';
import type { Job } from './sdk.js';
import { canonicalDirectory, hash, json, readRegular } from './files.js';
import { containerProgram, installedWorkerDigests, lockedDockerTurn, pinnedImage } from './isolation.js';
import { Config, ResourceLock, type AssemblyConfig, type AssemblyResources, type GeneratedAgency } from './types.js';

export { checkContract } from './business-contracts.js';
export const sdkText = readFileSync(join(__dirname,'sdk.d.ts'),'utf8');
const compilerDigest = hash(readFileSync(require.resolve('typescript')));
const files = ['agent.yaml','assembly.json','build.json','dist/business.mjs','resources.lock.json','schemas/input.schema.json',
  'schemas/result.schema.json','sdk.d.ts','src/business.ts','tests/cases.json'].sort();
const maxSnapshot = 10 * 1024 * 1024;
const sdkDigest=hash(sdkText);
const lfSdk=sdkText.replace(/\r\n/g,'\n');
const currentSdkDigests=new Set([sdkDigest,hash(lfSdk),hash(lfSdk.replace(/\n/g,'\r\n'))]);
const workerDigest=hash(containerProgram);
// Text-only SDK v1 packages use this exact executable and compiler. Adding optional Skill files keeps their entire API.
const legacySdkDigests=new Set([
  'e024dce6509deddcd8b5b20a65595a9dc9f47addebce5b23dfe720aefc684406',
  'c74e90c681fcad10e45d4a0c57c4fc594d0a70285514a3422756c9554fc95055',
]);
const legacyWorkers=new Set([
  '52dd42bb1fb40cc2d86e89613e80ac72fa11112e661720cd5e485d62b92d27fb',
  'acc0630d17c4d1d8022eabbc4ff2b123681d5ef426378ceff6d81db0b41812b6',
]);
// These previous SDK declarations already included the compiler lock (both LF and CRLF checkouts).
const attachmentSdkDigests=new Set([
  '1be7f03d3db2f5fd722cd87cf218a10b0594f170cb0b9644b7023e2dc4f28e5c',
  '81fcf16410d89e262bf3c0873cc4ac7be46c05a86506f7dd1a0030b2de033f70',
  '987f8831c432918e143a95c9ee053425daa7df9310c15207a3483c359caddd3e',
  '9eeb45d0f4eaec0cd79058a5c2dd45e1150f1c47af997262f21e978d2098af41',
  '28656e8ac895697001c2e9496f42a8f99ce497c5d7b21cd4e424488763667e24',
  '36ab5340ca8081d3a737ecb1366920aed2f12e2bfa98a12f41895071240f303c',
]);
const legacyCompiler='3ae902c92cc44dace175c0e69e13a4b0899f6983c6121d76b9ab8dd5795e7675';
function environmentId(sdkHash:string,image:string,legacy:boolean,worker=workerDigest) {
  const parts=['assembly-sdk@1.'+sdkHash.slice(0,20),'typescript@'+ts.version,'node-image@'+image,'worker@'+worker];
  if (!legacy) parts.push('compiler@'+compilerDigest);
  return parts.join('/');
}
export function buildEnvironment() {
  const image = pinnedImage();
  return {id:environmentId(sdkDigest,image,false),image,sdk:'1.'+sdkDigest.slice(0,20),worker:workerDigest,typescript:ts.version};
}
export function compatibleEnvironment(storedId:string):boolean {
  let env:ReturnType<typeof buildEnvironment>;
  try {env=buildEnvironment();} catch {return false;}
  if (storedId===env.id) return true;
  return installedWorkerDigests.some(worker=>{
    if ([...currentSdkDigests].some(sdk=>storedId===environmentId(sdk,env.image,false,worker))) return true;
    if (ts.version!=='5.9.3' || compilerDigest!==legacyCompiler || !legacyWorkers.has(worker)) return false;
    return [...legacySdkDigests].some(sdk=>storedId===environmentId(sdk,env.image,true,worker))
      || [...attachmentSdkDigests].some(sdk=>storedId===environmentId(sdk,env.image,false,worker));
  });
}
export function checkedConfig(value:unknown): AssemblyConfig {
  if (!Value.Check(Config,value)) {
    const error=Value.Errors(Config,value).First();
    throw new Error('工作说明格式不符合装配要求：'+(error?.path || '/')+' '+(error?.schema?.description || error?.message || '字段无效'));
  }
  if (value.capabilities.includes(value.capability)) throw new Error('/capabilities 不可包含本智能体自己的能力标识。');
  if (value.useRuntimeNative!==undefined && value.nativeSkills!==undefined) throw new Error('新版运行时开关和历史原生能力声明不能同时封存。');
  return value;
}
export function checkedResources(config:AssemblyConfig,lock:unknown):AssemblyResources {
  if (!Value.Check(ResourceLock,lock)) throw new Error('候选所选的资源版本或摘要无效。');
  if (lock.skills.some(skill=>skillBundleDigest(skill.content,skill.files)!==skill.digest))
    throw new Error('Skill 正文或随包文件与已登记版本的 SHA-256 摘要不符。');
  for (const kind of ['skills','mcpTools'] as const) {
    const bindings=lock[kind];
    const matched=config[kind].map(token=>{
      const named=bindings.filter(r=>r.id===token || r.id+'@'+r.version===token);
      return named.length===1?named[0].id+'@'+named[0].version:undefined;
    });
    if (matched.includes(undefined) || new Set(matched).size!==bindings.length || matched.length!==bindings.length)
      throw new Error('候选资源与本修订的选择不匹配。');
  }
  return lock;
}
export function compile(source:string) {
  // Transpilation parses text using the installed compiler. No user configuration, plugin or source module is loaded.
  const ast = ts.createSourceFile('business.ts',source,ts.ScriptTarget.ES2022,true);
  let entry = false;
  const visit = (node:ts.Node) => {
    if (ts.isImportDeclaration(node) && (!node.importClause?.isTypeOnly || !ts.isStringLiteral(node.moduleSpecifier) || !['../sdk','./sdk'].includes(node.moduleSpecifier.text)))
      throw new Error('业务模块仅可 import type 自封存的 sdk。');
    if (ts.isImportEqualsDeclaration(node) || ts.isExportAssignment(node) || ts.isExportDeclaration(node) && node.moduleSpecifier
      || ts.isCallExpression(node) && (node.expression.kind===ts.SyntaxKind.ImportKeyword || ts.isIdentifier(node.expression) && node.expression.text==='require'))
      throw new Error('业务模块需要使用内置装配 SDK，无外部模块加载。');
    if (ts.isFunctionDeclaration(node) && node.name?.text==='run' && node.modifiers?.some(m=>m.kind===ts.SyntaxKind.ExportKeyword)) entry=true;
    ts.forEachChild(node,visit);
  };
  visit(ast);
  if (!entry) throw new Error('业务模块缺少 export function run(job: Job)。');
  const compiled = ts.transpileModule(source,{fileName:'business.ts',reportDiagnostics:true,compilerOptions:{
    target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ES2022,isolatedModules:true,newLine:ts.NewLineKind.LineFeed,
  }});
  const bad = compiled.diagnostics?.find(d=>d.category===ts.DiagnosticCategory.Error);
  if (bad) throw new Error('业务 TypeScript 语法无效：'+ts.flattenDiagnosticMessageText(bad.messageText,' '));
  return compiled.outputText;
}
export function trustedCommand() {
  return [resolve(__dirname,'../../../node_modules/.bin/tsx'),resolve(__dirname,'main.ts')];
}
export async function seal(packagePath:string,config:AssemblyConfig,resources:AssemblyResources,generated:GeneratedAgency,code:string,
  signal?:AbortSignal,capabilityCatalog:Job['resources']['catalog']=[],contracts=candidateContracts(generated),generality?:GeneralityAudit,
  nativeLegacyCases:ReadonlySet<string>=new Set()) {
  const env = buildEnvironment();
  const command = trustedCommand();
  const manifest:AgentManifest = {protocolVersion:'v1',agentId:config.agentId,displayName:config.displayName,version:config.version,
    runtime:'native',entryCommand:command,selfCheckCommand:[...command,'--self-check'].join(' '),protocolFeatures:['capability_calls','verified_files'],
    capabilities:[{name:config.capability,description:config.description.slice(0,2_000),effect:'compose'}],
    resources:{skills:config.skills,mcpTools:config.mcpTools,preferredCapabilities:config.capabilities}};
  if (!Value.Check(AgentManifestSchema,manifest)) throw new Error('候选声明与平台协议不兼容：'+Value.Errors(AgentManifestSchema,manifest).First()?.path);
  const {inputSchema,resultSchema}=contracts;
  const contents:Record<string,string> = {'agent.yaml':stringify(manifest),'assembly.json':json(config),'resources.lock.json':json(resources),
    'build.json':json({...env,generator:'Codex CLI',target:'ES2022',language:'TypeScript',capabilityCatalog,generality,
      ...(config.useRuntimeNative&&generated.nativeInstructions?{nativeInstructions:generated.nativeInstructions}:{}),
      ...(config.useRuntimeNative&&nativeLegacyCases.size?{nativeLegacyCases:[...nativeLegacyCases]}:{}),locks:{
      compilerSha256:compilerDigest,sdkSha256:hash(sdkText),nodeImage:env.image,externalPackages:[]}}),'sdk.d.ts':sdkText,'src/business.ts':generated.source,
    'dist/business.mjs':code,'schemas/input.schema.json':json(inputSchema),'schemas/result.schema.json':json(resultSchema),'tests/cases.json':json(generated.cases)};
  const dest = resolve(packagePath);
  await mkdir(dirname(dest),{recursive:true,mode:0o700});
  const base = await canonicalDirectory(dirname(dest));
  const exists = await lstat(dest).catch((err:NodeJS.ErrnoException)=>{ if (err.code!=='ENOENT') throw err; });
  if (exists) throw new Error('候选快照目录已存在。');
  const staging = await mkdtemp(join(base,'.assembly-'));
  try {
    for (const name of files) {
      signal?.throwIfAborted();
      await mkdir(dirname(join(staging,name)),{recursive:true,mode:0o700});
      await writeFile(join(staging,name),contents[name],{flag:'wx',mode:0o600});
    }
    const packageDigest = digestFiles(new Map(files.map(name=>[name,Buffer.from(contents[name])])));
    await writeFile(join(staging,'seal.json'),json({packageDigest}),{flag:'wx',mode:0o600});
    await verifyCandidate(staging,packageDigest);
    signal?.throwIfAborted();
    await rename(staging,dest);
    return {packageDigest,buildEnvironment:env.id};
  } finally { await rm(staging,{recursive:true,force:true}); }
}
function digestFiles(contents:Map<string,Buffer>) {
  const digester = createHash('sha256');
  for (const [name,bytes] of [...contents].sort(([left],[right])=>left<right?-1:left>right?1:0)) {
    digester.update(JSON.stringify([name,bytes.length])+'\0').update(bytes);
  }
  return digester.digest('hex');
}
async function scan(root:string,dir:string,found:string[]) {
  for (const entry of await readdir(join(root,dir),{withFileTypes:true})) {
    const name = dir ? dir+'/'+entry.name : entry.name;
    if (entry.isDirectory() && files.some(f=>f.startsWith(name+'/'))) await scan(root,name,found);
    else if (entry.isFile() && (name==='seal.json' || files.includes(name))) found.push(name);
    else throw new Error('候选快照存在未封存的文件、目录或链接。');
  }
}
/** Verification and execution use the very same read buffers, avoiding a verify-then-reopen race. */
export async function readSnapshot(packagePath:string,expectedDigest?:string) {
  const root = await canonicalDirectory(packagePath);
  const found:string[]=[];
  await scan(root,'',found);
  if (found.length!==files.length+1) throw new Error('候选快照不完整。');
  const seal = JSON.parse((await readRegular(root,'seal.json',256)).toString('utf8'));
  if (!seal || typeof seal.packageDigest!=='string' || !/^[a-f0-9]{64}$/.test(seal.packageDigest) ||
    Object.keys(seal).length!==1 || expectedDigest!==undefined && expectedDigest!==seal.packageDigest) throw new Error('候选封存摘要与指定版本不一致。');
  const contents=new Map<string,Buffer>();
  let remaining=maxSnapshot;
  for (const name of files) {
    const bytes=await readRegular(root,name,remaining);
    contents.set(name,bytes);
    remaining-=bytes.length;
  }
  if (digestFiles(contents)!==seal.packageDigest) throw new Error('候选快照内容或文件名与已核准的摘要不一致。');
  return contents;
}
export async function verifyCandidate(packagePath:string,expectedDigest:string):Promise<void> {
  if (typeof expectedDigest!=='string' || !/^[a-f0-9]{64}$/.test(expectedDigest)) throw new Error('启动装配包需要平台已固定的摘要。');
  await readSnapshot(packagePath,expectedDigest);
}
export async function sourceFiles(packagePath:string,expectedDigest?:string) {
  return [...await readSnapshot(packagePath,expectedDigest)].map(([path,bytes])=>({path,content:bytes.toString('utf8')}));
}
export async function executableSnapshot(packagePath:string,expectedDigest:string) {
  if (!/^[a-f0-9]{64}$/.test(expectedDigest)) throw new Error('未提供可信的候选摘要。');
  const data=await readSnapshot(packagePath,expectedDigest);
  const parse=(name:string)=>JSON.parse(data.get(name)!.toString('utf8'));
  const env=buildEnvironment();
  const build=parse('build.json');
  const sealedSdk=hash(data.get('sdk.d.ts')!);
  const legacy=legacySdkDigests.has(sealedSdk);
  const worker=typeof build.id==='string'?/\/worker@([a-f0-9]{64})(?:\/|$)/.exec(build.id)?.[1]:undefined;
  if (!worker || build.worker!==undefined && build.worker!==worker || !compatibleEnvironment(build.id)
    || !currentSdkDigests.has(sealedSdk) && !legacy && !attachmentSdkDigests.has(sealedSdk)
    || build.id!==environmentId(sealedSdk,env.image,legacy,worker)
    || build.locks && (build.locks.compilerSha256!==compilerDigest || build.locks.sdkSha256!==sealedSdk || build.locks.nodeImage!==env.image))
    throw new Error('当前 SDK、编译器或执行镜像与候选封存的构建环境不一致。');
  const config=checkedConfig(parse('assembly.json'));
  const resources=checkedResources(config,parse('resources.lock.json'));
  const migrations=(build.generality?.caseMigrations??[]) as NonNullable<GeneralityAudit['caseMigrations']>;
  const comparisons=migrations.filter(m=>m.requiresArtifact||m.original.expect.some(a=>a.path.startsWith('/artifacts/'))).map(m=>({name:m.caseName,peer:m.comparisonCase}));
  return {image:env.image,isolated:lockedDockerTurn(worker),code:data.get('dist/business.mjs')!.toString('utf8'),config,resources,comparisons,cases:parse('tests/cases.json') as GeneratedAgency['cases'],
    nativeInstructions:config.useRuntimeNative&&typeof build.nativeInstructions==='string'?build.nativeInstructions:undefined,
    nativeLegacyCases:new Set<string>(config.useRuntimeNative&&Array.isArray(build.nativeLegacyCases)?build.nativeLegacyCases:[]),
    capabilityCatalog:publicCapabilityCatalog(build.capabilityCatalog,config.capabilities),
    inputSchema:toTypeBoxSchema(parse('schemas/input.schema.json')),resultSchema:toTypeBoxSchema(parse('schemas/result.schema.json'))};
}
