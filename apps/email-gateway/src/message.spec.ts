import { generateKeyPairSync } from 'node:crypto';
import { dkimSign } from 'mailauth/lib/dkim/sign';
import { simpleParser } from 'mailparser';
import { describe, expect, it } from 'vitest';
import * as messages from './message';

const opts = { account: 'intake@163.com', receivedAt: '2026-12-11T10:00:00.000Z' };
function source(headers: string[], body = '工作说明') {
  return Buffer.from([...headers, '', body].join('\r\n'));
}
const base = ['From: "Display <other@example.net>" <Ming@example.org>',
  'Subject: =?UTF-8?B?5Lu75Yqh?=', 'Content-Type: text/plain; charset=utf-8'];

describe('incoming MIME', () => {
  const reviewId = 'be40ff02-004f-44ba-9799-22045e174813';
  const headline = '工单 ' + reviewId + '（第 0 版） 已完成制作，请审阅。';
  const guide = '请直接回复「通过」，或回复「要求修改」并写明修改意见。';
  it.each([
    ['通过', '在 2026 年 12 月 17 日，栖知 <intake@163.com> 写道：', headline],
    ['通过。', '发件人：栖知\r\n发送时间：周四\r\n收件人：用户\r\n主题：验收', headline],
    ['要求修改：补上结论', '---- 原始邮件 ----', headline],
    ['通过', '', '> ' + headline],
    ['通过', '', headline],
  ])('keeps only the new answer and the quoted review identity (%s, %s)', async (answer, attribution, start) => {
    const body = [answer, '', attribution, start, '', start.startsWith('>') ? '> ' + guide : guide,
      start.startsWith('>') ? '> 旧的交付正文' : '旧的交付正文'].join('\r\n');
    const mail = await messages.parseIncoming(source([...base,'In-Reply-To: <rewritten@example.net>'],body),opts);
    expect(mail).toMatchObject({text:answer,reviewQuote:{taskId:reviewId,revision:0}});
  });
  it('extracts an HTML review identity before hiding the history without dropping additional user conditions',async()=>{
    const headers = [base[0], 'Subject: Re: 验收', 'Content-Type: text/html; charset=utf-8'];
    const html = '<p>通过</p><p>但还有问题，请修改</p><div class="gmail_quote"><blockquote><p>'+headline+'</p><p>'+guide+'</p></blockquote></div>';
    const mail = await messages.parseIncoming(source(headers,html),opts);
    expect(mail).toMatchObject({text:'通过\n\n但还有问题，请修改',reviewQuote:{taskId:reviewId,revision:0}});
  });
  it('never promotes a quoted approval to an answer or discards inline objections',async()=>{
    const headers=[...base,'In-Reply-To: <review@example.net>'];
    const quoted=['> 通过','> '+headline,'> '+guide].join('\r\n');
    expect((await messages.parseIncoming(source(headers,quoted),opts))?.text).toBe('');
    const body=['通过','> '+headline,'> '+guide,'但要先改完'].join('\r\n');
    expect((await messages.parseIncoming(source(headers,body),opts))?.text).toContain('但要先改完');
  });
  it.each([
    '有一封使用你邮箱地址的需求需要确认。',
    '工单 '+reviewId+'（第 0 版）的「验收通过」需要确认发件人身份。',
  ])('keeps a second approval separate from the original identity challenge (%s)',async notice=>{
    const headers=[...base,'In-Reply-To: <proof@example.net>'];
    const body=['通过','','栖知在周四 10:30 写道：','',notice,'','请确认。'].join('\r\n');
    expect((await messages.parseIncoming(source(headers,body),opts))?.text).toBe('通过');
  });
  it('does not infer a review from conflicting quoted versions or from an unrelated HTML alternative',async()=>{
    const headers=[base[0],'Subject: Re: review','Content-Type: multipart/alternative; boundary=reply'];
    const raw=source(headers,['--reply','Content-Type: text/plain; charset=utf-8','','通过','> '+headline,
      '> '+headline.replace('0 版','1 版'),'--reply','Content-Type: text/html; charset=utf-8','',
      '<p>通过</p><div class="gmail_quote">'+headline+'</div>','--reply--'].join('\r\n'));
    expect((await messages.parseIncoming(raw,opts))?.reviewQuote).toBeUndefined();
  });
  it.each([
    '通过\r\n\r\n-- \r\n张三\r\n示例公司',
    '通过\r\n\r\n发自我的 iPhone',
    '通过\r\nSent from my iPhone',
    '通过\r\n\r\nGet Outlook for Android <https://aka.ms/example>',
    '通过\r\n\r\n发自网易邮箱大师',
  ])('keeps the command ahead of a conventional reply signature', async body => {
    const email = await messages.parseIncoming(source([...base,'In-Reply-To: <parent@163.com>'], body),opts);
    expect(email?.text).toBe('通过');
  });
  it('keeps inline answers around Apple Mail quotes and removes Outlook-generated reply history', async () => {
    const headers = [base[0], 'Subject: Re: 需求', 'Content-Type: text/html; charset=utf-8'];
    const apple = '<p>第一项确认</p><p>On Friday, Test User wrote:</p><blockquote type="cite">过期结论</blockquote><p>第二项也确认</p>';
    expect((await messages.parseIncoming(source(headers,apple), opts))?.text).toBe('第一项确认\n\n第二项也确认');
    const outlook = '<p>请用新版本</p><div id="divRplyFwdMsg"><b>发件人:</b> 之前的邮件</div><div>已经过时的说明</div>';
    expect((await messages.parseIncoming(source(headers,outlook), opts))?.text).toBe('请用新版本');
  });
  it.each([
    ['From: 栖知','Sent: Friday','To: Owner','Subject: review'],
    ['发件人：栖知','发送时间：周五','收件人：用户','主题：验收'],
  ])('extracts the answer from an Outlook multipart reply with a plain-text header block (%s)', async (...history) => {
    const raw = source([base[0], 'Subject: Re: review', 'Content-Type: multipart/alternative; boundary=reply'],
      ['--reply','Content-Type: text/plain; charset=utf-8','','通过','','________________',...history,'请审阅旧内容',
        '--reply','Content-Type: text/html; charset=utf-8','','<p>通过</p><div id="divRplyFwdMsg">旧内容</div>','--reply--'].join('\r\n'));
    expect((await messages.parseIncoming(raw,opts))?.text).toBe('通过');
  });
  it('uses the sole actual From, the IMAP date and the most recent reply parent even with Reply-To and Cc', async () => {
    const raw = source([...base, 'Reply-To: other@example.net', 'Cc: cc@example.net',
      'Date: Fri, 09 Oct 2009 09:05:00 +0000', 'Message-ID: <my-mail@example.org>',
      'References: <old@example.org> <parent@example.org> <other@example.org>', 'In-Reply-To: <parent@example.org>',
      'Authentication-Results: mx.163.com; dkim=pass header.d=example.org']);
    const mail = await messages.parseIncoming(raw, opts);
    expect(mail).toMatchObject({ from: 'Ming@example.org', subject: '任务', text: '工作说明',
      receivedAt: opts.receivedAt, messageId: '<my-mail@example.org>', verifiedSender: false,
      references: ['<old@example.org>', '<other@example.org>', '<parent@example.org>'], attachments: [] });
  });
  it('gives an ID-less message a stable content-derived Message-ID', async () => {
    const first = await messages.parseIncoming(source(base), opts);
    expect(first?.messageId).toMatch(/^<[a-f0-9]{64}@[^<>\s]+>$/);
    expect((await messages.parseIncoming(source(base), opts))?.messageId).toBe(first?.messageId);
    expect((await messages.parseIncoming(source(base, '另一个任务'), opts))?.messageId).not.toBe(first?.messageId);
  });
  it.each([
    ['From: me@invalid.example', 'From: other@invalid.example'],
    ['From: me@invalid.example, other@invalid.example'],
    ['From: "name only"'],
    ['From: Intake <INTAKE@163.com>'],
    ['From: no-reply@company.example'],
    ['From: bounce@company.example', 'Return-Path: <>'],
    ['From: mailer@company.example', 'Auto-Submitted: auto-replied'],
    ['From: notify@company.example', 'Content-Type: multipart/report; report-type=delivery-status'],
    ['From: news@company.example', 'Precedence: bulk'],
  ])('ignores automated mail or ambiguous identity (%s)', async (...headers) => {
    expect(await messages.parseIncoming(source(headers), opts)).toBeNull();
  });
  it('retains inline answers around quoted paragraphs and literal blockquotes in a new request', async () => {
    const body = ['在 2026/12/11，客服 写道：', '> 第一个问题', '第一个答案', '', '> 第二个问题', '第二个答案'].join('\r\n');
    expect((await messages.parseIncoming(source([...base, 'In-Reply-To: <issue@163.com>'], body), opts))?.text)
      .toBe('第一个答案\n\n第二个答案');
    expect((await messages.parseIncoming(source(base, '> 请将这句话润色'), opts))?.text).toBe('> 请将这句话润色');
  });
  it('keeps long UTF-8 attachment names within the filesystem limit and preserves split suffixes', async () => {
    const stem='项目📄'.repeat(34), name=stem+'.pdf';
    const incoming=source([base[0],'Subject: files','Content-Type: multipart/mixed; boundary=parts'],
      ['--parts','Content-Type: application/pdf',"Content-Disposition: attachment; filename*=UTF-8''"+encodeURIComponent(name),
        '', 'bytes','--parts--'].join('\r\n'));
    const file=(await messages.parseIncoming(incoming,opts))!.attachments[0];
    expect(Buffer.byteLength(file.filename)).toBeLessThanOrEqual(240);
    expect(file.filename).toMatch(/\.pdf$/);
    const expandingName='\u0958'.repeat(72)+'.pdf';
    const normalized=Buffer.from(incoming.toString().replace(encodeURIComponent(name),encodeURIComponent(expandingName)));
    const normalizedFile=(await messages.parseIncoming(normalized,opts))!.attachments[0];
    expect(Buffer.byteLength(normalizedFile.filename.normalize('NFC'))).toBeLessThanOrEqual(240);
    const outgoing=await messages.composeOutgoing(opts.account,{to:'reader@example.org',subject:'File',messageId:'<files@163.com>',
      markdown:'见附件',attachments:['001','002'].map(n=>({...file,filename:name+'.'+n}))});
    const names=(await simpleParser(outgoing.raw)).attachments.map(a=>a.filename!);
    expect(names[0]).toMatch(/\.pdf\.001$/);
    expect(names[1]).toBe(names[0].slice(0,-3)+'002');
    expect(names.every(n=>Buffer.byteLength(n)<=240 && !n.includes('\ufffd'))).toBe(true);
  });
  it.each([true,false])('identifies embedded signature images separately from user file attachments (disposition present: %s)', async explicit => {
    const raw = source([base[0],'Subject: Re: review','Content-Type: multipart/related; boundary=msg'],
      ['--msg','Content-Type: text/html; charset=utf-8','','<p>通过</p><div class="gmail_signature"><img src="cid:brand"></div>',
        '--msg','Content-Type: image/png; name="logo.png"',...(explicit?['Content-Disposition: inline; filename="logo.png"']:[]),'Content-ID: <brand>','','logo',
        '--msg','Content-Type: image/png','Content-Disposition: attachment; filename="evidence.png"','','photo','--msg--'].join('\r\n'));
    const parsed=await messages.parseIncoming(raw,opts);
    expect(parsed?.text).toBe('通过');
    expect(parsed?.attachments.map(f=>[f.filename,f.inline===true])).toEqual([['logo.png',true],['evidence.png',false]]);
  });
  it('converts an HTML-only reply to useful text and decodes a MIME attachment without mixing it into the body', async () => {
    const raw = source([base[0], 'Subject: Re: request', 'Content-Type: multipart/mixed; boundary=parts'],
      ['--parts', 'Content-Type: text/html; charset=utf-8', '', '<p>请发<strong>终稿</strong></p><div class="gmail_quote"><p>旧问题</p></div>',
        '--parts', "Content-Type: application/octet-stream", "Content-Disposition: attachment; filename*=UTF-8''%E9%99%84%E4%BB%B6.bin",
        'Content-Transfer-Encoding: base64', '', 'AAEC/w==', '--parts--'].join('\r\n'));
    const result = await messages.parseIncoming(raw, opts);
    expect(result?.text).toBe('请发终稿');
    expect(result?.attachments).toEqual([{ filename: '附件.bin', contentType: 'application/octet-stream', content: Buffer.from([0,1,2,255]) }]);
    expect(await messages.parseIncoming(raw, {...opts, limits:{maxMessageBytes:10000, maxAttachmentBytes:3, maxAttachments:2}})).toBeNull();
  });
});

