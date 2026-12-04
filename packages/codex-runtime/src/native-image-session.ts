import { AssemblyPlatformLimitError, ImageBudgetConfigurationError, nodeImageLimits } from './image-limits.js';
import { codexEnvironment, codexUserHome } from './index.js';
import { checkCancellation, NativeImageAppServer, record } from './native-image-app-server.js';
import {
  claimTurn, ImageFault, invocationRoot, NativeImageSessionError, persistResult, previousResult, readNativePng, recordTurn,
  safeId, samePath, sha256, prepareImageSources, type NativeImageResult,
} from './native-image-store.js';

export { nativeImageByteLimit, NativeImageSessionError } from './native-image-store.js';
export type NativeImageEvent = {stage:string;message:string;threadId?:string;turnId?:string;itemId?:string};
type ProbeInput = {workspacePath:string;signal?:AbortSignal};
type RunInput = ProbeInput & {prompt:string;onEvent?:(event:NativeImageEvent)=>void|Promise<void>};
const imageInstructions='请按用户的画面描述，仅调用一次系统 imagegen 的内置图像生成工具。让工具保存原始 PNG。若生成失败，请结束本轮。';

function publicError(e:unknown,submitted:boolean) {
  if(e instanceof NativeImageSessionError) return e;
  if(e instanceof AssemblyPlatformLimitError)return e.wrap(new NativeImageSessionError(e.message,!submitted));
  const message=e instanceof ImageFault||e instanceof ImageBudgetConfigurationError ? e.message : '无法读取或保存本次原生图片任务。';
  return new NativeImageSessionError(message,!submitted);
}
async function withServer<T>(signal:AbortSignal|undefined,work:(server:NativeImageAppServer,cwd:string)=>Promise<T>) {
  const env=codexEnvironment(), cwd=codexUserHome(env);
  const server=await NativeImageAppServer.open(cwd,env,signal);
  try { return await work(server,cwd); } finally { await server.close(); }
}
/** A local capability probe. It never starts a thread, a model turn or a generation. */
export async function probeNativeImageSkill(input:ProbeInput):Promise<{available:boolean;reason?:string}> {
  try {
    checkCancellation(input.signal);
    nodeImageLimits();
    await withServer(input.signal,(server,cwd)=>server.discover(cwd));
    return {available:true};
  } catch(e) { return {available:false,reason:publicError(e,false).message}; }
}

type Notice =
  | {kind:'finish';turnId:string;ok:boolean}
  | {kind:'error'|'retry'|'unauthorized';turnId:string}
  | {kind:'image';turnId:string;itemId:string;completed:boolean;path?:string};

/** Keep only the fields needed to correlate a native image. A notification can arrive before the turn/start reply. */
function notice(method:string,params:Record<string,unknown>,threadId:string):Notice|undefined {
  if(params.threadId!==threadId) return;
  const turn=record(params.turn);
  if(method==='turn/completed' && (!safeId(turn.id) || (params.turnId!==undefined && params.turnId!==turn.id))) {
    throw new ImageFault('Codex 图片完成事件的轮次标识不符。');
  }
  const turnId=method==='turn/completed' ? turn.id : (params.turnId??turn.id);
  if(!safeId(turnId)) return;
  if(method==='turn/completed') return {kind:'finish',turnId,ok:turn.status==='completed' && turn.error==null};
  if(method==='turn/failed' || method==='error') return {kind:params.willRetry===true?'retry':'error',turnId};
  if(method!=='item/completed' && method!=='item/started') return;
  const item=record(params.item);
  if(item.type!=='imageGeneration') {
    if(['agentMessage','userMessage','reasoning','plan','contextCompaction'].includes(String(item.type))) return;
    return {kind:'unauthorized',turnId};
  }
  if(!safeId(item.id)) return {kind:'error',turnId};
  const completed=method==='item/completed';
  if(completed && (item.status!=='completed' || item.failure!=null || typeof item.savedPath!=='string' ||
    !item.savedPath || item.savedPath.length>4096)) return {kind:'error',turnId};
  return {kind:'image',turnId,itemId:item.id,completed,...(completed?{path:item.savedPath as string}:{})};
}

