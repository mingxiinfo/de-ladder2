import { cp, mkdir, readFile, writeFile, readdir, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { verifyCore } from '../../launcher-runtime/src/config.mjs';
import { OPENVPN_WINDOWS_ARTIFACT } from '../../launcher-runtime/src/windows-openvpn.mjs';
import { buildElevationHelper } from './build-elevation-helper.mjs';
import { prepareClientEngines } from '../../../scripts/lib/engine-artifacts.mjs';

if (process.platform !== 'win32') throw new Error('此打包命令只为当前 Windows 平台收集已验证的 Node 运行时。');
if (Number(process.versions.node.split('.')[0]) < 22 || (Number(process.versions.node.split('.')[0]) === 22 && Number(process.versions.node.split('.')[1]) < 12)) throw new Error('便携包要求 Node.js 22.12+。');
const run = promisify(execFile);
const root = fileURLToPath(new URL('../../../', import.meta.url));
const packageRoot = fileURLToPath(new URL('../', import.meta.url));
const options = {};
const args = process.argv.slice(2);
while (args.length) {
  const flag = args.shift();
  if (flag === '--engine-offline' && !options[flag]) { options[flag] = true; continue; }
  if (!['--core-dir','--postgres-dir','--v1-root','--engine-cache-dir'].includes(flag) || !args.length || args[0].startsWith('--') || options[flag]) throw new Error('用法：package-windows.mjs --core-dir <Core制品> --postgres-dir <已校验PG目录> [--engine-offline] [--engine-cache-dir <缓存>] [--v1-root <可选旧版只读来源>]');
  options[flag] = resolve(args.shift());
}
if (!options['--core-dir'] || !options['--postgres-dir']) throw new Error('必须提供已构建 Core 和 PostgreSQL。');
const core = await verifyCore(options['--core-dir']);
if (core.build.platform !== process.platform || core.build.arch !== process.arch) throw new Error('Core 平台不匹配。');
const downloads = join(root,'.state','downloads');
const artifactInventory = JSON.parse(await readFile(join(root,'inventory','launcher-runtime-artifacts.json'),'utf8'));
const digest = async path => createHash('sha256').update(await readFile(path)).digest('hex');
for (const artifact of artifactInventory.artifacts) {
  if (await digest(join(downloads,new URL(artifact.url).pathname.split('/').at(-1))) !== artifact.sha256) throw new Error(`下载源校验失败：${artifact.id}`);
}
const openvpnArtifact = artifactInventory.artifacts.find(artifact => artifact.id === OPENVPN_WINDOWS_ARTIFACT.id);
if (!openvpnArtifact || openvpnArtifact.sha256 !== OPENVPN_WINDOWS_ARTIFACT.sha256 || openvpnArtifact.url !== OPENVPN_WINDOWS_ARTIFACT.url
    || openvpnArtifact.version !== OPENVPN_WINDOWS_ARTIFACT.version) throw new Error('OpenVPN 制品清单与执行器固定版本不符。');
const postgresVersion = await run(join(options['--postgres-dir'],'bin','postgres.exe'),['--version'],{windowsHide:true});
if (!/16\.16\b/.test(postgresVersion.stdout)) throw new Error('PostgreSQL 版本与清单不符。');
const engineArtifacts = await prepareClientEngines({ platform: process.platform, arch: process.arch, engines: ['wireguard'],
  sourceRoot: options['--v1-root'], cacheDir: options['--engine-cache-dir'], offline: Boolean(options['--engine-offline']) });
const wgSource = engineArtifacts.packages.find(entry => entry.engine === 'wireguard').resourcesDirectory;
for (const [file,hash] of Object.entries({'wireguard.exe':'34947bf9c4afe05c5223ebf151458e7dd3bf0fa05144413a1e0143b056109c51','wg.exe':'ca153177e2bfaa144f69c433b685c4c26630473909e18c56e88509f48277a790'})) {
  if (await digest(join(wgSource,file)) !== hash) throw new Error(`WireGuard 平台制品与执行器固定版本不符：${file}`);
}
const metadata = JSON.parse(await readFile(join(packageRoot,'package.json'),'utf8'));
const stamp = new Date().toISOString().replace(/[-:.TZ]/g,'');
const name = `launcher-internal-win32-${process.arch}-${metadata.version}-${stamp}`;
const destination = join(root,'dist',name);
await mkdir(destination,{recursive:true});
for (const directory of ['src','ui','examples','native']) {
  await cp(join(packageRoot,directory),join(destination,'packages','launcher-bootstrap',directory),{recursive:true,errorOnExist:true,force:false});
}
await cp(join(packageRoot,'package.json'),join(destination,'packages','launcher-bootstrap','package.json'));
await mkdir(join(destination,'packages','launcher-bootstrap','scripts'),{recursive:true});
await cp(join(packageRoot,'scripts','verify-runtime-bundle.mjs'),join(destination,'packages','launcher-bootstrap','scripts','verify-runtime-bundle.mjs'));
for (const entry of ['src','electron','package.json']) {
  await cp(join(root,'packages','launcher-desktop',entry),join(destination,'packages','launcher-desktop',entry),{recursive:true,errorOnExist:true,force:false});
}
await cp(join(root,'console','brand'),join(destination,'console','brand'),{recursive:true,errorOnExist:true,force:false});
const runtimeRoot = join(root,'packages','launcher-runtime');
for (const entry of ['src','ui','node_modules','package.json','package-lock.json']) {
  await cp(join(runtimeRoot,entry),join(destination,'packages','launcher-runtime',entry),{recursive:true,errorOnExist:true,force:false});
}
await mkdir(join(destination,'console','ui-design','dist'),{recursive:true});
for (const name of ['styles.css','tokens.css','select.css','select.js']) {
  await cp(join(root,'console','ui-design','dist',name),join(destination,'console','ui-design','dist',name));
}
await mkdir(join(destination,'inventory'),{recursive:true});
await cp(join(root,'inventory','launcher-reuse.json'),join(destination,'inventory','launcher-reuse.json'));
await cp(join(root,'inventory','launcher-runtime-artifacts.json'),join(destination,'inventory','launcher-runtime-artifacts.json'));
await cp(join(root,'inventory','client-engine-artifacts.json'),join(destination,'inventory','client-engine-artifacts.json'));
await writeFile(join(destination,'inventory','client-engine-receipt.json'),JSON.stringify({schemaVersion:1,
  manifestDigest:engineArtifacts.manifestDigest,platform:process.platform,arch:process.arch,
  packages:engineArtifacts.packages.map(({engine,name,version,files})=>({engine,name,version,files}))},null,2)+'\n');
await mkdir(join(destination,'runtime'),{recursive:true});
await cp(process.execPath,join(destination,'runtime','node.exe'));
await cp(process.execPath,join(destination,'runtime','qp-gateway.exe'));
// Preserve Node's complete bundled third-party license, not only its top-level MIT notice.
await cp(join(dirname(process.execPath),'LICENSE'),join(destination,'runtime','NODE-LICENSE.txt'));
await buildElevationHelper(destination, { root });
await cp(options['--core-dir'],join(destination,'payload','core'),{recursive:true,errorOnExist:true,force:false});
// Keep the complete server tools/libraries/share tree and licenses. pgAdmin,
// StackBuilder, SDK headers and documentation are not server runtime inputs.
for (const entry of ['bin','lib','share','server_license.txt','commandlinetools_3rd_party_licenses.txt']) {
  await cp(join(options['--postgres-dir'],entry),join(destination,'payload','postgresql',entry),{recursive:true,errorOnExist:true,force:false});
}
await mkdir(join(destination,'payload','dns'),{recursive:true});
await cp(join(root,'.state','runtimes','coredns','coredns.exe'),join(destination,'payload','dns','coredns.exe'));
await cp(join(downloads,'CoreDNS-LICENSE.txt'),join(destination,'payload','dns','LICENSE.txt'));
await mkdir(join(destination,'payload','service'),{recursive:true});
await cp(join(downloads,'WinSW-x64.exe'),join(destination,'payload','service','WinSW-x64.exe'));
await cp(join(downloads,'WinSW-LICENSE.txt'),join(destination,'payload','service','LICENSE.txt'));
await mkdir(join(destination,'payload','wireguard'),{recursive:true});
for (const file of ['wireguard.exe','wg.exe','COPYING']) await cp(join(wgSource,file),join(destination,'payload','wireguard',file));
await mkdir(join(destination,'payload','openvpn'),{recursive:true});
await cp(join(downloads,OPENVPN_WINDOWS_ARTIFACT.filename),join(destination,'payload','openvpn',OPENVPN_WINDOWS_ARTIFACT.filename));
await writeFile(join(destination,'payload','openvpn','THIRD-PARTY-NOTICE.txt'),`OpenVPN ${OPENVPN_WINDOWS_ARTIFACT.version}\r\n\r\nThis directory preserves the complete, unmodified official Windows installer, including its license.txt, COPYING.html, COPYING.md and LICENSE-OpenSSL.txt files. No license text has been substituted. The installer is included as an installation input; packaging does not execute it.\r\n\r\nSource: ${OPENVPN_WINDOWS_ARTIFACT.url}\r\nSHA-256: ${OPENVPN_WINDOWS_ARTIFACT.sha256}\r\nAuthenticode signer verified at acquisition: ${OPENVPN_WINDOWS_ARTIFACT.signer}\r\n`,'utf8');
await writeFile(join(destination,'runtime-bundle.json'),JSON.stringify({schemaVersion:1,kind:'launcher-runtime-bundle',platform:process.platform,arch:process.arch,
  coreDir:'payload/core',postgresDir:'payload/postgresql',dnsDir:'payload/dns',wireguardDir:'payload/wireguard',openvpnDir:'payload/openvpn',serviceDir:'payload/service'},null,2)+'\n');
const starter = `@echo off\r\nsetlocal\r\n"%~dp0runtime\\node.exe" "%~dp0packages\\launcher-bootstrap\\src\\cli.mjs" serve --state-dir "%LOCALAPPDATA%\\QPJoy\\LauncherBootstrap" --open\r\nif errorlevel 1 pause\r\n`;
await writeFile(join(destination,'Start.cmd'),starter,'ascii');
await writeFile(join(destination,'README.txt'),`QP Tunnel Internal Windows ${metadata.version}\r\n\r\n解压到本机目录，运行 Start.cmd，安装时按 Windows 弹窗授权，浏览器会打开本机控制台。随包携带 Node ${process.versions.node}、Core、Identity、PostgreSQL、WireGuard 和 OpenVPN 官方安装包，无需另装 Node/npm 或访问 v1 仓库。\r\n\r\n安装分为三步：\r\n1. 连接服务器：填写 Domestic 公网 IP 或域名、SSH 登录信息，并设置初始管理员密码。首次连接须核对 SSH 公钥指纹后点击“信任此服务器”。端口、数据目录和网段已有默认值，可在高级设置修改。\r\n2. 安装：点击“开始安装”，依次完成本机与 SSH 检查、初始化、站点网络部署和常驻服务安装。失败原因及重试入口会在当前页面显示。\r\n3. 连接：复制公网入口、下载 H2I 连接资料；后台服务与站点隧道分别显示实际状态。完成安装不代表已经通过公网 H2I 验收。\r\n\r\n连接协议可选 WireGuard 或 OpenVPN，指本机 Internal 与公网 Domestic 之间的回传隧道；QP Tunnel Connect / H2I 客户端接入仍使用 WireGuard。OpenVPN 首次安装会执行随包的官方 MSI 并安装网络驱动。\r\n\r\nSSH 密码默认使用 Windows 用户级加密保存，可在界面取消保存或清除；不写入配置、草稿、任务记录或命令行；也可选择密钥文件或本机 SSH 身份。初始管理员密码仅在首次初始化时使用，成功写入数据库后删除初始化密码文件。部署密钥及数据库材料保存在所选数据目录。默认数据目录位于 C:\\ProgramData\\QPJoyLauncher-部署标识；安装时验证完整包并将固定程序放入 Program Files 保护目录。\r\n\r\n这是未签名的开发测试包。源码实现、自动化检查、本机实测与真实公网验收分别记录，未完成的系统安装及公网 H2I 验收不会标为通过；以控制台当前检查和 package-manifest.json 的 verification 为准。\r\n关闭或刷新网页不会中断后台安装。关闭启动窗口会中断尚未交接的进程；完成常驻服务交接后由 Windows SCM 管理，关闭启动窗口不会停止它。若已运行旧包，先在旧启动窗口按 Ctrl+C，再运行本包 Start.cmd；刷新旧网页不会更新程序。已保存配置保留，标签页仅恢复非密码草稿。\r\n\r\n完整性清单：package-manifest.json。Node 完整许可证：runtime/NODE-LICENSE.txt。其他运行组件许可证随 payload 和各 node_modules 包分发；OpenVPN 保留完整官方 MSI 中的原始许可文件，说明见 payload/openvpn/THIRD-PARTY-NOTICE.txt。版本及官方来源见 inventory/launcher-runtime-artifacts.json。\r\n`,'utf8');
const files=[];
async function collect(directory) {
  for (const item of await readdir(directory)) {
    const path=join(directory,item);
    if ((await stat(path)).isDirectory()) await collect(path);
    else files.push({path:relative(destination,path).replaceAll('\\','/'),sha256:createHash('sha256').update(await readFile(path)).digest('hex')});
  }
}
await collect(destination);
await writeFile(join(destination,'package-manifest.json'),JSON.stringify({schemaVersion:1,stage:'native-runtime',installationImplemented:true,
  capabilities:{installationOrchestrator:true,localCoreIdentity:true,postgresql:true,systemServiceInstaller:true,domesticInstaller:true,windowsSiteNetwork:true,
    siteProtocols:['wireguard','openvpn'],h2iProtocol:'wireguard',sshPassword:true,explicitHostKeyTrust:true,clientProfileExport:true},
  verification:{scope:'this-package-real-deployment',systemServiceInstalled:false,remoteLinuxInstalled:false,siteWireguard:false,siteOpenvpn:false,publicH2i:false},
  version:metadata.version,platform:process.platform,arch:process.arch,nodeVersion:process.versions.node,files:files.sort((a,b)=>a.path.localeCompare(b.path))},null,2)+'\n');
const archive=`${destination}.zip`;
await run('tar.exe',['-a','-c','-f',archive,'-C',dirname(destination),name],{windowsHide:true,maxBuffer:1024*1024});
const hash=createHash('sha256').update(await readFile(archive)).digest('hex');
await writeFile(`${archive}.sha256`,`${hash}  ${name}.zip\n`);
process.stdout.write(JSON.stringify({directory:destination,archive,sha256:hash,nodeVersion:process.versions.node,stage:'native-runtime'},null,2)+'\n');
