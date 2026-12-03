import { spawn, type SpawnOptionsWithStdioTuple } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { BlockList, isIP } from 'node:net';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { TaskFault } from './native-task-types.js';

// The job's netfilter chain checks the original destination before host NAT.
// Public connections still pass through the node's configured Internet gateway.
const privateRanges = ['10.0.0.0/8','172.16.0.0/12','192.168.0.0/16','fc00::/7'];
const nonPublic = [
  ...privateRanges,'127.0.0.0/8','::1','169.254.0.0/16','fe80::/10','224.0.0.0/4','ff00::/8',
  '0.0.0.0/8','100.64.0.0/10','192.0.0.0/24','198.18.0.0/15','240.0.0.0/4','::/96','fec0::/10',
];
function canonicalAddress(value:string) {
  return isIP(value)===6 ? new URL('http://['+value+']/').hostname.slice(1,-1) : value;
}

const privateSubnets = privateRanges.map(range => {
  const [address, mask] = range.split('/');
  const family = isIP(address) === 4 ? 'ipv4' : 'ipv6';
  const prefix = Number(mask);
  const addresses = new BlockList();
  addresses.addSubnet(address, prefix, family);
  return { family, prefix, addresses };
});

function addressBits(address: string, family: 'ipv4' | 'ipv6'): bigint {
  if (family === 'ipv4') {
    return address.split('.').reduce((bits, octet) => (bits << 8n) | BigInt(octet), 0n);
  }
  // canonicalAddress has already converted the literal to compressed hexadecimal.
  const [left, right = ''] = address.split('::').map(half =>
    half.split(':').filter(Boolean).map(word => word.padStart(4, '0')).join(''),
  );
  return BigInt('0x' + left.padEnd(32 - right.length, '0') + right);
}

function parseDestination(value: string) {
  const [ip, mask, extra] = value.split('/');
  const version = isIP(ip);
  if (!version || ip.includes('%') || extra !== undefined || (mask !== undefined && !/^(0|[1-9]\d{0,2})$/.test(mask))) {
    throw new TaskFault('网络目标清单只接受逗号分隔的 IP 地址或 CIDR 网段。');
  }
  const family = version === 4 ? 'ipv4' : 'ipv6';
  const width = version === 4 ? 32 : 128;
  const prefix = mask === undefined ? width : Number(mask);
  const address = canonicalAddress(ip);
  if (prefix === 0 || prefix > width) {
    throw new TaskFault('网络目标清单中的 CIDR 前缀长度必须介于 1 与地址位数之间。');
  }
  if (prefix < width && BigInt.asUintN(width - prefix, addressBits(address, family)) !== 0n) {
    throw new TaskFault('网络目标清单中的 CIDR 必须填写网段的起始地址。');
  }
  const entry = prefix === width ? address : address + '/' + prefix;
  return { address, family, prefix, entry } as const;
}

function destinations(setting: string) {
  return setting.trim() ? setting.split(',').map(item => parseDestination(item.trim())) : [];
}

export function parseAllowedDestinations(setting: string): string[] {
  return [...new Set(destinations(setting).map(destination => destination.entry))];
}

export function nodeNetworkRules(setting: string, localAddresses: string[]) {
  const local = new Set(localAddresses.map(ip => canonicalAddress(ip.split('%')[0])));
  const granted = new Set<string>();
  for (const { address, family, prefix, entry } of destinations(setting)) {
    const allowed = privateSubnets.some(subnet =>
      subnet.family === family && prefix >= subnet.prefix && subnet.addresses.check(address, family),
    );
    if (!allowed) throw new TaskFault('MG_NATIVE_LAN_HOSTS 的目标必须完全位于 RFC1918 或 IPv6 ULA 私网范围内。');
    if (local.has(entry)) throw new TaskFault('MG_NATIVE_LAN_HOSTS 包含节点自身的地址。');
    granted.add(entry);
  }
  return {deny:[...new Set([...nonPublic,...local])],allow:[...granted]};
}

