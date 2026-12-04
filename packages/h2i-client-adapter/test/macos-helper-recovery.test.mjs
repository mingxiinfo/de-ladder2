// Executes the product shell functions with fixed test-only command substitutes.
// These fixtures do not exercise Darwin utun, real routes or system authorization.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir,readFile,writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { fixture,networkSession } from './helpers.mjs';
import { importClientProfile } from '../src/profile.mjs';
import { renderMacConfig } from '../src/macos-host.mjs';
const shell=process.platform==='win32'?'C:/Program Files/Git/bin/bash.exe':'/bin/sh';
const unixPath=value=>value.replaceAll('\\','/').replace(/^([A-Za-z]):/,(_,drive)=>`/${drive.toLowerCase()}`);
async function harness(t){
  const f=await fixture(t),root=unixPath(f.dir),session=networkSession();session.routePlan.leaseIp=session.lease.leaseIp;
  for(const directory of ['owned','bin','fake','run'])await mkdir(`${f.dir}/${directory}`);
  const key='C'.repeat(43)+'=';
  await writeFile(`${f.dir}/owned/fixture.conf`,renderMacConfig({privateKey:'A'.repeat(43)+'=',routePlan:session.routePlan},importClientProfile(f.profile)));
  await writeFile(`${f.dir}/owned/active`,`hash\n${key}\n${session.routePlan.domesticRelayPublicKey}\ngeneration\n`);
  const writeScript=(path,body)=>writeFile(`${f.dir}/${path}`,`#!/bin/sh\nset -eu\nF='${root}'\n${body}\n`,{mode:0o755});
  await writeScript('fake/ps',`case "$*" in *uid=*) printf 0;; *lstart=*) printf 'fixed start';; *args=*) if [ -e "$F/foreign-process" ]; then printf foreign; else printf '%s/wireguard-go utun' "$F/bin"; fi;; *) exit 1;; esac`);
  await writeScript('fake/stat',`if [ -e "$F/foreign-socket" ]; then printf 1:8; else printf 1:7; fi`);
  await writeScript('fake/kill',`case "$1" in -0) [ ! -e "$F/dead" ];; -TERM) [ ! -e "$F/dead" ] || exit 1; printf 'term\\n' >> "$F/events"; : > "$F/dead"; /bin/rm -f "$F/interface" "$F/run/utun9.sock";; *) exit 1;; esac`);
  await writeScript('fake/ifconfig',`if [ "$#" = 1 ]; then [ -e "$F/interface" ]; else printf 'ifconfig %s\\n' "$*" >> "$F/events"; fi`);
  await writeScript('fake/route',`case "$*" in
    '-q -n add -inet '*) printf 'add %s %s\\n' "$5" "$7" >> "$F/events"; if [ "$5" = 10.204.0.0/24 ] && [ ! -e "$F/all-routes" ]; then exit 0; fi; printf '%s\\n' "$5" >> "$F/routes";;
    '-n get -inet '*) if [ -f "$F/routes" ] && /usr/bin/grep -Fxq "$4" "$F/routes"; then printf 'interface: utun9\\n'; else printf 'interface: en0\\n'; fi;;
    '-q -n delete -inet '*) printf 'delete %s %s\\n' "$5" "$7" >> "$F/events"; /usr/bin/grep -Fxv "$5" "$F/routes" > "$F/routes.next" || true; /bin/mv "$F/routes.next" "$F/routes";;
    *) exit 1;; esac`);
  await writeScript('fake/rm',`case "$*" in *utun9.sock*) printf 'unlink-socket\\n' >> "$F/events"; /bin/rm "$@"; if [ -e "$F/socket-exit" ]; then : > "$F/dead"; /bin/rm -f "$F/interface"; fi;; *) /bin/rm "$@";; esac`);
  await writeScript('fake/sleep','/bin/sleep 0.01');
  await writeScript('fake/mv',`case "$1" in *native-process.next) [ ! -e "$F/fail-process-journal" ] || exit 1;; *native-interface.next) [ ! -e "$F/fail-interface-journal" ] || exit 1;; esac\n/bin/mv "$@"`);
  await writeScript('bin/wg',`case "$*" in 'show utun9 public-key') if [ -e "$F/configured" ]; then printf '${key}'; else printf '(none)'; fi;; 'setconf utun9 '*) : > "$F/configured";; *) exit 1;; esac`);
  await writeScript('bin/wireguard-go',`printf 'launched\\n' >> "$F/events"\nprintf utun9 > "$WG_TUN_NAME_FILE"\n/bin/sleep 0.03\n: > "$F/run/utun9.sock"\n: > "$F/interface"`);
  let helper=await readFile(new URL('../src/macos-wireguard.sh',import.meta.url),'utf8');
  helper=helper.replaceAll('/private/var/run/wireguard',`${root}/run`).replaceAll('/var/run/wireguard',`${root}/run`);
  for(const [system,fake] of Object.entries({'/bin/ps':'ps','/usr/bin/stat':'stat','/bin/kill':'kill','/sbin/ifconfig':'ifconfig','/sbin/route':'route','/bin/rm':'rm','/bin/sleep':'sleep','/bin/mv':'mv'}))helper=helper.replaceAll(system,`${root}/fake/${fake}`);
  helper=helper.replaceAll('[ -S "$NATIVE_SOCKET" ]','[ -f "$NATIVE_SOCKET" ]');
  await writeFile(`${f.dir}/helper.sh`,helper);
  const prelude=`set -eu\nF='${root}'; ROOT="$F/owned"; BIN="$F/bin"; NAME=fixture; ACTIVE_HASH=hash; LOCAL_KEY='${key}'; RECORDED_IFACE=''\nplain(){ [ ! -L "$1" ] && [ -f "$1" ]; }\nprotected(){ [ ! -L "$1" ]; }\nancestors(){ [ -d "$1" ]; }\n. "$F/helper.sh"\n`;
  return {f,run:script=>execFileSync(shell,[],{cwd:f.dir,input:prelude+script,stdio:['pipe','pipe','pipe'],windowsHide:true}),events:async()=>readFile(`${f.dir}/events`,'utf8')};
}

