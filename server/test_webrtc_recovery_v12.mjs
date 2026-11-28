import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import test from 'node:test';
const require=createRequire(import.meta.url);
const api=require('./webrtc_adaptive_policy.js');
function sample(now, level=8, overrides={}) {
 const profile=api.computeEncodingProfile({sourceWidth:1920,sourceHeight:1080,configuredFps:60,targetBitrate:16000000,level});
 const next=api.computeEncodingProfile({sourceWidth:1920,sourceHeight:1080,configuredFps:60,targetBitrate:16000000,level:Math.max(0,level-1)});
 return {now,valid:true,pairId:'recovery-fixture',generation:0,maxLevel:8,
  profileKbps:profile.maxBitrate/1000,nominalKbps:profile.nominalBitrate/1000,degradeFloorKbps:profile.degradeFloorBitrate/1000,
  nextProfileKbps:next.maxBitrate/1000,nextNominalKbps:next.nominalBitrate/1000,nextDegradeFloorKbps:next.degradeFloorBitrate/1000,
  profileMaxFramerate:profile.maxFramerate,qualityLimitationReason:'none',lossPercent:0,jitterMs:0,
  outboundKbps:800,availableOutgoingBitrate:8000000,senderCapturedFps:profile.maxFramerate,
  senderEncodedFps:profile.maxFramerate,senderSentFps:profile.maxFramerate,senderKbitsPerFrame:800/profile.maxFramerate,
  senderPacketSendDelayMs:0.01,senderRetransmitPercent:0,bandwidthLimitedMsDelta:0,
  receiverBound:true,receiverReportId:String(now),receiverReportedAtUnix:now/1000,receiverReportAgeMs:200,
  receiverDecodedFps:profile.maxFramerate,receiverIncomingKbps:780,receiverLossPercent:0,receiverJitterMs:1,...overrides};
}
function state(level=8){return {...api.createAdaptiveState(0),level,pairId:'recovery-fixture',lastDownshiftPressure:'network'};}
test('incident: a healthy low-bitrate 540p stream commits an upgrade despite low delivered capacity',()=>{
 let s={...state(7),probeFromLevel:8,probeStartedAt:10000,probeUntil:18000,probeReceiverRequired:true,probeTargetFloorKbps:2200};
 let commits=[];
 for(const now of [12000,14000,16000,18000]){const r=api.evaluateAdaptiveSample(s,sample(now,7));s=r.state;if(r.decision)commits.push(r.decision.type);}
 assert.ok(commits.includes('probe-commit'),JSON.stringify(commits));assert.equal(s.level,7);
});
test('quiet content must not keep a recovered connection at the floor forever',()=>{
 let s=state();let probe;
 for(let now=2000;now<=30000;now+=2000){let r=api.evaluateAdaptiveSample(s,sample(now,s.level,{outboundKbps:120,receiverIncomingKbps:118,senderKbitsPerFrame:4}));s=r.state;if(r.decision?.type==='probe'){probe=r.decision;break;}}
 assert.equal(probe?.type,'probe');
});
test('all nine profiles recover within two minutes on a clean high-capacity route',()=>{
 let s=state();let commits=0;
 for(let now=2000;now<=120000 && (s.level>0 || s.probeFromLevel!==null);now+=2000){let r=api.evaluateAdaptiveSample(s,sample(now,s.level,{availableOutgoingBitrate:25000000,outboundKbps:500,receiverIncomingKbps:490,senderKbitsPerFrame:5}));s=r.state;if(r.decision?.type==='probe-commit')commits++;}
 assert.equal(s.level,0);assert.equal(commits,8);
});
test('real network congestion still prevents upgrades',()=>{
 let s=state();
 for(let now=2000;now<=90000;now+=2000){let r=api.evaluateAdaptiveSample(s,sample(now,s.level,{availableOutgoingBitrate:700000,receiverLossPercent:12,receiverJitterMs:150,senderRetransmitPercent:8,senderPacketSendDelayMs:50}));s=r.state;assert.notEqual(r.decision?.type,'probe');}
 assert.equal(s.level,8);
});
test('a clean lower-FPS source drains the receiver buffer after the fault',()=>{
 let s={...api.createReceiverBufferState(),targetMs:300};
 for(let i=0;i<24;i++)s=api.evaluateReceiverBufferSample(s,{targetFps:60,arrivalFps:30,decodedFps:30,lossPercent:0,jitterMs:1,framesDroppedDelta:0}).state;
 assert.equal(s.targetMs,80);
});
test('CPU pressure blocks an upgrade and clearing CPU pressure permits it',()=>{
 let s={...state(),lastDownshiftPressure:'cpu'};
 for(let now=2000;now<=10000;now+=2000){let r=api.evaluateAdaptiveSample(s,sample(now,s.level,{qualityLimitationReason:'cpu',senderEncodedFps:4,senderSentFps:4}));s=r.state;assert.notEqual(r.decision?.type,'probe');}
 let committed=false;
 for(let now=12000;now<=45000;now+=2000){let r=api.evaluateAdaptiveSample(s,sample(now,s.level));s=r.state;if(r.decision?.type==='probe-commit'){committed=true;break;}}
 assert.ok(committed);
});
test('watchdog only escalates for arriving video that stops decoding or rendering',()=>{
 let s;let actions=[];
 for(let now=2000;now<=40000;now+=2000){let r=api.evaluateViewerRecoverySample(s,{now,valid:true,connected:true,visible:true,framesReceivedDelta:60,framesDecodedDelta:0,renderedFramesDelta:0});s=r.state;if(r.action)actions.push({now,action:r.action});}
 assert.deepEqual(actions,[{now:8000,action:'reset-playback'},{now:18000,action:'restart-media'}]);
 const healthy=api.evaluateViewerRecoverySample(s,{now:42000,valid:true,connected:true,framesReceivedDelta:60,framesDecodedDelta:60,renderedFramesDelta:60});
 assert.equal(healthy.state.attempts,0);assert.equal(healthy.state.stalledSince,null);
});
test('watchdog ignores a still image, hidden tab, manual pause, and disconnected media',()=>{
 for(const extra of [{framesReceivedDelta:0},{visible:false},{userPaused:true},{connected:false},{valid:false}]){
  let s;
  for(let now=2000;now<=40000;now+=2000){const r=api.evaluateViewerRecoverySample(s,{now,valid:true,connected:true,visible:true,framesReceivedDelta:60,framesDecodedDelta:0,...extra});s=r.state;assert.equal(r.action,null);}
 }
});
test('watchdog also repairs a stalled element when RTP continues to decode',()=>{
 let s;let action;
 for(let now=2000;now<=8000;now+=2000){const r=api.evaluateViewerRecoverySample(s,{now,valid:true,connected:true,framesReceivedDelta:60,framesDecodedDelta:60,renderedFramesDelta:0});s=r.state;action=r.action;}
 assert.equal(action,'reset-playback');
});
