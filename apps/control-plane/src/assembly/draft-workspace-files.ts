import { containsCredential, privateProjectPath } from '../../../../packages/assembled-agent/src/credential-text.js';
import { BadRequestException, ConflictException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import { lstat, mkdir, open, opendir, realpath, rename, rmdir, unlink, type FileHandle } from 'node:fs/promises';
import { basename, delimiter, isAbsolute, join, parse, relative, resolve, sep, win32 } from 'node:path';
import { hash } from '../../../../packages/assembled-agent/src/files.js';

export type WorkspaceInputRef = {path: string; bytes: number; sha256: string};
type Skip = {path: string; reason: string};
type SourceFile = {path: string; content: string};
const fileLimit = 64 * 1024, totalLimit = 192 * 1024, countLimit = 32, entryLimit = 512;
const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
const decoder = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true});
const invalid = (message: string) => new BadRequestException(message);
const changed = () => new ConflictException('草稿目录或文件已变更，或经过不支持的文件链接。');
const isErrorCode = (error: unknown, code: string) => (error as NodeJS.ErrnoException)?.code === code;
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

function checkedPath(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > 512 || /[\\<>:"|?*\x00-\x1f\x7f]/.test(value) ||
    Buffer.from(value).toString('utf8') !== value) throw invalid('文件名需要使用有效的相对路径。');
  const parts = value.split('/');
  if (parts.length > 16 || parts.some(p => !p || p === '.' || p === '..' || p.trim() !== p || p.endsWith('.') ||
    Buffer.byteLength(p) > 200 || /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(p) ||
    /^[^ .~]{1,6}~[1-9]\d*(?:\.[^ .]{1,3})?$/.test(p))) throw invalid('文件路径包含无效或保留的名称。');
  return value;
}
function underPrefix(value: unknown, prefix: string): string {
  if (typeof value !== 'string' || !value.startsWith(prefix + '/')) throw invalid('文件不属于指定的草稿目录。');
  return checkedPath(value.slice(prefix.length + 1));
}
// Check every component: two spellings of a directory can collide even if their leaves differ.
function checkNames(names: Iterable<string>) {
  const seen = new Map<string, {name: string; file: boolean}>();
  for (const path of names) {
    const parts = path.split('/');
    for (let i = 1; i <= parts.length; i++) {
      const name = parts.slice(0, i).join('/'), key = name.normalize('NFC').toLowerCase(), file = i === parts.length;
      const other = seen.get(key);
      if (other && (other.name !== name || other.file !== file || file)) throw invalid('文件路径重名，或同时被用作文件和目录。');
      seen.set(key, {name, file});
    }
  }
}
function checkRef(ref: WorkspaceInputRef) {
  underPrefix(ref?.path, 'inputs');
  if (!Number.isSafeInteger(ref.bytes) || ref.bytes < 0 || ref.bytes > fileLimit || typeof ref.sha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(ref.sha256)) throw invalid('草稿输入文件记录无效。');
}
function checkInputs(refs: WorkspaceInputRef[]) {
  if (!Array.isArray(refs) || refs.length > countLimit) throw invalid('每个草稿最多导入 32 个文件。');
  refs.forEach(checkRef);
  checkNames(refs.map(f => f.path));
  if (refs.reduce((total, f) => total + f.bytes, 0) > totalLimit) throw invalid('草稿输入文件的总大小不能超过 192 KiB。');
}

const excludedDirs = new Set(['.git', '.hg', '.svn', 'node_modules', 'bower_components', 'vendor', '.venv', 'venv', 'dist', 'build', 'out', 'target', 'coverage', '.next', '.nuxt', '.turbo', '.cache', '.pnpm', '.pnpm-store', '.yarn', '__pycache__', '.pytest_cache', '.mypy_cache', '.gradle', '.terraform']);
const binaryExtension = /\.(?:7z|zip|gz|tgz|bz2|xz|rar|tar|jar|whl|exe|dll|so|dylib|o|a|obj|class|pyc|wasm|bin|pdf|docx?|xlsx?|pptx?|png|jpe?g|gif|webp|ico|bmp|tiff?|mp[34]|m4[av]|mov|avi|wav|ogg|flac|woff2?|ttf|otf|sqlite3?|db)$/i;
function skipName(path: string, directory = false): string | undefined {
  const parts = path.toLowerCase().split('/'), leaf = parts.at(-1)!;
  if (privateProjectPath(path,directory)) return '凭据或私有配置文件';
  if (parts.some(p => excludedDirs.has(p)) || leaf === '.ds_store' || leaf === 'thumbs.db') return '依赖、构建产物或缓存';
  if (!directory && binaryExtension.test(leaf)) return '二进制文件';
}
const binaryReason = '不是有效的 UTF-8 文本';
const sizeReason = '单个文件超过 64 KiB';

