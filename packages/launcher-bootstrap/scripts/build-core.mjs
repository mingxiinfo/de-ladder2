import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { copyFile, lstat, mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { sourceAuditAlgorithm, sourceTextHash } from '../../launcher-runtime/src/source-audit.mjs';

const run = promisify(execFile);
const repository = fileURLToPath(new URL('../../../', import.meta.url));
export const canonicalLauncherPath = 'architecture/mx-launcher';
const launcher = canonicalLauncherPath;
const server = `${launcher}/server`;
const adminDependencies = `${launcher}/admin-dependencies`;
const desktopAssets = ['index.html', 'renderer.js', 'admin-session.js', 'theme.js', 'registration.js',
  'service-operations.js', 'service-operations-catalog.js', 'identity-applications.js',
  'styles.css', 'neon-void.css', 'identity-applications.css'];
export const adminAssetMap = [
  ...desktopAssets.map(name => ({ source: `${launcher}/desktop/${name}`, target: name })),
  ...['styles.css', 'tokens.css', 'select.css', 'select.js'].map(name => ({ source: `${launcher}/ui-design/src/${name}`, target: `ui-design/${name}` })),
  ...['build/three.module.js', 'build/three.core.js', 'LICENSE', 'package.json'].map(name => ({
    source: `node_modules/three/${name}`, target: `node_modules/three/${name}`, dependency: true
  }))
];
const slash = value => value.replaceAll('\\', '/');
const hash = content => createHash('sha256').update(content).digest('hex');
const same = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
function within(parent, child) {
  const value = relative(parent, child);
  return value === '' || (!isAbsolute(value) && value !== '..' && !value.startsWith(`..${sep}`));
}
function allowed(path) {
  return !isAbsolute(path) && !path.includes('\\') && !path.includes(':') && path.split('/').every(part =>
    part && part !== '.' && part !== '..' && !/^\.env(?:\.|$)|^(?:\.git|\.ssh|\.aws|keys|secrets|credentials)$|\.(?:pem|key|pfx|p12)$/i.test(part));
}

async function sourceFile(root, path) {
  if (!allowed(path)) throw new Error(`Disallowed build input: ${path}`);
  const expected = resolve(root, ...path.split('/'));
  const actual = await realpath(expected);
  if (!within(root, actual) || !same(actual, expected)) throw new Error(`Redirected build input: ${path}`);
  if (!(await lstat(actual)).isFile()) throw new Error(`Build input is not a file: ${path}`);
  return actual;
}

/** Enumerate only production TypeScript, fixed metadata, and an explicit browser asset allowlist. */
export async function collectBuildInputs(sourceRoot = repository, { admin = true } = {}) {
  if (typeof sourceRoot !== 'string' || !sourceRoot.trim()) throw new TypeError('A canonical repository sourceRoot is required');
  const root = await realpath(resolve(sourceRoot));
  const paths = [`${server}/package.json`, `${server}/pnpm-lock.yaml`, `${server}/tsconfig.json`];
  async function visit(path) {
    const absolute = resolve(root, path);
    if (!same(await realpath(absolute), absolute)) throw new Error(`Redirected source directory: ${path}`);
    for (const entry of await readdir(absolute, { withFileTypes: true })) {
      const child = `${path}/${entry.name}`;
      if (!allowed(child)) continue;
      if (entry.isSymbolicLink()) throw new Error(`Linked source entry: ${child}`);
      if (entry.isDirectory()) await visit(child);
      else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) paths.push(child);
    }
  }
  await visit(`${server}/src`);
  if (admin) paths.push(...adminAssetMap.filter(asset => !asset.dependency).map(asset => asset.source),
    `${adminDependencies}/package.json`, `${adminDependencies}/pnpm-lock.yaml`);
  const inputs = [];
  for (const path of paths.sort()) {
    const actual = await sourceFile(root, path);
    inputs.push({ path, sha256: sourceTextHash(await readFile(actual)) });
  }
  return { root, inputs };
}

