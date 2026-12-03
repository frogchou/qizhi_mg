import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { DataSource } from 'typeorm';
import { compatibleEnvironment, readSnapshot, verifyCandidate } from '../../../../packages/assembled-agent/src/package.js';
import { AssemblyService } from '../assembly/assembly.service.js';
import { lockedRow } from '../assembly/resources.broker.js';
import { AssemblyResourcesService } from '../assembly/resources.service.js';
import { checkAssemblyTarget } from '../assembly/upgrade.js';
import { assertSupportedCapabilitySchemas } from '../planning/capability-schema.js';
import { lockedIdentity, registryAudit } from '../registry/agent-retirement.js';
import { registerPending } from '../registry/pending-version.js';
import { CONTROL_PLANE_DATA_SOURCE } from '../registry/registry.service.js';
import { TASK_RUNTIME_CONFIG, type TaskRuntimeConfig } from '../tasks/tasks.service.js';
import { extractCandidateArchive } from './archive.js';
import { checkPlatformPackageResources } from './package-resources.js';
import { releaseEvidence } from './release-submission.js';

type ReleaseStatus = {agentId:string;version:string;packageDigest:string;status:string};
const releaseView = `SELECT r.agent_id AS "agentId",r.version,r.package_digest AS "packageDigest",v.status
  FROM assembly_releases r JOIN agent_versions v ON v.agent_id=r.agent_id AND v.version=r.version
  WHERE r.agent_id=$1 AND r.version=$2`;
const externalReleaseView=releaseView+' AND r.run_id IS NULL';

