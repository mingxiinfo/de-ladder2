import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, mkdtemp, readFile, writeFile, rm, link, open } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { buildElevationHelper } from '../scripts/build-elevation-helper.mjs';
import { digest, packageFiles } from '../scripts/verify-runtime-bundle.mjs';
import { loadRuntimeBundle } from '../src/bundle.mjs';
import { launchElevationInvocation, launchElevatedRuntime, startGuardedElevation, windowsIdentity, ElevationRuntime } from '../src/windows-elevation.mjs';

const execute = promisify(execFile);
const root = fileURLToPath(new URL('../../../', import.meta.url));
async function put(file, value) { await mkdir(dirname(file), { recursive: true }); await writeFile(file, value); }

test('branded elevation launches only its helper with the protected descriptor and no caller-selected Node or worker', () => {
  const helper = 'C:\\QP Tunnel 中文\\payload\\elevation\\QP Tunnel.exe';
  const invocation = launchElevationInvocation({ helper, helperDigest: 'b'.repeat(64), configDigest: 'c'.repeat(64), node: 'ignored-node.exe', worker: 'ignored-worker.mjs', descriptor: 'C:\\state space\\file.json', digest: 'a'.repeat(64) });
  const script = Buffer.from(invocation.args.at(-1), 'base64').toString('utf16le');
  const encoded = /FromBase64String\('([^']+)'\)/.exec(script)[1];
  const value = JSON.parse(Buffer.from(encoded, 'base64'));
  assert.equal(value.node, helper);
  assert.equal(value.helperDigest, 'b'.repeat(64));
  assert.equal(value.configDigest, 'c'.repeat(64));
  assert.equal(value.args, '"--descriptor" "C:\\state space\\file.json" "--digest" "' + 'a'.repeat(64) + '"');
  assert.doesNotMatch(value.args, /ignored-node|ignored-worker/);
  assert.match(script, /-Verb RunAs -WindowStyle Hidden -PassThru/);
  assert.match(script, /COR_.*CORECLR_.*COMPLUS_/);
  const authorization = { appName: 'QP Tunnel', publisher: 'unknown', development: true };
  const runtime = new ElevationRuntime({}, {}, { elevationHelper: { authorization } }, { localRuntime: {} });
  assert.deepEqual(runtime.elevationStatus().authorization, authorization);
});

