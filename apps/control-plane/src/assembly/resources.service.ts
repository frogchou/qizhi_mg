import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { Value } from '@sinclair/typebox/value';
import { dirname, join, resolve } from 'node:path';
import type { DataSource } from 'typeorm';
import type { ResourceReferences } from '../../../../packages/assembled-agent/src/types.js';
import {
  inspectAssemblyProvider, readSkillBundle, resourceToken, type AssemblyProviders, type AssemblyResourceLock, type PinnedResources,
} from '../../../../packages/codex-runtime/src/assembly-resources.js';
import { publicOption } from '../../../../packages/codex-runtime/src/writing-resources.js';
import { registryAudit } from '../registry/agent-retirement.js';
import { CONTROL_PLANE_DATA_SOURCE } from '../registry/registry.service.js';
import { TASK_RUNTIME_CONFIG, type TaskRuntimeConfig } from '../tasks/tasks.service.js';
import { TaskWorkspaceService } from '../tasks/task-workspace.service.js';
import { dispatchTool, leaseScope, lockedRow, parseInvocation, parseLease, type BrokerInvocation } from './resources.broker.js';
import { addVersion, catalog, checkState, parseResource, prepareRow, publicResource, rawSelection, seedResources, type ResourceRow } from './resources.catalog.js';

// Public documentation for the existing adapter. This is outside the registered definition and its digest.
const countSchema={type:'integer',minimum:0};
const measurementResult={encoding:'json-text',path:['content',0,'text'],schema:{type:'object',additionalProperties:false,
  required:['words','nonWhitespaceCharacters','paragraphs'],properties:{words:countSchema,nonWhitespaceCharacters:countSchema,paragraphs:countSchema}}};

