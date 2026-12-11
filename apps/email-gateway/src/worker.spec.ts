import {it,expect} from 'vitest';
import {MailWorker,type PreparedMail} from './worker.js';
const msg:PreparedMail={id:'one',lease:'lease',to:'owner@example.test',messageId:'<qizhi.123@example.test>',subject:'待验收',markdown:'正文',files:[{id:'a',filename:'结果.txt'}]};
it('obtains the bytes then checks permission immediately before SMTP and acknowledges the exact message',async()=>{
  const sequence:string[]=[];
  const worker=new MailWorker({async json(op:string) {sequence.push(op);return op==='next'?{mail:msg}:op==='begin'?{allowed:true}:{recorded:true};},
    async file(){sequence.push('file');return {contentType:'text/plain',content:Buffer.from('结果')};}},
    async m=>{sequence.push('smtp');expect(m.to).toBe('owner@example.test');expect(m.attachments?.[0].content.toString()).toBe('结果');});
  expect(await worker.deliver()).toBe(true);
  expect(sequence).toEqual(['next','file','begin','smtp','finish']);
});
it('preserves inline-image metadata from the incoming MIME when submitting the reply',async()=>{
  let body:Record<string,unknown>|undefined;
  const worker=new MailWorker({async json(_op,value){body=value;return {};},async file(){throw Error();}},async()=>{});
  await worker.receive({from:'owner@example.test',messageId:'<reply@example.test>',receivedAt:new Date().toISOString(),subject:'Re: 验收',
    text:'通过',references:['<question@example.test>'],verifiedSender:true,attachments:[{filename:'logo.png',contentType:'image/png',content:Buffer.from('L'),inline:true}]});
  expect(body?.attachments).toEqual([expect.objectContaining({inline:true,base64:'TA=='})]);
});
it('does not send if authorization changes after attachment preparation',async()=>{
  let sends=0;
  const worker=new MailWorker({async json(op:string){return op==='next'?{mail:msg}:{allowed:false};},async file(){return {contentType:'text/plain',content:Buffer.alloc(0)};}},async()=>{sends++;});
  await worker.deliver();expect(sends).toBe(0);
});