function textOf(bytes: Buffer): string | undefined {
  try { const value = decoder.decode(bytes); if (!/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value)) return value; }
  catch { /* The caller reports only the public skip reason. */ }
}

const sameNode = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino;
const ordinary = (s: BigIntStats) => s.isFile() && s.nlink === 1n;
const unchanged = (a: BigIntStats, b: BigIntStats) => ordinary(a) && ordinary(b) && sameNode(a, b) && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
const metadata = (path: string) => lstat(path, {bigint: true});
async function existing(path: string) {
  try { return await metadata(path); } catch (e) { if (!isErrorCode(e, 'ENOENT')) throw e; }
}
type Directory = {absolute: string; path: string; handle: FileHandle; verify(): Promise<void>};
async function syncDir(dir: Directory) { if (process.platform !== 'win32') await dir.handle.sync(); }
// Linux child operations are relative to the held directory descriptor, including rename and unlink.
// Verify canonical identity as well, so moving a parent invalidates the whole operation on every host.
async function inDirectory<T>(absolute: string, path: string, fn: (dir: Directory) => Promise<T>): Promise<T> {
  const before = await metadata(path);
  if (!before.isDirectory()) throw changed();
  const handle = await open(path, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | (constants.O_NOFOLLOW ?? 0));
  try {
    if (!sameNode(before, await handle.stat({bigint: true}))) throw changed();
    async function verify() {
      const now = await metadata(absolute);
      if (!now.isDirectory() || !sameNode(before, now) || relative(absolute, await realpath(absolute))) throw changed();
    }
    await verify();
    const value = await fn({absolute, path: process.platform === 'linux' ? `/proc/self/fd/${handle.fd}` : absolute, handle, verify});
    await verify();
    return value;
  } finally { await handle.close(); }
}
async function childDir<T>(dir: Directory, name: string, create: boolean, fn: (child: Directory) => Promise<T>): Promise<T> {
  const path = join(dir.path, name);
  if (create && !await existing(path)) {
    await dir.verify();
    try { await mkdir(path, {mode: 0o700}); await syncDir(dir); } catch (e) { if (!isErrorCode(e, 'EEXIST')) throw e; }
  }
  return inDirectory(join(dir.absolute, name), path, fn);
}
async function objectStore<T>(dir: Directory, create: boolean, fn: (store: Directory) => Promise<T>) {
  try { return await childDir(dir, '.objects', create, fn); }
  catch (e) {
    if (isErrorCode(e, 'ENOENT') || isErrorCode(e, 'ENOTDIR') || isErrorCode(e, 'ELOOP')) throw new ConflictException('草稿输入文件缺失或路径已变更。');
    throw e;
  }
}
function atDirectory<T>(absolute: string, create: boolean, fn: (dir: Directory) => Promise<T>) {
  const volume = parse(absolute).root, parts = relative(volume, absolute).split(sep).filter(Boolean);
  function walk(dir: Directory, index: number): Promise<T> {
    return index === parts.length ? fn(dir) : childDir(dir, parts[index], create, next => walk(next, index + 1));
  }
  return inDirectory(volume, volume, dir => walk(dir, 0));
}
async function readOrdinary(dir: Directory, name: string, limit: number, before: BigIntStats) {
  if (!ordinary(before) || before.size > BigInt(limit)) throw changed();
  await dir.verify();
  const path = join(dir.path, name);
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    if (!unchanged(before, await file.stat({bigint: true}))) throw changed();
    const bytes = Buffer.alloc(Number(before.size));
    for (let offset = 0; offset < bytes.length;) {
      const {bytesRead} = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw changed();
      offset += bytesRead;
    }
    if (!unchanged(before, await file.stat({bigint: true})) || !unchanged(before, await metadata(path))) throw changed();
    await dir.verify();
    return bytes;
  } finally { await file.close(); }
}
async function putFile(dir: Directory, name: string, bytes: Buffer, immutable = false) {
  const dest = join(dir.path, name), before = await existing(dest);
  if (before) {
    if (!ordinary(before)) throw changed();
    if (before.size === BigInt(bytes.length) && bytes.equals(await readOrdinary(dir, name, bytes.length, before))) return;
    if (immutable) throw changed();
  }
  await dir.verify();
  const temp = join(dir.path, '.draft-write-' + randomUUID());
  const file = await open(temp, 'wx', 0o600);
  let owned: BigIntStats | undefined;
  try {
    try {
      owned = await file.stat({bigint: true});
      await dir.verify();
      if (!ordinary(owned) || !sameNode(owned, await metadata(temp))) throw changed();
      await dir.verify();
      await file.writeFile(bytes);
      await file.sync();
      if (!unchanged(await file.stat({bigint: true}), await metadata(temp))) throw changed();
    } finally { await file.close(); }
    await dir.verify();
    const target = await existing(dest);
    if (before ? !target || !unchanged(before, target) : target) throw changed();
    await rename(temp, dest);
    const installed = await metadata(dest);
    if (!sameNode(owned, installed) || !bytes.equals(await readOrdinary(dir, name, bytes.length, installed))) throw changed();
    await syncDir(dir);
  } finally {
    const leftover = await existing(temp);
    if (owned && leftover && ordinary(leftover) && sameNode(owned, leftover)) await unlink(temp);
  }
}
async function list(dir: Directory, budget: {remaining: number}) {
  const names: string[] = [];
  await dir.verify();
  for await (const entry of await opendir(dir.path)) {
    if (--budget.remaining < 0) throw invalid('目录项目过多，请选择更小的资料目录。');
    // Directory entry names must stay single components even on a different host.
    names.push(checkedPath(entry.name));
  }
  return names.sort(compare);
}

