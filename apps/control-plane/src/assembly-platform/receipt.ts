import { createHmac, timingSafeEqual } from 'node:crypto';
import { ServiceUnavailableException } from '@nestjs/common';

export type TrialIdentity = {agentId:string;version:string;packageDigest:string};
type ReceiptFields = TrialIdentity & {trialId:string;taskId:string;acceptedAt:string};
export type SignedTrialReceipt = ReceiptFields & {schemaVersion:1;signature:string};

function signature(fields:ReceiptFields) {
  const key=process.env.MG_ASSEMBLY_PLATFORM_PROMOTION_KEY;
  if (!key || Buffer.byteLength(key)<32) throw new ServiceUnavailableException('请为测试与生产中台配置相同的发布回执密钥，至少 32 字节。');
  const payload=['qizhi.assembly-platform.accepted-trial',1,fields.agentId,fields.version,
    fields.packageDigest,fields.trialId,fields.taskId,fields.acceptedAt];
  return createHmac('sha256',key).update(JSON.stringify(payload)).digest();
}

export function signTrialReceipt(fields:ReceiptFields):SignedTrialReceipt {
  return {schemaVersion:1,...fields,signature:signature(fields).toString('hex')};
}

export function verifyTrialReceipt(value:unknown,expected:TrialIdentity):value is SignedTrialReceipt {
  if (!value || typeof value!=='object' || Array.isArray(value)) return false;
  const fields=['schemaVersion','agentId','version','packageDigest','trialId','taskId','acceptedAt','signature'];
  if (Object.keys(value).length!==fields.length || fields.some(key=>!Object.hasOwn(value,key))) return false;
  const receipt=value as Partial<SignedTrialReceipt>;
  if (receipt.schemaVersion!==1 || receipt.agentId!==expected.agentId || receipt.version!==expected.version ||
      receipt.packageDigest!==expected.packageDigest || !/^[a-f0-9]{64}$/.test(expected.packageDigest) ||
      typeof receipt.trialId!=='string' || !receipt.trialId || receipt.trialId.length>128 ||
      typeof receipt.taskId!=='string' || !receipt.taskId || receipt.taskId.length>128 ||
      typeof receipt.acceptedAt!=='string' || receipt.acceptedAt.length>32 || !Number.isFinite(Date.parse(receipt.acceptedAt)) ||
      typeof receipt.signature!=='string' || !/^[a-f0-9]{64}$/.test(receipt.signature)) return false;
  return timingSafeEqual(signature({...expected,trialId:receipt.trialId,taskId:receipt.taskId,acceptedAt:receipt.acceptedAt}),Buffer.from(receipt.signature,'hex'));
}
