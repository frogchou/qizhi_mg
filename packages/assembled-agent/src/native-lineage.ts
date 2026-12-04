import { hash } from './files.js';
import { inflateSync } from 'node:zlib';
import type { NativeDeliverable, NativeFile } from './sdk.js';
import { object } from './types.js';

export type ProviderTurn={threadId:string;items:{ref:string;itemId:string;sourcePathSha256?:string}[]};
type Marker={value:string;evidence:NonNullable<NativeDeliverable['sourceEvidence']>};
const invalidSource=()=>new Error('成品登记的底图来源与本轮提供方回执不符。');
const digest=/^[a-f0-9]{64}$/;

function textValue(type:string,body:Buffer,value:number) {
  let compressed=false;
  if(type==='iTXt'){
    const flag=body[value],languageEnd=body.indexOf(0,value+2),translatedEnd=languageEnd<0?-1:body.indexOf(0,languageEnd+1);
    if((flag!==0&&flag!==1)||body[value+1]!==0||translatedEnd<0)throw invalidSource();
    compressed=flag===1;value=translatedEnd+1;
  }else if(type==='zTXt'){
    if(body[value++]!==0)throw invalidSource();
    compressed=true;
  }
  if(body.length-value>8192)throw invalidSource();
  const bytes=body.subarray(value);
  return (compressed?inflateSync(bytes,{maxOutputLength:8192}):bytes).toString('utf8').trim();
}

// Called after the regular PNG decoder has already checked every chunk boundary and CRC.
function pngSource(bytes:Buffer) {
  const result:string[]=[],labels:string[]=[];
  for(let at=8;at+12<=bytes.length;){
    const length=bytes.readUInt32BE(at),type=bytes.toString('ascii',at+4,at+8),start=at+8;
    at+=length+12;
    if(!['tEXt','iTXt','zTXt'].includes(type))continue;
    const body=bytes.subarray(start,start+length),keyEnd=body.subarray(0,80).indexOf(0);
    if(keyEnd<1)continue;
    const key=body.toString('ascii',0,keyEnd).toLowerCase();
    if(!['backgroundsource','imagesource','backgroundsha256','qizhi.layout'].includes(key))continue;
    const text=textValue(type,body,keyEnd+1);
    if(key==='imagesource'||key==='backgroundsource')labels.push(text);
    else{
      let sha:unknown=text;
      if(key==='qizhi.layout'){
        let layout:unknown;
        try{layout=JSON.parse(text);}catch{throw invalidSource();}
        if(!object(layout))throw invalidSource();
        if(!Object.hasOwn(layout,'sourceSha256'))continue;
        sha=layout.sourceSha256;
      }
      if(typeof sha!=='string'||!digest.test(sha))throw invalidSource();
      result.push(sha);
    }
  }
  // Some writers split the provider description and digest across adjacent PNG fields.
  // A bare tool description contributes no evidence. A specific filename, path, digest or item must match even when another field does.
  for(const label of labels){
    const description=label.length<=512 && /(?:codex|openai|image[_ -]?gen(?:eration)?)/i.test(label)
      && !/[\/\\]|\.[a-z0-9]{2,8}\b|[a-f\d]{16,}|\b(?:native|exec|item|ref|thread|turn|provider)-[\w-]+|\b(?:sha256|digest|file|ref|path|id)\s*[:=]/i.test(label);
    if(!description)result.push(label);
  }
  return result;
}

/** Older handoffs declared their background inside the finished PNG or a named review document. These are declarations by the session. */
export async function recordedImageSource(input:{file:NativeFile;bytes:Buffer;files:NativeFile[];read:(f:NativeFile)=>Promise<Buffer>;
  fields:Record<string,unknown>;review:unknown;turn?:ProviderTurn}) {
  const {file,bytes,files,turn}=input;
  const markers:Marker[]=pngSource(bytes).map(value=>({value,evidence:{kind:'png_metadata',ref:file.ref,sha256:file.sha256}}));
  if(typeof input.review==='string'){
    for(const doc of files){
      if(doc.mediaType!=='application/json'||!input.review.includes('outputs/'+(doc.sourceName??doc.name)))continue;
      const record=await input.read(doc);
      if(record.length>128*1024||hash(record)!==doc.sha256)continue;
      let body:unknown;
      try{body=JSON.parse(record.toString('utf8'));}catch{continue;}
      if(!object(body)||!object(body.generation)||typeof body.generation.sourcePath!=='string'||!object(body.fields))continue;
      const recorded=body.fields;
      if(Object.keys(recorded).length!==Object.keys(input.fields).length||Object.entries(input.fields).some(([k,v])=>recorded[k]!==v))continue;
      markers.push({value:body.generation.sourcePath,evidence:{kind:'session_report',ref:doc.ref,sha256:doc.sha256}});
    }
  }
  const native=files.filter(f=>f.nativeImage===true);
  let source:NativeFile|undefined;
  for(const {value} of markers){
    const matches=native.filter(f=>{
      if(value===f.sha256||value===f.ref)return true;
      const item=turn?.items.find(i=>i.ref===f.ref);
      if(!turn||!item)return false;
      if(item.sourcePathSha256 && hash(value)===item.sourcePathSha256)return true;
      if(value.startsWith('/'))return !item.sourcePathSha256 && value==='/private/generated_images/'+turn.threadId+'/'+item.itemId+'.png';
      // Compare the entire issued item token. A source credit may append a plain processing note after a semicolon.
      const credit=/^[^/\\;\x00-\x1f]{1,120}\s+\/\s+([^/\\;\s]+)(?:;\s*[\p{L}\s,，·]{1,160})?$/u.exec(value);
      const token=credit?.[1]??value;
      return token===item.itemId||token===item.itemId+'.png';
    });
    if(matches.length!==1||source&&matches[0].ref!==source.ref)throw invalidSource();
    source=matches[0];
  }
  if(source)return {source,evidence:markers[0].evidence};
}
