import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Value } from '@sinclair/typebox/value';
import { parse } from 'yaml';
import { AgentManifestSchema } from '../../../packages/agent-protocol/src/index.js';
import { codexCommand, validateCodexResources } from '../../../packages/codex-runtime/src/index.js';
import { writerResources } from './run-task.js';

/** Validates only package resources and the local executable; never reads task data or calls the model. */
export async function performSelfCheck(command = 'codex'): Promise<{ ok: true }> {
  const root = writerResources.packageRoot;
  const manifest = parse(await readFile(join(root, 'agent.yaml'), 'utf8'));
  if (!Value.Check(AgentManifestSchema, manifest) || JSON.stringify(manifest.resources?.skills) !== JSON.stringify(writerResources.skills)) {
    throw new Error('长文写作包声明或技能清单有误。');
  }
  for (const file of ['input.schema', 'result.schema', 'outline', 'chapter', 'repair']) {
    const schema = JSON.parse(await readFile(join(root, 'schemas', file + '.json'), 'utf8'));
    if (schema.type !== 'object' || !schema.properties || !Array.isArray(schema.required) || schema.additionalProperties !== false) {
      throw new Error('长文写作包中的 ' + file + ' Schema 无效。');
    }
  }
  await validateCodexResources(writerResources);
  const executable = command === 'codex' ? codexCommand() : { command, args: [] };
  if (spawnSync(executable.command, [...executable.args, '--version'], { encoding: 'utf8', windowsHide: true, timeout: 10000 }).status !== 0) throw new Error('长文写作所需的 Codex CLI 不可用。');
  return { ok: true };
}

if (process.argv[1]?.endsWith('self-check.ts')) void performSelfCheck();
