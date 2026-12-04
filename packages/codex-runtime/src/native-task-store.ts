import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, opendir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join, relative } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { skillBundleDigest } from './assembly-resources-skill.js';
import { scriptToolName, temporaryInputToolName, validatedPackageScripts } from './native-package-scripts.js';
import { invocationRoot, nativeImageByteLimit, readNativePng, safeId, samePath, sha256 } from './native-image-store.js';
import { pngDimensions } from './png.js';
import { AssemblyPlatformLimitError, ImageBudgetConfigurationError } from './image-limits.js';
import { NativeTaskError, object, TaskFault, wire, type NativeTaskFile, type NativeTaskInput, type NativeTaskResult } from './native-task-types.js';
import { allocateManagedArea, managedLauncher } from './native-managed-task.js';

const countLimit = 32, fileLimit = 24 * 1024 * 1024, totalLimit = 48 * 1024 * 1024;
export const textLimit = 512 * 1024;
const submittedName = '.native-task-submitted.json', receiptName = '.native-task-receipt.json', textName = '.native-task-text';
export const taskRoot = invocationRoot;
const missing = (e: unknown) => (e as NodeJS.ErrnoException)?.code === 'ENOENT';
const mime: Record<string, string> = {
  txt:'text/plain', md:'text/markdown', csv:'text/csv', tsv:'text/tab-separated-values', json:'application/json',
  html:'text/html', xml:'application/xml', pdf:'application/pdf', zip:'application/zip', png:'image/png',
  jpg:'image/jpeg', jpeg:'image/jpeg', webp:'image/webp', gif:'image/gif', svg:'image/svg+xml', mp3:'audio/mpeg',
  wav:'audio/wav', mp4:'video/mp4', pptx:'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  xlsx:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  docx:'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
};
function mediaType(name: string) { return mime[extname(name).slice(1).toLowerCase()] ?? 'application/octet-stream'; }
export function artifactPath(path: unknown, input = false): string {
  if (typeof path !== 'string' || !path || path.length > 512 || /[<>:"\\|?*\x00-\x1f\x7f]/.test(path) ||
      path.split('/').some(part => !part || part === '.' || part === '..' || (!input && part.startsWith('.')) || part.trim() !== part || part.endsWith('.') ||
        Buffer.byteLength(part) > 200 || /^(?:con|prn|nul|aux|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)) ||
      path.split('/').length > 12) throw new TaskFault('原生任务文件需要有效的相对路径。');
  return path;
}
const nameKey = (name: string) => name.normalize('NFC').toLowerCase();
function checkFiles(names: string[], sizes: number[]) {
  if (names.length > countLimit || new Set(names.map(nameKey)).size !== names.length ||
      sizes.some(size => !Number.isSafeInteger(size) || size < 0 || size > fileLimit) || sizes.reduce((a,b) => a+b, 0) > totalLimit)
    throw new TaskFault('原生任务文件有重名或超出限制，每次最多 32 个、单个 24 MiB、合计 48 MiB。');
}
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (object(value)) return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  return value;
}
export function requestDigest(input: NativeTaskInput) {
  if (typeof input.prompt !== 'string' || !input.prompt.trim() || Buffer.byteLength(input.prompt) > textLimit)
    throw new TaskFault('原生任务说明为空或超过 512 KiB。');
  const files = input.files ?? [], skills = input.skills ?? [], tools = input.tools ?? [];
  const names = files.map(f => artifactPath(f.path,true));
  const scripts=validatedPackageScripts(input.packageScripts??[]);
  if(input.transactionFiles && (names.some(n=>n.toLowerCase().split('/')[0]==='transaction-library') ||
      tools.some(t=>['list_transaction_files','read_transaction_file','list_transaction_memory'].includes(t.name))))
    throw new TaskFault('工单输入占用了事务资料的保留名称。');
  if(scripts.length && (names.some(n=>n.toLowerCase().split('/')[0]==='package') || tools.some(t=>[scriptToolName,temporaryInputToolName].includes(t.name))))
    throw new TaskFault('任务资料或工具占用了随包脚本的保留名称。');
  if (files.some(f => !Buffer.isBuffer(f.bytes))) throw new TaskFault('原生任务资料缺少文件内容。');
  checkFiles(names, files.map(f => f.bytes.length));
  if (skills.length > 64 || new Set(skills.map(s => s.id)).size !== skills.length || skills.some(s =>
    !/^[a-z0-9][a-z0-9._-]{0,79}$/.test(s.id) || typeof s.version !== 'string' || !s.version || s.version.length > 128))
    throw new TaskFault('本次授权的 Skill 标识或版本无效。');
  if (tools.length > 128 || new Set(tools.map(t => t.name)).size !== tools.length || tools.some(t =>
    !/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(t.name) || !t.description || t.description.length > 8192 ||
    !object(t.inputSchema) || typeof t.invoke !== 'function'))
    throw new TaskFault('工单工具需要唯一名称和对象参数定义。');
  const byName = (a: unknown[], b: unknown[]) => String(a[0]).localeCompare(String(b[0]), 'en');
  return sha256(JSON.stringify(canonical({
    version: 1, prompt: input.prompt, allowImage: input.allowImage !== false,
    ...(input.transactionFiles?{transactionLibrary:input.transactionFiles.transactionId}:{}),
    ...(input.transactionWork?{transactionWork:input.transactionWork.transactionId}:{}),
    ...(scripts.length?{packageScripts:scripts.map(s=>[s.path,s.sha256]).sort(byName)}:{}),
    files: files.map(f => [f.path, sha256(f.bytes)]).sort(byName),
    skills: skills.map(s => [s.id, s.version, skillBundleDigest(s.content, s.files)]).sort(byName),
    tools: tools.map(t => [t.name, t.description, t.inputSchema]).sort(byName),
  })));
}

