import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import nodemailer from 'nodemailer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MailTransport, readMailTransportConfig, type MailTransportConfig, type IncomingMail, type RejectedMail } from './transport';

const network = vi.hoisted(() => ({connect: null as null | ((options: Record<string, unknown>) => Inbox)}));
vi.mock('imapflow', () => ({ImapFlow: class {constructor(options: Record<string, unknown>) {return network.connect!(options);}}}));

const account = 'intake@163.com';
const sender = 'customer@example.org';
const earlier = new Date('2001-01-01T00:00:00Z');
const later = new Date('2099-12-11T09:09:09Z');
function email(uid: number, from = sender, date = later) {
  const raw = Buffer.from(['From: ' + from, 'Subject: work', 'Message-ID: <' + uid + '@example.org>',
    'Date: Fri, 9 Oct 2009 09:05:00 +0000', '', 'hello'].join('\r\n'));
  return {uid, raw, date, from, size:raw.length};
}

class Inbox extends EventEmitter {
  // The remote fixture returns old UIDs too, as IMAP's reversed n:* range does.
  readonly fetched: number[] = [];
  readonly opened: unknown[] = [];
  constructor(private remote: {validity:bigint; mail:ReturnType<typeof email>[]}) {super();}
  async connect() {}
  close() {this.emit('close');}
  async mailboxOpen(path: string, options: unknown) {
    this.opened.push({path,options});
    return {path,uidValidity:this.remote.validity};
  }
  async search(query: {smaller?:number}) {
    return this.remote.mail.filter(row => query.smaller === undefined || row.size < query.smaller).map(row => row.uid).reverse();
  }
  async fetchOne(uid: number | string, query: {source?:unknown;headers?:string[]}) {
    const row = this.remote.mail.find(item => item.uid === Number(uid));
    if (!row) return false;
    if (query.headers) {
      const header = row.raw.toString().split('\r\n\r\n',1)[0].split('\r\n').filter(line =>
        query.headers!.includes(line.split(':',1)[0].toLowerCase()));
      return {uid:row.uid,headers:Buffer.from(header.join('\r\n') + '\r\n\r\n')};
    }
    if (query.source) {
      this.fetched.push(row.uid);
      return {uid:row.uid,source:row.raw};
    }
    return {uid:row.uid,size:row.size,internalDate:row.date,envelope:{from:[{address:row.from}]}};
  }
}

let root: string;
let config: MailTransportConfig;
let clients: Inbox[];
let imapOptions: Record<string, unknown>;
let active: MailTransport[];
let remote: {validity: bigint; mail: ReturnType<typeof email>[]};
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(),'email-transport-'));
  config = readMailTransportConfig({EMAIL_ACCOUNT:account,EMAIL_AUTH_CODE:'test-only',EMAIL_CURSOR_PATH:join(root,'cursor')});
  config.pollMs = 25;
  clients = []; active = []; remote = {validity:17n,mail:[]};
  network.connect = options => {
    imapOptions = options;
    const client = new Inbox(remote);
    clients.push(client);
    return client;
  };
});
afterEach(async () => {
  await Promise.all(active.map(reader => reader.stop()));
  vi.restoreAllMocks();
  await rm(root, {recursive:true,force:true});
});
function reader(onMail: (mail: IncomingMail) => Promise<void>, registered?: (from: string, receivedAt: string) => Promise<boolean>,
                onError?: (err: Error) => void, onRejected?: (mail: RejectedMail) => Promise<void>) {
  const client = new MailTransport(config,{onMail,registered,onError,onRejected});
  active.push(client);
  return client;
}