describe('DKIM identity for automated intake', () => {
  const {publicKey, privateKey} = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const d = 'example.org';
  // In these fixtures DNS is the only external service. The genuine signer and verifier use fresh keys.
  const key = publicKey.export({type:'spki', format:'der'}).toString('base64');
  const resolver = async (name: string, type: string) =>
    ['fixture._domainkey.example.org', 'fixture._domainkey.other.example'].includes(name) && type === 'TXT' ? [[`v=DKIM1; p=${key}`]] : [];
  const addressed = (recipientHeaders:string[]) => source([...base, ...recipientHeaders, 'Message-ID: <work@example.org>']);
  const raw = addressed(['To: '+opts.account]);
  const headers = ['from','to','subject','content-type','message-id'];
  async function sign(headerList = headers, signingDomain = d, maxBodyLength?: number, original = raw) {
    const signed = await dkimSign(original, {headerList, signatureData: [{signingDomain, selector:'fixture',
      privateKey:privateKey.export({type:'pkcs8',format:'pem'}), maxBodyLength}]});
    expect(signed.errors).toHaveLength(0);
    return Buffer.concat([Buffer.from(signed.signatures), original]);
  }
  it('accepts a domain-aligned signature covering the sender, task headers and complete content', async () => {
    expect((await messages.parseIncoming(await sign(), {...opts, resolver}))?.verifiedSender).toBe(true);
  });
  it('requires the signature to cover a recipient header naming the intake mailbox', async () => {
    const notForIntake = await sign(headers,d,undefined,addressed(['To: colleague@example.org']));
    const onlyBlindCopy = await sign(headers.filter(h=>h!=='to'),d,undefined,addressed([]));
    const unsignedRecipient = await sign(headers.filter(h=>h!=='to'));
    for (const original of [notForIntake,onlyBlindCopy,unsignedRecipient]) {
      expect((await messages.parseIncoming(original,{...opts,resolver}))?.verifiedSender).toBe(false);
    }
    const carbonCopy = await sign([...headers,'cc'],d,undefined,addressed(['To: colleague@example.org','Cc: '+opts.account]));
    expect((await messages.parseIncoming(carbonCopy,{...opts,resolver}))?.verifiedSender).toBe(true);
  });
  it('requires a signed real subject and Message-ID before using a signature to bypass the mailbox challenge', async () => {
    for (const omit of ['message-id','subject']) {
      const signed = await sign(headers.filter(header => header !== omit));
      const modified = Buffer.from(signed.toString().split('\r\n').filter(line => !line.toLowerCase().startsWith(omit + ':')).join('\r\n'));
      expect((await messages.parseIncoming(modified, {...opts, resolver}))?.verifiedSender).toBe(false);
    }
  });
  it('requires a trusted signature for both the subject and the MIME interpretation of the body', async () => {
    for (const required of ['subject','content-type','message-id']) {
      expect((await messages.parseIncoming(await sign(headers.filter(name=>name!==required)), {...opts, resolver}))?.verifiedSender).toBe(false);
    }
    const signed = await sign();
    for (const modified of [
      Buffer.from(signed.toString().replace('工作说明', '修改后的任务')),
      Buffer.concat([Buffer.from('Subject: different\r\n'), signed]),
      Buffer.concat([Buffer.from('In-Reply-To: <other@163.com>\r\n'), signed]),
      await sign(headers, 'other.example'), await sign(headers, d, 2),
    ]) expect((await messages.parseIncoming(modified, {...opts, resolver}))?.verifiedSender).toBe(false);
  });
});

