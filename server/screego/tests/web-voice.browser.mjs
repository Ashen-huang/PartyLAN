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
import {useRoomVoice, VoiceSettings, VoiceMemberControls} from './src/voice/RoomVoice';
const id = new URL(location.href).searchParams.get('id');
window.pcs = []; window.captures = []; window.active = false;
window.testAudio = [];
const NativeAudio = window.Audio;
window.Audio = class extends NativeAudio {constructor(...args) {super(...args); window.testAudio.push(this);}};
const nativeCapture = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
navigator.mediaDevices.getUserMedia = async (options) => {
    if (window.denyMicrophone) throw new DOMException('denied', 'NotAllowedError');
    const stream = await nativeCapture(options); window.captures.push(stream); return stream;
};
window.__PARTYLAN_VOICE_ADAPTER__ = {
    PeerConnection: class extends RTCPeerConnection {constructor(config) {super(config); window.pcs.push(this);}},
    WebSocket, names: () => ({alice:'Alice', bob:'Bob', carol:'Carol'}),
    participants: () => [],
    credential: async () => ({...(await (await fetch('/token?id='+id)).json()), participantId: id})
};
const Harness = () => {
 const voice = useRoomVoice('browser-test');
 return <><VoiceSettings voice={voice}/>
 <button onClick={()=>void voice.session.current?.enableMicrophone()}>{voice.state.muted?'开启麦克风':'关闭麦克风'}</button>
 <button onClick={()=>voice.session.current?.leave()}>退出语音</button>
 {voice.state.members.map(member=><div key={member.participantId}><span>{window.__PARTYLAN_VOICE_ADAPTER__.names()[member.participantId]} · {voice.state.speaking.includes(member.participantId)?'正在说话':'在线'}</span><VoiceMemberControls participantId={member.participantId} name={member.participantId} state={voice.state} session={voice.session}/></div>)}</>;
};
createRoot(document.getElementById('root')).render(<Harness/>);`);
    const result = await build({root: ui, configFile: false, logLevel:'error', define:{'process.env.NODE_ENV':'"production"'}, build:{write:false, minify:false, lib:{entry, formats:['es'], fileName:'harness'}, rolldownOptions:{output:{codeSplitting:false}}}});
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
    browser=await playwright.chromium.launch({executablePath:process.env.CHROME_PATH,headless:true,args:['--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream','--autoplay-policy=no-user-gesture-required']});
    const context=await browser.newContext({permissions:['microphone']});
    const a=await context.newPage(), b=await context.newPage();
    for (const [index,page] of [a,b].entries()) {
        page.on('pageerror',error=>logs.push(error.stack));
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
    await b.getByRole('button',{name:'停止语音收听',exact:true}).click();
    await b.getByRole('button',{name:'恢复语音收听',exact:true}).waitFor();
    await b.getByRole('button',{name:'恢复语音收听',exact:true}).click();
    const personal = b.getByRole('slider',{name:'alice的语音音量',exact:true});
    await personal.focus(); await personal.press('Home');
    for (let i=0;i<35;i++) await personal.press('ArrowRight');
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
