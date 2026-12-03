import { containsCredential } from '../../agent-protocol/src/project-file-policy.js';
import { workOrderCapabilities } from '../../agent-protocol/src/work-order-capabilities.js';
import { quotedRuntimeLimitation, requiresPhysicalMemoryDirectory } from './runtime-requirements.js';
import { object } from './types.js';

export type PendingRequirement={requirement:string;reason:string};
export type PartialProposal={kind:'partial';basics:{displayName?:string;description?:string};blocker:PendingRequirement;reply:string};

/** This exact blocker was created when private transaction files could not sync.
 * Reassess it after that capability changes; never clear unrelated blockers. */
export function obsoleteWorkFileBlocker(pending:PendingRequirement|undefined,userRequests:string[]) {
  return pending?.requirement==='把文件直接保存到事务记忆目录' &&
    pending.reason==='事务记忆保存的是归档记录，脚本不能直接在其中写文件。事务工作文件可供后续工单继续编辑普通项目文件，检测到的私钥和凭据文件不会同步。' &&
    !userRequests.some(requiresPhysicalMemoryDirectory);
}

const consultation=/(?:只是|只想|仅仅|仅|先|只)(?:问|咨询|了解|回答|解释)|(?:暂时?|先|请|现在)(?:不要|不用|无需)(?:创建|装配|修改|生成|编辑)|^(?:如果|假如|假设|为什么|为何|请解释|请问|what if|why\b|suppose\b)/iu;
const edit=/(?:创建|新建|开发|制作|生成|装配|构建|做|设计|修改|更新|更名|改名|命名为|改为).{0,22}(?:智能体|助手|包|代理|草稿|版本)|(?:智能体|助手|草稿)(?:包)?的?(?:名称|名字)(?:叫|为|是|改|[:：])|(?:命名|更名|改名)为|(?:帮我|请|我需要|我要)(?:做|建|修改|更新)|\b(?:create|build|make|update|rename|edit) (?:an? |the |my )?(?:[\w-]+ ){0,3}(?:assistant|agent|package|draft)\b/iu;

export function assemblyEdit(request:string,quote?:unknown) {
  const text=request.trim().replace(/[“「][^”」]*[”」]/gu,'');
  if(consultation.test(text))return false;
  if(/(?:吗|么|如何|怎么|为何|为什么|能否)[？?。]?$/u.test(text)||/[？?]\s*$/u.test(text))
    return /(?:帮我|给我|替我|请|现在|直接|并)(?:创建|新建|开发|制作|修改|更新|装配)/u.test(text)&&!/(?:假如|如果|怎么|如何)/u.test(text);
  return edit.test(text)||typeof quote==='string'&&!!quote.trim()&&request.includes(quote)&&
    /(?:请|想要|帮我|我需要|我要|制作|改成|整理成|做个|增加|添加|移除|调整|更名|改名|rename|create|build|update)/iu.test(quote);
}

export function asksOnly(request:string){
  return consultation.test(request.trim())||/[？?]\s*$/u.test(request)&&!assemblyEdit(request);
}

// Accept only short, verbatim operator text as a title or purpose. The editing form
// must not acquire a workflow, identity, resource grant or example from a failed proposal.
function safeExcerpt(value:unknown,request:string,max:number){
  if(typeof value!=='string')return;
  const text=value.trim();
  if(text && text.length<=max && !/[\x00-\x1f]/u.test(text) && request.includes(text) &&
      !containsCredential('description.txt',text) && !/(?:密码|口令|令牌|密钥|私钥|token|password)\s*[:：=]\s*\S/iu.test(text))return text;
}
function confirmedBasics(request:string,raw:unknown){
  const extracted=object(raw)?raw:{};
  const named=/(?:名称|名字)\s*(?:(?:叫(?:做)?|为|是|改为|改成)\s*[:：]?|[:：])\s*[“「"]?([^，,。；;！？!?\n”」"]{1,160})|(?:命名|更名|改名)为\s*[“「"]?([^，,。；;！？!?\n”」"]{1,160})/u.exec(request);
  const purpose=/(?:主要负责|职责(?:是|为)?\s*[:：]|主要用途(?:是|为)?\s*[:：])\s*([^，,。；;！？!?\n]{1,600})/u.exec(request);
  const displayName=safeExcerpt(named?.[1]??named?.[2]??extracted.displayName,request,160);
  const description=safeExcerpt(purpose?.[1],request,600)??safeExcerpt(extracted.description,request,600);
  return {...(displayName&&{displayName}),...(description&&{description})};
}

