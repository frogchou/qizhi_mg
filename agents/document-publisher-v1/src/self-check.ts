import { getHashes } from 'node:crypto';

export function performSelfCheck(): { ok: true } {
  if (!getHashes().includes('sha256') || typeof TextDecoder !== 'function') {
    throw new Error('模拟发布需要 SHA-256 和 Node.js UTF-8 解码支持。');
  }
  return { ok: true };
}

if (require.main === module) performSelfCheck();
