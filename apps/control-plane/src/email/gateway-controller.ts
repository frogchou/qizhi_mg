import {BadRequestException,Body,Controller,Inject,Injectable,Post,Req,Res,UnauthorizedException,UseGuards,type CanActivate,type ExecutionContext} from '@nestjs/common';
import type {FastifyReply,FastifyRequest,RouteOptions} from 'fastify';
import type {DataSource} from 'typeorm';
import {matchesHash} from '../config/auth.guard.js';
import {CONTROL_PLANE_DATA_SOURCE} from '../registry/registry.service.js';
import {contentDisposition} from '../tasks/tasks.controller.js';
import {EmailInbox,emailWireLimit} from './inbox.js';
import {EmailOutbox} from './outbox.js';
import {serviceAccount} from './mail-queue.js';

function authorized(request:FastifyRequest){
  const expected=process.env.MG_EMAIL_SERVICE_TOKEN_HASH?.trim();
  const bearer=request.headers.authorization?.match(/^Bearer (.+)$/i)?.[1];
  return !!expected && /^[a-f0-9]{64}$/i.test(expected) && !!bearer && matchesHash(bearer,expected) &&
    request.headers['x-qizhi-mailbox']===serviceAccount();
}
@Injectable()
export class EmailServiceGuard implements CanActivate {
  canActivate(context:ExecutionContext){
    if(!authorized(context.switchToHttp().getRequest()))throw new UnauthorizedException('需要邮件接入服务身份。');
    return true;
  }
}
export function emailUploadLimit(route:RouteOptions){
  if(route.method!=='POST' || route.url!=='/v1/intake/email/ingest')return;
  route.bodyLimit=emailWireLimit;
  const early=async(req:FastifyRequest,res:FastifyReply)=>{if(!authorized(req))return res.status(401).send({message:'需要邮件接入服务身份。'});};
  route.onRequest=[early,...(route.onRequest ? Array.isArray(route.onRequest)?route.onRequest:[route.onRequest] : [])];
}
type Claim={id:string;lease:string};
function claim(body:Claim){
  if(!body || typeof body.id!=='string' || body.id.length>600 || !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(body.lease))
    throw new BadRequestException('无效的投递凭证。');
  return body;
}
@Controller('/v1/intake/email')
@UseGuards(EmailServiceGuard)
export class EmailGatewayController {
  constructor(@Inject(EmailInbox) private inbox:EmailInbox,@Inject(EmailOutbox) private outbox:EmailOutbox,
    @Inject(CONTROL_PLANE_DATA_SOURCE) private db:DataSource){}
  @Post('registered') registered(@Body() b:{from:string;receivedAt:string}){return this.inbox.registered(b.from,b.receivedAt);}
  @Post('rejected') rejected(@Body() b:Parameters<EmailInbox['rejected']>[0]){return this.inbox.rejected(b);}
  @Post('ingest') ingest(@Body() b:Parameters<EmailInbox['ingest']>[0]){return this.inbox.ingest(b);}
  @Post('sync') sync(@Body() b:{after?:string}){return this.outbox.sync(b.after);}
  @Post('next') next(){return this.outbox.next();}
  @Post('file') async file(@Body() b:Claim & {fileId:string},@Res() res:FastifyReply){
    const {id,lease}=claim(b),f=await this.outbox.file(id,lease,b.fileId);
    return res.header('content-type',f.contentType).header('content-disposition',contentDisposition(f.filename))
      .header('x-content-type-options','nosniff').send(f.content);
  }
  @Post('begin') begin(@Body() b:Claim){const {id,lease}=claim(b);return this.outbox.begin(id,lease);}
  @Post('finish') finish(@Body() b:Claim & {outcome:Parameters<EmailOutbox['finish']>[2]}){
    const {id,lease}=claim(b);return this.outbox.finish(id,lease,b.outcome);
  }
  @Post('heartbeat') async heartbeat(@Body() b:{connected:boolean}){
    if(typeof b?.connected!=='boolean')throw new BadRequestException('无效的邮箱连接状态。');
    await this.db.query(`INSERT INTO email_gateway_health(account,connected) VALUES($1,$2)
      ON CONFLICT(account) DO UPDATE SET connected=excluded.connected,checked_at=clock_timestamp()`,[serviceAccount(),b.connected]);
    return {recorded:true};
  }
}