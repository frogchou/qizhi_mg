const entities: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeHtml = (text: string) => text.replace(/[&<>"']/g, char => entities[char]);

/** The renderer generates a closed set of tags. Article text can never supply HTML or URL attributes. */
function inline(text: string): string {
  const tokens = /`([^`\n]+)`|\*\*([^*\n]+)\*\*|__([^_\n]+)__|!?\[([^\[\]\n]*)\]\(([^()\s]*)\)|\*([^*\n]+)\*/g;
  let html = '';
  let offset = 0;
  for (const match of text.matchAll(tokens)) {
    html += escapeHtml(text.slice(offset, match.index));
    if (match[1] !== undefined) html += '<code>' + escapeHtml(match[1]) + '</code>';
    else if (match[2] !== undefined || match[3] !== undefined) html += '<strong>' + escapeHtml(match[2] ?? match[3]) + '</strong>';
    else if (match[4] !== undefined) html += escapeHtml(match[4]) + (match[5] ? '（' + escapeHtml(match[5]) + '）' : '');
    else html += '<em>' + escapeHtml(match[6]) + '</em>';
    offset = match.index + match[0].length;
  }
  return html + escapeHtml(text.slice(offset));
}

function blocks(text: string, title: string): string {
  const lines = text.split('\n');
  const html: string[] = [];
  let paragraph: string[] = [];
  const flushParagraph = () => {
    if (paragraph.length) html.push('<p>' + inline(paragraph.join('\n')) + '</p>');
    paragraph = [];
  };
  const listItem = /^\s*(?:(\d+)[.)]|[-+*])\s+(.*)$/;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) { flushParagraph(); continue; }
    const heading = line.match(/^ {0,3}(#{1,6})\s+(.+)$/);
    const fence = line.match(/^ {0,3}(`{3,}|~{3,})/);
    const item = line.match(listItem);
    if (heading) {
      flushParagraph();
      if (!html.length && heading[1] === '#' && heading[2].trim() === title) continue;
      const level = Math.max(2, heading[1].length);
      html.push('<h' + level + '>' + inline(heading[2]) + '</h' + level + '>');
    } else if (fence) {
      flushParagraph();
      const code: string[] = [];
      while (++i < lines.length) {
        const marker = lines[i].trim();
        if (marker.startsWith(fence[1]) && /^(?:`+|~+)$/.test(marker)) break;
        code.push(lines[i]);
      }
      html.push('<pre><code>' + escapeHtml(code.join('\n')) + '</code></pre>');
    } else if (item) {
      flushParagraph();
      const tag = item[1] ? 'ol' : 'ul';
      const items = ['<li>' + inline(item[2]) + '</li>'];
      while (i + 1 < lines.length) {
        const next = lines[i + 1].match(listItem);
        if (!next || Boolean(next[1]) !== Boolean(item[1])) break;
        items.push('<li>' + inline(next[2]) + '</li>');
        i++;
      }
      html.push('<' + tag + '>' + items.join('') + '</' + tag + '>');
    } else if (/^ {0,3}>/.test(line)) {
      flushParagraph();
      html.push('<blockquote>' + inline(line.replace(/^ {0,3}> ?/, '')) + '</blockquote>');
    } else {
      paragraph.push(line);
    }
  }
  flushParagraph();
  return html.join('\n');
}

const styles = `
:root { color-scheme: light; font: 17px/1.75 system-ui, sans-serif; color: #202c29; background: #f4f5f1; }
body { margin: 0; }
main { box-sizing: border-box; width: min(100%, 50rem); margin: 2rem auto; padding: clamp(1.25rem, 5vw, 3.5rem); background: white; }
header { border-bottom: 1px solid #d0d9d3; padding-bottom: 1rem; margin-bottom: 1.5rem; }
header p { color: #385b50; margin: 0.35rem 0; font-size: 0.9rem; }
h1, h2, h3, h4, h5, h6 { line-height: 1.35; margin: 1.25em 0 0.45em; overflow-wrap: anywhere; }
h1 { margin-top: 0.3em; }
p, li, blockquote, footer { overflow-wrap: anywhere; }
blockquote { margin: 1em 0; padding-left: 1em; border-left: 3px solid #a8bdb1; }
pre { white-space: pre-wrap; overflow-wrap: anywhere; background: #f2f5f3; padding: 1rem; }
article + article, footer { border-top: 1px solid #d0d9d3; margin-top: 2rem; padding-top: 1rem; }
footer { color: #52645d; font-size: 0.8rem; }
@media print { :root { background: white; } main { margin: 0 auto; } }
`;

export function renderPreview(title: string, destination: string, receiptId: string, documents: string[]): string {
  return `<!doctype html>
<html lang="zh-CN"><head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>模拟发布（SIMULATED） · ${escapeHtml(title)}</title>
<style>${styles}</style>
</head><body><main>
<header><p><strong>模拟发布 · SIMULATED</strong></p><h1>${escapeHtml(title)}</h1>
<p>模拟目的地　${escapeHtml(destination)} · 仅供本地预览</p></header>
${documents.map((document, i) => '<article>' + blocks(document, i === 0 ? title : '') + '</article>').join('\n')}
<footer>模拟回执（SIMULATED）　${escapeHtml(receiptId)}</footer>
</main></body></html>\n`;
}
