import Ajv from 'ajv';
import { TransactionWorkFileError } from '../../agent-protocol/src/transaction-work-files.js';
import { AssemblyPlatformLimitError, ImageBudgetConfigurationError } from './image-limits.js';
import Ajv2019 from 'ajv/dist/2019.js';
import Ajv2020 from 'ajv/dist/2020.js';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { safeId, sha256 } from './native-image-store.js';
import { TaskRpcTimeout, type ServerReply, type TaskRpc } from './native-task-rpc.js';
import { quiesceManagedTask } from './native-managed-task.js';
import { packageScriptTool, temporaryInputTool } from './native-package-scripts.js';
import { transactionFileTools } from './native-transaction-files.js';
import { checkoutTransactionWork, commitTransactionWork } from './transaction-work.js';
import { disabledFeatures, isolationCheck, launchTask, nativeNetworkMode, nativeWebSearch, permissionProfile, readTaskAccount,
  refreshTaskAccount, taskCwd, taskHome } from './native-task-sandbox.js';
import { bindTurn, claimSlot, collectOutputs, inTaskArea, replaySlot, requestDigest, saveResult, skillName, taskRoot, textLimit,
  type GeneratedImage } from './native-task-store.js';
import { checkSignal, NativeTaskError, object, TaskFault, wire, type NativeTaskEvent, type NativeTaskInput,
  type NativeTaskResult, type NativeTaskTool, type Wire } from './native-task-types.js';

export { NativeTaskError } from './native-task-types.js';
export type { NativeTaskEvent, NativeTaskFile, NativeTaskInput, NativeTaskResult, NativeTaskTool } from './native-task-types.js';
type Probe = {workspacePath:string; signal?:AbortSignal};
type Emit = (event:NativeTaskEvent) => void;
const namespace = 'middleground';
const instructions = '根据本次用户目标自行选择可用的原生工具、Skill 和获准的企业工具。任务资料在 inputs/，最终交付目录是 /work/outputs/final/。放入该目录及其子目录的普通文件会自动出现在工单下载清单中，文件格式由任务决定。过程文件放在交付目录外；纯文字成果直接答复。需要外部企业操作时使用本工单提供的 middleground 工具。工单网络取决于节点策略，文件工作区由中台分配。工单答复不能切换沙盒、挂载宿主目录或改变网络策略。若包中沿用了这类环境要求，请使用当前授权能完成的步骤，报告实际阻塞和观测结果。最终答复说明实际完成的工作及需要用户处理的事项。';
const operatorError = (e:unknown, submitted:boolean) => e instanceof NativeTaskError ? e :
  e instanceof AssemblyPlatformLimitError ? e.wrap(new NativeTaskError(e.message,!submitted)) :
  new NativeTaskError(e instanceof TaskFault||e instanceof ImageBudgetConfigurationError||e instanceof TransactionWorkFileError ? e.message : '无法核验或保存本次 Codex 原生任务。', !submitted);
function ready<T>() {
  let resolve!: (v:T) => void, reject!: (e:Error) => void;
  const promise = new Promise<T>((done,failed) => { resolve=done; reject=failed; });
  void promise.catch(() => undefined);
  return {promise,resolve,reject};
}

/** A fresh session is safe only before the model has received the work order. */
async function retryStartup<T>(run:()=>Promise<T>,safeToRetry:()=>boolean,signal?:AbortSignal,onRetry?:(attempt:number,method:string)=>void):Promise<T> {
  let attempts=0;
  for(;;){
    try { return await run(); }
    catch(error){
      if(!(error instanceof TaskRpcTimeout)||!safeToRetry()||signal?.aborted)throw error;
      if(attempts>=2)throw new TaskFault('Codex 初始化未完成，已自动重试 2 次（'+error.method+'）；本次工单尚未开始执行。');
      attempts++;
      onRetry?.(attempts,error.method);
      try {await delay(attempts*250,undefined,{signal});} catch(e){checkSignal(signal);throw e;}
      checkSignal(signal);
    }
  }
}

