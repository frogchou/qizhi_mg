import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { launchWithNodeNetwork, readNodeNetworkPolicy } from '../src/node-network.js';
import { nativeNetworkMode } from '../src/native-task-sandbox.js';

vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  spawn: vi.fn(() => new EventEmitter()),
}));
vi.mock('node:fs', async importOriginal => ({
  ...await importOriginal<typeof import('node:fs')>(),
  readFileSync: vi.fn(() => '0::/system.slice/mg-control-plane.service\n'),
}));
afterEach(() => { vi.clearAllMocks(); vi.unstubAllEnvs(); });

function launch(env: NodeJS.ProcessEnv) {
  const policy = readNodeNetworkPolicy(env, ['192.168.2.219']);
  launchWithNodeNetwork('/runtime/bwrap', ['--unshare-all'], {stdio:['pipe','pipe','ignore']}, policy);
  const args = vi.mocked(spawn).mock.calls[0][1] as string[];
  expect(args).toContain('--property=BindsTo=mg-control-plane.service');
  expect(args.slice(-3)).toEqual([JSON.stringify(policy), '/runtime/bwrap', '--unshare-all']);
  return {args, policy};
}

it('joins the configured network without installing or cleaning up destination rules', () => {
  const {args, policy} = launch({MG_NATIVE_NETWORK_NAMESPACE:'qizhi-dev'});
  expect(policy).toEqual({mode:'inherit', namespace:'qizhi-dev'});
  expect(args).toContain('--property=NetworkNamespacePath=/run/netns/qizhi-dev');
  expect(args.some(arg => arg.includes('ExecStopPost='))).toBe(false);
});

it.each([undefined, 'qizhi-dev'])('applies an explicit target filter in network %s', namespace => {
  const {args, policy} = launch({MG_NATIVE_NETWORK_NAMESPACE:namespace, MG_NATIVE_ALLOWED_DESTINATIONS:' 192.0.2.0/24, fd00::a '});
  expect(policy).toEqual({mode:'allowlist', namespace, allow:['192.0.2.0/24','fd00::a']});
  expect(args.some(arg => arg.includes('ExecStopPost='))).toBe(true);
  expect(args.some(arg => arg.startsWith('--property=NetworkNamespacePath='))).toBe(Boolean(namespace));
});

it('keeps the original shared-node network profile for unmodified installations', () => {
  const {policy, args} = launch({MG_NATIVE_LAN_HOSTS:'192.168.2.252'});
  expect(policy).toMatchObject({mode:'legacy',allow:['192.168.2.252'],deny:expect.arrayContaining(['192.168.0.0/16'])});
  expect(args.some(arg => arg.startsWith('--property=NetworkNamespacePath='))).toBe(false);
  expect(readNodeNetworkPolicy({}, [])).toMatchObject({mode:'legacy', allow:[]});
});

it('uses the direct transport and host rules when the node explicitly selects host', () => {
  vi.stubEnv('MG_NATIVE_NETWORK_MODE','host');
  expect(nativeNetworkMode()).toBe('direct');
  const {policy,args} = launch({MG_NATIVE_NETWORK_MODE:'host', MG_NATIVE_LAN_HOSTS:'192.168.2.0/24'});
  expect(policy).toMatchObject({mode:'host', allow:['192.168.2.0/24'], targets:[]});
  expect(args.some(arg => arg.startsWith('--property=NetworkNamespacePath='))).toBe(false);
  expect(args.some(arg => arg.includes('ExecStopPost='))).toBe(true);
});

it('passes the host scope and the optional restriction separately to the worker', () => {
  const {policy} = launch({MG_NATIVE_NETWORK_MODE:'host', MG_NATIVE_LAN_HOSTS:'192.168.2.0/24',
    MG_NATIVE_ALLOWED_DESTINATIONS:'192.168.2.252,203.0.113.0/24'});
  expect(policy).toMatchObject({mode:'host', allow:['192.168.2.0/24'], targets:['192.168.2.252','203.0.113.0/24']});
  expect(readNodeNetworkPolicy({MG_NATIVE_NETWORK_MODE:'host'}, [])).toMatchObject({mode:'host', allow:[], targets:[]});
});

it.each([
  {MG_NATIVE_NETWORK_MODE:'host',MG_NATIVE_NETWORK_NAMESPACE:'qizhi-runtime'},
  {MG_NATIVE_NETWORK_NAMESPACE:'../host'},
  {MG_NATIVE_NETWORK_NAMESPACE:'dev\n--property'},
  {MG_NATIVE_NETWORK_NAMESPACE:'qizhi-dev',MG_NATIVE_LAN_HOSTS:'192.168.2.252'},
  {MG_NATIVE_ALLOWED_DESTINATIONS:'fd00::/8',MG_NATIVE_LAN_HOSTS:'fd00::a'},
])('rejects invalid or conflicting settings before starting the worker', env => {
  expect(() => launch(env)).toThrow();
  expect(spawn).not.toHaveBeenCalled();
});

it.each(['MG_NATIVE_NETWORK_NAMESPACE','MG_NATIVE_ALLOWED_DESTINATIONS'])('rejects %s in proxy mode rather than ignoring it', key => {
  vi.stubEnv('MG_NATIVE_NETWORK_MODE','proxy');
  vi.stubEnv(key,'configured');
  expect(() => nativeNetworkMode()).toThrow(/direct/);
});
