import { mkdir } from 'node:fs/promises';
import { probeNativeImageSkill } from '../../../../packages/codex-runtime/src/native-image-session.js';
import { probeNativeTask } from '../../../../packages/codex-runtime/src/native-task-session.js';

const imageSkill = {
  id:'codex.imagegen',label:'Codex 原生图像生成',
  description:'使用节点登录的 Codex 创作图片，可把原图或排好尺寸与文字的 PNG 交付给本次任务。',
};
type Availability = {available:boolean;reason?:string};
type Probe = typeof probeNativeImageSkill;

export function nativeImageEnabled() {
  return !['0','false','off'].includes((process.env.MG_CODEX_NATIVE_IMAGE_ENABLED??'').trim().toLowerCase());
}
export function nativeRuntimeEnabled() {
  return !['0','false','off'].includes((process.env.MG_CODEX_NATIVE_RUNTIME_ENABLED??'').trim().toLowerCase());
}

/** The node and the control plane share the local Codex installation in this deployment. */
export class NativeSkillCatalog {
  private cache?: {expires:number;value:Promise<Availability>};
  private runtimeCache?: {expires:number;value:Promise<Availability>};
  constructor(private workspacePath:string,private probe:Probe=probeNativeImageSkill,private probeRuntime:typeof probeNativeTask=probeNativeTask) {}
  async runtime() {
    if(!nativeRuntimeEnabled()) return {runtime:'codex',available:false,reason:'管理员已暂停节点的原生 Codex 会话。'};
    if(!this.runtimeCache || Date.now()>=this.runtimeCache.expires) {
      this.runtimeCache={expires:Date.now()+60_000,value:this.inspect(this.probeRuntime)};
    }
    return {runtime:'codex',...await this.runtimeCache.value};
  }
  async list() {
    if(!nativeImageEnabled()) return [{...imageSkill,available:false,reason:'管理员已暂停节点原生生图。'}];
    if(!this.cache || Date.now()>=this.cache.expires) {
      const value=this.inspect(this.probe);
      this.cache={expires:Date.now()+60_000,value};
    }
    return [{...imageSkill,...await this.cache.value}];
  }
  private async inspect(probe:(options:{workspacePath:string;signal:AbortSignal})=>Promise<Availability>):Promise<Availability> {
    try {
      await mkdir(this.workspacePath,{recursive:true,mode:0o700});
      const {available,reason}=await probe({workspacePath:this.workspacePath,signal:AbortSignal.timeout(12_000)});
      return {available,...(reason?{reason}:{})};
    } catch {
      return {available:false,reason:'暂时无法读取节点的 Codex 原生能力，请检查节点和登录状态。'};
    }
  }
}
