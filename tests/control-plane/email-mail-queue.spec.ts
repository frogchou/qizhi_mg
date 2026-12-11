import {expect,it} from 'vitest';
import {noticeParts} from '../../apps/control-plane/src/email/mail-queue';
import type {EmailNotice} from '../../apps/control-plane/src/email/orders';
it('sends a large file as sequential reconstructible attachments with exact byte ranges and original extension',()=>{
  const source=Buffer.from('1234567890');
  const files=[{id:'report',filename:'报告.pdf',size:10}];
  const parts=noticeParts({files} as EmailNotice,4);
  expect(parts.map(p=>p.map(f=>[f.filename,f.start,f.bytes]))).toEqual([
    [['报告.pdf.001',0,4]],[['报告.pdf.002',4,4]],[['报告.pdf.003',8,2]]]);
  expect(Buffer.concat(parts.flat().map(f=>source.subarray(f.start!,f.start!+f.bytes!)))).toEqual(source);
});
it('puts ordinary files directly on the same email when they fit',()=>{
  const files=[{id:'a',filename:'a.pdf',size:2},{id:'b',filename:'b.txt',size:1}];
  const [batch]=noticeParts({files} as EmailNotice,4);
  expect(batch.map(f=>f.filename)).toEqual(['a.pdf','b.txt']);
});