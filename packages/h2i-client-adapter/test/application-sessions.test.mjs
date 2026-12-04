import test from 'node:test';
import assert from 'node:assert/strict';
import {clearOwnedApplicationSessions} from '../src/application-sessions.mjs';

function session(calls,{fails=false}={}){
  return {webRequest:{onBeforeRequest(handler){let decision;handler({},value=>{decision=value;});assert.deepEqual(decision,{cancel:true});calls.push('block');}},setCertificateVerifyProc(value){assert.equal(value,null);calls.push('reset-trust');},
    closeAllConnections:async()=>{calls.push('connections');},clearStorageData:async()=>{calls.push('storage');if(fails)throw new Error('fixture storage failure');},clearCache:async()=>{calls.push('cache');},clearAuthCache:async()=>{calls.push('auth');}};
}

test('clears only owned windows and sessions, including storage, cache, auth and open connections',async()=>{
  let closed=0;const calls=[],owned={isDestroyed:()=>false,destroy(){closed++;}},unrelated={destroy(){throw new Error('must not touch other apps');}};
  const windows=new Set([owned]),sessions=new Map([['owned',session(calls)]]);await clearOwnedApplicationSessions(windows,sessions);
  assert.equal(closed,1);assert.equal(windows.size,0);assert.equal(sessions.size,0);assert.deepEqual(calls,['block','reset-trust','connections','storage','cache','auth']);assert.equal(typeof unrelated.destroy,'function');
});

test('partial cleanup retires requests, continues other cleanup, and retains only failed sessions for a retry',async()=>{
  const failedCalls=[],goodCalls=[],failed=session(failedCalls,{fails:true}),sessions=new Map([['failed',failed],['good',session(goodCalls)]]);
  await assert.rejects(clearOwnedApplicationSessions(new Set(),sessions),{code:'APPLICATION_SESSION_CLEANUP_FAILED'});
  assert.deepEqual([...sessions.keys()],['failed']);assert.deepEqual(failedCalls,['block','reset-trust','connections','storage','cache','auth']);assert.deepEqual(goodCalls,failedCalls);
  failed.clearStorageData=async()=>{};await clearOwnedApplicationSessions(new Set(),sessions);assert.equal(sessions.size,0);
});
