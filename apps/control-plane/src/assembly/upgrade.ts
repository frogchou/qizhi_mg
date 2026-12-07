import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { checkedConfig, checkedPackageResources, readSnapshot, sourceFiles } from '../../../../packages/assembled-agent/src/package.js';
import { resourceToken } from '../../../../packages/codex-runtime/src/assembly-resources.js';
import { newer } from '../registry/managed-release.js';
import { nextReleaseVersion } from '../registry/next-release-version.js';
import { normalizeDraft, record, required, requireAssemblyVersion, type DraftConfig } from './rules.js';

type Identity = Pick<DraftConfig,'agentId'|'version'>;
type Lineage = Identity & {candidateId:string;runId:string;packageDigest:string};
type Release = Lineage & {packagePath:string;description:string|null};
type History = {version:string;assembled:boolean}[];

export async function releaseHistory(db:EntityManager, agentId:string):Promise<History> {
  if (!agentId) return [];
  return db.query<History>(`SELECT v.version,r.candidate_id IS NOT NULL AS assembled
    FROM agent_versions v LEFT JOIN assembly_releases r ON r.agent_id=v.agent_id AND r.version=v.version WHERE v.agent_id=$1
    UNION SELECT version,true FROM assembly_releases WHERE agent_id=$1`,[agentId]);
}

function assertTarget(config:Identity, base:Identity|null, history:History, checkVersion:boolean) {
  if (base && base.agentId!==config.agentId) throw new BadRequestException('升级必须保留来源版本的智能体标识。');
  if (history.some(entry=>!entry.assembled)) throw new ConflictException('该标识属于已安装的智能体，请从对应的已安装版本发起升级。');
  if (checkVersion) {
    requireAssemblyVersion(config.version);
    if (history.some(entry=>!newer(config.version,entry.version))) {
      const next=nextReleaseVersion(history.map(entry=>entry.version),999_999_999);
      throw new ConflictException({statusCode:409,code:'assembly_version_too_low',nextVersion:next,
        message:'目标版本必须高于该智能体的所有历史和待登记版本，建议使用 '+next+'。'});
    }
  }
}

export async function checkAssemblyTarget(db:EntityManager, config:Identity, base:Identity|null, checkVersion=!!base) {
  assertTarget(config,base,await releaseHistory(db,base?.agentId??config.agentId),checkVersion);
}

export function matchesRelease(input:unknown, saved:(Identity & Partial<Lineage>)|null) {
  if (input===null || !saved) return input===null && !saved;
  const ref=record(input);
  if (ref.agentId!==saved.agentId || ref.version!==saved.version) return false;
  return (['candidateId','runId','packageDigest'] as const).every(key=>ref[key]===undefined || ref[key]===saved[key]);
}

export async function publishedAssembly(db:EntityManager,input:unknown):Promise<Release> {
  const ref=record(input),agentId=required(ref.agentId,'智能体标识',100),version=required(ref.version,'版本',60);
  const [release]=await db.query<Release[]>(`SELECT r.agent_id AS "agentId",r.version,r.candidate_id AS "candidateId",
    r.run_id AS "runId",r.package_digest AS "packageDigest",r.package_path AS "packagePath",
    coalesce(op.snapshot->>'description',CASE WHEN d.revision=c.revision THEN d.description END) AS description
    FROM assembly_releases r JOIN assembly_candidates c ON c.id=r.candidate_id AND c.package_digest=r.package_digest
    JOIN assembly_runs run ON run.id=r.run_id AND run.candidate_id=c.id AND run.package_digest=r.package_digest
    JOIN assembly_drafts d ON d.id=c.draft_id
    LEFT JOIN assembly_operations op ON op.id=c.id AND op.draft_id=c.draft_id AND op.revision=c.revision AND op.kind='generate'
    WHERE r.agent_id=$1 AND r.version=$2 AND r.state='registered'`,[agentId,version]);
  if (!release) throw new ConflictException('该版本没有已登记的装配源码与试跑记录。');
  if (!matchesRelease({...ref,agentId,version},release)) throw new ConflictException('该版本的发布记录与草稿保存的来源不一致。');
  return release;
}

export async function upgradeDraft(db:EntityManager, input:unknown, edits:unknown) {
  const {packagePath,description,...baseRelease}=await publishedAssembly(db,input);
  const history=await releaseHistory(db,baseRelease.agentId);
  const version=nextReleaseVersion(history.map(item=>item.version),999_999_999);
  let config:DraftConfig;
  try {
    const files=await readSnapshot(packagePath,baseRelease.packageDigest);
    const original=record(JSON.parse(files.get('assembly.json')!.toString('utf8')));
    if (original.agentId!==baseRelease.agentId || original.version!==baseRelease.version) throw new Error();
    config=checkedConfig(normalizeDraft({...original,version}));
    const locks=checkedPackageResources(config,JSON.parse(files.get('resources.lock.json')!.toString('utf8')));
    // Older sealed packages allowed bare resource IDs. Editing must keep the versions those packages actually used.
    for (const key of ['skills','mcpTools'] as const) {
      config[key]=config[key].map(token=>resourceToken(locks[key].find(pin=>pin.id===token || resourceToken(pin)===token)!));
    }
  } catch {
    throw new ConflictException('无法核验所选版本的装配源码和资源，请检查该版本的封存包。');
  }
  const draft=normalizeDraft({...config,useRuntimeNative:config.useRuntimeNative??true,...(edits===undefined?{}:record(edits))});
  assertTarget(draft,baseRelease,history,true);
  return {baseRelease,config:draft,description:description??config.description};
}

/** A registered publication remains available when the intermediate generation cache is no longer retained. */
export async function candidateSource(db:EntityManager,id:string,expectedDigest?:string) {
  const [archive]=await db.query<{path:string;digest:string;published:string|null}[]>(`SELECT coalesce(r.package_path,c.package_path) AS path,
    c.package_digest AS digest,r.package_digest AS published FROM assembly_candidates c
    LEFT JOIN assembly_releases r ON r.candidate_id=c.id AND r.state='registered' WHERE c.id=$1`,[id]);
  if (!archive) throw new NotFoundException('未找到此次生成的封存源码。');
  if ((expectedDigest && archive.digest!==expectedDigest) || (archive.published && archive.published!==archive.digest))
    throw new ConflictException('封存源码的摘要与生成或发布记录不一致。');
  return sourceFiles(archive.path,archive.digest);
}