function identity(agentId:unknown,version:unknown) {
  if (typeof agentId !== 'string' || agentId.length>96 || !/^(?!mg-)[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(agentId) ||
      typeof version !== 'string' || !/^(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2}$/.test(version)) {
    throw new BadRequestException('无效的智能体标识或装配版本。');
  }
  return {agentId,version};
}

async function installVerifiedDirectory(stage:string,target:string,digest:string) {
  const exists=await lstat(target).catch((e:NodeJS.ErrnoException)=>{if(e.code!=='ENOENT')throw e;});
  // The identity lock serializes promotions. A previous crash between rename and COMMIT can leave an exact orphan.
  if (exists) {
    try {await verifyCandidate(target,digest);} catch {throw new ConflictException('目标安装目录含有不同的封存内容。');}
  } else await rename(stage,target);
}

@Injectable()
export class PlatformReleases {
  private readonly root:string;
  constructor(@Inject(CONTROL_PLANE_DATA_SOURCE) private readonly db:DataSource,
    @Inject(AssemblyResourcesService) private readonly resources:AssemblyResourcesService,
    @Inject(AssemblyService) private readonly assemblies:AssemblyService,
    @Inject(TASK_RUNTIME_CONFIG) config:TaskRuntimeConfig) {
    this.root=resolve(config.agentPackageRoot ?? join(process.cwd(),'agents'));
  }

  async status(agentId:string,version:string):Promise<ReleaseStatus> {
    identity(agentId,version);
    const [row]=await this.db.query<ReleaseStatus[]>(releaseView+" AND r.package_digest=v.manifest->>'packageDigest'",[agentId,version]);
    if (!row) throw new NotFoundException('未找到此智能体版本的封存发布记录。');
    return row;
  }

  async install(input:unknown):Promise<ReleaseStatus> {
    if (!input || typeof input!=='object' || Array.isArray(input) ||
      Object.keys(input).some(k=>!['agentId','version','packageDigest','archiveBase64','receipt','submission'].includes(k))) {
      throw new BadRequestException('发布请求格式无效。');
    }
    const body=input as Record<string,unknown>;
    const ref=identity(body.agentId,body.version), digest=body.packageDigest, archive=body.archiveBase64;
    if (typeof digest!=='string' || !/^[a-f0-9]{64}$/.test(digest) || typeof archive!=='string' || !archive.length) {
      throw new BadRequestException('发布需要封存摘要和归档文件。');
    }
    const evidence=releaseEvidence(body,{...ref,packageDigest:digest});
    await mkdir(this.root,{recursive:true});
    const temporary=await mkdtemp(join(this.root,'.platform-import-'));
    const stage=join(temporary,'package'), target=join(this.root,'mg-assembled-external-'+digest);
    try {
      const bundle=await extractCandidateArchive(archive,stage,digest);
      if(bundle.config.agentId!==ref.agentId || bundle.config.version!==ref.version) throw new BadRequestException('封存包身份与发布请求不一致。');
      const files=await readSnapshot(stage,digest);
      const inputSchema=JSON.parse(files.get('schemas/input.schema.json')!.toString('utf8'));
      const resultSchema=JSON.parse(files.get('schemas/result.schema.json')!.toString('utf8'));
      assertSupportedCapabilitySchemas(inputSchema,resultSchema);
      const known=await this.db.query<ReleaseStatus[]>(externalReleaseView,[ref.agentId,ref.version]);
      if(!known.length) await checkPlatformPackageResources(bundle,this.resources,this.assemblies);
      return await this.db.transaction(async manager=>{
        await manager.query('SELECT pg_advisory_xact_lock(hashtextextended($1,914))',[ref.agentId]);
        await manager.query(`INSERT INTO agents(id,display_name) VALUES($1,$2) ON CONFLICT(id) DO NOTHING`,[ref.agentId,bundle.config.displayName]);
        const agent=await lockedIdentity(manager,ref.agentId);
        if(agent.lifecycle!=='active') throw new ConflictException('智能体已删除或正在退役，无法接收外部发布。');
        const [existing]=await manager.query<ReleaseStatus[]>(externalReleaseView+' FOR UPDATE OF v',[ref.agentId,ref.version]);
        if(existing){
          if(existing.packageDigest!==digest || ['deleted','deleting'].includes(existing.status)) throw new ConflictException('该版本已退役或绑定其他快照。');
          try {await verifyCandidate(target,digest);} catch {throw new ConflictException('已安装的文件与此版本的封存摘要不符。');}
          return existing;
        }
        await checkAssemblyTarget(manager,ref,null,true);
        if(!compatibleEnvironment(bundle.buildEnvironment)) throw new ConflictException('生产实例与测试包的运行环境不兼容。');
        for(const skill of bundle.resources.skills) await lockedRow(manager,'skill',skill,true);
        for(const tool of bundle.resources.mcpTools) await lockedRow(manager,'mcp',tool,true);
        await installVerifiedDirectory(stage,target,digest);
        const draftId=randomUUID(), candidateId=randomUUID();
        await manager.query('INSERT INTO assembly_drafts(id,description,config,external_package_digest) VALUES($1,$2,$3,$4)',
          [draftId,bundle.config.description,bundle.config,digest]);
        await manager.query(`INSERT INTO assembly_candidates(id,draft_id,revision,config,package_path,package_digest,resource_lock,build_environment)
          VALUES($1,$2,1,$3,$4,$5,$6,$7)`,[candidateId,draftId,bundle.config,target,digest,bundle.resources,bundle.buildEnvironment]);
        await manager.query(`INSERT INTO assembly_releases(agent_id,version,candidate_id,package_digest,package_path,state,request_key,external_trial_receipt,external_manual_submission)
          VALUES($1,$2,$3,$4,$5,'registered',$4,$6,$7)`,[ref.agentId,ref.version,candidateId,digest,target,evidence.receipt,evidence.manual]);
        const snapshot={...bundle.manifest,packagePath:target,packageDigest:digest,inputSchema,resultSchema};
        await registerPending(manager,'assembly-platform',snapshot);
        await registryAudit(manager,'assembly-platform','assembly.external_release_received',{...ref,packageDigest:digest,candidateId,submissionMode:evidence.mode});
        return {...ref,packageDigest:digest,status:'pending_review'};
      });
    } finally {await rm(temporary,{recursive:true,force:true});}
  }
}
