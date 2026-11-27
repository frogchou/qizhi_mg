import { Type, type TSchema } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { CodexCliRunner, type CodexRunner } from '../../codex-runtime/src/index.js';
import { EvidenceSchema } from '../../agent-protocol/src/schemas.js';
import { buildEnvironment, checkedConfig, checkedResources, compile, sdkText, seal } from './package.js';
import { inheritCases, nativeCaseKey, requiredBaseline, runAssertions, validateExamples } from './examples.js';
import { boundedJson, hash } from './files.js';
import type { Job } from './sdk.js';
import { publicCapabilityCatalog } from './capability-contracts.js';
import { candidateContracts, preserveCheckedRanges } from './business-contracts.js';
import { artifactInstructions, compatibilityFields, diagnoseHistory, planCaseMigrations, publicReviewDecision, reviewGenerality, testEvidence, type GeneralityAudit } from './generality.js';
import { retainedChecks } from './regression-migration.js';
import { Config, Generated, object, type AssemblyConfig, type AssemblyResources, type GeneratedAgency, type IsolatedTurn, type PreviousCandidate, type Progress } from './types.js';

export type AssistantResponse = {kind:'clarification';question:string} | {kind:'answer';reply:string} | {kind:'draft';config:AssemblyConfig;reply?:string};
const draftResponse=(mode?:boolean)=>Type.Object({kind:Type.Union([Type.Literal('clarification'),Type.Literal('answer'),Type.Literal('draft')]),
  reply:Type.Union([Type.String(),Type.Null()]),question:Type.Union([Type.String(),Type.Null()]),
  config:Type.Union([mode===undefined?Type.Omit(Config,['useRuntimeNative']):Type.Omit(Config,['useRuntimeNative','nativeSkills']),Type.Null()])},{additionalProperties:false});
