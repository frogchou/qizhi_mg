import { BadRequestException, Body, ConflictException, Controller, Inject, NotFoundException, Param, Post } from '@nestjs/common';
import type { DataSource } from 'typeorm';
import { CONTROL_PLANE_DATA_SOURCE } from '../registry/registry.service.js';
import { activeTaskLease } from './active-task-lease.js';
import { workNoteFields, type WorkNote } from '../tasks/work-notes.js';

const pageSize=16;
const cursorFormat=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

@Controller('/internal/v1/instances/:instanceId/work-notes')
export class TaskWorkNotesController {
  constructor(@Inject(CONTROL_PLANE_DATA_SOURCE) private readonly db:DataSource) {}

  @Post('append')
  async append(@Param('instanceId') instanceId:string,@Body() raw:{leaseToken?:unknown;requestKey?:unknown;text?:unknown}) {
    const text=raw?.text, key=raw?.requestKey;
    if(typeof text!=='string'||!text.trim()||text.length>4000||text.includes('\0') ||
      typeof key!=='string'||!/^[A-Za-z0-9._:-]{1,160}$/.test(key))
      throw new BadRequestException('请提交 1 至 4000 字的工单笔记，以及稳定的请求标识。');
    const body=text.trim();
    return this.db.transaction(async manager=>{
      const lease=await activeTaskLease(manager,instanceId,raw.leaseToken,'write');
      const [prior]=await manager.query<WorkNote[]>(`SELECT ${workNoteFields} FROM task_work_notes WHERE task_node_id=$1 AND request_key=$2`,[lease.nodeId,key]);
      if(prior){
        if(prior.text!==body)throw new ConflictException('此请求标识已经用于另一条工单笔记。');
        return {note:prior};
      }
      const [note]=await manager.query<WorkNote[]>(`INSERT INTO task_work_notes(task_id,task_node_id,node_key,revision,request_key,body)
        VALUES($1,$2,$3,$4,$5,$6) RETURNING ${workNoteFields}`,[lease.taskId,lease.nodeId,lease.nodeKey,lease.revisionNumber,key,body]);
      return {note};
    });
  }

  @Post('list')
  async list(@Param('instanceId') instanceId:string,@Body() raw:{leaseToken?:unknown;before?:unknown}) {
    const cursor=raw?.before;
    if(cursor!==undefined&&(typeof cursor!=='string'||!cursorFormat.test(cursor)))throw new BadRequestException('笔记游标格式无效。');
    return this.db.transaction(async manager=>{
      const lease=await activeTaskLease(manager,instanceId,raw?.leaseToken);
      const parameters:unknown[]=[lease.taskId];
      let boundary='';
      if(typeof cursor==='string'){
        const [anchor]=await manager.query<{time:string}[]>('SELECT created_at::text AS time FROM task_work_notes WHERE task_id=$1 AND id=$2',[lease.taskId,cursor]);
        if(!anchor)throw new NotFoundException('此工单没有对应的笔记游标。');
        parameters.push(anchor.time,cursor);
        boundary=' AND (created_at,id)<($2::timestamptz,$3::uuid)';
      }
      const notes=await manager.query<WorkNote[]>(`SELECT ${workNoteFields} FROM task_work_notes WHERE task_id=$1${boundary}
        ORDER BY created_at DESC,id DESC LIMIT ${pageSize+1}`,parameters);
      const more=notes.length>pageSize;
      if(more)notes.pop();
      return {notes,...(more?{next:notes[notes.length-1].id}:{})};
    });
  }
}
