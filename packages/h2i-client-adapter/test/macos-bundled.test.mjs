import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync,readFileSync } from 'node:fs';
import { writeFile,readFile,stat,mkdir,open } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { discoverMacTools,macBundledToolPins,macNativeHelperPin,createMacNetworkHost,macClientNames,renderMacConfig,withMacPrivateConfig } from '../src/macos-host.mjs';
import { macNetworkScript } from '../src/macos-command.mjs';
import { importClientProfile } from '../src/profile.mjs';
import { fixture,networkSession } from './helpers.mjs';
const digest=value=>createHash('sha256').update(value).digest('hex');
const helperFile=fileURLToPath(new URL('../src/macos-wireguard.sh',import.meta.url)),helperBytes=readFileSync(helperFile);
const shell=process.platform==='win32'?'C:/Program Files/Git/bin/bash.exe':'/bin/sh';
const nativeTools=()=>Object.fromEntries(['wg','wireguard-go','network-helper'].map(name=>[name,{path:`/Applications/QP Tunnel.app/Contents/Resources/wireguard/darwin-arm64/${name}`,sha256:digest(name)}]));
function request(imported){
  const session=networkSession();session.routePlan.leaseIp=session.lease.leaseIp;
  const config=renderMacConfig({privateKey:'A'.repeat(43)+'=',routePlan:session.routePlan},imported);
  return {names:macClientNames(imported),profileId:imported.profileId,uid:501,clientPid:123,tools:nativeTools(),config,configFile:'/Users/test/native/request-12345678-1234-1234-1234-123456789abc.conf',configHash:digest(config),publicKey:'C'.repeat(43)+'=',peerKey:'B'.repeat(43)+'=',generation:'12345678-1234-1234-1234-123456789abc'};
}

test('Mac source pins match fixed inventory and the LF-only POSIX helper',()=>{
  const inventory=JSON.parse(readFileSync(new URL('../../../inventory/client-engine-artifacts.json',import.meta.url)));
  for(const arch of ['arm64','x64']){
    const entry=inventory.packages.find(item=>item.engine==='wireguard'&&item.platform==='darwin'&&item.arch===arch);assert.equal(entry.version,'0.1.2');
    for(const [name,pin] of Object.entries(macBundledToolPins[arch])){
      const artifact=entry.files.find(item=>item.path===`resources/wireguard/darwin-${arch}/${name}`);assert.deepEqual(pin,{size:artifact.size,sha256:artifact.sha256});
    }
  }
  assert.equal(helperBytes.includes(13),false);assert.equal(digest(helperBytes),macNativeHelperPin);
});

test('Mac discovery uses pinned resources and rejects altered or redirected files without PATH fallback',async()=>{
  const directory='/Applications/QP Tunnel.app/Contents/Resources/wireguard/darwin-arm64',pins=macBundledToolPins.arm64;
  const bytes=new Map([[`${directory}/wg`,Buffer.alloc(pins.wg.size,1)],[`${directory}/wireguard-go`,Buffer.alloc(pins['wireguard-go'].size,2)],[helperFile,helperBytes]]);
  const base={directory,arch:'arm64',canonical:async file=>file,read:async file=>bytes.get(file),checksum:value=>value===helperBytes?digest(value):value[0]===1?pins.wg.sha256:pins['wireguard-go'].sha256,
    stat:async file=>({isDirectory:()=>file===directory,isFile:()=>file!==directory,isSymbolicLink:()=>false,nlink:1,mode:0o755,size:bytes.get(file)?.length??0})};
  const found=await discoverMacTools(base);assert.deepEqual(Object.keys(found),['wg','wireguard-go','network-helper']);assert.equal(found.wg.sha256,pins.wg.sha256);
  await assert.rejects(discoverMacTools({...base,directory:undefined}),/目录/);await assert.rejects(discoverMacTools({...base,arch:'ia32'}),/目录/);
  await assert.rejects(discoverMacTools({...base,checksum:()=>digest('tampered')}),/校验/);
  for(const change of [{mode:0o777},{nlink:2},{isSymbolicLink:()=>true},{size:5}])await assert.rejects(discoverMacTools({...base,stat:async file=>({...await base.stat(file),...(file===directory?{}:change)})}),/路径|目录/);
  await assert.rejects(discoverMacTools({...base,canonical:async()=>'/tmp/redirect'}),/重定向/);
  await assert.rejects(discoverMacTools({...base,canonical:async file=>file===directory?file:'/tmp/redirect'}),/路径/);
});

