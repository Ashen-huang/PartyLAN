import {createRequire} from 'node:module';
import {mkdir,writeFile} from 'node:fs/promises';
import assert from 'node:assert/strict';
const {chromium}=createRequire(process.env.PLAYWRIGHT_PACKAGE)('playwright-core');
const browser=await chromium.launch({executablePath:process.env.CHROME_PATH,headless:true});
const result=[];const out=process.env.NOTICE_OUTPUT || 'outputs/PartyLAN-web-recovery-v9';await mkdir(out,{recursive:true});
const expectedVersion=process.env.NOTICE_VERSION || '2026.11.28';
const expectedTitle=process.env.NOTICE_TITLE || '共享在波动后自动恢复';
const expectedSections=Number(process.env.NOTICE_SECTIONS || 3);
const readKey='partylan.releaseNotes.readVersion';
async function setup(width,blocked=false) {
 const context=await browser.newContext({ignoreHTTPSErrors:true,viewport:{width,height:785}});
 if(blocked) await context.addInitScript(key=>{const get=Storage.prototype.getItem;const set=Storage.prototype.setItem;Storage.prototype.getItem=function(k){if(k===key)throw new Error('blocked');return get.call(this,k);};Storage.prototype.setItem=function(k,v){if(k===key)throw new Error('blocked');return set.call(this,k,v);};},readKey);
 const page=await context.newPage();const errors=[];page.on('pageerror',e=>errors.push(e.message));
 await page.route('**/config',r=>r.fulfill({json:{authMode:'all',loggedIn:true,user:'notice_test',version:'test',roomName:'notice_test',closeRoomWhenOwnerLeaves:false}}));
 await page.route('**/api/rooms',r=>r.fulfill({json:{ok:true,rooms:[]}}));
 await page.goto(process.env.NOTICE_ORIGIN || process.env.SCREEGO_UI_ORIGIN || 'http://127.0.0.1:18180/',{waitUntil:'networkidle'});
 return {context,page,errors};
}
try {
 for(const width of [320,390,768,1440]){
  const {context,page,errors}=await setup(width);
  const dialog=page.getByRole('dialog',{name:'更新公告'});await dialog.waitFor();
  assert.equal(await dialog.getByRole('heading',{name:expectedTitle}).count(),1);
  assert.equal(await dialog.locator('section').count(),expectedSections);
  const geom=await dialog.evaluate(e=>{const r=e.getBoundingClientRect();return {left:r.left,right:r.right,width:r.width,scrollWidth:document.documentElement.scrollWidth,viewport:innerWidth};});
  assert.ok(geom.left>=0&&geom.right<=width&&geom.scrollWidth<=width,'modal overflow');
  await page.screenshot({path:`${out}/notice-${width}.png`});
  await dialog.getByRole('button',{name:'我知道了'}).click();await dialog.waitFor({state:'hidden'});
  assert.equal(await page.evaluate(k=>localStorage.getItem(k),readKey),expectedVersion);
  const mainWidth=await page.locator('main').evaluate(e=>e.getBoundingClientRect().width);assert.ok(mainWidth<=440);
  await page.reload({waitUntil:'networkidle'});assert.equal(await dialog.count(),0,'already-read notice reappeared');
  await page.getByRole('button',{name:'更新公告',exact:true}).click();await dialog.waitFor();await page.keyboard.press('Escape');await dialog.waitFor({state:'hidden'});
  await page.evaluate(k=>localStorage.setItem(k,'2026.11.07'),readKey);await page.reload({waitUntil:'networkidle'});await dialog.waitFor();
  await dialog.getByRole('button',{name:'关闭更新公告'}).click();assert.equal(errors.length,0,errors.join('\n'));
  result.push({width,geom,mainWidth,autoOpen:true,readPersists:true,manualReopen:true,escapeClose:true,oldVersionPrompts:true});await context.close();
 }
 const {context,page,errors}=await setup(390,true);const dialog=page.getByRole('dialog',{name:'更新公告'});await dialog.waitFor();await dialog.getByRole('button',{name:'我知道了'}).click();await dialog.waitFor({state:'hidden'});
 await page.waitForTimeout(300);assert.equal(await dialog.count(),0);await page.getByRole('button',{name:'更新公告',exact:true}).click();await dialog.waitFor();assert.equal(errors.length,0);await context.close();
 await writeFile(`${out}/notice-browser-tests.json`,JSON.stringify({results:result,storageBlockedHandled:true},null,2));console.log('PASS announcement: unread/read/new-version/manual reopen/Escape/blocked storage, 4 viewports');
}finally{await browser.close();}
