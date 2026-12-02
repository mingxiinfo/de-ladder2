import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, parse, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

const REPO = fileURLToPath(new URL('../../', import.meta.url));
const DEFAULT_MANIFEST = join(REPO, 'inventory/client-engine-artifacts.json');
const MAX_ARCHIVE = 64 * 1024 * 1024;
const MAX_UNPACKED = 96 * 1024 * 1024;
const MARKER = '.qp-client-engines.json';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };

function safeRelative(value) {
  const unsafeSegment = p => !p || p === '.' || p === '..' || !/^[A-Za-z0-9_@.+-]+$/.test(p) || /[ .]$/.test(p) || /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(p);
  if (typeof value !== 'string' || !value || value.length > 240 || value.split('/').some(unsafeSegment)) fail('INVALID_PATH', 'Artifact path is not a safe relative path.');
  return value;
}
function httpsUrl(value) {
  let url;
  try { url = new URL(value); } catch { fail('INVALID_URL', 'Artifact URL is invalid.'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) fail('INVALID_URL', 'Artifact sources must use HTTPS without credentials or query strings.');
  return url.href;
}
async function plainPath(path, { missing = false, directory = false } = {}) {
  path = resolve(path);
  const root = parse(path).root;
  const parts = path.slice(root.length).split(sep).filter(Boolean);
  let cursor = root;
  for (let i = 0; i < parts.length; i++) {
    cursor = join(cursor, parts[i]);
    let st;
    try { st = await lstat(cursor); } catch (error) { if (missing && error.code === 'ENOENT') return false; throw error; }
    const last = i === parts.length - 1;
    if (st.isSymbolicLink() || (!last || directory ? !st.isDirectory() : !st.isFile() || st.nlink !== 1)) fail('UNSAFE_PATH', 'Artifact paths must contain only ordinary directories and single-link files.');
  }
  return true;
}
async function directory(path) {
  if (!await plainPath(path, { missing: true, directory: true })) await mkdir(path, { recursive: true, mode: 0o700 });
  await plainPath(path, { directory: true });
}
async function verifiedRead(path, expected) {
  await plainPath(path);
  const handle = await open(path, 'r');
  try {
    const st = await handle.stat();
    if (!st.isFile() || st.nlink !== 1 || st.size !== expected.size || st.size > MAX_UNPACKED) fail('ARTIFACT_SIZE', 'Artifact size differs from the pinned manifest.');
    const bytes = await handle.readFile();
    if (bytes.length !== expected.size || sha(bytes) !== expected.sha256) fail('ARTIFACT_DIGEST', 'Artifact checksum differs from the pinned manifest.');
    return bytes;
  } finally { await handle.close(); }
}
async function localResource(path, expected) {
  if (expected.kind === 'executable') return verifiedRead(path, expected);
  // Git's Windows checkout may change license/README line endings. Canonicalize
  // only these declared text files; executables and wg-quick scripts stay exact.
  await plainPath(path);
  const handle = await open(path, 'r');
  try {
    const st = await handle.stat();
    if (!st.isFile() || st.nlink !== 1 || st.size > expected.size * 2 || st.size > 1024 * 1024) fail('ARTIFACT_SIZE', 'Local text resource exceeds the pinned size bound.');
    const raw = await handle.readFile();
    if (raw.length === expected.size && sha(raw) === expected.sha256) return raw;
    const canonical = Buffer.from(raw.toString('utf8').replace(/\r\n/g, '\n'));
    if (canonical.length !== expected.size || sha(canonical) !== expected.sha256) fail('ARTIFACT_DIGEST', 'Local license or README differs from the pinned manifest.');
    return canonical;
  } finally { await handle.close(); }
}
function validFile(file) {
  safeRelative(file.path);
  if (!Number.isSafeInteger(file.size) || file.size < 1 || file.size > MAX_ARCHIVE || !/^[a-f0-9]{64}$/.test(file.sha256) || !['license', 'readme', 'executable'].includes(file.kind)) fail('INVALID_MANIFEST', 'Artifact file metadata is incomplete.');
  if (file.source) safeRelative(file.source);
}
export function validateEngineManifest(manifest) {
  if (manifest?.schemaVersion !== 1 || !Array.isArray(manifest.packages) || !manifest.packages.length || manifest.packages.length > 20) fail('INVALID_MANIFEST', 'Unsupported engine manifest.');
  const ids = new Set();
  for (const pkg of manifest.packages) {
    const target = `${pkg.platform}-${pkg.arch}`;
    if (!['win32-x64', 'darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64'].includes(target) || !['wireguard', 'mihomo'].includes(pkg.engine) || pkg.id !== `${pkg.engine}-${target}` || ids.has(pkg.id)) fail('INVALID_MANIFEST', 'Invalid or duplicate engine target.');
    ids.add(pkg.id);
    const family = pkg.engine === 'wireguard' ? 'wireguard' : 'tunnel';
    const name = pkg.engine === 'wireguard' ? '@qpjoy/electron-core-wireguard-engine-' : '@qpjoy/electron-plugin-tunnel-engine-';
    if (pkg.name !== name + target || pkg.packagePath !== `electron-plugin/packages/${family}-engines/${target}` || !/^\d+\.\d+\.\d+$/.test(pkg.version) || !pkg.license) fail('INVALID_MANIFEST', 'Engine package contract is invalid.');
    if (!pkg.archive || !Number.isSafeInteger(pkg.archive.size) || pkg.archive.size < 1 || pkg.archive.size > MAX_ARCHIVE || !/^[a-f0-9]{64}$/.test(pkg.archive.sha256)) fail('INVALID_MANIFEST', 'Pinned archive checksum and size are required.');
    httpsUrl(pkg.archive.url);
    if (!Array.isArray(pkg.files) || !pkg.files.length || !Array.isArray(pkg.additionalFiles) || pkg.files.length + pkg.additionalFiles.length > 32) fail('INVALID_MANIFEST', 'Invalid engine file list.');
    const files = [...pkg.files, ...pkg.additionalFiles], names = new Set();
    const resourcePrefix = `resources/${pkg.engine === 'mihomo' ? 'engine' : 'wireguard'}/${target}/`;
    for (const file of files) {
      validFile(file);
      if (!file.path.startsWith(resourcePrefix) || names.has(file.path)) fail('INVALID_MANIFEST', 'Files must belong to their platform resource directory.');
      names.add(file.path);
    }
    if (!files.some(f => f.kind === 'license') || !pkg.files.some(f => f.kind === 'executable') || pkg.additionalFiles.some(f => !f.source || f.kind !== 'license')) fail('INVALID_MANIFEST', 'Engine executable and pinned license files are required.');
  }
  return manifest;
}

// npm engine tarballs contain only ordinary files. Reject links, PAX overrides,
// duplicate/case-colliding paths and traversal instead of invoking a system tar.
export function readEngineArchive(bytes) {
  let tar;
  try { tar = gunzipSync(bytes, { maxOutputLength: MAX_UNPACKED }); } catch { fail('INVALID_ARCHIVE', 'Engine archive cannot be safely decompressed.'); }
  const files = new Map(), names = new Set();
  let offset = 0, ended = false;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every(n => n === 0)) { ended = true; break; }
    const text = (start, end) => header.subarray(start, end).toString('utf8').replace(/\0.*$/s, '');
    const octal = value => /^[0-7]+$/.test(value.trim()) ? parseInt(value.trim(), 8) : NaN;
    const size = octal(text(124, 136)), recorded = octal(text(148, 156));
    let checksum = 0;
    for (let i = 0; i < 512; i++) checksum += i >= 148 && i < 156 ? 32 : header[i];
    if (recorded !== checksum || !Number.isSafeInteger(size) || size > MAX_ARCHIVE || offset + 512 + size > tar.length || ![0, 48].includes(header[156])) fail('INVALID_ARCHIVE', 'Engine archive contains unsupported or corrupt entries.');
    const prefix = text(345, 500), path = safeRelative((prefix ? prefix + '/' : '') + text(0, 100));
    if (!path.startsWith('package/') || names.has(path.toLowerCase()) || files.size >= 64) fail('INVALID_ARCHIVE', 'Engine archive contains duplicate or unexpected paths.');
    names.add(path.toLowerCase());
    files.set(path.slice(8), tar.subarray(offset + 512, offset + 512 + size));
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  if (!ended || tar.subarray(offset).some(n => n !== 0)) fail('INVALID_ARCHIVE', 'Engine archive has an invalid ending.');
  return files;
}

