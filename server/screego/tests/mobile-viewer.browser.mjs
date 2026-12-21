import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {createRequire} from 'node:module';
import {writeFile} from 'node:fs/promises';
import {installAudioTestCapture} from './voice-parallel-test.mjs';

const origin = process.env.VIEWER_TEST_ORIGIN;
const {chromium, devices}=createRequire(process.env.PLAYWRIGHT_PACKAGE)('playwright-core');
const browser = await chromium.launch({executablePath:process.env.CHROME_PATH,headless:true,
    args:['--use-fake-ui-for-media-stream','--use-fake-device-for-media-stream']});
const tag = 'qa'+randomBytes(5).toString('hex');
const users = [tag+'a', tag+'b', tag+'c'];
const pass = randomBytes(14).toString('hex');
const log = [];
const notices = process.env.VIEWER_TEST_NOTICE || '2026.12.21';
await writeFile(process.env.VIEWER_TEST_USERS,JSON.stringify(users));
let host, early, late;

async function login(index, mobile=false) {
    const context = await browser.newContext({ignoreHTTPSErrors:true,
        ...(mobile ? devices['iPhone 13'] : {viewport:{width:1280,height:900}})});
    await context.addInitScript(installAudioTestCapture);
    await context.addInitScript(version=>localStorage.setItem('partylan.releaseNotes.readVersion',version),notices);
    if(mobile) await context.addInitScript(()=>{
        const nativePlay=HTMLMediaElement.prototype.play;
        HTMLMediaElement.prototype.play=function() {
            if(this instanceof HTMLVideoElement && this.srcObject &&
                (!this.playsInline || (!this.muted && this.srcObject.getAudioTracks().length))) {
                return Promise.reject(new DOMException('Requires inline muted autoplay', 'NotAllowedError'));
            }
            return nativePlay.call(this);
        };
        Object.defineProperty(navigator.mediaDevices,'getDisplayMedia',{value:undefined,configurable:true,writable:true});
        // Older WebKit supports receiving H.264 but has no codec-ordering API.
        delete RTCRtpTransceiver.prototype.setCodecPreferences;
        const resolve = RTCRtpSender.getCapabilities.bind(RTCRtpSender);
        RTCRtpSender.getCapabilities = kind => kind === 'video'
            ? {...resolve(kind), codecs: resolve(kind).codecs.filter(codec=>codec.mimeType.toLowerCase()!=='video/h264')}
            : resolve(kind);
    });
    const registration=await context.request.post(origin+'/api/register',{headers:{Origin:origin},data:{user:users[index],pass,displayName:'测试成员 '+index,confirmPassword:pass}});
    assert.equal(registration.status(),200);
    const page = await context.newPage();
    page.on('console',msg=>{if(/\[SFU\]|client change/i.test(msg.text())||msg.type()==='warning') log.push([index,msg.text()]);});
    page.on('pageerror',e=>log.push([index,e.message]));
    page.on('websocket',ws=>log.push([index,'ws '+new URL(ws.url()).pathname]));
    await page.goto(origin);
    await page.getByLabel('登录账号').fill(users[index]);
    await page.locator('input[type=password]').fill(pass);
    await page.getByRole('button',{name:'登录',exact:true}).click();
    await page.getByRole('button',{name:'创建我的房间',exact:true}).waitFor();
    return page;
}
async function enter(page) {
    await page.goto(host.url());
    await page.getByRole('button',{name:'退出房间',exact:true}).waitFor({state:'attached'});
}
async function check(page) {
    const until=Date.now()+22000;
    while (Date.now()<until) {
    const result = await page.evaluate(async ()=>{
        const video=[...document.querySelectorAll('video')].find(v=>v.srcObject?.getVideoTracks().length&&v.videoWidth>0&&!v.paused);
        if(!video || video.currentTime<.5) return false;
        for (const pc of window.voiceTestPCs) {
            const stats=[...(await pc.getStats()).values()];
            const row=stats.find(r=>r.type==='inbound-rtp'&&(r.kind||r.mediaType)==='video'&&r.framesDecoded>10);
            if (row) return {frames:row.framesDecoded, ice:pc.iceConnectionState, bytes:row.bytesReceived,
                codec:stats.find(c=>c.id===row.codecId)?.mimeType, inline:video.playsInline};
        }
        return false;
    });
    if(result) return result;
    await page.waitForTimeout(250);
    }
    assert.fail('Mobile browser did not render decoded shared frames');
}

