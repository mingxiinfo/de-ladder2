import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, readdir, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initializeDatabase,assertPostgresPaths } from '../src/database.mjs';

test('Windows PostgreSQL rejects non-ASCII executable and data paths while preserving spaces',()=>{
  assert.doesNotThrow(()=>assertPostgresPaths('C:\\Program Files\\PostgreSQL','C:\\ProgramData\\Launcher data','win32'));
  assert.throws(()=>assertPostgresPaths('C:\\软件\\PostgreSQL','C:\\data','win32'),/ASCII/);
  assert.throws(()=>assertPostgresPaths('C:\\PostgreSQL','C:\\数据','win32'),/ASCII/);
  assert.doesNotThrow(()=>assertPostgresPaths('/opt/数据库','/data/数据','linux'));
});

test('interrupted initdb is preserved and retry publishes only a fully initialized cluster', async t => {
  const directory = await mkdtemp(join(tmpdir(),'launcher-db-'));
  t.after(() => rm(directory,{recursive:true,force:true}));
  let first;
  const options = { root:directory,dataDir:directory,port:15432,password:'test-not-a-real-password' };
  await assert.rejects(initializeDatabase(options,{requireCommand:async (_exe,args) => {
    first=args[args.indexOf('-D')+1];await writeFile(join(first,'partial'),'preserve');throw new Error('interrupted');
  }}),/interrupted/);
  assert.equal((await readdir(directory)).filter(name=>name.startsWith('.pg-password-')).length,0);
  const result = await initializeDatabase(options,{requireCommand:async (_exe,args) => {
    const stage=args[args.indexOf('-D')+1];assert.notEqual(stage,first);await writeFile(join(stage,'PG_VERSION'),'16');
  }});
  assert.equal(await readFile(join(first,'partial'),'utf8'),'preserve');
  assert.match(await readFile(join(result.cluster,'launcher.conf'),'utf8'),/127\.0\.0\.1/);
  assert.equal(await readFile(join(result.cluster,'PG_VERSION'),'utf8'),'16');
  assert.equal((await initializeDatabase(options,{requireCommand:()=>{throw new Error('must not run');}})).cluster,result.cluster);
  await assert.rejects(initializeDatabase({...options,port:15433}),/显式迁移/);
});

test('an unowned incomplete postgres directory is never replaced',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'launcher-db-existing-'));t.after(()=>rm(directory,{recursive:true,force:true}));
  await mkdir(join(directory,'postgres'));await writeFile(join(directory,'postgres','keep'),'data');
  await assert.rejects(initializeDatabase({root:directory,dataDir:directory,port:15432,password:'unused'}),/不完整/);
  assert.equal(await readFile(join(directory,'postgres','keep'),'utf8'),'data');
});