async function archiveFor(pkg, cacheDir, { offline, fetchImpl, timeoutMs, signal, onProgress }) {
  const file = join(cacheDir, 'archives', `${pkg.archive.sha256}.tgz`);
  await directory(dirname(file));
  if (await plainPath(file, { missing: true })) return verifiedRead(file, pkg.archive);
  if (offline) fail('ARTIFACT_UNAVAILABLE', `No verified cached archive for ${pkg.id}; provide --source-root or allow downloads.`);
  const temporary = `${file}.${randomUUID()}.partial`;
  const abort = signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
  let output;
  try {
    onProgress?.({ id: pkg.id, phase: 'download', bytes: 0, total: pkg.archive.size });
    const response = await fetchImpl(httpsUrl(pkg.archive.url), { redirect: 'error', signal: abort });
    if (!response.ok || !response.body || (response.headers.get('content-length') && Number(response.headers.get('content-length')) !== pkg.archive.size)) fail('ARTIFACT_DOWNLOAD', `Download failed for ${pkg.id}.`);
    output = await open(temporary, 'wx', 0o600);
    let size = 0;
    const hash = createHash('sha256');
    for await (const chunk of response.body) {
      abort.throwIfAborted(); size += chunk.length;
      if (size > pkg.archive.size) fail('ARTIFACT_SIZE', `Download exceeds the pinned size for ${pkg.id}.`);
      hash.update(chunk); await output.writeFile(chunk);
      onProgress?.({ id: pkg.id, phase: 'download', bytes: size, total: pkg.archive.size });
    }
    if (size !== pkg.archive.size || hash.digest('hex') !== pkg.archive.sha256) fail('ARTIFACT_DIGEST', `Downloaded archive checksum or size is invalid for ${pkg.id}.`);
    await output.close(); output = null;
    // Concurrent preparation can reuse only an independently verified winner.
    if (await plainPath(file, { missing: true })) await verifiedRead(file, pkg.archive);
    else { try { await rename(temporary, file); } catch (error) { if (!['EEXIST', 'EPERM', 'ENOTEMPTY'].includes(error.code)) throw error; await verifiedRead(file, pkg.archive); } }
    return await verifiedRead(file, pkg.archive);
  } catch (error) {
    if ((typeof error.code === 'string' && error.code.startsWith('ARTIFACT_')) || error.code === 'UNSAFE_PATH') throw error;
    fail(abort.aborted ? 'ARTIFACT_ABORTED' : 'ARTIFACT_DOWNLOAD', `Engine download did not complete for ${pkg.id}.`);
  } finally { await output?.close(); await rm(temporary, { force: true }); }
}

