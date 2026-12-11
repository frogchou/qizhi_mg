import { BadRequestException } from '@nestjs/common';
import type { PackageCatalog, ReadyPackageRecord, SelfCheckSpec } from '../catalog/package-catalog.service.js';
import type { NativeProbeSupervisor, ProcessSupervisor, SelfCheckSupervisor, StartedInstance } from '../supervisor/supervisor.js';
import { basename, join, resolve } from 'node:path';
import { verifyCandidate } from '../../../../packages/assembled-agent/src/package.js';

export type StartInstanceRequest = { instanceId: string; agentId: string; version: string; workspacePath: string; environmentFile: string; envelopePath: string; isolatedTaskId?:string; trial?:{candidateId:string;packageDigest:string}; withinTrial?:boolean };

async function assembledCommand(path:string,digest:string|undefined,mode?:string) {
  if(!digest) throw new Error('装配包缺少已核准的摘要。');
  await verifyCandidate(path,digest);
  const root=resolve(__dirname,'../../../..');
  const host=process.env.MG_ASSEMBLY_DOCKER_HOST;
  return [...(host?['/usr/bin/env','MG_ASSEMBLY_DOCKER_HOST='+host]:[]),process.execPath,
    join(root,'node_modules/tsx/dist/cli.mjs'),join(root,'packages/assembled-agent/src/main.ts'),'--package',path,'--digest',digest,...(mode?[mode]:[])];
}

export class ControlService {
  public constructor(private readonly dependencies: { catalog: PackageCatalog; supervisor: ProcessSupervisor; selfCheckCatalog?: { inspectSelfCheck(packagePath: string): Promise<SelfCheckSpec> }; selfCheckSupervisor?: SelfCheckSupervisor; nativeProbeSupervisor?: NativeProbeSupervisor }) {}

  public async probeNative(kind: string) {
    if (kind !== 'runtime' && kind !== 'image') throw new BadRequestException('未知的节点能力。');
    if (!this.dependencies.nativeProbeSupervisor) return {available:false,reason:'节点尚未配置执行账号探测。'};
    return this.dependencies.nativeProbeSupervisor.probeNative(kind);
  }

  public async startInstance(request: StartInstanceRequest): Promise<StartedInstance> {
    let command:string[];
    let packagePath:string|undefined;
    if(request.trial) {
      if (request.isolatedTaskId!==undefined) throw new BadRequestException('飞书工单无法使用需要 Docker 的试跑节点。');
      const {candidateId,packageDigest}=request.trial;
      if(request.agentId!=='mg-assembly-trial'||request.version!=='1.0.0'||!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(candidateId)) throw new Error('试跑候选标识无效。');
      packagePath=join(process.env.MG_ASSEMBLY_ROOT||'/home/middleground/data/assembly','candidates',candidateId);
      command=await assembledCommand(packagePath,packageDigest,'--trial');
    } else {
      const record = await this.dependencies.catalog.find(request.agentId, request.version);
      if (!record || record.status !== 'ready' || request.agentId==='mg-assembly-trial') throw new Error('Only ready agent versions may be started.');
      const assembled=record.packageDigest || (record.packagePath && basename(record.packagePath).startsWith('mg-assembled-'));
      if (assembled && request.isolatedTaskId!==undefined) throw new BadRequestException('此封存能力需要 Docker，当前飞书工单的隔离节点无法运行。');
      packagePath=record.packagePath;
      command=assembled?await assembledCommand(record.packagePath,record.packageDigest,request.withinTrial?'--trial':undefined):record.entryCommand;
    }
    try {
      const started = await this.dependencies.supervisor.start({ instanceId: request.instanceId, workingDirectory: request.workspacePath, environmentFile: request.environmentFile,
        ...(request.isolatedTaskId!==undefined?{isolatedTaskId:request.isolatedTaskId}:{}), packagePath, command });
      this.log('instance_launch_accepted', { instanceId: request.instanceId, agentId: request.agentId, version: request.version, unitName: started.unitName });
      return started;
    } catch (error) {
      this.log('instance_launch_failed', { instanceId: request.instanceId, agentId: request.agentId, version: request.version, message: publicMessage(error) });
      throw error;
    }
  }

  public async syncReadyVersion(record: ReadyPackageRecord): Promise<void> { await this.dependencies.catalog.upsertReady(record); }

  public async revokeVersion(agentId:string,version:string) {
    if(!this.dependencies.catalog.revoke)throw new Error('Catalog does not support revoke');
    await this.dependencies.catalog.revoke(agentId,version);
  }

  public async stopInstance(instanceId: string): Promise<void> {
    await this.dependencies.supervisor.stop(instanceId);
    this.log('instance_stop_requested', { instanceId });
  }

  public async requestSelfCheck(input: { agentId: string; version: string; packagePath: string; packageDigest?:string }): Promise<void> {
    if (!this.dependencies.selfCheckCatalog || !this.dependencies.selfCheckSupervisor) throw new Error('Self-check is not configured.');
    const spec = await this.dependencies.selfCheckCatalog.inspectSelfCheck(input.packagePath);
    if (spec.agentId !== input.agentId || spec.version !== input.version) throw new Error('Self-check manifest identity does not match approved version.');
    if(input.packageDigest||basename(input.packagePath).startsWith('mg-assembled-')) {
      spec.command=await assembledCommand(input.packagePath,input.packageDigest,'--self-check');
      const image=process.env.MG_ASSEMBLY_IMAGE;
      if(!image||!/^sha256:[a-f0-9]{64}$/.test(image)) throw new Error('节点未配置测试通过的运行镜像。');
      spec.command=['/usr/bin/env','MG_ASSEMBLY_IMAGE='+image,...spec.command];
    }
    await this.dependencies.selfCheckSupervisor.selfCheck(spec);
  }

  private log(event: string, detail: Record<string, unknown>): void {
    console.info(JSON.stringify({ timestamp: new Date().toISOString(), level: 'info', component: 'node_manager', event, detail }));
  }
}

function publicMessage(error: unknown): string { return (error instanceof Error ? error.message : 'unknown error').replace(/\s+/g, ' ').slice(0, 500); }
