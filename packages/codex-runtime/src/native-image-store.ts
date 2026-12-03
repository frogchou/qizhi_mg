import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readdir, realpath, rename, rm } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { AssemblyPlatformLimitError, checkImageBytes, ImageBudgetConfigurationError, nativeSourceByteLimit } from './image-limits.js';
import { pngDimensions } from './png.js';

export const nativeImageByteLimit = nativeSourceByteLimit;
export const sha256 = (bytes:Buffer|string) => createHash('sha256').update(bytes).digest('hex');
export type NativeImageResult = {png:Buffer;threadId:string;turnId:string;itemId:string};
export class ImageFault extends Error {}
export class NativeImageSessionError extends Error {
  public constructor(message:string, public readonly retrySafe:boolean) { super(message); this.name='NativeImageSessionError'; }
}

export function safeId(value:unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,159}$/.test(value) && !/^(?:sk-|eyJ)/i.test(value);
}
export const samePath = (a:string,b:string) => relative(a,b)==='';
const missing = (error:unknown) => (error as NodeJS.ErrnoException)?.code === 'ENOENT';
const pendingMessage = '此请求已提交，尚无可验证的完成回执。为避免重复计费，请核对原请求。';
// A newly written Linux inode can carry the previous clock tick. The directory is checked empty before turn/start.
const mtimeResolutionMs=1000;

async function directory(path:string) {
  if (!(await lstat(path)).isDirectory() || !samePath(path,await realpath(path))) throw new ImageFault('原生图片任务目录无效或经过文件链接。');
  return path;
}
/** Only the host may supply the invocation directory. Child model work is confined to a fresh subdirectory. */
export async function invocationRoot(workspacePath:string):Promise<string> {
  if(typeof workspacePath!=='string' || !isAbsolute(workspacePath)) throw new ImageFault('图片任务需要绝对工作目录。');
  const path = resolve(workspacePath);
  try { return await directory(path); } catch (error) { if (!missing(error)) throw error; }
  const parent=dirname(path);
  if(parent===path) throw new ImageFault('图片任务的父目录不可用。');
  await invocationRoot(parent);
  await mkdir(path,{mode:0o700}).catch((error:NodeJS.ErrnoException)=>{if(error.code!=='EEXIST') throw error;});
  return directory(path);
}
export async function withImageWorkspace<T>(root:string, work:(cwd:string)=>Promise<T>):Promise<T> {
  const cwd = await mkdtemp(join(root,'.native-image-work-'));
  try { return await work(await directory(cwd)); }
  finally {
    // This directory was created exclusively above. Never clean the host's invocation root or the Codex image store.
    if (samePath(dirname(cwd),root) && basename(cwd).startsWith('.native-image-work-')) {
      await directory(cwd).then(()=>rm(cwd,{recursive:true,force:true,maxRetries:3})).catch(()=>undefined);
    }
  }
}

async function readRegular(path:string, limit:number, source?:{earliest?:number}):Promise<Buffer> {
  const invalid = () => new ImageFault('原生图片文件的路径、时间、大小或类型不符。');
  const meta=await lstat(path);
  if(!meta.isFile() || meta.nlink!==1 || meta.size<1 || !samePath(path,await realpath(path))
    || (source?.earliest!==undefined && meta.mtimeMs+mtimeResolutionMs<source.earliest)) throw invalid();
  if(source)checkImageBytes(meta.size,'source');
  if(meta.size>limit)throw invalid();
  const file=await open(path,constants.O_RDONLY|(constants.O_NOFOLLOW??0)|(constants.O_NONBLOCK??0));
  try {
    const unchanged=(stat:typeof meta) => stat.isFile() && stat.nlink===1 && stat.ino===meta.ino && stat.dev===meta.dev &&
      stat.size===meta.size && stat.mtimeMs===meta.mtimeMs && stat.ctimeMs===meta.ctimeMs;
    if(!unchanged(await file.stat())) throw invalid();
    const bytes=Buffer.alloc(meta.size);
    let offset=0;
    while(offset<bytes.length) {
      const {bytesRead}=await file.read(bytes,offset,bytes.length-offset,offset);
      if(!bytesRead) throw invalid();
      offset+=bytesRead;
    }
    if(!unchanged(await file.stat()) || !unchanged(await lstat(path)) || !samePath(path,await realpath(path))) throw invalid();
    return bytes;
  } finally { await file.close(); }
}

