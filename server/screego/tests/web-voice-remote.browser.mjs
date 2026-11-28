// Isolated-server acceptance. Creates two disposable accounts in that test stack.
// The operator must remove only these accounts afterward; no passwords are saved.
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import path from 'node:path';
import {pollBrowser} from './voice-test-poll.mjs';
import {installAudioTestCapture, verifyParallelAudio, verifyVoiceBoostWithoutSharing} from './voice-parallel-test.mjs';

const origin = process.env.VOICE_TEST_ORIGIN;
const target = new URL(origin);
const allowedHost = ['8.134.126.54', 'partylanapp.com', 'www.partylanapp.com'].includes(target.hostname);
const production = process.env.VOICE_TEST_ALLOW_PRODUCTION === '1';
assert.ok(target.protocol === 'https:' && allowedHost && !target.username && !target.password && target.pathname === '/' && !target.search && !target.hash, 'requires an approved PartyLAN HTTPS origin');
assert.ok(production ? ['', '443', '5050'].includes(target.port) : target.port === '5151', 'requires explicit production acceptance or isolated test port');
assert.ok(process.env.VOICE_TEST_USERS && process.env.VOICE_TEST_RESULT, 'requires disposable-account and result files for cleanup');
const expectedVoicePort = production ? 5054 : 5154;
const playwright = createRequire(path.resolve(process.env.PLAYWRIGHT_PACKAGE))('playwright-core');
const password = randomBytes(18).toString('hex');
const prefix = 'vtest_' + randomBytes(3).toString('hex');
const users = [prefix + '_a', prefix + '_b'];
if (process.env.VOICE_TEST_USERS) await writeFile(process.env.VOICE_TEST_USERS, JSON.stringify(users));
const errors = [], pages = [], result = {origin, startedAt: new Date().toISOString(), clients: [], tokenResponses: 0, rnnoiseAssets: [], passed: false};
if (process.env.VOICE_TEST_RESULT) await writeFile(process.env.VOICE_TEST_RESULT, JSON.stringify(result, null, 2));
let browser;
try {
    browser = await playwright.chromium.launch({executablePath: process.env.CHROME_PATH, headless: true,
        args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required']});
    for (const user of users) {
        const context = await browser.newContext({ignoreHTTPSErrors: true, permissions: ['microphone']});
        await context.addInitScript(installAudioTestCapture);
        await context.addInitScript(version => localStorage.setItem('partylan.releaseNotes.readVersion', version), process.env.VOICE_NOTICE_VERSION || '2026.11.28');
        const registration = await context.request.post(origin + '/api/register', {
            headers: {Origin: origin}, data: {user, pass: password},
        });
        assert.equal(registration.status(), 200, 'isolated registration failed');
        const page = await context.newPage(); pages.push(page);
        page.setDefaultTimeout(120000);
        page.on('pageerror', error => errors.push(error.message));
        page.on('response', response => {if (response.url().endsWith('/api/voice/token') && response.ok()) result.tokenResponses++;});
        page.on('response', response => {
            if (/rnnoise.*[.](wasm|js)$/.test(response.url())) result.rnnoiseAssets.push({url:response.url(),status:response.status()});
        });

        await page.goto(origin, {waitUntil: 'commit', timeout: 60000});
        await page.getByRole('textbox', {name: '用户名', exact: true}).fill(user);
        await page.getByLabel('密码', {exact: true}).fill(password);
        await page.getByRole('button', {name: '登录', exact: true}).click();
        await page.getByRole('button', {name: '创建我的房间', exact: true}).waitFor({timeout: 20000});
        if (pages.length === 1) await page.getByRole('button', {name: '创建我的房间', exact: true}).click();
        else await page.goto(pages[0].url(), {waitUntil: 'commit', timeout: 60000});
        await page.getByRole('button', {name: '退出房间', exact: true}).waitFor({state:'attached',timeout:120000});
        await page.locator('[data-voice-status=connected]').waitFor({state:'attached',timeout:30000});
        assert.equal(await page.evaluate(() => window.voiceCaptureCount), 0, 'joining requested microphone');
        console.log(`Public browser ${pages.length}: authenticated and connected, microphone not requested`);
    }
    for (const page of pages) { const mic = page.getByRole('button',{name:'开启麦克风',exact:true}); await mic.focus(); await mic.click(); }
    for (const page of pages) {
        await page.getByRole('button', {name: '关闭麦克风', exact: true}).waitFor();
        await pollBrowser(page, async () => {
            for (const pc of window.voiceTestPCs) {
                if ([...(await pc.getStats()).values()].some(r => r.type === 'inbound-rtp' && r.kind === 'audio' && r.packetsReceived > 20)) return true;
            }
            return false;
        }, null, 30000);
        result.clients.push(await page.evaluate(async () => {
            const connections = await Promise.all(window.voiceTestPCs.map(async pc => ({pc, stats: [...(await pc.getStats()).values()]})));
            const {pc, stats} = connections.find(({stats}) => stats.some(r => r.type === 'inbound-rtp' && r.kind === 'audio' && r.packetsReceived > 20));
            const transport = stats.find(r => r.type === 'transport' && r.selectedCandidatePairId);
            const pair = stats.find(r => r.id === transport?.selectedCandidatePairId);
            const local = stats.find(r => r.id === pair?.localCandidateId);
            const remote = stats.find(r => r.id === pair?.remoteCandidateId);
            const incoming = stats.filter(r => r.type === 'inbound-rtp' && r.kind === 'audio');
            return {microphoneTrackLabel:pc.getSenders().find(sender=>sender.track?.kind==='audio')?.track.label,
                connectionState: pc.connectionState, packetsReceived: incoming.reduce((sum, r) => sum + r.packetsReceived, 0),
                packetsLost: incoming.reduce((sum, r) => sum + (r.packetsLost || 0), 0), rttSeconds: pair?.currentRoundTripTime,
                protocol: remote?.protocol, remotePort: remote?.port, localCandidateType: local?.candidateType,
                remoteCandidateType: remote?.candidateType};
        }));
    }
    assert.ok(result.clients.every(client => client.packetsReceived > 20 && client.protocol === 'udp' && client.remotePort === expectedVoicePort), 'expected public UDP audio path');
    assert.ok(result.clients.every(client => client.microphoneTrackLabel === 'MediaStreamAudioDestinationNode'),'expected RNNoise-processed outgoing microphones');
    assert.ok(result.rnnoiseAssets.length >=2 && result.rnnoiseAssets.every(asset=>asset.status===200),'RNNoise resources did not load on both clients');

    const scriptUrl = await pages[0].locator('script[type=module]').first().getAttribute('src');
    const script = await (await pages[0].request.get(new URL(scriptUrl,origin).href)).text();
    const workletName = script.match(/rnnoiseWorklet-[A-Za-z0-9_-]+[.]js/)[0];
    const worklet = await pages[0].request.get(origin+'/assets/'+workletName);
    assert.equal(worklet.status(),200,'self-hosted worklet not reachable');
    result.workletReachable = true;
    for (const [index, page] of pages.entries()) {
        await pollBrowser(page, async previous => {
            const stats = await Promise.all(window.voiceTestPCs.map(pc => pc.getStats()));
            return stats.some(reports => [...reports.values()].some(r => r.type === 'inbound-rtp' && r.kind === 'audio' && r.packetsReceived > previous + 20));
        }, result.clients[index].packetsReceived, 10000);
        result.clients[index].packetGrowthVerified = true;
    }
    const settingsPage = pages[0];
    const settingsButton = settingsPage.getByRole('button',{name:'设置',exact:true});
    await settingsButton.focus(); await settingsButton.click();
    await settingsPage.getByRole('combobox',{name:/^降噪模式/}).click();
    await settingsPage.locator('[role=option][data-value=browser]').click();
    await settingsPage.getByRole('button',{name:'保存',exact:true}).click();
    await pollBrowser(settingsPage, () => window.voiceTestPCs.some(pc => pc.getSenders().some(sender => sender.track?.kind === 'audio' && sender.track.label !== 'MediaStreamAudioDestinationNode')));
    await settingsButton.focus(); await settingsButton.click();
    const microphoneGain = settingsPage.getByRole('slider',{name:'麦克风音量',exact:true});
    assert.equal(await microphoneGain.getAttribute('aria-valuemax'),'300');
    await microphoneGain.focus(); await microphoneGain.press('End');
    await settingsPage.getByRole('button',{name:'保存',exact:true}).click();
    await pollBrowser(settingsPage, () => window.voiceTestPCs.some(pc => pc.getSenders().some(sender => sender.track?.kind === 'audio' && sender.track.label === 'MediaStreamAudioDestinationNode')));
    assert.equal(await settingsPage.evaluate(() => JSON.parse(localStorage.getItem('screegoSettings')).microphoneGain),300);
    result.audioSettings = {nativeModeSwitchVerified:true,microphoneGainPercent:300,microphoneGainAppliedToOutgoingTrack:true};
    const noShareVoiceBoost = await verifyVoiceBoostWithoutSharing(pages);
    const parallelAudio = await verifyParallelAudio(pages);
    result.parallelAudio = parallelAudio;
    result.noShareVoiceBoost = noShareVoiceBoost;
    const before = result.tokenResponses;
    await new Promise(resolve => setTimeout(resolve, 6500));
    assert.ok(result.tokenResponses >= before + 2, 'server-driven credential renewal failed');
    if (process.env.VOICE_TEST_SCREENSHOT) await pages[0].screenshot({path: process.env.VOICE_TEST_SCREENSHOT});
    for (const page of pages) {
        const leave = page.getByRole('button', {name: '退出房间', exact: true});
        await leave.focus(); await leave.click();
        await page.waitForFunction(() => window.voiceTestPCs.every(pc => pc.connectionState === 'closed'));
    }
    assert.equal(errors.length, 0, errors.join('\n'));
    result.passed = true;
    if (process.env.VOICE_TEST_RESULT) await writeFile(process.env.VOICE_TEST_RESULT, JSON.stringify(result, null, 2));
    console.log('PASS public isolated stack: login, listen-only, two-way RTP, renewal, room-leave cleanup');
    console.log(JSON.stringify(result));
} catch (error) {
    result.error = error.message;
    if (process.env.VOICE_TEST_RESULT) await writeFile(process.env.VOICE_TEST_RESULT, JSON.stringify(result, null, 2));
    for (const page of pages) console.error(JSON.stringify(await page.evaluate(() => ({
        voice: document.querySelector('[aria-label="房间语音"]')?.textContent,
        connections: window.voiceTestPCs.map(pc => ({state: pc.connectionState, ice: pc.iceConnectionState})),
    }))));
    throw error;
} finally {await browser?.close();}