type Contents = {dirs: Map<string, Contents>; files: Map<string, Buffer>};
function contents(): Contents { return {dirs: new Map(), files: new Map()}; }
function add(tree: Contents, path: string, bytes: Buffer) {
  const parts = path.split('/'), leaf = parts.pop()!;
  for (const p of parts) {
    if (!tree.dirs.has(p)) tree.dirs.set(p, contents());
    tree = tree.dirs.get(p)!;
  }
  tree.files.set(leaf, bytes);
}
// These two trees are projections of the committed revision. An interrupted projection is reconciled on reopen.
async function project(dir: Directory, wanted: Contents, budget: {remaining: number}) {
  for (const name of await list(dir, budget)) {
    const path = join(dir.path, name), info = await metadata(path);
    if (info.isDirectory()) {
      if (wanted.dirs.has(name)) continue;
      await childDir(dir, name, false, child => project(child, contents(), budget));
      await dir.verify();
      if (!sameNode(info, await metadata(path))) throw changed();
      await rmdir(path);
      await syncDir(dir);
    } else {
      if (!ordinary(info)) throw changed();
      if (wanted.files.has(name)) continue;
      await dir.verify();
      if (!unchanged(info, await metadata(path))) throw changed();
      await unlink(path);
      await syncDir(dir);
    }
  }
  for (const [name, nested] of wanted.dirs) await childDir(dir, name, true, child => project(child, nested, budget));
  for (const [name, bytes] of wanted.files) await putFile(dir, name, bytes);
}