function verifiedPng(png:Buffer) {
  try { pngDimensions(png,'source'); }
  catch(error) {
    if(error instanceof AssemblyPlatformLimitError||error instanceof ImageBudgetConfigurationError)throw error;
    throw new ImageFault('原生工具保存的文件未通过 PNG 解码。');
  }
  return png;
}
export async function verifyEmptyImageRoots(cwd:string,home:string,threadId:string) {
  const store=join(home,'generated_images');
  try { await directory(store); } catch(e) { if(!missing(e)) throw e; }
  const generated=join(store,threadId);
  for(const root of [cwd,generated]) {
    try {
      await directory(root);
      if ((await readdir(root)).length) throw new ImageFault('图片目录已有文件，无法确认本次生成的来源。');
    } catch(e) { if(root===cwd || !missing(e)) throw e; }
  }
}
export async function readNativePng(cwd:string,home:string,threadId:string,savedPath:string,startedAt:number) {
  if (typeof savedPath!=='string' || savedPath.length>4096 || /[\x00-\x1f]/.test(savedPath) ||
    savedPath.split(/[\\/]/).includes('..') || /:/.test(savedPath.replace(/^[A-Za-z]:[\\/]/,''))) throw new ImageFault('原生图片保存路径无效。');
  const path=resolve(cwd,savedPath);
  const inside=relative(cwd,path);
  const inWorkspace=!!inside && inside!=='..' && !inside.startsWith('..'+sep) && !isAbsolute(inside);
  if ((!inWorkspace && !samePath(dirname(path),join(home,'generated_images',threadId))) || extname(path).toLowerCase()!=='.png') {
    throw new ImageFault('原生图片保存路径不属于本次会话。');
  }
  return verifiedPng(await readRegular(path,nativeImageByteLimit,{earliest:startedAt}));
}

const claimName='.native-image-submitted.json', resultName='.native-image-receipt.json', pngName='.native-image-verified.png';
async function syncDirectory(root:string) {
  if(process.platform==='win32') return;
  const handle=await open(root,constants.O_RDONLY|(constants.O_DIRECTORY??0));
  try { await handle.sync(); } finally { await handle.close(); }
}
async function writeExclusive(path:string,data:Buffer|string) {
  const file=await open(path,'wx',0o600);
  try { await file.writeFile(data); await file.sync(); } finally { await file.close(); }
}
async function writeAtomic(root:string,name:string,bytes:Buffer|string) {
  const temp=join(root,'.native-image-'+randomUUID()+'.tmp');
  try { await writeExclusive(temp,bytes); await rename(temp,join(root,name)); }
  finally { await rm(temp,{force:true}); }
}
/** This exclusive, durable claim precedes the first byte of the potentially billable RPC. It is never released. */
export async function claimTurn(root:string,promptSha256:string,threadId:string) {
  try { await writeExclusive(join(root,claimName),JSON.stringify({version:1,promptSha256,threadId})); }
  catch(e) {
    if((e as NodeJS.ErrnoException).code==='EEXIST') throw new NativeImageSessionError(pendingMessage,false);
    throw e;
  }
  await syncDirectory(root);
}
export async function recordTurn(root:string,promptSha256:string,threadId:string,turnId:string) {
  await writeAtomic(root,claimName,JSON.stringify({version:1,promptSha256,threadId,turnId}));
  await syncDirectory(root);
}
async function readRecord(root:string,name:string) {
  let bytes:Buffer;
  try { bytes=await readRegular(join(root,name),2048); }
  catch(e) { if(missing(e)) return undefined; throw e; }
  return JSON.parse(bytes.toString('utf8')) as Record<string,unknown>;
}
export async function previousResult(root:string,digest:string):Promise<NativeImageResult|undefined> {
  try {
    const claim=await readRecord(root,claimName);
    const receipt=await readRecord(root,resultName);
    if(claim===undefined && receipt===undefined) {
      try { await lstat(join(root,pngName)); }
      catch(e) { if(missing(e)) return undefined; throw e; }
      throw new Error();
    }
    if(claim?.version!==1 || claim.promptSha256!==digest || !safeId(claim.threadId)) {
      throw new NativeImageSessionError('本任务目录的原生图片请求记录与当前输入不符。',false);
    }
    if(receipt===undefined) throw new NativeImageSessionError(pendingMessage,false);
    const {threadId,turnId,itemId}=receipt;
    if(receipt.version!==1 || receipt.promptSha256!==digest || threadId!==claim.threadId || turnId!==claim.turnId ||
      !safeId(threadId) || !safeId(turnId) || !safeId(itemId)) throw new Error();
    const png=await readRegular(join(root,pngName),nativeImageByteLimit,{});
    if(png.length!==receipt.bytes || sha256(png)!==receipt.sha256) throw new Error();
    return {threadId,turnId,itemId,png:verifiedPng(png)};
  } catch(e) {
    if(e instanceof NativeImageSessionError) throw e;
    if(e instanceof AssemblyPlatformLimitError)throw e.wrap(new NativeImageSessionError(e.message,false));
    if(e instanceof ImageBudgetConfigurationError)throw new NativeImageSessionError(e.message,false);
    throw new NativeImageSessionError('原生图片回执或缓存文件损坏，无法安全重发。',false);
  }
}
export async function persistResult(root:string,promptSha256:string,result:NativeImageResult) {
  const {png,threadId,turnId,itemId}=result;
  await writeAtomic(root,pngName,png);
  await writeAtomic(root,resultName,JSON.stringify({version:1,promptSha256,threadId,turnId,itemId,bytes:png.length,sha256:sha256(png)}));
  await syncDirectory(root);
}