test('Mac readiness requires macOS 14, fixed components and system lock capability without prompting or installing Homebrew',async()=>{
  let prompts=0,discoveries=0;
  const options={platform:'darwin',arch:'arm64',kernelRelease:()=> '23.0.0',tools:async()=>{discoveries++;return nativeTools();},systemTools:async()=>{},authorize:async()=>{prompts++;}};
  const ready=await createMacNetworkHost(options).status();assert.equal(ready.available,true);assert.match(ready.reason,/无需 Homebrew/);assert.equal(prompts,0);
  for(const kernelRelease of ['22.6.0','','unknown']){const before=discoveries;const result=await createMacNetworkHost({...options,kernelRelease:()=>kernelRelease}).status();assert.equal(result.available,false);assert.match(result.reason,/macOS 14/);assert.equal(discoveries,before);}
  const unsupported=await createMacNetworkHost({...options,systemTools:async()=>{throw new Error('missing');}}).status();assert.equal(unsupported.available,false);assert.match(unsupported.reason,/系统锁能力不可用/);
  const missing=await createMacNetworkHost({...options,tools:async()=>{throw new Error('bad hash');}}).status();assert.equal(missing.available,false);assert.match(missing.reason,/重新安装/);assert.doesNotMatch(missing.reason,/brew install/);
  assert.equal((await createMacNetworkHost({platform:'win32'}).status()).available,false);
});

test('bundled Mac startup uses the POSIX helper and recovery retains the owned legacy driver',async t=>{
  const f=await fixture(t),input=request(importClientProfile(f.profile)),up=macNetworkScript('up',input),down=macNetworkScript('down',input);
  const toolDirectory=`native-${input.tools['network-helper'].sha256.slice(0,16)}`;
  assert.ok(up.includes(`BIN="$ROOT/${toolDirectory}"`));assert.match(up,/\. "\$BIN\/network-helper"\nNETWORK_STARTED=1\nnative_up \|\| die/);
  assert.doesNotMatch(up,/wg-quick" up|"\$ROOT\/bin\/bash"|\/opt\/homebrew|brew install/);
  assert.match(up,/native_process && native_interface && \[ "\$NATIVE_ALIVE" = 1 \] && \[ "\$public_key" = "\$LOCAL_KEY" \] \|\| break/);
  assert.match(down,/native_down \|\| die/);assert.match(down,/"\$ROOT\/bin\/bash" "\$ROOT\/bin\/wg-quick" down/);
  for(const name of Object.keys(nativeTools())){
    const copied=up.indexOf(`/bin/cp -P "$SOURCE" "$ROOT/${toolDirectory}/${name}"`),checked=up.indexOf(`plain "$ROOT/${toolDirectory}/${name}" && [ "$(digest`,copied),chown=up.indexOf(`/usr/sbin/chown -h root:wheel "$ROOT/${toolDirectory}/${name}"`,copied);assert.ok(copied>=0&&checked>copied&&chown>checked);
  }
  assert.doesNotMatch(helperBytes.toString(),/networksetup|\/opt\/homebrew|pgrep|kill -9|eval |PostUp =|\/bin\/bash/);
  if(!existsSync(shell))return t.skip('No local shell syntax checker');
  for(const script of [up,down,helperBytes])execFileSync(shell,['-n'],{input:script,stdio:['pipe','pipe','pipe'],windowsHide:true});
});

test('actual POSIX parser accepts only the rendered single-peer IPv4 grammar before network work',async t=>{
  if(!existsSync(shell))return t.skip('No local POSIX shell');
  const f=await fixture(t),input=request(importClientProfile(f.profile));
  const helperPath=helperFile.replaceAll('\\','/').replace(/^([A-Za-z]):/,(_,drive)=>`/${drive.toLowerCase()}`);
  const script=`. '${helperPath}'\nROOT="$PWD"; NAME=fixture\nnative_config\n`;
  const run=()=>execFileSync(shell,[],{cwd:f.dir,input:script,stdio:['pipe','pipe','pipe'],windowsHide:true});
  await writeFile(`${f.dir}/fixture.conf`,input.config);run();
  for(const text of [input.config+'PostUp = touch forbidden\n',input.config+'DNS = 8.8.8.8\n',input.config.replace('10.203.0.0/24','0.0.0.0/0'),input.config.replace('[Peer]','[Peer]\n[Peer]'),input.config.replace('10.204.0.1/32','10.204.0.1/24'),input.config.replace('127.0.0.1:51820','127.0.0.1:65536'),input.config.replace('AllowedIPs = ','AllowedIPs = 1.2.3.4/32; id, ')]){
    await writeFile(`${f.dir}/fixture.conf`,text);assert.throws(run);
  }
});

test('private configurations exist only as exclusive temporary files and never enter privileged command text',async t=>{
  const f=await fixture(t),input=request(importClientProfile(f.profile)),privateKey='A'.repeat(43)+'=';
  for(const tools of [nativeTools(),Object.fromEntries(['wg','wg-quick','wireguard-go','bash'].map(name=>[name,{path:`/legacy/${name}`,sha256:digest(name)}]))]){
    const script=macNetworkScript('up',{...input,tools});
    assert.equal(script.includes(input.config),false);assert.equal(script.includes(Buffer.from(input.config).toString('base64')),false);assert.equal(script.includes(privateKey),false);
    assert.match(script,/plain "\$CONFIG_SOURCE"/);assert.match(script,/stat -f %u "\$CONFIG_SOURCE"\)" = '501'/);assert.match(script,/stat -f %Lp "\$CONFIG_SOURCE"\)" = 600/);assert.match(script,/stat -f %z "\$CONFIG_SOURCE"\)" -le 32768/);
    const copied=script.indexOf('/bin/cp -P "$CONFIG_SOURCE" "$ROOT/$NAME.conf"'),checked=script.indexOf('plain "$ROOT/$NAME.conf" && [ "$(digest',copied),chmod=script.indexOf('/bin/chmod 600 "$ROOT/$NAME.conf"',copied);assert.ok(copied>0&&checked>copied&&chmod>checked);
  }
  let temporary;
  const options={root:f.dir,generation:input.generation,uid:501,config:input.config};
  const check=async(file,policy)=>{temporary=file;assert.deepEqual(policy,{owner:501,privateFile:true,max:32768});assert.equal(await readFile(file,'utf8'),input.config);assert.equal((await stat(file)).isFile(),true);};
  assert.equal(await withMacPrivateConfig(options,async file=>{assert.equal(file,temporary);return 'applied';},{check}),'applied');assert.equal(existsSync(temporary),false);
  await assert.rejects(withMacPrivateConfig(options,async()=>{throw new Error('authorization failed');},{check}),/authorization failed/);assert.equal(existsSync(temporary),false);
  await assert.rejects(withMacPrivateConfig(options,async()=>assert.fail('unchecked file used'),{check:async()=>{throw new Error('unsafe file');}}),/unsafe file/);assert.equal(existsSync(temporary),false);
  await assert.rejects(withMacPrivateConfig(options,async()=>assert.fail('partial file used'),{check,openFile:async(file,flags,mode)=>{const handle=await open(file,flags,mode);return {writeFile:async()=>{await handle.writeFile('partial private configuration');throw new Error('ENOSPC fixture');},close:()=>handle.close()};}}),/ENOSPC fixture/);assert.equal(existsSync(temporary),false);
  await writeFile(temporary,'existing unrelated contents');await assert.rejects(withMacPrivateConfig(options,async()=>assert.fail('existing file overwritten'),{check}),{code:'EEXIST'});assert.equal(await readFile(temporary,'utf8'),'existing unrelated contents');
});

