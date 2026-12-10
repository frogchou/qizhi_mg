import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, expect, it, vi } from 'vitest';
import { assetManifest, describeAssets, maxAssetBytes, maxCandidateArchiveBytes } from '../../packages/agent-protocol/src/candidate-assets.js';
import { hash } from '../../packages/assembled-agent/src/files.js';
import { compile, executableSnapshot, readSnapshot, seal } from '../../packages/assembled-agent/src/package.js';
import { inTaskArea, requestDigest } from '../../packages/codex-runtime/src/native-task-store.js';
import { assemblyUploadLimit, extractCandidateArchive } from '../../apps/control-plane/src/assembly-platform/archive.js';
import { archiveDirectory } from '../control-plane/platform-test-archive.js';

const config={agentId:'asset-reader',version:'1.0.0',displayName:'资料助手',capability:'asset.read',
  workflow:'读取随包文件',description:'核对资料',criteria:['返回检查结果'],skills:[],mcpTools:[],datasetIds:[],capabilities:[]};
const source='export function run(job){return {kind:"finish",output:{}}}';
afterEach(()=>vi.unstubAllEnvs());

it('imports a binary candidate above the old ZIP limit and reads it from the sealed script working directory',async()=>{
  vi.stubEnv('MG_ASSEMBLY_IMAGE','sha256:'+'a'.repeat(64));
  const root=await mkdtemp(join(tmpdir(),'asset-candidate-'));
  try {
    const path='skill-assets/中文模板/media/image.bin';
    const script={path:'scripts/inspect.cjs',content:'const fs=require("node:fs");console.log(require("node:crypto").createHash("sha256").update(fs.readFileSync(process.argv[2])).digest("hex"));'};
    const blob=randomBytes(11*1024*1024+1), assets=new Map([[path,blob],['skill-assets/中文模板/.settings',Buffer.from('fixture')]]);
    const generated={source,inputFields:[],resultFields:[],cases:[],scripts:[script]};
    const candidate=join(root,'local'), imported=join(root,'installed');
    const {packageDigest}=await seal(candidate,config,{skills:[],mcpTools:[]},generated,compile(source),
      undefined,[],undefined,undefined,undefined,undefined,[],assets);
    const archive=await archiveDirectory(candidate);
    expect(Buffer.byteLength(archive,'base64')).toBeGreaterThan(11*1024*1024);
    await extractCandidateArchive(archive,imported,packageDigest);
    const snapshot=await executableSnapshot(imported,packageDigest);
    expect(snapshot.skillAssets.get(path)?.equals(blob)).toBe(true);
    const input={workspacePath:root,prompt:'检查模板',packageScripts:snapshot.scripts,skillAssets:snapshot.skillAssets};
    expect(requestDigest(input)).not.toBe(requestDigest({...input,skillAssets:new Map()}));
    await inTaskArea(root,input,async work=>{
      const {stdout}=await promisify(execFile)(process.execPath,[join(work,'inputs/package',script.path),path],{cwd:work});
      expect(stdout.trim()).toBe(hash(blob));
      expect(await readFile(join(work,'skill-assets/中文模板/.settings'),'utf8')).toBe('fixture');
    });
    await writeFile(join(imported,path),Buffer.from('tampered'));
    await expect(readSnapshot(imported,packageDigest)).rejects.toThrow();
  } finally {await rm(root,{recursive:true,force:true});}
},60_000);

it('rejects aliases, file/directory conflicts, traversal, and out-of-budget manifests before reading files',()=>{
  const path='skill-assets/demo/empty', bytes=Buffer.alloc(0);
  const entry=describeAssets(new Map([[path,bytes]]))[0];
  for(const other of ['skill-assets/Demo/other',path+'/child',path,'skill-assets/../file','skill-assets/a/b:stream','skill-assets/CON.txt','skill-assets/AUX~1.BIN']) {
    expect(()=>assetManifest({skillAssets:[entry,{...entry,path:other}]})).toThrow();
  }
  expect(()=>assetManifest({skillAssets:[{...entry,sizeBytes:maxAssetBytes+1}]})).toThrow();
  expect(()=>describeAssets(new Map(Array.from({length:513},(_,i)=>[path+i,bytes])))).toThrow();
});

it('raises the base64 body budget only on the candidate trial and release POST routes',()=>{
  for (const url of ['/v1/assembly-platform/trials','/v1/assembly-platform/releases','/v1/assembly-platform/trials/uploads']) {
    const route={method:'POST' as const,url,bodyLimit:1024};
    assemblyUploadLimit(route);
    expect(route.bodyLimit).toBe(url.endsWith('/uploads')?1024:4*Math.ceil(maxCandidateArchiveBytes/3)+128*1024);
  }
});
