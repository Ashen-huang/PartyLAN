import assert from 'node:assert/strict';
import {pollBrowser} from './voice-test-poll.mjs';
import {verifyShareRecovery} from './share-recovery.browser-helpers.mjs';

// Synthetic display media goes through the real getDisplayMedia wrapper, room
// signaling, sender, receiver and player. No OS picker or loopback device needed.
export function installAudioTestCapture() {
    window.voiceTestPCs = []; window.voiceTestAudio = []; window.voiceCaptureCount = 0;
    const NativePC = window.RTCPeerConnection;
    window.RTCPeerConnection = class extends NativePC {constructor(config) {super(config); window.voiceTestPCs.push(this);}};
    const NativeAudio = window.Audio;
    window.Audio = class extends NativeAudio {constructor(...args) {super(...args); window.voiceTestAudio.push(this);}};
    const capture = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = options => {window.voiceCaptureCount++; return capture(options);};
    navigator.mediaDevices.getDisplayMedia = async constraints => {
        window.displayTestConstraints = constraints;
        const canvas = document.createElement('canvas'); canvas.width = window.voiceRecoveryTest ? 1920 : 640; canvas.height = window.voiceRecoveryTest ? 1080 : 360;
        const ctx = canvas.getContext('2d'); let frame = 0;
        const draw = setInterval(() => {frame++; ctx.fillStyle = window.voiceRecoveryTest ? '#248' : frame % 2 ? '#248' : '#462'; ctx.fillRect(0, 0, canvas.width, canvas.height); if(window.voiceRecoveryTest){ctx.fillStyle='#fed';ctx.fillRect((frame*11)%(canvas.width-160),200,160,100);}}, window.voiceRecoveryTest ? 16 : 50);
        const stream = canvas.captureStream(window.voiceRecoveryTest ? 60 : 20);
        const video = stream.getVideoTracks()[0];
        const settings = video.getSettings.bind(video);
        video.getSettings = () => ({...settings(), displaySurface: 'browser'});
        const audioContext = new AudioContext(); await audioContext.resume();
        const oscillator = audioContext.createOscillator(); oscillator.frequency.value = 660;
        const destination = audioContext.createMediaStreamDestination();
        oscillator.connect(destination); oscillator.start();
        const audio = destination.stream.getAudioTracks()[0]; stream.addTrack(audio);
        const stop = video.stop.bind(video);
        let stopped = false;
        video.stop = () => {
            if (stopped) return;
            stopped = true;
            clearInterval(draw); oscillator.stop(); void audioContext.close().catch(() => {}); stop();
        };
        window.displayTestStream = stream;
        return stream;
    };
}

async function packets(page) {
    return page.evaluate(async () => {
        const result = {voice: 0, shared: 0, video: 0};
        for (const pc of window.voiceTestPCs) {
            if (pc.connectionState !== 'connected') continue;
            const reports = [...(await pc.getStats()).values()];
            const shared = pc.getReceivers().some(r => r.track.kind === 'video');
            for (const r of reports) if (r.type === 'inbound-rtp') {
                if (r.kind === 'audio') result[shared ? 'shared' : 'voice'] += r.packetsReceived || 0;
                if (r.kind === 'video') result.video += r.framesDecoded || 0;
            }
        }
        return result;
    });
}
async function grows(page, keys) {
    const before = await packets(page);
    const until = Date.now() + 15000;
    do {
        const after = await packets(page);
        if (keys.every(key => after[key] > before[key] + 5)) return after;
        await new Promise(resolve => setTimeout(resolve, 150));
    } while (Date.now() < until);
    assert.fail(`RTP did not grow for ${keys}: ${JSON.stringify({before, after: await packets(page)})}`);
}
async function action(page, name) {
    await page.mouse.move(500, 300); await page.mouse.move(501, 301);
    const button = page.getByRole('button', {name, exact: true}); await button.focus(); await button.click();
}