function packageJson(pkg) {
  return Buffer.from(JSON.stringify({ name: pkg.name, version: pkg.version, private: true, description: 'Verified QP Tunnel engine resources; no lifecycle scripts.', license: pkg.license, os: [pkg.platform], cpu: [pkg.arch], files: ['resources'] }, null, 2) + '\n');
}
async function expectedFiles(packages, manifestDirectory) {
  const files = [];
  for (const pkg of packages) {
    const bytes = packageJson(pkg);
    files.push({ path: `${pkg.packagePath}/package.json`, size: bytes.length, sha256: sha(bytes), bytes });
    for (const file of pkg.files) files.push({ ...file, path: `${pkg.packagePath}/${file.path}` });
    for (const file of pkg.additionalFiles) files.push({ ...file, path: `${pkg.packagePath}/${file.path}`, bytes: await verifiedRead(join(manifestDirectory, file.source), file) });
  }
  return files;
}
async function verifyPrepared(root, expected, marker) {
  const recorded = await verifiedRead(join(root, MARKER), { size: marker.length, sha256: sha(marker) });
  if (!recorded.equals(marker)) fail('PREPARED_MISMATCH', 'Prepared engines belong to another manifest.');
  const wanted = new Set([MARKER, ...expected.map(f => f.path)]);
  async function visit(folder, prefix = '') {
    await plainPath(folder, { directory: true });
    for (const name of await readdir(folder)) {
      const path = prefix + name, full = join(folder, name), st = await lstat(full);
      if (st.isSymbolicLink()) fail('UNSAFE_PATH', 'Prepared engines contain a link.');
      if (st.isDirectory()) { if (![...wanted].some(p => p.startsWith(path + '/'))) fail('PREPARED_MISMATCH', 'Prepared engines contain an unknown directory.'); await visit(full, path + '/'); }
      else if (!wanted.delete(path)) fail('PREPARED_MISMATCH', 'Prepared engines contain an unknown file.');
    }
  }
  await visit(root);
  if (wanted.size) fail('PREPARED_MISMATCH', 'Prepared engines are incomplete.');
  for (const file of expected) await verifiedRead(join(root, file.path), file);
}

