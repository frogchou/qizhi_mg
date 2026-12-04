import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { nativeBubblewrap } from '../src/native-task-sandbox.js';
import { managedLauncher } from '../src/native-managed-task.js';

afterEach(() => vi.unstubAllEnvs());

it('defaults to the vendor launcher and accepts the fixed system installation', () => {
  vi.stubEnv('MG_NATIVE_BWRAP', undefined);
  expect(nativeBubblewrap('/vendor')).toBe(join('/vendor', 'codex-resources', 'bwrap'));
  vi.stubEnv('MG_NATIVE_BWRAP', 'bundled');
  expect(nativeBubblewrap('/vendor')).toBe(join('/vendor', 'codex-resources', 'bwrap'));
  vi.stubEnv('MG_NATIVE_BWRAP', 'system');
  expect(nativeBubblewrap('/vendor')).toBe('/usr/bin/bwrap');
});

it('rejects an arbitrary executable or an unknown launcher selection', () => {
  for (const value of ['/tmp/bwrap', '', 'auto']) {
    vi.stubEnv('MG_NATIVE_BWRAP', value);
    expect(() => nativeBubblewrap('/vendor')).toThrow('MG_NATIVE_BWRAP');
  }
});

it('requires an explicit opt-in to the fixed managed socket', () => {
  vi.stubEnv('MG_NATIVE_TASK_LAUNCHER', undefined);
  expect(managedLauncher()).toBe(false);
  vi.stubEnv('MG_NATIVE_TASK_LAUNCHER','systemd');
  expect(managedLauncher()).toBe(true);
  vi.stubEnv('MG_NATIVE_TASK_LAUNCHER','/tmp/custom.sock');
  expect(()=>managedLauncher()).toThrow('MG_NATIVE_TASK_LAUNCHER');
});
