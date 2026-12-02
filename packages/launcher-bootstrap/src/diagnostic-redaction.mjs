const removed = '[REDACTED]';
const secretKey = '(?:[a-z0-9_-]{0,64}(?:password|passwd|passphrase|token|secret|private[_-]?key|preshared[_-]?key|cookie|authorization|credential|api[_-]?key)[a-z0-9_-]{0,64}|PGPASSWORD|PrivateKey|PresharedKey)';
const assignment = new RegExp(`(["']?${secretKey}["']?\\s*[:=]\\s*)(?:"(?:\\\\.|[^"\\\\])*(?:"|$)|'(?:\\\\.|[^'\\\\])*(?:'|$)|[^\\s,;&}]+)`, 'gi');
const sensitiveBlock = new RegExp(`(?:["']?(?:${secretKey}|env|environment|config|configuration|request|req|body|headers|jwks)["']?\\s*[:=]?\\s*(?:\\{|\\[(?!REDACTED\\])))`, 'i');

/** Filter public diagnostics only; never read a secret file to construct a filter. */
export function redactDiagnosticText(value, maxLength = 65536) {
  if (typeof value !== 'string') return '';
  const limit = Number.isInteger(maxLength) ? Math.max(0, Math.min(maxLength, 524288)) : 65536;
  // Work on bounded input. An incomplete secret at the boundary remains redacted.
  let text = value.slice(0, 524288).replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
  text = text.replace(/-----BEGIN [^-\r\n]+-----[\s\S]*?(?:-----END [^-\r\n]+-----|$)/g, removed)
    .replace(/^[\s\S]*?-----END [^-\r\n]+-----/g, removed)
    .replace(/<(key|tls-auth|tls-crypt|secret)>[\s\S]*?(?:<\/\1>|$)/gi, removed);
  // Config/request/environment dumps have no place in an exported log. A
  // multiline dump consumes the remainder of this bounded chunk conservatively.
  const output = [];
  for (const line of text.split(/\r?\n/)) {
    if (sensitiveBlock.test(line)) {
      output.push('[REDACTED structured data]');
      if (!/[\]}]\s*[,;]?\s*$/.test(line)) break;
    } else output.push(line);
  }
  text = output.join('\n')
    .replace(/^.*\b(?:authorization|proxy-authorization|cookie|set-cookie)\s*:\s*.*$/gim, '[REDACTED header]')
    .replace(/(?:Bearer|Basic)\s+[A-Za-z0-9+/_=.%~-]+/gi, match => `${match.split(/\s/)[0]} ${removed}`)
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s<>"']+/gi, value => {
      try {
        const url = new URL(value);
        if (url.username || url.password) { url.username = 'REDACTED'; url.password = ''; }
        for (const key of new Set(url.searchParams.keys())) url.searchParams.set(key, 'REDACTED');
        if (url.hash) url.hash = 'REDACTED';
        return url.toString();
      } catch { return '[REDACTED URL]'; }
    })
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, removed)
    .replace(assignment, `$1${removed}`)
    .replace(/((?:--(?:password|passwd|token|secret|private-key)|-pw|\bPASSWORD)\s+)(?:"[^"]*(?:"|$)|'[^']*(?:'|$)|\S+)/gi, `$1${removed}`)
    .replace(/\b[A-Za-z0-9+/_=-]{40,}\b/g, removed)
    .replace(/^\s*[A-Za-z0-9+/]{32,}={0,2}\s*$/gm, removed);
  return text.slice(0, limit);
}

export function sanitizeDiagnosticDetails(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const safe = (item, check = false) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const fields = {};
    for (const key of ['code', 'message', 'stage']) if (typeof item[key] === 'string') fields[key] = redactDiagnosticText(item[key], key === 'message' ? 2048 : 120);
    if (typeof item.at === 'string' && Number.isFinite(Date.parse(item.at))) fields.at = new Date(item.at).toISOString();
    if (check && ['passed', 'failed', 'blocked', 'warning', 'unknown', 'unavailable', 'info', 'error'].includes(item.status)) fields.status = item.status;
    return fields.code || fields.message ? fields : null;
  };
  const result = safe(value) ?? {};
  const checks = (Array.isArray(value.checks) ? value.checks.slice(0, 32) : []).map(item => safe(item, true)).filter(Boolean);
  if (checks.length) result.checks = checks;
  return Object.keys(result).length ? result : null;
}
