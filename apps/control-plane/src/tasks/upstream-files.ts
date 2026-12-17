import { constants } from 'node:buffer';
import { mkdir } from 'node:fs/promises';
import { basename } from 'node:path';
import { Value } from '@sinclair/typebox/value';
import { AgentDeliverySchema, deliveryFileError } from '../../../../packages/agent-protocol/src/delivery.js';
import type { CompiledAgentCallNode } from '../../../../packages/agent-protocol/src/types.js';
import { atomicWrite, hash, localPath, readRegular } from '../../../../packages/assembled-agent/src/files.js';

type Binding = NonNullable<CompiledAgentCallNode['inputBindings']>[number];
type Artifact = {path:string; sha256:string};

export class UpstreamFileError extends Error {
  constructor(binding: Binding, reason: string) {
    super('资料传递失败（' + binding.fromNode + ' → ' + binding.target + '）：' + reason);
  }
}

/** Resolve only the completed node's manifest, never enumerate its workspace. */
export function selectArtifacts(binding: Binding, manifest: unknown, delivery?: unknown): Artifact[] {
  if (binding.source !== 'artifact' || binding.format !== 'artifact_paths') {
    throw new UpstreamFileError(binding, '文件绑定需要使用 artifact_paths。');
  }
  if (!Array.isArray(manifest) || !manifest.length) {
    throw new UpstreamFileError(binding, '上游没有交付文件，请检查交付要求或改用证据绑定。');
  }
  const paths = new Map<string,Artifact>();
  for (const entry of manifest) {
    if (typeof entry?.path !== 'string' || typeof entry.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(entry.sha256)) {
      throw new UpstreamFileError(binding,'上游文件清单缺少有效路径或校验值。');
    }
    let path: string;
    try { path = localPath(entry.path); }
    catch { throw new UpstreamFileError(binding,'上游文件路径无效。'); }
    if (paths.has(path)) throw new UpstreamFileError(binding,'上游文件清单有重复路径，请检查交付文件。');
    paths.set(path,{path,sha256:entry.sha256});
  }
  const requested = binding.artifactPath;
  if (requested === undefined) {
    // Public delivery can be a strict subset of the archived outputs.
    if (delivery === undefined) return [...paths.values()];
    if (!Value.Check(AgentDeliverySchema,delivery) || deliveryFileError(delivery,[...paths.keys()])) {
      throw new UpstreamFileError(binding,'交付清单与已核验文件不一致。');
    }
    const files = delivery.items.flatMap(item => item.kind === 'file' ? [paths.get(item.path)!] : []);
    if (!files.length) throw new UpstreamFileError(binding,'上游仅交付了文本或操作结果，请改用证据绑定。');
    return files;
  }
  let key: string;
  try { key = localPath(requested); }
  catch { throw new UpstreamFileError(binding,'指定文件路径无效。'); }
  const exact = paths.get(key);
  if (exact) return [exact];
  const matches = key.includes('/') ? [] : [...paths.values()].filter(item => basename(item.path) === key);
  if (!matches.length) throw new UpstreamFileError(binding,'上游未交付指定文件 ' + key + '。');
  if (matches.length > 1) throw new UpstreamFileError(binding,'多个文件名为 ' + key + '，请指定完整相对路径。');
  return matches;
}

// Keep names short enough for both the assembly runtime and native sessions.
// Include the original relative path in the identity even for identical basenames.
function inputName(binding: Binding, path: string) {
  const id = hash(JSON.stringify([binding.target,binding.fromNode,binding.source,path])).slice(0,20);
  const name = Array.from(basename(path).normalize('NFC').replace(/[^\p{L}\p{N}._-]/gu,'-')).slice(-40).join('');
  return 'upstream-' + id + '-' + name;
}

export async function copyArtifact(binding: Binding, file: Artifact, sourceRoot: string, root: string) {
  let bytes: Buffer;
  try { bytes = await readRegular(sourceRoot,file.path,constants.MAX_LENGTH); }
  catch { throw new UpstreamFileError(binding,'文件 ' + file.path + ' 不可读取或路径不安全。'); }
  if (hash(bytes) !== file.sha256) throw new UpstreamFileError(binding,'文件 ' + file.path + ' 校验失败，内容与上游交付时不一致。');
  return writeInput(binding,root,file.path,bytes,file.sha256);
}

export async function writeInput(binding: Binding, root: string, name: string, content: Buffer|string, sha256 = hash(content)) {
  try {
    await mkdir(root,{recursive:true});
    const path = await atomicWrite(root,'input',inputName(binding,name),content);
    return {path,target:binding.target,sha256};
  } catch {
    throw new UpstreamFileError(binding,'无法写入下游资料 ' + name + '，请检查工作目录和可用空间。');
  }
}