/** Hoisted dependencies must remain usable after the artifact is moved or archived. */
export async function assertSelfContained(directory) {
  const root = await realpath(directory);
  let count = 0;
  async function visit(path) {
    for (const item of await readdir(path, { withFileTypes: true })) {
      const child = join(path, item.name);
      if (item.isSymbolicLink() || !same(await realpath(child), child)) throw new Error(`Non-portable dependency link: ${slash(relative(root, child))}`);
      if (item.isDirectory()) await visit(child);
      else if (item.isFile()) count++;
      else throw new Error(`Unsupported artifact entry: ${child}`);
    }
  }
  await visit(root);
  return count;
}

async function pnpmProgram(explicit) {
  const candidates = explicit ? [resolve(explicit)] : [
    ...['pnpm.mjs', 'pnpm.cjs'].map(name => join(dirname(process.execPath), 'node_modules', 'pnpm', 'bin', name)),
    ...(process.env.PATH || '').split(delimiter).flatMap(path => ['pnpm.mjs', 'pnpm.cjs'].map(name => join(path, 'node_modules', 'pnpm', 'bin', name)))
  ];
  for (const candidate of candidates) {
    try {
      if ((await lstat(candidate)).isFile() && /\.c?m?js$/i.test(candidate)) return await realpath(candidate);
    } catch (error) { if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error; }
  }
  throw new Error('pnpm JavaScript entry was not found; pass --pnpm <absolute path to pnpm.mjs or pnpm.cjs>');
}

async function revision(root) {
  const { stdout } = await run('git', ['-c', `safe.directory=${slash(root)}`, '-C', root, 'rev-parse', '--show-toplevel', 'HEAD'], { windowsHide: true });
  const lines = stdout.trim().split(/\r?\n/);
  if (lines.length !== 2 || !same(await realpath(lines[0]), root) || !/^[a-f0-9]{40,64}$/.test(lines[1])) throw new Error('sourceRoot must be the canonical repository Git root');
  return lines[1];
}

