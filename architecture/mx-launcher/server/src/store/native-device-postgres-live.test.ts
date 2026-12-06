import 'reflect-metadata';
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile, realpath } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve, relative, join, isAbsolute } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { DataSource } from 'typeorm';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { loadConfig } from '../config.js';
import { PostgresStore } from './postgres.js';
import { LauncherNetworkController } from '../modules/launcher-network/launcher-network.controller.js';
import { SdkGatewayController } from '../modules/sdk-gateway/sdk-gateway.controller.js';
import { FeishuAuthService } from '../modules/sdk-gateway/feishu-auth.service.js';
import { PLATFORM_STORE } from '../tokens.js';
import * as domain from './domain.js';

const descriptor = process.env.QP_NATIVE_DEVICE_PG_FIXTURE;
test('isolated PostgreSQL serializes device rotation with authentication and lease admission, and native HTTP returns 200', { skip: !descriptor, timeout: 60000 }, async t => {
  const workspace=resolve(fileURLToPath(new URL('../../../../../',import.meta.url))),file=resolve(descriptor!);
  const relativePath=relative(join(workspace,'.state'),file);
  assert.ok(!isAbsolute(relativePath)&&/^native-device-postgres-[A-Za-z0-9-]+[\\/]fixture\.json$/.test(relativePath));
  assert.equal((await realpath(file)).toLowerCase(),file.toLowerCase());
  const fixture=JSON.parse(await readFile(file,'utf8'));
  assert.equal(fixture.kind,'isolated-native-device-postgres');assert.ok(Number.isInteger(fixture.port)&&fixture.port>1024&&fixture.port<65536);assert.match(fixture.password,/^[A-Za-z0-9_-]{32,64}$/);
  const marker=JSON.parse(await readFile(join(resolve(file,'..'),'owner.json'),'utf8'));assert.equal(marker.id,fixture.id);assert.equal(marker.kind,fixture.kind);
  const config={...loadConfig(),environment:'isolated-native-device-'+fixture.id,storeDriver:'postgres' as const,
    databaseUrl:`postgresql://launcher:${fixture.password}@127.0.0.1:${fixture.port}/launcher`};
  const store=await PostgresStore.create(config),dataSource=(store as unknown as {dataSource:DataSource}).dataSource;
  t.after(async()=>{store.onModuleDestroy();if(dataSource.isInitialized)await dataSource.destroy();});
  assert.equal((await dataSource.query("SELECT current_setting('data_directory') AS directory"))[0].directory.replaceAll('\\','/').toLowerCase(),fixture.cluster.replaceAll('\\','/').toLowerCase());
  const network=new LauncherNetworkController(store,config),base={deploymentId:'postgres-device-test',deviceCode:'123456789'};
  let credential:any=await store.nativeDeviceAccess({...base,action:'rotate'}),sequence=0;
  async function authenticate(password=credential.password):Promise<any>{const result=await store.nativeDeviceAccess({...base,action:'authenticate',password});assert.ok('issued' in result);return result.issued;}
  async function blockedCount(){return Number((await dataSource.query("SELECT count(*) AS count FROM pg_locks WHERE locktype='advisory' AND NOT granted"))[0].count);}
  async function waiting(count:number){for(let i=0;i<150;i++){if(await blockedCount()>=count)return;await delay(20);}throw new Error('fixture advisory barrier did not become active');}
  async function ordered(first:()=>Promise<any>,second:()=>Promise<any>){
    const hold=dataSource.createQueryRunner();await hold.connect();await hold.startTransaction();
    let one:Promise<PromiseSettledResult<any>>|undefined,two:Promise<PromiseSettledResult<any>>|undefined;
    const outcome=(operation:Promise<any>)=>operation.then(value=>({status:'fulfilled',value} as const),reason=>({status:'rejected',reason} as const));
    try{
      await hold.query('SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))',[`mx-launcher:${config.environment}`,'launcher-product-network:mx-h2i']);
      one=outcome(first());await waiting(1);two=outcome(second());await waiting(2);await hold.commitTransaction();
      return await Promise.all([one,two]);
    }finally{if(hold.isTransactionActive)await hold.rollbackTransaction();await hold.release();await Promise.allSettled([one,two].filter(Boolean));}
  }
  const admitted=(issued:any)=>{const suffix=String(++sequence),userId=issued.record.subjectId;
    return network.enrollLease(`Bearer ${issued.token}`,{productId:'mx-h2i',appId:'mx-h2i',mode:'standalone',identityKind:'user',leaseProfile:'employee',
      installId:'pg-contract-install-'+suffix,deviceId:'pg-contract-device-'+suffix,userId,publicKey:Buffer.alloc(32,sequence).toString('base64')},undefined,'mxlc1.'+Buffer.alloc(32,sequence+20).toString('base64url'),'198.51.100.1');};
  // If admission commits first, rotation must see and release that exact lease.
  const firstToken=await authenticate();let results=await ordered(()=>admitted(firstToken),()=>store.nativeDeviceAccess({...base,action:'rotate'}));
  assert.equal(results[0].status,'fulfilled');assert.equal(results[1].status,'fulfilled');
  const firstLease=(results[0] as PromiseFulfilledResult<any>).value.lease;
  assert.equal((await store.getLauncherNetworkLease(firstLease.leaseId))?.status,'released');assert.equal((await store.introspectToken({token:firstToken.token,audience:'mx-sdk'})).active,false);
  credential=(results[1] as PromiseFulfilledResult<any>).value;
  // If rotation commits first, an already-authenticated stale admission must fail its locked recheck.
  const stale=await authenticate();results=await ordered(()=>store.nativeDeviceAccess({...base,action:'rotate'}),()=>admitted(stale));
  assert.equal(results[0].status,'fulfilled');assert.equal(results[1].status,'rejected');credential=(results[0] as PromiseFulfilledResult<any>).value;
  assert.equal((await store.listLauncherNetworkLeases('mx-h2i')).some(lease=>lease.userId===stale.record.subjectId&&lease.status==='active'),false);
  // Authentication preceding rotation cannot leave an unrevoked token or active principal behind.
  const oldPassword=credential.password;results=await ordered(()=>store.nativeDeviceAccess({...base,action:'authenticate',password:oldPassword}),()=>store.nativeDeviceAccess({...base,action:'rotate'}));
  assert.equal(results[0].status,'fulfilled');assert.equal(results[1].status,'fulfilled');const raced=(results[0] as PromiseFulfilledResult<any>).value.issued;
  assert.ok(raced);assert.equal((await store.introspectToken({token:raced.token,audience:'mx-sdk'})).active,false);credential=(results[1] as PromiseFulfilledResult<any>).value;
  // Authentication queued after rotation rejects the old password in the same persistent record.
  const previousPassword=credential.password;results=await ordered(()=>store.nativeDeviceAccess({...base,action:'rotate'}),()=>store.nativeDeviceAccess({...base,action:'authenticate',password:previousPassword}));
  assert.equal(results[0].status,'fulfilled');assert.equal((results[1] as PromiseFulfilledResult<any>).value.error,'NATIVE_DEVICE_DENIED');credential=(results[0] as PromiseFulfilledResult<any>).value;
  const fresh=await authenticate();assert.equal((await store.introspectToken({token:fresh.token,audience:'mx-sdk'})).active,true);
  const persisted=(await dataSource.query("SELECT data FROM mx_platform_records WHERE environment=$1 AND kind='native-device-access'",[config.environment]))[0].data;
  assert.equal(JSON.stringify(persisted).includes(credential.password),false);assert.equal(persisted.credentialVersion,credential.credentialVersion);

  const {installNativeDevicePolicy}=await import(new URL('../../../../../packages/launcher-runtime/src/native-device-policy.mjs',import.meta.url).href);
  const runtime={profile:{deploymentId:base.deploymentId},secrets:{opsToken:'fixture-only-native-device-ops'}};
  installNativeDevicePolicy({SdkGatewayController,runtime,domain,checkAccess:async()=>({ready:true,serviceAccess:'published-services'}),assertAccess:async()=>({ready:true,serviceAccess:'published-services'}),
    reconcile:async()=>({}),readApplied:async()=>({ready:true})});
  class DeviceHttpModule{};
  Module({controllers:[SdkGatewayController],providers:[{provide:PLATFORM_STORE,useValue:store},{provide:FeishuAuthService,useValue:{}}]})(DeviceHttpModule);
  const app=await NestFactory.create(DeviceHttpModule,{logger:false});t.after(()=>app.close());await app.listen(0,'127.0.0.1');
  const address=app.getHttpServer().address(),url=`http://127.0.0.1:${address.port}/internal/v1/native-device/access`;
  const response=await fetch(url,{method:'POST',headers:{'content-type':'application/json','x-mx-ops-token':runtime.secrets.opsToken},body:JSON.stringify({...base,action:'get'})});
  assert.equal(response.status,200);assert.equal((await response.json()).kind,'native-device-access');
  const rejected=await fetch(url,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({...base,action:'get'})});assert.equal(rejected.status,401);
});