export async function verifyParallelAudio([a, b]) {
    if(process.env.VOICE_RECOVERY_TEST==='1') await a.evaluate(()=>{window.voiceRecoveryTest=true; const cfg=JSON.parse(localStorage.getItem('screegoSettings')||'{}');localStorage.setItem('screegoSettings',JSON.stringify({...cfg,resolution:'1920x1080',framerate:60}));});
    await action(a, '开始共享');
    await pollBrowser(b, () => !!document.querySelector('video')?.srcObject?.getAudioTracks().length, null, 20000);
    const simultaneous = await grows(b, ['voice', 'shared', 'video']);
    const startupHint = await a.evaluate(() => {
        const pc = window.voiceTestPCs.find(pc => pc.getSenders().some(sender => sender.track?.kind === 'video'));
        return {local: pc?.localDescription?.sdp.includes('x-google-start-bitrate='),
            remote: pc?.remoteDescription?.sdp.includes('x-google-start-bitrate=')};
    });
    assert.ok(startupHint.local && startupHint.remote, 'screen startup hint missing from real negotiation');
    await action(b, '更新公告');
    await b.getByRole('dialog', {name: '更新公告'}).waitFor();
    await b.getByRole('button', {name: '我知道了', exact: true}).click();
    await grows(b, ['voice', 'shared', 'video']);
    if(process.env.VOICE_RECOVERY_TEST==='1') await verifyShareRecovery([a,b]);
    assert.equal(await a.evaluate(() => window.displayTestStream.getAudioTracks()[0].readyState), 'live');
    assert.equal(await a.evaluate(() => window.displayTestConstraints.audio !== false), true);
    // The new member control changes the remote voice audio element only.
    const memberVolume = b.getByRole('slider', {name: /的语音音量$/});
    await memberVolume.focus(); await memberVolume.press('Home');
    assert.equal(await b.locator('[data-partylan-legacy-roster]').evaluate(element => getComputedStyle(element).display), 'none', 'duplicate legacy member list visible');
    for (let i = 0; i < 35; i++) await memberVolume.press('ArrowRight');
    await pollBrowser(b, () => window.voiceTestAudio.some(audio => Math.abs(audio.volume - .35) < .001));
    assert.equal(await b.evaluate(() => document.querySelector('video').volume), 1, 'member volume changed shared volume');
    const sharedTrack = await b.evaluate(() => document.querySelector('video').srcObject.getAudioTracks()[0].id);
    await memberVolume.press('End');
    await pollBrowser(b, () => window.voiceTestAudio.some(audio => audio.srcObject?.getAudioTracks()[0]?.label === 'MediaStreamAudioDestinationNode' && audio.volume === 1));
    assert.equal(await memberVolume.inputValue(), '300');
    assert.equal(await b.evaluate(() => document.querySelector('video').srcObject.getAudioTracks()[0].id), sharedTrack);
    assert.equal(await b.evaluate(() => document.querySelector('video').volume), 1, '300% voice gain changed shared volume');
    await grows(b, ['voice', 'shared', 'video']);
    await memberVolume.press('Home'); for (let i = 0; i < 35; i++) await memberVolume.press('ArrowRight');
    await pollBrowser(b, () => window.voiceTestAudio.some(audio => audio.srcObject && Math.abs(audio.volume - .35) < .001));
    // Microphone/settings/leave use the same icon button size and alignment.
    const alignment = await b.evaluate(() => ['关闭麦克风', '设置', '退出房间'].map(label => {
        const rect = document.querySelector(`button[aria-label="${label}"]`).getBoundingClientRect();
        return {y: rect.y, width: rect.width, height: rect.height};
    }));
    assert.ok(alignment.every(rect => Math.abs(rect.y - alignment[0].y) < 1 && rect.width === alignment[0].width && rect.height === alignment[0].height));
    await action(b, '关闭共享声音');
    assert.equal(await b.evaluate(() => document.querySelector('video').muted), true);
    assert.equal(await b.evaluate(() => window.voiceTestAudio.some(audio => !audio.muted && audio.volume === .35)), true);
    await grows(b, ['voice']);
    await action(b, '开启共享声音');
    await action(b, '设置');
    await b.getByText('房间语音 · 已连接', {exact: true}).waitFor();
    await action(b, '停止语音收听');
    assert.equal(await b.evaluate(() => window.voiceTestAudio.every(audio => audio.muted || audio.volume === 0)), true);
    assert.equal(await b.evaluate(() => document.querySelector('video').muted), false, 'deafening voice muted shared sound');
    await grows(b, ['shared', 'video']);
    await action(b, '恢复语音收听');
    await action(b, '取消');
    await action(a, '关闭麦克风');
    assert.equal(await a.evaluate(() => window.displayTestStream.getAudioTracks()[0].readyState), 'live');
    const mutedSharing = await grows(b, ['shared', 'video']);
    await grows(a, ['voice']); // the sharer still hears the other member
    await action(a, '开启麦克风');
    await a.getByRole('button', {name: '关闭麦克风', exact: true}).waitFor();
    await action(a, '停止共享');
    await grows(b, ['voice']);
    assert.equal(await a.evaluate(() => window.displayTestStream.getAudioTracks().every(track => track.readyState === 'ended')), true);
    const member = b.getByRole('slider', {name: /的语音音量$/});
    assert.equal(await member.inputValue(), '35', 'stopping sharing reset member volume');
    return {simultaneous, mutedSharing, memberVolumePercent: 35, memberBoost300Verified: true, sharedMuteIndependent: true,
        microphoneMuteIndependent: true, voiceDeafenIndependent: true, stopSharingPreservesVoice: true,
        toolbarAligned: true, startupHint, roomNoticeWhileSharing:true, syntheticDisplayCapture: true};
}


