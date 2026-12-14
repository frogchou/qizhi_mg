import {BadRequestException, ConflictException, Controller, Get, Headers, HttpCode, Inject,
  NotFoundException, Param, Post, Req, Res, UseGuards} from '@nestjs/common';
import {createHash,randomUUID} from 'node:crypto';
import type {FastifyReply, FastifyRequest} from 'fastify';
import type {DataSource,EntityManager} from 'typeorm';
import {CurrentToken,TokenAuthGuard} from '../config/auth.guard.js';
import type {ConsoleToken} from '../config/console-tokens.js';
import {CONTROL_PLANE_DATA_SOURCE} from '../registry/registry.service.js';
import {readChannelDelivery} from '../tasks/delivery-content.js';
import {TaskInputService, type TaskInputSummary} from '../tasks/task-input.service.js';
import {contentDisposition} from '../tasks/tasks.controller.js';
import {TaskService} from '../tasks/tasks.service.js';

const digest=(s:string)=>createHash('sha256').update(s).digest('hex');
type Order={id:string;state:string;failure_code:string|null;created_at:Date;updated_at:Date};
const errors:Record<string,string>={
  PLANNING_FAILED:'中台无法为需求生成执行计划。',
  EXECUTION_FAILED:'中台执行失败，请按工单号查询执行记录。',
  MISSING_INPUT:'缺少无法自动填写的必要资料，请在新工单中提供。',
  INTERACTION_LIMIT:'交互次数超过上限，请完善需求后重新提交。',
  AUTHORIZATION_REQUIRED:'所需操作需要人工授权，无法无人值守执行。',
  ORDER_TIMEOUT:'工单超过无人值守处理时限。',
};
function project(order:Order) {
  const {id:orderId,state,failure_code}=order;
  const code=failure_code ?? (state==='planning_failed'?'PLANNING_FAILED':state==='failed'?'EXECUTION_FAILED':null);
  const status=code?'failed':state==='accepted'?'succeeded':state==='cancelled'?'cancelled':state==='received'?'queued':'running';
  return {orderId,status,createdAt:order.created_at,updatedAt:order.updated_at,
    ...(code?{error:{code,message:errors[code]}}:{})};
}

async function readRequest(req:FastifyRequest,inputs:TaskInputService,subject:string,files:TaskInputSummary[]){
  let requirement:unknown;
  if (req.isMultipart?.()){
    const {maxFileBytes,maxInputCount,maxTotalBytes}=inputs.limits();
    let bytes=0;
    for await(const part of req.parts({limits:{files:maxInputCount,fields:1,parts:maxInputCount+1,
        fieldSize:128_000,fileSize:maxFileBytes,fieldNameSize:64}})){
      if(part.type==='field' && part.fieldname==='requirement' && !part.valueTruncated && requirement===undefined){
        requirement=part.value;
      }else if(part.type==='file' && part.fieldname==='file' && part.filename){
        const file=await inputs.stageUpload({originalFilename:part.filename,mediaType:part.mimetype,stream:part.file,ownerSubject:subject});
        files.push(file); bytes+=file.sizeBytes;
        if(bytes>maxTotalBytes)throw new BadRequestException('附件总量超过工单限制。');
      }else{
        if(part.type==='file')part.file.resume();
        throw new BadRequestException('请提交一个 requirement 和可重复的 file 字段。');
      }
    }
  }else{
    const body=req.body;
    if(!body || typeof body!=='object' || Object.keys(body).some(k=>k!=='requirement'))
      throw new BadRequestException('JSON 请求只接受 requirement 字段。');
    requirement=(body as {requirement?:unknown}).requirement;
  }
  if(typeof requirement!=='string'|| !requirement.trim() || requirement.length>32000 || requirement.includes('\0'))
    throw new BadRequestException('requirement 必须是非空文本，最长 32000 字符。');
  return requirement.trim();
}

@Controller('/v1/intake/api/orders')
@UseGuards(TokenAuthGuard)
export class ApiOrdersController {
  constructor(@Inject(CONTROL_PLANE_DATA_SOURCE) private db:DataSource,
    @Inject(TaskService) private tasks:TaskService,@Inject(TaskInputService) private inputs:TaskInputService){}

