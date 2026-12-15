import type {Client} from '@larksuiteoapi/node-sdk';
import type {HttpChannelApi} from './control-plane.js';

export type ScheduledMessage={id:string;openId:string;text:string};
type Account={appId:string;tenantKey:string};

export async function deliverScheduled(api:Pick<HttpChannelApi,'scheduledNext'|'scheduledFinish'>,
    client:Pick<Client,'im'>,account:Account) {
  const {message}=await api.scheduledNext(account);
  if (!message) return false;
  const {openId,text,id}=message;
  let outcome='unknown',receipt:string|undefined;
  try {
    const result=await client.im.message.create({params:{receive_id_type:'open_id'},
      data:{receive_id:openId,msg_type:'text',content:JSON.stringify({text}),uuid:id}});
    receipt=result.data?.message_id;
    if (result.code===0 && receipt) outcome='sent';
    else if (result.code) outcome='failed';
  } catch { /* The request may have reached Feishu. Never resend on a transport error. */ }
  for (let attempt=0;attempt<3;attempt++) {
    try {
      if ((await api.scheduledFinish({...account,id,outcome,receipt})).recorded) return true;
    } catch { /* Only retry the acknowledgement. */ }
  }
  throw new Error('未登记飞书定时通知回执。');
}

export function pollScheduled(api:HttpChannelApi,client:Client,account:Account) {
  let stopped=false,timer:NodeJS.Timeout|undefined;
  const poll=async()=>{
    let delay=5000;
    try { if (await deliverScheduled(api,client,account)) delay=1000; }
    catch { delay=30000; console.warn('定时通知暂时不可用，将重新检查。'); }
    if (!stopped) timer=setTimeout(poll,delay).unref();
  };
  void poll();
  return ()=>{stopped=true;clearTimeout(timer);};
}
