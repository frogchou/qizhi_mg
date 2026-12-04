import { posix } from 'node:path';
import { pngDimensions } from '../../codex-runtime/src/png.js';
import { fileName, hash, localPath } from './files.js';
import { recordedImageSource, type ProviderTurn } from './native-lineage.js';
import type { Action, NativeDeliverable, NativeFile, NativeReply } from './sdk.js';
import { object } from './types.js';

type Row=Record<string,unknown>;
type Finish=Extract<Action,{kind:'finish'}>;
export type NativeHandoff={files:NativeDeliverable[]; preview:boolean; legacy:boolean; fields?:Row; review?:string; issue?:string};
const issue=(message:string):never=>{throw new Error(message);};

// Only these two virtual output prefixes are equivalent to the runtime's output-relative name.
function outputName(raw:string) {
  const name=raw.replace(/^\/work\/outputs\/|^outputs\//,'');
  return localPath(name).split('/').map(fileName).join('/').normalize('NFC');
}
function named(file:NativeFile,requested:string) {
  const path=outputName(requested),original=localPath(file.sourceName??file.name).normalize('NFC');
  return path===file.name.normalize('NFC')||path===original||path===posix.basename(original);
}
/** When a business program echoes the registered virtual path, export using the platform's single safe filename. */
export function canonicalNativeExports(value:unknown,files:NativeFile[]) {
  if(!object(value)||value.kind!=='finish'||!Array.isArray(value.runtimeArtifacts))return value;
  return {...value,runtimeArtifacts:value.runtimeArtifacts.map((entry:unknown)=>{
    if(!object(entry)||typeof entry.name!=='string'||!/[\\/]/.test(entry.name))return entry;
    const file=files.find(f=>f.ref===entry.ref);
    return file&&named(file,entry.name)?{...entry,name:file.name}:entry;
  })};
}
function resolveFile(value:unknown,current:NativeFile[],all:NativeFile[]) {
  const f=typeof value==='string'?(all.some(file=>file.ref===value)?{ref:value}:{name:value}):value;
  if(!object(f)||f.name===undefined&&f.ref===undefined||f.ref!==undefined&&typeof f.ref!=='string'||
    f.name!==undefined&&typeof f.name!=='string'||f.sha256!==undefined&&(typeof f.sha256!=='string'||!/^[a-f0-9]{64}$/.test(f.sha256)))
    return issue('交接清单缺少有效的文件名、引用或摘要。');
  const candidates=(f.ref===undefined?current:all).filter(file=>(f.ref===undefined||file.ref===f.ref)&&
    (f.name===undefined||named(file,f.name as string))&&(f.sha256===undefined||file.sha256===f.sha256));
  if(candidates.length!==1)return issue('交接清单的文件名、引用或摘要不能唯一匹配本次工单的文件。');
  return candidates[0];
}
const publicRef=({name,ref,mediaType,sha256,nativeImage,sourceName}:NativeFile):NativeFile=>
  ({name,ref,mediaType,sha256,...(nativeImage?{nativeImage}:{}),...(sourceName?{sourceName}:{})});

function layoutPassed(value:unknown) {
  if(value===true)return true;
  if(!object(value)||Object.values(value).some(v=>v===false))return false;
  return value.passed===true||['glyphCoverage','boundsChecked','noOverlap'].every(key=>value[key]===true);
}
type Declaration={file:unknown;inspection?:unknown;source?:unknown;caption?:string;layout?:boolean;width?:unknown;height?:unknown};
function declaration(value:unknown):Declaration {
  if(typeof value==='string')return {file:value};
  if(!object(value))return issue('原生会话的成品指定无效。');
  if(value.caption!==undefined&&typeof value.caption!=='string'||value.layoutChecked!==undefined&&value.layoutChecked!==true)
    return issue('交接清单的成品检查要求无效。');
  return {file:value,inspection:value.inspection,source:value.derivedFrom,caption:value.caption as string|undefined,
    layout:value.layoutChecked===true,width:value.width,height:value.height};
}

/** Read only explicitly designated files. Names resolve in the latest round; an earlier round requires its exact issued ref. */
export async function inspectNativeHandoff(text:string,current:NativeFile[],all:NativeFile[],read:(file:NativeFile)=>Promise<Buffer>,
  grantedInputHashes:readonly string[]=[],providerTurn?:ProviderTurn,legacyFormats=true):Promise<NativeHandoff|undefined> {
  let data:unknown;
  try{data=JSON.parse(text);}catch{return;}
  if(!object(data))return;
  if(!legacyFormats&&(!Array.isArray(data.deliverables)||!data.deliverables.every(file=>
    typeof file==='string'||object(file)&&(typeof file.name==='string'||typeof file.ref==='string'))))return;
  const img=object(data.image)?data.image:undefined;
  const preview=legacyFormats&&data.intent==='preview';
  // An older sealed image handoff named the single finished file and the separate inspection record.
  // A background requests later host rendering and has no session-finished output at this point.
  const legacy=data.deliverables===undefined&&preview&&!!img&&
    (img.kind==='wallpaper'||img.kind==='provided'&&typeof img.name==='string'&&/\.png$/i.test(img.name));
  if(!legacy&&data.deliverables===undefined)return;
  const fields=object(data.fields)?data.fields:undefined;
  try{
    let declarations:Declaration[];
    if(legacy&&img){
      let caption:string|undefined;
      if(img.kind==='wallpaper'){
        if(!current.some(f=>f.nativeImage===true))return issue('本轮缺少生成底图的原生工具回执。');
        if(typeof fields?.content!=='string'||!fields.content.trim()||typeof fields.author!=='string'||!fields.author.trim())
          return issue('交接记录缺少用于逐字核对题字的原文和署名。');
        caption=fields.content.trim()+'\n—— '+fields.author.trim();
      }
      if(!img.inspection)return issue('会话指定的成品缺少检查文件引用。');
      declarations=[{file:img,inspection:img.inspection,source:img.derivedFrom,caption,layout:img.kind==='wallpaper',
        width:img.width,height:img.height}];
    }else{
      if(!Array.isArray(data.deliverables)||data.deliverables.length>32)
        return issue('成品清单需要使用数组，最多列出 32 个明确交付的文件。');
      declarations=data.deliverables.map(file=>legacyFormats?declaration(file):{file});
    }
    const result:NativeDeliverable[]=[],primary=new Set<string>(),internal=new Set<string>(),names=new Set<string>();
    const bytesFor=async(file:NativeFile)=>{
      const bytes=await read(file);
      if(hash(bytes)!==file.sha256)return issue('成品或检查记录与签发的摘要不一致。');
      return bytes;
    };
    for(const d of declarations){
      const file=resolveFile(d.file,current,all),nameKey=file.name.normalize('NFC').toLowerCase();
      if(primary.has(file.ref)||names.has(nameKey))return issue('交接清单重复指定成品或导出名称。');
      primary.add(file.ref);names.add(nameKey);
      if(legacy&&img?.kind==='provided'&&!grantedInputHashes.includes(file.sha256))
        return issue('供图与本次工单已授权输入文件的摘要不符。');
      const bytes=await bytesFor(file),item:NativeDeliverable={...publicRef(file),sizeBytes:bytes.length};
      if(file.mediaType==='image/png'||/\.png$/i.test(file.name)){
        if(file.mediaType!=='image/png'||!/\.png$/i.test(file.name))return issue('成品的 PNG 扩展名与媒体类型不一致。');
        const {w,h}=pngDimensions(bytes,'export');item.dimensions={width:w,height:h};
      }
      if(d.width!==undefined&&d.width!==item.dimensions?.width||d.height!==undefined&&d.height!==item.dimensions?.height)
        return issue('成品像素尺寸与交接清单不符。');
      if(d.source!==undefined){
        // A running native session can hash the provider PNG before its platform ref is issued.
        const byDigest=object(d.source)&&Object.keys(d.source).length===1&&typeof d.source.sha256==='string'?d.source.sha256:undefined;
        const candidates=byDigest?current.filter(f=>f.nativeImage&&f.sha256===byDigest):[];
        if(byDigest&&(!/^[a-f0-9]{64}$/.test(byDigest)||candidates.length!==1))return issue('上游素材的摘要不能唯一匹配本轮原生工具回执。');
        const source=byDigest?candidates[0]:resolveFile(d.source,current,all);
        if(source.ref===file.ref)return issue('成品不能将自身登记为上游素材。');
        await bytesFor(source);
        item.declaredSource=publicRef(source);
        item.sourceEvidence={kind:'handoff',sha256:hash(text)};
        internal.add(source.ref);
      }
      const requiresNativeSource=legacy&&img?.kind==='wallpaper';
      if(!file.nativeImage&&(requiresNativeSource||item.dimensions&&item.declaredSource?.nativeImage&&current.some(f=>f.ref===item.declaredSource?.ref))){
        if(!item.dimensions)return issue('历史成品缺少宿主解码的 PNG。');
        const recorded=await recordedImageSource({file,bytes,files:current,read:bytesFor,fields:fields!,review:data.review,turn:providerTurn});
        if(recorded){
          await bytesFor(recorded.source);
          if(item.declaredSource&&recorded.source.ref!==item.declaredSource.ref)return issue('交接与文件登记的底图引用不同。');
          item.declaredSource=publicRef(recorded.source);item.sourceEvidence=recorded.evidence;
          internal.add(recorded.source.ref);
        }
        if(requiresNativeSource&&!current.some(f=>f.nativeImage&&f.ref===item.declaredSource?.ref))return issue('成品缺少可关联至本轮原生底图回执的来源记录。');
      }
      if(d.inspection!==undefined){
        const evidence=resolveFile(d.inspection,current,all);
        if(evidence.ref===file.ref||evidence.mediaType!=='application/json')return issue('成品检查需要独立的 JSON 记录。');
        internal.add(evidence.ref);
        const evidenceBytes=await bytesFor(evidence);
        if(evidenceBytes.length>128*1024)return issue('成品检查记录超过 128 KiB。');
        let report:unknown;
        try{report=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(evidenceBytes));}
        catch{return issue('成品检查文件不是有效的 UTF-8 JSON。');}
        if(!object(report)||report.sha256!==file.sha256||report.bytes!==bytes.length)
          return issue('检查记录的文件摘要、字节数与实际成品不符。');
        if(item.dimensions&&(report.decoded!==true||report.format!=='png'||report.width!==item.dimensions.width||report.height!==item.dimensions.height))
          return issue('检查记录与宿主解码的成品尺寸或格式不符。');
        if(legacy&&!item.dimensions)return issue('本次预览的图片缺少宿主解码验证。');
        if(d.caption!==undefined&&report.caption!==d.caption)return issue('成品检查记录中的题字与定稿不符。');
        if((d.layout||report.layoutChecked!==undefined)&&!layoutPassed(report.layoutChecked))return issue('成品检查记录未通过排版核验。');
        item.inspection={name:evidence.name,ref:evidence.ref,sha256:evidence.sha256,
          ...(typeof report.caption==='string'&&report.caption.length<=4000?{caption:report.caption}:{}),
          ...(layoutPassed(report.layoutChecked)?{layoutChecked:true}:{})};
      }else if(d.caption!==undefined||d.layout)return issue('交接清单的内容检查缺少具名检查记录。');
      result.push(item);
    }
    if([...primary].some(ref=>internal.has(ref)))return issue('交接清单同时将同一文件指定为成品与内部素材或检查记录。');
    return {files:result,preview,legacy,fields,...(preview&&result.length&&typeof data.review==='string'?{review:data.review}:{})};
  }catch(error){
    return {files:[],preview,legacy,issue:error instanceof Error?error.message.slice(0,500):'原生会话交付文件未通过核验。'};
  }
}