test('route add that exits zero without installing is detected; only committed routes are rolled back and repeated down succeeds',async t=>{
  if(!existsSync(shell))return t.skip('No local POSIX shell');
  const h=await harness(t);await writeFile(`${h.f.dir}/socket-exit`,'');
  h.run(`if native_up; then exit 90; fi\nwait\n[ "$(/bin/cat "$ROOT/native-routes")" = 10.203.0.0/24 ]\nnative_down\nnative_down\n[ ! -e "$ROOT/native-process" ] && [ ! -e "$F/interface" ] && [ ! -s "$F/routes" ]\n`);
  const events=await h.events();assert.match(events,/add 10.203.0.0\/24 utun9/);assert.match(events,/add 10.204.0.0\/24 utun9/);
  assert.equal(events.match(/delete 10.203.0.0\/24 utun9/g)?.length,1);assert.doesNotMatch(events,/delete 10.204|term/);assert.equal(events.match(/unlink-socket/g)?.length,1);
});

test('foreign process, replaced socket and missing socket with a live interface block cleanup',async t=>{
  if(!existsSync(shell))return t.skip('No local POSIX shell');
  const h=await harness(t);await writeFile(`${h.f.dir}/all-routes`,'');
  h.run(`native_up\nwait\n: > "$F/foreign-process"\nif native_down; then exit 91; fi\n/bin/rm "$F/foreign-process"\n: > "$F/foreign-socket"\nif native_down; then exit 92; fi\n/bin/rm "$F/foreign-socket"\n/bin/rm "$F/run/utun9.sock"\nif native_down; then exit 93; fi\n[ -s "$F/routes" ]\n: > "$F/run/utun9.sock"\nnative_down\nnative_down\n`);
  const events=await h.events();assert.equal(events.match(/term/g)?.length,1);assert.equal(events.match(/unlink-socket/g)?.length,1);assert.equal(events.match(/delete /g)?.length,2);
});

test('failed atomic process journal never starts the engine; failed interface journal cleans only its recorded process',async t=>{
  if(!existsSync(shell))return t.skip('No local POSIX shell');
  const first=await harness(t);await writeFile(`${first.f.dir}/fail-process-journal`,'');
  first.run(`if native_up; then exit 94; fi\nwait || true\n[ ! -e "$F/events" ]\nnative_down\n[ ! -e "$ROOT/native-process.next" ] && [ ! -e "$F/interface" ]\n`);
  const second=await harness(t);await writeFile(`${second.f.dir}/fail-interface-journal`,'');
  second.run(`if native_up; then exit 95; fi\nwait\n[ ! -e "$ROOT/native-interface" ]\nnative_down\nnative_down\n[ ! -e "$ROOT/native-interface.next" ] && [ ! -e "$F/interface" ]\n`);
  const events=await second.events();assert.match(events,/launched/);assert.match(events,/term/);assert.doesNotMatch(events,/unlink-socket|add |delete /);
});