/** Work and private state are fresh siblings. The host's claim and completed bytes never enter either mount. */
export async function inTaskArea<T>(root: string, input: Pick<NativeTaskInput,'files'|'skills'|'packageScripts'>, run: (work: string, home: string) => Promise<T>) {
  const managed=managedLauncher() ? await allocateManagedArea() : undefined;
  const stage=managed?.stage ?? await mkdtemp(join(root, '.native-task-work-'));
  try {
    const work = join(stage, 'work'), home = join(stage, 'private');
    await Promise.all([mkdir(join(work,'inputs'), {recursive:true}), mkdir(join(work,'outputs','final'), {recursive:true}),
      mkdir(join(work,'.agents','skills'), {recursive:true}), mkdir(home,{recursive:true})]);
    for(const script of validatedPackageScripts(input.packageScripts??[])){
      const path=join(work,'inputs','package',artifactPath(script.path));
      await mkdir(dirname(path),{recursive:true});
      await writeFile(path,script.content,{flag:'wx',mode:0o444});
    }
    for (const f of input.files ?? []) {
      const path = join(work, 'inputs', artifactPath(f.path,true));
      await mkdir(dirname(path), {recursive:true});
      await writeFile(path, f.bytes, {flag:'wx',mode:0o600});
    }
    for (const skill of input.skills ?? []) {
      const name = skillName(skill.id), dir = join(work, '.agents','skills', name);
      await mkdir(dir);
      // Registered Markdown may predate Codex front matter. A private namespace prevents shadowing system skills.
      const front = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(skill.content);
      let body = skill.content, meta:Record<string,unknown> = {};
      if (front) {
        try { meta = wire(parseYaml(front[1])); } catch { /* Registered plain Markdown may contain horizontal rules. */ }
        if (typeof meta.name === 'string' || typeof meta.description === 'string') body = body.slice(front[0].length);
      }
      const description = typeof meta.description === 'string' && meta.description.trim() ? meta.description :
        body.split(/\r?\n/).map(s => s.replace(/^#+\s*/, '').trim()).filter(Boolean).slice(0,3).join(' ');
      await writeFile(join(dir,'SKILL.md'), '---\nname: '+JSON.stringify(name)+'\ndescription: '+
        JSON.stringify((description.trim() || skill.id).slice(0,900))+'\n---\n'+body, {flag:'wx',mode:0o600});
      for (const file of skill.files ?? []) {
        const path = join(dir, file.path); // requestDigest verified the registered bundle and every path.
        await mkdir(dirname(path), {recursive:true});
        await writeFile(path, Buffer.from(file.contentBase64,'base64'), {flag:'wx',mode:0o600});
      }
    }
    await writeFile(join(home,'scope-sentinel'), randomUUID(), {flag:'wx',mode:0o600});
    return await run(work, home);
  } finally {
    if (managed) await managed.close();
    else if (samePath(dirname(stage), root) && basename(stage).startsWith('.native-task-work-') && samePath(await realpath(stage), stage))
      await rm(stage, {recursive:true,force:true,maxRetries:3});
  }
}
export function skillName(id: string) { return 'mg-'+id.replace(/[._]+/g,'-').slice(0,42)+'-'+sha256(id).slice(0,8); }
export async function readOrdinary(path: string, limit: number) {
  const before = await lstat(path);
  if (!before.isFile() || before.nlink !== 1 || before.size > limit || relative(path, await realpath(path)))
    throw new TaskFault('原生任务文件经过链接或超出允许大小。');
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const unchanged = (s: typeof before) => s.isFile() && s.nlink === 1 && s.ino === before.ino && s.dev === before.dev &&
      s.size === before.size && s.ctimeMs === before.ctimeMs && s.mtimeMs === before.mtimeMs;
    if (!unchanged(await handle.stat())) throw new TaskFault('读取期间原生任务文件已变更。');
    const bytes = Buffer.alloc(before.size);
    for (let at = 0; at < bytes.length;) {
      const {bytesRead} = await handle.read(bytes, at, bytes.length-at, at);
      if (!bytesRead) throw new TaskFault('读取期间原生任务文件被截断。');
      at += bytesRead;
    }
    if (!unchanged(await handle.stat()) || !unchanged(await lstat(path)) || relative(path, await realpath(path)))
      throw new TaskFault('读取期间原生任务文件已变更。');
    return bytes;
  } finally { await handle.close(); }
}
export type GeneratedImage = {itemId:string; savedPath:string};
export async function collectOutputs(work: string, home: string, threadId: string, turnId: string, images: GeneratedImage[], startedAt: number) {
  const files: NativeTaskFile[] = [];
  const output = join(work,'outputs');
  if (!(await lstat(output)).isDirectory() || relative(output,await realpath(output))) throw new TaskFault('原生任务交付目录经过链接。');
  let total = 0, entries = 0;
  async function visit(folder: string, prefix: string) {
    for await (const entry of await opendir(folder)) {
      if (++entries > 256) throw new TaskFault('原生任务交付目录内项目过多。');
      const name = artifactPath(prefix+entry.name), path = join(folder,entry.name);
      if (entry.isDirectory()) { await visit(path, name+'/'); continue; }
      if (!entry.isFile() || files.length >= countLimit) throw new TaskFault('原生任务产物需要为允许数量的普通文件。');
      const bytes = await readOrdinary(path, Math.min(fileLimit, totalLimit-total));
      files.push({name,bytes,mediaType:mediaType(name)}); total += bytes.length;
    }
  }
  await visit(output,'');
  files.sort((a,b) => Buffer.compare(Buffer.from(a.name),Buffer.from(b.name)));
  for (const image of images) {
    // The model may copy/edit an image in /work. Only the provider-owned, read-only thread store carries provenance.
    const prefix = '/private/generated_images/'+threadId+'/';
    if (!image.savedPath.startsWith(prefix) || !/^[^/\\\x00-\x1f]{1,200}\.png$/i.test(image.savedPath.slice(prefix.length)))
      throw new TaskFault('原生图片回执路径不属于本轮提供方的只读原图目录。');
    const path = join(home,'generated_images',threadId, image.savedPath.slice(prefix.length));
    const bytes = await readNativePng(work, home, threadId, path, startedAt);
    const nativeImage = {threadId,turnId,itemId:image.itemId};
    const identical = files.find(f => !f.nativeImage && f.mediaType === 'image/png' && f.bytes.equals(bytes));
    if (identical) { identical.nativeImage = nativeImage; continue; }
    let name = 'native-'+image.itemId+'.png';
    while (files.some(f => nameKey(f.name) === nameKey(name))) name = 'source-'+name;
    if (files.length >= countLimit || total + bytes.length > totalLimit) throw new TaskFault('原生图片与其他产物合计超出工单文件限制。');
    files.push({name:artifactPath(name),bytes,mediaType:'image/png',nativeImage}); total += bytes.length;
  }
  checkFiles(files.map(f => f.name),files.map(f => f.bytes.length));
  return files;
}

async function durable(path: string, data: Buffer | string) {
  const file = await open(path,'wx',0o600);
  try { await file.writeFile(data); await file.sync(); } finally { await file.close(); }
}
async function syncDir(root: string) {
  if (process.platform === 'win32') return;
  const fd = await open(root, constants.O_RDONLY | constants.O_DIRECTORY);
  try { await fd.sync(); } finally { await fd.close(); }
}
export async function claimSlot(root: string, digest: string, threadId: string) {
  try { await durable(join(root,submittedName),JSON.stringify({version:1,digest,threadId})); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw new NativeTaskError('这一步已有原生请求，需核对原回执。',false);
    throw e;
  }
  await syncDir(root);
}
export async function bindTurn(root: string, digest: string, threadId: string, turnId: string) {
  const temp = join(root,'.native-task-claim-'+randomUUID());
  try { await durable(temp,JSON.stringify({version:1,digest,threadId,turnId})); await rename(temp,join(root,submittedName)); await syncDir(root); }
  finally { await rm(temp,{force:true}); }
}
const blobName = (index:number) => '.native-task-output-'+index;
export async function saveResult(root: string, digest: string, result: NativeTaskResult) {
  await durable(join(root,textName),result.text);
  const records = [];
  for (const [i, {name,bytes,mediaType,nativeImage}] of result.files.entries()) {
    await durable(join(root,blobName(i)),bytes);
    records.push({name,mediaType,nativeImage,size:bytes.length,sha256:sha256(bytes)});
  }
  await syncDir(root);
  await durable(join(root,receiptName),JSON.stringify({version:1,digest,threadId:result.threadId,turnId:result.turnId,textSha256:sha256(result.text),files:records}));
  await syncDir(root);
}
export async function replaySlot(root: string, digest: string): Promise<NativeTaskResult | undefined> {
  try {
    let claim;
    try { claim = wire(JSON.parse((await readOrdinary(join(root,submittedName),4096)).toString())); }
    catch(e) {
      if (!missing(e)) throw e;
      for await (const entry of await opendir(root)) {
        if ([receiptName,textName].includes(entry.name) || entry.name.startsWith('.native-task-output-')) throw new Error();
      }
      return;
    }
    const {threadId,turnId} = claim;
    if (claim.version !== 1 || claim.digest !== digest || !safeId(threadId)) throw new NativeTaskError('此步骤已提交的原生请求与当前资料或授权不一致。', false);
    let receipt;
    try { receipt = wire(JSON.parse((await readOrdinary(join(root,receiptName),128*1024)).toString())); }
    catch(e) { if (missing(e)) throw new NativeTaskError('原生请求已经提交，尚无可验证的完成回执，请核对原轮次。',false); throw e; }
    if (!safeId(turnId) || receipt.version !== 1 || receipt.threadId !== threadId || receipt.turnId !== turnId || receipt.digest !== digest ||
      !Array.isArray(receipt.files) || receipt.files.length > countLimit) throw new Error();
    const text = (await readOrdinary(join(root,textName),textLimit)).toString('utf8');
    if (sha256(text) !== receipt.textSha256) throw new Error();
    const records = receipt.files.map(wire);
    checkFiles(records.map(r => artifactPath(r.name)), records.map(r => Number(r.size)));
    const files: NativeTaskFile[] = [];
    for (const [i, r] of records.entries()) {
      const bytes = await readOrdinary(join(root,blobName(i)), Number(r.size));
      const name = artifactPath(r.name), type = mediaType(name);
      if (bytes.length !== r.size || sha256(bytes) !== r.sha256 || type !== r.mediaType) throw new Error();
      const f: NativeTaskFile = {name,bytes,mediaType:type};
      if (r.nativeImage !== undefined) {
        const proof = wire(r.nativeImage);
        if (type !== 'image/png' || bytes.length > nativeImageByteLimit || proof.threadId !== threadId || proof.turnId !== turnId || !safeId(proof.itemId)) throw new Error();
        pngDimensions(bytes,'source'); f.nativeImage = {threadId,turnId,itemId:proof.itemId};
      }
      files.push(f);
    }
    return {threadId,turnId,text,files};
  } catch(e) {
    if (e instanceof NativeTaskError) throw e;
    if (e instanceof AssemblyPlatformLimitError) throw e.wrap(new NativeTaskError(e.message,false));
    if (e instanceof ImageBudgetConfigurationError) throw new NativeTaskError(e.message,false);
    throw new NativeTaskError('原生任务的提交记录或产物已损坏，需核对原请求。',false);
  }
}
