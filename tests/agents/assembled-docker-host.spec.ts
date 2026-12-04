import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import { dockerTurn } from '../../packages/assembled-agent/src/isolation.js';

const docker = vi.hoisted(() => ({spawn:vi.fn(), execFile:vi.fn()}));
vi.mock('node:child_process', async (original) => ({...await original<typeof import('node:child_process')>(), ...docker}));
afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks(); });

it.each([undefined, 'unix:///run/assembly/docker.sock'])('runs and cancels on the same configured Docker host (%s)', async host => {
  const image = 'sha256:'+'4'.repeat(64);
  vi.stubEnv('MG_ASSEMBLY_IMAGE', image);
  vi.stubEnv('MG_ASSEMBLY_DOCKER_HOST', host);
  vi.stubEnv('DOCKER_HOST', 'unix:///run/personal/docker.sock');
  vi.stubEnv('DOCKER_CONTEXT', 'personal-context');
  const child = Object.assign(new EventEmitter(), {
    stdin:new PassThrough(), stdout:new PassThrough(), stderr:new PassThrough(),
    kill:() => child.emit('close', null),
  });
  docker.spawn.mockReturnValue(child);
  docker.execFile.mockImplementation((_cmd, _args, _options, done) => done(null));
  const controller = new AbortController();
  const job = {input:{}, files:[], state:null, reply:null, trial:true, resources:{skills:[],mcpTools:[],datasetIds:[],capabilities:[],catalog:[]}};
  const run = dockerTurn({image, code:'', job, signal:controller.signal});
  controller.abort();
  await expect(run).rejects.toThrow(/停止/);
  const [command, args] = docker.spawn.mock.calls[0] as [string, string[]];
  const prefix = host ? ['--host',host] : [];
  expect(command).toBe('docker');
  expect(args.slice(0, prefix.length + 1)).toEqual([...prefix, 'run']);
  const name = args[args.indexOf('--name')+1];
  expect(docker.execFile.mock.calls[0].slice(0,2)).toEqual(['docker', [...prefix, 'rm', '--force', name]]);
  expect(process.env.DOCKER_HOST).toBe('unix:///run/personal/docker.sock');
  expect(process.env.DOCKER_CONTEXT).toBe('personal-context');
});
