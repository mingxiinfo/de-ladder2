import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';

const runFile = promisify(execFile);
const manifestUrl = new URL('../../../inventory/launcher-reuse.json', import.meta.url);
const priorities = { ok: 0, changed: 1, missing: 2, error: 3 };

function aggregate(statuses) {
  return statuses.reduce((result, value) => priorities[value] > priorities[result] ? value : result, 'ok');
}

function samePath(left, right) {
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function allowedPath(value) {
  return typeof value === 'string'
    && !isAbsolute(value)
    && !value.includes(':')
    && !value.includes('\\')
    && value.split('/').every(part => part && part !== '.' && part !== '..')
    && !value.split('/').some(part => /^\.env(?:\.|$)|^(?:\.git|\.ssh|\.aws|keys|secrets|credentials)$|\.(?:pem|key|p12|pfx)$/i.test(part));
}

async function inspectFile(root, file) {
  if (!allowedPath(file.path)) throw new Error(`Invalid source allowlist path: ${file.path}`);
  const result = { path: file.path, sha256: null, expectedSha256: file.sha256, status: 'missing' };
  try {
    const candidate = resolve(root, ...file.path.split('/'));
    const actual = await realpath(candidate);
    // Reject links/junctions to any different path, including credentials inside the root.
    const actualRelative = relative(root, actual);
    if (isAbsolute(actualRelative) || actualRelative === '..' || actualRelative.startsWith(`..${sep}`)
      || !samePath(actual, candidate)) {
      return { ...result, status: 'error', error: 'source-path-redirected' };
    }
    if (!(await stat(actual)).isFile()) return { ...result, status: 'error', error: 'source-not-file' };
    const content = await readFile(actual);
    result.sha256 = createHash('sha256').update(content).digest('hex');
    result.status = result.sha256 === file.sha256 ? 'ok' : 'changed';
    return result;
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return result;
    return { ...result, status: 'error', error: error.code || 'source-read-failed' };
  }
}

async function readRevision(root) {
  try {
    const { stdout } = await runFile('git', [
      '-c', `safe.directory=${root.replaceAll('\\', '/')}`, '-C', root,
      'rev-parse', '--show-toplevel', 'HEAD'
    ], { timeout: 5000, maxBuffer: 8192, windowsHide: true });
    const lines = stdout.trim().split(/\r?\n/);
    if (lines.length !== 2 || !samePath(await realpath(lines[0]), root) || !/^[a-f0-9]{40,64}$/.test(lines[1])) return null;
    return lines[1];
  } catch {
    return null;
  }
}

/** Inspect only manifest-listed source files. A matching HEAD never proves a clean worktree. */
export async function inspectSources(sourceRoot) {
  if (typeof sourceRoot !== 'string' || !sourceRoot.trim()) throw new TypeError('sourceRoot must be explicitly provided');
  const root = await realpath(resolve(sourceRoot));
  if (!(await stat(root)).isDirectory()) throw new TypeError('sourceRoot must be a directory');
  const manifest = JSON.parse(await readFile(manifestUrl, 'utf8'));
  const baselineRevision = manifest.baseline.revision;
  const revision = await readRevision(root);
  const revisionStatus = revision === null ? 'unavailable' : revision === baselineRevision ? 'match' : 'different';
  const files = new Map();
  const modules = [];
  for (const module of manifest.modules) {
    for (const file of module.files) {
      if (!files.has(file.path)) files.set(file.path, await inspectFile(root, file));
    }
    const inspected = module.files.map(file => ({ ...files.get(file.path) }));
    modules.push({
      id: module.id,
      name: module.name,
      classification: module.classification,
      reuse: module.reuse,
      packages: module.packageIds.map(id => ({ ...manifest.packages.find(item => item.id === id), metadataSource: 'recorded-baseline' })),
      files: inspected,
      status: aggregate(inspected.map(file => file.status))
    });
  }
  return {
    root, revision, baselineRevision, revisionStatus,
    worktreeStatus: 'not-inspected',
    scope: 'manifest-listed-files-only',
    modules,
    status: aggregate([...modules.map(module => module.status), revisionStatus === 'different' ? 'changed' : 'ok'])
  };
}