export async function prepareClientEngines({ platform = process.platform, arch = process.arch, engines = ['wireguard'], cacheDir = join(REPO, '.state/client-engines'), outputDir, sourceRoot, offline = false, manifestPath = DEFAULT_MANIFEST, onProgress, fetchImpl = globalThis.fetch, timeoutMs = 120000, signal } = {}) {
  if (!Array.isArray(engines) || !engines.length || engines.some(e => !['wireguard', 'mihomo'].includes(e)) || new Set(engines).size !== engines.length) fail('INVALID_TARGET', 'Choose wireguard and/or mihomo explicitly.');
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 600000) fail('INVALID_TIMEOUT', 'Download timeout must be between 1 ms and 10 minutes.');
  manifestPath = resolve(manifestPath);
  await plainPath(manifestPath);
  const raw = await readFile(manifestPath);
  if (raw.length > 1024 * 1024) fail('INVALID_MANIFEST', 'Engine manifest is too large.');
  const manifest = validateEngineManifest(JSON.parse(raw)), digest = sha(raw);
  const selected = manifest.packages.filter(p => p.platform === platform && p.arch === arch && engines.includes(p.engine));
  if (selected.length !== engines.length) fail('INVALID_TARGET', 'The requested platform has no pinned engine artifacts.');
  if (sourceRoot) { if (!isAbsolute(sourceRoot)) fail('INVALID_PATH', '--source-root must be absolute.'); await plainPath(sourceRoot, { directory: true }); }
  cacheDir = resolve(cacheDir);
  const root = resolve(outputDir ?? join(cacheDir, 'prepared', digest, `${platform}-${arch}`, [...engines].sort().join('+')));
  const expected = await expectedFiles(selected, dirname(manifestPath));
  const marker = Buffer.from(JSON.stringify({ schemaVersion: 1, manifestDigest: digest, platform, arch, packages: selected.map(p => p.id) }) + '\n');
  if (await plainPath(root, { missing: true, directory: true })) {
    await verifyPrepared(root, expected, marker);
  } else {
    await directory(dirname(root));
    const staging = `${root}.${randomUUID()}.staging`;
    await mkdir(staging, { mode: 0o700 });
    try {
      const content = new Map(expected.filter(f => f.bytes).map(f => [f.path, f.bytes]));
      for (const pkg of selected) {
        let archive;
        if (!sourceRoot) archive = readEngineArchive(await archiveFor(pkg, cacheDir, { offline, fetchImpl, timeoutMs, signal, onProgress }));
        for (const file of pkg.files) {
          const path = `${pkg.packagePath}/${file.path}`;
          const bytes = sourceRoot ? await localResource(join(sourceRoot, path), file) : archive.get(file.path);
          if (!bytes || bytes.length !== file.size || sha(bytes) !== file.sha256) fail('ARTIFACT_DIGEST', `Resource verification failed for ${pkg.id}.`);
          content.set(path, bytes);
        }
        onProgress?.({ id: pkg.id, phase: 'verified' });
      }
      for (const file of expected) {
        const target = join(staging, file.path);
        await mkdir(dirname(target), { recursive: true, mode: 0o700 });
        await writeFile(target, content.get(file.path), { flag: 'wx', mode: file.kind === 'executable' ? 0o755 : 0o644 });
      }
      await writeFile(join(staging, MARKER), marker, { flag: 'wx', mode: 0o600 });
      await verifyPrepared(staging, expected, marker);
      if (await plainPath(root, { missing: true, directory: true })) await verifyPrepared(root, expected, marker);
      else { try { await rename(staging, root); } catch (error) { if (!['EEXIST', 'EPERM', 'ENOTEMPTY'].includes(error.code)) throw error; await verifyPrepared(root, expected, marker); } }
    } finally { await rm(staging, { recursive: true, force: true }); }
  }
  const packages = selected.map(pkg => ({ engine: pkg.engine, name: pkg.name, version: pkg.version, packageDirectory: join(root, pkg.packagePath), resourcesDirectory: join(root, pkg.packagePath, 'resources', pkg.engine === 'mihomo' ? 'engine' : 'wireguard', `${platform}-${arch}`), files: [...pkg.files, ...pkg.additionalFiles].map(({ source, ...file }) => file) }));
  return { schemaVersion: 1, manifestDigest: digest, platform, arch, root, packages, extraResources: packages.map(pkg => ({ from: pkg.resourcesDirectory, to: `${pkg.engine === 'mihomo' ? 'engine' : 'wireguard'}/${platform}-${arch}` })) };
}
