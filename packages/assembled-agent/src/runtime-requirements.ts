import { packageScriptInputSchema, workOrderCapabilities, workOrderContractForAssembly } from '../../agent-protocol/src/work-order-capabilities.js';

/** Compatibility for consumers that only have the platform-wide contract. */
export const runtimeScope=workOrderContractForAssembly();

// Only reject explicit operational prerequisites. Descriptions of limitations and
// requests for ordinary job inputs are valid, including in historical packages.
export function requestsTransactionMount(text:string){
  return text.split(/[。；;！？!?\n，,]/u).some(c=>!/(?:无需|不必|不要|不能|禁止|不需要|不得|避免)/u.test(c) &&
    /(?:请|要求|需要|必须|等待).{0,36}(?:绑定|挂载|提供|填写).{0,56}事务记忆目录/u.test(c));
}

function requestsEnvironmentChange(text:string) {
  if(requestsTransactionMount(text))return true;
  const target=/(?:非沙[盒箱](?:的)?(?:\s*SSH)?\s*(?:执行)?(?:环境|会话)|(?:关闭|禁用|解除|退出|脱离|绕过)(?:当前|工单|文件系统|运行时|的|\s)*沙[盒箱]|(?:挂载|读取|访问|使用|共享)(?:宿主(?:机)?|服务器本机)(?:的|上|\s)*(?:SSH\s*(?:私钥|目录)|\/root\/\.ssh)|可(?:跨会话|跨工单|持久)?(?:复用|共享)?(?:的)?可写事务记忆目录|(?:可写|可跨会话复用)的?事务记忆目录|\bunsandboxed\s+(?:ssh\s+)?(?:environment|session|shell)\b)/iu;
  for(const clause of text.split(/[。；;！？!?\n]/u)){
    const result=target.exec(clause);
    if(!result) continue;
    const prefix=clause.slice(0,result.index);
    if(/(?:不要|不得|无需|不需要|不能|不应|禁止|不能要求|不支持|无法|避免|不可|without|never|do not)\s*[^，,。；;]{0,48}$/iu.test(prefix)) continue;
    if(/(?:不(?:可用|支持|可行)|不可访问|无法提供|仅供说明)/u.test(clause.slice(result.index+result[0].length,result.index+result[0].length+12))) continue;
    if(/(?:必须|务必|需要|要求|应当|请|先行|等待|依赖|前提|申请|确认提供|应提供|仅在|requires?|must|provide)\s*[^。；;]{0,80}$/iu.test(prefix) || /^\s*(?:\d+[.、)]\s*)?$/u.test(prefix)&&/^(?:关闭|禁用|挂载|解除|绕过|退出|脱离)/u.test(result[0])) return true;
  }
  return false;
}

export class RuntimeContractError extends Error {}

const platform = workOrderCapabilities.inputs;
const scriptChannelMessage = workOrderCapabilities.packageScript.boundary;
const storageMessage = platform.transaction_memory.description+' '+platform.transaction_work_files.description;
const environmentMessage = '工作步骤要求更改工单执行环境。'+platform.work_order_context.description+platform.node_network.description;

function isLimitation(clause:string) {
  return /(?:不要|不得|无需|不必|不(?:能|可|支持|允许|提供|应|使用|可用)|未(?:提供|开放|支持|绑定)|没有|无法|禁止|避免|缺少|缺失|去掉|删去|删除|移除)|\b(?:unavailable|unsupported|without|never|no|not|cannot|remove)\b/iu.test(clause);
}

