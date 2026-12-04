import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcessByStdio } from 'node:child_process';
import type { Readable,Writable } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { TaskRpc } from '../src/native-task-rpc.js';

it('terminates surviving POSIX group members after the app-server parent exits normally', async () => {
  const child=Object.assign(new EventEmitter(),{pid:2345,stdin:new PassThrough(),stdout:new PassThrough()});
  const kill=vi.spyOn(process,'kill').mockReturnValue(true);
  const platform=Object.getOwnPropertyDescriptor(process,'platform')!;
  try {
    Object.defineProperty(process,'platform',{...platform,value:'linux'});
    const rpc=new TaskRpc(child as unknown as ChildProcessByStdio<Writable,Readable,null>);
    // A detached helper may hold no pipes, so the provider reports close while its child is still alive.
    child.emit('close',0);
    await rpc.close();
    expect(kill).toHaveBeenCalledWith(-2345,'SIGKILL');
  } finally { Object.defineProperty(process,'platform',platform); kill.mockRestore(); }
});
