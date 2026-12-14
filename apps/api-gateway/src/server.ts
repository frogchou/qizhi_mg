import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {createServer,request as httpRequest,type ServerResponse,type OutgoingHttpHeaders} from 'node:http';
import {request as httpsRequest} from 'node:https';

const orders='/api/v1/orders';
const endpoints=[
  {method:'POST',path:orders,description:'提交需求，可选 Idempotency-Key。JSON 传 requirement，或表单传 requirement 和多个 file。'},
  {method:'GET',path:orders+'/{orderId}',description:'查询状态。建议每 3 至 5 秒查询一次。'},
  {method:'GET',path:orders+'/{orderId}/result',description:'成功后获取 result.text、分段 answers 与交付文件 files。'},
  {method:'GET',path:orders+'/{orderId}/files/{fileId}',description:'携带同一 Token 下载文件。'},
  {method:'POST',path:orders+'/{orderId}/stop',description:'停止尚未结束的工单，无请求体。'},
];
const uuid='[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}';
const getOrder=new RegExp('^'+orders+'/'+uuid+'(?:/result|/files/'+uuid+')?$');
const stopOrder=new RegExp('^'+orders+'/'+uuid+'/stop$');
const example={method:'POST',path:orders,body:{requirement:'请列出本账号可用的知识库。'}};

function error(reply:ServerResponse,status:number,message:string){
  if(reply.destroyed)return;
  if(reply.headersSent){reply.destroy();return;}
  reply.writeHead(status,{'content-type':'application/json; charset=utf-8'}).end(JSON.stringify({statusCode:status,message}));
}

/** Forward only the five supported operations. Polling and downloads have no side effects. */
export function createApiGateway(controlPlaneOrigin:string){
  const origin=new URL(controlPlaneOrigin);
  if(!['http:','https:'].includes(origin.protocol) || origin.username || origin.password ||
    origin.pathname!=='/' || origin.search || origin.hash)throw new Error('中台地址应仅包含协议、主机和端口。');
  const send=origin.protocol==='https:'?httpsRequest:httpRequest;
  const guide=readFileSync(join(__dirname,'../../../docs/api-gateway.md'),'utf8');
  const info=JSON.stringify({name:'栖知工单 API',version:'v1',authentication:'Authorization: Bearer <中台 Token>',
    statuses:['queued','running','succeeded','failed','cancelled'],endpoints,example,guide},null,2);
  return createServer((req,res)=>{
    const path=req.url?.split('?')[0]??'';
    res.setHeader('x-content-type-options','nosniff');
    res.setHeader('cache-control','no-store');
    if(req.method==='GET' && (path==='/info'||path==='/api/v1/info')){
      const markdown=req.headers.accept?.includes('text/markdown');
      res.setHeader('vary','Accept');
      res.setHeader('content-type',markdown?'text/markdown; charset=utf-8':'application/json; charset=utf-8');
      res.end(markdown?guide:info);
      return;
    }
    if(!(req.method==='GET' && getOrder.test(path)) &&
       !(req.method==='POST' && (path===orders || stopOrder.test(path))))
      return error(res,404,'未找到接口，请查看 /api/v1/info。');
    const authorization=req.headers.authorization;
    if(!authorization)return error(res,401,'请通过 Authorization 提供中台 Token。');
    const headers:OutgoingHttpHeaders={authorization};
    if(req.method==='POST'){
      for(const key of ['content-type','content-length','idempotency-key']){
        if(req.headers[key]!==undefined)headers[key]=req.headers[key];
      }
    }
    const url=new URL('/v1/intake/api/orders'+path.slice(orders.length),origin);
    const upstream=send(url,{method:req.method,headers},response=>{
      const code=response.statusCode??502;
      if(code>=500 || (code>=300 && code<400)){
        response.resume();
        return error(res,502,'中台暂时无法处理，请使用相同的请求标识重试。');
      }
      res.statusCode=code;
      for(const key of ['content-type','content-disposition','content-length']){
        const value=response.headers[key];
        if(value!==undefined)res.setHeader(key,value);
      }
      response.on('error',()=>res.destroy());
      response.pipe(res);
    });
    upstream.setTimeout(120_000,()=>upstream.destroy());
    upstream.on('error',()=>error(res,502,'中台连接暂不可用，请稍后重试。'));
    res.on('close',()=>{if(!res.writableEnded)upstream.destroy();});
    req.on('error',()=>upstream.destroy());
    if(req.method==='POST')req.pipe(upstream);
    else upstream.end();
  });
}
