import { useEffect, useRef, useState } from 'react';

export function CopyableValue({ label, alias, value }: { label: string; alias?: string; value: string }) {
  const text = useRef<HTMLElement>(null);
  const [feedback, setFeedback] = useState<'copied' | 'manual'>();
  useEffect(() => {
    if (!feedback) return;
    const timer = window.setTimeout(() => setFeedback(undefined), feedback === 'copied' ? 2500 : 8000);
    return () => window.clearTimeout(timer);
  }, [feedback, value]);

  async function copy() {
    if (navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(value);
        setFeedback('copied');
        return;
      } catch { /* A browser can deny clipboard access even on HTTPS. */ }
    }

    // Intranet HTTP has no Clipboard API. The selected text also supports manual copying.
    const selection = window.getSelection();
    if (selection && text.current) {
      const range = document.createRange();
      range.selectNodeContents(text.current);
      selection.removeAllRanges();
      selection.addRange(range);
      try {
        if (document.execCommand('copy')) {
          selection.removeAllRanges();
          setFeedback('copied');
          return;
        }
      } catch { /* Keep the selection for the browser's Copy action. */ }
    }
    setFeedback('manual');
  }

  return <div className="copy-field">
    <div className="copy-label">{label}{alias && <span lang="en">{alias}</span>}</div>
    <div className="copy-line">
      <code ref={text} dir="ltr">{value}</code>
      <button type="button" className="copy-action" aria-label={'复制' + label} onClick={() => void copy()}>
        {feedback === 'copied' ? '已复制' : '复制'}
      </button>
    </div>
    <span role="status" className={feedback === 'manual' ? 'copy-hint' : 'account-sr-only'}>
      {feedback === 'manual' ? '请选中上方内容，使用系统复制操作。' : feedback === 'copied' ? label + '已复制' : ''}
    </span>
  </div>;
}
