import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import type { EntityManager } from 'typeorm';

export type FeishuReviewFence = {
  revisionNumber?: unknown; key?: string; ownerTokenId?: string; uploadSubject?: string; releaseToGroup?: boolean;
  authorize?: (manager: EntityManager) => Promise<void>;
  committed?: (manager: EntityManager) => Promise<void>;
};
type LockedTask = {id:string;source_system:string|null;owner_token_id:string|null;revision_number:number};

/** Called with the task locked. Authenticate the current actor even when replaying a committed decision. */
export async function claimFeishuReview(manager: EntityManager, task: LockedTask, decision: string,
  round: string | null | undefined, fence?: FeishuReviewFence): Promise<'legacy'|'claimed'|'replay'> {
  if (task.source_system!=='feishu') {
    if (fence?.authorize) throw new NotFoundException('该渠道工单不存在。');
    return 'legacy';
  }
  if (!fence || (!fence.authorize && !fence.ownerTokenId) ||
      (fence.ownerTokenId && fence.ownerTokenId!==task.owner_token_id)) throw new NotFoundException('工单不存在。');
  if (fence.authorize) await fence.authorize(manager);
  if (fence.ownerTokenId) {
    const [owner] = await manager.query(`SELECT 1 FROM console_tokens WHERE id=$1 AND role='user' AND enabled
      AND (expires_at IS NULL OR expires_at>clock_timestamp()) FOR SHARE`,[fence.ownerTokenId]);
    if (!owner) throw new NotFoundException('工单不存在。');
  }
  if (!Number.isSafeInteger(fence.revisionNumber) || (fence.revisionNumber as number)<0 ||
      !fence.key || !/^[a-zA-Z0-9._-]{1,160}$/.test(fence.key))
    throw new BadRequestException('请提交交付修订号和有效的 Idempotency-Key。');
  const releaseToGroup = decision==='accept' && fence.releaseToGroup===true;
  const [prior] = await manager.query(`SELECT decision,review_id,revision_number,release_to_group FROM feishu_review_decisions
    WHERE task_id=$1 AND request_key=$2`,[task.id,fence.key]);
  if (prior) {
    if (prior.decision!==decision || prior.review_id!==(round??null) || prior.revision_number!==fence.revisionNumber || prior.release_to_group!==releaseToGroup)
      throw new ConflictException('同一操作键已用于不同的验收决定。');
    return 'replay';
  }
  if (task.revision_number!==fence.revisionNumber) throw new ConflictException('工单修订已变化，请刷新后再提交。');
  await manager.query(`INSERT INTO feishu_review_decisions(task_id,request_key,revision_number,review_id,decision,release_to_group)
    VALUES($1,$2,$3,$4,$5,$6)`,[task.id,fence.key,fence.revisionNumber,round??null,decision,releaseToGroup]);
  return 'claimed';
}
