import type {IncomingMail,OutgoingMail} from './message.js';

export type PreparedMail=Omit<OutgoingMail,'attachments'> & {id:string;lease:string;files:{id:string;filename:string}[]};
type Body=Record<string,unknown>;
type Result={mail?:PreparedMail|null;allowed?:boolean;recorded?:boolean;registered?:boolean;next?:string|null};
type Client={json(operation:string,body?:Body):Promise<Result>;file(body:Body):Promise<{content:Buffer;contentType:string}>};
class MailApiError extends Error {constructor(readonly status:number,operation:string){super('中台邮件接口 '+operation+' HTTP '+status);}}
export class ControlPlaneMailClient implements Client {
  private readonly url:URL;
  constructor(url:string,private readonly token:string,private readonly account:string) {
    this.url=new URL(url);
    if(!token.trim() || this.url.username || this.url.password || this.url.search || this.url.hash ||
      !(this.url.protocol==='https:' || (this.url.protocol==='http:' && ['localhost','127.0.0.1','[::1]'].includes(this.url.hostname))))
      throw new Error('请为邮件服务配置 HTTPS 或本机中台地址和独立服务凭证。');
  }
  private async post(operation:string,body:Body) {
    const res=await fetch(new URL('/v1/intake/email/'+operation,this.url),{method:'POST',redirect:'error',
      headers:{'content-type':'application/json',authorization:'Bearer '+this.token,'x-qizhi-mailbox':this.account},
      body:JSON.stringify(body),signal:AbortSignal.timeout(120_000)});
    if(!res.ok){await res.body?.cancel();throw new MailApiError(res.status,operation);}
    return res;
  }
  async json(operation:string,body:Body={}) {return (await (await this.post(operation,body)).json()) as Result;}
  async file(body:Body){
    const r=await this.post('file',body);
    return {content:Buffer.from(await r.arrayBuffer()),contentType:r.headers.get('content-type') || 'application/octet-stream'};
  }
}
export class MailWorker {
  constructor(private readonly client:Client,private readonly send:(m:OutgoingMail)=>Promise<void>){}
  async receive(m:IncomingMail){
    const {attachments,...rest}=m;
    try{await this.client.json('ingest',{...rest,attachments:attachments.map(f=>({filename:f.filename,contentType:f.contentType,base64:f.content.toString('base64'),...(f.inline && {inline:true})}))});}
    catch(error){
      if(!(error instanceof MailApiError) || ![400,413,422].includes(error.status))throw error;
      await this.rejected({from:m.from,messageId:m.messageId,receivedAt:m.receivedAt,reason:error.status===413?'too-large':'invalid'});
    }
  }
  async rejected(item:{from:string;receivedAt:string;messageId:string;reason:'too-large'|'invalid'}){await this.client.json('rejected',item);}
  async registered(from:string,receivedAt:string){return (await this.client.json('registered',{from,receivedAt})).registered===true;}
  async deliver(){
    const {mail}=await this.client.json('next');
    if(!mail)return false;
    const {id,lease,files,...message}=mail, ticket={id,lease};
    const attachments:NonNullable<OutgoingMail['attachments']>=[];
    try {
      for(const file of files)attachments.push({filename:file.filename,...await this.client.file({...ticket,fileId:file.id})});
    } catch(error){await this.client.json('finish',{...ticket,outcome:'retry'});throw error;}
    if(!(await this.client.json('begin',ticket)).allowed)return true;
    let outcome:'sent'|'unknown'|'failed'|'retry'='sent';
    try{await this.send({...message,attachments});}
    catch(error){
      const failure=error as {delivery?:string;retryable?:boolean};
      outcome=failure?.delivery==='not-accepted' ? (failure.retryable?'retry':'failed') : 'unknown';
    }
    // Retry the acknowledgement only. SMTP may already have accepted this exact message.
    let lastError:unknown;
    for(let attempt=0;attempt<3;attempt++){
      try{if((await this.client.json('finish',{...ticket,outcome})).recorded)return true;throw Error('邮件发送回执尚未登记。');}
      catch(error){lastError=error;}
    }
    throw lastError;
  }
}