test('failed root configuration handoff removes only files created by that locked request before networking',async t=>{
  if(!existsSync(shell))return t.skip('No local POSIX shell');
  const f=await fixture(t),root=f.dir.replaceAll('\\','/').replace(/^([A-Za-z]):/,(_,drive)=>`/${drive.toLowerCase()}`),input=request(importClientProfile(f.profile));
  input.configFile=`${root}/request-${input.generation}.conf`;await writeFile(`${f.dir}/request-${input.generation}.conf`,input.config);
  await mkdir(`${f.dir}/owned`);await writeFile(`${f.dir}/owned/untouched`,'foreign file');
  await writeFile(`${f.dir}/fake-stat`,`#!/bin/sh\ncase "$2" in %u) printf 501;; %Lp) printf 600;; %z) printf 1024;; *) exit 1;; esac\n`,{mode:0o755});
  await writeFile(`${f.dir}/fake-cp`,`#!/bin/sh\nprintf '%s' "$MODE" > '${root}/copy-attempt'\nif [ "$MODE" = fail ]; then printf partial > "$3"; exit 1; fi\nif [ "$MODE" = corrupt ]; then printf partial > "$3"; exit 0; fi\n/bin/cp "$@"\n`,{mode:0o755});
  const generated=macNetworkScript('up',input),start=generated.indexOf('CONFIG_PENDING=0;'),end=generated.indexOf('\nLOCAL_KEY=',start);
  const handoff=generated.slice(start,end).replaceAll('/usr/bin/stat',`${root}/fake-stat`).replaceAll('/bin/cp',`${root}/fake-cp`).replaceAll('/usr/sbin/chown -h root:wheel','/bin/true').replaceAll('/usr/bin/base64 -D','/usr/bin/base64 -d').replaceAll('/bin/ls -lde','/bin/ls -ld');
  const prelude=`set -eu\nROOT='${root}/owned'; NAME=fixture\nplain(){ [ ! -L "$1" ] && [ -f "$1" ]; }\nrelease_lock(){ :; }\ndie(){ exit 1; }\ndigest(){ if /usr/bin/cmp -s "$1" "$CONFIG_SOURCE"; then printf '${input.configHash}'; else printf mismatch; fi; }\n`;
  for(const mode of ['fail','corrupt','good']){
    assert.throws(()=>execFileSync(shell,[],{input:prelude+`MODE=${mode}; export MODE\n`+handoff+`\n[ -f "$ROOT/fixture.conf" ] && [ -f "$ROOT/active" ]\nprintf journaled > '${root}/handoff-complete'\nexit 1\n`,stdio:['pipe','pipe','pipe'],windowsHide:true}));
    assert.equal(await readFile(`${f.dir}/copy-attempt`,'utf8'),mode);assert.equal(existsSync(`${f.dir}/handoff-complete`),mode==='good');
    assert.equal(existsSync(`${f.dir}/owned/fixture.conf`),false);assert.equal(existsSync(`${f.dir}/owned/active`),false);assert.equal(await readFile(`${f.dir}/owned/untouched`,'utf8'),'foreign file');
  }
});