export class DraftWorkspaceFiles {
  private readonly root: string;
  private readonly approved: string[];
  constructor(assemblyRoot: string, importRoots = (process.env.MG_ASSEMBLY_IMPORT_ROOTS ?? '').split(delimiter).filter(Boolean)) {
    this.root = resolve(assemblyRoot);
    if (importRoots.some(p => !isAbsolute(p))) throw invalid('服务器导入根目录必须使用绝对路径。');
    this.approved = [...new Set([join(this.root, 'imports'), ...importRoots.map(p => resolve(p))])];
  }
  get importRoots(): string[] { return [...this.approved]; }
  location(draftId: string): string {
    if (typeof draftId !== 'string' || !uuid.test(draftId)) throw invalid('草稿编号无效。');
    return join(this.root, 'drafts', draftId.toLowerCase());
  }
  private inDraft<T>(id: string, create: boolean, fn: (dir: Directory) => Promise<T>) {
    const name = basename(this.location(id));
    return atDirectory(this.root, create, root => childDir(root, 'drafts', create, drafts => childDir(drafts, name, create, fn)));
  }
  private async serverFolder(value: unknown, addFile: (path: string, bytes: Buffer) => void, skip: (path: string, reason: string) => void) {
    if (typeof value !== 'string' || !value || value.length > 4096 || /[\x00-\x1f]/.test(value) || value.split(/[\\/]/).some(p => p === '.' || p === '..')) throw invalid('请选择授权根目录内的服务器文件夹。');
    if (!isAbsolute(value) && win32.isAbsolute(value)) throw invalid('服务器目录不属于授权范围。');
    const absolute = isAbsolute(value) ? resolve(value) : join(this.approved[0], checkedPath(value));
    const approved = this.approved.find(root => {
      const rest = relative(root, absolute);
      return rest !== '..' && !rest.startsWith('..' + sep) && !isAbsolute(rest);
    });
    if (!approved) throw invalid('服务器目录不属于授权范围。');
    const name = checkedPath(basename(absolute)), reason = skipName(relative(approved, absolute).split(sep).join('/') || name, true);
    if (reason) { skip(name, reason); return; }
    const budget = {remaining: entryLimit};
    async function visit(dir: Directory, prefix: string): Promise<void> {
      const before = await dir.handle.stat({bigint: true});
      for (const name of await list(dir, budget)) {
        const path = checkedPath(prefix + '/' + name), info = await metadata(join(dir.path, name));
        const reason = skipName(path, info.isDirectory());
        if (reason) { skip(path, reason); continue; }
        if (info.isDirectory()) await childDir(dir, name, false, child => visit(child, path));
        else if (!ordinary(info)) throw changed();
        else if (info.size > BigInt(fileLimit)) skip(path, sizeReason);
        else addFile(path, await readOrdinary(dir, name, fileLimit, info));
      }
      const after = await dir.handle.stat({bigint: true});
      if (before.ctimeNs !== after.ctimeNs || before.mtimeNs !== after.mtimeNs) throw changed();
    }
    try { await atDirectory(absolute, false, dir => visit(dir, name)); }
    catch (error) { if (error instanceof BadRequestException) throw error; throw invalid('服务器目录不可读取、已发生变更或包含文件链接。'); }
  }

