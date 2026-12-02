import { execFileSync } from 'node:child_process';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const repository = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const forbidden = /(?:^|\/)(?:node_modules|\.state|dist|\.client-build)(?:\/|$)|\.(?:exe|dll|msi|dmg|zip|tgz|gz|pfx|p12|ovpn)$/i;
// Existing, explicitly vendored UI library outputs are part of main's UI contract.
const existingDesignOutputs = new Set(['select.css', 'select.d.ts', 'select.js', 'styles.css', 'tokens.css', 'tokens.json'].map(name => 'console/ui-design/dist/' + name));
const inside = (root, file) => { const path = relative(root, file); return path && !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep); };

/** Check explicit source paths; never follow links or inspect ignored runtime data. */
export async function auditSourceFiles(root, paths) {
  root = await realpath(root);
  const failures = [];
  for (const path of [...new Set(paths)].sort()) {
    if (typeof path !== 'string' || path.includes('\\') || path.split('/').some(part => !part || part === '.' || part === '..') || !inside(root, resolve(root, path))) {
      failures.push({ path, code: 'INVALID_SOURCE_PATH' }); continue;
    }
    const absolute = resolve(root, path);
    let info;
    try { info = await lstat(absolute); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    const actual = await realpath(absolute), matches = process.platform === 'win32' ? actual.toLowerCase() === absolute.toLowerCase() : actual === absolute;
    if (!info.isFile() || info.isSymbolicLink() || !inside(root, actual) || !matches) {
      failures.push({ path, code: 'SOURCE_NOT_REGULAR' }); continue;
    }
    if ((!existingDesignOutputs.has(path) && forbidden.test(path)) || /(?:^|\/)(?:wireguard-go|wg|wireguard)$/.test(path)) failures.push({ path, code: 'GENERATED_OR_ENGINE_ARTIFACT' });
    if (info.size > 2 * 1024 * 1024) failures.push({ path, code: 'SOURCE_FILE_TOO_LARGE', bytes: info.size });
    if (/^architecture\/.*\.(?:ts|js|mjs|cjs|json|ya?ml|md|css|html)$/.test(path) && (await readFile(absolute)).includes(0)) failures.push({ path, code: 'BINARY_DISGUISED_AS_SOURCE' });
  }
  return { passed: failures.length === 0, files: new Set(paths).size, failures };
}

export async function checkSourceTree(root = repository) {
  const output = execFileSync('git', ['-c', 'core.quotepath=false', 'ls-files', '--cached', '--others', '--exclude-standard', '-z'], { cwd: root, encoding: 'utf8', windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
  return auditSourceFiles(root, output.split('\0').filter(Boolean));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = await checkSourceTree();
  console.log(JSON.stringify(result));
  if (!result.passed) process.exitCode = 1;
}
