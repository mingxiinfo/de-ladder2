import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { adaptNativeH2iSnapshot, buildNativeH2iProduct, installNativeH2iPolicy, nativeH2iClientProfile, nativeH2iProfile } from '../src/h2i-profile.mjs';

const profile=JSON.parse(await readFile(new URL('../../launcher-bootstrap/examples/windows-internal.example.json',import.meta.url),'utf8'));
test('clients retain the standard DNS endpoint when the Internal listener uses an isolated port',()=>{
  const changed=structuredClone(profile);changed.internal.ports.dns=15353;
  const client=nativeH2iClientProfile({profile:changed});
  assert.equal(client.dns.port,53);assert.equal(client.dns.server,changed.network.internalAddress);
});
const domain={
  buildLauncherProductNetwork:(_config,input)=>({...input,fabricCidr:'10.88.0.0/16',internalControlIp:'10.88.88.88',domesticGatewayIp:'10.88.0.1',dnsServer:'10.88.88.88'}),
  assertLauncherProductLeaseIsolation:()=>{}
};
function legacySnapshot(userId='admin') {
  return {snapshotId:'snapshot-test',environment:'native-lab',appId:'mx-h2i',installId:'install-test',deviceId:'device-test',userId,mode:'user',issuedAt:'2026-12-02T00:00:00Z',
    overlayPolicy:{productId:'mx-h2i',leaseIp:'10.204.0.1'},dns:{matchDomains:['internal.mx','corp.mx']},capabilities:{wireGuard:true,pac:true,systemProxy:true},
    signatures:{digest:'old'},topology:{product:{serviceVip:'10.88.100.1'},internal:{baseUrl:'http://10.88.88.88:18090'},domestic:{gatewayIp:'10.88.0.1'},
      oversea:{healthEvidenceOutlet:{baseUrl:'http://oversea.example.com'}},subscriptions:{mihomo:{baseUrl:'http://10.88.88.88:18090'}},
      relayPlan:{homePeer:{leaseIp:'10.204.0.1',publicKey:'test'},internalServicePeer:{fixedIp:'10.88.88.88'},internalDirectPeer:{fixedIp:'10.88.88.88'},domesticRelay:{gatewayIp:'10.88.0.1'}}}};
}
function fixture() {
  const rows=new Map(),calls=[];
  class PostgresStore {
    config={environment:'native-lab',siteId:profile.internal.id,mincaveFeishuTenantKey:null};
    async bootstrapUserCenter(){return {users:[{userId:'admin'}]};}
    async saveRecord(kind,id,data){rows.set(`${kind}:${id}`,structuredClone(data));return data;}
    async getRecord(kind,id){return rows.get(`${kind}:${id}`)??null;}
    async upsertRecord(kind,id,data,siteId){await this.saveRecord(kind,id,data,siteId);return data;}
    async getLauncherProductNetwork(id){return this.getRecord('launcher-product-network',id);}
    async listLauncherProductNetworks(){return [...rows.entries()].filter(([key])=>key.startsWith('launcher-product-network:')).map(([,value])=>value);}
    async getLauncherProductUserAccess(productId,userId){return this.getRecord('launcher-product-user-access',`${productId}:${userId}`);}
    async setLauncherProductUserAccess(input){return this.upsertRecord('launcher-product-user-access',`${input.productId}:${input.userId}`,input);}
    async getUserCenterUser(userId){return {userId,status:'active',appAccess:{deniedAppIds:[]}};}
    async enrollLauncherNetworkLease(input){calls.push(input);return {leaseId:'lease-test',...input,leaseIp:'10.204.0.1'};}
    async createLauncherNetworkSnapshot(input){const result=legacySnapshot(input.userId);await this.saveRecord('launcher-network-snapshot',result.snapshotId,result);return result;}
    async upsertLauncherProductNetwork(){throw new Error('Legacy product writer ran');}
    async getMinCaveWorkspace(){throw new Error('Legacy company workspace ran');}
    async updateMinCaveWorkspace(input){return this.getRecord('mincave-workspace',input.tenantKey);}
  }
  class LauncherNetworkController {
    store=new PostgresStore();
    async requireLeaseAccess(){return {leaseId:'lease-test',productId:'mx-h2i',userId:'admin',identityKind:'user',leaseProfile:'employee'};}
    async syncDomesticPeer(){throw new Error('SSH must not run');}
    async syncInternalDirectPeer(){throw new Error('Linux host runner must not run');}
    onModuleInit(){throw new Error('Old network timers must not run');}
    onModuleDestroy(){}
  }
  const runtime={profile,secrets:{adminUserId:'admin',databasePassword:'must-not-export'},pki:{fingerprint:'test-ca-fingerprint'}};
  const policy=installNativeH2iPolicy({PostgresStore,LauncherNetworkController,domain,runtime});
  return {store:new PostgresStore(),controller:new LauncherNetworkController(),rows,calls,runtime,policy};
}