export function exposeHandoff(reply:NativeReply,handoff:NativeHandoff|undefined):NativeReply {
  return handoff?{...reply,deliverables:handoff.files,...(handoff.issue?{deliveryIssue:handoff.issue}:{})}:reply;
}
const missing=new Set(['image_unverified','artifact_unverified','delivery_unverified']);
export const missingNativeDelivery=(output:Row)=>missing.has(String(output.status));

/** A review belongs to this verified preview. Public receipts and submission fields belong to the external tool. */
function withPreviewReview<T extends Row>(output:T,handoff:NativeHandoff):T {
  if(!handoff.preview||handoff.issue||!handoff.files.length||!handoff.review?.trim())return output;
  const links:string[]=[];
  let review=handoff.review.trim();
  if(review.length>32000||/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(review))return output;
  review=review.replace(/!?\[([^\]\r\n]*)\]\(\s*<?([^<>\s()]+)>?\s*(?:["'][^"'\r\n]*["']\s*)?\)/g,(_link,label:string,href:string)=>{
    if(/[<>\[]/.test(label))return '';
    if(/^https?:\/\//i.test(href)){
      try{
        const url=new URL(href);
        if(/\/(?:work\/outputs\/|v1\/tasks\/[^/]+\/artifacts(?:\/|$))/i.test(decodeURIComponent(url.pathname)))return '';
        if(!url.username&&!url.password&&label.length&&url.hostname&&!/^(?:localhost|127\.|\[::1\])/i.test(url.hostname)){
          links.push('['+label+']('+url.href+')');return '\u0001'+(links.length-1)+'\u0002';
        }
      }catch{/* Preserve the label of a malformed public citation as plain text. */}
      return label;
    }
    try{if(handoff.files.some(f=>named(f,decodeURIComponent(href))))return label;}
    catch{/* A sandbox-only or foreign path has no public download URL. */}
    return '';
  });
  review=review.replace(/(?:\/work\/outputs\/|\boutputs\/)([^\s\])>，；。！？、【】]+)/gu,(_path,name:string)=>{
    try{return handoff.files.find(f=>named(f,decodeURIComponent(name)))?.name??'';}catch{return '';}
  });
  // Reject unresolved markup, executable links, filesystem references and status claims before displaying any prose.
  if(/[<>\u0000\u0003-\u0008\u000b\u000c\u000e-\u001f]|\]\s*(?:\(|\[)|^\s*\[[^\]]+\]:|(?:\/work\/|(?:^|[\s(])outputs\/|(?:javascript|data|file):)/im.test(review))return output;
  const publicText=review.replace(/\u0001(\d+)\u0002/g,(_token,n:string)=>links[Number(n)]??'');
  const labels=publicText.replace(/\]\(https?:\/\/[^\s)]+\)/gi,']').normalize('NFKC').replace(/[*_`~\u200b-\u200f\u2060\ufeff]/g,'');
  if(/(?:已(?:经)?|成功|正式|完成了?|顺利|自动)[ \t]*(?:(?:成功|正式|实际|完成|对外|公开)[ \t]*){0,2}(?:向[^，,。；;\r\n]{1,24})?(?:发布|发表|上架|入库|提交|上传|推送|付款|支付|发送|创建(?:记录|条目))|(?:发布|发表|上架|提交|入库|上传|付款|支付|发送)[ \t]*(?:成功|完成|完毕|编号|回执)|(?:quote[ -]?id|submission[ -]?id|receipt[ -]?id)[ \t]*[:=：]|\b(?:published|submitted|uploaded|payment succeeded|transaction completed|sent successfully)\b/i.test(labels))return output;
  review=publicText.trim();
  if(!review||typeof output.answer==='string'&&output.answer.includes(review))return output;
  return {...output,answer:[typeof output.answer==='string'?output.answer:'','审阅稿\n'+review].filter(Boolean).join('\n\n')};
}

/** A failed legacy artifact check can become a preview only. Construct the public answer from the actual files and validated fields. */
export function previewOutput(output:Row,handoff:NativeHandoff,includeReview=true) {
  if(!handoff.preview||handoff.issue||!handoff.files.length||!missing.has(String(output.status))&&output.status!=='preview')
    return issue('当前交接没有可恢复的预览交付。');
  const fields=object(output.fields)?output.fields:undefined;
  if(handoff.legacy){
    if(!fields||!handoff.fields||Object.entries(fields).some(([key,value])=>typeof value!=='string'||
      typeof handoff.fields?.[key]!=='string'||value!==(handoff.fields[key] as string).trim())||
      Object.entries(handoff.fields).some(([key,value])=>typeof value==='string'&&value.trim()&&!Object.hasOwn(fields,key)))
      return issue('业务程序核过的定稿字段与原生会话指定的不一致。');
  }
  const details=Object.entries(fields??{}).filter(([,v])=>typeof v==='string').map(([k,v])=>k+'：'+v);
  const descriptions=handoff.files.map(f=>f.name+(f.dimensions?'（'+f.dimensions.width+' × '+f.dimensions.height+' PNG）':''));
  const evidence=Array.isArray(output.evidence)?output.evidence:undefined;
  const citations=(evidence??[]).filter(object).filter(e=>typeof e.source==='string'&&typeof e.excerpt==='string')
    .map(e=>String(e.source)+'：“'+String(e.excerpt)+'”');
  const preview={status:'preview',answer:['预览附件：'+descriptions.join('、'),details.join('\n'),citations.join('\n')].filter(Boolean).join('\n\n'),
    ...(fields?{fields}:{}),...(evidence?{evidence}:{}),...(handoff.legacy?{image:handoff.files[0].name}:{})};
  return includeReview?withPreviewReview(preview,handoff):preview;
}

function selectDeclaredFinish(action:Finish,handoff?:NativeHandoff,legacyFormats=true):Finish {
  if(legacyFormats&&missingNativeDelivery(action.output)&&!action.runtimeArtifacts?.length&&!action.artifacts?.length&&(!handoff||handoff.issue||!handoff.preview)){
    const answer=handoff?.issue??(action.output.status==='image_unverified'?'缺少与实际图片字节一致的完整解码或成品检查结果。':'当前交付缺少已核验的成品。');
    return {kind:'finish',output:{status:action.output.status,answer,
      ...(object(action.output.fields)?{fields:action.output.fields}:{}),...(Array.isArray(action.output.evidence)?{evidence:action.output.evidence}:{})}};
  }
  if(!handoff)return action;
  if(handoff.issue)return issue('原生会话的成品交接未通过核验：'+handoff.issue);
  const exports=action.runtimeArtifacts??[],selected=exports.filter(e=>handoff.files.some(f=>f.ref===e.ref));
  if(handoff.preview&&missing.has(String(action.output.status))&&!exports.length&&!action.artifacts?.length){
    return {...action,output:previewOutput(action.output,handoff),runtimeArtifacts:handoff.files.map(({ref,name})=>({ref,name}))};
  }
  if(exports.length&&(!selected.length||handoff.files.some(f=>!selected.some(e=>e.ref===f.ref))))return issue('程序选择的文件缺少会话指定的成品。');
  if(selected.some(e=>e.render&&handoff.files.some(f=>f.ref===e.ref&&f.inspection)))
    return issue('经过检查的定稿不能在归档时再次排版。');
  if(handoff.preview&&action.output.status==='preview'){
    action={...action,output:withPreviewReview(action.output,handoff)};
    if(!exports.length&&!action.artifacts?.length)return {...action,runtimeArtifacts:handoff.files.map(({ref,name})=>({ref,name}))};
  }
  return {...action,...(exports.length?{runtimeArtifacts:selected}:{})};
}

/** Links from older packages select only independently collected output bytes. Never open a link. */
function linkedOutputPaths(text:string) {
  const paths=new Set<string>();
  for(const match of text.matchAll(/\]\((?:sandbox:)?(?:\/work\/outputs\/|outputs\/)([^)\r\n]+)\)/gu)){
    try { paths.add(decodeURIComponent(match[1]).normalize('NFC')); } catch { /* Malformed link. */ }
  }
  return paths;
}

export function selectNativeFinish(action:Finish,handoff?:NativeHandoff,legacyFormats=true,reply?:NativeReply):Finish {
  const selected=selectDeclaredFinish(action,handoff,legacyFormats);
  if(!reply||legacyFormats&&missingNativeDelivery(selected.output))return selected;
  const directoryMode=reply.artifacts.some(file=>file.sourceName?.startsWith('final/'));
  const links=directoryMode||handoff?new Set<string>():linkedOutputPaths(reply.text);
  // A later round may replace the same logical final file after a clarification.
  const latest=new Map<string,NativeFile>();
  for(const file of reply.artifacts){
    const path=(file.sourceName??file.name).normalize('NFC');
    if(path.startsWith('final/')||(!file.nativeImage&&links.has(path)))latest.set(path,file);
  }
  if(!latest.size)return selected;
  const finalRefs=new Set(Array.from(latest.values(),file=>file.ref));
  const declared=selected.runtimeArtifacts??[];
  const exports=declared.filter(entry=>!directoryMode||finalRefs.has(entry.ref));
  const omitted=new Set(declared.filter(entry=>!exports.includes(entry)).map(entry=>'outputs/'+entry.name));
  const key=(name:string)=>name.normalize('NFC').toLowerCase();
  const taken=new Set([...selected.artifacts??[],...exports].map(item=>key(item.name)));
  const items=selected.delivery?.items.filter(item=>item.kind!=='file'||!omitted.has(item.path));
  for(const file of latest.values()){
    let entry=exports.find(item=>item.ref===file.ref);
    if(!entry){
      let name=file.name, suffix=2;
      while(taken.has(key(name))){
        const prefix=String(suffix++)+'-', ext=posix.extname(file.name);
        name=fileName(prefix+posix.basename(file.name,ext).slice(0,180-prefix.length-ext.length)+ext);
      }
      taken.add(key(name));
      entry={ref:file.ref,name};
      exports.push(entry);
    }
    const path='outputs/'+entry.name;
    if(items&&!items.some(item=>item.kind==='file'&&item.path===path))items.push({kind:'file',path});
  }
  return {...selected,runtimeArtifacts:exports,...(items?{delivery:{version:1,items}}:{})};
}
