import {randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {object,type AssemblyResources} from '../../../../packages/assembled-agent/src/types.js';
import type {HostFixtureTransport} from '../../../../packages/assembled-agent/src/operator-regression.js';
import {quoteDestination,quoteToolId} from '../../../../packages/codex-runtime/src/quote-tool.js';
import {buildQuotePreview,quotePayload,sendConfirmedQuote} from './quote-publication.js';

/** Exercise the production sender and response reader against one named fixture. The receiver exists only in memory. */
export async function observeQuoteFixtureTransport(tool:AssemblyResources['mcpTools'][number],expectedInput:Record<string,unknown>,
  fixture:Record<string,unknown>):Promise<HostFixtureTransport|undefined> {
  if(tool.effect!=='external_write'||tool.toolId!==quoteToolId||fixture.resource!==tool.id+'@'+tool.version||
    fixture.mode!=='real'||fixture.fixtureMode!=='formal'||expectedInput.image!==undefined)return;
  if(!isDeepStrictEqual(fixture.expectedInput,expectedInput))throw new Error('具名固定请求的定稿字段不同。');
  const preview=buildQuotePreview(quotePayload(expectedInput));
  const declared=object(fixture.value)?fixture.value.structuredContent:undefined;
  if(!object(declared)||declared.payloadDigest!==preview.digest)throw new Error('固定回执的摘要与宿主确认的定稿不同。');
  if(typeof declared.id!=='string'||!declared.id||typeof declared.httpStatus!=='number'||!Number.isInteger(declared.httpStatus)||
    declared.httpStatus<200||declared.httpStatus>299)throw new Error('固定创建回执缺少有效的 HTTP 状态或记录编号。');

  const testToken=randomUUID();
  let requestCount=0,timeoutMs=0,signal:AbortSignal|undefined;
  let observed:Pick<HostFixtureTransport,'method'|'destination'|'mediaType'|'fields'>|undefined;
  const created=await sendConfirmedQuote(preview,testToken,async(url,options)=>{
    requestCount++;
    const request=new Request(url,options);
    const mediaType=request.headers.get('Content-Type')?.split(';')[0].trim();
    if(request.url!==quoteDestination||request.method!=='POST'||mediaType!=='multipart/form-data'||
      request.headers.get('X-Quote-Token')!==testToken||options?.redirect!=='error'||options.signal!==signal||!signal)
      throw new Error('语录提供方生成的请求与固定提交协议不同。');
    const encoded=await request.clone().arrayBuffer();
    new TextDecoder('utf-8',{fatal:true}).decode(encoded);
    const fields:Record<string,string>={};
    (await request.formData()).forEach((v,k)=>{
      if(typeof v!=='string'||Object.hasOwn(fields,k))throw new Error('固定无图请求包含文件或重复字段。');
      fields[k]=v;
    });
    if(!isDeepStrictEqual(fields,preview.fields))throw new Error('multipart 编码后读回的字段与定稿不符。');
    observed={destination:request.url,method:request.method,mediaType,fields};
    return Response.json({data:{id:declared.id}},{status:Number(declared.httpStatus)});
  },ms=>{timeoutMs=ms;signal=AbortSignal.timeout(ms);return signal;});
  if(!observed||requestCount!==1||created.id!==declared.id||created.httpStatus!==declared.httpStatus||created.payloadDigest!==preview.digest)
    throw new Error('固定场景下的提交次数或解析回执与已绑定的定稿不同。');
  return {...observed,provider:quoteToolId,mode:'offline_in_memory',requestCount,encoding:'UTF-8',authHeader:'X-Quote-Token',
    timeoutMs,httpStatus:created.httpStatus,recordId:created.id,payloadDigest:created.payloadDigest};
}
