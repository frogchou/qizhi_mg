import { BadGatewayException, BadRequestException, ConflictException, ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import { Type, type Static } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import type { DataSource, EntityManager } from 'typeorm';
import {
  openAssemblyProvider, resourceToken, stableJson, type McpEffect, type PinnedResources, type ProviderDefinition,
} from '../../../../packages/codex-runtime/src/assembly-resources.js';
import { digest } from '../../../../packages/codex-runtime/src/writing-resources.js';
import type { OpenMcpTool } from '../../../../packages/codex-runtime/src/writing-mcp.js';
import { registryAudit } from '../registry/agent-retirement.js';
import { trialAgent, trialCapability, trialVersion } from './rules.js';
import { catalog, toolVersionDigest, type ResourceRow } from './resources.catalog.js';
import { validateToolData } from './resources.validation.js';
import { TaskWorkspaceService } from '../tasks/task-workspace.service.js';
import { quoteImage } from './quote-preview-files.js';
import { buildQuotePreview, confirmationWord, quotePayload, quoteToolId, readQuoteCredential, sendConfirmedQuote, type QuotePreview } from './quote-publication.js';

type Lease={instanceId:string;leaseToken:string;packageDigest:string};
type Scope={taskId:string;callerId:string;lock:PinnedResources;trial:boolean;lease?:Lease};
const leaseProps={leaseToken:Type.String({minLength:24,maxLength:512}),packageDigest:Type.String({pattern:'^[a-f0-9]{64}$'})};
const callProps={token:Type.String({minLength:3,maxLength:129}),input:Type.Record(Type.String(),Type.Unknown()),
  requestKey:Type.String({pattern:'^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'})};
const leaseSchema=Type.Object(leaseProps,{additionalProperties:false});
const invocationSchema=Type.Object({...leaseProps,...callProps},{additionalProperties:false});
type Invocation=Static<typeof invocationSchema>;
type Call=Pick<Invocation,'token'|'input'|'requestKey'>;
export type BrokerInvocation=Scope & Call;
export type ToolReceipt={resource:string;effect:McpEffect;mode:'real'|'simulated'|'unverified';provider?:string;result?:unknown;reason?:string;
  confirmation?:{title:string;question:string}};
export function parseLease(input:unknown) {
  if (!Value.Check(leaseSchema,input)) throw new BadRequestException('请求需要有效的执行租约和包摘要。');
  return input;
}
export function parseInvocation(input:unknown) {
  if (!Value.Check(invocationSchema,input) || Buffer.byteLength(JSON.stringify(input.input))>256*1024)
    throw new BadRequestException('工具请求的格式、请求编号或参数大小无效。');
  return input;
}

/** No execution identity, grant, candidate, trial flag or lock originates from the worker. */
export async function leaseScope(db:EntityManager, lease:Lease, fenceAttempt=false):Promise<Scope> {
  const [scope]=await db.query<Scope[]>(`SELECT t.id AS "taskId",n.id AS "callerId",run.id IS NOT NULL AS trial,c.resource_lock AS lock
    FROM task_attempts a JOIN task_nodes n ON n.id=a.task_node_id JOIN task_plans p ON p.id=n.plan_id JOIN tasks t ON t.id=p.task_id
    LEFT JOIN assembly_runs run ON run.task_id=t.id
    LEFT JOIN assembly_releases rel ON rel.agent_id=n.agent_id AND rel.version=n.agent_version AND rel.state='registered'
    JOIN assembly_candidates c ON (CASE WHEN n.agent_id=$4 THEN
      n.agent_version=$5 AND n.capability=$6 AND n.node_key='candidate' AND run.candidate_id=c.id AND run.package_digest=c.package_digest
      ELSE rel.candidate_id=c.id AND rel.package_digest=c.package_digest END)
    WHERE a.instance_id=$1 AND a.lease_token=$2 AND a.lease_expires_at>clock_timestamp() AND a.state='leased'
      AND t.state IN ('planned','running','awaiting_user_input') AND n.state IN ('leasing','running')
      AND (t.current_plan_version IS NULL OR t.current_plan_version=p.version) AND c.package_digest=$3
      ${fenceAttempt ? 'FOR SHARE OF a' : ''}`,
    [lease.instanceId,lease.leaseToken,lease.packageDigest,trialAgent,trialVersion,trialCapability]);
  if(!scope) throw new ForbiddenException('当前实例未持有与此包匹配的有效租约。');
  return {...scope,lease};
}
export async function lockedRow(db:EntityManager,kind:'skill'|'mcp',pin:{id:string;version:string;digest?:string},selecting=false) {
  const [row]=await db.query<ResourceRow[]>('SELECT * FROM assembly_resource_versions WHERE kind=$1 AND id=$2 AND version=$3 FOR SHARE',[kind,pin.id,pin.version]);
  if (!row || (pin.digest && row.digest!==pin.digest)) throw new ConflictException('找不到匹配登记摘要的资源版本：'+kind+'/'+resourceToken(pin));
  if(row.kind==='mcp' && toolVersionDigest(row.id,row.version,row.definition)!==row.digest)
    throw new ConflictException('工具登记内容与版本摘要不符。');
  if (row.state==='disabled') throw new ConflictException('资源已紧急停用：'+kind+'/'+resourceToken(pin));
  if (selecting && row.state!=='active') throw new ConflictException('资源已下架：'+kind+'/'+resourceToken(pin));
  return row;
}
async function policy(manager:EntityManager,op:BrokerInvocation,fenceDispatch=false) {
  const pin=op.lock.mcpTools.find(item=>resourceToken(item)===op.token);
  if (!pin) throw new ForbiddenException('此工具不在当前智能体版本的资源锁中。');
  const row=await lockedRow(manager,'mcp',pin);
  const {provider,simulation}=row.definition;
  const reference='format' in op.lock && op.lock.format==='platform-resource-refs/v1';
  if (!provider || (!reference && (pin.toolId!==provider.id || pin.effect!==provider.effect || pin.simulationToolId!==simulation?.id)))
    throw new ConflictException('工具锁与登记绑定不匹配。');
  const [task]=await manager.query<{authorized:string[];trial:boolean}[]>(`SELECT t.authorized_mcp_tools AS authorized,
    EXISTS(SELECT 1 FROM assembly_runs r WHERE r.task_id=t.id) AS trial FROM tasks t
    WHERE t.id=$1 AND t.state IN ('planned','running','awaiting_user_input')
    ${fenceDispatch && provider.effect==='external_write' ? 'FOR SHARE OF t' : ''}`,[op.taskId]);
  if(!task) throw new ConflictException('工单已停止或已结束。');
  const trial=op.trial || task.trial;
  if(provider.effect==='external_write' && !trial && !task.authorized.includes(op.token))
    throw new ForbiddenException('本工单尚未明确授权向 '+provider.destination+' 执行该工具的对外写入。');
  if (op.lease) await leaseScope(manager,op.lease,fenceDispatch && !trial && provider.effect==='external_write');
  const adapter=provider.effect==='external_write' && trial ? simulation : provider;
  const mode:ToolReceipt['mode']=adapter ? adapter.effect==='simulate' ? 'simulated' : 'real' : 'unverified';
  return {adapter,mode,provider};
}
async function openBinding(binding:ProviderDefinition) {
  const p=(await catalog()).providers.get(binding.id);
  if (!p || p.effect!==binding.effect) throw new ConflictException('此版本绑定的 MCP 工具已移除或执行效果已变更。');
  try { return await openAssemblyProvider(p,binding.digest); }
  catch { throw new ConflictException('已安装的 MCP 工具不可用或与登记摘要不符，请检查该版本。'); }
}

/** A durable dispatch claim survives process loss. A lost external receipt cannot trigger a second send on redelivery. */
export async function dispatchTool(db:DataSource,op:BrokerInvocation,workspaces?:TaskWorkspaceService):Promise<ToolReceipt> {
  let fingerprint=digest(stableJson([op.token,op.input,op.lock.mcpTools.find(x=>resourceToken(x)===op.token)?.digest]));
  const identity=[op.taskId,op.callerId,op.requestKey];
  const audit={taskId:op.taskId,callerId:op.callerId,requestKey:op.requestKey,resource:op.token};
  let quote:QuotePreview|undefined;
  const start=await db.transaction(async manager=>{
    const decision=await policy(manager,op);
    validateToolData(decision.provider.inputSchema,op.input,'参数');
    if(decision.provider.id===quoteToolId){
      const payload=quotePayload(op.input);
      if(payload.image && !workspaces)throw new BadRequestException('当前工单未配置配图工作区。');
      await manager.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['quote-preview/'+op.taskId]);
      const image=payload.image?await quoteImage(db,manager,op,workspaces!,payload.image):undefined;
      quote=buildQuotePreview(payload,image,op.trial || decision.mode==='simulated');
      const [answer]=await manager.query<{answer:{answer?:string}}[]>(`SELECT answer FROM task_interactions WHERE task_id=$1 AND task_node_id=$2 AND prompt=$3
        AND title=$4 AND state IN ('answered','resumed') AND answered_by_subject IS NOT NULL AND answered_by_subject<>'autonomy' ORDER BY requested_at DESC LIMIT 1`,
        [op.taskId,op.callerId,quote.question,'确认发布语录']);
      if(answer?.answer?.answer?.trim()!==confirmationWord){
        const pending:ToolReceipt={resource:op.token,effect:'external_write',mode:'unverified',provider:quoteToolId};
        if(answer)pending.reason='用户未确认这份定稿，未提交语录。';
        else pending.confirmation={title:'确认发布语录',question:quote.question};
        return {previous:pending};
      }
      // Different tool call IDs, restarts and sibling nodes may all attempt the same confirmed payload.
      identity[1]='quote-publication';identity[2]=quote.digest;fingerprint=quote.digest;
    }
    const [added]=await manager.query(`INSERT INTO assembly_tool_receipts(task_id,caller_id,request_key,fingerprint,status)
      VALUES ($1,$2,$3,$4,'dispatching') ON CONFLICT DO NOTHING RETURNING request_key`,[...identity,fingerprint]);
    if(!added) {
      const [previous]=await manager.query<{fingerprint:string;status:string;receipt:ToolReceipt}[]>(
        'SELECT fingerprint,status,receipt FROM assembly_tool_receipts WHERE task_id=$1 AND caller_id=$2 AND request_key=$3 FOR UPDATE',identity);
      if(previous.fingerprint!==fingerprint)throw new ConflictException('同一工具请求编号不能用于不同的参数或版本。');
      if(previous.status==='completed')return {previous:previous.receipt};
      if(previous.status!=='failed')throw new ConflictException(previous.receipt?.reason ?? '已有相同调用正在处理或等待核对回执。');
      // Failed preflight or a read/simulation can be retried. Actual sends with an uncertain outcome are marked indeterminate.
      await manager.query("UPDATE assembly_tool_receipts SET status='dispatching',receipt=NULL WHERE task_id=$1 AND caller_id=$2 AND request_key=$3",identity);
    }
    await registryAudit(manager,'assembly-broker','assembly.tool_requested',{...audit,effect:decision.provider.effect,mode:decision.mode,provider:decision.adapter?.id});
    return {decision};
  });
  if(start.previous)return start.previous;
  const {decision}=start;
  let opened:OpenMcpTool | undefined, sent=false;
  try {
    if(decision.adapter)opened=await openBinding(decision.adapter);
    return await db.transaction(async manager=>{
      // Recheck after connecting. Hold the resource share lock through dispatch so a completed disable fences all later sends.
      const current=await policy(manager,op,true);
      if(current.mode!==decision.mode || current.adapter?.digest!==decision.adapter?.digest)throw new ConflictException('工具执行范围已变化。');
      const receipt:ToolReceipt={resource:op.token,effect:decision.provider.effect,mode:decision.mode};
      if(quote && opened && decision.adapter && decision.mode==='real'){
        const credential=await readQuoteCredential();
        sent=true;
        const created=await sendConfirmedQuote(quote,credential);
        validateToolData(decision.provider.outputSchema??{},created,'返回值');
        receipt.provider=quoteToolId;
        receipt.result={structuredContent:created,content:[{type:'text',text:'语录库已创建，编号 '+created.id+'。'}]};
      } else if(opened && decision.adapter) {
        validateToolData(opened.inputSchema,op.input,'参数');
        sent=true;
        const result=await opened.call(op.input);
        if(result.isError)throw new BadGatewayException('MCP 服务返回错误，调用未得到成功回执。');
        if(opened.outputSchema)validateToolData(opened.outputSchema,result.structuredContent,'返回值');
        receipt.provider=decision.adapter.id;receipt.result=result;
      } else receipt.reason='该外部写入工具没有登记模拟适配器，本项未验证。';
      await manager.query(`UPDATE assembly_tool_receipts SET status='completed',receipt=$4::jsonb
        WHERE task_id=$1 AND caller_id=$2 AND request_key=$3`,[...identity,JSON.stringify(receipt)]);
      await registryAudit(manager,'assembly-broker','assembly.tool_receipt',{...audit,effect:receipt.effect,mode:receipt.mode,provider:receipt.provider});
      return receipt;
    });
  } catch(error) {
    const uncertain=sent && decision.mode==='real' && decision.provider.effect==='external_write';
    const reason=uncertain ? '外部写入已发起，缺少可验证的成功回执。请核对目标平台。' : '工具调用未完成，未取得有效回执。';
    const receipt:ToolReceipt={resource:op.token,effect:decision.provider.effect,mode:'unverified',provider:decision.adapter?.id,reason};
    await db.transaction(async manager=>{
      await manager.query(`UPDATE assembly_tool_receipts SET status=$4,receipt=$5::jsonb
        WHERE task_id=$1 AND caller_id=$2 AND request_key=$3 AND status='dispatching'`,[...identity,uncertain?'indeterminate':'failed',JSON.stringify(receipt)]);
      await registryAudit(manager,'assembly-broker','assembly.tool_failed',{...audit,mode:receipt.mode,reason});
    });
    if(!sent && error instanceof ServiceUnavailableException)throw error;
    if(error instanceof ConflictException || error instanceof ForbiddenException || error instanceof BadRequestException)throw error;
    throw new BadGatewayException(reason);
  } finally { opened?.close(); }
}
