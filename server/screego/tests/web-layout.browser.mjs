// Browser geometry regression for login, lobby and permission-style errors.
// API responses are intercepted; no server accounts or settings are modified.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mkdir, writeFile} from 'node:fs/promises';
import path from 'node:path';
const origin=process.env.VOICE_LAYOUT_ORIGIN;
assert.ok(origin,'VOICE_LAYOUT_ORIGIN required');
const output=path.resolve(process.env.VOICE_LAYOUT_OUTPUT || 'outputs/PartyLAN-web-layout');
await mkdir(output,{recursive:true});
const {chromium}=createRequire(path.resolve(process.env.PLAYWRIGHT_PACKAGE))('playwright-core');
const browser=await chromium.launch({executablePath:process.env.CHROME_PATH,headless:true});
const results=[];
async function checkLayout(page,state,width) {
    const geometry=await page.evaluate(() => {
        const rect=element => {const r=element.getBoundingClientRect();return {x:r.x,y:r.y,width:r.width,height:r.height,right:r.right};};
        const visible=[...document.querySelectorAll('body *')].filter(element => {const r=element.getBoundingClientRect();return r.width>0 && r.height>0;});
        return {viewport:innerWidth,scrollWidth:document.documentElement.scrollWidth,main:rect(document.querySelector('main') || document.querySelector('form').closest('.MuiPaper-root')),outside:visible.filter(element => {const r=element.getBoundingClientRect();return r.x<-.5 || r.right>innerWidth+.5;}).map(element => ({tag:element.tagName,rect:rect(element)}))};
    });
    assert.ok(geometry.scrollWidth<=width,`${state}/${width}: page overflow`);
    assert.equal(geometry.outside.length,0,`${state}/${width}: clipped elements ${JSON.stringify(geometry.outside)}`);
    assert.ok(Math.abs(geometry.main.x+geometry.main.width/2-width/2)<1,`${state}/${width}: card not centered`);
    assert.ok(geometry.main.width<=441,`${state}/${width}: card exceeds original formal width`);
    if(width>=600) assert.ok(Math.abs(geometry.main.width-440)<1,`${state}/${width}: original 440px width not restored`);
    results.push({width,state,...geometry});
}
try {
    for(const width of [320,390,600,768,1166,1440]) {
        const context=await browser.newContext({ignoreHTTPSErrors:true,viewport:{width,height:785}});
        await context.addInitScript(version => localStorage.setItem('partylan.releaseNotes.readVersion', version), process.env.VOICE_NOTICE_VERSION || '2026.11.28');
        const page=await context.newPage();
        let loggedIn=false;
        await page.route('**/config',route => route.fulfill({json:{authMode:'all',loggedIn,user:loggedIn?'layout_test':'guest',version:'layout-test',roomName:'layout_test',closeRoomWhenOwnerLeaves:false}}));
        await page.route('**/api/rooms',route => route.fulfill({json:{ok:true,rooms:[]}}));
        await page.route('**/login',route => {loggedIn=true;return route.fulfill({json:{ok:true}});});
        await page.route('**/logout',route => route.fulfill({status:400,body:'NotAllowedError: Permission denied by user. '+ 'A'.repeat(90)}));
        await page.goto(origin,{waitUntil:'networkidle'});
        await page.getByRole('textbox',{name:'用户名',exact:true}).waitFor();
        await checkLayout(page,'login',width);
        await page.getByRole('textbox',{name:'用户名',exact:true}).fill('layout_test');
        await page.getByLabel('密码',{exact:true}).fill('local-mocked-value');
        await page.getByRole('button',{name:'登录',exact:true}).click();
        await page.getByRole('button',{name:'创建我的房间',exact:true}).waitFor();
        const successClose=page.getByRole('button',{name:'关闭',exact:true});
        if(await successClose.count()) await successClose.first().click();
        await page.locator('.notistack-Snackbar').waitFor({state:'detached'});
        await checkLayout(page,'lobby',width);
        await page.getByRole('button',{name:'更多',exact:true}).click();
        await page.getByRole('textbox',{name:'手动输入房间 ID',exact:true}).waitFor({state:'visible'});
        await page.waitForTimeout(400);
        await checkLayout(page,'expanded',width);
        await page.getByRole('button',{name:'更多',exact:true}).click();
        await page.getByRole('button',{name:'退出登录',exact:true}).click();
        const close=page.getByRole('button',{name:'关闭',exact:true});
        await close.waitFor();await page.waitForTimeout(450);
        await checkLayout(page,'long-error',width);
        const closeRect=await close.boundingBox();
        assert.ok(closeRect.x>=0 && closeRect.x+closeRect.width<=width,'dismiss action offscreen');
        if(width===1166||width===390) await page.screenshot({path:path.join(output,`layout-${width}.png`),fullPage:true});
        await close.click();
        await page.locator('.notistack-Snackbar').waitFor({state:'detached'});
        await context.close();
    }
    await writeFile(path.join(output,'layout-result.json'),JSON.stringify({passed:true,scenarios:results},null,2));
    console.log(`PASS ${results.length} layout scenarios: login/lobby/expanded/long-error at 320–1440px`);
} finally {await browser.close();}
