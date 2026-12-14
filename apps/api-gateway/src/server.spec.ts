import {createServer, type Server} from 'node:http';
import type {AddressInfo} from 'node:net';
import {afterAll,beforeAll,it,expect} from 'vitest';
import {createApiGateway} from './server';

async function listen(s:Server) {
  await new Promise<void>((resolve,reject)=>s.once('error',reject).listen(0,'127.0.0.1',resolve));
  return 'http://127.0.0.1:'+(s.address() as AddressInfo).port;
}

let gateway:Server,upstream:Server,base:string;
beforeAll(async()=>{
  upstream=createServer((req,res)=>{
    if(req.url?.endsWith('/result')){res.writeHead(500).end('upstream private error');return;}
    res.end('private');
  });
  gateway=createApiGateway(await listen(upstream));
  base=await listen(gateway);
});
afterAll(()=>{gateway?.close();upstream?.close();});

it('returns usable public instructions in JSON and Markdown without an upstream account',async()=>{
  for(const path of ['/info','/api/v1/info']){
    const response=await fetch(base+path);
    expect(response.status).toBe(200);
    const info=await response.json();
    expect(info.authentication).toContain('Bearer');
    expect(info.endpoints.map((e:{path:string})=>e.path)).toEqual(expect.arrayContaining([
      '/api/v1/orders','/api/v1/orders/{orderId}','/api/v1/orders/{orderId}/result',
      '/api/v1/orders/{orderId}/files/{fileId}','/api/v1/orders/{orderId}/stop']));
    expect(info.example.body.requirement).toBeTruthy();
    expect(JSON.stringify(info)).not.toMatch(/127\.0\.0\.1|private|mg_[a-z0-9_-]{10}|\/v1\/intake\//i);
    const human=await fetch(base+path,{headers:{accept:'text/markdown'}});
    expect(human.headers.get('content-type')).toContain('text/markdown');
    expect(await human.text()).toMatch(/curl[\s\S]+\/api\/v1\/orders/);
  }
});
it('refuses unauthenticated business requests and exposes no general-purpose upstream proxy',async()=>{
  const id='abf41010-8b4f-4263-a546-3ba500142026',orders='/api/v1/orders';
  for(const [method,path] of [['POST',orders],['GET',orders+'/'+id],['GET',orders+'/'+id+'/result'],
    ['GET',orders+'/'+id+'/files/'+id],['POST',orders+'/'+id+'/stop']]){
    expect((await fetch(base+path,{method})).status).toBe(401);
  }
  for(const path of ['/v1/tasks','/v1/tokens','/api/v1/orders','/api/v1/orders/%2Fv1%2Ftokens','/api/v1/orders/'+id+'/approve']){
    expect((await fetch(base+path,{headers:{authorization:'Bearer secret'}})).status).toBe(404);
  }
  const error=await fetch(base+orders+'/'+id+'/result',{headers:{authorization:'Bearer secret'}});
  expect(error.status).toBe(502);
  expect(await error.text()).not.toContain('private');
});
