import { BadRequestException, ConflictException } from '@nestjs/common';
import { newer } from './managed-release.js';

/** Return the next stable version, including the stable counterpart of the highest prerelease. */
export function nextReleaseVersion(tags: readonly string[], maxComponent?: number): string {
  if (!tags.length) return '1.0.0';
  const highest = tags.reduce((best, tag) => newer(tag, best) ? tag : best);
  const match = /^(\d+)\.(\d+)\.(\d+)(-|\+|$)/.exec(highest);
  if (!match) throw new BadRequestException('智能体声明中版本号无效。');
  let [major, minor, patch] = match.slice(1, 4).map(BigInt);
  if (match[4] !== '-') patch++;
  if (maxComponent !== undefined) {
    const limit = BigInt(maxComponent);
    if (patch > limit) { minor++; patch = 0n; }
    if (minor > limit) { major++; minor = 0n; patch = 0n; }
    if (major > limit) throw new ConflictException('当前版本已达到可发布的最高版本号。');
  }
  return [major, minor, patch].join('.');
}
