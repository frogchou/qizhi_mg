import { describe, expect, it } from 'vitest';
import { nodeNetworkRules, parseAllowedDestinations } from '../src/node-network.js';

describe('native task node network',()=>{
  it('retains node and non-public denies and allows only configured host literals',()=>{
    const rules=nodeNetworkRules(' 192.168.2.12, fd00:0::b,192.168.2.12 ',['127.0.0.1','192.168.2.11','2001:db8::9']);
    expect(rules.allow).toEqual(['192.168.2.12','fd00::b']);
    expect(rules.deny).toEqual(expect.arrayContaining(['127.0.0.0/8','169.254.0.0/16','192.168.0.0/16','192.168.2.11','fc00::/7','2001:db8::9']));
    expect(nodeNetworkRules('',[]).allow).toEqual([]);
  });

  it('accepts complete private ranges, narrower subnets and single-host masks',()=>{
    const rules=nodeNetworkRules(
      '10.0.0.0/8, 172.31.255.128/25, 192.168.2.0/24, fC00::/7, FD00:A::8000/113, 192.168.2.252/32, fd00::b/128, fd00:0::b',
      ['192.168.2.11','fd00::a'],
    );
    expect(rules.allow).toEqual([
      '10.0.0.0/8','172.31.255.128/25','192.168.2.0/24','fc00::/7','fd00:a::8000/113','192.168.2.252','fd00::b',
    ]);
    expect(rules.deny).toEqual(expect.arrayContaining(['192.168.2.11','fd00::a']));
  });

  it.each(['192.168.2.11','192.168.2.11/32','fd00:0::A','fd00:0::A/128','127.0.0.2','169.254.169.254','*','host.local','fd00::1%eth0','::ffff:192.168.1.1','8.8.8.8',
    '0.0.0.0/0','::/0','10.0.0.0/7','172.16.0.0/11','192.168.0.0/15','fc00::/6','172.32.0.0/16','fe80::/64',
    '192.168.2.1/24','fd00::1/64','fd01::/7','fd00:a::8001/113','10.0.0.0/33','fd00::/129','10.0.0.0/-1','10.0.0.0/8/9','10.0.0.0/','10.0.0.0/08','10.0.0.0/8,'])(
    'rejects host-local and non-grantable address %s', address=>{
      expect(()=>nodeNetworkRules(address,['192.168.2.11','fd00::a'])).toThrow();
    });

  it('accepts public and private literal addresses and aligned ranges in the explicit allowlist',()=>{
    expect(parseAllowedDestinations(' 203.0.113.0/25, 192.168.2.252, 2001:db8:a:0:1:2:3:4/127, FD12::/48, 192.168.2.252/32, 2001:db8::1/128 ')).toEqual([
      '203.0.113.0/25','192.168.2.252','2001:db8:a:0:1:2:3:4/127','fd12::/48','2001:db8::1',
    ]);
    expect(parseAllowedDestinations('   ')).toEqual([]);
  });

  it.each(['*','0.0.0.0/0','::/0',',10.0.0.1','10.0.0.1, ','10.*.*.*','localhost','fe80::1%eth0',
    '192.0.2.129/25','2001:db8::1/127','192.0.2.0/33','2001:db8::/129','2001:db8::/-2',
    '192.0.2.0/024','192.0.2.0/24/32','192.0.2.1; RETURN'])('rejects invalid explicit destination %s', value=>{
      expect(()=>parseAllowedDestinations(value)).toThrow();
    });
});