describe('durable IMAP intake', () => {
  it('notifies only a registered human about an oversized message without downloading its body; a failed notice is replayable', async () => {
    config.limits.maxMessageBytes = 300;
    const oversized = (uid: number, from: string, extra: string[]) => ({...email(uid,from),size:2_000,
      raw:Buffer.from(['From: ' + from,...extra,'','irrelevant body'].join('\r\n'))});
    remote.mail = [
      oversized(1,'other@example.org',[]), oversized(2,account,[]),
      oversized(3,sender,['Auto-Submitted: auto-generated']), oversized(4,sender,['Return-Path: <>']),
      oversized(5,sender,['X-Spam-Flag: YES']), oversized(6,sender,[]), oversized(7,sender,['Message-ID: <big@example.org>']), email(8),
    ];
    const attempts: RejectedMail[] = [], received: string[] = [];
    let accepting = false;
    const first = reader(async mail => {received.push(mail.messageId);}, async from => from === sender, undefined, async notice => {
      attempts.push(notice); if (!accepting) throw new Error('notice queue offline');
    });
    await first.start();
    await vi.waitFor(() => expect(attempts.length).toBeGreaterThan(0));
    await first.stop();
    expect(JSON.parse(await readFile(config.cursorPath,'utf8')).lastUid).toBe(5);
    expect(clients.flatMap(c => c.fetched)).toEqual([]);
    expect(attempts[0]).toMatchObject({from:sender,receivedAt:later.toISOString(),reason:'too-large'});
    expect(attempts[0].messageId).toMatch(/^<[^<>]+@[^<>]+>$/);
    const firstId = attempts[0].messageId; accepting = true;
    await first.start();
    await vi.waitFor(() => expect(received).toEqual(['<8@example.org>']));
    expect(attempts.at(-2)?.messageId).toBe(firstId);
    expect(attempts.at(-1)?.messageId).toBe('<big@example.org>');
    expect(clients.flatMap(c => c.fetched)).toEqual([8]);
  });
  it('reports oversized decoded attachments, text, and invalid body content and then processes the next email', async () => {
    config.limits.maxAttachmentBytes = 2;
    const withBody = (uid: number, headers: string[], body: string) => {
      const raw = Buffer.from(['From: ' + sender, 'Message-ID: <input' + uid + '@example.org>', ...headers, '', body].join('\r\n'));
      return {...email(uid),raw,size:raw.length};
    };
    remote.mail = [
      withBody(1,['Content-Type: multipart/mixed; boundary=xyz'],[
        '--xyz','Content-Type: text/plain','','hello','--xyz','Content-Type: application/pdf','Content-Disposition: attachment; filename="file.pdf"',
        'Content-Transfer-Encoding: base64','','YWFh','--xyz--'].join('\r\n')),
      withBody(2,['Content-Type: text/plain'],'a'.repeat(1_000_001)),
      withBody(3,['Content-Type: text/plain'],'embedded\x00zero'), email(4),
    ];
    const rejected: RejectedMail[] = [], received: string[] = [];
    const flow = reader(async mail=>{received.push(mail.messageId);}, async()=>true, undefined, async notice=>{rejected.push(notice);});
    await flow.start();
    await vi.waitFor(() => expect(received).toEqual(['<4@example.org>']));
    expect(rejected.map(n=>[n.messageId,n.reason])).toEqual([
      ['<input1@example.org>','too-large'],['<input2@example.org>','too-large'],['<input3@example.org>','invalid'],
    ]);
  });
  it('opens the INBOX read-only over TLS and checks INTERNALDATE, envelope registration and size before downloading', async () => {
    config.limits.maxMessageBytes = 1000;
    remote.mail.push(email(1,sender,earlier), email(2,'unknown@example.net'), {...email(3),size:1500}, email(4));
    const received: IncomingMail[] = [], checked: string[] = [];
    const flow = reader(async mail => {received.push(mail);}, async (from, timestamp) => {
      expect(timestamp).toBe(later.toISOString()); checked.push(from); return from === sender;
    });
    await flow.start();
    await vi.waitFor(() => expect(received).toHaveLength(1));
    expect(received[0]).toMatchObject({messageId:'<4@example.org>', receivedAt:later.toISOString(), from:sender});
    expect(clients[0].fetched).toEqual([4]);
    expect(checked).toContain('unknown@example.net');
    expect(clients[0].opened).toEqual([{path:'INBOX',options:{readOnly:true}}]);
    expect(imapOptions).toMatchObject({host:'imap.163.com',port:993,secure:true,auth:{user:account,pass:'test-only'},tls:{rejectUnauthorized:true}});
    expect(flow.connected).toBe(true);
    await flow.stop();
    expect(flow.connected).toBe(false);
    expect(JSON.parse(await readFile(config.cursorPath,'utf8'))).toMatchObject({uidValidity:'17',lastUid:4});
  });
  it('receives an EXISTS immediately and catches missed events by polling', async () => {
    const ids: string[] = [];
    config.pollMs = 60_000;
    const first = reader(async mail => {ids.push(mail.messageId);});
    await first.start();
    await vi.waitFor(() => expect(first.connected).toBe(true));
    remote.mail.push(email(5)); clients[0].emit('exists');
    await vi.waitFor(() => expect(ids).toEqual(['<5@example.org>']));
    await first.stop();
    config.pollMs = 25;
    const next = reader(async mail => {ids.push(mail.messageId);});
    await next.start();
    await vi.waitFor(() => expect(next.connected).toBe(true));
    remote.mail.push(email(6));
    await vi.waitFor(() => expect(ids).toEqual(['<5@example.org>','<6@example.org>']));
  });
  it('replays a failed callback before later messages and resumes after a restart', async () => {
    remote.mail = [email(6),email(7),email(8)];
    const events: string[] = [];
    const first = reader(async mail => {
      events.push(mail.messageId);
      if (mail.messageId === '<7@example.org>') throw new Error('upstream unavailable');
    });
    await first.start();
    await vi.waitFor(() => expect(events).toContain('<7@example.org>'));
    await first.stop();
    expect(events).not.toContain('<8@example.org>');
    expect(JSON.parse(await readFile(config.cursorPath,'utf8')).lastUid).toBe(6);
    const replay: string[] = [];
    const second = reader(async mail => {replay.push(mail.messageId);});
    await second.start();
    await vi.waitFor(() => expect(replay).toEqual(['<7@example.org>','<8@example.org>']));
    await second.stop();
    // A new UID namespace can reuse small numbers. INTERNALDATE still bounds the rescan.
    remote.validity = 22n; remote.mail = [email(1,sender,earlier),email(2)];
    await second.start();
    await vi.waitFor(() => expect(replay.at(-1)).toBe('<2@example.org>'));
    expect(replay).not.toContain('<1@example.org>');
  });
  it('keeps registration service failures retryable without fetching a single body', async () => {
    remote.mail.push(email(2));
    const errors: Error[] = [], ids: string[] = [];
    let available = false;
    const conn = reader(async mail => {ids.push(mail.messageId);}, async () => {
      if (!available) throw new Error('lookup offline');
      return true;
    }, e => errors.push(e));
    await conn.start();
    await vi.waitFor(() => expect(errors.length).toBeGreaterThan(0));
    expect(clients.flatMap(c => c.fetched)).toEqual([]);
    expect(JSON.parse(await readFile(config.cursorPath,'utf8')).lastUid).toBe(0);
    available = true;
    await vi.waitFor(() => expect(ids).toEqual(['<2@example.org>']));
  });
  it('persists activation before it can connect, and catches up after a lost connection', async () => {
    const create = network.connect!;
    let offline = true;
    network.connect = options => {
      const inbox = create(options) as Inbox;
      if (offline) inbox.connect = async () => {throw new Error('offline');};
      return inbox;
    };
    const ids: string[] = [], errors: Error[] = [];
    const flow = reader(async mail => {ids.push(mail.messageId);}, undefined, e => errors.push(e));
    await flow.start();
    await vi.waitFor(() => expect(errors.length).toBeGreaterThan(0));
    expect(flow.connected).toBe(false);
    const activated = JSON.parse(await readFile(config.cursorPath,'utf8')).activatedAt;
    expect(Date.parse(activated)).toBeGreaterThan(0);
    remote.mail.push(email(1,sender,earlier),email(2)); offline = false;
    await vi.waitFor(() => expect(ids).toEqual(['<2@example.org>']));
    clients.at(-1)!.close();
    expect(flow.connected).toBe(false);
    remote.mail.push(email(3));
    await vi.waitFor(() => expect(ids).toEqual(['<2@example.org>','<3@example.org>']));
    expect(JSON.parse(await readFile(config.cursorPath,'utf8')).activatedAt).toBe(activated);
  });
  it('refuses a corrupt cursor instead of treating it as a new installation', async () => {
    await writeFile(config.cursorPath,'{"partial":true}');
    const flow = reader(async () => {});
    await expect(flow.start()).rejects.toThrow(/cursor/i);
    expect(clients).toHaveLength(0);
    expect(await readFile(config.cursorPath,'utf8')).toBe('{"partial":true}');
  });
});

