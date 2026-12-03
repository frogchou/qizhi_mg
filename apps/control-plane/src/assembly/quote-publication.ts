import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { Value } from '@sinclair/typebox/value';
import { createHash } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { quoteDestination, quoteInput, quoteToolId, type QuotePayload } from '../../../../packages/codex-runtime/src/quote-tool.js';
import { stableJson } from '../../../../packages/codex-runtime/src/assembly-resources.js';
import type { AssemblyResources } from '../../../../packages/assembled-agent/src/types.js';

export {quoteToolId};
export const maxQuoteImageBytes=20*1024*1024;
export const confirmationWord='确认发布';
export type QuoteFile={name:string;sha256:string;mediaType:string;bytes:Buffer};
const fieldKeys=['content','author','translation','category','send_date'] as const;
const labels={content:'正文',author:'署名',translation:'释义',category:'分类',send_date:'发送日期'};

export function quotePayload(value:unknown):QuotePayload {
  if(!Value.Check(quoteInput,value))throw new BadRequestException('请提供定稿正文、署名及有效的配图引用。');
  for(const field of fieldKeys){
    const text=value[field];
    if(text!==undefined && (!text.trim() || /[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(text)))
      throw new BadRequestException('定稿字段中存在空值或无效控制字符。');
  }
  if(value.send_date){
    const date=new Date(value.send_date+'T00:00:00Z');
    if(!Number.isFinite(date.getTime()) || date.toISOString().slice(0,10)!==value.send_date)throw new BadRequestException('发送日期无效。');
  }
  return value;
}
export function buildQuotePreview(payload:QuotePayload,image?:QuoteFile,trial=false) {
  if(Boolean(payload.image)!==Boolean(image) || image && (image.sha256!==payload.image?.sha256 ||
    image.bytes.length===0 || image.bytes.length>maxQuoteImageBytes || createHash('sha256').update(image.bytes).digest('hex')!==image.sha256))
    throw new BadRequestException('配图与定稿的文件摘要或上传大小要求不一致。');
  const fields=Object.fromEntries(fieldKeys.filter(key=>payload[key]!==undefined).map(key=>[key,payload[key]!]));
  const digest=createHash('sha256').update(stableJson({destination:quoteDestination,fields,imageSha256:image?.sha256??null})).digest('hex');
  const lines=fieldKeys.filter(k=>payload[k]!==undefined).map(k=>labels[k]+'　'+JSON.stringify(payload[k]));
  const question=[trial?'本次为工厂试跑，确认后仅模拟向语录库提交。':'确认后将公开提交以下定稿。',quoteDestination,...lines,
    image?'配图　'+image.name+' （'+image.bytes.length+' 字节，可在本工单的交付成果查看）':'配图　无',
    ...(image?['图片 SHA-256　'+image.sha256]:[]),'定稿校验值　'+digest,'同意以上内容请回复“'+confirmationWord+'”。可回复取消，或说明希望修改的内容。'].join('\n');
  if(question.length>4000)throw new BadRequestException('定稿超出一次确认可完整展示的长度，请缩短正文或释义。');
  return {digest,question,fields,image};
}
export type QuotePreview=ReturnType<typeof buildQuotePreview>;
/** Run the broker's actual, side-effect-free rendering step for a frozen no-file fixture. */
export function fixedConfirmationPreview(tool:AssemblyResources['mcpTools'][number],input:Record<string,unknown>) {
  if(tool.effect!=='external_write'||tool.toolId!==quoteToolId||input.image!==undefined)return undefined;
  const payload=quotePayload(input),formal=buildQuotePreview(payload),trial=buildQuotePreview(payload,undefined,true);
  return {payloadDigest:formal.digest,formalQuestion:formal.question,trialQuestion:trial.question};
}

export async function readQuoteCredential():Promise<string>{
  const directory=process.env.CREDENTIALS_DIRECTORY, direct=process.env.MG_QUOTE_TOKEN_FILE;
  const candidates=direct?[{file:direct,config:false}]:directory?[
    {file:join(directory,'quote_api_token'),config:false},{file:join(directory,'quote_publisher_config'),config:true}]:[];
  for(const {file,config} of candidates){
    try{
      const stat=await lstat(file);
      if(!stat.isFile()||stat.size>8192 || process.platform!=='win32'&&(stat.mode&0o077)!==0)throw Error();
      const source=(await readFile(file,'utf8')).trim();
      const settings=config?record(JSON.parse(source)):undefined;
      const token=config?(settings?.quote_api_url===quoteDestination?settings.quote_api_token:undefined):source;
      if(typeof token==='string' && /^[!-~]{1,512}$/.test(token))return token;
    }catch{/* Report configuration without including a secret or path. */}
  }
  throw new ServiceUnavailableException('语录发布凭据尚未就绪，请管理员配置服务端 quote_api_token。');
}
const record=(value:unknown):Record<string,unknown> =>
  value && typeof value==='object' && !Array.isArray(value)?value as Record<string,unknown>:{};
export async function sendConfirmedQuote(preview:QuotePreview,token:string,send:typeof fetch=fetch,deadline:(ms:number)=>AbortSignal=ms=>AbortSignal.timeout(ms)) {
  const form=new FormData();
  for(const [key,value] of Object.entries(preview.fields))form.set(key,value);
  if(preview.image)form.set('image',new Blob([new Uint8Array(preview.image.bytes)],{type:preview.image.mediaType}),preview.image.name);
  const response=await send(quoteDestination,{method:'POST',body:form,redirect:'error',signal:deadline(30_000),
    headers:{'X-Quote-Token':token,Accept:'application/json'}});
  const reader=response.body?.getReader();
  if(!response.ok || !reader) {await reader?.cancel();throw Error('未收到成功创建的 HTTP 回执。');}
  const chunks:Uint8Array[]=[];let size=0;
  for(;;){
    const part=await reader.read();if(part.done)break;
    size+=part.value.length;if(size>64*1024){await reader.cancel();throw Error('语录接口回执超出大小限制。');}
    chunks.push(part.value);
  }
  const body=record(JSON.parse(Buffer.concat(chunks).toString('utf8'))), data=record(body.data), quote=record(data.quote??body.quote);
  if(response.status===202 || body.success===false || body.error || data.success===false || data.error ||
    ['failed','pending','error','rejected'].includes(String(body.status??data.status).toLowerCase()))throw Error('语录接口尚未确认创建。');
  const id=quote.id??quote.quote_id??data.id??data.quote_id??body.id??body.quote_id;
  if(!(typeof id==='number' && Number.isSafeInteger(id)&&id>0 || typeof id==='string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,179}$/.test(id)))
    throw Error('语录接口未返回可核验的创建编号。');
  const link=quote.image_url??data.image_url??body.image_url??data.imageUrl;
  let imageUrl:string|undefined;
  if(typeof link==='string'&&link.trim()&&link.length<=2000 && !link.includes(token)){
    try{const url=new URL(link,quoteDestination);if(['http:','https:'].includes(url.protocol)&&!url.username&&!url.password)imageUrl=url.href;}catch{/* The created record remains verifiable by its ID. */}
  }
  return {id:String(id),httpStatus:response.status,payloadDigest:preview.digest,...(imageUrl?{imageUrl}:{})};
}

