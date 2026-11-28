import {createRequire} from 'node:module';
import {writeFile,mkdir} from 'node:fs/promises';
import assert from 'node:assert/strict';
const {chromium}=createRequire(process.env.PLAYWRIGHT_PACKAGE)('playwright-core');
const browser=await chromium.launch({executablePath:process.env.CHROME_PATH,headless:true,args:['--autoplay-policy=no-user-gesture-required']});
const results=[];
try {
 const page=await browser.newPage();
 await page.goto(process.env.SCREEGO_UI_ORIGIN || 'http://127.0.0.1:18180/',{waitUntil:'domcontentloaded'});
 for(const optimized of [false,true,false,true]){
  const result=await page.evaluate(async optimized=>{
   const {applyScreenStartupDescription,screenStartupKbps}=await import('/src/screenStartup.ts');
   const canvas=document.createElement('canvas');canvas.width=1920;canvas.height=1080;
   const ctx=canvas.getContext('2d');let frame=0;
   const timer=setInterval(()=>{frame++;for(let y=0;y<1080;y+=90)for(let x=0;x<1920;x+=120){ctx.fillStyle=`hsl(${(frame*17+x+y)%360} 80% ${(frame+x)%2?35:65}%)`;ctx.fillRect(x,y,120,90);}ctx.fillStyle='white';ctx.font='90px sans-serif';ctx.fillText(String(frame),50+(frame*11)%1300,500);},1000/60);
   const stream=canvas.captureStream(60);const track=stream.getVideoTracks()[0];
   const a=new RTCPeerConnection();const b=new RTCPeerConnection();const video=document.createElement('video');video.autoplay=true;video.muted=true;document.body.append(video);
   a.onicecandidate=e=>{if(e.candidate)void b.addIceCandidate(e.candidate).catch(()=>{});};b.onicecandidate=e=>{if(e.candidate)void a.addIceCandidate(e.candidate).catch(()=>{});};b.ontrack=e=>{video.srcObject=e.streams[0];};
   try {
    const sender=a.addTrack(track,stream);const params=sender.getParameters();params.encodings[0].maxBitrate=16000000;params.encodings[0].maxFramerate=60;await sender.setParameters(params);
    const hint=optimized?screenStartupKbps(track):0;
    const offer=await applyScreenStartupDescription(d=>a.setLocalDescription(d),await a.createOffer({offerToReceiveVideo:true}),hint);
    await b.setRemoteDescription(offer);const answer=await b.createAnswer();await b.setLocalDescription(answer);
    await applyScreenStartupDescription(d=>a.setRemoteDescription(d),answer,hint);
    const samples=[];const start=performance.now();let prev;
    while(performance.now()-start<5000){
     await new Promise(r=>setTimeout(r,500));const stats=await a.getStats();const out=[...stats.values()].find(x=>x.type==='outbound-rtp'&&x.kind==='video');const pair=[...stats.values()].find(x=>x.type==='candidate-pair'&&x.state==='succeeded'&&x.nominated);const ins=[...(await b.getStats()).values()].find(x=>x.type==='inbound-rtp'&&x.kind==='video');
     samples.push({ms:Math.round(performance.now()-start),mbps:prev&&out?(out.bytesSent-prev.bytesSent)*8/(out.timestamp-prev.timestamp)/1000:null,targetMbps:out?.targetBitrate/1e6,availableMbps:pair?.availableOutgoingBitrate/1e6,framesEncoded:out?.framesEncoded,framesDecoded:ins?.framesDecoded,qualityReason:out?.qualityLimitationReason,frameWidth:out?.frameWidth,frameHeight:out?.frameHeight});prev=out;
    }
    return {optimized,hintKbps:hint,track:{width:1920,height:1080,frameRate:60},samples,offerHint:offer.sdp.includes('x-google-start-bitrate'),remoteHint:a.remoteDescription.sdp.includes('x-google-start-bitrate')};
   }finally{clearInterval(timer);a.close();b.close();track.stop();video.remove();}
  },optimized);
  assert.ok(result.samples.at(-1).framesDecoded>20,'video not decoded');results.push(result);console.log(JSON.stringify(result));
 }
 await mkdir('outputs/PartyLAN-web-startup-v8',{recursive:true});await writeFile('outputs/PartyLAN-web-startup-v8/startup-browser-comparison.json',JSON.stringify({results},null,2));
}finally{await browser.close();}
