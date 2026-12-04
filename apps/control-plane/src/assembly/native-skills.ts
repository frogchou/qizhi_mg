import type { NodeManagerClient } from '../registry/registry.service.js';

const imageSkill = {
  id:'codex.imagegen',label:'Codex 原生图像生成',
  description:'使用节点登录的 Codex 创作图片，可把原图或排好尺寸与文字的 PNG 交付给本次任务。',
};
type Availability = {available:boolean;reason?:string};

export function nativeImageEnabled() {
  return !['0','false','off'].includes((process.env.MG_CODEX_NATIVE_IMAGE_ENABLED??'').trim().toLowerCase());
}
export function nativeRuntimeEnabled() {
  return !['0','false','off'].includes((process.env.MG_CODEX_NATIVE_RUNTIME_ENABLED??'').trim().toLowerCase());
}

/** Read capabilities from the same execution account that runs work orders. */
export class NativeSkillCatalog {
  private cache?: {expires:number;value:Promise<Availability>};
  private runtimeCache?: {expires:number;value:Promise<Availability>};
  constructor(private readonly node:Pick<NodeManagerClient,'probeNative'>) {}
  async runtime() {
    if(!nativeRuntimeEnabled()) return {runtime:'codex',available:false,reason:'管理员已暂停节点的原生 Codex 会话。'};
    if(!this.runtimeCache || Date.now()>=this.runtimeCache.expires) {
      this.runtimeCache={expires:Date.now()+60_000,value:this.inspect('runtime')};
    }
    return {runtime:'codex',...await this.runtimeCache.value};
  }
  async list() {
    if(!nativeImageEnabled()) return [{...imageSkill,available:false,reason:'管理员已暂停节点原生生图。'}];
    if(!this.cache || Date.now()>=this.cache.expires) {
      const value=this.inspect('image');
      this.cache={expires:Date.now()+60_000,value};
    }
    return [{...imageSkill,...await this.cache.value}];
  }
  private async inspect(kind:'runtime'|'image'):Promise<Availability> {
    try {
      if (this.node.probeNative) return await this.node.probeNative(kind);
    } catch { /* Availability stays unknown until the node answers. */ }
    return {available:false,reason:'暂时无法读取节点执行账号的 Codex 能力，请检查节点连接和版本。'};
  }
}
