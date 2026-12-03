import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { verifyTrialReceipt, type TrialIdentity } from './receipt.js';

export const manualTestStates = ['not_run', 'unavailable', 'running', 'awaiting_review', 'accepted', 'failed', 'stopped', 'other'] as const;
type ManualSubmission = {
  mode: 'manual_review';
  testState: typeof manualTestStates[number];
  trialId?: string;
  businessReview?: string;
};

function optionalText(value: unknown, maxLength: number): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value.trim() || value.length > maxLength || /[\u0000\uD800-\uDFFF]/u.test(value)) {
    throw new BadRequestException('手动提审的试跑标识或业务审核说明无效。');
  }
  return value;
}

export function releaseEvidence(body: Record<string, unknown>, expected: TrialIdentity) {
  if (Object.hasOwn(body, 'receipt') && Object.hasOwn(body, 'submission')) {
    throw new BadRequestException('签名回执与手动提审说明只能提交一项。');
  }
  if (!Object.hasOwn(body, 'submission')) {
    if (!verifyTrialReceipt(body.receipt, expected)) throw new ForbiddenException('测试实例回执无效或与此版本不符。');
    return {receipt: body.receipt, manual: null, mode: 'verified_trial' as const};
  }
  const raw = body.submission;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new BadRequestException('手动提审说明无效。');
  const input = raw as Record<string, unknown>;
  const testState = manualTestStates.find(state => state === input.testState);
  if (Object.keys(input).some(k => !['mode', 'testState', 'trialId', 'businessReview'].includes(k)) ||
      input.mode !== 'manual_review' || !testState) {
    throw new BadRequestException('请提交有效的手动提审方式和试跑状态。');
  }
  const trialId = optionalText(input.trialId, 128);
  const businessReview = optionalText(input.businessReview, 2000);
  const manual: ManualSubmission = {mode: 'manual_review', testState,
    ...(trialId === undefined ? {} : {trialId}), ...(businessReview === undefined ? {} : {businessReview})};
  return {receipt: null, manual, mode: manual.mode};
}
