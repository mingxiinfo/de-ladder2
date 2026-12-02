import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { parallelFiles } from '../src/parallel.mjs';
test('artifact concurrency is bounded and failures settle all active writes before returning',async()=>{
  let active=0,peak=0,finished=0;
  const error=Object.assign(new Error('disk-full'),{code:'ENOSPC'});
  await assert.rejects(parallelFiles(Array.from({length:100},(_,i)=>i),async index=>{
    active++;peak=Math.max(peak,active);
    try{if(index===2)throw error;await delay(15);finished++;}finally{active--;}
  },4),{code:'ENOSPC'});
  assert.equal(active,0);assert.ok(peak<=4);assert.equal(finished,3);
});