async function connect(rpc:TaskRpc, input:Pick<NativeTaskInput,'skills'|'allowImage'>, search:string, networkMode:ReturnType<typeof nativeNetworkMode>, emit:Emit) {
  const init = await rpc.initialize();
  if (init.codexHome !== taskHome || init.platformOs !== 'linux') throw new TaskFault('Codex 未确认独立的 Linux 任务环境。');
  const config = wire((await rpc.call('config/read',{cwd:taskCwd,includeLayers:false})).config);
  const features = wire(config.features);
  const network = wire(wire(wire(config.permissions)[permissionProfile]).network);
  const proxy=networkMode==='proxy';
  if (config.default_permissions !== permissionProfile || config.web_search !== search || config.cli_auth_credentials_store !== 'ephemeral' ||
      features.network_proxy !== proxy || network.enabled !== true || (proxy && (network.mode !== 'full' || network.allow_local_binding !== false ||
      network.allow_upstream_proxy !== false || wire(network.domains)['*'] !== 'allow')) ||
      disabledFeatures.some(name => features[name] !== false) || Object.keys(wire(config.mcp_servers)).length ||
      (input.allowImage === false && features.image_generation !== false))
    throw new TaskFault('Codex 未确认任务权限、工具范围或临时登录设置。');
  const isolation = await rpc.call('command/exec',{cwd:taskCwd,permissionProfile,command:['/usr/bin/python3','-c',isolationCheck(networkMode)],timeoutMs:10_000,outputBytesCap:512});
  if (isolation.exitCode !== 0 || String(isolation.stdout).trim() !== 'task-scope-ok')
    throw new TaskFault('当前节点未通过原生命令的文件、网络和进程权限检查。');
  let account = await readTaskAccount();
  const controls = async (method:string, p:Wire): Promise<ServerReply | undefined> => {
    if (method === 'currentTime/read') return {result:{currentTimeAt:Math.floor(Date.now()/1000)}};
    if (method === 'attestation/generate') return {error:{code:-32601,message:'Client attestation is unavailable'}};
    if (method === 'account/chatgptAuthTokens/refresh') {
      if (p.previousAccountId != null && p.previousAccountId !== account.chatgptAccountId)
        throw new TaskFault('Codex 请求刷新其他账号的登录。');
      account = await refreshTaskAccount(account);
      return {result:account};
    }
  };
  rpc.onRequest = async (method,p) => await controls(method,p) ?? denyRequest(method);
  const login = await rpc.call('account/login/start',{type:'chatgptAuthTokens',...account});
  if (login.type !== 'chatgptAuthTokens' || wire((await rpc.call('account/read',{refreshToken:false})).account).type !== 'chatgpt')
    throw new TaskFault('节点 Codex 账号未能登录本次原生会话。');
  const skills = await rpc.call('skills/list',{cwds:[taskCwd],forceReload:true});
  const group = Array.isArray(skills.data) && skills.data.map(wire).find(g => g.cwd === taskCwd);
  if (!group || !Array.isArray(group.skills) || (Array.isArray(group.errors) && group.errors.length))
    throw new TaskFault('Codex 未能读取本次工单的技能目录。');
  const expected = new Set((input.skills ?? []).map(s => skillName(s.id)));
  const systems:string[] = [];
  for (const skill of group.skills.map(wire).filter(s => s.enabled === true)) {
    const {name,scope,path} = skill;
    if (typeof name !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(name)) throw new TaskFault('Codex 返回了未知来源的技能。');
    if (scope === 'system' && path === taskHome+'/skills/.system/'+name+'/SKILL.md' && (name !== 'imagegen' || input.allowImage !== false)) systems.push(name);
    else if (scope !== 'repo' || path !== taskCwd+'/.agents/skills/'+name+'/SKILL.md' || !expected.delete(name))
      throw new TaskFault('Codex 发现了本工单范围外的技能。');
  }
  if (!systems.length || expected.size) throw new TaskFault('节点的系统技能或本工单授权的 Skill 未能加载。');
  emit({stage:'ready',message:'工单文件权限检查通过，命令网络采用'+(proxy?'节点代理':'节点直连')+'。可用系统 Skill 包括 '+systems.join('、')+'。网页搜索模式为 '+search+'。'});
  return controls;
}
function denyRequest(method:string): ServerReply {
  const stop = new TaskFault('原生任务需要当前工单尚未授予的工具、权限或用户答复。');
  if (['item/commandExecution/requestApproval','item/fileChange/requestApproval'].includes(method)) return {result:{decision:'decline'},stop};
  if (['applyPatchApproval','execCommandApproval'].includes(method)) return {result:{decision:'denied'},stop};
  if (method === 'item/permissions/requestApproval') return {result:{permissions:{},scope:'turn'},stop};
  return {error:{code:-32601,message:'This operation requires a job grant'},stop};
}
function prepareTools(tools:NativeTaskTool[]) {
  const options = {strict:false,validateFormats:false,addUsedSchema:false};
  const ajv = new Ajv(options), v2019 = new Ajv2019(options), v2020 = new Ajv2020(options);
  return new Map(tools.map(tool => {
    try {
      const dialect = String(tool.inputSchema.$schema ?? '');
      const validate = (dialect.includes('2020-12') ? v2020 : dialect.includes('2019-09') ? v2019 : ajv).compile(tool.inputSchema);
      if ('$async' in validate) throw new Error();
      return [tool.name,{tool,validate}] as const;
    } catch { throw new TaskFault('已授权工具 '+tool.name+' 的参数定义无效。'); }
  }));
}
function toolBridge(tools:ReturnType<typeof prepareTools>, threadId:string, turn:Promise<string>, finished:() => boolean, signal?:AbortSignal) {
  const replies = new Map<string,{signature:string;reply:Promise<ServerReply>}>();
  const blocked = () => ({result:{success:false,contentItems:[{type:'inputText',text:'The job does not authorize this tool call.'}]},
    stop:new TaskFault('原生任务请求的企业工具、参数或调用范围未经授权。')});
  async function invoke(p:Wire):Promise<ServerReply> {
    const {tool:name,callId} = p;
    if (p.threadId !== threadId || p.namespace !== namespace || typeof name !== 'string' || !safeId(callId) ||
      !object(p.arguments) || !tools.has(name)) return blocked();
    if (p.turnId !== await turn || finished()) return blocked();
    checkSignal(signal);
    const args = p.arguments, entry = tools.get(name)!;
    const json = JSON.stringify(args);
    if (Buffer.byteLength(json) > 256*1024 || !entry.validate(args)) {
      entry.tool.onInvalidArguments?.(callId);
      return blocked();
    }
    const sign = sha256(JSON.stringify([name,json])), old = replies.get(callId);
    if (old) return old.signature === sign ? old.reply : blocked();
    const call = async ():Promise<ServerReply> => {
      try {
        const result = await entry.tool.invoke(args,callId);
        const text = typeof result === 'string' ? result : JSON.stringify(result ?? null);
        if (Buffer.byteLength(text) > 2*1024*1024) throw new Error();
        return {result:{success:true,contentItems:[{type:'inputText',text}]}};
      } catch {
        return {result:{success:false,contentItems:[{type:'inputText',text:'The granted tool could not complete this request.'}]},
          stop:new TaskFault('已授权工具 '+name+' 未能完成调用，请核对工单授权和工具回执。')};
      }
    };
    const reply = call();
    replies.set(callId,{signature:sign,reply});
    return reply;
  }
  return invoke;
}
async function requestUserInput(p:Wire, invoke:(args:Wire) => Promise<ServerReply>):Promise<ServerReply> {
  const questions = Array.isArray(p.questions) ? p.questions.map(wire) : [];
  if (!safeId(p.itemId) || !questions.length || questions.some(q => q.isSecret === true || typeof q.question !== 'string' || !q.question.trim()))
    return denyRequest('item/tool/requestUserInput');
  const question = questions.map(q => {
    const options = Array.isArray(q.options) ? q.options.map(wire).flatMap(o => typeof o.label === 'string' ? [o.label] : []) : [];
    return String(q.question)+(options.length ? '\n可选项为 '+options.join('、')+'。' : '');
  }).join('\n\n');
  const reply = await invoke({threadId:p.threadId,turnId:p.turnId,callId:'ask-'+sha256(p.itemId),namespace,tool:'ask_user',
    arguments:{question,...(typeof questions[0].header === 'string' && questions[0].header ? {title:questions[0].header} : {})}});
  if (reply.stop) return {result:{answers:{}},stop:reply.stop};
  // The granted host callback records the pending question. Only a later real user answer can resume the job.
  return {result:{answers:{}}};
}

