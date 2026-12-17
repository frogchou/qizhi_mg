// A citation is only a lookup hint. The control plane must verify the actual sent notice.
export type ReviewQuote = {taskId:string; revision:number};

// CID images can come from an automatic signature. An attached document is never a bare approval.
export function isApproval(text:string,files:{inline?:boolean;contentType:string}[]):boolean {
  return /^通过[。.!！]?$/.test(text.trim()) && files.every(f=>f.inline && /^image\//i.test(f.contentType));
}

export function isReviewReply(text:string):boolean {
  const first=text.trim().split(/\r?\n/,1)[0].trim();
  return /^通过[。.!！]?$/.test(first) || /^要求修改(?:$|[\s：:，,。])/.test(first);
}

export function isReviewQuote(value:unknown):value is ReviewQuote {
  const quote=value as ReviewQuote | null;
  return typeof quote?.taskId==='string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(quote.taskId)
    && Number.isSafeInteger(quote.revision) && quote.revision>=0;
}

const mobileSignature = /^(?:sent from my (?:iphone|ipad|android(?: device)?)|发自我的\s*(?:iphone|ipad|安卓手机)|从我的\s*(?:iphone|ipad)\s*发送|发自网易邮箱大师|(?:get|获取)\s*outlook\s+for\s+(?:ios|android)(?:\s*[\[<]https?:\/\/[^\s]+[\]>])?)[.。!！]?$/i;

function reviewHeading(line:string): ReviewQuote | undefined {
  const match = /^工单\s+([\da-f-]{36})\s*[（(]\s*第\s*(\d{1,10})\s*版\s*[）)]\s*已完成制作[，,]\s*请审阅[。.]/i.exec(line);
  if (!match) return;
  const quote = {taskId:match[1].toLowerCase(), revision:Number(match[2])};
  if (isReviewQuote(quote)) return quote;
}

function startsHistory(line:string):boolean {
  return !!reviewHeading(line) || line==='有一封使用你邮箱地址的需求需要确认。' ||
    /^工单 [\da-f-]{36}（第 \d{1,10} 版）的「验收通过」需要确认发件人身份。$/i.test(line);
}

export function quotedReview(text:string): ReviewQuote | undefined {
  let found: ReviewQuote | undefined;
  for (const line of text.split(/\r?\n/)) {
    const quote = reviewHeading(line.replace(/^[\s>]+/, ''));
    if (!quote) continue;
    if (found && (quote.taskId!==found.taskId || quote.revision!==found.revision)) return;
    found = quote;
  }
  return found;
}

const fromHeader = /^(?:From|发件人|寄件者)\s*[：:]/i;
export function stripHistory(text:string):string {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const review = isReviewReply(text);
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (/^--[ \u00a0]$/.test(lines[i]) || (line.length < 512 && mobileSignature.test(line))) break;
    if (/^>/.test(line)) continue;
    // Some clients paste the original notification verbatim, without a quote prefix.
    if (review && startsHistory(line)) break;
    if (line.length < 2048 && /(?:wrote|写道)\s*[：:]$/i.test(line)) {
      const next = lines.slice(i + 1, i + 5).find(item=>item.trim())?.trim() || '';
      if ((review && startsHistory(next)) || (/^(?:On .+ wrote:|在.+写道[：:]|.+于.+写道[：:])$/i.test(line) && /^>/.test(next))) continue;
    }
    const labelledHistory = /^[-_]{2,}\s*(?:original message|原始邮件|邮件原文|原邮件)\s*[-_]{2,}$/i.test(line);
    const startsHeaders = fromHeader.test(line);
    if (labelledHistory || /^[-_]{4,}$/.test(line) || (review && startsHeaders)) {
      const start = startsHeaders ? i : i + 1;
      const headers = lines.slice(start, start + 10).map(next => next.trim()).filter(Boolean);
      if (review && !startsHeaders && startsHistory(headers[0] ?? '')) break;
      if (labelledHistory && headers.filter(next => /^(?:From|Sent|To|Subject|发件人|发送时间|收件人|主题)\s*[：:]/i.test(next)).length >= 2) break;
      if (fromHeader.test(headers[0] ?? '') &&
          headers.some(next => /^(?:Sent|Date|发送时间|时间|日期|傳送時間|寄件日期)\s*[：:]/i.test(next)) &&
          headers.some(next => /^(?:To|Subject|收件人|收件者|主题|主旨)\s*[：:]/i.test(next))) break;
    }
    kept.push(lines[i]);
  }
  return kept.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}
