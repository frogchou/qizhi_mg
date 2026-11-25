'use strict';
// This program is passed as a fixed argument to the pinned Node binary inside Docker.
// The watchdog runs outside the business worker so a synchronous loop cannot block it.
const { Worker } = require('node:worker_threads');
const chunks = [];
let bytes = 0;
process.stdin.on('data', (chunk) => {
  bytes += chunk.length;
  if (bytes > 26 * 1024 * 1024) process.exit(2);
  chunks.push(chunk);
});
process.stdin.once('end', () => {
  const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  const worker = new Worker([
    'const { parentPort, workerData } = require("node:worker_threads");',
    '(async () => {',
    '  const module = await import("data:text/javascript;base64," + Buffer.from(workerData.code).toString("base64"));',
    '  const action = await module.run(workerData.job);',
    '  const json = JSON.stringify(action);',
    '  if (!json || Buffer.byteLength(json) > 5 * 1024 * 1024) throw Error();',
    '  parentPort.postMessage(json);',
    '})().catch(() => process.exit(2));',
  ].join('\n'), {eval:true, workerData:data, resourceLimits:{maxOldGenerationSizeMb:80,stackSizeMb:3}});
  const timer = setTimeout(() => process.exit(3), 15_000);
  worker.once('error', () => process.exit(2));
  let returned = false;
  worker.once('exit', () => { if (!returned) process.exit(2); });
  worker.once('message', (json) => {
    returned = true;
    if (typeof json !== 'string' || Buffer.byteLength(json) > 5 * 1024 * 1024) process.exit(2);
    process.stdout.write(json, () => { clearTimeout(timer); process.exit(0); });
  });
});
