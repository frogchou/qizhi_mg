import { ConflictException } from '@nestjs/common';
import { lstat } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { EntityManager } from 'typeorm';
import { parse } from 'yaml';
import { readSnapshot, verifyCandidate } from '../../../../packages/assembled-agent/src/package.js';
import { registryAudit } from './agent-retirement.js';
import { checkInstalledPublication } from './installed-publication.js';
import type { NodeManagerClient } from './registry.service.js';

type Identity={agentId:string;version:string};
type Release=Identity & {packagePath:string;packageDigest:string};
type Origin = 'assembly' | 'package';
export class PublicationMismatch extends ConflictException {
  constructor(origin: Origin = 'assembly') {super({code:`${origin}_digest_mismatch`,message:origin === 'assembly'
    ? '装配包与发布时封存的内容不一致，请保存新的候选并重新试跑。' : '升级包与登记的版本、目录或文件摘要不一致。'});}
}

async function quarantine(db:EntityManager,nodes:NodeManagerClient,target:Identity,packageDigest?:string,origin: Origin = 'assembly') {
  const {agentId,version}=target;
  const mismatch = `agent.${origin}_digest_mismatch`;
  const changed=await db.transaction(async tx=>{
    const [,count]=await tx.query(`UPDATE agent_versions SET status='self_check_failed'
      WHERE agent_id=$1 AND version=$2 AND (status IN ('pending_review','ready','self_checking','offline') OR
        (status='self_check_failed' AND (SELECT action FROM audit_events WHERE action IN ($3,'agent.self_check_finished')
          AND payload->>'agentId'=$1 AND payload->>'version'=$2 ORDER BY id DESC LIMIT 1) IS DISTINCT FROM $3))`,
      [agentId,version,mismatch]);
    if(count) {
      await registryAudit(tx,'system',mismatch,{agentId,version,packageDigest});
      await registryAudit(tx,'system',`agent.${origin}_revoke_retry_required`,{agentId,version});
    }
    return count;
  });
  if(changed)await revokeQuarantined(db,nodes,target,origin);
}

async function revokeQuarantined(db:EntityManager,nodes:NodeManagerClient,id:Identity,origin: Origin) {
  if(!nodes.revokeVersion)return;
  const revoke=nodes.revokeVersion.bind(nodes);
  await db.transaction(async tx=>{
    const [row]=await tx.query("SELECT id FROM agent_versions WHERE agent_id=$1 AND version=$2 AND status='self_check_failed' FOR UPDATE",[id.agentId,id.version]);
    if(!row)return;
    try {await revoke(id.agentId,id.version);}
    catch {return;}
    await registryAudit(tx,'system',`agent.${origin}_revoked`,id);
  });
}
export async function recoverQuarantinedLaunches(db:EntityManager,nodes:NodeManagerClient) {
  const pending=await db.query<Array<Identity & {installed:boolean}>>(`SELECT v.agent_id AS "agentId",v.version,(v.manifest ? 'installedUpgrade' OR v.manifest ? 'installedSourceDigest') AS installed FROM agent_versions v
    WHERE v.status='self_check_failed' AND (SELECT ev.action FROM audit_events ev WHERE ev.payload->>'agentId'=v.agent_id
      AND ev.payload->>'version'=v.version AND ev.action IN ('agent.assembly_revoke_retry_required','agent.assembly_revoked','agent.package_revoke_retry_required','agent.package_revoked','agent.self_check_finished')
      ORDER BY ev.id DESC LIMIT 1) IN ('agent.assembly_revoke_retry_required','agent.package_revoke_retry_required')`);
  for(const {agentId,version,installed} of pending)await revokeQuarantined(db,nodes,{agentId,version},installed ? 'package' : 'assembly');
}

/** The release table is the authority even if the package manifest, directory name or persisted launch record was replaced. */
export async function verifiedPublication(db:EntityManager,nodes:NodeManagerClient,path:string,expected?:Identity,reviewed=false,snapshot?:Record<string,unknown>):Promise<string|undefined> {
  const canonical=resolve(path);
  const rows=await db.query<Release[]>(`SELECT agent_id AS "agentId",version,package_path AS "packagePath",package_digest AS "packageDigest"
    FROM assembly_releases WHERE package_path=$1 OR (agent_id=$2 AND version=$3)`,[canonical,expected?.agentId ?? null,expected?.version ?? null]);
  if(!rows.length) {
    const [candidate]=await db.query('SELECT id FROM assembly_candidates WHERE package_path=$1',[canonical]);
    // Also recognize a copied snapshot even when the administrator uses the native discover endpoint or renames its directory.
    const markers=await Promise.all(['seal.json','resources.lock.json','assembly.json'].map(async name=>{
      try {return (await lstat(join(canonical,name))).isFile();}
      catch(error) {if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;return false;}
    }));
    if(snapshot?.packageDigest || basename(canonical).startsWith('mg-assembled-') || candidate || markers.every(Boolean)) {
      if(reviewed && expected)await quarantine(db,nodes,expected);
      throw new PublicationMismatch();
    }
    const installed = await checkInstalledPublication(db,canonical,expected,reviewed,snapshot);
    if(installed && !installed.valid) {
      if(installed.damaged) await quarantine(db,nodes,installed.damaged,undefined,'package');
      throw new PublicationMismatch('package');
    }
    return;
  }
  const atPath=rows.find(row=>row.packagePath===canonical);
  if(rows.length===1 && atPath && (!expected || (atPath.agentId===expected.agentId && atPath.version===expected.version))) {
    try {
      if(snapshot) {
        // Compare the exact parsed declaration used by the registry to the buffers whose digest passed.
        const files=await readSnapshot(canonical,atPath.packageDigest);
        const {packagePath:_path,packageDigest,inputSchema,resultSchema,...manifest}=snapshot;
        if ((packageDigest!==undefined && packageDigest!==atPath.packageDigest) ||
            !isDeepStrictEqual(parse(files.get('agent.yaml')!.toString('utf8')),manifest) ||
            !isDeepStrictEqual(JSON.parse(files.get('schemas/input.schema.json')!.toString('utf8')),inputSchema) ||
            !isDeepStrictEqual(JSON.parse(files.get('schemas/result.schema.json')!.toString('utf8')),resultSchema))
          throw new Error('登记声明与封存文件不一致。');
      } else await verifyCandidate(canonical,atPath.packageDigest);
      return atPath.packageDigest;
    }
    catch { /* Quarantine the recorded identity below, including malformed declarations. */ }
  }
  const damaged=atPath ?? (reviewed ? rows[0] : undefined);
  // A separate manual directory claiming a published identity must never quarantine the authentic release.
  if(damaged)await quarantine(db,nodes,damaged,damaged.packageDigest);
  throw new PublicationMismatch();
}