type NodeNetworkPolicy =
  | { mode: 'inherit'; namespace: string }
  | { mode: 'host'; namespace?: undefined; allow: string[]; deny: string[]; targets: string[] }
  | { mode: 'allowlist'; namespace?: string; allow: string[] }
  | { mode: 'legacy'; namespace?: undefined; allow: string[]; deny: string[] };

export function readNodeNetworkPolicy(env: NodeJS.ProcessEnv, localAddresses: string[]): NodeNetworkPolicy {
  const namespace = env.MG_NATIVE_NETWORK_NAMESPACE?.trim();
  const allowed = env.MG_NATIVE_ALLOWED_DESTINATIONS?.trim();
  const legacy = env.MG_NATIVE_LAN_HOSTS?.trim();
  if (env.MG_NATIVE_NETWORK_MODE === 'host') {
    if (namespace) throw new TaskFault('本机网络模式不能同时指定 MG_NATIVE_NETWORK_NAMESPACE。');
    return { mode: 'host', ...nodeNetworkRules(legacy ?? '', localAddresses), targets: parseAllowedDestinations(allowed ?? '') };
  }
  if (namespace && !/^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/.test(namespace)) {
    throw new TaskFault('MG_NATIVE_NETWORK_NAMESPACE 需要填写节点已配置的执行网络名称。');
  }
  if (legacy && (allowed || namespace)) {
    throw new TaskFault('使用执行网络或目标清单时，请清空旧配置 MG_NATIVE_LAN_HOSTS。');
  }
  if (allowed) return { mode: 'allowlist', namespace, allow: parseAllowedDestinations(allowed) };
  if (namespace) return { mode: 'inherit', namespace };
  return { mode: 'legacy', ...nodeNetworkRules(legacy ?? '', localAddresses) };
}

export function currentNodeNetworkPolicy() {
  const local = Object.values(networkInterfaces()).flatMap(entries => (entries ?? []).map(entry => entry.address));
  return readNodeNetworkPolicy(process.env, local);
}

export function launchWithNodeNetwork(command:string,args:string[],options: SpawnOptionsWithStdioTuple<'pipe','pipe','ignore'>, rules: NodeNetworkPolicy) {
  const unit='mg-native-'+randomUUID()+'.service';
  const helper=join(__dirname,'node-network-policy.py');
  const origin=readFileSync('/proc/self/cgroup','utf8').split('\n').find(line=>line.startsWith('0::/'));
  const owner=origin?.split('/').reverse().find(name=>/^[A-Za-z0-9_@.:-]+\.(service|scope)$/.test(name));
  const child=spawn('/usr/bin/systemd-run',[
    '--quiet','--collect','--pipe','--wait','--no-ask-password','--service-type=exec','--slice=system.slice','--unit='+unit,
    ...(owner?['--property=BindsTo='+owner,'--property=After='+owner]:[]),
    '--property=TimeoutStopSec=5s',
    ...(rules.namespace ? ['--property=NetworkNamespacePath=/run/netns/'+rules.namespace] : []),
    ...(rules.mode === 'inherit' ? [] : [
      '--property=ExecStopPost=:/usr/bin/python3 -I -S '+JSON.stringify(helper.replaceAll('%','%%'))+' clear '+unit,
    ]),
    '--','/usr/bin/python3','-I','-S',helper,'run',unit,JSON.stringify(rules),command,...args,
  ],options);
  // systemd-run --pipe is a client of PID 1. If cancellation kills the client,
  // explicitly stop its transient service (which also runs ExecStopPost).
  child.once('exit',(_code,signal)=>{
    if(signal) {
      const stop=spawn('/usr/bin/systemctl',['--no-block','stop',unit],{stdio:'ignore'});
      stop.on('error',()=>undefined);
      stop.unref();
    }
  });
  return child;
}