export function requestLimitation(request:string){
  for(const sentence of request.split(/[。；;！？!?\n]/u)){
    if(/(?:上次|此前|原先|原来|旧版|旧流程|历史版本|取消|不再|去掉|移除|可选|假如|如果可以)|\b(?:previously|previous version|optional|drop|remove)\b/iu.test(sentence))continue;
    for(const clause of sentence.split(/[，,]/u)){
      const reason=clause.trim()&&quotedRuntimeLimitation(request,clause.trim());
      if(reason)return reason;
    }
  }
}

/** Requirement labels are platform facts. They never include example values or raw command text. */
export function pendingFromReason(reason:string):PendingRequirement{
  const inputs=workOrderCapabilities.inputs;
  if(reason.includes(inputs.transaction_memory.description))return {
    requirement:'把文件直接保存到事务记忆目录',
    reason:'事务记忆保存的是中台维护的归档记录，脚本不能直接写入其物理目录。事务工作文件可供同一事务的后续工单继续读写。',
  };
  if(reason===workOrderCapabilities.packageScript.boundary)return {
    requirement:'通过中台的专用输入通道向随包脚本传值',
    reason:'随包脚本支持普通参数。当前没有已核实可用的受保护标准输入或凭据注入接口。',
  };
  if(reason.includes(inputs.node_network.description))return {requirement:'更改工单的执行环境',reason:'工作目录和网络权限由中台在启动工单时分配，包不能自行更改授权范围。'};
  if(reason.includes('随包脚本')&&reason.includes('原生会话'))return {requirement:'在工单中运行随包脚本',reason};
  return {requirement:'使用指定的外部资源',reason};
}

export function partialProposal(request:string,raw:unknown,blocker:PendingRequirement):PartialProposal{
  const basics=confirmedBasics(request,raw);
  return {kind:'partial',basics,blocker,reply:'你可以保留这项要求，等所需条件具备后再生成，也可以告诉助手要移除这项要求或改用哪种做法。'};
}

/** A new model draft alone cannot authorize quietly retiring the previous hard requirement. */
export function addressesPending(pending:PendingRequirement,quote:unknown,request:string){
  if(typeof quote!=='string'||!quote.trim()||quote.length>4000||!request.includes(quote)||consultation.test(request)||/[?？]\s*$/u.test(request))return false;
  const sentence=request.split(/[。；;！？!?\n]/u).find(part=>part.includes(quote.trim().replace(/[。；;！？!?]+$/u,'')));
  if(!sentence||/(?:不要|不得|不能|不应|不想)(?:删除|取消|改为|移除|修改|放弃|替换)/u.test(sentence))return false;
  const context=pending.requirement+' '+pending.reason;
  return quote.split(/[，,；;。]/u).some(clause=>{
    if(!/(?:取消|撤销|无需|不再|不需要|移除|删除|放弃|改用|改成|改为|替换|\b(?:drop|remove|replace|switch|waive)\b)/iu.test(clause))return false;
    if(/(?:这|该|此|上述|上轮|之前|待确认)(?:一项?|条|个|项)?(?:约束|条件|前提|要求|限制)|\b(?:this|that) requirement\b/iu.test(clause))return true;
    return (clause.match(/[\p{Script=Han}]{3,}|[a-z][\w.-]{2,}/giu)??[]).some(token=>
      /[\p{Script=Han}]/u.test(token)?Array.from({length:token.length-2},(_,i)=>token.slice(i,i+3)).some(part=>context.includes(part)):context.toLowerCase().includes(token.toLowerCase()));
  });
}
