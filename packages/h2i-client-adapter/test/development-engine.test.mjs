import test from 'node:test';import assert from 'node:assert/strict';
import { mkdtemp,mkdir,writeFile,rm } from 'node:fs/promises';import { tmpdir } from 'node:os';import { join } from 'node:path';
import { loadClientEngine } from '../src/development-engine.mjs';import { developmentOptions,developmentEnvironment } from '../scripts/dev.mjs';
test('development defaults to this repository and retains explicit absolute legacy source roots',()=>{
  assert.equal(developmentOptions([],{}).mode,'canonical-development');assert.equal(developmentOptions([],{}).sourceRoot,undefined);assert.throws(()=>developmentOptions(['--source-root','relative'],{}),/绝对/);assert.throws(()=>developmentOptions(['--shell','echo'],{}),/用法/);
  assert.equal(developmentOptions(['--source-root',tmpdir()],{}).sourceRoot,tmpdir());const ignored=developmentOptions([],{QP_TUNNEL_SOURCE_ROOT:tmpdir()});assert.equal(ignored.sourceRoot,undefined);assert.match(ignored.notices[0],/已忽略/);
});
test('development Electron child removes host Node overrides and legacy source environment without mutating its parent',()=>{
  const input={ELECTRON_RUN_AS_NODE:'1',NODE_OPTIONS:'--require fixture.cjs',NODE_PATH:'/fixture/modules',QP_TUNNEL_SOURCE_ROOT:'/fixture/v1',PATH:'/fixture/bin',HOME:'/fixture/home'};
  assert.deepEqual(developmentEnvironment(input),{PATH:'/fixture/bin',HOME:'/fixture/home'});
  assert.equal(input.NODE_OPTIONS,'--require fixture.cjs');assert.equal(input.QP_TUNNEL_SOURCE_ROOT,'/fixture/v1');
});
test('Mac development loads only public prebuilt core artifacts, without needing the Windows launcher or native engine',async t=>{
  const root=await mkdtemp(join(tmpdir(),'qp-connect-dev-'));t.after(()=>rm(root,{recursive:true,force:true}));
  const packages=[['electron-dock/mx-launcher/packages/launcher-core','@qpjoy/mx-launcher-core'],['electron-plugin/packages/electron-core-wireguard','@qpjoy/electron-core-wireguard']];
  for(const [path,name] of packages){const dir=join(root,path);await mkdir(join(dir,'dist'),{recursive:true});await writeFile(join(dir,'package.json'),JSON.stringify({name}));await writeFile(join(dir,'dist/index.js'),'public fixture');}
  const loaded=[];const result=await loadClientEngine({sourceRoot:root,platform:'darwin',load:async url=>{loaded.push(url);return {fixture:true};}});
  assert.equal(loaded.length,2);assert.ok(loaded.every(url=>url.startsWith('file:')&&url.endsWith('/dist/index.js')));assert.deepEqual(result.wireguard,{});assert.equal(result.core.fixture,true);
  await writeFile(join(root,packages[0][0],'package.json'),JSON.stringify({name:'wrong-package'}));await assert.rejects(loadClientEngine({sourceRoot:root,platform:'darwin',load:async()=>{throw new Error('must not load');}}),/公共依赖/);
});
