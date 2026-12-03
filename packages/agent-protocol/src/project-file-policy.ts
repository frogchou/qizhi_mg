export const privateName = /^(?:\.env(?:\..+)?|env|.+\.env|\.(?:envrc|npmrc|pypirc|netrc|git-credentials|gitconfig|bash_history|zsh_history|python_history)|_netrc|id_(?:rsa|dsa|ecdsa|ed25519|xmss)(?:\..+)?|known_hosts(?:\.old)?|authorized_keys|kubeconfig|(?:auth|credentials?|secrets?|passwords?|tokens?|api[-_]?keys?|service[-_]?account)(?:\.(?:json|ya?ml|toml|ini|conf|cfg|txt|csv|tsv|properties))?)$|\.(?:pem|key|p12|pfx|pkcs12|jks|kdbx?|keytab|gpg|tfstate)$/i;

const privateDirs = new Set(['.ssh', '.aws', '.gnupg', '.azure', '.kube', '.docker', '.password-store', '.env', '.secrets', 'secrets', 'private-keys']);
const envTemplate = /^\.env(?:\.[^.]+)*\.(?:example|sample|template|dist)$/i;

export function privateProjectPath(path: string, directory=false): boolean {
  const parts=path.toLowerCase().split('/');
  const dirs=directory?parts:parts.slice(0,-1), leaf=parts.at(-1)!;
  return dirs.some(part=>privateDirs.has(part)) || (!directory && privateName.test(leaf) && !envTemplate.test(leaf));
}

function placeholder(value: string): boolean {
  if (!value || /^(?:\$\{[\w.]+\}|\$[\w.]+|%[\w.]+%|\{\{[\w. -]+\}\}|\$\{\{[\w. -]+\}\}|<[^<>]+>|\*+|x{3,}|change[-_]?me|replace[-_]?me|your[-_][\w-]+|example|placeholder|dummy|redacted)$/i.test(value)) return true;
  const substitution = /^\$\{[\w.]+:[-=]([^{}]*)\}$/.exec(value);
  return !!substitution && placeholder(substitution[1]);
}
export function containsCredential(path: string, content: string) {
  if (/-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{24,}|sk-(?:proj-)?[A-Za-z0-9_-]{20,})\b/i.test(content)) return true;
  for (const match of content.matchAll(/\b[a-z][\w+.-]{0,23}:\/\/[^/:@\s]+:([^/@\s]+)@/gi)) if (!placeholder(match[1])) return true;
  for (const match of content.matchAll(/\bauthorization["']?[ \t]*[:=][ \t]*["']?(?:bearer|basic)[ \t]+(\$?\{\{[^}]*\}\}|<[^<>]+>|[^\s,"'`;]+)/gi)) if (!placeholder(match[1])) return true;
  const assignments = /(^|[^\w.-])["']?[\w.-]*(?:api[_-]?key|access[_-]?key(?:[_-]?id)?|private[_-]?key|secret(?:[_-]?key)?|password|passwd|pwd|token)["']?[ \t]*[:=][ \t]*/gim;
  for (const match of content.matchAll(assignments)) {
    const start = match.index + match[0].length, rest = content.slice(start, start + 1024).split(/[\r\n]/, 1)[0];
    if (match[1] === '{' && content[match.index - 1] === '$') {
      const fallback = /^[-=]([^}]*)\}/.exec(rest);
      if (fallback && !placeholder(fallback[1])) return true;
      continue;
    }
    if (rest.startsWith('[') || rest.startsWith('{') && !rest.startsWith('{{')) continue;
    const quoted = /^["'`]/.test(rest);
    const value = quoted ? rest.slice(1).split(rest[0], 1)[0].trim() : (/^(\$\{\{[^}]*\}\}|\{\{[^}]*\}\}|\$\{[^}]*\}|<[^<>]+>|[^\s,;#}\]]+)/.exec(rest)?.[1] ?? '');
    if (placeholder(value)) continue;
    if (!quoted && (/^(?:process\.env(?:\.|\[)|os\.(?:getenv|environ)|env(?:\.|\[|\()|getenv\(|await\b)/.test(value) ||
      /^(?:string|str|undefined|null|true|false|unknown)$/.test(value) ||
      /\.(?:[cm]?[jt]sx?|py|rb|go|rs)$/i.test(path) && /^[a-z_$][\w$]*(?:\.|\[|\(|$)/i.test(value))) continue;
    return true;
  }
  return false;
}
