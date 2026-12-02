import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp,rm,readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensurePki } from '../src/pki.mjs';
import { exportClientConnection } from '../src/client-export.mjs';
test('H2I export contains the pinned public CA and deployment network, never protected secrets or local paths',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'launcher-client-export-'));t.after(()=>rm(directory,{recursive:true,force:true}));
  const profile=JSON.parse(await readFile(new URL('../../launcher-bootstrap/examples/windows-internal.example.json',import.meta.url),'utf8'));
  const pki=await ensurePki(directory,'export-test',['127.0.0.1']);
  const config={profile,pki,secrets:{opsToken:'never-export-me',databasePassword:'never-export-me'},coreDir:'C:\\private'};
  const exported=await exportClientConnection(config),text=JSON.stringify(exported);
  assert.equal(exported.network.internalAddress,profile.network.internalAddress);assert.match(exported.trust.caPem,/BEGIN CERTIFICATE/);
  assert.doesNotMatch(text,/never-export-me|PRIVATE KEY|coreDir|identityFile|caFile|dataDir/);
  assert.equal(exported.status.endToEndVerified,false);
  await assert.rejects(exportClientConnection({...config,pki:{...pki,fingerprint:'wrong'}}),/指纹不符/);
});
