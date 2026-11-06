import assert from 'node:assert/strict';
import {pollBrowser} from './voice-test-poll.mjs';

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
        const canvas = document.createElement('canvas'); canvas.width = 640; canvas.height = 360;
        const ctx = canvas.getContext('2d'); let frame = 0;
        const draw = setInterval(() => {ctx.fillStyle = frame++ % 2 ? '#248' : '#462'; ctx.fillRect(0, 0, 640, 360);}, 50);
        const stream = canvas.captureStream(20);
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
    await action(a, '开始共享');
    await pollBrowser(b, () => !!document.querySelector('video')?.srcObject?.getAudioTracks().length, null, 20000);
    const simultaneous = await grows(b, ['voice', 'shared', 'video']);
    assert.equal(await a.evaluate(() => window.displayTestStream.getAudioTracks()[0].readyState), 'live');
    assert.equal(await a.evaluate(() => window.displayTestConstraints.audio !== false), true);
    // The new member control changes the remote voice audio element only.
    const memberVolume = b.getByRole('slider', {name: /的语音音量$/});
    await memberVolume.focus(); await memberVolume.press('Home');
    assert.equal(await b.locator('[data-partylan-legacy-roster]').evaluate(element => getComputedStyle(element).display), 'none', 'duplicate legacy member list visible');
    for (let i = 0; i < 35; i++) await memberVolume.press('ArrowRight');
    await pollBrowser(b, () => window.voiceTestAudio.some(audio => Math.abs(audio.volume - .35) < .001));
    assert.equal(await b.evaluate(() => document.querySelector('video').volume), 1, 'member volume changed shared volume');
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
    assert.equal(await b.evaluate(() => window.voiceTestAudio.every(audio => audio.muted)), true);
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
    return {simultaneous, mutedSharing, memberVolumePercent: 35, sharedMuteIndependent: true,
        microphoneMuteIndependent: true, voiceDeafenIndependent: true, stopSharingPreservesVoice: true,
        toolbarAligned: true, syntheticDisplayCapture: true};
}
