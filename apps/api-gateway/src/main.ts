import {createApiGateway} from './server.js';

const port=Number(process.env.MG_API_GATEWAY_PORT||3014);
if(!Number.isInteger(port)||port<1||port>65535)throw new Error('MG_API_GATEWAY_PORT 无效。');
const server=createApiGateway(process.env.MG_API_CONTROL_PLANE_URL||'http://127.0.0.1:3010');
server.listen(port,process.env.MG_API_GATEWAY_HOST||'127.0.0.1',()=>{
  console.log('栖知 API 网关已启动，接口说明见 /api/v1/info。');
});
for(const signal of ['SIGINT','SIGTERM'])process.once(signal,()=>server.close());
