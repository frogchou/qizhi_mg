import { afterEach, describe, expect, it, vi } from 'vitest';
import { codexEnvironment } from '../../packages/codex-runtime/src/index.js';

const { splitJobEnvironment, workerEnvironment, loginEnvironment } = require('../../apps/node-manager/src/supervisor/worker-login.cjs');
afterEach(() => vi.restoreAllMocks());

describe('node account environment', () => {
  it('preserves login exports, accepting only order protocol settings from the scheduler', () => {
    const login = { HOME:'/home/worker', USER:'worker', PATH:'/opt/personal/bin', CODEX_HOME:'/home/worker/my-codex',
      PERSONAL_VALUE:'first\nsecond = "x"', RAGFLOW_API_KEY:'personal-key' };
    const supplied = { MG_TASK_ENVELOPE_PATH:'/data/order/envelope.json', RAGFLOW_API_KEY:'scoped-key',
      DATABASE_URL:'service-only', MG_NODE_INTERNAL_TOKEN:'node-only', PATH:'/wrong/bin', HOME:'/wrong', CODEX_HOME:'/wrong' };
    const { base, settings } = splitJobEnvironment({ ...login, MG_NODE_JOB_ENVIRONMENT:JSON.stringify(supplied) });
    expect(base).toEqual(login);
    const worker = workerEnvironment(base, settings, '/data/order');
    expect(worker).toMatchObject({ ...login, PWD:'/data/order', RAGFLOW_API_KEY:'scoped-key', MG_TASK_ENVELOPE_PATH:supplied.MG_TASK_ENVELOPE_PATH });
    expect(worker.DATABASE_URL).toBeUndefined();
    expect(worker.MG_NODE_INTERNAL_TOKEN).toBeUndefined();
    expect(JSON.parse(worker.MG_NODE_LOGIN_ENV_OVERRIDES)).toMatchObject({ RAGFLOW_API_KEY:'personal-key', MG_TASK_ENVELOPE_PATH:null });
  });

  it('can resume an old-format order without substituting the scheduler Codex home', () => {
    const { base, settings } = splitJobEnvironment({ CODEX_HOME:'/control-plane/codex', MG_TASK_ENVELOPE_PATH:'/data/old', RAGFLOW_API_KEY:'old-lease', LANG:'en_US.UTF-8' });
    expect(base).toEqual({ LANG:'en_US.UTF-8' });
    expect(settings).toEqual({ MG_TASK_ENVELOPE_PATH:'/data/old', RAGFLOW_API_KEY:'old-lease' });
  });

  it.each([false, true])('keeps the sealed Docker endpoint out of the Codex login (legacy order: %s)', legacy => {
    const key = 'MG_ASSEMBLY_DOCKER_HOST';
    const job = {MG_TASK_ENVELOPE_PATH:'/data/order', [key]:'unix:///run/order.sock'};
    const {base,settings} = splitJobEnvironment(legacy ? job : {MG_NODE_JOB_ENVIRONMENT:JSON.stringify(job)});
    expect(base[key]).toBeUndefined();
    expect(settings[key]).toBeUndefined();
    const login = {...base, HOME:'/home/worker', DOCKER_HOST:'unix:///run/personal.sock', DOCKER_CONTEXT:'work'};
    for (const original of [undefined, 'unix:///run/personal-setting.sock']) {
      const worker = workerEnvironment(original ? {...login,[key]:original} : login, settings, '/data/order');
      expect(worker[key]).toBeUndefined();
      const codex = codexEnvironment({...worker, [key]:'unix:///run/assembly.sock'});
      expect(codex[key]).toBe(original);
      expect(codex.DOCKER_HOST).toBe(login.DOCKER_HOST);
      expect(codex.DOCKER_CONTEXT).toBe(login.DOCKER_CONTEXT);
    }
  });

  it.runIf(process.platform === 'linux')('reads the current account login environment through its shell', () => {
    const user = require('node:os').userInfo();
    const env = loginEnvironment({ PATH:process.env.PATH, MG_LOGIN_ROUND_TRIP:'value=1\ntwo' });
    expect(env.HOME).toBe(user.homedir);
    expect(env.USER).toBe(user.username);
    expect(env.MG_LOGIN_ROUND_TRIP).toBe('value=1\ntwo');
  });

  it.each([true, false])('loads the login shell when a user manager is available: %s', managerAvailable => {
    const account = {uid:1001, username:'worker', homedir:'/home/worker', shell:'/bin/bash'};
    vi.spyOn(require('node:fs'), 'existsSync').mockReturnValue(true);
    const run = vi.spyOn(require('node:child_process'), 'execFileSync');
    run.mockImplementationOnce(() => {
      if (!managerAvailable) throw new Error('No user manager');
      return JSON.stringify({type:'as', data:['SSH_AUTH_SOCK=/run/user/1001/keyring/ssh']});
    }).mockReturnValueOnce('Login banner\n\0PERSONAL_KEY=value=1\nnext\0');
    expect(loginEnvironment({}, account)).toEqual({ PERSONAL_KEY:'value=1\nnext' });
    const options = run.mock.calls[1][2] as { env:NodeJS.ProcessEnv; cwd:string };
    expect(options.cwd).toBe(account.homedir);
    expect(options.env.XDG_RUNTIME_DIR).toBe('/run/user/1001');
    expect(options.env.SSH_AUTH_SOCK).toBe(managerAvailable ? '/run/user/1001/keyring/ssh' : undefined);
  });
});