test('native helper upgrade requires fully inactive state and preserves old owned tools for cleanup',async t=>{
  if(!existsSync(shell))return t.skip('No local POSIX shell');
  const f=await fixture(t),input=request(importClientProfile(f.profile)),root=f.dir.replaceAll('\\','/').replace(/^([A-Za-z]):/,(_,drive)=>`/${drive.toLowerCase()}`);
  await mkdir(`${f.dir}/owned`);await mkdir(`${f.dir}/run`);await mkdir(`${f.dir}/owned/native-v1`);await writeFile(`${f.dir}/owned/native-v1/keep`,'old tools');await writeFile(`${f.dir}/owned/driver`,'native-v1');
  function preparation(script){
    const selector=script.slice(script.indexOf('select_driver(){'),script.indexOf('check_tools(){'));
    const guard=script.slice(script.indexOf('[ ! -e "$ROOT/active" ] &&'),script.indexOf('if [ ! -e /private/etc/resolver ]'));
    const publish=script.slice(script.indexOf('if [ -e "$ROOT/driver.next" ]'),script.indexOf('[ ! -e "$ROOT/$NAME.conf" ]',script.indexOf('if [ -e "$ROOT/driver.next" ]')));
    return (selector+guard+publish).replaceAll('/var/run/wireguard',`${root}/run`);
  }
  const first=preparation(macNetworkScript('up',input)),secondInput={...input,tools:{...input.tools,'network-helper':{...input.tools['network-helper'],sha256:'f'.repeat(64)}}},second=preparation(macNetworkScript('up',secondInput));
  const script=`set -eu\nROOT='${root}/owned'; NAME=fixture; RESOLVER="$ROOT/resolver"; NATIVE=0\nplain(){ [ ! -L "$1" ] && [ -f "$1" ]; }\nprotected(){ [ ! -L "$1" ]; }\nancestors(){ [ -d "$1" ]; }\ndie(){ exit 1; }\n`;
  const blocked=['active','fixture.conf','resolver','native-process','native-process.next','native-interface','native-interface.next','native-routes','native-wg.conf'].map(file=>`: > "$ROOT/${file}"\nif ( ${first} ); then exit 97; fi\n[ "$(/bin/cat "$ROOT/driver")" = native-v1 ]\n/bin/rm "$ROOT/${file}"\n`).join('');
  execFileSync(shell,[],{cwd:f.dir,input:script+blocked+`: > '${root}/run/fixture.name'\nif ( ${first} ); then exit 98; fi\n/bin/rm '${root}/run/fixture.name'\n`+first+second+`[ "$(/bin/cat "$ROOT/driver")" = native-ffffffffffffffff ]\n[ -f "$ROOT/native-v1/keep" ]\n`,stdio:['pipe','pipe','pipe'],windowsHide:true});
  assert.equal(await readFile(`${f.dir}/owned/native-v1/keep`,'utf8'),'old tools');
});
