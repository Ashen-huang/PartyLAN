// Integration test with a real Chromium microphone, WebRTC and the Go SFU.
// Requires playwright-core, the patched UI's Vite dependencies, and a built SFU.
import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import {spawn} from 'node:child_process';
import http from 'node:http';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
import {writeFile, unlink} from 'node:fs/promises';
import path from 'node:path';
import {pollBrowser} from './voice-test-poll.mjs';

const ui = path.resolve(process.env.SCREEGO_UI_ROOT);
const binary = path.resolve(process.env.VOICE_SFU_TEST_BINARY);
const require = createRequire(path.join(ui, 'package.json'));
const playwright = createRequire(path.resolve(process.env.PLAYWRIGHT_PACKAGE || 'package.json'))('playwright-core');
const {build} = await import(pathToFileURL(require.resolve('vite')).href);
const origin = 'http://127.0.0.1:18150';
const secret = 'local-browser-integration-only';
const entry = path.join(ui, '.partylan-voice-browser-test.tsx');
let browser, service, web;
const logs = [];
let renewals = 0;
try {
    await writeFile(entry, `import React from 'react';
import {createRoot} from 'react-dom/client';
import {loadSettings, saveSettings} from './src/settings';
import {useRoomVoice, VoiceSettings, VoiceMemberControls} from './src/voice/RoomVoice';
import {captureMicrophone} from './src/voice/MicrophoneCapture';
import {VoicePlayback} from './src/voice/VoicePlayback';
import {createVoiceGain} from './src/voice/AudioProcessing';
window.captureMicrophone = captureMicrophone; window.VoicePlayback = VoicePlayback; window.createVoiceGain = createVoiceGain;
const id = new URL(location.href).searchParams.get('id');
window.pcs = []; window.captures = []; window.active = false;
window.testAudio = []; window.workletLoads = 0; window.syntheticContexts = [];
const NativeAudio = window.Audio;
window.Audio = class extends NativeAudio {constructor(...args) {super(...args); window.testAudio.push(this);}};
const nativeAddModule = AudioWorklet.prototype.addModule;
AudioWorklet.prototype.addModule = function(...args) {
    window.workletLoads++;
    if (window.failDenoiser) return Promise.reject(new Error('simulated worklet load failure'));
    return nativeAddModule.apply(this, args);
};
const nativeCapture = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
navigator.mediaDevices.getUserMedia = async (options) => {
    if (window.denyMicrophone) throw new DOMException('denied', 'NotAllowedError');
    let stream;
    if (window.syntheticMicrophone) {
        const context = new AudioContext(); await context.resume(); window.syntheticContexts.push(context);
        let source;
        if (window.syntheticMicrophone === 'noise') {
            source = context.createBufferSource(); const buffer = context.createBuffer(1, 48000, 48000);
            const data = buffer.getChannelData(0); let seed=1, pink=0;
            for(let i=0;i<data.length;++i){seed=(Math.imul(seed,1664525)+1013904223)|0;const white=seed/2147483648;pink=.97*pink+.03*white;data[i]=white*.5+pink*2;}
            source.buffer = buffer; source.loop = true;
        } else { source = context.createOscillator(); source.frequency.value = 440; }
        const gain = context.createGain(); gain.gain.value = 0.02;
        const destination = context.createMediaStreamDestination();
        source.connect(gain); gain.connect(destination); source.start(); stream = destination.stream;
    } else stream = await nativeCapture(options);
    window.captures.push(stream);
    if (window.delayCapture) await new Promise(resolve => {window.releaseCapture = resolve;});
    return stream;
};
window.__PARTYLAN_VOICE_ADAPTER__ = {
    PeerConnection: class extends RTCPeerConnection {constructor(config) {super(config); window.pcs.push(this);}},
    WebSocket, names: () => ({alice:'Alice', bob:'Bob', carol:'Carol'}),
    participants: () => [],
    credential: async () => ({...(await (await fetch('/token?id='+id)).json()), participantId: id})
};
const Harness = () => {
 const voice = useRoomVoice('browser-test');
 const [settings, setSettings] = React.useState(loadSettings);
 window.voice = voice;
 const updateSettings = patch => {
   const next = {...settings, ...patch}; setSettings(next); saveSettings(next);
   voice.session.current?.applySettings(next);
 };
 window.updateAudioSettings = updateSettings;
 return <><VoiceSettings voice={voice} settings={settings} updateSettings={updateSettings} open={true}/>
 <button onClick={()=>void voice.session.current?.enableMicrophone()}>{voice.state.muted?'开启麦克风':'关闭麦克风'}</button>
 <button onClick={()=>voice.session.current?.leave()}>退出语音</button>
 {voice.state.members.map(member=><div key={member.participantId}><span>{window.__PARTYLAN_VOICE_ADAPTER__.names()[member.participantId]} · {voice.state.speaking.includes(member.participantId)?'正在说话':'在线'}</span><VoiceMemberControls participantId={member.participantId} name={member.participantId} state={voice.state} session={voice.session}/></div>)}</>;
};
createRoot(document.getElementById('root')).render(<Harness/>);`);
    const result = await build({root: ui, configFile: false, logLevel:'error', define:{'process.env.NODE_ENV':'"production"'}, build:{write:false, minify:false, lib:{entry, formats:['es'], fileName:'harness'}, rolldownOptions:{output:{codeSplitting:false}}}});
    const assets = (Array.isArray(result) ? result[0] : result).output.filter(file => file.type === 'asset');
    const javascript = (Array.isArray(result) ? result[0] : result).output.find(file => file.type==='chunk').code;
    web = http.createServer((req, res) => {
        const url = new URL(req.url, origin);
        if (url.pathname === '/token') {
            renewals++;
            const now = Math.floor(Date.now()/1000);
            const claims = {aud:'voice-sfu',room:'browser-test',participantId:url.searchParams.get('id'),clientType:'web',iat:now,exp:now+60,jti:'browser-integration'};
            const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
            res.setHeader('Content-Type','application/json');
            res.end(JSON.stringify({token:payload+'.'+createHmac('sha256',secret).update(payload).digest('base64url')})); return;
        }
        const asset = assets.find(file => '/' + file.fileName === url.pathname);
        if (asset) {
            res.setHeader('Content-Type', url.pathname.endsWith('.wasm') ? 'application/wasm' : 'text/javascript');
            res.end(asset.source); return;
        }
        if (url.pathname === '/app.js') {res.setHeader('Content-Type','text/javascript'); res.end(javascript); return;}
        res.setHeader('Content-Type','text/html; charset=utf-8');
        res.end('<!doctype html><html><meta charset="utf-8"><title>PartyLAN voice integration</title><div id="root"></div><script type="module" src="/app.js"></script></html>');
    });
    web.on('upgrade',(req,socket,head)=>{
        const upstream=http.request({host:'127.0.0.1',port:18154,path:'/ws/web',headers:req.headers});
        upstream.on('upgrade',(res,peer,peerHead)=>{
            socket.write('HTTP/1.1 101 Switching Protocols\r\n'+Object.entries(res.headers).map(([key,value])=>key+': '+value).join('\r\n')+'\r\n\r\n');
            if(head.length)peer.write(head); if(peerHead.length)socket.write(peerHead);
            socket.pipe(peer);peer.pipe(socket); socket.on('error',()=>peer.destroy());peer.on('error',()=>socket.destroy());
            socket.on('close',()=>peer.destroy());peer.on('close',()=>socket.destroy());
        });
        upstream.on('error',()=>socket.destroy());upstream.end();
    });
    await new Promise(resolve=>web.listen(18150,'127.0.0.1',resolve));
    service=spawn(binary,[],{env:{...process.env,GAMECAST_VOICE_SECRET:secret,VOICE_SFU_LISTEN_ADDR:'127.0.0.1:18154',VOICE_SFU_UDP_ADDR:'0.0.0.0:18154',VOICE_SFU_PUBLIC_IP:'',VOICE_SFU_ICE_SERVERS_JSON:'[]',VOICE_SFU_WEB_ORIGINS:origin},windowsHide:true});
    service.stderr.on('data',chunk=>logs.push(chunk.toString()));
    await new Promise((resolve,reject)=>{
        const started=Date.now();
        const check=()=>fetch('http://127.0.0.1:18154/health').then(resolve).catch(()=>Date.now()-started>10000?reject(new Error('SFU did not start')):setTimeout(check,100));check();
    });
    browser=await playwright.chromium.launch({executablePath:process.env.CHROME_PATH,headless:true,args:['--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream',...(process.env.VOICE_STRICT_AUTOPLAY ? [] : ['--autoplay-policy=no-user-gesture-required'])]});
    const context=await browser.newContext({permissions:['microphone']});
    const a=await context.newPage(), b=await context.newPage();
    for (const [index,page] of [a,b].entries()) {
        page.on('pageerror',error=>logs.push(error.stack));
        page.on('console',message=>{if(message.type()==='warning')console.log(message.text());});
        page.on('websocket',socket=>{
            socket.on('framereceived',frame=>logs.push(`${index} received ${frame.payload}`));
            socket.on('framesent',frame=>{
                const message=JSON.parse(frame.payload);
                if (message.token) message.token='[redacted]';
                logs.push(`${index} sent ${JSON.stringify(message)}`);
            });
        });
    }
    const connected=page=>page.getByText('房间语音 · 已连接',{exact:true}).waitFor({timeout:15000});
    const received=async page=>pollBrowser(page,async()=>{
        const pc=window.pcs.at(-1); if(!pc)return false;
        const stats=await pc.getStats();return [...stats.values()].some(report=>report.type==='inbound-rtp'&&report.kind==='audio'&&report.packetsReceived>5);
    },null,15000);
    await a.goto(origin+'/?id=alice'); await b.goto(origin+'/?id=bob');
    await connected(a);
    assert.equal(await a.evaluate(()=>window.captures.length),0,'joining requested microphone');
    await connected(b);
    await a.getByRole('button',{name:'开启麦克风',exact:true}).click();
    await a.getByRole('button',{name:'关闭麦克风',exact:true}).waitFor(); await received(b);
    await b.getByRole('button',{name:'开启麦克风',exact:true}).click();
    await b.getByRole('button',{name:'关闭麦克风',exact:true}).waitFor(); await received(a);
    await a.getByText('Bob · 正在说话',{exact:true}).waitFor({timeout:10000});
    await b.getByText('Alice · 正在说话',{exact:true}).waitFor({timeout:10000});
    console.log('PASS listen-only -> microphone, bidirectional real browser RTP and renegotiation');
    assert.equal(await a.evaluate(() => {const c=window.voice.session.current.microphone;return c.track!==c.rawTrack && !window.voice.state.error;}),true,'RNNoise did not produce the outgoing microphone track');
    assert.equal(await a.evaluate(() => window.voice.session.current.microphone.rawTrack.getSettings().noiseSuppression),true,'desktop RNNoise disabled native noise suppression');
    await a.getByRole('switch',{name:'麦克风降噪'}).uncheck();
    await pollBrowser(a,()=>{const c=window.voice.session.current.microphone;return c && c.track===c.rawTrack && c.rawTrack.getSettings().noiseSuppression===false;});
    await a.evaluate(()=>window.failDenoiser=true);
    await a.getByRole('switch',{name:'麦克风降噪'}).check();
    await a.getByText('AI降噪暂不可用，已使用浏览器降噪',{exact:true}).waitFor();
    await received(b);
    assert.equal(await a.evaluate(()=>window.voice.session.current.microphone.rawTrack.getSettings().noiseSuppression),true,'browser suppression fallback was not enabled');
    await a.evaluate(()=>window.failDenoiser=false);
    await a.getByRole('switch',{name:'麦克风降噪'}).uncheck();
    await pollBrowser(a,()=>window.voice.session.current.microphone?.track===window.voice.session.current.microphone?.rawTrack && !window.voice.state.error);
    await a.getByRole('switch',{name:'麦克风降噪'}).check();
    await pollBrowser(a,()=>{const c=window.voice.session.current.microphone;return c && c.track!==c.rawTrack && !window.voice.state.error;});
    const captureCount = await a.evaluate(() => window.captures.length);
    await a.evaluate(() => window.updateAudioSettings({microphoneGain: 300}));
    await a.waitForTimeout(100);
    assert.equal(await a.evaluate(() => window.captures.length), captureCount, 'gain change re-captured an existing RNNoise microphone');
    await a.evaluate(() => window.updateAudioSettings({microphoneGain: 100}));
    const signal = await a.evaluate(async () => {
        window.syntheticMicrophone = true;
        const capture = await window.captureMicrophone({noiseSuppression: false, microphoneGain: 300}, () => true, () => {});
        const context = new AudioContext(); await context.resume();
        const sample = track => {
            const source = context.createMediaStreamSource(new MediaStream([track]));
            const analyser = context.createAnalyser(); analyser.fftSize = 2048;
            const silent = context.createGain(); silent.gain.value = 0;
            source.connect(analyser); analyser.connect(silent); silent.connect(context.destination);
            return () => {const values = new Float32Array(analyser.fftSize); analyser.getFloatTimeDomainData(values); return Math.sqrt(values.reduce((a, b) => a + b*b, 0)/values.length);};
        };
        const raw = sample(capture.rawTrack), output = sample(capture.track);
        await new Promise(resolve => setTimeout(resolve, 600));
        const boosted = output() / raw();
        capture.setGain(100); await new Promise(resolve => setTimeout(resolve, 400));
        const normal = output() / raw();
        capture.setGain(0); await new Promise(resolve => setTimeout(resolve, 400));
        const silent = output();
        const element = new Audio(); const original = new MediaStream([capture.rawTrack]); element.srcObject = original;
        const warnings = []; const playback = new window.VoicePlayback(message => warnings.push(message));
        playback.attach('test', element, original); playback.setVolume('test', 3); await playback.resume();
        const boostedTrack = element.srcObject.getAudioTracks()[0]; const memberOutput = sample(boostedTrack);
        await new Promise(resolve => setTimeout(resolve, 500)); const memberBoosted = memberOutput() / raw();
        await element.setSinkId('default'); element.muted = true;
        const sink = element.sinkId; const muted = element.muted;
        await playback.context.suspend(); await new Promise(resolve => setTimeout(resolve, 50));
        const suspendedFallback = element.srcObject === original && element.volume === 1;
        await playback.resume(); const resumedGraph = element.srcObject !== original;
        playback.setVolume('test', .35); const receiverAlive = capture.rawTrack.readyState;
        const memberBypass = element.srcObject === original && element.volume === .35;
        playback.close(); element.pause(); element.srcObject = null;
        const NativeContext = window.AudioContext;
        window.AudioContext = class extends NativeContext {resume() {return Promise.reject(new Error('simulated enhancement unavailable'));}};
        const failed = new window.VoicePlayback(message => warnings.push(message));
        const fallback = new Audio(); fallback.srcObject = original; failed.attach('test', fallback, original); failed.setVolume('test', 3);
        try { await failed.resume(); } catch {}
        const fallbackSafe = fallback.srcObject === original && fallback.volume === 1;
        failed.close(); fallback.pause(); fallback.srcObject = null; window.AudioContext = NativeContext;
        const microphoneTrack = capture.track;
        capture.close(); await context.close();
        window.syntheticMicrophone = false;
        await Promise.all(window.syntheticContexts.map(context => context.close())); window.syntheticContexts = [];
        return {boosted, normal, silent, memberBoosted, memberBypass, suspendedFallback, resumedGraph, receiverAlive, processedStopped: boostedTrack.readyState, sink, muted, fallbackSafe, warned: warnings.length, stopped: microphoneTrack.readyState};
    });
    assert.ok(signal.boosted > 2.8 && signal.boosted < 3.2, JSON.stringify(signal));
    assert.ok(signal.normal > .9 && signal.normal < 1.1, JSON.stringify(signal));
    assert.ok(signal.silent < .00001, JSON.stringify(signal));
    assert.ok(signal.memberBoosted > 2.8 && signal.memberBoosted < 3.2, JSON.stringify(signal));
    assert.equal(signal.suspendedFallback, true); assert.equal(signal.resumedGraph, true);
    assert.equal(signal.memberBypass, true); assert.equal(signal.receiverAlive, 'live'); assert.equal(signal.processedStopped, 'ended');
    assert.equal(signal.sink, 'default'); assert.equal(signal.muted, true);
    assert.equal(signal.fallbackSafe, true); assert.ok(signal.warned > 0);
    assert.equal(signal.stopped, 'ended');
    console.log('PASS actual microphone signal: 300% ≈ 3×, live 100% and 0%, processed-track cleanup');
    const peak = await a.evaluate(async () => {
        const context = new OfflineAudioContext(1, 48000, 48000);
        const buffer = context.createBuffer(1,48000,48000);
        const data = buffer.getChannelData(0); for (let i=0; i<data.length; ++i) data[i]=.8*Math.sin(i*2*Math.PI*440/48000);
        const source=context.createBufferSource();source.buffer=buffer;
        const gain=window.createVoiceGain(context,300);source.connect(gain.input);gain.output.connect(context.destination);source.start();
        const output=await context.startRendering();let peak=0;for(const sample of output.getChannelData(0)) peak=Math.max(peak,Math.abs(sample));
        gain.close();return peak;
    });
    assert.ok(peak > .9 && peak < 1, 'high-level boosted signal exceeded soft peak limit: '+peak);
    console.log('PASS high-level 300% signal soft peak limit: '+peak.toFixed(4));
    const denoising = await a.evaluate(async () => {
        window.syntheticMicrophone = 'noise';
        const capture = await window.captureMicrophone({noiseSuppression:true,noiseSuppressionMode:'rnnoise',microphoneGain:100}, () => true, () => {});
        const context = new AudioContext(); await context.resume();
        const meters = [capture.rawTrack,capture.track].map(track => {
            const source=context.createMediaStreamSource(new MediaStream([track]));const analyser=context.createAnalyser();analyser.fftSize=2048;
            const silent=context.createGain();silent.gain.value=0;source.connect(analyser);analyser.connect(silent);silent.connect(context.destination);return analyser;
        });
        await new Promise(resolve => setTimeout(resolve,2500));
        const powers=[0,0];
        for(let i=0;i<20;++i){for(let j=0;j<2;++j){const data=new Float32Array(2048);meters[j].getFloatTimeDomainData(data);powers[j]+=data.reduce((sum,x)=>sum+x*x,0)/data.length;}await new Promise(resolve => setTimeout(resolve,25));}
        capture.close();await context.close();window.syntheticMicrophone=false;
        await Promise.all(window.syntheticContexts.map(context => context.state==='closed'?Promise.resolve():context.close()));window.syntheticContexts=[];
        return {rawRms:Math.sqrt(powers[0]/20),outputRms:Math.sqrt(powers[1]/20),attenuationDb:10*Math.log10(powers[0]/powers[1])};
    });
    console.log('DIAGNOSTIC deterministic stationary noise: '+JSON.stringify(denoising));
    assert.ok(denoising.rawRms > .001 && denoising.outputRms < denoising.rawRms*.5,'RNNoise did not suppress the controlled noise signal: '+JSON.stringify(denoising));

    await a.evaluate(()=>window.updateAudioSettings({audioInputDeviceId:'missing-device-for-test'}));
    await a.getByText('麦克风切换失败，仍在使用当前设备',{exact:true}).waitFor();
    await received(b);
    await a.evaluate(()=>window.updateAudioSettings({audioInputDeviceId:''}));
    await pollBrowser(a,()=>!window.voice.state.error && !window.voice.state.muted);
    await a.evaluate(() => window.updateAudioSettings({audioOutputDeviceId:'default'}));
    await pollBrowser(a,() => window.testAudio.filter(audio => audio.srcObject).every(audio => audio.sinkId==='default'));
    await a.evaluate(() => window.updateAudioSettings({audioOutputDeviceId:''}));
    await pollBrowser(a,() => window.testAudio.filter(audio => audio.srcObject).every(audio => audio.sinkId===''));
    console.log('PASS selected speaker is applied to every current voice player');
    console.log('PASS real RNNoise output, switch off, failed worklet fallback, recovery and invalid-input retention');

    await b.getByRole('button',{name:'停止语音收听',exact:true}).click();
    await b.getByRole('button',{name:'恢复语音收听',exact:true}).waitFor();
    await b.getByRole('button',{name:'恢复语音收听',exact:true}).click();
    await a.evaluate(() => {window.syntheticMicrophone = true; window.updateAudioSettings({noiseSuppression:false});});
    await pollBrowser(a, () => {const capture=window.voice.session.current.microphone;return capture && capture.track===capture.rawTrack && !window.voice.state.error;});
    await pollBrowser(b, async () => [...(await window.pcs.at(-1).getStats()).values()].some(report => report.type==='inbound-rtp' && report.kind==='audio' && report.audioLevel > .005));
    const personal = b.getByRole('slider',{name:'alice的语音音量',exact:true});
    await personal.focus(); await personal.press('Home');
    for (let i=0;i<35;i++) await personal.press('ArrowRight');
    await personal.press('End');
    await pollBrowser(b, () => [...window.voice.session.current.playback.entries.values()].some(entry => entry.graph && entry.element.volume === 1 && entry.factor === 3));
    assert.equal(await personal.getAttribute('aria-valuemax'), '300');
    const remoteSignal = await b.evaluate(async () => {
        const playback = window.voice.session.current.playback;
        const entry = [...playback.entries.values()].find(entry => entry.graph && entry.factor === 3);
        const context = playback.context; const input = context.createAnalyser(); const output = context.createAnalyser();
        input.fftSize=2048; output.fftSize=2048; entry.graph.source.connect(input); entry.graph.gain.output.connect(output);
        const rms = node => {const data=new Float32Array(node.fftSize);node.getFloatTimeDomainData(data);return Math.sqrt(data.reduce((sum,x)=>sum+x*x,0)/data.length);};
        const start = context.currentTime; let raw=0, amplified=0;
        for(let i=0;i<20;++i){await new Promise(resolve=>setTimeout(resolve,50));raw=Math.max(raw,rms(input));amplified=Math.max(amplified,rms(output));}
        entry.graph.source.disconnect(input); entry.graph.gain.output.disconnect(output);
        return {raw, amplified, elapsed:context.currentTime-start, state:context.state, audioPaused:entry.element.paused};
    });
    console.log('DIAGNOSTIC real WebRTC remote signal with no screen share: '+JSON.stringify(remoteSignal));
    assert.ok(remoteSignal.raw > .00001 && remoteSignal.amplified > .00001, 'real remote microphone became silent at 300%: '+JSON.stringify(remoteSignal));

    await b.evaluate(() => window.updateAudioSettings({audioOutputDeviceId: 'default'}));
    await pollBrowser(b, () => [...window.voice.session.current.playback.entries.values()].filter(entry => entry.graph).every(entry => entry.element.sinkId === 'default'));
    await b.getByRole('button', {name: '停止语音收听', exact: true}).click();
    assert.equal(await b.evaluate(() => window.testAudio.filter(audio => audio.srcObject).every(audio => audio.muted || audio.volume === 0)), true);
    await b.getByRole('button', {name: '恢复语音收听', exact: true}).click();
    await b.evaluate(() => {window.voice.session.current.setParticipantVolume('alice', NaN); window.voice.session.current.setParticipantVolume('alice', 1000);});
    assert.equal(await b.evaluate(() => window.voice.state.participantVolumes.alice), 300);
    await b.evaluate(() => window.voice.session.current.setParticipantVolume('alice', 35));
    await pollBrowser(b, () => [...window.voice.session.current.playback.entries.values()].every(entry => !entry.graph && !entry.puller && entry.stream.getAudioTracks()[0].readyState === 'live'));
    console.log('PASS member 300% real gain graph, sink selection, deafen and 35% bypass keep original tracks alive');
    await a.evaluate(() => {window.syntheticMicrophone=false;window.updateAudioSettings({noiseSuppression:true});});
    await pollBrowser(a, () => {const capture=window.voice.session.current.microphone;return capture && capture.track!==capture.rawTrack && !window.voice.state.error;});
    await pollBrowser(b,()=>window.testAudio.some(audio=>audio.srcObject && audio.volume===.35));
    await a.getByRole('button',{name:'关闭麦克风',exact:true}).click();
    assert.equal(await a.evaluate(()=>window.captures.every(stream=>stream.getTracks().every(track=>track.readyState==='ended'))),true,'mute leaked microphone');
    const packets=await b.evaluate(async()=>[...(await window.pcs.at(-1).getStats()).values()].find(r=>r.type==='inbound-rtp'&&r.kind==='audio').packetsReceived);
    await a.getByRole('button',{name:'开启麦克风',exact:true}).click();
    await a.getByRole('button',{name:'关闭麦克风',exact:true}).waitFor();
    await pollBrowser(b,async previous=>[...(await window.pcs.at(-1).getStats()).values()].some(r=>r.type==='inbound-rtp'&&r.kind==='audio'&&r.packetsReceived>previous+10),packets);
    await a.getByRole('button',{name:'关闭麦克风',exact:true}).click();
    await b.getByRole('button',{name:'关闭麦克风',exact:true}).click();
    await b.evaluate(()=>window.denyMicrophone=true);
    await b.getByRole('button',{name:'开启麦克风',exact:true}).click();
    await b.getByText('麦克风不可用，请检查权限或设备；仍可收听',{exact:true}).waitFor();
    await connected(b);
    const c=await context.newPage();
    await c.goto(origin+'/?id=carol');
    await a.getByRole('button',{name:'开启麦克风',exact:true}).click();
    await connected(c); await received(c);
    if (process.env.VOICE_STRICT_AUTOPLAY) {
        // A brand-new listen-only document has not received any user gesture.
        const resume=c.getByRole('button',{name:'点击播放语音',exact:true});
        if (await resume.count()) await resume.click();
        else { await c.getByText('房间语音 · 已连接',{exact:true}).click(); await c.evaluate(() => window.voice.session.current.resumePlayback()); }
    }
    await c.getByText('Alice · 正在说话',{exact:true}).waitFor({timeout:10000});
    await c.getByRole('button',{name:'退出语音',exact:true}).click();await c.close();
    await a.getByRole('button',{name:'关闭麦克风',exact:true}).click();
    console.log('PASS mute releases capture, deafen control, permission denial preserves listening');
    await a.evaluate(()=>window.dispatchEvent(new CustomEvent('partylan:voice-leave')));
    await a.getByRole('button',{name:'重新连接语音',exact:true}).waitFor();
    assert.equal(await a.evaluate(()=>window.pcs.every(pc=>pc.connectionState==='closed')),true,'leave leaked connection');
    await a.getByRole('button',{name:'重新连接语音',exact:true}).click(); await connected(a);
    await a.evaluate(()=>window.pcs.at(-1).close());
    // A server restart forces the websocket reconnect path too.
    service.kill();await new Promise(resolve=>service.once('exit',resolve));
    service=spawn(binary,[],{env:{...process.env,GAMECAST_VOICE_SECRET:secret,VOICE_SFU_LISTEN_ADDR:'127.0.0.1:18154',VOICE_SFU_UDP_ADDR:'0.0.0.0:18154',VOICE_SFU_PUBLIC_IP:'',VOICE_SFU_ICE_SERVERS_JSON:'[]',VOICE_SFU_WEB_ORIGINS:origin},windowsHide:true});
    service.stderr.on('data',chunk=>logs.push(chunk.toString()));
    await connected(a);await connected(b);
    await a.getByRole('button',{name:'开启麦克风',exact:true}).waitFor();
    // Server reminders renew auth independently of browser interval timers.
    const before=renewals;
    await a.waitForFunction(()=>true);
    await new Promise(resolve=>setTimeout(resolve,6200));
    assert.ok(renewals>=before+2,'server-driven renewal missing');
    await connected(a); await connected(b);
    console.log('PASS service restart reconnects muted; auth reminders renew both browsers');
    await a.getByRole('button',{name:'开启麦克风',exact:true}).click();
    await a.getByRole('button',{name:'关闭麦克风',exact:true}).waitFor();
    await pollBrowser(b,()=>window.testAudio.some(audio=>audio.srcObject && audio.volume===.35));
    await a.getByRole('button',{name:'关闭麦克风',exact:true}).click();
    console.log('PASS personal volume survives rejoin, receiver reuse and service restart');
    if (process.env.VOICE_SCREENSHOT) await a.screenshot({path:process.env.VOICE_SCREENSHOT});
    for(const page of [a,b])await page.getByRole('button',{name:'退出语音',exact:true}).click();
    await a.waitForFunction(()=>window.pcs.every(pc=>pc.connectionState==='closed'));
    assert.equal(logs.filter(line=>line.includes('Error:')).length,0,logs.join('\n'));
    await a.getByRole('button',{name:'重新连接语音',exact:true}).click(); await connected(a);
    await a.evaluate(()=>{window.delayCapture=true;void window.voice.session.current.enableMicrophone();});
    await pollBrowser(a,()=>typeof window.releaseCapture==='function');
    await a.evaluate(()=>{void window.voice.session.current.enableMicrophone();window.delayCapture=false;window.releaseCapture();});
    await pollBrowser(a,()=>window.voice.state.muted && window.captures.every(stream=>stream.getTracks().every(track=>track.readyState==='ended')));
    await a.getByRole('button',{name:'退出语音',exact:true}).click();
    console.log('PASS mute cancels a pending microphone request and closes late tracks');
    await b.getByRole('button',{name:'退出语音',exact:true}).click();
    for (const [name, userAgent] of [
        ['Android', 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/142.0.0.0 Mobile Safari/537.36'],
        ['iPhone', 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1']
    ]) {
        const mobileContext = await browser.newContext({permissions: ['microphone'], userAgent, isMobile: true, hasTouch: true, viewport: {width: 390, height: 844}});
        const page = await mobileContext.newPage(); await page.goto(origin + '/?id=alice'); await connected(page);
        assert.equal(await page.evaluate(() => window.captures.length), 0);
        await page.getByRole('button', {name:'开启麦克风', exact:true}).click();
        await pollBrowser(page, () => {const capture=window.voice.session.current.microphone; return capture && capture.track===capture.rawTrack && capture.rawTrack.getSettings().noiseSuppression===true;});
        assert.equal(await page.evaluate(() => window.workletLoads), 0, name + ' auto loaded RNNoise');
        const partner = await mobileContext.newPage(); await partner.goto(origin + '/?id=bob'); await connected(partner);
        await partner.getByRole('button', {name:'开启麦克风',exact:true}).click(); await received(page); await received(partner);
        await page.evaluate(() => window.updateAudioSettings({microphoneGain:300}));
        await pollBrowser(page, () => {const capture=window.voice.session.current.microphone;return capture && capture.track!==capture.rawTrack && !window.voice.state.error;});
        const count = await page.evaluate(() => window.captures.length);
        await page.evaluate(() => window.updateAudioSettings({microphoneGain:200}));
        await page.waitForTimeout(100); assert.equal(await page.evaluate(() => window.captures.length), count);
        const previousRaw = await page.evaluate(() => window.voice.session.current.microphone.rawTrack.id);
        await page.evaluate(() => window.updateAudioSettings({microphoneGain:100, noiseSuppressionMode:'rnnoise'}));
        await pollBrowser(page, previous => window.workletLoads > 0 && !window.voice.state.error && !window.voice.state.muted && window.voice.session.current.microphone.rawTrack.id !== previous, previousRaw);
        await received(partner); await partner.getByRole('button',{name:'退出语音',exact:true}).click();
        await page.getByRole('button', {name:'退出语音',exact:true}).click();
        await mobileContext.close();
        console.log('PASS ' + name + ' UA: auto uses native suppression without worklet, microphone gain and explicit RNNoise override');
    }
    console.log('PASS all voice browser integration checks');
} catch(error) {
    if(browser) for(const page of browser.contexts().flatMap(context=>context.pages())) {
        console.error(await page.evaluate(async()=>({text:document.body.innerText,pcs:await Promise.all((window.pcs||[]).map(async pc=>({state:pc.connectionState,ice:pc.iceConnectionState,stats:[...(await pc.getStats()).values()].filter(r=>r.type==='inbound-rtp'),local:pc.localDescription?.sdp,remote:pc.remoteDescription?.sdp})))})).catch(()=>null));
    }
    console.error(logs.slice(-40).join('\n')); throw error;
} finally {
    await browser?.close(); service?.kill(); web?.closeAllConnections(); web?.close();
    await unlink(entry).catch(()=>undefined);
}