// Verify decoded PCM, not just RTP packets or gain settings. No shared media exists.
export async function verifyVoiceBoostWithoutSharing([a, b]) {
    assert.equal(await b.evaluate(() => [...document.querySelectorAll('video')].some(video => video.srcObject?.getAudioTracks().length)), false);
    const restoreMicrophone = await b.getByRole('button',{name:'关闭麦克风',exact:true}).count() > 0;
    if (restoreMicrophone) await action(b, '关闭麦克风');
    await a.evaluate(async () => {
        const sender = window.voiceTestPCs.flatMap(pc => pc.getSenders()).find(sender => sender.track?.kind === 'audio');
        const context = new AudioContext(); await context.resume();
        const oscillator = context.createOscillator(); oscillator.frequency.value = 440;
        const gain = context.createGain(); gain.gain.value = .02; const destination = context.createMediaStreamDestination();
        oscillator.connect(gain); gain.connect(destination); oscillator.start();
        window.noShareSignal = {sender, original:sender.track, context, stream:destination.stream};
        await sender.replaceTrack(destination.stream.getAudioTracks()[0]);
    });
    const volume = b.getByRole('slider',{name:/的语音音量$/});
    const measurements = [];
    try {
        await volume.focus(); await volume.press('Home');
        for(let i=0;i<150;++i) await volume.press('ArrowRight');
        for(const percent of [150,300]) {
            if(percent===300) await volume.press('End');
            await pollBrowser(b, () => window.voiceTestAudio.some(audio => audio.getAttribute('data-partylan-voice-puller')==='true' && audio.srcObject && !audio.paused && audio.volume===0) && window.voiceTestAudio.some(audio => audio.srcObject?.getAudioTracks()[0]?.label==='MediaStreamAudioDestinationNode' && audio.volume===1 && !audio.paused));
            const levels = await b.evaluate(async () => {
                const puller=window.voiceTestAudio.find(audio => audio.getAttribute('data-partylan-voice-puller')==='true' && audio.srcObject);
                const audible=window.voiceTestAudio.find(audio => audio.srcObject && audio!==puller && audio.volume===1 && !audio.muted);
                const context=new AudioContext();await context.resume();
                const meters=[puller.srcObject,audible.srcObject].map(stream => {
                    const source=context.createMediaStreamSource(stream);const analyser=context.createAnalyser();analyser.fftSize=2048;
                    const silent=context.createGain();silent.gain.value=0;source.connect(analyser);analyser.connect(silent);silent.connect(context.destination);return analyser;
                });
                await new Promise(resolve => setTimeout(resolve,350));
                const powers=[0,0];
                for(let i=0;i<12;++i){for(let j=0;j<2;++j){const data=new Float32Array(2048);meters[j].getFloatTimeDomainData(data);powers[j]+=data.reduce((sum,x)=>sum+x*x,0)/data.length;}await new Promise(resolve=>setTimeout(resolve,30));}
                await context.close();
                return {rawRms:Math.sqrt(powers[0]/12),outputRms:Math.sqrt(powers[1]/12),ratio:Math.sqrt(powers[1]/powers[0]),playing:!audible.paused,driverSilent:puller.volume===0};
            });
            assert.ok(levels.rawRms>.001 && levels.outputRms>.001,JSON.stringify(levels));
            assert.ok(Math.abs(levels.ratio-percent/100)<.15,JSON.stringify({percent,...levels}));
            assert.equal(levels.playing,true);assert.equal(levels.driverSilent,true);measurements.push({percent,...levels});
        }
        await volume.press('Home');for(let i=0;i<100;++i) await volume.press('ArrowRight');
        await pollBrowser(b,() => window.voiceTestAudio.every(audio => audio.getAttribute('data-partylan-voice-puller')!=='true'||!audio.srcObject));
        console.log('PASS no-sharing listen-only receiver actual decoded PCM '+JSON.stringify(measurements));
        return {listenOnlyReceiver:true,noSharedMedia:true,measurements,silentDriverCleaned:true};
    } finally {
        await a.evaluate(async () => {
            const signal=window.noShareSignal;if(!signal)return;
            await signal.sender.replaceTrack(signal.original);signal.stream.getTracks().forEach(track => track.stop());await signal.context.close();delete window.noShareSignal;
        });
        if (restoreMicrophone) await action(b,'开启麦克风');
    }
}
