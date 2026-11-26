import { describe, expect, it } from 'vitest';
import { nextReleaseVersion } from '../../apps/control-plane/src/registry/next-release-version.js';

describe('next stable release version', () => {
  it.each([
    { tags: [], next: '1.0.0' },
    { tags: ['1.2.10', '1.10.0+build.4', '1.3.2'], next: '1.10.1' },
    { tags: ['2.1.0-rc.2', '1.9.9', '2.1.0-rc.10+ci'], next: '2.1.0' },
    { tags: ['2.1.0+build.8', '2.1.0-rc.10'], next: '2.1.1' },
    { tags: ['1.0.9007199254740993'], next: '1.0.9007199254740994' },
  ])('chooses $next from $tags', ({tags, next}) => {
    expect(nextReleaseVersion(tags)).toBe(next);
  });

  it('carries a component that has reached the maximum accepted by the target format', () => {
    expect(nextReleaseVersion(['1.999999999.999999999'], 999999999)).toBe('2.0.0');
    expect(() => nextReleaseVersion(['999999999.999999999.999999999'], 999999999)).toThrow();
  });
});
