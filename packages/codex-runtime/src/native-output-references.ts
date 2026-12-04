import { join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { object } from './native-task-types.js';

/** Keep links to collected files usable after this attempt's material directory is removed. */
export function portableOutputReferences(text: string, work: string, names: string[]): string {
  if (!names.length) return text;
  const key = (path:string) => sep === '\\' ? path.replace(/\\/g,'/').replace(/^\/(?=[a-z]:\/)/i,'').toLowerCase() : path;
  const known = new Map(names.map(name => [key(join(work,'outputs',name)), 'outputs/'+name]));
  const portable = (value:string) => {
    let path = value.replace(/^sandbox:/,'');
    if (path.startsWith('file:')) {
      try { path=fileURLToPath(path); } catch { return; }
    }
    const exact = known.get(key(path));
    if (exact) return exact;
    try { return known.get(key(decodeURIComponent(path))); } catch { return; }
  };
  // Destinations can be angle-bracketed or contain balanced parentheses in the filename.
  const links = (value:string) => value.replace(/\]\((?:<([^<>\r\n]+)>|((?:[^()\r\n]|\([^()\r\n]*\))+))\)/gu,
    (match,bracketed:string|undefined,bare:string) => {
      const name = portable(bracketed ?? bare.trim());
      if (!name) return match;
      const href=name.split('/').map(part=>encodeURIComponent(part).replace(/\(/g,'%28').replace(/\)/g,'%29')).join('/');
      return ']('+href+')';
    });

  let data:unknown;
  try { data=JSON.parse(text); } catch { return links(text); }
  if (!object(data)) return text;
  let changed = false;
  function nameReference(value:unknown):unknown {
    if (typeof value === 'string') {
      const name=portable(value);
      if (name) { changed=true; return name; }
    } else if (object(value)) {
      if (typeof value.name === 'string') value.name=nameReference(value.name);
      if (value.name === undefined && typeof value.ref === 'string') {
        const name=portable(value.ref);
        if (name) { delete value.ref; value.name=name; changed=true; }
      }
    }
    return value;
  }
  function declaration(value:unknown) {
    if (object(value)) {
      for (const field of ['inspection','derivedFrom']) if (value[field] !== undefined) value[field]=nameReference(value[field]);
    }
    return nameReference(value);
  }
  if (Array.isArray(data.deliverables)) data.deliverables = data.deliverables.map(declaration);
  if (object(data.image)) declaration(data.image);
  if (typeof data.review === 'string') {
    const review = links(data.review);
    if (review !== data.review) { data.review=review; changed=true; }
  }
  return changed ? JSON.stringify(data) : text;
}
