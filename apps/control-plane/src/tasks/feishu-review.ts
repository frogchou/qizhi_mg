import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import type { EntityManager } from 'typeorm';

export type ChannelReviewFence = {
  source?: 'email'|'feishu'|'api'|'autonomy'; note?:string;
  revisionNumber?: unknown; key?: string; ownerTokenId?: string; uploadSubject?: string; releaseToGroup?: boolean;
  authorize?: (manager: EntityManager) => Promise<void>;
  committed?: (manager: EntityManager) => Promise<void>;
};
type LockedTask = {id:string;execution_mode?:string;source_system:string|null;owner_token_id:string|null;revision_number:number};
export type FeishuReviewFence = ChannelReviewFence;
export {claimChannelReview as claimFeishuReview};

/** Called with the task locked. Authenticate the current actor even when replaying a committed decision. */
export async function claimChannelReview(manager: EntityManager, task: LockedTask, decision: string,
  round: string | null | undefined, fence?: ChannelReviewFence): Promise<'legacy'|'claimed'|'replay'> {
  if(task.execution_mode==='fully_autonomous' || fence?.source==='autonomy'){
    if(task.execution_mode!=='fully_autonomous' || fence?.source!=='autonomy' || !fence.authorize ||
       task.owner_token_id!==fence.ownerTokenId || task.revision_number!==fence.revisionNumber ||
       !['accept','supplement','revise'].includes(decision)) throw new ConflictException('完全自主工单由中台处理验收。');
    await fence.authorize(manager);
    return 'legacy';
  }
  if(fence?.source==='api'){
    if(task.source_system!=='api' || !fence.authorize || task.owner_token_id!==fence.ownerTokenId ||
       task.revision_number!==fence.revisionNumber || decision!=='accept')throw new ConflictException('API 工单验收轮次已变化。');
    await fence.authorize(manager);
    return 'legacy';
  }
  if (task.source_system!=='feishu' && task.source_system!=='email') {
    if (fence?.authorize) throw new NotFoundException('该渠道工单不存在。');
    return 'legacy';
  }
  if (!fence || (!fence.authorize && !fence.ownerTokenId) ||
      (fence.ownerTokenId && fence.ownerTokenId!==task.owner_token_id)) throw new NotFoundException('工单不存在。');
  if (fence.authorize) {
    if ((fence.source??'feishu')!==task.source_system) throw new NotFoundException('该渠道工单不存在。');
    await fence.authorize(manager);
  }
  if (fence.ownerTokenId) {
    const [owner] = await manager.query(`SELECT 1 FROM console_tokens WHERE id=$1 AND role='user' AND enabled
      AND (expires_at IS NULL OR expires_at>clock_timestamp()) FOR SHARE`,[fence.ownerTokenId]);
    if (!owner) throw new NotFoundException('工单不存在。');
  }
  if (!Number.isSafeInteger(fence.revisionNumber) || (fence.revisionNumber as number)<0 ||
      !fence.key || !/^[a-zA-Z0-9._-]{1,160}$/.test(fence.key))
    throw new BadRequestException('请提交交付修订号和有效的 Idempotency-Key。');
  const groupChannel=task.source_system==='feishu';
  const table=groupChannel?'feishu_review_decisions':'email_review_decisions';
  const releaseToGroup = groupChannel && decision==='accept' && fence.releaseToGroup===true;
  const [prior] = await manager.query(`SELECT decision,review_id,revision_number,${groupChannel?'release_to_group':'false AS release_to_group'} FROM ${table}
    WHERE task_id=$1 AND request_key=$2`,[task.id,fence.key]);
  if (prior) {
    if (prior.decision!==decision || prior.review_id!==(round??null) || prior.revision_number!==fence.revisionNumber || prior.release_to_group!==releaseToGroup)
      throw new ConflictException('同一操作键已用于不同的验收决定。');
    return 'replay';
  }
  if (task.revision_number!==fence.revisionNumber) throw new ConflictException('工单修订已变化，请刷新后再提交。');
  await manager.query(`INSERT INTO ${table}(task_id,request_key,revision_number,review_id,decision${groupChannel?',release_to_group':''})
    VALUES($1,$2,$3,$4,$5${groupChannel?',$6':''})`,[task.id,fence.key,fence.revisionNumber,round??null,decision,...(groupChannel?[releaseToGroup]:[])]);
  return 'claimed';
}
