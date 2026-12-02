import { createHash } from 'node:crypto';

// Source evidence only. Package files, executables and installed artifacts always
// retain their exact-byte SHA256 checks; this helper must not be used for them.
export const sourceAuditAlgorithm = 'sha256-utf8-lf-v1';
export function sourceTextHash(bytes) {
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  if (text.includes('\0')) throw new Error('Source audit requires UTF-8 text');
  return createHash('sha256').update(text.replaceAll('\r\n', '\n'), 'utf8').digest('hex');
}
