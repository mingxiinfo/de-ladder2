import { spawn } from 'node:child_process';
import { mkdir, readdir, lstat, realpath, readFile, writeFile } from 'node:fs/promises';
import { dirname, extname, isAbsolute, join, relative, resolve, sep, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { buildClientEngines } from './build-engines.mjs';
import { prepareMacClientResources, verifyMacClientResources } from './mac-resources.mjs';
import { clientRepository, clientPackages, clientHash, plainClientFile, verifyClientArtifacts } from '../src/client-artifacts.mjs';

const here = fileURLToPath(import.meta.url), adapter = 'packages/h2i-client-adapter';
const productName = 'QP Tunnel Connect';
const slash = value => value.split(sep).join('/');
const same = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
const failure = message => Object.assign(new Error(message), { code: 'CLIENT_PACKAGE_INVALID' });
const sourceChanged = () => Object.assign(new Error('Client packaging inputs changed; no successful package manifest was published'), { code: 'CLIENT_PACKAGE_INPUTS_CHANGED' });
const safeRelative = value => typeof value === 'string' && !isAbsolute(value) && !/[\\:\x00-\x1f]/.test(value)
  && value.split('/').every(part => part && part !== '.' && part !== '..' && !/[. ]$/.test(part));

export function packagingPlan({ platform = process.platform, arch = process.arch, hostPlatform = process.platform, hostArch = process.arch, mode = 'dist' } = {}) {
  if (!['win32', 'darwin'].includes(platform) || !['x64', 'arm64'].includes(arch)) throw failure('Connect packaging supports Windows/macOS x64 or arm64 only');
  if (platform !== hostPlatform || arch !== hostArch) throw failure('Cross-platform, cross-architecture and universal builds are not supported; build on the target host');
  if (!['dir', 'dist'].includes(mode)) throw failure('Packaging mode must be dir or dist');
  const targets = mode === 'dir' ? ['dir'] : platform === 'darwin' ? ['dmg', 'zip'] : ['zip'];
  const unpacked = `${platform === 'darwin' ? 'mac' : 'win'}${arch === 'x64' ? '' : `-${arch}`}${platform === 'win32' ? '-unpacked' : ''}`;
  const appDirectory = platform === 'darwin' ? `${unpacked}/${productName}.app` : unpacked;
  return { schemaVersion: 1, platform, arch, mode, targets, productName, appDirectory,
    applicationRoot: `${appDirectory}/${platform === 'darwin' ? 'Contents/Resources/app' : 'resources/app'}`,
    executable: `${appDirectory}/${platform === 'darwin' ? `Contents/MacOS/${productName}` : `${productName}.exe`}`,
    signing: { status: platform === 'darwin' ? 'local-ad-hoc' : 'unsigned', identity: platform === 'darwin' ? '-' : null, notarized: false, published: false },
    limitations: platform === 'darwin'
      ? ['Local ad-hoc signature only; not notarized for public distribution.', 'Pinned WireGuard tools are bundled; network connection still requires macOS system tools and administrator authorization.', 'macOS network authorization and connection require validation on an actual Mac.']
      : ['Unsigned local package.', 'Network connection requires the official system WireGuard installation and administrator authorization.'],
    capabilities: { applicationBundle: true, bundledWireGuard: platform === 'darwin', mihomo: false, networkToolsInstalled: false, uiSmokeTested: false, networkTested: false } };
}

async function plainDirectory(path) {
  const expected = resolve(path), info = await lstat(expected);
  if (!info.isDirectory() || info.isSymbolicLink() || !same(await realpath(expected), expected)) throw failure('Linked or redirected client packaging directory');
}

// Validate each ancestor before creating its child; never mkdir recursively
// through a workspace .state/dist junction or a redirected package source.
async function directory(root, parts, create = false) {
  await plainDirectory(root); let current = root;
  for (const part of parts) {
    if (!safeRelative(part) || part.includes('/')) throw failure('Invalid packaging directory component');
    current = join(current, part);
    try { await plainDirectory(current); }
    catch (error) {
      if (error.code !== 'ENOENT' || !create) throw error;
      await mkdir(current); await plainDirectory(current);
    }
  }
  return current;
}

async function tree(root) {
  const files = [];
  async function visit(path) {
    await plainDirectory(path);
    for (const entry of await readdir(path, { withFileTypes: true })) {
      const child = join(path, entry.name);
      if (entry.isSymbolicLink()) throw failure('Linked packaging source is not allowed');
      if (entry.isDirectory()) await visit(child);
      else if (entry.isFile()) files.push(child);
      else throw failure('Packaging source must contain only ordinary files and directories');
    }
  }
  await visit(root); return files.sort();
}

async function adapterInputs(repository) {
  const result = [];
  for (const section of ['src', 'electron', 'ui']) {
    for (const path of await tree(join(repository, adapter, section))) {
      const local = slash(relative(join(repository, adapter), path));
      const extensions = section === 'ui' ? ['.js', '.css', '.html', '.svg', '.png', '.ico', '.icns'] : ['.mjs', '.cjs', '.js'];
      if (!safeRelative(local) || !(extensions.includes(extname(path)) || local === 'src/macos-wireguard.sh') || local.split('/').some(part => part.startsWith('.'))) throw failure(`Unexpected file in client source: ${local}`);
      result.push({ path: `${adapter}/${local}`, target: local, sha256: clientHash(await plainClientFile(path)) });
    }
  }
  for (const name of ['package.json', 'package-lock.json', 'scripts/package-client.mjs', 'scripts/build-engines.mjs', 'scripts/mac-resources.mjs']) {
    const path = `${adapter}/${name}`;
    result.push({ path, sha256: clientHash(await plainClientFile(join(repository, path))) });
  }
  return result.sort((a, b) => a.path.localeCompare(b.path));
}

async function canonicalInputs(repository, engine) {
  const expected = engine.manifest.inputs;
  if (!Array.isArray(expected)) throw failure('Client engine provenance is missing');
  const paths = [];
  for (const item of clientPackages) {
    const prefix = `${item.source}/`;
    paths.push(prefix + 'package.json', prefix + 'tsconfig.json');
    for (const path of await tree(join(repository, item.source, 'src'))) if (path.endsWith('.ts') && !path.endsWith('.test.ts')) paths.push(slash(relative(repository, path)));
  }
  paths.push(`${adapter}/package-lock.json`, `${adapter}/scripts/build-engines.mjs`);
  paths.sort();
  if (JSON.stringify(paths) !== JSON.stringify(expected.map(item => item.path).sort())) throw sourceChanged();
  const actual = [];
  for (const path of paths) actual.push({ path, sha256: clientHash(await plainClientFile(join(repository, path))) });
  for (const item of expected) if (actual.find(other => other.path === item.path)?.sha256 !== item.sha256) throw sourceChanged();
  return actual;
}

async function snapshot(repository, engine) {
  const adapterFiles = await adapterInputs(repository), canonical = await canonicalInputs(repository, engine);
  return { adapterFiles, canonical, digest: clientHash(JSON.stringify({ adapterFiles, canonical, engineManifestDigest: engine.manifestDigest })) };
}

export async function verifyPackageStage(stage) {
  const root = resolve(stage.stageRoot), app = join(root, 'app');
  await plainDirectory(root);
  const manifest = JSON.parse(await plainClientFile(join(root, 'stage-manifest.json')));
  if (manifest.kind !== 'qp-tunnel-client-stage' || manifest.schemaVersion !== 1 || !Array.isArray(manifest.files)) throw failure('Invalid client stage manifest');
  await verifyApplicationFiles(app, manifest.files);
  return manifest;
}

export async function verifyApplicationFiles(app, inventory) {
  if (!Array.isArray(inventory)) throw failure('Missing client file inventory');
  const expected = new Map();
  for (const file of inventory) {
    if (!safeRelative(file.path) || !/^[a-f0-9]{64}$/.test(file.sha256) || expected.has(file.path)) throw failure('Invalid staged file inventory');
    expected.set(file.path, file.sha256);
  }
  const files = await tree(app);
  if (files.length !== expected.size) throw failure('Unexpected or missing staged client file');
  for (const path of files) if (expected.get(slash(relative(app, path))) !== clientHash(await plainClientFile(path))) throw failure('Staged client file changed');
  return { verifiedFiles: files.length };
}

/** No source-root or arbitrary dependency paths: only this repository's canonical build. */
export async function stageClientPackage({ repository = clientRepository, buildEngines = buildClientEngines, afterCopy, ...unsupported } = {}) {
  if (Object.keys(unsupported).length) throw failure('Unsupported client staging option; external source roots are forbidden');
  const root = resolve(repository);
  await plainDirectory(root);
  // Preflight output parents before the engine builder or a file copy can write.
  for (const name of ['.state', 'dist']) {
    try { await directory(root, [name]); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  const built = await buildEngines({ repository: root });
  const engineBase = join(root, '.state', 'client-engines') + sep;
  if (!same(resolve(built.root).slice(0, engineBase.length), engineBase)) throw failure('Client engines must be built inside the canonical repository cache');
  const engine = await verifyClientArtifacts(built.root, built.manifestDigest), initial = await snapshot(root, engine);
  const base = await directory(root, ['.state', 'client-package-stages'], true), stageRoot = join(base, `stage-${randomUUID()}`);
  await mkdir(stageRoot); await directory(stageRoot, ['app'], true);
  const app = join(stageRoot, 'app'), inventory = [];
  async function put(name, bytes) {
    if (!safeRelative(name)) throw failure('Invalid staged path');
    await directory(app, name.split('/').slice(0, -1), true);
    await writeFile(join(app, name), bytes, { flag: 'wx' }); inventory.push({ path: name, sha256: clientHash(bytes) });
  }
  for (const file of initial.adapterFiles.filter(item => item.target)) {
    const bytes = await plainClientFile(join(root, file.path));
    if (clientHash(bytes) !== file.sha256) throw sourceChanged();
    await put(file.target, bytes);
  }
  const dependencies = {};
  for (const item of clientPackages) {
    const metadata = JSON.parse(await plainClientFile(join(engine.root, 'node_modules', item.name, 'package.json')));
    if (!/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(metadata.version) || metadata.scripts || metadata.dependencies || metadata.devDependencies) throw failure('Unexpected public engine dependency closure');
    dependencies[item.name] = metadata.version;
  }
  for (const file of engine.manifest.files) {
    if (!clientPackages.some(item => file.path.startsWith(`node_modules/${item.name}/`)) || !/\.(?:js|d\.ts|json)$/.test(file.path)) throw failure('Unexpected compiled engine file');
    if (file.path.endsWith('.d.ts')) continue; // Build declarations are not runtime dependencies.
    const bytes = await plainClientFile(join(engine.root, file.path));
    if (clientHash(bytes) !== file.sha256) throw sourceChanged();
    await put(file.path, bytes);
  }
  const metadata = JSON.parse(await plainClientFile(join(root, adapter, 'package.json')));
  if (!/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(metadata.version)) throw failure('Invalid client package version');
  await put('package.json', JSON.stringify({ name: 'qpjoy-connect', productName, version: metadata.version, private: true, type: 'module', main: 'electron/main.mjs',
    description: 'QPJoy private access client', author: 'QPJoy', dependencies }, null, 2) + '\n');
  if (afterCopy) await afterCopy({ stageRoot, app });
  await verifyClientArtifacts(engine.root, engine.manifestDigest);
  if ((await snapshot(root, engine)).digest !== initial.digest) throw sourceChanged();
  const manifest = { schemaVersion: 1, kind: 'qp-tunnel-client-stage', sourceDigest: initial.digest, engineManifestDigest: engine.manifestDigest,
    engineSourceDigest: engine.manifest.sourceDigest, inputs: initial.adapterFiles.map(({ target, ...item }) => item), canonicalInputs: initial.canonical,
    dependencies, files: inventory.sort((a, b) => a.path.localeCompare(b.path)) };
  await writeFile(join(stageRoot, 'stage-manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' });
  const result = { repository: root, stageRoot, app, engine, snapshot: initial, manifest };
  await verifyPackageStage(result); return result;
}

export async function resolveClientElectron(repository = clientRepository) {
  const require = createRequire(join(repository, 'packages/launcher-desktop/package.json'));
  const metadataPath = require.resolve('electron/package.json'), metadata = JSON.parse(await plainClientFile(metadataPath));
  if (metadata.version !== '45.5.0') throw failure('Connect requires the repository-pinned Electron 45.5.0');
  // On macOS require('electron') points inside Electron.app/Contents/MacOS;
  // electron-builder needs the complete dist root, including the .app bundle.
  const dist = join(dirname(metadataPath), 'dist'); await plainDirectory(dist);
  if ((await plainClientFile(join(dist, 'version'))).toString().trim().replace(/^v/, '') !== metadata.version) throw failure('Electron installation version mismatch');
  const executable = join(dist, process.platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron' : 'electron.exe');
  await plainClientFile(executable);
  return { dist, version: metadata.version };
}

/** electron-builder 26.15.3 may match '-' against a certificate name before
 * invoking its supported mac.sign hook. Keep the normal signing order, but
 * never pass that identity/keychain/profile to the actual signer. */
export async function signMacAdHoc(options, { sign } = {}) {
  if (options?.platform !== 'darwin' || !isAbsolute(options.app ?? '') || !options.app.endsWith('.app')) throw failure('Ad-hoc signing requires the generated macOS app bundle');
  let signer = sign;
  if (!signer) {
    const require = createRequire(import.meta.url);
    if (require('@electron/osx-sign/package.json').version !== '1.3.3') throw failure('Connect requires the locked @electron/osx-sign 1.3.3');
    signer = require('@electron/osx-sign').signAsync;
  }
  // Preserve the pinned tools' existing ad-hoc signatures and byte digests.
  const pinnedTool = file => /^Contents\/Resources\/wireguard\/darwin-(arm64|x64)\/(wg|wireguard-go)$/.test(slash(relative(options.app, file)));
  const ignore = [...(Array.isArray(options.ignore) ? options.ignore : options.ignore ? [options.ignore] : []), pinnedTool];
  return signer({ app: options.app, platform: 'darwin', type: options.type, version: options.version,
    identity: '-', identityValidation: false, preEmbedProvisioningProfile: false,
    strictVerify: options.strictVerify, preAutoEntitlements: options.preAutoEntitlements, ignore,
    optionsForFile: file => ({ entitlements: options.optionsForFile?.(file)?.entitlements, hardenedRuntime: false, timestamp: 'none' }) });
}

export function clientBuilderConfiguration({ plan, stageRoot, outputRoot, electron, networkResources }) {
  if (![stageRoot, outputRoot, electron?.dist].every(value => typeof value === 'string' && isAbsolute(value))) throw failure('Builder paths must be absolute');
  if (plan.platform === 'darwin' && (!networkResources || networkResources.arch !== plan.arch || !isAbsolute(networkResources.directory) || networkResources.target !== `wireguard/darwin-${plan.arch}`)) throw failure('Mac packaging requires the pinned network resources');
  return { appId: 'com.qpjoy.connect', productName, executableName: productName, extends: null, asar: false,
    directories: { app: join(stageRoot, 'app'), output: outputRoot, buildResources: join(stageRoot, 'app/ui/assets') },
    electronDist: electron.dist, electronVersion: electron.version, npmRebuild: false, nodeGypRebuild: false, buildDependenciesFromSource: false,
    files: ['package.json', 'src/**/*', 'electron/**/*', 'ui/**/*', 'node_modules/**/*'],
    extraResources: plan.platform === 'darwin' ? [{ from: networkResources.directory, to: networkResources.target }] : [], extraFiles: [],
    publish: null, forceCodeSigning: false, artifactName: 'QP-Tunnel-Connect-${version}-${os}-${arch}.${ext}',
    mac: { target: plan.platform === 'darwin' ? plan.targets.map(target => ({ target, arch: [plan.arch] })) : ['dir'], identity: '-', notarize: false,
      sign: options => signMacAdHoc(options), timestamp: 'none',
      hardenedRuntime: false, category: 'public.app-category.utilities', icon: join(stageRoot, 'app/ui/assets/qpjoy-icon.png') },
    win: { target: plan.platform === 'win32' ? plan.targets.map(target => ({ target, arch: [plan.arch] })) : ['dir'],
      icon: join(stageRoot, 'app/ui/assets/qpjoy-icon.ico'), signAndEditExecutable: false },
    dmg: { sign: false, writeUpdateInfo: false } };
}

/** Builder runs in an isolated child; inherited CI signing/publishing credentials
 * and Node/Electron source overrides never enter that process. */
export function packagingEnvironment(env = process.env, { platform = process.platform } = {}) {
  const allow = new Set(['path', 'systemroot', 'windir', 'comspec', 'pathext', 'home', 'userprofile', 'localappdata', 'appdata', 'temp', 'tmp', 'tmpdir',
    'username', 'user', 'logname', 'lang', 'lc_all', 'lc_ctype', 'shell', 'programfiles', 'programfiles(x86)', 'programdata', 'number_of_processors']);
  const clean = Object.fromEntries(Object.entries(env).filter(([name]) => allow.has(name.toLowerCase())));
  if (platform === 'win32') {
    const find = key => Object.entries(env).find(([name]) => name.toLowerCase() === key)?.[1];
    const systemRoot = find('systemroot') ?? find('windir') ?? 'C:\\Windows';
    if (!win32.isAbsolute(systemRoot) || /[\x00-\x1f";]/.test(systemRoot)) throw failure('Invalid Windows system directory');
    const inherited = (find('path') ?? '').split(';').filter(value => win32.isAbsolute(value) && !/[\x00-\x1f"]/.test(value));
    for (const name of Object.keys(clean)) if (name.toLowerCase() === 'path') delete clean[name];
    clean.PATH = [...new Set([win32.join(systemRoot, 'System32'), win32.join(systemRoot, 'System32/WindowsPowerShell/v1.0'), ...inherited])].join(';');
    clean.NoDefaultCurrentDirectoryInExePath = '1';
  }
  return { ...clean, CSC_IDENTITY_AUTO_DISCOVERY: 'false' };
}

async function worker(requestPath) {
  const request = JSON.parse(await plainClientFile(requestPath));
  const plan = packagingPlan(request.plan), stageRoot = dirname(requestPath);
  if (request.schemaVersion !== 1 || !same(resolve(request.stageRoot), stageRoot)) throw failure('Invalid packaging worker request');
  await verifyPackageStage({ stageRoot });
  const require = createRequire(import.meta.url), metadata = require('electron-builder/package.json');
  if (metadata.version !== '26.15.3') throw failure('Connect requires electron-builder 26.15.3');
  const { build, Platform, Arch } = require('electron-builder');
  if (plan.platform === 'darwin') await verifyMacClientResources(request.networkResources.directory, request.networkResources);
  const config = clientBuilderConfiguration({ plan, stageRoot, outputRoot: request.outputRoot, electron: request.electron, networkResources: request.networkResources });
  await build({ projectDir: join(stageRoot, 'app'), targets: new Map([[plan.platform === 'darwin' ? Platform.MAC : Platform.WINDOWS, new Map([[Arch[plan.arch], plan.targets]])]]), config, publish: 'never' });
}

function runWorker(requestPath) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [here, '--build-worker', requestPath], { shell: false, windowsHide: true, stdio: 'inherit', env: packagingEnvironment() });
    child.once('error', reject); child.once('exit', code => code === 0 ? resolvePromise() : reject(failure(`Client builder exited with code ${code}`)));
  });
}

export async function packageClient({ repository = clientRepository, mode = 'dist', platform = process.platform, arch = process.arch, run = runWorker, ...unsupported } = {}) {
  if (Object.keys(unsupported).length) throw failure('Unsupported packaging option');
  const plan = packagingPlan({ platform, arch, mode }), electron = await resolveClientElectron(repository);
  const networkResources = platform === 'darwin' ? await prepareMacClientResources({ repository, arch }) : null;
  const stage = await stageClientPackage({ repository });
  const dist = await directory(resolve(repository), ['dist'], true), outputRoot = join(dist, `qpjoy-connect-${platform}-${arch}-${Date.now()}-${randomUUID()}`);
  await mkdir(outputRoot);
  const requestPath = join(stage.stageRoot, 'build-request.json');
  await writeFile(requestPath, JSON.stringify({ schemaVersion: 1, stageRoot: stage.stageRoot, outputRoot, electron, plan, networkResources }) + '\n', { flag: 'wx' });
  await run(requestPath);
  await verifyPackageStage(stage); await verifyClientArtifacts(stage.engine.root, stage.engine.manifestDigest);
  if ((await snapshot(stage.repository, stage.engine)).digest !== stage.snapshot.digest) throw sourceChanged();
  const applicationRoot = join(outputRoot, plan.applicationRoot);
  const inventory = stage.manifest.files;
  await verifyApplicationFiles(applicationRoot, inventory);
  if (networkResources) {
    await verifyMacClientResources(networkResources.directory, networkResources);
    await verifyMacClientResources(join(dirname(applicationRoot), networkResources.target), networkResources);
  }
  const executableHash = clientHash(await plainClientFile(join(outputRoot, plan.executable)));
  const artifacts = [];
  for (const entry of await readdir(outputRoot, { withFileTypes: true })) if (entry.isFile() && /\.(zip|dmg)$/.test(entry.name)) artifacts.push({ path: entry.name, sha256: clientHash(await plainClientFile(join(outputRoot, entry.name))) });
  if (mode === 'dist' && plan.targets.some(target => !artifacts.some(file => file.path.endsWith(`.${target}`)))) throw failure('A requested distributable is missing');
  const manifest = { ...plan, kind: 'qp-tunnel-client-package', createdAt: new Date().toISOString(), sourceDigest: stage.manifest.sourceDigest,
    engineManifestDigest: stage.manifest.engineManifestDigest, engineSourceDigest: stage.manifest.engineSourceDigest, electronVersion: electron.version, builderVersion: '26.15.3',
    sourceMode: 'canonical-repository', runtimeMode: 'packaged', dependencies: stage.manifest.dependencies, executableSha256: executableHash, files: inventory, artifacts,
    ...(networkResources ? { networkResources: { ...networkResources, directory: undefined } } : {}) };
  await writeFile(join(outputRoot, 'client-build-manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' });
  return { outputRoot, manifest };
}

if (process.argv[1] && resolve(process.argv[1]) === here) {
  const args = process.argv.slice(2);
  if (args.length === 2 && args[0] === '--build-worker') await worker(resolve(args[1]));
  else if (args.length === 1 && ['--help', '-h'].includes(args[0])) console.log('用法：npm run connect:pack（当前平台/架构的可运行目录）\n      npm run connect:dist（macOS DMG+ZIP / Windows ZIP）\n仅从本仓源码构建；不跨平台、不公证、不发布。');
  else {
    if (args.length > 1 || (args.length === 1 && args[0] !== '--dir')) throw failure('Only --dir or --help is supported; external sources and cross builds are forbidden');
    const result = await packageClient({ mode: args[0] === '--dir' ? 'dir' : 'dist' });
    console.log(JSON.stringify({ packaged: true, outputRoot: result.outputRoot, platform: result.manifest.platform, arch: result.manifest.arch, mode: result.manifest.mode, signing: result.manifest.signing }));
  }
}
