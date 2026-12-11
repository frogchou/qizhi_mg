import { BadRequestException } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { publishFeishuMemory } from '../transactions/feishu-memory.js';
import { ids, type Body } from './scope.js';

export type SourceFiles = {uploadIds:string[];linkOnly:boolean;documentUploadIds?:string[]};
const firstUrl = (text: string) => text.match(/https?:\/\/[^\s<>]+/i)?.[0];

export function sourceFiles(body: Body, text: string): SourceFiles {
  const uploadIds = ids(body.uploadIds,'uploadIds',25), linkOnly = body.linkOnly === true;
  if (body.documentUploadIds === undefined) {
    if (linkOnly && !firstUrl(text)) throw new BadRequestException('云文档资料须带原始链接。');
    // Preserve both the shape of saved commands and the conservative scope of older, undifferentiated uploads.
    return {uploadIds,linkOnly};
  }
  const documents = ids(body.documentUploadIds,'documentUploadIds',25);
  if (documents.some(id => !uploadIds.includes(id))) throw new BadRequestException('云文档正文必须属于这条消息的暂存附件。');
  return {uploadIds,linkOnly,documentUploadIds:uploadIds.filter(id=>documents.includes(id))};
}

export function shareableUpload(files: SourceFiles, uploadId: string) {
  return files.documentUploadIds === undefined ? !files.linkOnly : !files.documentUploadIds.includes(uploadId);
}

type TextOrigin = {transactionId:string;taskId:string;kind:'conclusion'|'material';sourceMessageId:string;actorOpenId:string;version:string};
export async function publishSourceText(db: EntityManager, source: TextOrigin, text: string, files: SourceFiles) {
  if (!text) return;
  const sourceKey = 'message:' + source.sourceMessageId, link = firstUrl(text);
  const legacy = files.linkOnly && files.documentUploadIds === undefined;
  if (link && link !== text && (legacy || files.documentUploadIds !== undefined)) {
    const key = [source.transactionId,sourceKey,source.version,source.sourceMessageId,source.actorOpenId,source.kind];
    const match = 'transaction_id=$1 AND source_key=$2 AND version=$3 AND source_message_id=$4 AND actor_open_id=$5 AND kind=$6';
    if (legacy) {
      // An old prepared command can arrive after a newer client already adopted the complete original text.
      const [full] = await db.query('SELECT 1 FROM feishu_group_memory WHERE '+match+' AND summary=$7', [...key,text]);
      if (full) return;
    } else {
      // Keep old frozen orders on their original row. New snapshots select only the complete source text.
      await db.query("UPDATE feishu_group_memory SET source_key='legacy-link:'||source_message_id,revoked_at=clock_timestamp() WHERE "+
        match+' AND summary=$7 AND revoked_at IS NULL', [...key,link]);
    }
  }
  await publishFeishuMemory(db,{...source,sourceKey,summary:legacy ? link! : text});
}