function watchTurn(threadId:string,emit:(event:NativeImageEvent)=>void) {
  let turnId:string|undefined, itemId:string|undefined, path:string|undefined;
  let terminal=false;
  const early:Notice[]=[];
  let finish!: (image:{itemId:string;path:string})=>void, reject!: (reason:ImageFault)=>void;
  const result=new Promise<{itemId:string;path:string}>((done,fail)=>{finish=done;reject=fail;});
  void result.catch(()=>undefined);
  function fail(message:string) { terminal=true; reject(new ImageFault(message)); }
  function apply(event:Notice) {
    if(terminal || event.turnId!==turnId) return;
    const ids={threadId,turnId};
    switch(event.kind) {
      case 'finish':
        terminal=true;
        if(!event.ok) fail('Codex 图片轮次执行失败，未收到成功终态。');
        else if(!itemId) fail('Codex 已结束本轮，但没有调用原生生图工具，请核对节点上的工具调度配置。');
        else if(!path) fail('Codex 已启动生图工具，但未返回已保存的 PNG 文件。');
        else finish({itemId,path});
        break;
      case 'error': fail('本轮原生图片生成失败。'); break;
      case 'unauthorized': fail('Codex 图片会话尝试使用未授权的工具。'); break;
      case 'retry': emit({stage:'retrying',message:'Codex 正在重新连接当前图片任务。',...ids}); break;
      case 'image':
        if((itemId && itemId!==event.itemId) || (path && event.completed && path!==event.path)) {
          fail('同一图片请求返回了多个生成项目。');
          break;
        }
        itemId=event.itemId;
        if(event.completed) path=event.path;
        emit({stage:event.completed?'image_completed':'image_started',message:event.completed?'原生工具已保存图片。':'原生工具正在生成图片。',...ids,itemId});
        break;
    }
  }
  return {
    observe(method:string,params:Record<string,unknown>) {
      const event=notice(method,params,threadId);
      if(!event || terminal) return;
      if(turnId) apply(event);
      else if(early.length<64) early.push(event);
      else fail('Codex 在确认图片轮次前返回了过多事件。');
    },
    bind(id:string) { turnId=id; for(const event of early) apply(event); early.length=0; },
    result,
  };
}

/** Reuse the same platform-owned workspace for every retry of one approved job and prompt. */
export async function runNativeImage(input:RunInput):Promise<NativeImageResult> {
  let submitted=false;
  // Activity delivery is ordered. A slow/broken activity sink must not replay or hold the billable operation.
  let events=Promise.resolve();
  const emit=(event:NativeImageEvent)=>{ events=events.then(()=>input.onEvent?.(event)).catch(()=>undefined); };
  try {
    if(typeof input.prompt!=='string' || !input.prompt.trim() || input.prompt.length>32_000) throw new ImageFault('原生图片提示词为空或超出长度上限。');
    checkCancellation(input.signal);
    const root=await invocationRoot(input.workspacePath);
    const digest=sha256(input.prompt);
    const cached=await previousResult(root,digest);
    if(cached) {
      const {threadId,turnId,itemId}=cached;
      emit({stage:'cached',message:'已复用校验通过的原生图片。',threadId,turnId,itemId});
      return cached;
    }
    nodeImageLimits();
    return await withServer(input.signal,async (server,cwd)=>{
      const skill=await server.discover(cwd);
      const thread=await server.call('thread/start',{
        cwd,approvalPolicy:'never',sandbox:'read-only',ephemeral:true,
        developerInstructions:imageInstructions+' 本次工单的图片交付目录为 '+root+'。',
        config:{'features.memories':false,skills:{include_instructions:true,config:[...skill.disabledSkills,{path:skill.path,enabled:true}]}},
      });
      const threadId=record(thread.thread).id;
      const sandbox=record(thread.sandbox);
      if(!safeId(threadId) || typeof thread.cwd!=='string' || !samePath(thread.cwd,cwd) || thread.approvalPolicy!=='never' ||
        sandbox.type!=='readOnly' || sandbox.networkAccess!==false) throw new ImageFault('Codex 未确认图片任务的工作目录和只读权限。');
      const existing=await prepareImageSources(root,skill.home,threadId);
      checkCancellation(input.signal);
      const tracker=watchTurn(threadId,emit);
      server.observe=tracker.observe;
      submitted=true;
      await claimTurn(root,digest,threadId);
      const startedAt=Date.now();
      const response=await server.call('turn/start',{threadId,input:[
        {type:'text',text:input.prompt,text_elements:[]},
        {type:'skill',name:'imagegen',path:skill.path},
      ]});
      const turnId=record(response.turn).id;
      if(!safeId(turnId)) throw new ImageFault('Codex 未确认本次原生图片轮次。');
      server.interruptTarget={threadId,turnId};
      await recordTurn(root,digest,threadId,turnId);
      emit({stage:'turn_started',message:'已提交原生图片生成。',threadId,turnId});
      tracker.bind(turnId);
      const image=await server.waitFor(tracker.result);
      server.interruptTarget=undefined;
      const png=await readNativePng(root,skill.home,threadId,image.path,startedAt,{cwd,existing});
      const result={png,threadId,turnId,itemId:image.itemId};
      await persistResult(root,digest,result);
      checkCancellation(input.signal);
      emit({stage:'verified',message:'原生 PNG 图片已通过校验。',threadId,turnId,itemId:image.itemId});
      return result;
    });
  } catch(e) { throw publicError(e,submitted); }
}
