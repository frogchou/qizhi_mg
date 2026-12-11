import MarkdownIt from 'markdown-it';

// Inspect block boundaries and links. Feishu renders the original Markdown, never parser-generated HTML.
const parser = new MarkdownIt({html:true});
parser.validateLink = () => true;
type Token = ReturnType<typeof parser.parse>[number];
type Block = {start:number; tables:number; literal:boolean};

function needsLiteralText(token: Token): boolean {
  if (['html_inline','html_block','image'].includes(token.type)) return true;
  if (token.type === 'link_open' && !/^(?:https?:\/\/|mailto:)/i.test(String(token.attrGet('href') ?? ''))) return true;
  return token.children?.some(needsLiteralText) ?? false;
}

export function markdownElements(source: string) {
  const text = source.replace(/\r\n?/g,'\n');
  const lines = text.split('\n');
  const blocks: Block[] = [];
  for (const token of parser.parse(text,{})) {
    if (token.level === 0 && token.map) blocks.push({start:token.map[0],tables:0,literal:false});
    const block = blocks.at(-1);
    if (!block) continue;
    if (token.type === 'table_open') block.tables++;
    if (needsLiteralText(token)) block.literal = true;
  }

  const segments: Block[] = [];
  for (const block of blocks) {
    // Each rich-text component supports four tables. Keep a table and its native pagination together.
    const literal = block.literal || block.tables > 4;
    const last = segments.at(-1);
    if (last && last.literal === literal && (literal || last.tables + block.tables <= 4)) last.tables += block.tables;
    else segments.push({...block,literal});
  }
  if (!segments.length) return [{tag:'div',text:{tag:'plain_text',content:source}}];
  segments[0].start = 0;
  return segments.map((segment,i) => {
    const content = lines.slice(segment.start,segments[i+1]?.start).join('\n').replace(/^\n+|\n+$/g,'');
    return segment.literal ? {tag:'div',text:{tag:'plain_text',content}} : {tag:'markdown',content};
  });
}