test('profile-derived v1 product replaces every legacy foundation address and disables anonymous access',()=>{
  const product=buildNativeH2iProduct({profile,domain,config:{environment:'native-lab'}});
  assert.equal(product.fabricCidr,profile.network.subnet);
  assert.equal(product.internalControlIp,profile.network.internalAddress);
  assert.equal(product.domesticGatewayIp,profile.network.domesticAddress);
  assert.equal(product.dnsServer,profile.access.dns.server);
  assert.equal(product.userCidr,profile.network.clientSubnet);
  assert.equal(product.userLeaseEnd,'10.204.0.252');
  assert.equal(product.feishuLeaseStart,'10.204.0.253');
  assert.equal(product.anonymousLeaseStart,'10.204.0.254');
  assert.equal(product.anonymousEnrollmentPolicy,'disabled');
  assert.equal(JSON.stringify(product).includes('10.88.'),false);
  const small=structuredClone(profile);small.network.clientSubnet='10.204.0.0/30';
  assert.throws(()=>nativeH2iProfile(small),/at least a \/29/);
});

test('seed uses v1 records and grants only the initial administrator; missing or revoked membership is denied',async()=>{
  const {store,rows,calls}=fixture();
  await store.bootstrapUserCenter();
  assert.ok(rows.has('launcher-product-network:mx-h2i'));
  assert.ok(rows.has('dns-policy:native-dns-lab'));
  assert.deepEqual(await store.getMinCaveWorkspace('native-lab'),{revision:0,applications:[],policies:[]});
  const input={productId:'mx-h2i',identityKind:'user',userId:'admin',installId:'install-test',deviceId:'device-test'};
  await store.enrollLauncherNetworkLease(input);
  await assert.rejects(store.enrollLauncherNetworkLease({...input,userId:'other'}),{statusCode:403});
  await assert.rejects(store.enrollLauncherNetworkLease({...input,identityKind:'anonymous'}),{statusCode:403});
  await store.setLauncherProductUserAccess({productId:'mx-h2i',userId:'admin',blocked:true});
  await store.bootstrapUserCenter();
  await assert.rejects(store.enrollLauncherNetworkLease(input),{statusCode:403});
  assert.equal(calls.length,1,'denied requests never reach v1 enrollment');
  await store.setLauncherProductUserAccess({productId:'mx-h2i',userId:'other',blocked:false});
  assert.equal((await store.enrollLauncherNetworkLease({...input,userId:'other'})).userId,'other');
});

test('snapshot is adapted before v1 persistence and accurately reports unapplied peers',async()=>{
  const {store,rows}=fixture();await store.bootstrapUserCenter();
  const snapshot=await store.createLauncherNetworkSnapshot({appId:'mx-h2i',userId:'admin',leaseId:'lease-test'});
  assert.deepEqual(rows.get('launcher-network-snapshot:snapshot-test'),snapshot);
  const serialized=JSON.stringify(snapshot);
  for(const old of ['10.88.','internal.mx','corp.mx','oversea.example.com'])assert.equal(serialized.includes(old),false,old);
  assert.deepEqual(snapshot.dns.matchDomains,[profile.access.dns.zone]);
  assert.equal(snapshot.topology.internal.baseUrl,profile.access.publicBaseUrl);
  assert.equal(snapshot.topology.relayPlan.domesticRelay.listenPort,profile.network.endpoint.port);
  assert.equal(snapshot.nativeRuntime.networkReady,false);
  assert.equal(snapshot.nativeRuntime.peerApply.execution,'not-started');
  assert.equal(snapshot.signatures.digest.length,64);
  assert.notEqual(snapshot.signatures.digest,'old');
  await assert.rejects(store.createLauncherNetworkSnapshot({appId:'mx-h2i',userId:'other'}),{statusCode:403});
});

test('unsupported direct-peer calls never execute the Linux host-runner implementation',async()=>{
  const {controller,store}=fixture();await store.bootstrapUserCenter();
  assert.equal((await controller.syncInternalDirectPeer()).internalDirectPeerSync.status,'blocked');
  await assert.rejects(store.upsertLauncherProductNetwork({productId:'mx-h2i'}),/explicit migration/);
});

test('existing product from another profile is preserved and rejected',async()=>{
  const {store,rows}=fixture();
  rows.set('launcher-product-network:mx-h2i',{productId:'mx-h2i',nativeProfileHash:'another-deployment',serviceVip:'192.0.2.9'});
  await assert.rejects(store.bootstrapUserCenter(),/different profile/);
  assert.equal(rows.get('launcher-product-network:mx-h2i').serviceVip,'192.0.2.9');
});

test('client import contract exposes CA fingerprint and chosen DNS without exporting secrets or claiming importer readiness',()=>{
  const {runtime}=fixture();const output=nativeH2iClientProfile(runtime);
  assert.equal(output.config.bootstrapApiBaseUrl,profile.access.publicBaseUrl);
  assert.equal(output.config.splitDnsDomains,profile.access.dns.zone);
  assert.equal(output.trust.caFingerprint,'test-ca-fingerprint');
  assert.equal(output.trust.clientImporterImplemented,true);
  assert.equal(JSON.stringify(output).includes('must-not-export'),false);
  assert.throws(()=>adaptNativeH2iSnapshot(legacySnapshot(),profile,{domesticPublicKey:'invalid'}),/public key/);
});
