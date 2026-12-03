import { containsCredential, privateName } from './credential-text.js';
import { fileName, hash } from './files.js';
import { canRunPackageScript } from '../../codex-runtime/src/native-package-scripts.js';

export type PackageScript = {path:string;content:string};
export type ScriptEntry = {path:string;sha256:string};
export const maxScripts=32, maxScriptBytes=128*1024;
const maxScriptTotal=512*1024;

/** Existing drafts predate the explicit file list. Recognize a direct request to ship a script. */
export function requestsBundledScript(...texts:string[]) {
  return texts.flatMap(t=>t.split(/[。！？；，,;\n]/u)).some(clause=>{
    if(/(?:不(?:必|需要|要|再)?|无需|取消|删除|去掉|移除)\s*(?:在[^，。]{0,14})?(?:内置|随包|打包|附带)|\b(?:no|without|remove|omit|do not|don't)\s+(?:an?\s+|the\s+)?(?:bundl|embed|ship|include)/iu.test(clause)) return false;
    return /(?:内置|随包|包内(?:提供|生成|创建)|打包|附带).{0,36}脚本|脚本.{0,16}(?:随包|封入包|打入包|放入包|放在包内)|\b(?:bundle[ds]?|embed(?:ded)?|ship|include)\b.{0,32}\bscripts?\b/iu.test(clause);
  });
}

/** Follow the user's edits in order so a continuation cannot silently drop a required file. */
export function requiresBundledScript(texts:string[]) {
  let required=false;
  for(const clause of texts.flatMap(text=>text.split(/[。！？；，,;\n]/u))){
    if(/(?:不(?:再)?(?:需要|要|用)|无需|删除|去掉|移除|取消)\s*(?:在[^，。]{0,14})?(?:内置|随包|包内)?(?:的)?脚本|\b(?:remove|omit|without)\s+(?:the |a |an )?(?:bundled |embedded )?script/iu.test(clause))required=false;
    else if(requestsBundledScript(clause))required=true;
  }
  return required;
}

export function checkScriptInvocation(config:{useRuntimeNative?:boolean;bundledScriptPaths?:string[];workOrderScriptPaths?:string[]},paths:string[],...steps:string[]) {
  const invoked=config.workOrderScriptPaths??[];
  checkScriptPaths(invoked);
  if(invoked.some(path=>!config.bundledScriptPaths?.includes(path)))
    throw new Error('工单调用的脚本必须列在该包的 bundledScriptPaths 中。');
  // Earlier drafts expressed file use only in prose. A request to deliver an executable is separate.
  const explicit=steps.flatMap(t=>t.split(/[。；，,;\n]/u)).some(clause=>
    !/(?:不必|不需|不要|无需|禁止|不得|do not|never|without).{0,10}(?:调用|执行|运行|run|invoke)/iu.test(clause) &&
    /(?:调用|执行|运行)\s*(?:此|该|这个)?(?:随包|内置|包内)(?:的)?[^，。]{0,16}脚本|(?:run|invoke|execute) (?:the |a |its )?(?:bundled|embedded|packaged) script\b/iu.test(clause));
  if(!invoked.length&&!explicit) return;
  if(!config.useRuntimeNative) throw new Error('工单需要调用随包脚本，请在组装页开启运行时原生会话后再生成。仅随包交付源文件可保持当前设置。');
  const unsupported=invoked.filter(path=>!canRunPackageScript(path));
  if(unsupported.length || paths.length && paths.every(path=>!canRunPackageScript(path)))
    throw new Error('工单脚本工具尚不能直接调用 '+(unsupported.length?unsupported:paths).join('、')+'。当前支持 .py、.sh、.js、.mjs 和 .cjs，其他格式仍可作为源文件随包交付。');
}

export function checkScriptPaths(paths:readonly string[]) {
  if(paths.length>maxScripts) throw new Error('随包脚本文件过多。');
  const seen=new Set<string>();
  for(const path of paths) {
    if(typeof path!=='string' || !path.startsWith('scripts/')) throw new Error('随包脚本应存放在 scripts/ 下。');
    const name=fileName(path.slice('scripts/'.length));
    if(name.trim()!==name || name!==name.normalize('NFC') || Buffer.byteLength(name)>200 || Buffer.from(name).toString('utf8')!==name ||
      /[\x7f~]/.test(name) || privateName.test(name) || /^(?:conin\$|conout\$|com[¹²³]|lpt[¹²³])(?:\.|$)/i.test(name))
      throw new Error('随包脚本文件名无效或属于凭据文件。');
    const key=name.toLowerCase();
    if(seen.has(key)) throw new Error('随包脚本文件名重复。');
    seen.add(key);
  }
}

export function checkedScripts(files:PackageScript[],requiredPaths:readonly string[]=[]) {
  checkScriptPaths(files.map(f=>f.path));
  const paths=new Set(files.map(f=>f.path));
  for(const path of requiredPaths) if(!paths.has(path)) throw new Error('请提交工作说明要求的随包脚本文件及正文：'+path);
  let total=0;
  return files.map(({path,content})=>{
    if(typeof content!=='string' || !content.trim() || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(content) ||
      Buffer.from(content).toString('utf8')!==content) throw new Error('随包脚本必须包含有效的 UTF-8 源文件正文。');
    const size=Buffer.byteLength(content);
    total+=size;
    if(size>maxScriptBytes || total>maxScriptTotal) throw new Error('随包脚本字节数超过限制。');
    if(containsCredential(path,content)) throw new Error('随包脚本包含疑似凭据，请通过运行环境传入。');
    return {path,content,sha256:hash(content)};
  });
}

export function scriptManifest(build:Record<string,unknown>):ScriptEntry[] {
  if(build.scripts===undefined) return [];
  if(!Array.isArray(build.scripts) || build.scripts.length>maxScripts || build.scripts.some(entry=>!entry ||
    typeof entry.path!=='string' || typeof entry.sha256!=='string' || !/^[a-f0-9]{64}$/.test(entry.sha256) || Object.keys(entry).length!==2))
    throw new Error('随包脚本清单无效。');
  checkScriptPaths(build.scripts.map(entry=>entry.path));
  return build.scripts;
}
