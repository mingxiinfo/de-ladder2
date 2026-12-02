import test from 'node:test';
import assert from 'node:assert/strict';
import { installNativeH2iIdentityPolicy,nativeServiceApplications } from '../src/h2i-identity.mjs';
import { readFile } from 'node:fs/promises';
import { serviceGeneration,validateServiceRules } from '../src/service-rules.mjs';

function fixture() {
  const rows=new Map(),issued=[];
  const user={userId:'native-user',status:'active',roleIds:['mx-admin'],profile:{department:'Engineering',externalIds:{}},appAccess:{deniedAppIds:[]}};
  const auth={active:true,tokenKind:'jwt',authProvider:'local-password',appId:'mx-h2i',scopes:['auth.read'],principal:{kind:'user',userId:user.userId},issuedAt:new Date().toISOString()};
  let access={productId:'mx-h2i',userId:user.userId,blocked:false};
  const store={introspectToken:async()=>auth,getUserCenterUser:async()=>user,getLauncherProductUserAccess:async()=>access,
    getRecord:async(kind,id)=>rows.get(`${kind}:${id}`),upsertRecord:async(kind,id,value)=>{rows.set(`${kind}:${id}`,value);return value;},
    getMinCaveWorkspace:async()=>({applications:[{id:'app-test',published:true}],policies:[]}),
    recordMinCaveDevice:async(userId,device)=>rows.set('device',{userId,...device}),listMinCaveDevices:async()=>[rows.get('device')].filter(Boolean)};
  class SdkGatewayController {async token(body){issued.push(body);return {token:{access_token:'test-only'}};}}
  class MinCaveService {
    config={siteId:'internal-test'};store=store;
    async identity(){throw new Error('Legacy Feishu identity must not run');}
    async session(){throw new Error('Legacy admission must not run');}
    async devices(){throw new Error('Legacy admission must not run');}
    async members(){throw new Error('Legacy management must not run');}
    async updateWorkspace(){throw new Error('Legacy management must not run');}
    async update(){throw new Error('Legacy management must not run');}
  }
  const helpers={passwordSessionActive:(user,issued)=>!user.webSessionsInvalidBefore||issued*1000>Date.parse(user.webSessionsInvalidBefore),
    mincaveApplications:workspace=>workspace.applications,mincaveSessionDevice:body=>body?.device??null};
  installNativeH2iIdentityPolicy({SdkGatewayController,MinCaveService,runtime:{profile:{deploymentId:'test'}},helpers});
  return {sdk:new SdkGatewayController(),mincave:new MinCaveService(),user,auth,rows,issued,revoke:()=>{access={...access,blocked:true};}};
}

test('H2I catalog advertises only confirmed HTTP mappings while gateway evidence is fresh',async()=>{
 const profile=JSON.parse(await readFile(new URL('../../launcher-bootstrap/examples/windows-internal.example.json',import.meta.url),'utf8')),runtime={profile};
 const services=validateServiceRules(profile,[{id:'web',name:'业务应用',protocol:'http',upstream:{host:'127.0.0.1',port:3000,scheme:'http'},internalPort:38080,domesticPort:38080,enabled:true,access:'h2i'}]);
 const state={schemaVersion:1,deploymentId:profile.deploymentId,revision:1,appliedRevision:1,services,appliedServices:services,tasks:[]};
 const gateway={deploymentId:profile.deploymentId,phase:'ready',generation:serviceGeneration(services),checkedAt:new Date().toISOString()};
 const read=async path=>path.endsWith('gateway-status.json')?gateway:state;
 assert.deepEqual((await nativeServiceApplications(runtime,{read})).map(a=>({id:a.id,url:a.url})),[{id:'qp-web',url:'https://launcher.lab.internal:38080/'}]);
 gateway.phase='failed';assert.deepEqual(await nativeServiceApplications(runtime,{read}),[]);
 gateway.phase='ready';gateway.checkedAt='2000-01-01';assert.deepEqual(await nativeServiceApplications(runtime,{read}),[]);
});

test('SDK only delegates local mx-h2i password grants to the existing verifier and rate limiter',async()=>{
  const {sdk,issued}=fixture();
  await sdk.token({grant_type:'password',appId:'mx-h2i',username:'owner',password:'test-only',scope:'admin.write'});
  assert.equal(issued.length,1);assert.equal(issued[0].scope,'auth.read');assert.deepEqual(issued[0].scopes,['auth.read']);
  for(const body of [{grant_type:'client_credentials',appId:'mx-h2i'},{grant_type:'password',grantType:'client_credentials',appId:'mx-h2i'},
    {grant_type:'password',appId:'other'},{grant_type:'password',appId:'mx-h2i',audience:'other'}]) {
    await assert.rejects(sdk.token(body,undefined,undefined),{statusCode:403});
  }
  assert.equal(issued.length,1,'forbidden grants never reach v1 credential handling');
});

test('native MinCave keeps the IAM subject, records native membership and never fabricates Feishu identity',async()=>{
  const {mincave,user,rows}=fixture();
  const result=await mincave.session('Bearer test-token',{device:{deviceId:'device-test'}});
  assert.equal(result.userId,user.userId);assert.equal(result.allowed,true);assert.equal(result.authProvider,'local-password');
  assert.equal(result.canManage,false);assert.equal(result.management.available,false);
  const member=rows.get(`mincave-member:${user.userId}`);
  assert.equal(member.userId,user.userId);assert.equal(member.authProvider,'local-password');assert.equal(member.feishuSubject,'');
  assert.deepEqual(user.profile.externalIds,{});
  assert.equal((await mincave.devices('Bearer test-token')).devices[0].deviceId,'device-test');
  await assert.rejects(mincave.members('Bearer test-token'),{statusCode:503});
});

test('service accounts, foreign apps, missing membership and password-revoked tokens cannot enter MinCave',async()=>{
  for(const change of [f=>{f.auth.principal.kind='service-account';},f=>{f.auth.tokenKind='service-token';},f=>{f.auth.appId='other';},
    f=>{f.auth.authProvider='feishu';},f=>{f.auth.active=false;},f=>f.revoke(),f=>{f.user.webSessionsInvalidBefore=new Date(Date.now()+1000).toISOString();}]) {
    const f=fixture();change(f);await assert.rejects(f.mincave.session('Bearer test-token'));assert.equal(f.rows.size,0);
  }
});

test('existing Feishu-linked membership requires explicit migration and is preserved',async()=>{
  const {mincave,user,rows}=fixture();
  const existing={userId:user.userId,tenantKey:'old-enterprise',feishuSubject:'old-subject'};
  rows.set(`mincave-member:${user.userId}`,existing);
  await assert.rejects(mincave.session('Bearer test-token'),{statusCode:403});
  assert.deepEqual(rows.get(`mincave-member:${user.userId}`),existing);
});
