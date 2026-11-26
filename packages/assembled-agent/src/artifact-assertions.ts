import { inflateSync } from 'node:zlib';
import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { contentBytes, hash } from './files.js';
import type { Artifact } from './sdk.js';

const obj={additionalProperties:false} as const;
const color=Type.String({pattern:'^#[0-9a-fA-F]{6}$'}),unit=Type.Number({minimum:0,maximum:1});
const area=Type.Object({box:Type.Tuple([unit,unit,unit,unit]),color,minPixels:Type.Optional(Type.Integer({minimum:0})),maxPixels:Type.Optional(Type.Integer({minimum:0}))},obj);
const spec=Type.Union([
  Type.Object({format:Type.Literal('text'),contains:Type.Array(Type.String({minLength:1,maxLength:2000}),{minItems:1,maxItems:16})},obj),
  Type.Object({format:Type.Literal('sha256'),digest:Type.String({pattern:'^[a-f0-9]{64}$'})},obj),
  Type.Object({format:Type.Literal('png'),ratio:Type.Tuple([Type.Integer({minimum:1}),Type.Integer({minimum:1})]),opaque:Type.Boolean(),
    colors:Type.Array(color,{minItems:1,maxItems:32,uniqueItems:true}),regions:Type.Array(area,{minItems:1,maxItems:16})},obj),
]);
export function artifactSpec(path:string,value:unknown) {
  if (!/^\/artifacts\/(?:0|[1-9]\d?)$/.test(path)||!Value.Check(spec,value)) throw new Error('实际制品断言的路径或字节校验参数无效。');
  if(value.format==='text'&&value.contains.some(s=>!s.trim()))throw new Error('实际文本制品必须检查非空白的内容。');
  if(value.format==='png'&&value.regions.some(r=>r.box[0]>=r.box[2]||r.box[1]>=r.box[3]||(r.minPixels===undefined&&r.maxPixels===undefined)||(r.minPixels??0)>(r.maxPixels??Infinity)))
    throw new Error('实际 PNG 像素断言需有效区域和像素数量范围。');
  return value;
}
const channels:Record<number,number>={0:1,2:3,3:1,4:2,6:4};
const validDepths:Record<number,number[]>={0:[1,2,4,8,16],2:[8,16],3:[1,2,4,8],4:[8,16],6:[8,16]};
const table=Uint32Array.from({length:256},(_,i)=>{let c=i;for(let n=0;n<8;n++) c=c&1?0xedb88320^(c>>>1):c>>>1;return c>>>0;});
function crc(bytes:Uint8Array) {let c=0xffffffff;for(const b of bytes)c=table[(c^b)&255]^(c>>>8);return (c^0xffffffff)>>>0;}
function paeth(a:number,b:number,c:number) {const p=a+b-c,x=Math.abs(p-a),y=Math.abs(p-b),z=Math.abs(p-c);return x<=y&&x<=z?a:y<=z?b:c;}
// Read actual bounded non-interlaced PNG samples, independent of compression, row filters and ancillary metadata.
function decodePng(bytes:Buffer) {
  const invalid=()=>new Error('交付字节未通过 PNG 解码或超出像素校验范围。');
  if(!bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) throw invalid();
  let at=8,w=0,h=0,depth=0,type=0,ended=false,closedData=false;
  let palette:Buffer|undefined,alpha:Buffer|undefined;
  const blocks:Buffer[]=[];
  while(at+12<=bytes.length){
    const n=bytes.readUInt32BE(at),end=at+12+n;
    if(end>bytes.length)throw invalid();
    const name=bytes.toString('ascii',at+4,at+8),data=bytes.subarray(at+8,end-4);
    if(crc(bytes.subarray(at+4,end-4))!==bytes.readUInt32BE(end-4))throw invalid();
    if((at===8)!==(name==='IHDR'))throw invalid();
    if(name==='IHDR'){
      if(n!==13)throw invalid();
      w=data.readUInt32BE(0);h=data.readUInt32BE(4);depth=data[8];type=data[9];
      if(!w||!h||w*h>8_000_000||!validDepths[type]?.includes(depth)||data[10]||data[11]||data[12])throw invalid();
    } else if(name==='IDAT'){if(closedData||type===3&&!palette)throw invalid();blocks.push(data);}
    else if(name==='PLTE'){if(blocks.length||palette||n%3||!n||n>768||type===0||type===4)throw invalid();palette=data;}
    else if(name==='tRNS'){if(blocks.length||alpha||type===0&&n!==2||type===2&&n!==6||type===3&&(!palette||n>palette.length/3)||type===4||type===6)throw invalid();alpha=data;}
    else if(name==='IEND'){if(n||end!==bytes.length)throw invalid();ended=true;break;}
    else if(!(bytes[at+4]&32))throw invalid();
    if(blocks.length&&name!=='IDAT')closedData=true;
    at=end;
  }
  if(!ended||!blocks.length||type===3&&(!palette||palette.length%3))throw invalid();
  const count=channels[type],row=Math.ceil(w*count*depth/8),bpp=Math.max(1,Math.ceil(count*depth/8)),length=(row+1)*h;
  if(length>32*1024*1024)throw invalid();
  const raw=inflateSync(Buffer.concat(blocks),{maxOutputLength:length});
  if(raw.length!==length)throw invalid();
  const pixels=Buffer.alloc(w*h*4),max=2**depth-1;let exact8=true;
  for(let y=0;y<h;y++){
    const off=y*(row+1)+1,filter=raw[off-1];
    if(filter>4)throw invalid();
    for(let j=0;j<row;j++){
      const a=j>=bpp?raw[off+j-bpp]:0,b=y?raw[off+j-row-1]:0,c=y&&j>=bpp?raw[off+j-row-1-bpp]:0;
      raw[off+j]+=filter===0?0:filter===1?a:filter===2?b:filter===3?(a+b)>>>1:paeth(a,b,c);
    }
    const sample=(i:number)=>depth===16?raw.readUInt16BE(off+i*2):depth===8?raw[off+i]:raw[off+Math.floor(i*depth/8)]>>>(8-depth-i*depth%8)&max;
    const scale=(n:number)=>{if(depth===16&&n%257!==0)exact8=false;return Math.round(n*255/max);};
    for(let x=0;x<w;x++){
      const i=x*count,p=(y*w+x)*4,v=sample(i);
      if(type===3){
        if(v*3+2>=palette!.length)throw invalid();
        pixels[p]=palette![v*3];pixels[p+1]=palette![v*3+1];pixels[p+2]=palette![v*3+2];pixels[p+3]=alpha?.[v]??255;
      }else{
        const rgb=type===2||type===6,g=rgb?sample(i+1):v,b=rgb?sample(i+2):v;
        pixels[p]=scale(v);pixels[p+1]=scale(g);pixels[p+2]=scale(b);
        const transparent=alpha?.length===(rgb?6:2)&&v===alpha.readUInt16BE(0)&&(!rgb||g===alpha.readUInt16BE(2)&&b===alpha.readUInt16BE(4));
        pixels[p+3]=type===4||type===6?scale(sample(i+count-1)):transparent?0:255;
      }
    }
  }
  return {w,h,pixels,exact8};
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