type Item = {type:string;id:string;name:string;text?:string;phase?:unknown;status?:unknown;savedPath?:string;failed:boolean};
function compactItem(value:unknown): Item {
  const data = wire(value);
  if (!safeId(data.id) || typeof data.type !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]{0,79}$/.test(data.type))
    throw new TaskFault('Codex 工具项目标识无效。');
  const text = data.type === 'agentMessage' && typeof data.text === 'string' ? data.text : undefined;
  if (text !== undefined && Buffer.byteLength(text) > textLimit) throw new TaskFault('Codex 原生回复超过 512 KiB。');
  return {type:data.type,id:data.id,name:data.type === 'dynamicToolCall' && typeof data.tool === 'string' && /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(data.tool) ? data.tool : data.type,
    text,phase:data.phase,status:data.status,savedPath:typeof data.savedPath === 'string' && data.savedPath.length <= 4096 ? data.savedPath : undefined,
    failed:data.failure != null || data.status === 'failed' || data.success === false};
}
type Notice = {turnId:string;action:'start'|'end';item:Item} | {turnId:string;action:'finish';ok:boolean;items:Item[]} |
  {turnId:string;action:'retry'|'error'};
function watch(threadId:string,allowImage:boolean,emit:Emit) {
  const result = ready<{text:string;images:GeneratedImage[]}>();
  let turnId:string | undefined, finished = false, finalText = '', lastText = '';
  const early:Notice[] = [], seen = new Set<string>(), images = new Map<string,GeneratedImage>();
  function item(i:Item, action:'start'|'end') {
    if (seen.has(action+':'+i.id)) return;
    seen.add(action+':'+i.id);
    if (seen.size > 8192) throw new TaskFault('原生回合的工具项目数超过记录上限。');
    const label = i.name === i.type ? i.name : i.type+' · '+i.name;
    emit({stage:action === 'start' ? 'item_started' : 'item_completed',message:label+(action === 'start' ? ' 已开始。' : i.failed ? ' 执行失败。' : ' 已结束。'),
      threadId,turnId,itemId:i.id,tool:i.name,itemType:i.type});
    if (i.type === 'imageGeneration' && !allowImage) throw new TaskFault('节点已关闭本工单的原生生图权限。');
    if (action !== 'end') return;
    if (i.type === 'agentMessage' && i.text && i.phase !== 'commentary') { lastText=i.text; if(i.phase === 'final_answer') finalText=i.text; }
    if (i.type === 'imageGeneration' && !i.failed) {
      if (i.status !== 'completed' || !i.savedPath) throw new TaskFault('原生图片工具缺少成功状态或原图保存位置。');
      images.set(i.id,{itemId:i.id,savedPath:i.savedPath});
    }
  }
  function apply(event:Notice) {
    if (event.turnId !== turnId || finished) return;
    try {
      if (event.action === 'error') throw new TaskFault('Codex 未能完成本次原生回合。');
      if (event.action === 'retry') { emit({stage:'retrying',message:'Codex 正在恢复当前回合的连接。',threadId,turnId}); return; }
      if (event.action === 'start' || event.action === 'end') { item(event.item,event.action); return; }
      if (event.action === 'finish') {
        if (!event.ok) throw new TaskFault('Codex 原生回合没有成功终态。');
        for (const i of event.items) item(i,'end');
        finished = true; result.resolve({text:finalText || lastText,images:[...images.values()]});
      }
    } catch(e) { finished=true; result.reject(e instanceof TaskFault ? e : new TaskFault('原生项目回执无效。')); }
  }
  return {result:result.promise,finished:() => finished,bind(id:string) { turnId=id; for(const e of early) apply(e); early.length=0; },
    notice(method:string,p:Wire) {
      if (finished || p.threadId !== threadId || !['turn/completed','turn/failed','error','item/started','item/completed'].includes(method)) return;
      const turn=wire(p.turn), id=method === 'turn/completed' ? turn.id : p.turnId;
      if (!safeId(id) || (method === 'turn/completed' && p.turnId !== undefined && p.turnId !== id))
        throw new TaskFault('Codex 原生回执未标明正确轮次。');
      if (turnId && id !== turnId) return;
      const event:Notice = method === 'turn/completed' ? {action:'finish',turnId:id,ok:turn.status === 'completed' && turn.error == null,
        items:Array.isArray(turn.items) ? turn.items.map(compactItem) : []} : method === 'turn/failed' || method === 'error' ?
        {action:p.willRetry === true ? 'retry' : 'error',turnId:id} :
        {action:method === 'item/started' ? 'start' : 'end',turnId:id,item:compactItem(p.item)};
      if (turnId) apply(event);
      else if (early.length < 256) early.push(event);
      else throw new TaskFault('Codex 在确认轮次前返回了过多项目。');
    }};
}

