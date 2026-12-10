import { Value } from '@sinclair/typebox/value';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import ts from 'typescript';
import { stringify } from 'yaml';
import { AgentManifestSchema, type AgentManifest } from '../../agent-protocol/src/index.js';
import { toTypeBoxSchema } from '../../../apps/control-plane/src/planning/capability-schema.js';
import { assetManifest, assetPrefix, describeAssets, maxCandidateBytes } from '../../agent-protocol/src/candidate-assets.js';
import { skillBundleDigest } from '../../codex-runtime/src/assembly-resources-skill.js';
import { publicCapabilityCatalog } from './capability-contracts.js';
import { candidateContracts } from './business-contracts.js';
import { policiesFor } from './acceptance-policy.js';
import type { GeneralityAudit } from './generality.js';
import type { Job } from './sdk.js';
import { canonicalDirectory, hash, json, readRegular } from './files.js';
import { checkedScripts, checkScriptPaths, scriptManifest, maxScriptBytes } from './script-files.js';
import { containerProgram, installedWorkerDigests, lockedDockerTurn, pinnedImage } from './isolation.js';
import { Config, ResourceLock, ResourceReferencesSchema, type AssemblyConfig, type AssemblyResources, type GeneratedAgency, type ResourceReferences } from './types.js';

export { checkContract } from './business-contracts.js';
export const sdkText = readFileSync(join(__dirname,'sdk.d.ts'),'utf8');
const compilerDigest = hash(readFileSync(require.resolve('typescript')));
const files = ['agent.yaml','assembly.json','build.json','dist/business.mjs','resources.lock.json','schemas/input.schema.json',
  'schemas/result.schema.json','sdk.d.ts','src/business.ts','tests/cases.json'].sort();
const maxCoreBytes = 10 * 1024 * 1024;
const sdkDigest=hash(sdkText);
const lfSdk=sdkText.replace(/\r\n/g,'\n');
const currentSdkDigests=new Set([sdkDigest,hash(lfSdk),hash(lfSdk.replace(/\n/g,'\r\n')),
  // SDK that described the transaction directory by its former /work alias (LF and CRLF).
  'ed3e1c918ae6b32b1adee98a2c1c8791b4c1f7759aa03cf2420158700acbdf48',
  '676dce6db180387e5f8e588800e673a90f9228b527c73ea2ae12775bf95d8e1d',
  // SDK used before transaction work-file actions (LF and CRLF).
  'e314cf984e1edd01890fd6fc0c707deafb39af014345ab7fbca96bb5685b8a88',
  '6a442cc75a87f7f8fab0ddaaa2137f2ee4e06f5e12e92176f307bfff8d2a46ed',
  // SDK immediately preceding work order context and optional note actions, in LF and CRLF checkouts.
  'f7c926b26b97774898366916265ed7ef92c93cb6555b033d3c26521cc638813f',
  'ac8e2c3a117e982db4b0934a1e9d4d729e30f695659caa4978d50fa822b756a2',
  // SDK immediately preceding the optional public delivery contract, in LF and CRLF checkouts.
  '13a2cb763c1e04a10e203d22cb6288860b848f3e724106e020d4f2c6160232a8',
  '6221bb76808e2beb9e7ead63de1f88ea9ea3c7a363978aa6baad302ab3f926b6',
  // The native-session SDK before optional host-verified deliverables (LF and CRLF).
  '6a905338f6d830471fee57172d0ec23cf35287547605a751bdf791a98d95c369',
  '6b2c6bb1196ac11a2977e6d893bf6f05fa384d2b2d0eb8df0cc47aed72d93d64',
]);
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
  checkScriptPaths(value.bundledScriptPaths??[]);
  if (value.criterionPolicies) policiesFor(value.criteria,value.criterionPolicies);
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
export function checkedPackageResources(config:AssemblyConfig,raw:unknown):ResourceReferences|AssemblyResources {
  if (!Value.Check(ResourceReferencesSchema,raw)) return checkedResources(config,raw);
  for (const kind of ['skills','mcpTools'] as const) {
    const tokens=raw[kind].map(pin=>pin.id+'@'+pin.version);
    if (tokens.length!==config[kind].length || new Set(tokens).size!==tokens.length || config[kind].some(token=>!tokens.includes(token)))
      throw new Error('封存资源引用与工作说明不符：'+kind);
  }
  return raw;
}

