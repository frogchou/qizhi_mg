import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type { Artifact } from './sdk.js';

export const hash = (value: string|Buffer) => createHash('sha256').update(value).digest('hex');
export const json = (value:unknown) => JSON.stringify(value,null,2) + '\n';
export const fileBudget = 12 * 1024 * 1024;
export const artifactBudget = 3 * 1024 * 1024;
export const checkpointBudget = 768 * 1024;

export async function canonicalDirectory(path:string) {
  const absolute = resolve(path);
  if (!(await lstat(absolute)).isDirectory() || relative(absolute,await realpath(absolute))) throw new Error('目录无效或经过未获准的文件链接。');
  return absolute;
}
export function localPath(path:string) {
  if (!path || path.length>2_000 || isAbsolute(path) || /[:\x00-\x1f]/.test(path)) throw new Error('文件路径无效。');
  const parts = path.split(/[\\/]/);
  if (parts.some(p=>!p || p==='.' || p==='..')) throw new Error('文件路径超出允许范围。');
  return parts.join('/');
}
export function fileName(name:string) {
  if (typeof name!=='string' || !name.trim() || name.length>180 || /^[. ]|[. ]$|[<>:"/\\|?*\x00-\x1f]/.test(name)
    || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:[.]|$)/i.test(name)) throw new Error('制品或样例文件名无效。');
  return name;
}
/** Read exactly the verified regular-file bytes. No device, hard link, parent link or growth is accepted. */
export async function readRegular(root:string, name:string, limit:number):Promise<Buffer> {
  const path = join(root,localPath(name));
  const meta = await lstat(path);
  if (!meta.isFile() || meta.nlink!==1 || meta.size>limit || relative(path,await realpath(path))) throw new Error('授权文件大小、类型或路径不匹配。');
  const handle = await open(path,constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.nlink!==1 || opened.dev!==meta.dev || opened.ino!==meta.ino || opened.size!==meta.size) throw new Error('读取期间授权文件已变更。');
    const bytes = Buffer.alloc(opened.size);
    let offset = 0;
    while (offset<bytes.length) {
      const {bytesRead} = await handle.read(bytes,offset,bytes.length-offset,offset);
      if (!bytesRead) throw new Error('读取期间授权文件被截断。');
      offset += bytesRead;
    }
    if ((await handle.stat()).size!==bytes.length || relative(path,await realpath(path))) throw new Error('读取期间授权文件已变更。');
    return bytes;
  } finally { await handle.close(); }
}
export function contentBytes(file:Artifact) {
  if (file.encoding === 'base64') {
    const bytes = Buffer.from(file.content,'base64');
    if (bytes.toString('base64')!==file.content) throw new Error('制品包含无效的 Base64 内容。');
    return bytes;
  }
  return Buffer.from(file.content,'utf8');
}
export function encoded(bytes:Buffer):{content:string;encoding:'utf8'|'base64'} {
  try {
    const value = new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes);
    if (!value.includes('\0')) return {content:value,encoding:'utf8'};
  } catch { /* Binary inputs use lossless base64. */ }
  return {content:bytes.toString('base64'),encoding:'base64'};
}
/** Create each platform-owned directory component after ruling out links. */
export async function ensureDirectory(root:string,directory:string) {
  let dir = root;
  for (const part of localPath(directory).split('/')) {
    dir=join(dir,part);
    await mkdir(dir,{mode:0o700}).catch((error:NodeJS.ErrnoException)=>{if(error.code!=='EEXIST') throw error;});
    await canonicalDirectory(dir);
  }
  return dir;
}
/** All callers supply a platform-owned directory and a checked single filename. */
export async function atomicWrite(root:string,directory:string,name:string,bytes:string|Buffer) {
  const dir=await ensureDirectory(root,directory);
  const dest = join(dir,fileName(name));
  const tmp = join(dirname(dest),'.assembly-'+randomUUID()+'.tmp');
  try {
    await writeFile(tmp,bytes,{flag:'wx',mode:0o600});
    await rename(tmp,dest);
  } finally { await rm(tmp,{force:true}); }
  return directory+'/'+name;
}
export function boundedJson(value:unknown,limit:number,label:string) {
  const bytes = JSON.stringify(value);
  if (typeof bytes!=='string' || Buffer.byteLength(bytes)>limit) throw new Error(label+' 超过当前运行上限。');
  return bytes;
}