async function adminChecks() {
    const adminPassword = process.env.VIEWER_TEST_ADMIN_PASSWORD;
    if (!adminPassword) return {};
    const admin = await browser.newPage({ignoreHTTPSErrors:true});
    await admin.addInitScript(version=>localStorage.setItem('partylan.releaseNotes.readVersion',version),notices);
    await admin.goto(origin);
    const api=(name,options)=>admin.request.get(origin+'/api/admin/'+name,options);
    assert.equal((await api('users')).status(),401);
    assert.equal((await early.request.get(origin+'/api/admin/users')).status(),403);
    assert.equal((await early.request.post(origin+'/api/admin/users/password',
        {headers:{Origin:origin},data:{account:users[0],newPassword:pass,confirmPassword:pass}})).status(),403);
    await admin.getByLabel('登录账号').fill('admin');
    await admin.locator('input[type=password]').fill(adminPassword);
    await admin.getByRole('button',{name:'登录',exact:true}).click();
    await admin.getByRole('link',{name:'管理员后台'}).click();
    await admin.getByRole('heading',{name:'PartyLAN 管理后台'}).waitFor();
    await admin.getByLabel('账号或用户名').fill(users[2]);
    await admin.getByRole('button',{name:'查询',exact:true}).click();
    await admin.getByRole('cell',{name:users[2],exact:true}).waitFor();
    await admin.getByRole('row').filter({has:admin.getByRole('cell',{name:users[2],exact:true})}).getByRole('button',{name:'重置密码',exact:true}).click();
    const dialog=admin.getByRole('dialog');
    const newPass=randomBytes(15).toString('hex');
    await dialog.getByLabel(/^新密码/).fill(newPass);
    await dialog.getByLabel(/^确认新密码/).fill(newPass);
    await dialog.getByRole('button',{name:'确认重置',exact:true}).click();
    await admin.getByRole('alert').filter({hasText:'旧登录会话已失效'}).waitFor();
    assert.equal((await late.request.get(origin+'/api/profile')).status(),401);
    const signIn=async(password)=>late.request.post(origin+'/login',{form:{user:users[2],pass:password}});
    assert.equal((await signIn(pass)).status(),401);
    assert.equal((await signIn(newPass)).status(),200);
    await admin.getByRole('button',{name:'共享诊断',exact:true}).click();
    await admin.getByLabel('房间名或房间 ID').fill(new URL(host.url()).searchParams.get('room'));
    await admin.getByRole('button',{name:'查询',exact:true}).click();
    await admin.getByRole('row').filter({hasText:'测试成员 0'}).getByRole('button',{name:'查看',exact:true}).first().click();
    await admin.getByRole('heading',{name:/共享详情/}).waitFor();
    const shareId=(await (await api('shares?room='+encodeURIComponent(new URL(host.url()).searchParams.get('room')))).json()).sessions[0].id;
    const details=await (await api('share?id='+shareId)).json();
    assert.equal(details.session.active,false);
    assert.equal(details.members.length,3);
    assert.ok(details.members.filter(m=>m.hasSamples).length >= 2,'quality samples missing for a viewer: '+JSON.stringify(details.members));
    assert.ok(details.summary.fps.count>0 && details.summary.downKbps.avg>0);
    await admin.getByRole('img',{name:'解码帧率随时间变化'}).waitFor();
    if(process.env.VIEWER_TEST_ADMIN_SCREENSHOT) await admin.screenshot({path:process.env.VIEWER_TEST_ADMIN_SCREENSHOT,fullPage:true});
    return {authorization:true,passwordResetAndRevocation:true,chartCount:await admin.getByRole('img').count(),
        viewerCount:details.members.filter(m=>m.hasSamples).length, memberCount:details.members.length, fps:details.summary.fps};
}

try {
    host=await login(0); early=await login(1,true); late=await login(2,true);
    await host.getByRole('button',{name:'创建我的房间',exact:true}).click();
    await host.waitForURL(url=>url.searchParams.has('room'));
    await enter(early);
    await host.mouse.move(550,440);
    const start=host.getByRole('button',{name:'开始共享',exact:true});
    await start.focus(); await start.click();
    await host.getByRole('button',{name:'停止共享',exact:true}).waitFor({state:'attached'});
    await enter(late);
    const reports=await Promise.all([check(early),check(late)]);
    assert.ok(reports.every(report=>report.frames>10 && report.inline));
    // Allow a second stats window before stopping.
    await host.waitForTimeout(8000);
    await host.mouse.move(550,440);
    await host.getByRole('button',{name:'停止共享',exact:true}).click();
    await host.waitForTimeout(1200);
    const admin = await adminChecks();
    console.log(JSON.stringify({passed:true,reports,admin,log}));
} catch(error) {
    for(const page of [host,early,late].filter(Boolean)) {
        const info=await page.evaluate(async()=>({state:document.body.innerText.slice(0,600),
            peer:window.voiceTestPCs.map(pc=>[pc.connectionState,pc.iceConnectionState,pc.getReceivers().map(r=>r.track.kind)]),
            video:[...document.querySelectorAll('video')].map(v=>[v.readyState,v.paused,v.videoWidth])})).catch(()=>null);
        log.push(info);
    }
    console.error(JSON.stringify(log));
    throw error;
} finally {await browser.close();}