/** Readiness exercises the actual sandbox and login, without starting a thread or spending a model turn. */
export async function probeNativeTask(input:Probe):Promise<{available:boolean;reason?:string}> {
  try {
    checkSignal(input.signal);
    const root = await taskRoot(input.workspacePath), search = nativeWebSearch(), networkMode=nativeNetworkMode();
    await retryStartup(()=>inTaskArea(root,{},async(work,home) => {
      const rpc = await launchTask(work,home,true,search,networkMode,input.signal);
      try { await connect(rpc,{},search,networkMode,() => {}); } finally { await rpc.close(); }
    }),()=>true,input.signal);
    checkSignal(input.signal);
    return {available:true};
  } catch(e) { return {available:false,reason:operatorError(e,false).message}; }
}

export async function runNativeTask(input:NativeTaskInput):Promise<NativeTaskResult> {
  let submitted = false, events = Promise.resolve();
  const emit:Emit = e => { events = events.then(() => input.onEvent?.(e)).catch(() => undefined); };
  try {
    checkSignal(input.signal);
    const digest = requestDigest(input), root = await taskRoot(input.workspacePath);
    const cached = await replaySlot(root,digest);
    if (cached) {
      checkSignal(input.signal);
      emit({stage:'cached',message:'已按摘要复用本步骤的原生回复和文件。',threadId:cached.threadId,turnId:cached.turnId});
      return cached;
    }
    const allowImage = input.allowImage !== false, search = nativeWebSearch(), networkMode=nativeNetworkMode();
    return await retryStartup(()=>inTaskArea(root,input,async(work,home) => {
      const checkout=input.transactionWork?await checkoutTransactionWork(work,input.transactionWork):undefined;
      const rpc = await launchTask(work,home,allowImage,search,networkMode,input.signal), bound = ready<string>();
      let validated:{threadId:string;turnId:string;startedAt:number;text:string;images:GeneratedImage[]};
      try {
        const control = await connect(rpc,input,search,networkMode,emit);
        const scriptTool=packageScriptTool(input.packageScripts??[],rpc,(scriptExecution,itemId)=>emit({stage:'package_script_completed',
          message:'随包脚本 '+scriptExecution.path+' 已退出，退出码 '+scriptExecution.exitCode+'。',itemId,scriptExecution}),
          (scriptIssue,itemId)=>emit({stage:'package_script_issue',message:{
            invalid_arguments:'脚本参数未通过校验，未交给运行时执行。',
            execution_unconfirmed:'运行时未能确认脚本执行请求。',
            exit_unconfirmed:'运行时返回了响应，其中缺少有效的脚本退出状态。',
          }[scriptIssue.code],itemId,scriptIssue}));
        const tools=prepareTools([...(input.tools??[]),...(scriptTool?[scriptTool,temporaryInputTool(work)]:[]),...transactionFileTools(input,work)]);
        const dynamicTools = tools.size ? [{type:'namespace',name:namespace,description:'本工单授权的企业工具和工单操作。',tools:
          [...tools.values()].map(({tool}) => ({type:'function',name:tool.name,description:tool.description,inputSchema:tool.inputSchema}))}] : [];
        const thread = await rpc.call('thread/start',{cwd:taskCwd,runtimeWorkspaceRoots:[taskCwd],approvalPolicy:'never',
          permissions:permissionProfile,ephemeral:true,config:{'features.memories':false},developerInstructions:instructions,dynamicTools});
        const threadId = wire(thread.thread).id, sandbox=wire(thread.sandbox);
        if (!safeId(threadId) || thread.cwd !== taskCwd || thread.approvalPolicy !== 'never' || wire(thread.activePermissionProfile).id !== permissionProfile ||
            sandbox.type !== 'workspaceWrite' || sandbox.networkAccess !== true || JSON.stringify(thread.runtimeWorkspaceRoots) !== JSON.stringify([taskCwd]))
          throw new TaskFault('Codex 未确认本工单的执行目录和命名权限配置。');
        const generated = join(home,'generated_images',threadId);
        try { await lstat(generated); throw new TaskFault('原生工具的会话目录已存在，无法确认文件来源。'); }
        catch(e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
        const tracker = watch(threadId,allowImage,emit), invoke = toolBridge(tools,threadId,bound.promise,tracker.finished,input.signal);
        rpc.onNotice = tracker.notice;
        rpc.onRequest = async (method,p) => {
          if (method === 'item/tool/call') return invoke(p);
          if (method === 'item/tool/requestUserInput' && tools.has('ask_user')) return requestUserInput(p,invoke);
          const reply = await control(method,p);
          if (reply) return reply;
          emit({stage:'authorization_required',message:'Codex 需要工单授权或人工答复。',threadId,
            ...(safeId(p.turnId) ? {turnId:p.turnId} : {}),...(safeId(p.itemId) ? {itemId:p.itemId} : {})});
          return denyRequest(method);
        };
        checkSignal(input.signal);
        submitted = true;
        await claimSlot(root,digest,threadId);
        const startedAt = Date.now();
        const response = await rpc.call('turn/start',{threadId,input:[{type:'text',text:input.prompt,text_elements:[]}]});
        const turnId = wire(response.turn).id;
        if (!safeId(turnId)) throw new TaskFault('Codex 未确认本次原生轮次。');
        rpc.interrupt = {threadId,turnId};
        await bindTurn(root,digest,threadId,turnId);
        emit({stage:'turn_started',message:'Codex 开始处理本次任务。',threadId,turnId});
        bound.resolve(turnId); tracker.bind(turnId);
        const finished = await rpc.wait(tracker.result);
        await rpc.finishRequests();
        rpc.interrupt = undefined;
        validated = {threadId,turnId,startedAt,...finished};
      } finally {
        bound.reject(new TaskFault('原生任务已结束。'));
        await rpc.close(); // Quiesce the task process tree before reading ordinary outputs.
        await quiesceManagedTask(work);
      }
      const {threadId,turnId,startedAt,text,images} = validated;
      const files = await collectOutputs(work,home,threadId,turnId,images,startedAt);
      if (!text.trim() && !files.length) throw new TaskFault('Codex 没有返回文字或可核验的交付文件。');
      if(input.transactionWork&&checkout){
        checkSignal(input.signal);
        const saved=await commitTransactionWork(work,input.transactionWork,checkout);
        if(saved.changed)emit({stage:'transaction_work_saved',message:'事务工作文件已保存 '+saved.changed+' 项变更，版本 '+saved.revision+'。',threadId,turnId});
      }
      const result = {threadId,turnId,text,files};
      await saveResult(root,digest,result);
      emit({stage:'turn_completed',message:'Codex 已完成任务，已核验 '+files.length+' 个文件。',threadId,turnId});
      checkSignal(input.signal);
      return result;
    }),()=>!submitted,input.signal,(attempt,method)=>emit({stage:'initialization_retry',
      message:'Codex 启动时响应超时（'+method+'），工单尚未开始，正在重试（'+attempt+'/2）。'}));
  } catch(e) { throw operatorError(e,submitted); }
  finally {
    if (input.signal && !input.signal.aborted) {
      const abort = ready<void>(), wake = () => abort.resolve();
      input.signal.addEventListener('abort',wake,{once:true});
      try { await Promise.race([events,abort.promise]); }
      finally { input.signal.removeEventListener('abort',wake); }
    } else if (!input.signal?.aborted) await events;
  }
}
