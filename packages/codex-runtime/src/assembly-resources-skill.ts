import { createHash } from 'node:crypto';

export type UploadedSkillFile = { path:string; contentBase64:string };
export type LockedSkillFile = UploadedSkillFile & { sha256:string };
export type StoredSkillFile = Pick<LockedSkillFile,'path'|'sha256'>;
export const maxSkillFiles = 16;
export const maxSkillFileBytes = 256 * 1024;
export const maxSkillBase64Length = 4 * Math.ceil(maxSkillFileBytes / 3);
export const skillLimit = 48 * 1024;
const sha = (bytes:Buffer) => createHash('sha256').update(bytes).digest('hex');

export class InvalidSkillBundle extends Error {}
function invalid(message:string):never { throw new InvalidSkillBundle(message); }

function pathKey(path:string) {
  if (typeof path!=='string' || !path || path.length>512 || Buffer.from(path).toString('utf8')!==path ||
      /[<>:"\\|?*\x00-\x1f\x7f]/.test(path)) invalid('附件需要有效的相对路径。');
  const segments=path.split('/');
  for (const segment of segments) {
    if (!segment || Buffer.byteLength(segment)>255 || segment==='.' || segment==='..' || /[. ]$/.test(segment) ||
        /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(segment))
      invalid('附件路径包含保留名称、空目录或越界路径。');
  }
  return path.normalize('NFC').toLowerCase();
}

/** A snapshot covers the exact relative paths and bytes. The old Markdown-only digest remains valid. */
export function prepareSkillBundle(content:string,uploads:readonly (UploadedSkillFile & {sha256?:string})[] = []) {
  if (typeof content!=='string' || !content.trim() || content.includes('\0')) invalid('技能正文需要非空的 UTF-8 Markdown。');
  const body=Buffer.from(content);
  if (body.length>skillLimit || body.toString('utf8')!==content) invalid('技能正文必须是 UTF-8，最多 48 KiB。');
  if (!Array.isArray(uploads) || uploads.length>maxSkillFiles) invalid('每个 Skill 最多包含 16 个随包文件。');
  const names=new Set(['skill.md']);
  const directories=new Map<string,string>();
  const entries:{file:LockedSkillFile;bytes:Buffer}[]=[];
  let total=0;
  for (const upload of uploads) {
    if (!upload || typeof upload!=='object' || Object.keys(upload).some(k=>!['path','contentBase64','sha256'].includes(k)))
      invalid('附件仅能包含普通文件的路径和内容。');
    const key=pathKey(upload.path);
    if (names.has(key) || directories.has(key)) invalid('附件路径重复或与目录、正文冲突。');
    const parts=upload.path.split('/');
    for (let depth=1;depth<parts.length;depth++) {
      const directory=parts.slice(0,depth).join('/'), canonical=directory.normalize('NFC').toLowerCase();
      if (names.has(canonical) || directories.has(canonical) && directories.get(canonical)!==directory)
        invalid('附件目录命名冲突。');
      directories.set(canonical,directory);
    }
    names.add(key);
    if (typeof upload.contentBase64!=='string' || upload.contentBase64.length>maxSkillBase64Length)
      invalid('附件需要标准 Base64，随包文件合计最多 256 KiB。');
    const bytes=Buffer.from(upload.contentBase64,'base64');
    if (bytes.toString('base64')!==upload.contentBase64) invalid('附件包含无效的 Base64。');
    total+=bytes.length;
    if (total>maxSkillFileBytes) invalid('随包文件合计最多 256 KiB。');
    const sha256=sha(bytes);
    if (upload.sha256!==undefined && upload.sha256!==sha256) invalid('附件内容与登记摘要不符。');
    entries.push({file:{path:upload.path,sha256,contentBase64:upload.contentBase64},bytes});
  }
  entries.sort((a,b)=>Buffer.compare(Buffer.from(a.file.path),Buffer.from(b.file.path)));
  const bodyDigest=sha(body);
  let digest=bodyDigest;
  if (entries.length) {
    const hash=createHash('sha256').update('mg-assembly-skill-v1\0');
    const frame=(path:string,bytes:Buffer)=>hash.update(JSON.stringify([path,bytes.length])+'\0').update(bytes);
    frame('SKILL.md',body);
    for (const {file,bytes} of entries) frame(file.path,bytes);
    digest=hash.digest('hex');
  }
  return {digest,bodyDigest,files:entries.map(entry=>entry.file)};
}

export function skillBundleDigest(content:string, files:readonly LockedSkillFile[] = []):string {
  if (!Array.isArray(files) || files.some(file=>!file || typeof file.sha256!=='string')) invalid('附件缺少封存摘要。');
  return prepareSkillBundle(content,files).digest;
}