describe('SMTP submission', () => {
  const mail = {to:sender,subject:'完成',messageId:'<outbound@163.com>',markdown:'交付完成'};
  it.each([
    [{code:'EENVELOPE',responseCode:450}, 'not-accepted',true],
    [{code:'EENVELOPE',responseCode:550}, 'not-accepted',false],
    [{code:'ESOCKET',originalCode:'ECONNREFUSED',syscall:'connect'},'not-accepted',true],
    [{code:'ETIMEDOUT',timeoutType:'CONNECT_TIMEOUT'},'not-accepted',true],
    [{code:'ETIMEDOUT',timeoutType:'SOCKET_TIMEOUT',command:'CONN'},'unknown',false],
    [{code:'ECONNECTION',command:'CONN'},'unknown',false],
  ])('preserves the SMTP acceptance uncertainty of %o', async (failure, delivery, retryable) => {
    vi.spyOn(nodemailer,'createTransport').mockReturnValue({sendMail:async () => {throw Object.assign(new Error('SMTP failed'),failure);}} as never);
    const flow = reader(async () => {});
    await expect(flow.send(mail)).rejects.toMatchObject({name:'MailSendError', delivery, retryable});
  });
  it('submits the exact generated bytes over authenticated TLS without alternative recipients or IO-backed content', async () => {
    let submitted: {raw:Buffer;envelope:{from:string;to:string[]}} | undefined;
    const create = vi.spyOn(nodemailer,'createTransport').mockReturnValue({sendMail:async (payload: typeof submitted) => {
      submitted = payload; return {accepted:[sender],rejected:[]};
    }} as never);
    const flow = reader(async () => {});
    await flow.send(mail);
    expect(create).toHaveBeenCalledWith(expect.objectContaining({host:'smtp.163.com',port:465,secure:true,
      auth:{user:account,pass:'test-only'},tls:expect.objectContaining({rejectUnauthorized:true}),disableFileAccess:true,disableUrlAccess:true}));
    expect(submitted?.envelope).toEqual({from:account,to:[sender]});
    expect(submitted?.raw.toString()).toMatch(/Message-ID: <outbound@163.com>/i);
    await expect(flow.send({...mail,to:'a@example.org,b@example.org'})).rejects.toMatchObject({delivery:'not-accepted',retryable:false});
  });
});
