import {expect,it,vi} from 'vitest';
import {deliverScheduled} from './scheduled.js';

const account={appId:'a',tenantKey:'org'};
const message={id:'delivery-1',openId:'ou_personal',text:'已验收的答复'};
function harness(){
  const create=vi.fn().mockResolvedValue({code:0,data:{message_id:'om_sent'}});
  const api={scheduledNext:vi.fn().mockResolvedValue({message}),scheduledFinish:vi.fn().mockResolvedValue({recorded:true})};
  const client={im:{message:{create}}} as unknown as Parameters<typeof deliverScheduled>[1];
  return {create,api,send:()=>deliverScheduled(api,client,account)};
}
it('sends only to a bound personal open_id and retries only receipt writes',async()=>{
  const {create,api,send}=harness();
  api.scheduledFinish.mockRejectedValueOnce(new Error());
  await expect(send()).resolves.toBe(true);
  expect(create).toHaveBeenCalledTimes(1);
  expect(create).toHaveBeenCalledWith({params:{receive_id_type:'open_id'},
    data:{receive_id:message.openId,msg_type:'text',content:JSON.stringify({text:message.text}),uuid:message.id}});
  expect(api.scheduledFinish).toHaveBeenCalledTimes(2);
  expect(api.scheduledFinish).toHaveBeenLastCalledWith({...account,id:message.id,outcome:'sent',receipt:'om_sent'});
});
it('does not retry a timed-out message or touch a normal conversation',async()=>{
  const {create,api,send}=harness();
  create.mockRejectedValueOnce(new Error());
  await send();
  expect(api.scheduledFinish).toHaveBeenCalledWith(expect.objectContaining({outcome:'unknown'}));
  api.scheduledNext.mockResolvedValueOnce({message:null});
  await expect(send()).resolves.toBe(false);
  expect(create).toHaveBeenCalledTimes(1);
});