export type ResolveResources=(refs:ResourceReferences)=>Promise<unknown>;
export async function executableSnapshot(packagePath:string,expectedDigest:string,resolve?:ResolveResources) {
  return readPackageSnapshot(packagePath,expectedDigest,async (config,raw)=>{
    const lock=checkedPackageResources(config,raw);
    if (!('format' in lock)) return lock;
    if (!lock.skills.length && !lock.mcpTools.length) return {skills:[],mcpTools:[]};
    if (!resolve) throw new Error('执行引用资源的候选需要中台解析当前工单的授权版本。');
    const resolved=checkedResources(config,await resolve(lock));
    for (const kind of ['skills','mcpTools'] as const) for (const pin of lock[kind]) {
      if (!resolved[kind].some(row=>row.id===pin.id && row.version===pin.version && row.digest===pin.digest))
        throw new Error('中台返回的资源与封存引用不符：'+kind+'/'+pin.id+'@'+pin.version);
    }
    return resolved;
  });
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
export async function seal(packagePath:string,config:AssemblyConfig,resources:AssemblyResources|ResourceReferences,generated:GeneratedAgency,code:string,
  signal?:AbortSignal,capabilityCatalog:Job['resources']['catalog']=[],contracts=candidateContracts(generated),generality?:GeneralityAudit,
  nativeLegacyCases:ReadonlySet<string>=new Set(),legacyCaseGrants?:Record<string,string[]>,
  _uploaded:readonly {path:string;content:string}[]=[],skillAssets:ReadonlyMap<string,Buffer>=new Map()) {
  const env = buildEnvironment();
  const command = trustedCommand();
  const manifest:AgentManifest = {protocolVersion:'v1',agentId:config.agentId,displayName:config.displayName,version:config.version,
    runtime:config.acceptanceModel==='package_expectations' && config.useRuntimeNative ? 'codex' : 'native',entryCommand:command,selfCheckCommand:[...command,'--self-check'].join(' '),protocolFeatures:['capability_calls','verified_files'],
    capabilities:[{name:config.capability,description:config.description.slice(0,2_000),effect:'compose'}],
    resources:{skills:config.skills,mcpTools:config.mcpTools,preferredCapabilities:config.capabilities}};
  if (!Value.Check(AgentManifestSchema,manifest)) throw new Error('候选声明与平台协议不兼容：'+Value.Errors(AgentManifestSchema,manifest).First()?.path);
  const {inputSchema,resultSchema}=contracts;
  const scripts=checkedScripts(generated.scripts??[],config.bundledScriptPaths);
  const assets=describeAssets(skillAssets);
  const textFiles:Record<string,string> = {'agent.yaml':stringify(manifest),'assembly.json':json(config),'resources.lock.json':json(resources),
    ...Object.fromEntries(scripts.map(s=>[s.path,s.content])),
    'build.json':json({...env,generator:'Codex CLI',target:'ES2022',language:'TypeScript',capabilityCatalog,generality,
      ...(assets.length?{skillAssets:assets}:{}),
      ...(scripts.length?{scripts:scripts.map(({path,sha256})=>({path,sha256}))}:{}),
      ...(config.useRuntimeNative&&generated.nativeInstructions?{nativeInstructions:generated.nativeInstructions}:{}),
      ...(config.useRuntimeNative&&nativeLegacyCases.size?{nativeLegacyCases:[...nativeLegacyCases],legacyCaseGrants}:{}),locks:{
      compilerSha256:compilerDigest,sdkSha256:hash(sdkText),nodeImage:env.image,externalPackages:[]}}),'sdk.d.ts':sdkText,'src/business.ts':generated.source,
    'dist/business.mjs':code,'schemas/input.schema.json':json(inputSchema),'schemas/result.schema.json':json(resultSchema),'tests/cases.json':json(generated.cases)};
  const contents=new Map<string,Buffer>(Object.entries(textFiles).map(([path,text])=>[path,Buffer.from(text)] as const));
  for (const {path} of assets) contents.set(path,skillAssets.get(path)!);
  const dest = resolve(packagePath);
  await mkdir(dirname(dest),{recursive:true,mode:0o700});
  const base = await canonicalDirectory(dirname(dest));
  const exists = await lstat(dest).catch((err:NodeJS.ErrnoException)=>{ if (err.code!=='ENOENT') throw err; });
  if (exists) throw new Error('候选快照目录已存在。');
  const staging = await mkdtemp(join(base,'.assembly-'));
  try {
    for (const [name,bytes] of contents) {
      signal?.throwIfAborted();
      await mkdir(dirname(join(staging,name)),{recursive:true,mode:0o700});
      await writeFile(join(staging,name),bytes,{flag:'wx',mode:0o600});
    }
    const packageDigest = digestFiles(contents);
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
async function scan(root:string,dir:string,found:string[],allowed:readonly string[]) {
  for (const entry of await readdir(join(root,dir),{withFileTypes:true})) {
    const name = dir ? dir+'/'+entry.name : entry.name;
    if (entry.isDirectory() && allowed.some(f=>f.startsWith(name+'/'))) await scan(root,name,found,allowed);
    else if (entry.isFile() && (name==='seal.json' || allowed.includes(name))) found.push(name);
    else throw new Error('候选快照存在未封存的文件、目录或链接。');
  }
}
/** Verification and execution use the very same read buffers, avoiding a verify-then-reopen race. */
export async function readSnapshot(packagePath:string,expectedDigest?:string) {
  const root = await canonicalDirectory(packagePath);
  const build=await readRegular(root,'build.json',maxCoreBytes);
  const metadata=JSON.parse(build.toString('utf8'));
  const scripts=scriptManifest(metadata), assets=assetManifest(metadata);
  const packageFiles=[...files,...scripts.map(s=>s.path),...assets.map(a=>a.path)];
  const found:string[]=[];
  await scan(root,'',found,packageFiles);
  if (found.length!==packageFiles.length+1) throw new Error('候选快照不完整。');
  const sealBytes = await readRegular(root,'seal.json',256);
  const seal = JSON.parse(sealBytes.toString('utf8'));
  if (!seal || typeof seal.packageDigest!=='string' || !/^[a-f0-9]{64}$/.test(seal.packageDigest) ||
    Object.keys(seal).length!==1 || expectedDigest!==undefined && expectedDigest!==seal.packageDigest) throw new Error('候选封存摘要与指定版本不一致。');
  const contents=new Map<string,Buffer>();
  const assetEntries=new Map(assets.map(entry=>[entry.path,entry]));
  const assetBytes=assets.reduce((sum,entry)=>sum+entry.sizeBytes,0);
  // Keep the established bound for packages without an asset tree.
  let remaining=(assets.length ? Math.min(16*1024*1024,maxCandidateBytes-sealBytes.length-assetBytes) : maxCoreBytes)-build.length;
  if (remaining<0) throw new Error('候选快照超过大小限制。');
  for (const name of packageFiles) {
    const asset=assetEntries.get(name);
    if (asset) {
      const bytes=await readRegular(root,name,asset.sizeBytes);
      if (bytes.length!==asset.sizeBytes || hash(bytes)!==asset.sha256) throw new Error('随包资源的实际大小或摘要与封存清单不符。');
      contents.set(name,bytes);
    } else {
      const bytes=name==='build.json'?build:await readRegular(root,name,name.startsWith('scripts/')?Math.min(maxScriptBytes,remaining):remaining);
      contents.set(name,bytes);
      if(name!=='build.json') remaining-=bytes.length;
    }
  }
  if (digestFiles(contents)!==seal.packageDigest) throw new Error('候选快照内容或文件名与已核准的摘要不一致。');
  for(const {path,sha256} of scripts) if(hash(contents.get(path)!)!==sha256) throw new Error('封存清单中的脚本摘要与实际文件不一致。');
  return contents;
}
export async function verifyCandidate(packagePath:string,expectedDigest:string):Promise<void> {
  if (typeof expectedDigest!=='string' || !/^[a-f0-9]{64}$/.test(expectedDigest)) throw new Error('启动装配包需要平台已固定的摘要。');
  await readSnapshot(packagePath,expectedDigest);
}
export async function sourceFiles(packagePath:string,expectedDigest?:string) {
  return [...await readSnapshot(packagePath,expectedDigest)].filter(([path])=>!path.startsWith(assetPrefix)).map(([path,bytes])=>({path,content:bytes.toString('utf8')}));
}
export async function readPackageSnapshot<T>(packagePath:string,expectedDigest:string,
  parseResources:(config:AssemblyConfig,raw:unknown)=>T|Promise<T>) {
  if (!/^[a-f0-9]{64}$/.test(expectedDigest)) throw new Error('未提供可信的候选摘要。');
  return parseSnapshot(await readSnapshot(packagePath,expectedDigest),parseResources);
}

/** Derive admission and execution metadata from the same verified set of bytes. */
export async function admissionSnapshot(packagePath:string,expectedDigest:string) {
  if (!/^[a-f0-9]{64}$/.test(expectedDigest)) throw new Error('未提供可信的候选摘要。');
  const data=await readSnapshot(packagePath,expectedDigest);
  const {config,resources}=await parseSnapshot(data,checkedPackageResources);
  const parse=(name:string)=>JSON.parse(data.get(name)!.toString('utf8'));
  return {config,resources,manifestYaml:data.get('agent.yaml')!.toString('utf8'),buildEnvironment:parse('build.json').id as string,
    inputSchema:parse('schemas/input.schema.json'),resultSchema:parse('schemas/result.schema.json')};
}

async function parseSnapshot<T>(data:Map<string,Buffer>,parseResources:(config:AssemblyConfig,raw:unknown)=>T|Promise<T>) {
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
  const resources=await parseResources(config,parse('resources.lock.json'));
  const migrations=(build.generality?.caseMigrations??[]) as NonNullable<GeneralityAudit['caseMigrations']>;
  const comparisons=migrations.filter(m=>m.requiresArtifact||m.original.expect.some(a=>a.path.startsWith('/artifacts/'))).map(m=>({name:m.caseName,peer:m.comparisonCase}));
  return {image:env.image,isolated:lockedDockerTurn(worker),code:data.get('dist/business.mjs')!.toString('utf8'),config,resources,comparisons,cases:parse('tests/cases.json') as GeneratedAgency['cases'],
    skillAssets:new Map([...data].filter(([path])=>path.startsWith(assetPrefix))),
    scripts:scriptManifest(build).map(entry=>({...entry,content:data.get(entry.path)!.toString('utf8')})),
    nativeInstructions:config.useRuntimeNative&&typeof build.nativeInstructions==='string'?build.nativeInstructions:undefined,
    nativeLegacyCases:new Set<string>(config.useRuntimeNative&&Array.isArray(build.nativeLegacyCases)?build.nativeLegacyCases:[]),
    legacyCaseGrants:build.legacyCaseGrants as Record<string,string[]>|undefined,
    capabilityCatalog:publicCapabilityCatalog(build.capabilityCatalog,config.capabilities),
    inputSchema:toTypeBoxSchema(parse('schemas/input.schema.json')),resultSchema:toTypeBoxSchema(parse('schemas/result.schema.json'))};
}
