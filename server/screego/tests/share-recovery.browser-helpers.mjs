import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {pollBrowser} from './voice-test-poll.mjs';
export async function verifyShareRecovery([host,viewer]) {
 const result={startedAt:new Date().toISOString(),origin:new URL(host.url()).origin,syntheticIncidentState:true,timingMode:'production',stages:[]};
 const previousLabFlag=await host.evaluate(()=>({present:Object.prototype.hasOwnProperty.call(window,'__PARTYLAN_STABILITY_LAB__'),value:window.__PARTYLAN_STABILITY_LAB__===true}));
 result.previousStabilityLabFlag=previousLabFlag;
 await host.evaluate(()=>{window.__PARTYLAN_STABILITY_LAB__=false;});
 try {
 async function snap(){
  return {sender:await host.evaluate(async()=>{
   const pc=window.voiceTestPCs.find(p=>p.connectionState==='connected'&&p.getSenders().some(s=>s.track?.kind==='video'));
   const reports=[...(await pc.getStats()).values()];const v=reports.find(r=>r.type==='outbound-rtp'&&(r.kind==='video'||r.mediaType==='video'));
   return {level:pc._gcAdaptiveState?.level,probe:pc._gcAdaptiveState?.probeFromLevel,status:pc._gcAdaptiveState?.status,
    gate:pc._gcAdaptiveState?.recoveryGateReason,bwe:pc._gcAdaptiveLastSample?.availableOutgoingBitrate,pressure:pc._gcAdaptiveState?.pressure,content:pc._gcAdaptiveState?.contentState,width:v?.frameWidth,height:v?.frameHeight,fps:v?.framesPerSecond,
    frames:v?.framesEncoded,applyError:pc._gcParameterApplyError||'',encodings:pc._gcAppliedVideoEncodings||[]};
  }),receiver:await viewer.evaluate(async()=>{
   const pc=window.voiceTestPCs.find(p=>p.connectionState==='connected'&&p.getReceivers().some(r=>r.track?.kind==='video'));
   const reports=[...(await pc.getStats()).values()];const v=reports.find(r=>r.type==='inbound-rtp'&&(r.kind==='video'||r.mediaType==='video'));
   const video=[...document.querySelectorAll('video')].find(e=>e.srcObject?.getVideoTracks().length);
   return {width:v?.frameWidth,height:v?.frameHeight,fps:v?.framesPerSecond,frames:v?.framesDecoded,
    videoWidth:video?.videoWidth,paused:video?.paused,action:pc._gcViewerRecoveryAction||'',attempts:pc._gcViewerRecoveryState?.attempts||0,
    buffer:pc._gcReceiverBufferState?.targetMs};
  })};
 }
 for(const incident of [{reason:'network',level:8},{reason:'cpu',level:2}]){
  await host.evaluate(async incident=>{
   const pc=window.voiceTestPCs.find(p=>p.connectionState==='connected'&&p.getSenders().some(s=>s.track?.kind==='video'));
   if(pc._gcParameterUpdatePromise)await pc._gcParameterUpdatePromise;
   const old=pc._gcAdaptiveState;
   pc._gcAdaptiveState={...window.GameCastWebRTCAdaptive.createAdaptiveState(Date.now()-60000),
    pairId:old.pairId,generation:old.generation,level:incident.level,lastDownshiftPressure:incident.reason};
   pc._gcAppliedProfileKey='';
   const sender=pc.getSenders().find(s=>s.track?.kind==='video');const p=sender.getParameters();
   for(const e of p.encodings){e.scaleResolutionDownBy=incident.level===8?2:1;e.maxFramerate=30;e.maxBitrate=incident.level===8?4000000:8000000;}
   await sender.setParameters(p);
  },incident);
  await viewer.evaluate(()=>{const pc=window.voiceTestPCs.find(p=>p.getReceivers().some(r=>r.track?.kind==='video'));pc._gcReceiverBufferState={...window.GameCastWebRTCAdaptive.createReceiverBufferState(),targetMs:300};});
  await new Promise(r=>setTimeout(r,2500));
  const start=Date.now();const snapshots=[];let lastLevel;
  while(Date.now()-start<150000){
   const row=await snap();snapshots.push({elapsedMs:Date.now()-start,...row});
   if(process.env.RECOVERY_TEST_RESULT)await writeFile(process.env.RECOVERY_TEST_RESULT,JSON.stringify({...result,currentStage:incident,snapshots},null,2));
   if(row.sender.level!==lastLevel){console.log('Recovery',incident.reason,'level',row.sender.level,'actual',row.sender.width,row.sender.height,'receiver',row.receiver.width,row.receiver.height,'gate',row.sender.gate,'caps',JSON.stringify(row.sender.encodings));lastLevel=row.sender.level;}
   if(row.sender.level===0&&row.sender.probe===null&&row.sender.height>=1000&&row.receiver.height>=1000&&row.receiver.frames>10)break;
   await new Promise(r=>setTimeout(r,2000));
  }
  const last=snapshots.at(-1);result.stages.push({...incident,snapshots});
  assert.equal(last.sender.level,0,'recovery never reached full profile');assert.equal(last.sender.probe,null,'final probe not committed');
  assert.ok(last.sender.height>=1000&&last.receiver.height>=1000,'actual video dimensions did not recover');
  assert.equal(last.sender.applyError,'');
 }
 // Presentation-only stall: incoming/decoding continues, but the video element is paused.
 await viewer.evaluate(()=>[...document.querySelectorAll('video')].find(e=>e.srcObject?.getVideoTracks().length).pause());
 await pollBrowser(viewer,()=>{
  const pc=window.voiceTestPCs.find(p=>p.getReceivers().some(r=>r.track?.kind==='video'));
  const video=[...document.querySelectorAll('video')].find(e=>e.srcObject?.getVideoTracks().length);
  return pc?._gcViewerRecoveryAction==='reset-playback'&&video?.paused===false;
 },null,25000);
 const after=await snap();assert.notEqual(after.receiver.action,'restart-media');result.playbackStallRecovered=after;
 result.passed=true;result.finishedAt=new Date().toISOString();
 if(process.env.RECOVERY_TEST_RESULT)await writeFile(process.env.RECOVERY_TEST_RESULT,JSON.stringify(result,null,2));
 console.log('PASS real sender/receiver 1080p recovery after floor and CPU-tier incidents; presentation watchdog');
 return result;
 } finally {
  await host.evaluate(previous=>{if(previous.present)window.__PARTYLAN_STABILITY_LAB__=previous.value;else delete window.__PARTYLAN_STABILITY_LAB__;},previousLabFlag);
 }
}
