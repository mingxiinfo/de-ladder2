import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp,mkdir,writeFile,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadRuntimeBundle } from '../src/bundle.mjs';

test('startup bundle resolves only fixed in-package directories on the current platform',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'launcher-bundle-'));t.after(()=>rm(directory,{recursive:true,force:true}));
  const file=join(directory,'runtime-bundle.json');
  assert.equal(await loadRuntimeBundle(file,{optional:true}),null);
  const bundle={schemaVersion:1,kind:'launcher-runtime-bundle',platform:process.platform,arch:process.arch};
  for(const key of ['coreDir','postgresDir','dnsDir','wireguardDir','serviceDir']){bundle[key]=`payload/${key}`;await mkdir(join(directory,bundle[key]),{recursive:true});}
  await writeFile(file,JSON.stringify(bundle));assert.equal((await loadRuntimeBundle(file)).coreDir,join(directory,bundle.coreDir));
  for(const path of ['../outside','payload/../outside','C:/outside','/outside','payload\\core']){
    await writeFile(file,JSON.stringify({...bundle,coreDir:path}));await assert.rejects(loadRuntimeBundle(file),/路径无效/);
  }
  await writeFile(file,JSON.stringify({...bundle,platform:'unsupported'}));await assert.rejects(loadRuntimeBundle(file),/平台不符/);
});
