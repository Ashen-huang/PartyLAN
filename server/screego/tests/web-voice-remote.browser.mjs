// Isolated-server acceptance. Creates two disposable accounts in that test stack.
// The operator must remove only these accounts afterward; no passwords are saved.
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import path from 'node:path';
import {pollBrowser} from './voice-test-poll.mjs';

const origin = process.env.VOICE_TEST_ORIGIN;
assert.ok(origin && new URL(origin).port === '5151', 'requires the isolated HTTPS test port');
const playwright = createRequire(path.resolve(process.env.PLAYWRIGHT_PACKAGE))('playwright-core');
const password = randomBytes(18).toString('hex');
const prefix = 'vtest_' + randomBytes(3).toString('hex');
const users = [prefix + '_a', prefix + '_b'];
if (process.env.VOICE_TEST_USERS) await writeFile(process.env.VOICE_TEST_USERS, JSON.stringify(users));
const errors = [], pages = [], result = {origin, startedAt: new Date().toISOString(), clients: [], tokenResponses: 0, passed: false};
if (process.env.VOICE_TEST_RESULT) await writeFile(process.env.VOICE_TEST_RESULT, JSON.stringify(result, null, 2));
let browser;
try {
    browser = await playwright.chromium.launch({executablePath: process.env.CHROME_PATH, headless: true,
        args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required']});
    for (const user of users) {
        const context = await browser.newContext({ignoreHTTPSErrors: true, permissions: ['microphone']});
        await context.addInitScript(() => {
            window.voiceTestPCs = []; window.voiceCaptureCount = 0;
            const NativePC = window.RTCPeerConnection;
            window.RTCPeerConnection = class extends NativePC {constructor(config) {super(config); window.voiceTestPCs.push(this);}};
            const capture = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
            navigator.mediaDevices.getUserMedia = options => {window.voiceCaptureCount++; return capture(options);};
        });
        const registration = await context.request.post(origin + '/api/register', {
            headers: {Origin: origin}, data: {user, pass: password},
        });
        assert.equal(registration.status(), 200, 'isolated registration failed');
        const page = await context.newPage(); pages.push(page);
        page.setDefaultTimeout(60000);
        page.on('pageerror', error => errors.push(error.message));
        page.on('response', response => {if (response.url().endsWith('/api/voice/token') && response.ok()) result.tokenResponses++;});
        await page.goto(origin, {waitUntil: 'domcontentloaded', timeout: 60000});
        await page.getByRole('textbox', {name: '用户名', exact: true}).fill(user);
        await page.getByLabel('密码', {exact: true}).fill(password);
        await page.getByRole('button', {name: '登录', exact: true}).click();
        await page.getByRole('button', {name: '创建我的房间', exact: true}).waitFor({timeout: 20000});
        if (pages.length === 1) await page.getByRole('button', {name: '创建我的房间', exact: true}).click();
        else await page.goto(pages[0].url(), {waitUntil: 'domcontentloaded', timeout: 60000});
        await page.getByRole('button', {name: '加入语音', exact: true}).click();
        await page.getByText('房间语音 · 已连接', {exact: true}).waitFor({timeout: 30000});
        assert.equal(await page.evaluate(() => window.voiceCaptureCount), 0, 'joining requested microphone');
        console.log(`Public browser ${pages.length}: authenticated and connected, microphone not requested`);
    }
    for (const page of pages) await page.getByRole('button', {name: '开启麦克风', exact: true}).click();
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
            return {connectionState: pc.connectionState, packetsReceived: incoming.reduce((sum, r) => sum + r.packetsReceived, 0),
                packetsLost: incoming.reduce((sum, r) => sum + (r.packetsLost || 0), 0), rttSeconds: pair?.currentRoundTripTime,
                protocol: remote?.protocol, remotePort: remote?.port, localCandidateType: local?.candidateType,
                remoteCandidateType: remote?.candidateType};
        }));
    }
    assert.ok(result.clients.every(client => client.packetsReceived > 20 && client.protocol === 'udp' && client.remotePort === 5154), 'expected public UDP audio path');
    for (const [index, page] of pages.entries()) {
        await pollBrowser(page, async previous => {
            const stats = await Promise.all(window.voiceTestPCs.map(pc => pc.getStats()));
            return stats.some(reports => [...reports.values()].some(r => r.type === 'inbound-rtp' && r.kind === 'audio' && r.packetsReceived > previous + 20));
        }, result.clients[index].packetsReceived, 10000);
        result.clients[index].packetGrowthVerified = true;
    }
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