async function outputDirectory(output) {
  const destination = resolve(output);
  if (![join(repository, '.state'), join(repository, 'dist')].some(root => within(root, destination) && destination !== root)) {
    throw new Error('Core output must be a new directory beneath this repository .state/ or dist/');
  }
  // Check every existing parent before mkdir, including Windows junctions.
  let cursor = dirname(destination);
  while (within(repository, cursor)) {
    try {
      if (!same(await realpath(cursor), cursor)) throw new Error('Output parent is redirected');
      break;
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    cursor = dirname(cursor);
  }
  await mkdir(dirname(destination), { recursive: true });
  await mkdir(destination); // Never overwrite an earlier artifact or an unrelated directory.
  return destination;
}

export async function buildCore({ sourceRoot, output, pnpm, offline = false } = {}) {
  if (Number(process.versions.node.split('.')[0]) < 22) throw new Error('Core build requires Node.js 22 or later');
  const inspected = await collectBuildInputs(sourceRoot);
  const sourceRevision = await revision(inspected.root);
  const pnpmEntry = await pnpmProgram(pnpm);
  const id = `${new Date().toISOString().replaceAll(/[-:.TZ]/g, '')}-${randomUUID().slice(0, 8)}`;
  const work = await outputDirectory(join(repository, '.state', 'core-builds', id));
  const destination = await outputDirectory(output || join(repository, 'dist', `launcher-core-${process.platform}-${process.arch}-${id}`));
  if (within(join(inspected.root, launcher), work) || within(join(inspected.root, launcher), destination)) throw new Error('Build output must be outside canonical sources');
  const build = join(work, 'compiler');
  const temp = join(work, 'temp');
  await mkdir(build); await mkdir(temp);
  const configFiles = ['npmrc', 'global-npmrc'];
  for (const file of configFiles) await writeFile(join(work, file), '');
  const env = { ...process.env, TEMP: temp, TMP: temp, CI: 'true',
    NPM_CONFIG_USERCONFIG: join(work, 'npmrc'), NPM_CONFIG_GLOBALCONFIG: join(work, 'global-npmrc') };
  // Do not inherit registry authentication or workspace-specific package-manager options.
  for (const key of Object.keys(env)) if (/^(npm_config_|pnpm_)/i.test(key) && !['NPM_CONFIG_USERCONFIG', 'NPM_CONFIG_GLOBALCONFIG'].includes(key)) delete env[key];
  const invoke = async (args, cwd) => {
    try {
      const execution = run(process.execPath, args, { cwd, env, windowsHide: true, timeout: 180_000, maxBuffer: 16 * 1024 * 1024 });
      execution.child.stdout.on('data', data => process.stdout.write(data));
      execution.child.stderr.on('data', data => process.stderr.write(data));
      return await execution;
    } catch (error) {
      throw new Error(`Core build command failed (exit ${error.code ?? 'unknown'}); incomplete output: ${destination}`);
    }
  };
  const { stdout: pnpmVersion } = await run(process.execPath, [pnpmEntry, '--version'], { cwd: work, env, windowsHide: true });
  const installArgs = [pnpmEntry, 'install', '--ignore-workspace', '--frozen-lockfile', '--ignore-scripts', '--ignore-pnpmfile',
    '--config.node-linker=hoisted', '--config.package-import-method=copy', '--config.manage-package-manager-versions=false',
    '--fetch-retries=0', '--fetch-timeout=20000', '--network-concurrency=4',
    '--store-dir', join(repository, '.state', 'pnpm-store'), '--config.cache-dir=' + join(repository, '.state', 'pnpm-cache'),
    '--config.state-dir=' + join(repository, '.state', 'pnpm-state'), '--registry=https://registry.npmjs.org/',
    ...(offline ? ['--offline'] : [])];
  for (const target of [build, destination]) for (const file of ['package.json', 'pnpm-lock.yaml']) {
    await copyFile(await sourceFile(inspected.root, `${server}/${file}`), join(target, file));
  }
  process.stdout.write('Installing locked compiler dependencies in staging...\n');
  await invoke(installArgs, build);
  const tsconfig = {
    extends: join(inspected.root, server, 'tsconfig.json'),
    compilerOptions: { rootDir: join(inspected.root, server), outDir: join(destination, 'dist'),
      baseUrl: build, paths: { '*': ['./node_modules/@types/*', './node_modules/*'] },
      typeRoots: [join(build, 'node_modules', '@types')], noEmit: false, noEmitOnError: true,
      incremental: false, sourceMap: false, declaration: false },
    files: inspected.inputs.filter(input => input.path.startsWith(`${server}/src/`) && input.path.endsWith('.ts')).map(input => join(inspected.root, input.path)),
    include: [], exclude: []
  };
  await writeFile(join(build, 'tsconfig.json'), JSON.stringify(tsconfig, null, 2) + '\n');
  process.stdout.write('Compiling canonical production TypeScript (read-only source)...\n');
  await invoke([join(build, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', join(build, 'tsconfig.json')], build);
  process.stdout.write('Installing locked, hoisted production dependencies...\n');
  await invoke([...installArgs, '--prod'], destination);
  const adminBuild = join(work, 'admin-assets');
  await mkdir(adminBuild);
  for (const file of ['package.json', 'pnpm-lock.yaml']) await copyFile(await sourceFile(inspected.root, `${adminDependencies}/${file}`), join(adminBuild, file));
  await invoke([...installArgs, '--prod'], adminBuild);
  await assertSelfContained(adminBuild);
  for (const asset of adminAssetMap) {
    const target = join(destination, 'artifacts', 'admin', asset.target);
    await mkdir(dirname(target), { recursive: true });
    await copyFile(await sourceFile(asset.dependency ? adminBuild : inspected.root, asset.source), target);
  }
  const finalInputs = await collectBuildInputs(inspected.root);
  if (JSON.stringify(finalInputs.inputs) !== JSON.stringify(inspected.inputs) || await revision(inspected.root) !== sourceRevision) {
    throw new Error('Canonical inputs changed during the build; artifact is incomplete and must not be used');
  }
  const artifactFiles = [];
  await assertSelfContained(destination);
  async function collect(path) {
    for (const item of await readdir(path, { withFileTypes: true })) {
      const child = join(path, item.name);
      if (item.isDirectory()) await collect(child);
      else artifactFiles.push({ path: slash(relative(destination, child)), sha256: hash(await readFile(child)) });
    }
  }
  await collect(destination);
  const required = ['dist/src/index.js', 'dist/src/migrate.js', 'dist/src/identity/server.js', 'dist/src/identity/provider.js',
    'dist/src/identity/repository.js', 'dist/src/admin-sso/config.js', 'dist/src/modules/mincave/mincave.module.js'];
  for (const path of required) if (!artifactFiles.some(file => file.path === path)) throw new Error(`Missing required Core artifact: ${path}`);
  const dependencies = {};
  const metadata = JSON.parse(await readFile(join(destination, 'package.json'), 'utf8'));
  for (const name of Object.keys(metadata.dependencies)) dependencies[name] = JSON.parse(await readFile(join(destination, 'node_modules', name, 'package.json'), 'utf8')).version;
  const manifest = { schemaVersion: 1, kind: 'launcher-core-runtime', createdAt: new Date().toISOString(),
    source: { layout: canonicalLauncherPath, auditAlgorithm: sourceAuditAlgorithm,
      revision: sourceRevision, worktreeStatus: 'not-inspected', inputs: inspected.inputs },
    build: { node: process.versions.node, pnpm: pnpmVersion.trim(), platform: process.platform, arch: process.arch,
      builderSha256: hash(await readFile(fileURLToPath(import.meta.url))), dependencyMode: 'frozen-lockfile-hoisted-copy-ignore-scripts' },
    entrypoints: { core: 'dist/src/index.js', migrate: 'dist/src/migrate.js', identityRepository: 'dist/src/identity/repository.js', identityServer: 'dist/src/identity/server.js', admin: 'artifacts/admin' },
    limitations: ['Identity requires a platform wrapper; the v1 identity/index.js retains Linux/Kubernetes paths.',
      'PostgreSQL, TLS material, system service installation and networking are not included.',
      'Legacy runner/deployment scripts are not included; remote execution and apply actions must remain disabled.',
      'v1 bootstrap contains legacy/demo account seeds; initialization must reconcile those before exposing the service.'],
    dependencies, files: artifactFiles.sort((a, b) => a.path.localeCompare(b.path)) };
  await writeFile(join(destination, 'core-manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  return { directory: destination, manifest: join(destination, 'core-manifest.json'), revision: sourceRevision,
    inputs: inspected.inputs.length, files: artifactFiles.length, dependencies };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const args = process.argv.slice(2), options = {};
  const names = { '--source-root': 'sourceRoot', '--output': 'output', '--pnpm': 'pnpm' };
  try {
    for (let index = 0; index < args.length; index++) {
      const arg = args[index];
      if (arg === '--offline') options.offline = true;
      else if (names[arg] && args[index + 1] && !args[index + 1].startsWith('--')) options[names[arg]] = args[++index];
      else throw new Error('Usage: node scripts/build-core.mjs [--source-root <canonical repository root>] [--output <repo dist/.state directory>] [--pnpm <pnpm.mjs>] [--offline]');
    }
    process.stdout.write(JSON.stringify(await buildCore(options), null, 2) + '\n');
  } catch (error) { process.stderr.write(`${error.message}\n`); process.exitCode = 1; }
}
