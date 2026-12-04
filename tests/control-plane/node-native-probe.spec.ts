import { describe, expect, it, vi } from 'vitest';
import { HttpNodeManagerClient } from '../../apps/control-plane/src/registry/node-manager.http-client.js';
import { NativeSkillCatalog } from '../../apps/control-plane/src/assembly/native-skills.js';

describe('assembly capability discovery on the execution node',() => {
  it('uses the authenticated node response and coalesces repeated probes independently for each capability',async () => {
    const fetch = vi.fn(async (url: RequestInfo | URL, options?: RequestInit) => {
      expect(options?.headers).toMatchObject({'X-MG-Internal-Token':'fixture-token'});
      expect(options?.method).toBe('POST');
      const available=String(url).endsWith('/runtime');
      return Response.json({available,...(available?{}:{reason:'节点账号尚未启用生图。'})});
    });
    const catalog=new NativeSkillCatalog(new HttpNodeManagerClient('http://node','fixture-token',fetch));
    const [runtime,images]=await Promise.all([catalog.runtime(),catalog.list(),catalog.runtime(),catalog.list()]);
    expect(runtime).toMatchObject({available:true});
    expect(images[0]).toMatchObject({available:false,reason:'节点账号尚未启用生图。'});
    expect(fetch.mock.calls.map(([url])=>url).sort()).toEqual([
      'http://node/internal/v1/native-probes/image','http://node/internal/v1/native-probes/runtime',
    ]);
  });

  it('reports an unreachable node without exposing HTTP bodies or trying the control-plane account',async () => {
    const fetch=vi.fn(async () => new Response('private provider detail',{status:502}));
    const runtime=await new NativeSkillCatalog(new HttpNodeManagerClient('http://node','token',fetch)).runtime();
    expect(fetch).toHaveBeenCalledOnce();
    expect(runtime.available).toBe(false);
    expect(runtime.reason).not.toContain('private provider detail');
  });
});