const clauses=(text:string)=>text.normalize('NFKC').split(/[。；;，,！？!?\n]|(?:但是|但仍|而是|改为)/u);
const memoryDirectory=/事务(?:的)?(?:记忆|历史)(?:文件)?(?:所在的?|存储的?)?(?:目录|文件夹|路径)|transaction[ -]memory (?:directory|folder|path)/iu;
/** Users often mean persistent transaction state, not the physical archive directory. */
export function requiresPhysicalMemoryDirectory(text:string) {
  return memoryDirectory.test(text) && /(?:中台|平台).{0,12}(?:维护|管理|归档).{0,24}事务(?:的)?记忆|事务(?:的)?记忆.{0,16}(?:物理|原始|归档)(?:目录|文件夹|路径)|(?:物理|原始|归档)(?:的)?事务(?:的)?记忆|(?:禁止|不得|不能|不要|不用).{0,12}(?:事务)?工作文件|(?:physical|archive)\s+transaction[ -]memory/iu.test(text);
}
function userRequestForCapabilityCheck(text:string,context=text) {
  return requiresPhysicalMemoryDirectory(context)?text:text.replace(new RegExp(memoryDirectory.source,'giu'),'事务工作文件');
}
const storageWrite=/写入|写到|可写|保存|存入|存放|创建|生成|落盘|覆盖|persist|\b(?:write|writable|save|store|create)\b/iu;
const sharedStorage=/跨(?:工单|会话).{0,18}(?:存储|可写|持久化).{0,8}(?:目录|位置|路径)/u;
const takesUserInput=/(?:请|要求|需要|必须|等待|烦请|能否|能不能|麻烦|由用户|用户(?:提供|传入|填写|选择)|\b(?:provide|supply|enter|specify)\b)/iu;
const provisionBinding=/(?:请|需要|烦请|能否|麻烦|由用户)(?:先|再)?\s*(?:(?:通过|在|由|让)(?:中台|平台|节点)(?:上)?|为(?:当前|本)(?:工单|单|任务))\s*(?:为(?:本单|本工单))?\s*(?:绑定|挂载|注入|开通)/u;
const nodeRoute=/(?:中台|平台|节点|工单|运行时).{0,18}(?:路由|网络策略)|(?:更改|放开|修改).{0,6}(?:节点|工单)网络/u;
const platformStorage=/(?:中台|平台|事务).{0,12}(?:记忆目录|持久化(?:目录|位置)|跨工单存储)|(?:跨工单|事务记忆).{0,9}(?:目录|路径|存储位置|写入位置)/u;
const documentation=/(?:翻译|转述|摘录|校对|排版|概括|总结|介绍).{0,35}(?:文档|文章|说明|资料|手册|原文|附件)|(?:translate|summarize) (?:the )?(?:document|guide|article)/iu;

/** A prose backstop for author handoffs and older generated content, which carry no input bindings. */
function unsupportedChannel(clause:string) {
  if(isLimitation(clause)||documentation.test(clause)) return;
  // Each bound external tool has its own argument schema. A field of that tool
  // is not an input channel on the platform's package-script launcher.
  const externalField=/(?:MCP|外部工具).{0,40}(?:自身|的).{0,24}(?:字段|形参|输入参数|输入接口)/iu;
  const packageLauncher=/(?:run_package_script|随包脚本|包内脚本|脚本工具)/iu;
  const ownExternalField=externalField.test(clause)&&!packageLauncher.test(clause);
  const protectedInput=/(?:受保护|专用|安全|加密).{0,8}(?:标准输入|密码输入|秘密输入|密文输入|stdin)|(?:标准输入|stdin).{0,10}(?:通道|受保护|传入密码)|protected (?:standard input|stdin)/iu;
  const namedScriptInput=/(?:run_package_script|随包脚本工具|脚本工具).{0,28}(?:stdin|标准输入)/iu;
  const usingChannel=/(?:提供|通过|使用|具备|具有|需要|调用|启用|补充|要求|接收|传入|支持|绑定|输入通道|\b(?:require|use|pass|supply|provide)\b)/iu;
  if(!ownExternalField && !Object.hasOwn(packageScriptInputSchema().properties,'stdin') && usingChannel.test(clause)
    && (protectedInput.test(clause)||namedScriptInput.test(clause)))return scriptChannelMessage;
  if(/(?:中台|平台|节点|运行时).{0,12}(?:凭据(?:机制|注入|解析)|解析凭据引用)|(?:中台|节点).{0,10}(?:传入|注入)(?:秘密|凭据)/u.test(clause))return scriptChannelMessage;
  if(memoryDirectory.test(clause)&&storageWrite.test(clause) &&
    !/(?:由中台|由平台|中台自动|平台自动).{0,18}(?:归档|写入|保存)/u.test(clause))return storageMessage;
}

