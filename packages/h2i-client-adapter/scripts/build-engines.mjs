import { mkdir, readdir, writeFile, rename, realpath, lstat } from 'node:fs/promises';
import { join, resolve, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { clientRepository, clientPackages, clientHash, plainClientFile, currentClientArtifacts, verifyClientArtifacts } from '../src/client-artifacts.mjs';

const require = createRequire(import.meta.url);
const slash = path => path.split(sep).join('/');
const same = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
async function plainDirectory(path) {
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink() || !same(await realpath(path), resolve(path))) throw new Error('Redirected client build directory');
}
// Check each existing ancestor before creating anything. Never recursively
// create through an unchecked .state, engine cache or package directory.
async function outputDirectory(root, components, create = false) {
  await plainDirectory(root);
  let path = root;
  for (const name of components) {
    path = join(path, name);
    try { await plainDirectory(path); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      if (!create) return;
      try { await mkdir(path); } catch (error) { if (error.code !== 'EEXIST') throw error; }
      await plainDirectory(path);
    }
  }
}
async function files(directory) {
  const result = [];
  async function visit(path) {
    const actual = await realpath(path), expected = resolve(path);
    if (process.platform === 'win32' ? actual.toLowerCase() !== expected.toLowerCase() : actual !== expected) throw new Error('Redirected client source directory');
    for (const entry of await readdir(path, { withFileTypes: true })) {
      const child = join(path, entry.name);
      if (entry.isSymbolicLink()) throw new Error('Linked client source');
      if (entry.isDirectory()) await visit(child);
      else if (entry.isFile()) result.push(child);
      else throw new Error('Unsupported client source');
    }
  }
  await visit(directory); return result.sort();
}

async function collectInputs(root, compilerVersion) {
  const inputs = [], packages = [];
  for (const definition of clientPackages) {
    const directory = join(root, definition.source), source = (await files(join(directory, 'src'))).filter(path => path.endsWith('.ts') && !path.endsWith('.test.ts'));
    const metadata = JSON.parse(await plainClientFile(join(directory, 'package.json')));
    if (metadata.name !== definition.name || !source.length) throw new Error('Canonical client source package is incomplete');
    for (const path of [join(directory, 'package.json'), join(directory, 'tsconfig.json'), ...source]) inputs.push({ path: slash(relative(root, path)), sha256: clientHash(await plainClientFile(path)) });
    packages.push({ ...definition, directory, source, metadata });
  }
  for (const path of ['packages/h2i-client-adapter/package-lock.json', 'packages/h2i-client-adapter/scripts/build-engines.mjs']) inputs.push({ path, sha256: clientHash(await plainClientFile(join(root, path))) });
  inputs.sort((a, b) => a.path.localeCompare(b.path));
  return { inputs, packages, sourceDigest: clientHash(JSON.stringify({ inputs, compiler: compilerVersion })) };
}

/** Builds only the three reviewed public packages; never invokes legacy install/build hooks. */
export async function buildClientEngines({ repository = clientRepository, compiler } = {}) {
  const root = resolve(repository);
  await outputDirectory(root, ['.state', 'client-engines']);
  let ts = compiler;
  try { ts ??= require('typescript'); } catch { throw new Error('请先运行 npm run connect:setup 安装固定的 Connect 构建依赖。'); }
  const { inputs, packages, sourceDigest } = await collectInputs(root, ts.version);
  async function unchanged() {
    let current;
    try { current = await collectInputs(root, ts.version); } catch { /* Missing or newly redirected inputs also invalidate the build. */ }
    if (current?.sourceDigest !== sourceDigest) throw Object.assign(new Error('Client build inputs changed during compilation; no current artifact was published'), { code: 'CLIENT_BUILD_INPUTS_CHANGED' });
  }
  try { const current = await currentClientArtifacts(root); if (current.manifest.sourceDigest === sourceDigest) { await unchanged(); return { ...current, reused: true }; } }
  catch (error) { if (error.code !== 'CLIENT_BUILD_REQUIRED') throw error; }
  const base = join(root, '.state/client-engines'), directory = `build-${randomUUID()}`, output = join(base, directory);
  await outputDirectory(root, ['.state', 'client-engines'], true); await mkdir(output); await plainDirectory(output);
  const typeRoots = [join(root, 'packages/h2i-client-adapter/node_modules/@types')];
  const paths = Object.fromEntries(packages.map(item => [item.name, [join(output, 'node_modules', item.name, 'dist/index.d.ts')]]));
  for (const item of packages) {
    const target = join(output, 'node_modules', item.name), dist = join(target, 'dist');
    await outputDirectory(root, ['.state', 'client-engines', directory, 'node_modules', ...item.name.split('/'), 'dist'], true);
    const entry = item.entry.replace('dist/', './dist/');
    await writeFile(join(target, 'package.json'), JSON.stringify({ name: item.name, version: item.metadata.version, private: true, type: item.type,
      ...(item.key === 'wireguard' ? { exports: { './wireguard': entry } } : { main: entry, exports: { '.': entry } }) }, null, 2) + '\n');
    const common = item.type === 'commonjs';
    const options = { declaration: true, strict: true, skipLibCheck: true, noEmitOnError: true, target: ts.ScriptTarget.ES2022,
      module: common ? ts.ModuleKind.CommonJS : ts.ModuleKind.NodeNext, moduleResolution: common ? ts.ModuleResolutionKind.Node10 : ts.ModuleResolutionKind.NodeNext,
      lib: common ? ['lib.es2022.d.ts', 'lib.dom.d.ts'] : ['lib.es2022.d.ts'], types: item.key === 'core' ? [] : ['node'], typeRoots,
      rootDir: join(item.directory, 'src'), outDir: dist, esModuleInterop: true, paths };
    const program = ts.createProgram(item.source, options), result = program.emit(), diagnostics = [...ts.getPreEmitDiagnostics(program), ...result.diagnostics];
    if (diagnostics.some(item => item.category === ts.DiagnosticCategory.Error) || result.emitSkipped) throw new Error(ts.formatDiagnosticsWithColorAndContext(diagnostics, { getCanonicalFileName: value => value, getCurrentDirectory: () => root, getNewLine: () => '\n' }));
  }
  await unchanged();
  const inventory = [];
  for (const path of await files(join(output, 'node_modules'))) inventory.push({ path: slash(relative(output, path)), sha256: clientHash(await plainClientFile(path)) });
  const manifest = { schemaVersion: 1, kind: 'qp-tunnel-client-engines', sourceDigest, compilerVersion: ts.version, inputs, files: inventory };
  await outputDirectory(root, ['.state', 'client-engines', directory]);
  const raw = JSON.stringify(manifest, null, 2) + '\n'; await writeFile(join(output, 'client-engine-manifest.json'), raw, { flag: 'wx' });
  const verified = await verifyClientArtifacts(output, clientHash(raw));
  await unchanged();
  await outputDirectory(root, ['.state', 'client-engines', directory]);
  const pointer = join(base, `.current-${randomUUID()}.tmp`);
  await writeFile(pointer, JSON.stringify({ schemaVersion: 1, directory, manifestDigest: verified.manifestDigest }) + '\n', { flag: 'wx' });
  await rename(pointer, join(base, 'current.json'));
  return { ...verified, reused: false };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length > 2) throw new Error('用法：npm run connect:build（仅构建本仓固定源码）');
  const result = await buildClientEngines(); console.log(JSON.stringify({ built: true, reused: result.reused, root: result.root, sourceDigest: result.manifest.sourceDigest, files: result.manifest.files.length }));
}
