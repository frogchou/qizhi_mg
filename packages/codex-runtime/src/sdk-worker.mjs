// The parent supervises this process group and keeps the existing heartbeat and cancellation protocol.
import { Codex } from '@openai/codex-sdk';
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { text } from 'node:stream/consumers';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const job = JSON.parse(await text(process.stdin));
// The pinned SDK has no ephemeral thread option. Preserve its argv and add the CLI flag on Linux workers.
const shim = process.platform==='linux' ? await mkdtemp(join(tmpdir(),'mg-private-cli-')) : undefined;
try {
  let executable=job.executable;
  if(shim){
    executable=join(shim,'codex');
    await writeFile(executable,'#!/bin/sh\n[ "$1" = exec ] || exit 64\nshift\nexec "$MG_CODEX_EXECUTABLE" exec --ephemeral "$@"\n',{mode:0o700});
  }
  await run(new Codex({codexPathOverride:executable,configOverrides:job.configOverrides,
    ...(shim?{env:{...process.env,MG_CODEX_EXECUTABLE:job.executable||'codex'}}:{})}));
} finally {
  if(shim) await rm(shim,{recursive:true,force:true});
}
async function run(codex) {
const thread = codex.startThread({
  workingDirectory:process.cwd(),
  skipGitRepoCheck:true,
  sandboxMode:'danger-full-access',
  approvalPolicy:'never',
  networkAccessEnabled:true,
  webSearchMode:job.webSearchMode,
});
const input = [{type:'text',text:job.prompt}, ...job.images.map(path => ({type:'local_image',path}))];
const outputSchema = job.schema ? JSON.parse(await readFile(job.schema,'utf8')) : undefined;
const {events} = await thread.runStreamed(input,{outputSchema});
let finalResponse = '';
let completed = false;
for await (const event of events) {
  // Heartbeats and search telemetry need event types, not command output or file contents.
  if ('item' in event) {
    const {type,query} = event.item;
    console.log(JSON.stringify({type:event.type,item:{type,...(type==='web_search' && {query:query ?? event.item.action?.query})}}));
  } else if (event.type === 'error') {
    console.log(JSON.stringify(event));
  } else {
    console.log(JSON.stringify({type:event.type}));
  }
  if (event.type === 'turn.failed') throw new Error(event.error.message);
  if (event.type === 'item.completed' && event.item.type === 'agent_message') finalResponse = event.item.text;
  if (event.type === 'turn.completed') {
    if (!finalResponse.trim()) throw new Error('Codex 已结束回合，缺少最终答复。');
    const temporary = job.result + '.' + randomUUID();
    await writeFile(temporary,finalResponse,{mode:0o600});
    await rename(temporary,job.result);
    completed = true;
  }
}
if (!completed) throw new Error('Codex 未返回完成回执。');
}