  @Post() @HttpCode(202)
  async create(@CurrentToken() token:ConsoleToken,@Req() req:FastifyRequest,@Headers('idempotency-key') key?:string){
    if(key!==undefined && !/^[A-Za-z0-9._-]{1,160}$/.test(key))throw new BadRequestException('Idempotency-Key 格式无效。');
    const keyHash=key?digest(key):null;
    const subject='api-gateway:'+token.id+':'+randomUUID();
    const files:TaskInputSummary[]=[];
    try{
      const goal=await readRequest(req,this.inputs,subject,files);
      const fingerprint=digest(JSON.stringify([goal,files.map(f=>[f.originalFilename,f.mediaType,f.sha256])]));
      const {taskId}=await this.tasks.createChannelTask('api',{
        goal,inputIds:files.map(f=>f.id),uploadSubject:subject,
        prepare:async manager=>{
          if(keyHash){
            // Serialize only concurrent submissions of the same key, including the first insert.
            await manager.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[token.id+':'+keyHash]);
            const [previous]=await manager.query(`SELECT g.task_id,t.state,g.request_hash FROM api_gateway_orders g
              JOIN tasks t ON t.id=g.task_id AND t.owner_token_id=g.owner_token_id
              WHERE g.owner_token_id=$1 AND g.key_hash=$2`,[token.id,keyHash]);
            if(previous){
              if(previous.request_hash!==fingerprint)throw new ConflictException('相同 Idempotency-Key 已用于不同内容。');
              return {replay:{taskId:previous.task_id,state:previous.state}};
            }
          }
          return {ownerTokenId:token.id};
        },
        commit:async(manager,id)=>{
          await manager.query(`INSERT INTO api_gateway_orders(task_id,owner_token_id,key_hash,request_hash)
            VALUES($1,$2,$3,$4)`,[id,token.id,keyHash,fingerprint]);
        }
      });
      return this.status(token,taskId);
    }finally{
      await Promise.all(files.map(file=>this.inputs.discardStagedUpload(file.id,subject)));
    }
  }

  private async lookup(db:Pick<EntityManager,'query'>,token:ConsoleToken,id:string,lock=false){
    const [row]=await db.query<Order[]>(`SELECT t.id,t.state,t.created_at,t.updated_at,g.failure_code FROM api_gateway_orders g
      JOIN tasks t ON t.id=g.task_id AND t.owner_token_id=g.owner_token_id
      WHERE t.source_system='api' AND t.id=$1 AND g.owner_token_id=$2 ${lock?'FOR SHARE OF t':''}`,[id,token.id]);
    if(!row)throw new NotFoundException('未找到工单。');
    return row;
  }

  @Get(':id')
  async status(@CurrentToken() token:ConsoleToken,@Param('id') id:string){
    return project(await this.lookup(this.db,token,id));
  }

  @Post(':id/stop') @HttpCode(200)
  async stop(@CurrentToken() token:ConsoleToken,@Param('id') id:string){
    await this.tasks.stopTask(id,async manager=>{await this.lookup(manager,token,id);});
    return this.status(token,id);
  }

  private async delivery(token:ConsoleToken,id:string){
    return this.db.transaction(async manager=>{
      const order=await this.lookup(manager,token,id,true);
      if(order.state!=='accepted'||order.failure_code)throw new ConflictException('工单没有已验收的成果。');
      return readChannelDelivery(manager,id);
    });
  }

  @Get(':id/result')
  async result(@CurrentToken() token:ConsoleToken,@Param('id') id:string){
    const delivery=await this.delivery(token,id);
    const answers=delivery.answers.map(({title,format,body})=>({title,format,body}));
    const files=delivery.files.map(f=>({fileId:f.id,name:f.filename,sizeBytes:f.size,
      downloadUrl:'/api/v1/orders/'+id+'/files/'+f.id}));
    return {orderId:id,status:'succeeded',result:{
      text:answers.map(a=>a.body).join('\n\n'),format:answers.some(a=>a.format==='markdown')?'markdown':'text',answers,files}};
  }

  @Get(':id/files/:fileId')
  async file(@CurrentToken() token:ConsoleToken,@Param('id') id:string,@Param('fileId') fileId:string,@Res() reply:FastifyReply){
    const {files}=await this.delivery(token,id);
    if(!files.some(f=>f.id===fileId))throw new NotFoundException('未找到交付文件。');
    const file=await this.tasks.downloadArtifact(id,fileId);
    return reply.header('content-type',file.mediaType).header('content-disposition',contentDisposition(file.fileName))
      .header('x-content-type-options','nosniff').send(file.content);
  }
}
