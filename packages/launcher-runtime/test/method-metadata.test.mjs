import 'reflect-metadata';
import test from 'node:test';
import assert from 'node:assert/strict';
import { preserveMethodMetadata } from '../src/method-metadata.mjs';
import { installNativeH2iIdentityPolicy } from '../src/h2i-identity.mjs';

test('native SDK replacement retains Nest method routing metadata',()=>{
  class Sdk {token(){}}
  const original=Sdk.prototype.token;
  Reflect.defineMetadata('path','oauth/token',original);Reflect.defineMetadata('method',1,original);
  installNativeH2iIdentityPolicy({SdkGatewayController:Sdk,runtime:{}});
  assert.notEqual(Sdk.prototype.token,original);
  assert.equal(Reflect.getMetadata('path',Sdk.prototype.token),'oauth/token');
  assert.equal(Reflect.getMetadata('method',Sdk.prototype.token),1);
});
test('copying route metadata also preserves symbol-based guard metadata',()=>{
  const key=Symbol('guards'),original=()=>{},replacement=()=>{};
  Reflect.defineMetadata(key,['guard'],original);preserveMethodMetadata(original,replacement);
  assert.deepEqual(Reflect.getMetadata(key,replacement),['guard']);
});