  async prepareImport(draftId: string, body: {files?: unknown; serverPath?: unknown}, current: WorkspaceInputRef[]): Promise<{files: WorkspaceInputRef[]; skipped: Skip[]}> {
    this.location(draftId);
    checkInputs(current);
    if (!body || typeof body !== 'object' || Array.isArray(body) || (body.files !== undefined) === (body.serverPath !== undefined)) throw invalid('请选择本地文件或一个授权服务器目录。');
    const merged = new Map(current.map(f => [f.path, f])), objects = new Map<string, Buffer>(), skipped: Skip[] = [];
    let acceptedBytes = 0;
    const skip = (path: string, reason: string) => { skipped.push({path: 'inputs/' + path, reason}); };
    function accept(path: string, bytes: Buffer) {
      const content = textOf(bytes);
      if (content === undefined) return skip(path, binaryReason);
      if (containsCredential(path, content)) return skip(path, '文件包含可能的凭据');
      const sha256 = hash(bytes), name = 'inputs/' + path;
      merged.set(name, {path: name, bytes: bytes.length, sha256});
      acceptedBytes += bytes.length;
      if (merged.size > countLimit) throw invalid('每个草稿最多导入 32 个文件。');
      if (acceptedBytes > totalLimit) throw invalid('草稿输入文件的总大小不能超过 192 KiB。');
      objects.set(sha256, bytes);
    }
    if (body.files !== undefined) {
      if (!Array.isArray(body.files) || !body.files.length || body.files.length > entryLimit) throw invalid('请选择 1 至 512 个待检查的文件。');
      const submitted = new Map<string, string>();
      for (const file of body.files) {
        const path = checkedPath(file?.path), content: unknown = file?.content;
        if (typeof content !== 'string') throw invalid('本地文件应提供 UTF-8 文本。');
        if (submitted.has(path)) {
          if (submitted.get(path) !== content) throw invalid('同一请求包含内容不同的同名文件。');
          continue;
        }
        submitted.set(path, content);
        const reason = skipName(path);
        if (reason) skip(path, reason);
        else if (Buffer.byteLength(content) > fileLimit) skip(path, sizeReason);
        else {
          const bytes = Buffer.from(content);
          if (bytes.toString('utf8') !== content) skip(path, binaryReason);
          else accept(path, bytes);
        }
      }
    } else await this.serverFolder(body.serverPath, accept, skip);
    const files = [...merged.values()].sort((a, b) => compare(a.path, b.path));
    checkInputs(files);
    // Immutable objects can be staged before DB commit. Only materialize() publishes the selected view.
    if (files.length) await this.inDraft(draftId, true, dir => objectStore(dir, objects.size > 0, async store => {
      for (const ref of files) if (!objects.has(ref.sha256)) await this.verified(store, ref);
      for (const [digest, bytes] of objects) await putFile(store, digest, bytes, true);
    }));
    return {files, skipped: skipped.sort((a, b) => compare(a.path, b.path))};
  }

  private async verified(store: Directory, ref: WorkspaceInputRef) {
    const info = await existing(join(store.path, ref.sha256));
    if (!info) throw new ConflictException('草稿输入文件缺失。');
    const bytes = await readOrdinary(store, ref.sha256, ref.bytes, info);
    if (bytes.length !== ref.bytes || hash(bytes) !== ref.sha256 || textOf(bytes) === undefined) throw changed();
    return bytes;
  }
  async readInput(draftId: string, ref: WorkspaceInputRef): Promise<string> {
    checkRef(ref);
    this.location(draftId);
    try { return await this.inDraft(draftId, false, dir => objectStore(dir, false, async store => (await this.verified(store, ref)).toString('utf8'))); }
    catch { throw new ConflictException('草稿输入文件缺失、已变化或与记录的摘要不一致。'); }
  }

  async materialize(draftId: string, inputs: WorkspaceInputRef[], candidateId: string | null, sourceFiles: SourceFile[]) {
    checkInputs(inputs);
    const inputTree = contents(), sourceTree = contents(), sourceRefs: WorkspaceInputRef[] = [];
    checkNames(sourceFiles.map(f => underPrefix(f.path, 'agent')));
    for (const f of sourceFiles) {
      const bytes = Buffer.from(f.content);
      add(sourceTree, underPrefix(f.path, 'agent'), bytes);
      sourceRefs.push({path: f.path, bytes: bytes.length, sha256: hash(bytes)});
    }
    const ordered = (refs: WorkspaceInputRef[]) => [...refs].sort((a, b) => compare(a.path, b.path));
    const marker = Buffer.from(JSON.stringify({version: 1, candidateId, inputs: ordered(inputs), sourceFiles: ordered(sourceRefs)}, null, 2) + '\n');
    await this.inDraft(draftId, true, async dir => {
      if (inputs.length) await objectStore(dir, false, async store => {
        for (const ref of inputs) add(inputTree, underPrefix(ref.path, 'inputs'), await this.verified(store, ref));
      });
      const budget = {remaining: entryLimit * 2};
      await childDir(dir, 'inputs', true, child => project(child, inputTree, budget));
      await childDir(dir, 'agent', true, child => project(child, sourceTree, budget));
      await putFile(dir, 'current.json', marker);
    });
  }
}
