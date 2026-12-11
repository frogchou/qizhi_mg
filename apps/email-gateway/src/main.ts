import {setTimeout as delay} from 'node:timers/promises';
import {MailTransport,readMailTransportConfig} from './transport.js';
import {ControlPlaneMailClient,MailWorker} from './worker.js';

async function main(){
  const config=readMailTransportConfig();
  const client=new ControlPlaneMailClient(process.env.MG_EMAIL_CONTROL_PLANE_URL || 'http://127.0.0.1:3010',
    process.env.MG_EMAIL_SERVICE_TOKEN || '',config.account);
  const transport:MailTransport=new MailTransport(config,{
    registered:(from,when)=>worker.registered(from,when),
    onMail:mail=>worker.receive(mail),
    onRejected:mail=>worker.rejected(mail),
    onError:()=>console.warn('收信连接或邮件处理暂未完成，将重试。'),
  });
  const worker=new MailWorker(client,mail=>transport.send(mail));
  const shutdown=new AbortController();
  const stop=()=>shutdown.abort();
  process.once('SIGINT',stop);process.once('SIGTERM',stop);
  await transport.start();
  let cursor:string|undefined,lastSync=0,lastBeat=0;
  try{
    while(!shutdown.signal.aborted){
      try{
        if(Date.now()-lastBeat>15_000){await client.json('heartbeat',{connected:transport.connected});lastBeat=Date.now();}
        if(cursor || Date.now()-lastSync>3000){
          cursor=(await client.json('sync',{after:cursor})).next || undefined;
          if(!cursor)lastSync=Date.now();
        }
        if(await worker.deliver())continue;
      }catch{console.warn('邮件中台连接或投递暂未完成，将重试。');}
      await delay(1000,undefined,{signal:shutdown.signal}).catch(()=>{});
    }
  }finally{
    await transport.stop();
    await client.json('heartbeat',{connected:false}).catch(()=>{});
  }
}
main().catch(()=>{console.error('邮件服务启动失败，请检查服务配置和运行日志。');process.exitCode=1;});
