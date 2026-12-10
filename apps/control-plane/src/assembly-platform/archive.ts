import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { Value } from '@sinclair/typebox/value';
import { execFile } from 'node:child_process';
import { lstat, mkdtemp, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { RouteOptions } from 'fastify';
import { parse } from 'yaml';
import { maxCandidateArchiveBytes } from '../../../../packages/agent-protocol/src/candidate-assets.js';
import { AgentManifestSchema } from '../../../../packages/agent-protocol/src/index.js';
import { admissionSnapshot } from '../../../../packages/assembled-agent/src/package.js';

export function assemblyUploadLimit(route:Pick<RouteOptions,'method'|'url'|'bodyLimit'>) {
  if (route.method==='POST' && ['/v1/assembly-platform/trials','/v1/assembly-platform/releases'].includes(route.url))
    route.bodyLimit=Math.ceil(maxCandidateArchiveBytes/3)*4+128*1024;
}

function unpack(bytes:Buffer, path:string) {
  return new Promise<void>((done,fail)=>{
    const executable=process.env.MG_ASSEMBLY_PYTHON || (process.platform==='win32'?'python':'python3');
    const child=execFile(executable,['-I',join(__dirname,'unpack.py'),path],{windowsHide:true,timeout:120_000},err=>{
      if(!err) return done();
      if(err.code==='ENOENT') return fail(new ServiceUnavailableException('中台未安装候选包解压所需的 Python 3。'));
      fail(new BadRequestException('候选 ZIP 格式、文件类型或容量不符合约定。'));
    });
    // A malformed archive may cause the reader to close early. The exit status above is authoritative.
    child.stdin?.on('error',()=>undefined);
    child.stdin?.end(bytes);
  });
}

function canonicalBase64(text:string,bytes:Buffer) {
  if (text.length!==4*Math.ceil(bytes.length/3)) return false;
  // Check canonical padding and characters without holding a second full-sized JSON string.
  const chunkBytes=3*64*1024;
  for (let offset=0;offset<bytes.length;offset+=chunkBytes) {
    if (!text.startsWith(bytes.toString('base64',offset,offset+chunkBytes),4*(offset/3))) return false;
  }
  return true;
}

export async function extractCandidateArchive(archiveBase64:string,destination:string,expectedDigest:string) {
  if(typeof archiveBase64!=='string'||!archiveBase64.length||archiveBase64.length>Math.ceil(maxCandidateArchiveBytes/3)*4
    || !/^[a-f0-9]{64}$/.test(expectedDigest)) throw new BadRequestException('请提供候选 ZIP 和有效的封存摘要。');
  const bytes=Buffer.from(archiveBase64,'base64');
  if(bytes.length>maxCandidateArchiveBytes || !canonicalBase64(archiveBase64,bytes)) throw new BadRequestException('候选 ZIP 的 Base64 无效。');
  const stage=await mkdtemp(join(dirname(destination),'.unpack-'));
  try {
    await unpack(bytes,stage);
    let verified;
    try {
      const {config,resources,manifestYaml,buildEnvironment,inputSchema,resultSchema}=await admissionSnapshot(stage,expectedDigest);
      const manifest:unknown=parse(manifestYaml,{maxAliasCount:0});
      if(!Value.Check(AgentManifestSchema,manifest)) throw new Error('无效的智能体声明。');
      const command=manifest.entryCommand?.map(arg=>arg.replaceAll('\\','/'));
      if(manifest.agentId!==config.agentId || manifest.version!==config.version || manifest.displayName!==config.displayName
        || manifest.runtime!==(config.useRuntimeNative && config.acceptanceModel==='package_expectations'?'codex':'native')
        || !isDeepStrictEqual(manifest.capabilities,[{name:config.capability,description:config.description.slice(0,2000),effect:'compose'}])
        || !isDeepStrictEqual(manifest.resources,{skills:config.skills,mcpTools:config.mcpTools,preferredCapabilities:config.capabilities})
        || !isDeepStrictEqual(manifest.protocolFeatures,['capability_calls','verified_files'])
        || command?.length!==2 || !command[0].endsWith('/node_modules/.bin/tsx')
        || !command[1].endsWith('/packages/assembled-agent/src/main.ts')
        || manifest.selfCheckCommand !== [...manifest.entryCommand!,'--self-check'].join(' '))
        throw new Error('声明与封存配置或装配运行入口不一致。');
      verified={config,resources,manifest,buildEnvironment,inputSchema,resultSchema};
    } catch(error) {
      throw new BadRequestException('候选包校验失败：'+(error instanceof Error?error.message:'格式无效'));
    }
    const exists=await lstat(destination).catch((e:NodeJS.ErrnoException)=>{if(e.code!=='ENOENT')throw e;return null;});
    if(exists)throw new Error('候选包暂存目标已存在。');
    await rename(stage,destination);
    return verified;
  } finally { await rm(stage,{recursive:true,force:true}); }
}