describe('outgoing MIME', () => {
  const outgoing = {to:'registered@example.org', subject:'交付', messageId:'<stable@163.com>', inReplyTo:'<input@example.org>',
    references:['<old@163.com>', '<input@example.org>'], markdown:'# 结果\n\n**完成** [附件说明](https://example.org/guide)\n\n<p>原文</p>\n\n![跟踪](https://example.org/pixel)\n\n[链接](javascript:alert)',
    attachments:[{filename:'报告.pdf',contentType:'application/pdf',content:Buffer.from('some bytes')}]};
  it('produces a real UTF-8 multipart email, stable threading headers and precisely one envelope recipient', async () => {
    const built = await messages.composeOutgoing(opts.account, outgoing);
    expect(built.envelope).toEqual({from:opts.account,to:[outgoing.to]});
    const mail = await simpleParser(built.raw);
    expect(mail.to).toMatchObject({value:[{address:'registered@example.org'}]});
    expect(mail.cc).toBeUndefined();
    expect(mail.bcc).toBeUndefined();
    expect(mail).toMatchObject({subject:'交付', messageId:'<stable@163.com>', inReplyTo:'<input@example.org>', references:outgoing.references});
    expect(mail.html).toContain('<strong>完成</strong>');
    expect(mail.html).toContain('href="https://example.org/guide"');
    expect(mail.html).not.toMatch(/<img\b|href="javascript:|<p>原文<\/p>/i);
    expect(mail.text).toContain('完成');
    expect(mail.text).not.toContain('**完成**');
    expect(mail.attachments).toHaveLength(1);
    expect(mail.attachments[0]).toMatchObject({filename:'报告.pdf',contentType:'application/pdf',contentDisposition:'attachment',content:Buffer.from('some bytes')});
  });
  it.each(['one@example.org,two@example.org','one@example.org\r\nBcc: two@example.org','First <one@example.org>'])('rejects non addr-spec recipients %s', async to => {
    await expect(messages.composeOutgoing(opts.account, {...outgoing,to})).rejects.toThrow();
  });
  it('rejects path-only attachments and final RFC822 messages exceeding the configured size', async () => {
    await expect(messages.composeOutgoing(opts.account, {...outgoing, attachments:[{filename:'file',contentType:'text/plain',path:'C:/some-file'}] as never})).rejects.toThrow();
    await expect(messages.composeOutgoing(opts.account, outgoing, {maxMessageBytes:300,maxAttachmentBytes:300,maxAttachments:1})).rejects.toThrow();
  });
});