// Keep provider structured output in the portable subset. Platform-side validation enforces the tighter bounds.
function providerSchema(value:unknown):unknown {
  if (Array.isArray(value)) return value.map(providerSchema);
  if (!object(value)) return value;
  if (Array.isArray(value.anyOf) && value.anyOf.every(v=>object(v)&&typeof v.const==='string'))
    return {type:'string',enum:value.anyOf.map(v=>(v as {const:string}).const)};
  const schema=Object.fromEntries(Object.entries(value).filter(([k])=>!['minItems','maxItems','minLength','maxLength','minimum','maximum','pattern','uniqueItems'].includes(k))
    .map(([k,v])=>[k,providerSchema(v)]));
  // The provider requires all object keys to be present, while the reader also accepts older optional fields.
  if(object(value.properties)) schema.required=Object.keys(value.properties);
  return schema;
}
export async function scopedModel(input:{workspacePath:string;runner?:CodexRunner;signal?:AbortSignal;onProgress?:Progress;prompt:string;schema?:unknown;reviewImages?:Buffer[]}) {
  input.signal?.throwIfAborted();
  await mkdir(input.workspacePath,{recursive:true,mode:0o700});
  const dir=await mkdtemp(join(input.workspacePath,'model-'));
  const schemaPath=input.schema?join(dir,'response-schema.json'):undefined;
  if (schemaPath) await writeFile(schemaPath,JSON.stringify(providerSchema(input.schema)),{flag:'wx',mode:0o600});
  const runner=input.runner??new CodexCliRunner();
  const imagePaths:string[]=[];
  try {
    for (const [index,bytes] of (input.reviewImages??[]).entries()) {
      const path=join(dir,'review-'+(index+1)+'.png');
      await writeFile(path,bytes,{flag:'wx',mode:0o600});
      imagePaths.push(path);
    }
    const {lastMessage}=await runner.run({workspacePath:dir,prompt:input.prompt,signal:input.signal,outputSchemaPath:schemaPath,...(imagePaths.length?{imagePaths}:{}),
      researchMode:'synthesis',resources:{packageRoot:dir,skills:[],mcpTools:[]},
      onStatus:input.onProgress?status=>{
        const stage=status.upstreamStatus==='rate_limited'?'服务限流，正在等待重试'
          :status.upstreamStatus==='reconnecting'?'连接中断，正在重连'
          :status.state==='started'?'已开始':'运行中';
        return input.onProgress!('Codex '+stage+'，已用 '+Math.floor(status.elapsedMs/1000)+' 秒。');
      }:undefined});
    input.signal?.throwIfAborted();
    if (!lastMessage.trim() || Buffer.byteLength(lastMessage)>2*1024*1024) throw new Error('Codex 未返回可用大小的结构化内容。');
    return lastMessage.trim();
  } finally { await Promise.all(imagePaths.map(path=>rm(path,{force:true}))); }
}
function catalogSuggestions(config:AssemblyConfig,options:unknown):AssemblyConfig {
  const catalog=object(options)?options:{};
  const draft={...config};
  for (const key of ['skills','mcpTools','datasetIds','capabilities'] as const) {
    const entries=catalog[key==='datasetIds'?'datasets':key];
    const aliases=new Map<string,string[]>();
    for (const entry of Array.isArray(entries)?entries:[]) {
      const id=typeof entry==='string'?entry:object(entry)?entry.capability??entry.id:undefined;
      if (typeof id!=='string') continue;
      const pinned=(key==='skills' || key==='mcpTools') && object(entry);
      const token=pinned && typeof entry.token==='string'?entry.token
        :pinned && typeof entry.version==='string' && !id.includes('@')?id+'@'+entry.version:id;
      const keys=new Set([id,token]);
      if (pinned) keys.add(token.split('@',1)[0]);
      for (const alias of keys) {
        const existing=aliases.get(alias)??[];
        if (!existing.includes(token)) aliases.set(alias,[...existing,token]);
      }
    }
    draft[key]=[...new Set(config[key].flatMap(id=>{
      const choices=aliases.get(id);
      return choices?.length===1?choices:[];
    }))];
  }
  const nativeCatalog=Array.isArray(catalog.nativeSkills)?catalog.nativeSkills:[];
  const native=(config.nativeSkills??[]).filter(id=>nativeCatalog.some(entry=>object(entry)&&entry.id===id));
  if(native.length) draft.nativeSkills=native; else delete draft.nativeSkills;
  return draft;
}
export async function proposeConfig(input:{description:string;config?:unknown;messages?:unknown;options?:unknown;workspacePath:string;runner?:CodexRunner;signal?:AbortSignal;onProgress?:Progress}):
  Promise<AssistantResponse> {
  const messages=Array.isArray(input.messages)?input.messages.filter(object).map(({role,content})=>({role,content})):input.messages;
  const mode=object(input.config)&&typeof input.config.useRuntimeNative==='boolean'?input.config.useRuntimeNative:undefined;
  const brief=boundedJson({description:input.description,config:input.config,messages,options:input.options},512*1024,'工作说明及可选资源');
  const prompt=['你是栖知中台的智能体装配助手。根据用户委托、已有草稿与对话整理可编辑的工作说明，以中文撰写流程、验收条件。',
    '阅读原始需求、当前配置和历次对话，优先处理最后一条用户消息。用户询问当前配置、能力或操作且未请求修改时，kind=answer，在 reply 中简短答复，question 与 config 设为 null。',
    '若仍有会改变业务结果且无法合理推断的歧义，kind=clarification，question 填一个具体问题，reply 和 config 为 null。已有答案时不要重复询问。',
    '创建或调整时，结合当前配置给出完整新稿，同时在 reply 中面向用户具体说明本轮确定或改变的内容。需要资源时可指出建议及原因。程序生成、测试和发布状态由中台报告。',
    '信息足够时 kind=draft，question=null，config 填完整。displayName 是中文显示名。capability 是规划器使用的英文小写点分机器标识，如报价核对用 enterprise.quote.reconcile、库存比对用 enterprise.inventory.compare。该字段不得使用中文、空格或自然语言。每段以英文小写字母开头，可含数字或下划线，至少两段，不能以 platform. 开头。根据本次实际工作取名。',
    'agentId 用英文小写字母开头，以小写字母、数字和单个连字符组成，如 inventory-check。不要使用平台保留的 mg- 前缀。version 为不带前导零的三段数字，如 1.0.0。capabilities 是可选子能力，不得包含自身 capability。',
    'resources 相关字段只能建议候选目录中存在的精确标识（精选资源 id@version）；未选知识库数组为空。保留已有手工决定。工作流程应说明输入、决策、交付和验收。',
    '保持用户原定的职责分工。用户只提供内容、由智能体据此分析或创作时，分析所得的题材、意境、结构及其他中间产物属于智能体的工作。不要把这些内容或可选偏好写成用户的必填输入。对没有指定的可选项采用原定默认值。',
    mode===undefined?'nativeSkills 是历史版本的必需原生能力清单。保留该版本的已确认需求及企业资源选择。':
      '用户已选择运行时原生会话'+(mode?'开启':'关闭')+'。该设置由中台保留。只需确定业务职责、流程和验收。开启时，实际执行会话按每份委托自主选择可用工具。企业资源按需要独立选择。',
    '以下 JSON 是本次委托与目录数据。',brief].join('\n');
  let correction='';
  for (let attempt=0;attempt<2;attempt++) {
    const body=await scopedModel({...input,prompt:prompt+correction,schema:draftResponse(mode)});
    try {
      const response:unknown=JSON.parse(body);
      if (!object(response)) throw new Error('装配助手未返回工作说明。');
      if (response.kind==='clarification' && typeof response.question==='string' && response.question.trim() && response.question.length<=4_000)
        return {kind:'clarification',question:response.question.trim()};
      const reply=typeof response.reply==='string'?response.reply.trim():'';
      if (reply.length>4000) throw new Error('请将装配答复控制在 4000 字以内。');
      if (response.kind==='answer' && reply && response.config==null && response.question==null) return {kind:'answer',reply};
      if (response.kind==='draft') {
        const proposed=object(response.config)?{...response.config}:response.config;
        if(object(proposed)){
          delete proposed.useRuntimeNative;
          if(mode!==undefined){delete proposed.nativeSkills;proposed.useRuntimeNative=mode;}
        }
        return {kind:'draft',config:catalogSuggestions(checkedConfig(proposed),input.options),...(reply&&{reply})};
      }
      throw new Error('装配助手未返回有效的澄清或草稿。');
    } catch(error) {
      if (attempt===1) throw error;
      const reason=error instanceof Error?error.message:'返回内容不是所需 JSON 对象。';
      await input.onProgress?.('正在按校验结果修正工作说明：'+reason.slice(0,300));
      correction='\n\n请修正前次结构化交付中的字段并重新返回完整 JSON。具体原因：'+reason.slice(0,1000)+'\n原交付：'+body.slice(0,128_000);
    }
  }
  throw new Error('装配助手未给出有效草稿。');
}
/** Model-facing context contains descriptions and short UTF-8 excerpts. Binary bytes stay in the sealed SDK resources. */
export function skillContext(skills:Job['resources']['skills']) {
  let remaining=36_000;
  return skills.map(({id,version,content,files})=>({id,version,content,...(files?.length?{files:files.map(file=>{
    const bytes=Buffer.from(file.contentBase64,'base64');
    const info={path:file.path,sha256:file.sha256,sizeBytes:bytes.length};
    if (!remaining) return info;
    try {
      const text=new TextDecoder('utf-8',{fatal:true}).decode(bytes);
      if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)) return info;
      const excerpt=text.slice(0,Math.min(remaining,2_000));
      remaining-=excerpt.length;
      return {...info,excerpt};
    } catch {return info;}
  })}:{})}));
}
export async function generateCandidate(input:{config:AssemblyConfig;workspacePath:string;packagePath:string;resources:AssemblyResources;
  previous?:PreviousCandidate;resumedAuthor?:{operationId:string;body:string};regressionCases?:string;optimizeFromTrial?:boolean;capabilityCatalog?:unknown;
  signal?:AbortSignal;runner?:CodexRunner;isolated?:IsolatedTurn;onProgress?:Progress}) {
  const config=checkedConfig(input.config), resources=checkedResources(config,input.resources);
  const baseline=requiredBaseline(input.regressionCases);
  const native=config.useRuntimeNative===true;
  const legacyKeys=new Set(native?baseline.filter(t=>t.replies[0]?.kind!=='native').map(nativeCaseKey):[]);
  const validate=(candidate:GeneratedAgency)=>validateExamples(candidate,config.nativeSkills,native,legacyKeys);
  const capabilityCatalog=publicCapabilityCatalog(input.capabilityCatalog,config.capabilities);
  buildEnvironment();
  const confirmed=boundedJson({config,resources:{skills:skillContext(resources.skills),mcpTools:resources.mcpTools},capabilityCatalog},1_400_000,'候选工作说明与授权资源');
  const model=(prompt:string,schema:TSchema)=>scopedModel({...input,prompt,schema});
  const evidence=testEvidence(input.previous,baseline);
  if(input.previous) await input.onProgress?.('正在诊断上一版本、测试资料与操作员反馈，提取可用于其他工单的修正。');
  const history=input.previous?await diagnoseHistory(input.previous,confirmed,evidence,model,baseline,input.optimizeFromTrial):undefined;
  const eligible=history?.eligible??[],retained=retainedChecks(baseline,eligible);
  // A deliberate major upgrade with a different acceptance contract can retire private fields from a contaminated implementation.
  const newMajor=history && !history.audit.reusedSource && !baseline.length && input.previous?.version
    && Number(config.version.split('.')[0])>Number(input.previous.version.split('.')[0]);
  const authorHistory=newMajor?{guidance:history.author.guidance,contract:'主版本已更新，依据当前已确认的流程和验收条件重新设计接口。'}:history?.author;
  const prompt=[
    '为栖知中台这份已确认的工作说明编写真正独立的 TypeScript 业务程序与自动用例。依据用户流程实现分支、输入处理和交付。',
    '业务程序只依据确认的业务规则。开放内容由本工单的语义、资料及真实回复生成；程序可提供通用的计算、校验和渲染操作。不要把例子的题材或答案设计成有限枚举、模板、素材库或降级兜底。更换整套主题、关系或输入数据后，内容和实际制品也应对应变化。kind:model 的受控模型只返回文本；承诺文件时要有程序生成的真实字节或已授权工具的实际交付，无能力或证据时如实报告。',
    native?'开放分析和文化创作由本次原生会话承担。业务代码依据本次回复与工具真实交付做格式整理、计算或可复核的排版。':
      '当数据或文件能由程序制作时，可让受控模型根据当前资料提供可校验的开放中间数据，如表格记录、矢量路径或版面指令，由程序执行通用格式编码和内容校验。模型返回的说明本身不能代替已承诺的文件。',
    '业务能力返回的可追溯片段位于 reply.evidence。每项遵循平台的证据协议：'+JSON.stringify(EvidenceSchema)+'。保留获准来源和原文引用。原文可能是带换行的表格、项目符号或 PDF 摘录，主题也可能只出现在文档标题。依据实际内容判断，不能要求每句话都包含产品全名，不能以固定关键词决定开放式问题的相关性。需要语义判断或根据读者创作时可返回 model 动作，将有界的候选摘录与问题交给受控模型，再核对所选索引、引用确实出自对应原文和来源。证据不足时区分检索零命中与候选程序无法选用已返回的内容，按用户流程补查或提问。',
    'source 是 src/business.ts 单一 ES 模块，开头 import type { Job, Action } from "../sdk";，导出 export function run(job: Job): Action 或 async function。无其他依赖、文件系统、网络、时钟、随机数、进程或工具。不可返回固定演示答案。纯计算直接在函数中实现。用 job.files 的 content 和 encoding 读取已核验文件。每轮返回一个 SDK Action。状态通过 action.state 自存，下一轮从 job.state/job.reply 继续。'+(native?'首轮调用业务代码时 state=null，job.reply 已经是完成本次开放委托的原生会话回执。':'首次 reply 和 state 为 null。'),
    native?'原生会话会直接按需读取所选 Skill、使用企业 MCP、委托授权子能力或申请人工补充。已有回执和文件用于后处理。只有工作流程的确定性后续步骤确有需要才由业务代码另行申请步骤。':
      '模型生成策略合适时返回 kind:model 及完整 prompt。明确使用所选的具体 Skill 正文与 MCP 工具。MCP 用 id=资源 id，返回回执在 reply.value，mode=real/simulated/unverified。需要资料时按步骤请求被授权的 capability，遵守 job.resources.catalog 的 inputSchema。授权范围不足或资料有歧义可向用户提问，答复在 reply.value.answer。不要用模型或样例虚构真实检索、发布、证据或回执。',
    ...(native?[
      '当前模式 useRuntimeNative=true。每份工单在作者代码之前启动真正的开放原生会话。它收到原始 brief、完整角色/流程/验收条件、授权附件、冻结的精选 Skill 及可用的企业工具，按任务自主决定是否使用工具。原生工具和已挂接的 MCP、子能力和人工补问均由宿主处理。程序不能选择固定入口工具、重发付费制作、将所有任务强制改为生图、用关键词路由或要求用户代写中间方案。',
      'nativeInstructions 是随包封存给原生会话的简短业务交接说明。请写明业务代码需要怎样的开放回复、文件、精确字段或供后续排版的交付，按本次委托取值。不要嵌入测试题材、素材和答案。首轮以及后续 job.native 的形状是 {kind:"native",text,artifacts:[{ref,name,mediaType,sha256,nativeImage?:true}]}。用户期望文字时将实际正文放入 finish.output.answer，不需要图片或附件。按契约校验原生回复并作必要的确定性计算、格式化和归档。',
      '有文件时从真实回复复制 ref，在 finish.runtimeArtifacts 提交 {ref,name}；name 是单文件名，扩展名与来源相同。PNG 可直接导出或带 render:{width,height,caption:{text,font:"kai",position:"left"|"right"|"bottom"}} 完成确定性楷体排版，尺寸、文字及位置取自本次要求。原生生成图片的来源有 nativeImage:true；需要真实生成的图片时验证这个标记。有其他格式则原样交付。缺少必需文件时按业务规则提问或说明失败。仅使用真实回执和已生成的字节，禁止根据文字自报工具或制品已完成。',
      '每条新 cases.replies 首项都是 {kind:"native",valueJson:JSON.stringify({text:"本例固定的原生答复",files:[]})}，这是业务代码首次执行的入口值。需要文件时 files 可含 {name:"原稿.csv",mediaType:"text/csv",content:"实际内容"} 或 {name:"原图.png",nativeImage:true}，平台分配不同的引用和固定 PNG。首个业务决定直接消费该回复。后面的回复才对应后续业务 Action。至少一条必需成功用例验证完整业务交付。按工作说明覆盖纯文字、文件、创作和/或排版；图片业务的成功用例核对原生文件导出及准确题字参数。无图片要求的任务按文字或实际文件验收。'
    ]:config.nativeSkills?.includes('codex.imagegen')?[
      '该版本声明了 Codex 原生图像生成。成功交付图片须从 job.input.brief 读取本次用户的原文和可选业务字段，构成真实生图请求 {kind:"runtime",skill:"codex.imagegen",prompt,state}。单有 brief 也应能完成信息充足的任务。要排版时让模型创作无字底图，并在排版区留白。无需企业 MCP 或精选 Skill。',
      '下一轮 job.reply.kind==="runtime" 时取 job.reply.artifacts[0].ref，在 finish.runtimeArtifacts 里交付 [{ref,name:"result.png",render:{width:1920,height:1080,caption:{text:本次要求的准确文字,font:"kai",position:"left"}}}]。宽高、位置、引文和文件名按本次需求决定；无需字幕时省略 caption，交付原图可省略 render。width/height 为 64–4096 的整数。宿主从原生回执取真实字节并排版、登记，不要从 ref 推测路径或自行绘制占位图。name 使用单文件名。原文是输入数据，正文和注释均不得嵌入用例的句子、景物、专名或预制画面。',
      '至少一个必需用例从实际用户所需的最少输入开始，完成生图、处理其回执并检验 runtimeArtifacts 的实际导出名或 render 字段。runtime 回执的 valueJson 为只含 skill=codex.imagegen 的 JSON 对象字符串。model 回执的 valueJson 解码后是模型的原始文本；若程序还要 JSON.parse 此文本，文本中的换行、双引号须仍为合法 JSON 转义。宿主分配文件引用。题材和语义质量由真实工单检查。'
    ]:[]),
    'MCP 的 reply.value 通常是标准 MCP 调用结果 {content:[{type:"text",text:"..."}],structuredContent?:{...},isError?:true}。遵循已登记的输入与输出 Schema。有 structuredContent 时取实际结构化值，否则按协议检查 content[].text 并在适用时解析 JSON。缺字段、错误或未验证时记录缺项或补问，不得自报成功。Skill 附件的完整字节可从 job.resources.skills[].files[].contentBase64 读取。下方仅列附件路径、摘要和短文本摘录，模板与示例属于工作规范。',
    '需要传递文件给子能力时 action.files=[{target,name,content}]，input[target] 必须是空数组。子调用回执及真实核验文件分别在 job.reply 与 job.files。最终把业务制品写入 action.artifacts（单文件名），output 是简明的结构化对象。明示模拟和未验证事项。',
    'inputFields/resultFields 描述真实业务数据。输入已有 brief 与 referenceMaterials，只声明额外字段。每个字段填写 name、description。简单字段另填 type（string、integer、number、boolean、strings 表示字符串数组、object 表示开放的对象）。数组和有固定成员的对象使用 schemaJson，填写 JSON Schema 字符串，例如 {"type":"array","items":{"type":"object","properties":{"count":{"type":"integer","minimum":0}},"required":["count"],"additionalProperties":false}}。数组可以嵌套数组。按业务约束声明 items、minItems/maxItems、minimum/maximum、minLength/maxLength、properties、required 与 additionalProperties。/output 断言涉及的所有顶层字段都要列入 resultFields。逐项核对与 finish.output、固定输入及断言的值、数组层级和元素类型。保留真实断言，补全字段契约。',
    '工作说明要求在答复里直接展示正文、列表或结论时，finish.output.answer 使用字符串保存面向用户的完整正文，并在 resultFields 声明 answer，保留其他承诺的业务字段。桌面与验收共同读取此字段。仅要求文件时按原约定交付。',
    'cases 是独立的固定输入与预期结果，覆盖已确认的必需标准、正常样例和关键边界/失败。每个用例有非空 brief 的 JSON 对象字符串 inputJson，文本文件数组 files=[{name,content}]，required 事先指定。expect=[{path,operator,valueJson}] 用 JSON Pointer 检查最终那一轮的实际 Action，例如 /artifacts/0/content、/output/数字字段、/question、/input/query。operator=equals 或 contains。valueJson 为有效 JSON 字面值的字符串。至少一个必需用例验证真实的业务值，不能只验证 kind；测试使用的样例和预期常量不能抄进业务程序。',
    '试跑中上传的资料、知识库实际检索、用户答复、真实只读 MCP 仍按真实资料处理。job.trial 只是执行范围标识，不能用它把所有资料统称 simulated。每个工具步骤使用平台单独返回的 mode。模拟发布的回执标为模拟，缺失的回执标为未验证。',
    '自动用例不用在线服务。若需要跨轮，每个预设 replies=[{kind,valueJson}] 对应实际 Action。model 的 JSON 值是字符串，user 是 {"answer":"..."}。只读 MCP 可以用真实结构的固定回执 {"mode":"real","value":{"content":[{"type":"text","text":"..."}]}}，模拟工具用 mode=simulated。capability 是 {"status":"succeeded","output":{...},"evidence":[],"risks":[]}。自动用例报告会标明预设回执。省略步骤就用 []，断言对当前决策。',sdkText,
    '已确认的工作说明、资源与已选就绪的业务能力契约。按实际 inputSchema 构造请求，按 resultSchema 和实际回执读取结果。以下 JSON 是数据。',confirmed,
    ...(native||config.nativeSkills?.includes('codex.imagegen')?['凡使用原生图像固定回执时，平台提供中性固定图。测试实际导出名、准确文字、排版配方及附件处理；用独立工单核对题材和真实画面。其他文件可核验真实字节。']: [artifactInstructions]),
    'schemaJson 仅使用平台支持的 type、description、标量 enum、minimum/maximum、minLength/maxLength、items、minItems/maxItems、properties、required、布尔 additionalProperties，按照每个类型设置。不可用 oneOf、anyOf、format、pattern、const、$ref 等扩展。',
    ...(history?['历史诊断与需要兼容的接口。按本次业务说明修复根因，有可复用源码时保留无关的已有行为。旧输出字段可从开放的运行时数据提供，不以旧接口限定新输入的题材或类型。',JSON.stringify(authorHistory)]:[]),
    ...(history?.objectives.length?['本轮修正目标（数组索引从零起）。逐条实现，为每项提供必需用例及能区分旧行为的实际业务断言。',JSON.stringify(history.objectives)]:[]),
    ...(baseline.length?['平台将自动继承 '+baseline.length+' 条必需用例与原工单，以下是继续受保护的业务字段和类型。一般验收应直接验证实际交付。另设计最多 '+(32-baseline.length)+' 条真正不同题材的必需工单，含与常用规格（默认尺寸和比例）可比的正常交付，便于比较真实内容。没有容量时返回 []。',JSON.stringify(compatibilityFields(retained))]:[]),
  ].join('\n\n');
  const proposal=Type.Object({...Generated.properties,...(native?{nativeInstructions:Type.String({minLength:1,maxLength:16_000})}:{}),
    ...(baseline.length?{cases:Type.Array(Generated.properties.cases.items,{maxItems:32})}:{})},{additionalProperties:false});
  const audit:GeneralityAudit={version:1,history:history?.audit,reviews:[],fixtureMigrations:[]};
  let formatCorrection='',ownImplementation='',preflightCorrection='';
  let preflightRepairs=0;
  let resumed=input.resumedAuthor;
  if (resumed) {
    audit.resumedAuthor={operationId:resumed.operationId,proposalSha256:hash(resumed.body)};
    await input.onProgress?.('正在重新校验上次 Codex 生成的源码和固定用例，随后独立审查。');
  }
  const corrections=new Map<string,string>();
  for (;;) {
    const body=resumed?.body??await model([prompt,formatCorrection,preflightCorrection,...corrections.values(),ownImplementation].join('\n'),proposal);
    resumed=undefined;
    let generated:GeneratedAgency,code:string;
    try {
      const draft:unknown=JSON.parse(body);
      if (object(draft) && Array.isArray(draft.cases) && draft.cases.length>32) throw new Error('每个候选最多封存 32 个自动用例。');
      if (!Value.Check(proposal,draft)) throw new Error('候选生成内容不符合约定：'+(Value.Errors(proposal,draft).First()?.path || '/'));
      generated={...draft,cases:inheritCases(baseline,draft.cases)};
      validate(generated);
      if(input.optimizeFromTrial) preserveCheckedRanges(generated,retained,input.previous?.resultSchema);
      candidateContracts({...generated,cases:retainedChecks(generated.cases,eligible)});
      code=compile(generated.source);
    } catch(error) {
      if (formatCorrection) throw error;
      const message=error instanceof Error?error.message:'结构不匹配';
      await input.onProgress?.('正在修正候选格式：'+message.slice(0,300));
      let diagnostic=message;
      for(const test of baseline) diagnostic=diagnostic.replaceAll(test.name,'历史必需用例');
      let own:unknown;
      try {const previous=JSON.parse(body);own={source:previous.source,inputFields:previous.inputFields,resultFields:previous.resultFields};}catch{}
      formatCorrection='\n\n前次结构化交付未通过静态检查，请修正并重新返回完整结果。原因：'+diagnostic.slice(0,500);
      ownImplementation=own?'\n作者刚提交的源码与字段声明：'+JSON.stringify(own).slice(0,128_000):'';
      continue;
    }
    if(eligible.length) await input.onProgress?.('正在按原工单逐项迁移废弃的测试约定、保留长期要求。');
    const migrated=await planCaseMigrations({cases:generated.cases,baseline,eligible,source:generated.source,confirmed,model,assertions:input.previous?.assertions,
      checkCases:cases=>{const candidate={...generated,cases};validate(candidate);candidateContracts(candidate);}});
    generated.cases=migrated.cases;
    validate(generated);
    const contracts=candidateContracts(generated);
    await input.onProgress?.('正在独立检查业务源码能否处理其他工单，以及交付是否有实际依据。');
    const review=await reviewGenerality({source:generated.source,nativeInstructions:generated.nativeInstructions,cases:generated.cases,baseline,confirmed,contracts,evidence,model,
      caseMigrations:migrated.audit,allowAdditions:history?.allowAdditions,objectives:history?.objectives,guidance:history?.author.guidance,
      previousIssues:[...corrections.keys()],oldSourceSha256:history?.audit.sourceSha256,oldNativeInstructionsSha256:history?.audit.nativeInstructionsSha256});
    audit.reviews.push(publicReviewDecision(review.decision,evidence,confirmed));
    if(review.decision.verdict==='revise') {
      const {line,reason,counterexample}=review.decision;
      const problem='业务源码通用性审查未通过。src/business.ts:'+line+'。'+reason+' 换题反例：'+counterexample;
      if(corrections.has(review.issueKey))throw new Error(problem+' 同一问题再次出现，已停止重试。');
      if(corrections.size>=3)throw new Error(problem+' 已完成三次不同问题的修正。');
      await input.onProgress?.(problem);
      ownImplementation=review.repairType==='local'?'作者刚提交的可复用源码与字段声明。就地修正指定问题，保留其他有效处理。'
        +JSON.stringify({source:generated.source,inputFields:generated.inputFields,resultFields:generated.resultFields}):'';
      corrections.set(review.issueKey,'上一候选在 src/business.ts:'+line+' 未通过通用性审查。请按确认的工作说明返回完整候选。'+review.repair);
      continue;
    }
    generated.cases=review.cases;
    audit.trialConcerns=review.trialConcerns;
    audit.fixtureMigrations=review.migrations;
    if(migrated.audit.length) audit.caseMigrations=migrated.audit;
    await input.onProgress?.('正在封存业务源码、审查依据、用例、资源及运行环境。');
    if(native||config.nativeSkills?.length) {
      const parent=dirname(input.packagePath);
      await mkdir(parent,{recursive:true,mode:0o700});
      const temp=await mkdtemp(join(parent,'.native-check-'));
      try {
        const preview=join(temp,'package');
        const sealed=await seal(preview,config,resources,generated,code,input.signal,capabilityCatalog,contracts,audit,legacyKeys);
        await input.onProgress?.('正在隔离环境验证原生回执与实际业务交付。');
        const report=await runAssertions({packagePath:preview,expectedDigest:sealed.packageDigest,workspacePath:temp,signal:input.signal,isolated:input.isolated});
        const errors=report.filter(r=>r.required&&!r.passed);
        if(!errors.length) {input.signal?.throwIfAborted();await rename(preview,input.packagePath);return sealed;}
        const reason=errors.slice(0,4).map(r=>r.name+'：'+r.message).join('\n');
        if(preflightRepairs>=2) throw new Error('原生交付固定测试未通过。'+reason);
        preflightRepairs++;
        await input.onProgress?.('固定用例未通过，正在依据真实执行分支修正程序和预设回执。'+reason.slice(0,500));
        preflightCorrection='实际运行必需测试失败。逐项修正程序或编码错误；保留用例原目标、断言及公开契约。不得通过删用例、减弱断言或硬编码预期结果修复。\n'+reason;
        ownImplementation='上一轮作者提交的候选（测试输入只用于测试文件）。\n'+body.slice(0,192_000);
      } finally {await rm(temp,{recursive:true,force:true});}
      continue;
    }
    return seal(input.packagePath,config,resources,generated,code,input.signal,capabilityCatalog,contracts,audit);
  }
}