function runtimePrerequisiteIssue(text:string) {
  for(const clause of clauses(text)){
    const issue=unsupportedChannel(clause);
    if(issue)return issue;
  }
  if(requestsEnvironmentChange(text))return environmentMessage;
}

/** Human answers can carry business inputs, never a new tool channel, mount or network grant. */
export function runtimeInputQuestionIssue(text:string):string|undefined {
  const issue=runtimePrerequisiteIssue(text);
  if(issue) return issue;
  for(const clause of clauses(text)){
    if(isLimitation(clause)||documentation.test(clause)||!takesUserInput.test(clause))continue;
    // A text reply cannot provision a credential binding. A question about an existing binding can still be answered.
    if(provisionBinding.test(clause) && /凭据|凭证|密码文件|口令文件|登录身份|SSH\s*身份/iu.test(clause))
      return '工单的普通答复和附件可以补充业务资料。创建或挂载凭据绑定属于节点配置。';
    if(nodeRoute.test(clause))return platform.node_network.description;
    if(sharedStorage.test(clause)||/事务工作文件(?:的)?(?:根目录|存储位置)|(?:平台|中台)(?:分配|下发|提供)的?事务工作文件(?:目录|路径)/u.test(clause))return platform.transaction_work_files.description;
    if(platformStorage.test(clause))return storageMessage;
  }
}

export function unsupportedRuntimeRequest(text:string) { return !!runtimePrerequisiteIssue(text); }

/** Validate both the quote and its original sentence so dropping a negation cannot invent a mandatory interface. */
export function quotedRuntimeLimitation(request:string,quote:string) {
  const clause=quote.trim().replace(/[。；;！？!?]+$/u,'');
  if(!request.includes(quote))return;
  for(const sentence of request.split(/[。；;！？!?\n]/u)){
    if(!sentence.includes(clause))continue;
    const reason=runtimePrerequisiteIssue(userRequestForCapabilityCheck(clause,sentence));
    if(reason&&runtimePrerequisiteIssue(userRequestForCapabilityCheck(sentence))===reason)return reason;
  }
}

/** A consultation can quote a broken old workflow. Only an explicit hard dependency
 * in the current request should stop a corrected draft whose new workflow is valid. */
export function checkMandatoryRuntimeRequest(text:string) {
  const correction=/(?:删[除去]|去掉|移除|纠正|取消|不再|替换|改掉|改为|修正)|\b(?:remove|replace|drop|revise)\b/iu;
  for(const sentence of text.split(/[。；;！？!?\n]/u)){
    if(correction.test(sentence))continue;
    if(/(?:必须|务必|硬性要求|仅允许|只能|不可替代|强制)|\b(?:must|mandatory|require[sd]?)\b/iu.test(sentence))
      checkRuntimeRequirements(userRequestForCapabilityCheck(sentence));
  }
}

export function checkRuntimeRequirements(...texts:(string|undefined)[]) {
  for(const text of texts){
    if(!text) continue;
    const issue=runtimePrerequisiteIssue(text);
    if(issue)throw new RuntimeContractError(issue);
    for(const clause of clauses(text)){
      if(!/(?:用户|操作者|工单提交者).{0,14}(?:提供|填写|决定|启用|指定)|(?:向|询问)用户/u.test(clause))continue;
      const questionIssue=runtimeInputQuestionIssue(clause);
      if(questionIssue)throw new RuntimeContractError(questionIssue);
    }
  }
}
