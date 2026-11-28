import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';
const source=await readFile(new URL('./screego/deploy/inject.js',import.meta.url),'utf8');
const queue=source.slice(source.indexOf('  function applyBitrate(pc)'),source.indexOf('  function applyBitrateNow(pc)'));
test('video parameter updates are serial and queued work reads the newest profile',async()=>{
 let active=0,max=0,profile=1;const applied=[];const releases=[];
 const context=vm.createContext({Promise,applyBitrateNow:async()=>{active++;max=Math.max(max,active);const value=profile;await new Promise(r=>releases.push(r));applied.push(value);active--;return true;}});
 vm.runInContext(queue,context);const pc={connectionState:'connected'};
 const first=context.applyBitrate(pc);await new Promise(r=>setImmediate(r));
 profile=2;const second=context.applyBitrate(pc);profile=3;const third=context.applyBitrate(pc);
 assert.equal(active,1);releases.shift()();await first;await new Promise(r=>setImmediate(r));
 releases.shift()();await second;await new Promise(r=>setImmediate(r));releases.shift()();await third;
 assert.equal(max,1);assert.deepEqual(applied,[1,3,3]);assert.equal(pc._gcParameterUpdatePromise,null);
});
test('closing a peer prevents a queued parameter update',async()=>{
 let called=0;const context=vm.createContext({Promise,applyBitrateNow:async()=>{called++;return true;}});vm.runInContext(queue,context);
 const pc={connectionState:'connected'};const pending=context.applyBitrate(pc);pc.connectionState='closed';assert.equal(await pending,false);assert.equal(called,0);
});
