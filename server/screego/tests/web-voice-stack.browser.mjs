// Full local stack: built Screego UI, deployed inject adapter, Python Cookie /
// Presence authorization, and real Chromium audio through the Go voice SFU.
import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {pollBrowser} from './voice-test-poll.mjs';
import {installAudioTestCapture, verifyParallelAudio, verifyVoiceBoostWithoutSharing} from './voice-parallel-test.mjs';
import {fileURLToPath} from 'node:url';
import {createRequire} from 'node:module';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const playwright = createRequire(path.resolve(process.env.PLAYWRIGHT_PACKAGE || 'package.json'))('playwright-core');
const temporary = await mkdtemp(path.join(os.tmpdir(), 'partylan-voice-stack-'));
const origin = 'http://127.0.0.1:18250';
const secret = randomBytes(24).toString('hex');
const password = randomBytes(16).toString('hex');
const users = path.join(temporary, 'users.htpasswd');
const children = [], logs = [], errors = [], tokens = [];
let browser, proxy;
const env = {...process.env, GAMECAST_VOICE_SECRET: secret};
function start(binary, args, extra) {
    const child = spawn(binary, args, {env: {...env, ...extra}, windowsHide: true});
    child.on('error', error => errors.push(error.message));
    child.stdout.on('data', chunk => logs.push(chunk.toString()));
    child.stderr.on('data', chunk => logs.push(chunk.toString()));
    children.push(child);
    return child;
}
async function ready(url) {
    const until = Date.now() + 15000;
    while (Date.now() < until) {
        try { if ((await fetch(url)).ok) return; } catch {}
        await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error('Local service did not start: ' + url);
}
try {
    const result = spawnSync(process.env.PYTHON_PATH, ['-c',
        "import bcrypt,sys; open(sys.argv[1], 'wb').write(b''.join(u.encode()+b':'+bcrypt.hashpw(sys.argv[2].encode(),bcrypt.gensalt(rounds=4))+b'\\n' for u in ['alice','bob']))",
        users, password], {env, windowsHide: true});
    assert.equal(result.status, 0, result.stderr.toString());
    start(process.env.SCREEGO_TEST_BINARY, ['serve'], {
        SCREEGO_SERVER_ADDRESS: '127.0.0.1:18260', SCREEGO_SECRET: secret,
        SCREEGO_EXTERNAL_IP: '127.0.0.1', SCREEGO_TURN_ADDRESS: '127.0.0.1:18278',
        SCREEGO_TURN_ENABLE_TCP: 'false', SCREEGO_USERS_FILE: users,
        SCREEGO_AUTH_MODE: 'all', SCREEGO_CLOSE_ROOM_WHEN_OWNER_LEAVES: 'false',
    });
    start(process.env.PYTHON_PATH, [path.join(root, 'register.py')], {
        SCREEGO_USERS_FILE_HOST: users, GAMECAST_HISTORY_DIR: path.join(temporary, 'history'),
        GAMECAST_STATS_DIR: path.join(temporary, 'stats'), GAMECAST_CONTROL_PORT: '18252',
        GAMECAST_BACKEND_CONFIG_URL: 'http://127.0.0.1:18260/config',
        GAMECAST_UNIFIED_SFU_ENABLED: 'false', GAMECAST_UNIFIED_SFU_CANARY_ROOMS: '',
        GAMECAST_LEGACY_P2P_ALLOWED: 'true', GAMECAST_VOICE_TURN_URLS: '',
    });
    start(process.env.VOICE_SFU_TEST_BINARY, [], {
        VOICE_SFU_LISTEN_ADDR: '127.0.0.1:18254', VOICE_SFU_UDP_ADDR: '0.0.0.0:18254',
        VOICE_SFU_PUBLIC_IP: '', VOICE_SFU_WEB_ORIGINS: origin, VOICE_SFU_ICE_SERVERS_JSON: '[]',
    });
    await Promise.all([ready('http://127.0.0.1:18260/config'), ready('http://127.0.0.1:18254/health')]);
    const scripts = ['webrtc-stats.js','webrtc-quality.js','webrtc-adaptive.js','web-share-audio.js','inject.js','sfu-client.js'];
    proxy = http.createServer(async (req, res) => {
        const url = new URL(req.url, origin);
        if (scripts.includes(url.pathname.slice(1))) {
            res.setHeader('Content-Type', 'text/javascript');
            res.end(await readFile(path.join(root, 'screego/deploy', url.pathname.slice(1))));
            return;
        }
        const upstream = http.request({host:'127.0.0.1', port:url.pathname.startsWith('/api/')?18252:18260, path:req.url, method:req.method,
            headers:{...req.headers, 'accept-encoding':'identity'}}, response => {
            const chunks = [];
            response.on('data', chunk => chunks.push(chunk));
            response.on('end', () => {
                let body = Buffer.concat(chunks);
                if ((response.headers['content-type'] || '').includes('text/html')) {
                    body = Buffer.from(body.toString().replace('</head>', scripts.map(name=>`<script src="/${name}"></script>`).join('')+'</head>'));
                }
                const headers = {...response.headers}; delete headers['transfer-encoding'];
                headers['content-length'] = body.length;
                res.writeHead(response.statusCode, headers); res.end(body);
            });
        });
        upstream.on('error', () => {res.writeHead(502); res.end();});
        req.pipe(upstream);
    });
    proxy.on('upgrade', (req, socket, head) => {
        const voice = req.url === '/voice-web-ws';
        const upstream = http.request({host:'127.0.0.1',port:voice?18254:18260,path:voice?'/ws/web':req.url,headers:req.headers});
        upstream.on('upgrade', (response, peer, peerHead) => {
            socket.write('HTTP/1.1 101 Switching Protocols\r\n'+Object.entries(response.headers).map(([key,value])=>key+': '+value).join('\r\n')+'\r\n\r\n');
            if (head.length) peer.write(head); if (peerHead.length) socket.write(peerHead);
            socket.pipe(peer); peer.pipe(socket);
            socket.on('error',()=>peer.destroy());peer.on('error',()=>socket.destroy());
            socket.on('close',()=>peer.destroy());peer.on('close',()=>socket.destroy());
        });
        upstream.on('response',()=>socket.destroy());
        upstream.on('error',()=>socket.destroy());upstream.end();
    });
    await new Promise(resolve=>proxy.listen(18250,'127.0.0.1',resolve));
    browser = await playwright.chromium.launch({executablePath:process.env.CHROME_PATH, headless:true,
        args:['--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream','--autoplay-policy=no-user-gesture-required']});
    const pages = [];
    for (const user of ['alice','bob']) {
        const context = await browser.newContext({permissions:['microphone']});
        await context.addInitScript(installAudioTestCapture);
        await context.addInitScript(() => localStorage.setItem('partylan.releaseNotes.readVersion', '2026.11.28'));
        const page = await context.newPage(); pages.push(page);
        page.on('pageerror', error=>errors.push(error.message));
        page.on('response', async response=>{
            if (response.url().endsWith('/api/voice/token') && response.ok()) tokens.push(await response.json());
        });
        await page.goto(origin);
        await page.getByRole('textbox',{name:'用户名',exact:true}).fill(user);
        await page.getByLabel('密码',{exact:true}).fill(password);
        await page.getByRole('button',{name:'登录',exact:true}).click();
        await page.getByRole('button',{name:'创建我的房间',exact:true}).waitFor();
        if (user === 'alice') await page.getByRole('button',{name:'创建我的房间',exact:true}).click();
        else await page.goto(pages[0].url());
        await page.locator('[data-voice-status=connected]').waitFor({state:'attached',timeout:20000});
        assert.equal(await page.evaluate(() => window.voiceCaptureCount), 0, 'joining requested microphone');
    }
    for (const page of pages) { const mic = page.getByRole('button',{name:'开启麦克风',exact:true}); await mic.focus(); await mic.click(); }
    for (const page of pages) {
        await page.getByRole('button',{name:'关闭麦克风',exact:true}).waitFor();
        await pollBrowser(page,async()=>{
            for (const pc of window.voiceTestPCs) {
                if ([...(await pc.getStats()).values()].some(r=>r.type==='inbound-rtp'&&r.kind==='audio'&&r.packetsReceived>5)) return true;
            }
            return false;
        },null,20000);
    }
    assert.ok(tokens.length >= 2);
    assert.deepEqual(tokens[0].iceServers, []);
    assert.equal(JSON.parse(Buffer.from(tokens[0].token.split('.')[0],'base64url')).clientType, 'web');
    const noShareVoiceBoost = await verifyVoiceBoostWithoutSharing(pages);
    const parallelAudio = await verifyParallelAudio(pages);
    console.log(JSON.stringify({parallelAudio,noShareVoiceBoost}));
    await pages[0].getByRole('button',{name:'开始共享',exact:true}).focus();
    await pages[0].getByRole('button',{name:'开始共享',exact:true}).click();
    await pollBrowser(pages[1],()=>!!document.querySelector('video')?.srcObject?.getAudioTracks().length);
    const settingsPage = pages[1];
    await settingsPage.getByRole('button',{name:'设置',exact:true}).focus();
    await settingsPage.getByRole('button',{name:'设置',exact:true}).click();
    await settingsPage.getByRole('combobox',{name:/^音频输出/}).click();
    await settingsPage.locator('[role=option][data-value=default]').click();
    await settingsPage.getByRole('button',{name:'保存',exact:true}).click();
    await pollBrowser(settingsPage,()=>window.voiceTestAudio.filter(audio=>audio.srcObject).every(audio=>audio.sinkId==='default'));
    assert.equal(await settingsPage.evaluate(()=>JSON.parse(localStorage.getItem('screegoSettings')).audioOutputDeviceId),'default');
    await pollBrowser(settingsPage,()=>[...document.querySelectorAll('video')].some(video=>video.srcObject?.getAudioTracks().length && video.sinkId==='default'));
    await pages[0].getByRole('button',{name:'停止共享',exact:true}).focus();
    await pages[0].getByRole('button',{name:'停止共享',exact:true}).click();
    console.log('PASS saved output selector updates active voice and shared-audio players');
    await pages[0].setViewportSize({width:390,height:844});
    const menu = pages[0].getByRole('button',{name:'打开共享栏',exact:true});
    await menu.click();
    assert.equal(await pages[0].getByRole('button',{name:'关闭共享栏',exact:true}).locator('svg path').getAttribute('d'),'M3 18h18v-2H3zm0-5h18v-2H3zm0-7v2h18V6z');
    assert.equal(await pages[0].locator('select[aria-label=音频]').count(),0);
    if (process.env.VOICE_MOBILE_SCREENSHOT) await pages[0].screenshot({path:process.env.VOICE_MOBILE_SCREENSHOT});
    await pages[0].getByRole('button',{name:'设置',exact:true}).click();
    await pages[0].getByRole('combobox',{name:/^麦克风输入/}).waitFor();
    assert.equal(await pages[0].getByRole('switch',{name:'麦克风降噪'}).isChecked(),true);
    const micGain = pages[0].getByRole('slider',{name:'麦克风音量',exact:true});
    assert.equal(await micGain.getAttribute('aria-valuemax'), '300');
    await micGain.focus(); await micGain.press('End');
    await pages[0].getByRole('combobox',{name:/^降噪模式/}).click();
    await pages[0].locator('[role=option][data-value=browser]').click();
    await pages[0].getByRole('button',{name:'取消',exact:true}).click();
    assert.equal(await pages[0].evaluate(() => JSON.parse(localStorage.getItem('screegoSettings') || '{}').microphoneGain ?? 100), 100, 'cancel saved microphone gain');
    await pages[0].getByRole('button',{name:'设置',exact:true}).click();
    assert.equal(await micGain.inputValue(), '100');
    assert.equal(await pages[0].getByRole('combobox',{name:/^降噪模式/}).innerText(), '自动（推荐）');
    await micGain.focus(); await micGain.press('End');
    await pages[0].getByRole('button',{name:'保存',exact:true}).click();
    assert.equal(await pages[0].evaluate(() => JSON.parse(localStorage.getItem('screegoSettings')).microphoneGain), 300);
    await pages[0].getByRole('button',{name:'设置',exact:true}).click();
    assert.equal(await micGain.inputValue(), '300');
    if (process.env.VOICE_SETTINGS_SCREENSHOT) await pages[0].screenshot({path:process.env.VOICE_SETTINGS_SCREENSHOT});
    await micGain.focus(); await micGain.press('Home'); for (let i = 0; i < 100; ++i) await micGain.press('ArrowRight');
    await pages[0].getByRole('button',{name:'保存',exact:true}).click();
    console.log('PASS settings cancel preserves automatic mode/100%; saved gain persists at 300%');
    await pages[0].setViewportSize({width:1280,height:720});
    console.log('PASS mobile menu icon, audio selectors and default-on automatic suppression settings');

    const before = tokens.length;
    await new Promise(resolve=>setTimeout(resolve,6500));
    assert.ok(tokens.length >= before + 2, 'real adapter did not renew through Presence');
    for (const page of pages) await page.locator('[data-voice-status=connected]').waitFor({state:'attached'});
    if (process.env.VOICE_STACK_SCREENSHOT) await pages[0].screenshot({path:process.env.VOICE_STACK_SCREENSHOT});
    for (const page of pages) {
        const leave = page.getByRole('button',{name:'退出房间',exact:true});
        // The existing side rail hides after inactivity; keyboard focus reveals it.
        await leave.focus();
        await leave.click();
    }
    const cleanupDeadline = Date.now() + 5000;
    while (Date.now() < cleanupDeadline) {
        if ((await (await fetch('http://127.0.0.1:18254/health')).json()).connectionCount === 0) break;
        await new Promise(resolve=>setTimeout(resolve,100));
    }
    const health = await (await fetch('http://127.0.0.1:18254/health')).json();
    assert.equal(health.connectionCount,0,'leaving room leaked voice');
    assert.equal(errors.length,0,errors.join('\n'));
    console.log('PASS real UI login, Cookie auth, Presence, web voice token, two-browser RTP, renewal and room-leave cleanup');
} catch (error) {
    if (browser) for (const page of browser.contexts().flatMap(context=>context.pages())) console.error((await page.locator('body').innerText()).slice(0,1600));
    // Server logs omit credentials; never print token responses or browser frames.
    console.error(logs.slice(-8).join('\n')); throw error;
} finally {
    await browser?.close(); proxy?.closeAllConnections(); proxy?.close();
    for (const child of children) child.kill();
    await Promise.all(children.map(child=>child.exitCode!==null?Promise.resolve():new Promise(resolve=>child.once('exit',resolve))));
    await rm(temporary,{recursive:true,force:true});
}
