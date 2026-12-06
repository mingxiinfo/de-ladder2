import { spawn } from 'node:child_process';
import { join, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { packagingPlan, verifyApplicationFiles } from './package-client.mjs';
import { clientHash, plainClientFile } from '../src/client-artifacts.mjs';

export function smokeInvocation({ root, output, manifest, platform = process.platform, arch = process.arch, env = process.env }) {
  if (!root || !output || !isAbsolute(root) || !isAbsolute(output)) throw new Error('Pass absolute artifact root and screenshot output directory');
  let executable;
  if (manifest.kind === 'qp-tunnel-client-package') {
    const expected = packagingPlan({ platform: manifest.platform, arch: manifest.arch, mode: manifest.mode, hostPlatform: platform, hostArch: arch });
    // Keep previously produced, exactly named packages inspectable after the display-name change.
    if (manifest.productName === 'QP Tunnel Connect') {
      for (const key of ['productName', 'executable', 'applicationRoot', 'appDirectory']) expected[key] = expected[key].replaceAll('QP Tunnel', 'QP Tunnel Connect');
    }
    if (manifest.schemaVersion !== 1 || manifest.runtimeMode !== 'packaged' || manifest.sourceMode !== 'canonical-repository'
        || manifest.productName !== expected.productName
        || manifest.executable !== expected.executable || manifest.applicationRoot !== expected.applicationRoot || manifest.appDirectory !== expected.appDirectory
        || !/^[a-f0-9]{64}$/.test(manifest.executableSha256)) throw new Error('Unexpected client package manifest');
    executable = expected.executable;
  } else {
    executable = manifest.executable ?? 'electron.exe';
    if (platform !== 'win32' || (manifest.platform && manifest.platform !== platform) || (manifest.arch && manifest.arch !== arch)
        || !['QP Tunnel Connect.exe', 'QPJoy Connect.exe', 'electron.exe'].includes(executable)) throw new Error('Unexpected legacy client executable');
  }
  const clean = { ...env };
  for (const name of Object.keys(clean)) if (/^(ELECTRON_RUN_AS_NODE|NODE_OPTIONS|NODE_PATH|QP_TUNNEL_SOURCE_ROOT)$/i.test(name)) delete clean[name];
  return { executable: join(root, executable), args: [`--native-ui-smoke-output=${output}`], options: { env: clean, shell: false, windowsHide: true, stdio: 'inherit' } };
}

export async function runClientSmoke(root, output) {
  const manifest = JSON.parse(await plainClientFile(join(root, 'client-build-manifest.json')));
  const invocation = smokeInvocation({ root, output, manifest });
  if (manifest.kind === 'qp-tunnel-client-package') await verifyApplicationFiles(join(root, manifest.applicationRoot), manifest.files);
  const executable = await plainClientFile(invocation.executable);
  if (manifest.kind === 'qp-tunnel-client-package' && clientHash(executable) !== manifest.executableSha256) throw new Error('Packaged executable hash mismatch');
  return new Promise((resolvePromise, reject) => {
    const child = spawn(invocation.executable, invocation.args, invocation.options);
    const deadline = setTimeout(() => { child.kill(); reject(new Error('Client UI smoke timed out')); }, 45000);
    child.once('error', error => { clearTimeout(deadline); reject(error); });
    child.once('exit', code => { clearTimeout(deadline); code === 0 ? resolvePromise() : reject(new Error(`Client UI smoke exited with code ${code}`)); });
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 4) throw new Error('Pass absolute artifact root and screenshot output directory');
  await runClientSmoke(...process.argv.slice(2));
}
