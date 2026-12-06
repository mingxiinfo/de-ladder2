import 'reflect-metadata';
import { createHash } from 'node:crypto';
import { readFile, realpath, readdir } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { assertReviewedSource, installNativePolicy } from './native-policy.mjs';
import { installNativeH2iPolicy } from './h2i-profile.mjs';
import { installNativeDevicePolicy } from './native-device-policy.mjs';

const samePath = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;

export async function verifyNativeCore(coreDir) {
  if (typeof coreDir !== 'string' || !isAbsolute(coreDir)) throw new Error('Native Core requires an explicit absolute artifact directory');
  const root = await realpath(coreDir);
  if (!samePath(root, resolve(coreDir))) throw new Error('Native Core artifact directory is redirected');
  const manifest = JSON.parse(await readFile(join(root, 'core-manifest.json'), 'utf8'));
  assertReviewedSource(manifest);
  if (!Array.isArray(manifest.files)) throw new Error('Native Core artifact manifest is incomplete');
  const expected = new Map();
  for (const file of manifest.files.filter(file => file.path?.startsWith('dist/'))) {
    if (typeof file.path !== 'string' || file.path.includes('\\') || file.path.includes(':')
      || file.path.split('/').some(part => !part || part === '.' || part === '..') || !/^[a-f0-9]{64}$/.test(file.sha256)
      || expected.has(file.path)) throw new Error('Native Core artifact manifest contains an invalid compiled path');
    expected.set(file.path, file.sha256);
  }
  const actual = [];
  async function visit(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isSymbolicLink() || !samePath(await realpath(path), path)) throw new Error('Native Core compiled artifact is redirected');
      if (entry.isDirectory()) await visit(path);
      else if (entry.isFile()) actual.push(path);
      else throw new Error('Native Core compiled artifact contains an unsupported entry');
    }
  }
  const dist = join(root, 'dist');
  if (!samePath(await realpath(dist), dist)) throw new Error('Native Core compiled directory is redirected');
  await visit(dist);
  if (actual.length !== expected.size) throw new Error('Native Core compiled artifact inventory changed');
  for (const path of actual) {
    const name = relative(root, path).split(sep).join('/');
    if (expected.get(name) !== createHash('sha256').update(await readFile(path)).digest('hex')) throw new Error(`Native Core compiled artifact changed: ${name}`);
  }
  for (const path of ['dist/src/index.js', 'dist/src/store/postgres.js', 'dist/src/store/domain.js', 'dist/src/modules/launcher-network/launcher-network.controller.js']) {
    if (!expected.has(path)) throw new Error(`Native Core artifact is missing: ${path}`);
  }
  return root;
}

export async function startNativeCore(configFile = process.env.MX_NATIVE_RUNTIME_CONFIG) {
  if (typeof configFile !== 'string' || !isAbsolute(configFile)) throw new Error('MX_NATIVE_RUNTIME_CONFIG must point to an absolute protected JSON file');
  if (!samePath(await realpath(configFile), resolve(configFile))) throw new Error('Native runtime configuration is redirected');
  const runtime = JSON.parse(await readFile(configFile, 'utf8'));
  const root = await verifyNativeCore(runtime.coreDir);
  // v1 env.ts loads only its first existing candidate. Use the protected JSON
  // as that inert candidate and require credentials to arrive via process ENV.
  process.env.MX_SERVER_ENV_FILE = configFile;
  if (process.env.INTERNAL_STORE_DRIVER !== 'postgres' || !process.env.DATABASE_URL) throw new Error('Native Core requires managed PostgreSQL configuration');
  if (process.env.HOST !== '127.0.0.1') throw new Error('Native Core API must bind to loopback');
  process.env.SITE_SLOT_RUNNER_REMOTE_EXECUTION_ENABLED = 'false';
  process.env.RUNNER_DRY_RUN_DEFAULT = 'true';
  process.env.COREDNS_K8S_APPLY_ENABLED = 'false';
  process.env.GATEWAY_K8S_APPLY_ENABLED = 'false';
  process.env.GATEWAY_HOST_NGINX_APPLY_ENABLED = 'false';
  process.env.MX_LAUNCHER_NETWORK_RUNTIME_SNAPSHOT_INTERVAL_MS = '0';
  delete process.env.MX_SDK_SERVICE_ACCOUNT_SECRETS_JSON;
  delete process.env.MX_SDK_SERVICE_ACCOUNT_SECRETS_FILE;
  const compiled = path => import(pathToFileURL(join(root, 'dist', 'src', path)).href);
  const [{ PostgresStore }, { LauncherNetworkController }, domain, { SdkGatewayController }, { MinCaveService }] = await Promise.all([
    compiled('store/postgres.js'), compiled('modules/launcher-network/launcher-network.controller.js'), compiled('store/domain.js'),
    compiled('modules/sdk-gateway/sdk-gateway.controller.js'),compiled('modules/mincave/mincave.service.js')
  ]);
  const hooks = installNativePolicy({ PostgresStore, LauncherNetworkController, domain, runtime });
  const h2i = installNativeH2iPolicy({ PostgresStore, LauncherNetworkController, SdkGatewayController, MinCaveService, domain, runtime });
  installNativeDevicePolicy({ SdkGatewayController, domain, runtime });
  process.stdout.write(JSON.stringify({ event: 'native.core.policy', ...hooks }) + '\n');
  process.stdout.write(JSON.stringify({ event: 'native.core.h2i_policy', ...h2i }) + '\n');
  await compiled('index.js');
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try { await startNativeCore(); }
  catch (error) {
    // Neither database errors nor malformed protected JSON may echo credentials.
    process.stderr.write(JSON.stringify({ event: 'native.core.start_failed', code: error.code ?? 'NATIVE_CORE_START_FAILED' }) + '\n');
    process.exitCode = 1;
  }
}
