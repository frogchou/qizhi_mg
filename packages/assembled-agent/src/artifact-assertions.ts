import { decodePng } from '../../codex-runtime/src/png.js';
import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { contentBytes, hash } from './files.js';
import type { Artifact } from './sdk.js';

const obj={additionalProperties:false} as const;
const color=Type.String({pattern:'^#[0-9a-fA-F]{6}$'}),unit=Type.Number({minimum:0,maximum:1});
const area=Type.Object({box:Type.Tuple([unit,unit,unit,unit]),color,minPixels:Type.Optional(Type.Integer({minimum:0})),maxPixels:Type.Optional(Type.Integer({minimum:0}))},obj);
const dimension=Type.Integer({minimum:1}),dimensions={width:dimension,height:dimension},png=Type.Literal('png');
const pixelChecks={ratio:Type.Tuple([dimension,dimension]),opaque:Type.Boolean(),colors:Type.Array(color,{minItems:1,maxItems:32,uniqueItems:true}),
  regions:Type.Array(area,{minItems:1,maxItems:16})};
const spec=Type.Union([
  Type.Object({format:Type.Literal('text'),contains:Type.Array(Type.String({minLength:1,maxLength:2000}),{minItems:1,maxItems:16})},obj),
  Type.Object({format:Type.Literal('sha256'),digest:Type.String({pattern:'^[a-f0-9]{64}$'})},obj),
  Type.Object({format:png,...dimensions},obj),
  Type.Object({format:png,...pixelChecks},obj),
  Type.Object({format:png,...dimensions,...pixelChecks},obj),
]);
export function artifactSpec(path:string,value:unknown) {
  if (!/^\/artifacts\/(?:0|[1-9]\d?)$/.test(path)||!Value.Check(spec,value)) throw new Error('实际制品断言的路径或字节校验参数无效。');
  if(value.format==='text'&&value.contains.some(s=>!s.trim()))throw new Error('实际文本制品必须检查非空白的内容。');
  if('regions' in value&&value.regions.some(r=>r.box[0]>=r.box[2]||r.box[1]>=r.box[3]||(r.minPixels===undefined&&r.maxPixels===undefined)||(r.minPixels??0)>(r.maxPixels??Infinity)))
    throw new Error('实际 PNG 像素断言需有效区域和像素数量范围。');
  return value;
}
type Bytes={content:string;encoding:Artifact['encoding'];raw:Buffer;png?:ReturnType<typeof decodePng>;pixelDigest?:string};
const fileCache=new WeakMap<Artifact,Bytes>();
function readBytes(file:Artifact) {
  const cached=fileCache.get(file);
  if(cached?.content===file.content&&cached.encoding===file.encoding)return cached;
  const data:Bytes={content:file.content,encoding:file.encoding,raw:contentBytes(file)};
  fileCache.set(file,data);
  return data;
}
export function verifyArtifact(file:Artifact|undefined,path:string,wanted:unknown) {
  const check=artifactSpec(path,wanted);
  if(!file)throw new Error(path+' 缺少实际制品。');
  const data=readBytes(file),raw=data.raw;
  if(check.format==='text'){
    const text=new TextDecoder('utf-8',{fatal:true}).decode(raw);
    if(!check.contains.every(t=>text.includes(t)))throw new Error(path+' 实际文本制品缺少要求的内容。');
  }else if(check.format==='sha256'){
    if(hash(raw)!==check.digest)throw new Error(path+' 实际制品字节摘要不符。');
  }else{
    const {w,h,pixels,exact8}=data.png??=decodePng(raw);
    if('width' in check&&(w!==check.width||h!==check.height))
      throw new Error(`${path} 实际 PNG 尺寸为 ${w}×${h}，要求 ${check.width}×${check.height}。`);
    if(!('regions' in check))return data.pixelDigest??=hash(pixels);
    const colors=new Set(check.colors.map(c=>parseInt(c.slice(1),16))),seen=new Set<number>();
    let opaque=true;
    for(let i=0;i<pixels.length;i+=4){seen.add(pixels.readUIntBE(i,3));if(pixels[i+3]!==255)opaque=false;if(seen.size>colors.size)break;}
    if(!exact8||w*check.ratio[1]!==h*check.ratio[0]||opaque!==check.opaque||seen.size!==colors.size||[...seen].some(c=>!colors.has(c)))
      throw new Error(path+' 实际 PNG 像素的比例、透明度或调色板不符。');
    for(const r of check.regions){
      const [l,t,right,bottom]=r.box,target=parseInt(r.color.slice(1),16);
      const minimum=r.minPixels??0,maximum=r.maxPixels??Infinity;
      if(minimum===0&&maximum>=(Math.ceil(right*w)-Math.floor(l*w))*(Math.ceil(bottom*h)-Math.floor(t*h)))throw new Error(path+' 实际像素约束须能识别该区域至少一种不合格结果。');
      let found=0;
      for(let y=Math.floor(t*h);y<Math.ceil(bottom*h);y++)for(let x=Math.floor(l*w);x<Math.ceil(right*w);x++)
        if(pixels.readUIntBE((y*w+x)*4,3)===target)found++;
      if(found<minimum||found>maximum)throw new Error(path+' 实际 PNG 区域 '+JSON.stringify(r.box)+' 指定色像素数量为 '+found+'，预期至少 '+minimum+(Number.isFinite(maximum)?'、至多 '+maximum:'')+'。');
    }
    return data.pixelDigest??=hash(pixels);
  }
  return hash(raw);
}
export function artifactFingerprint(file:Artifact) {
  const data=readBytes(file),bytes=data.raw;
  if(bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))){
    const {w,h,pixels}=data.png??=decodePng(bytes);
    return {format:'png',geometry:w+'x'+h,digest:data.pixelDigest??=hash(pixels)};
  }
  const extension=/\.([^.]+)$/.exec(file.name)?.[1].toLowerCase()??'';
  let encoding='binary';
  try {new TextDecoder('utf-8',{fatal:true}).decode(bytes);if(!bytes.includes(0))encoding='utf8';}catch{}
  return {format:(extension||'file')+'-'+encoding,geometry:'',digest:hash(bytes)};
}