@Injectable()
export class AssemblyResourcesService {
  private readonly root:string;
  private readonly workspaces:TaskWorkspaceService;
  constructor(@Inject(CONTROL_PLANE_DATA_SOURCE) private readonly db:DataSource,@Inject(TASK_RUNTIME_CONFIG) config:TaskRuntimeConfig) {
    this.root=resolve(process.env.MG_ASSEMBLY_RESOURCE_ROOT || join(dirname(config.workspaceRoot),'assembly-resources'));
    this.workspaces=new TaskWorkspaceService({root:config.workspaceRoot, db});
  }
  private async inventory() {
    const installed=await catalog();
    const providers=await seedResources(this.db.manager,this.root,installed);
    return {providers,installed};
  }
  async list() {
    let providers:Awaited<ReturnType<typeof seedResources>>=[],providerError:string|undefined;
    try {({providers}=await this.inventory());}
    catch(error) {
      if(!(error instanceof ServiceUnavailableException))throw error;
      providerError=error.message;
    }
    const rows=await this.db.query<ResourceRow[]>('SELECT * FROM assembly_resource_versions ORDER BY kind,id,created_at DESC,version DESC');
    const uses=await this.db.query<{kind:string;token:string;agentId:string;version:string}[]>(`
      SELECT DISTINCT part.kind,pin->>'id' || '@' || (pin->>'version') AS token,r.agent_id AS "agentId",r.version
      FROM assembly_releases r JOIN assembly_candidates c ON c.id=r.candidate_id
      CROSS JOIN LATERAL (VALUES ('skill',c.resource_lock->'skills'),('mcp',c.resource_lock->'mcpTools')) part(kind,entries)
      CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(part.entries)='array' THEN part.entries ELSE '[]'::jsonb END) AS pin
      ORDER BY 1,2,3,4`);
    const byResource=new Map<string,{agentId:string;version:string}[]>();
    for (const use of uses) {
      const key=use.kind+'/'+use.token, references=byResource.get(key) ?? [];
      references.push({agentId:use.agentId,version:use.version});
      byResource.set(key,references);
    }
    const items=rows.map(row=>({...publicResource(row),usedBy:byResource.get(row.kind+'/'+resourceToken(row)) ?? []}));
    return {items,...(providerError && {providerError}),providers:providers.map(p=>{
      const bound=rows.find(row=>row.definition.provider?.id===p.id)?.definition.provider;
      return {...p,...(bound && {inputSchema:bound.inputSchema,outputSchema:bound.outputSchema})};
    })};
  }
  async options() {
    const {items}=await this.list();
    const active=items.filter(r=>r.state==='active').map(r=>({...publicOption(r),id:r.token,kind:r.kind,version:r.version,
      ...(r.kind==='skill' && {fileCount:r.fileCount}),
      ...(r.effect && {effect:r.effect}),...(r.destination && {destination:r.destination})}));
    return {skills:active.filter(r=>r.kind==='skill'),mcpTools:active.filter(r=>r.kind==='mcp')};
  }
  async directory(kind:'skill'|'mcp') {
    const rows=await this.db.query<ResourceRow[]>('SELECT * FROM assembly_resource_versions WHERE kind=$1 ORDER BY id,version',[kind]);
    const installed=kind==='mcp' ? await catalog().catch(()=>undefined) : undefined;
    const items=[];
    for (const row of rows) {
      const resource=publicResource(row);
      let available=row.state==='active';
      let resultContract:typeof measurementResult|undefined;
      if (available) {
        try {
          if (kind==='skill') await readSkillBundle(this.root,{digest:row.digest,...row.definition});
          else {
            if (!row.definition.provider) available=false;
            for (const binding of [row.definition.provider,row.definition.simulation]) {
              if (!binding) continue;
              const current=installed?.providers.get(binding.id);
              if (!current || (await inspectAssemblyProvider(current)).digest!==binding.digest) available=false;
              else if (binding===row.definition.provider && current.transport==='measure_text') resultContract=measurementResult;
            }
          }
        } catch {available=false;}
      }
      items.push({id:resource.token,token:resource.token,resourceId:row.id,kind,name:row.label,label:row.label,
        description:row.description,version:row.version,state:row.state,available,digest:row.digest,
        ...(kind==='skill'?{fileCount:resource.fileCount}:{
          toolId:resource.toolId,effect:resource.effect,inputSchema:resource.inputSchema,
          outputSchema:resource.outputSchema,simulationToolId:resource.simulationToolId,...(available && resultContract && {resultContract})})});
    }
    return {items};
  }
  async register(body:unknown) {
    const input=parseResource(body), {installed}=await this.inventory();
    const row=await prepareRow(input,this.root,installed);
    return publicResource(await this.db.transaction(tx=>addVersion(tx,row)));
  }
  async detail(kind:string,id:string,version:string) {
    checkState(kind,id,version,'active');
    const [row]=await this.db.query<ResourceRow[]>('SELECT * FROM assembly_resource_versions WHERE kind=$1 AND id=$2 AND version=$3',[kind,id,version]);
    if(!row)throw new NotFoundException('未找到此资源版本。');
    return {...publicResource(row),...(kind==='skill' && await readSkillBundle(this.root,{digest:row.digest,...row.definition}))};
  }
  async setState(kind:string,id:string,version:string,input:unknown) {
    if (!input || typeof input!=='object' || !('state' in input) || Object.keys(input).length!==1)
      throw new BadRequestException('请指定一个资源状态。');
    const {state}=input;
    checkState(kind,id,version,state);
    return this.db.transaction(async tx=>{
      const [row]=await tx.query<ResourceRow[]>('SELECT * FROM assembly_resource_versions WHERE kind=$1 AND id=$2 AND version=$3 FOR UPDATE',[kind,id,version]);
      if(!row)throw new NotFoundException('未找到此资源版本。');
      if(row.state!==state) {
        await tx.query('UPDATE assembly_resource_versions SET state=$4 WHERE kind=$1 AND id=$2 AND version=$3',[kind,id,version,state]);
        await registryAudit(tx,'admin','assembly.resource_state_changed',{kind,id,version,previous:row.state,state});
      }
      return publicResource({...row,state});
    });
  }
  async lock(config:{skills:readonly string[];mcpTools:readonly string[]},pins?:Pick<ResourceReferences,'skills'|'mcpTools'>,selecting=true):Promise<AssemblyResourceLock> {
    if(!Value.Check(rawSelection,config))throw new BadRequestException('请选择精确的资源标识和版本，每类最多 16 项且不能重复。');
    if(!config.skills.length && !config.mcpTools.length)return {skills:[],mcpTools:[]};
    let installed:AssemblyProviders|undefined;
    try {installed=pins ? await catalog() : (await this.inventory()).installed;}
    catch(error) {if(config.mcpTools.length || !(error instanceof ServiceUnavailableException))throw error;}
    return this.db.transaction(async tx=>{
      const result:AssemblyResourceLock={skills:[],mcpTools:[]};
      for(const kind of ['skill','mcp'] as const) {
        for(const token of kind==='skill'?config.skills:config.mcpTools) {
          const [id,version]=token.split('@');
          const pin=(kind==='skill'?pins?.skills:pins?.mcpTools)?.find(p=>p.id===id && p.version===version);
          const row=await lockedRow(tx,kind,{id,version,digest:pin?.digest},selecting);
          if(kind==='skill') {
            const {content,files}=await readSkillBundle(this.root,{digest:row.digest,...row.definition});
            result.skills.push({id,version,digest:row.digest,content,...(files.length && {files})});
          } else {
            const {provider,simulation}=row.definition;
            if(!provider)throw new ConflictException('此工具缺少版本绑定。');
            for(const binding of simulation?[provider,simulation]:[provider]) {
              const current=installed?.providers.get(binding.id);
              if(!current)throw new ConflictException('已安装的 MCP 工具不再可用。');
              try { if ((await inspectAssemblyProvider(current)).digest!==binding.digest)throw new Error(); }
              catch { throw new ConflictException('MCP 绑定与登记版本不符，请校验并登记新版本。'); }
            }
            result.mcpTools.push({
              id, version, digest:row.digest, toolId:provider.id, effect:provider.effect,
              description:row.description, inputSchema:provider.inputSchema,
              ...(provider.outputSchema && {outputSchema:provider.outputSchema}),
              ...(provider.destination && {destination:provider.destination}),
              ...(simulation && {simulationToolId:simulation.id}),
            });
          }
        }
      }
      if(result.skills.reduce((total,s)=>total+Buffer.byteLength(s.content),0)>192*1024)throw new BadRequestException('已选技能正文总量超过 192 KiB。');
      return result;
    });
  }
  async assertEnabled(lock:PinnedResources):Promise<void> {
    await this.db.transaction(async tx=>{
      for(const skill of lock.skills)await lockedRow(tx,'skill',skill);
      for(const tool of lock.mcpTools)await lockedRow(tx,'mcp',tool);
    });
  }
  resolvePins(pins:Pick<ResourceReferences,'skills'|'mcpTools'>,selecting=false) {
    return this.lock({skills:pins.skills.map(resourceToken),mcpTools:pins.mcpTools.map(resourceToken)},pins,selecting);
  }
  async resolveInstance(instanceId:string,body:unknown) {
    const scope=await leaseScope(this.db.manager,{instanceId,...parseLease(body)});
    return this.resolvePins({skills:[...scope.lock.skills],mcpTools:[...scope.lock.mcpTools]});
  }
  async invoke(op:BrokerInvocation) {
    try {return await dispatchTool(this.db,op,this.workspaces);}
    catch(error) {
      if(error instanceof ForbiddenException || error instanceof ConflictException || error instanceof BadRequestException)
        await registryAudit(this.db.manager,'assembly-broker','assembly.tool_declined',{taskId:op.taskId,callerId:op.callerId,
          requestKey:op.requestKey,resource:op.token,reason:error.message});
      throw error;
    }
  }
  async checkInstance(instanceId:string,body:unknown) {
    const lease=parseLease(body);
    const scope=await leaseScope(this.db.manager,{instanceId,...lease});
    await this.assertEnabled(scope.lock);
    return {ok:true};
  }
  async invokeInstance(instanceId:string,body:unknown) {
    const {leaseToken,packageDigest,token,input,requestKey}=parseInvocation(body);
    const scope=await leaseScope(this.db.manager,{instanceId,leaseToken,packageDigest});
    return this.invoke({...scope,token,input,requestKey});
  }
}