test('real unsigned Windows helper verifies the entire bundle without UAC or starting Node', { skip: process.platform !== 'win32' || process.arch !== 'x64', timeout: 60000 }, async t => {
  const base = join(root, '.state', 'elevation-helper-tests'); await mkdir(base, { recursive: true });
  const directory = await mkdtemp(join(base, '中文 with spaces-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const packageRoot = join(directory, 'package'), state = join(directory, 'state'); await mkdir(state);
  const built = await buildElevationHelper(packageRoot);
  const nodeBytes = Buffer.from('fixture Node must never be executed or modified');
  await put(join(packageRoot, 'runtime/node.exe'), nodeBytes);
  await put(join(packageRoot, 'packages/launcher-bootstrap/src/windows-elevation-worker.mjs'), 'throw new Error("must not execute");');
  const bundle = { schemaVersion: 1, kind: 'launcher-runtime-bundle', platform: 'win32', arch: 'x64' };
  for (const key of ['coreDir', 'postgresDir', 'dnsDir', 'wireguardDir', 'serviceDir']) { bundle[key] = `payload/${key}`; await mkdir(join(packageRoot, bundle[key])); }
  await put(join(packageRoot, 'runtime-bundle.json'), JSON.stringify(bundle));
  const manifestFile = join(packageRoot, 'package-manifest.json');
  const manifest = { schemaVersion: 1, stage: 'native-runtime', platform: 'win32', arch: 'x64', files: await packageFiles(packageRoot) };
  const manifestBytes = JSON.stringify(manifest); await writeFile(manifestFile, manifestBytes);
  const identity = await windowsIdentity();
  const descriptorFile = join(state, `.elevation-${randomUUID()}.json`);
  const descriptor = { schemaVersion: 1, id: '1'.repeat(32), pipe: `\\\\.\\pipe\\qp-tunnel-elevation-${randomUUID()}`, sid: identity.sid,
    createdAt: Date.now(), parentPid: process.pid, stateDir: state, packageRoot, packageManifestDigest: digest(manifestBytes), developmentMode: 'bundle', expectedRevision: 1, ciphertext: 'YWJj' };
  let descriptorDigest;
  async function saveDescriptor(value = descriptor) { const bytes = JSON.stringify(value); await writeFile(descriptorFile, bytes); descriptorDigest = digest(bytes); }
  async function verify(extra = []) {
    try { await execute(built.executable, ['--verify', '--descriptor', descriptorFile, '--digest', descriptorDigest, ...extra], { windowsHide: true, timeout: 10000 }); return 0; }
    catch (error) { if (Number.isInteger(error.code)) return error.code; throw error; }
  }
  await saveDescriptor();
  await t.test('actual compiled executable and unsigned metadata are intact', async () => {
    assert.equal(await verify(), 0);
    const loaded = await loadRuntimeBundle(join(packageRoot, 'runtime-bundle.json'));
    assert.deepEqual(loaded.elevationHelper.authorization, { appName: 'QP Tunnel', publisher: 'unknown', development: true });
    const ps = `$env:PSModulePath=[IO.Path]::Combine($PSHOME,'Modules');$p=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(built.executable).toString('base64')}'));$f=Get-Item -LiteralPath $p;$s=Get-AuthenticodeSignature -LiteralPath $p;@{description=$f.VersionInfo.FileDescription;product=$f.VersionInfo.ProductName;status=[string]$s.Status}|ConvertTo-Json -Compress`;
    const result = await execute(join(process.env.SystemRoot || 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe'), ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(ps, 'utf16le').toString('base64')], { windowsHide: true });
    const product = JSON.parse(result.stdout); assert.equal(product.description, 'QP Tunnel'); assert.equal(product.product, 'QP Tunnel'); assert.equal(product.status, 'NotSigned');
    assert.deepEqual(await readFile(join(packageRoot, 'runtime/node.exe')), nodeBytes);
  });
  await t.test('unexpected argv, different account, expired descriptor and different package root fail closed', async () => {
    assert.equal(await verify(['--node', 'other.exe']), 2);
    for (const change of [{ sid: identity.sid + '-1' }, { createdAt: Date.now() - 181000 }, { packageRoot: directory }, { arbitrary: 'ignored?' }]) {
      await saveDescriptor({ ...descriptor, ...change }); assert.equal(await verify(), 3);
    }
    await saveDescriptor();
  });
  await t.test('descriptor and manifest digests cannot be replaced', async () => {
    await writeFile(descriptorFile, JSON.stringify(descriptor) + ' '); assert.equal(await verify(), 3); await saveDescriptor();
    await writeFile(manifestFile, manifestBytes + ' '); assert.equal(await verify(), 3); await writeFile(manifestFile, manifestBytes);
  });
  await t.test('changed code, unlisted files, missing files and hard links are rejected before Node', async () => {
    const worker = join(packageRoot, 'packages/launcher-bootstrap/src/windows-elevation-worker.mjs'), original = await readFile(worker);
    await writeFile(worker, 'tampered'); assert.equal(await verify(), 3); await writeFile(worker, original);
    const unknown = join(packageRoot, 'unexpected.js'); await writeFile(unknown, 'unlisted'); assert.equal(await verify(), 3); await rm(unknown);
    await rm(worker); assert.equal(await verify(), 3); await writeFile(worker, original);
    const alias = join(directory, 'node-alias.exe'); await link(join(packageRoot, 'runtime/node.exe'), alias); assert.equal(await verify(), 3); await rm(alias);
    assert.equal(await verify(), 0);
  });
  await t.test('manifest traversal cannot turn the helper into a general launcher', async () => {
    const changed = JSON.stringify({ ...manifest, files: [...manifest.files, { path: '../other.exe', sha256: 'a'.repeat(64) }] });
    await writeFile(manifestFile, changed); await saveDescriptor({ ...descriptor, packageManifestDigest: digest(changed) }); assert.equal(await verify(), 3);
    await writeFile(manifestFile, manifestBytes); await saveDescriptor();
  });
  await t.test('a changed helper is rejected before requesting UAC; malformed branding cannot downgrade to Node', async () => {
    const loaded = await loadRuntimeBundle(join(packageRoot, 'runtime-bundle.json')), original = await readFile(built.executable);
    await writeFile(built.executable, Buffer.concat([original, Buffer.from('changed')]));
    let called = false;
    await assert.rejects(launchElevatedRuntime({ stateDir: state, bundle: loaded, expectedRevision: 1, sid: identity.sid, run: async () => { called = true; } }), /授权组件已变化/);
    assert.equal(called, false); await writeFile(built.executable, original);
    const metadataFile = join(dirname(built.executable), 'helper-manifest.json'), metadata = await readFile(metadataFile);
    await writeFile(metadataFile, 'null'); await assert.rejects(loadRuntimeBundle(join(packageRoot, 'runtime-bundle.json')), /授权组件清单无效/);
    const changed = Buffer.concat([original, Buffer.from('changed together')]);
    await writeFile(built.executable, changed); await writeFile(metadataFile, JSON.stringify({ ...JSON.parse(metadata), sha256: digest(changed) }));
    await assert.rejects(loadRuntimeBundle(join(packageRoot, 'runtime-bundle.json')), /完整运行包清单不符/);
    await writeFile(built.executable, original);
    await writeFile(metadataFile, metadata);
    assert.equal(await verify(), 0);
  });
  await t.test('the actual PowerShell launch guard holds the checked helper until launch returns and releases it on failure', async () => {
    const invocation = launchElevationInvocation({ helper: built.executable, helperDigest: built.metadata.sha256, configDigest: built.metadata.configSha256, descriptor: descriptorFile, digest: descriptorDigest });
    const original = Buffer.from(invocation.args.at(-1), 'base64').toString('utf16le');
    const start = '  $child=Start-Process -FilePath ([string]$v.node) -ArgumentList ([string]$v.args) -Verb RunAs -WindowStyle Hidden -PassThru';
    assert.ok(original.includes(start));
    // Replace only the OS elevation call with a read/write collision check. This
    // executes the real guard and finally block without showing UAC or starting a child.
    const probe = original.replace(start, `  $blocked=$false;try{$writer=[IO.File]::Open([string]$v.node,[IO.FileMode]::Open,[IO.FileAccess]::Write,[IO.FileShare]::ReadWrite);$writer.Dispose()}catch{$blocked=$true}
  if(!$blocked){throw 'helper-not-locked'}
  $directory=[IO.Path]::GetDirectoryName([string]$v.node)
  for($i=0;$i -lt 3;$i++){$moved=$directory+'.rename-test';$renamed=$false;try{[IO.Directory]::Move($directory,$moved);$renamed=$true}catch{};if($renamed){[IO.Directory]::Move($moved,$directory);throw 'helper-directory-not-locked'};$directory=[IO.Path]::GetDirectoryName($directory)}
  throw (New-Object ComponentModel.Win32Exception(1223))`);
    const result = await execute(invocation.command, [...invocation.args.slice(0, -1), Buffer.from(probe, 'utf16le').toString('base64')], { windowsHide: true, timeout: 15000 });
    assert.equal(JSON.parse(result.stdout).status, 'cancelled');
    const helperBytes = await readFile(built.executable); await writeFile(built.executable, helperBytes);
    const badHash = launchElevationInvocation({ helper: built.executable, helperDigest: '0'.repeat(64), configDigest: built.metadata.configSha256, descriptor: descriptorFile, digest: descriptorDigest });
    const badScript = Buffer.from(badHash.args.at(-1), 'base64').toString('utf16le').replace(start, "  throw 'must-not-reach-launch'");
    const rejected = await execute(badHash.command, [...badHash.args.slice(0, -1), Buffer.from(badScript, 'utf16le').toString('base64')], { windowsHide: true, timeout: 15000 });
    assert.equal(JSON.parse(rejected.stdout).status, 'failed');
    await writeFile(built.executable, helperBytes); assert.equal(await verify(), 0);
  });
  await t.test('compiled helper locks reject file replacement and directory rename, allow copies, then release on return', async () => {
    const source = join(directory, 'lock-proof.cs'), executable = join(directory, 'lock-proof.exe');
    await writeFile(source, `using System; using System.IO; using System.Reflection;
class LockProof {
  static int Main(string[] args) {
    Type helper=Assembly.LoadFrom(args[0]).GetType("ElevationHelper");
    BindingFlags flags=BindingFlags.Static|BindingFlags.NonPublic;
    helper.GetMethod("VerifyPackage",flags).Invoke(null,new object[]{args[1],args[2]});
    string node=Path.Combine(args[1],"runtime","node.exe"), directory=Path.Combine(args[1],"payload","coreDir"), moved=directory+".moved";
    bool blocked=false; try { using(FileStream file=File.Open(node,FileMode.Open,FileAccess.Write,FileShare.ReadWrite)){} } catch(IOException){blocked=true;}
    if(!blocked)return 11;
    blocked=false; try { Directory.Move(directory,moved); Directory.Move(moved,directory); } catch(IOException){blocked=true;}
    if(!blocked)return 12;
    string copy=Path.Combine(Path.GetDirectoryName(args[1]),"read-copy.bin"); File.Copy(node,copy); File.Delete(copy);
    int result=(int)helper.GetMethod("Main",flags).Invoke(null,new object[]{new string[]{"--verify","--descriptor",args[3],"--digest",args[4]}});
    if(result!=0)return 13;
    using(FileStream file=File.Open(node,FileMode.Open,FileAccess.Write,FileShare.ReadWrite)){}
    Directory.Move(directory,moved); Directory.Move(moved,directory);
    return 0;
  }
}`);
    const compiler = join(process.env.SystemRoot || 'C:\\Windows', 'Microsoft.NET/Framework64/v4.0.30319/csc.exe');
    await execute(compiler, ['/nologo', '/target:exe', '/platform:x64', '/out:' + executable, source], { windowsHide: true });
    await execute(executable, [built.executable, packageRoot, descriptor.packageManifestDigest, descriptorFile, descriptorDigest], { windowsHide: true, timeout: 10000 });
    assert.equal(await verify(), 0);
  });
  await t.test('the guard runner keeps executable and CLR config locked until ready, releases cancellation and parent EOF', async () => {
    const invocation = launchElevationInvocation({ helper: built.executable, helperDigest: built.metadata.sha256, configDigest: built.metadata.configSha256, descriptor: descriptorFile, digest: descriptorDigest });
    const script = Buffer.from(invocation.args.at(-1), 'base64').toString('utf16le');
    const line = '  $child=Start-Process -FilePath ([string]$v.node) -ArgumentList ([string]$v.args) -Verb RunAs -WindowStyle Hidden -PassThru';
    assert.ok(script.includes(line));
    const fakeStart = { ...invocation, args: [...invocation.args.slice(0, -1), Buffer.from(script.replace(line, '  $child=@{Id=$PID}'), 'utf16le').toString('base64')] };
    const bytes = await readFile(built.executable), config = await readFile(built.executable + '.config');
    const guard = await startGuardedElevation(fakeStart);
    assert.equal(guard.result.status, 'launched');
    try {
      await assert.rejects(writeFile(built.executable, bytes));
      await assert.rejects(writeFile(built.executable + '.config', config));
    } finally { await guard.release(); }
    await writeFile(built.executable, bytes); await writeFile(built.executable + '.config', config);
    const cancelled = await startGuardedElevation({ ...invocation, args: [...invocation.args.slice(0, -1), Buffer.from(script.replace(line, '  throw (New-Object ComponentModel.Win32Exception(1223))'), 'utf16le').toString('base64')] });
    assert.equal(cancelled.result.status, 'cancelled'); await cancelled.release();
    const module = new URL('../src/windows-elevation.mjs', import.meta.url).href;
    const childCode = `const {startGuardedElevation}=await import(${JSON.stringify(module)});const guard=await startGuardedElevation(${JSON.stringify(fakeStart)});console.log(JSON.stringify(guard.result));process.exit(0);`;
    const exited = await execute(process.execPath, ['--input-type=module', '-e', childCode], { windowsHide: true, timeout: 10000 });
    const pid = JSON.parse(exited.stdout).pid;
    // Parent termination can end PowerShell through OS/job cleanup. Observe both
    // process exit and the actual lock release; a PID probe alone is insufficient.
    const waiting = Date.now(); let gone = false, writable, pidGoneMs, unlockedMs;
    for (let attempt = 0; attempt < 100; attempt++) {
      try { process.kill(pid, 0); } catch (error) { if (error.code !== 'ESRCH') throw error; gone = true; pidGoneMs ??= Date.now() - waiting; }
      if (gone) {
        try { writable = await open(built.executable + '.config', 'r+'); unlockedMs = Date.now() - waiting; break; }
        catch (error) { if (!['EBUSY', 'EPERM', 'EACCES'].includes(error.code)) throw error; }
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal(gone, true, 'PowerShell guard must exit when its parent closes stdin');
    assert.ok(writable, 'CLR configuration must become writable after parent exit');
    try { await writable.writeFile(config); } finally { await writable.close(); }
    t.diagnostic(`Parent EOF cleanup: process exited after ${pidGoneMs} ms, config writable after ${unlockedMs} ms.`);
    assert.equal(digest(await readFile(built.executable + '.config')), built.metadata.configSha256); assert.equal(await verify(), 0);
  });
});
