import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {calculateBasis} from '../src/xccy.js';
const require=createRequire(import.meta.url);
const {chromium}=require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const base=(process.argv[2] || 'http://127.0.0.1:8788').replace(/\/$/,'');
assert.ok(['127.0.0.1','localhost','[::1]'].includes(new URL(base).hostname),'UI fixtures are local only');
const response=await fetch(base+'/api/xccy/eurusd');assert.equal(response.status,200);
const real=await response.json();
const browser=await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_EXECUTABLE_PATH || undefined});
const page=await browser.newPage({viewport:{width:1440,height:1100}}),errors=[];
page.on('pageerror',e=>errors.push(e.message));
if(process.env.DASHBOARD_SCREENSHOT_DIR) await mkdir(process.env.DASHBOARD_SCREENSHOT_DIR,{recursive:true});
try {
  await page.goto(base+'/#eurusd-basis',{waitUntil:'domcontentloaded'});
  await page.waitForFunction(()=>document.getElementById('basisState').textContent!=='불러오는 중');
  const level=real.latest?.basis_bp;
  assert.equal(await page.locator('#basisLevel').innerText(),level==null?'—':`${level>0?'+':''}${level.toFixed(2)} bp`);
  if(real.latest?.imm_start) assert.ok((await page.locator('#basisMaturity').innerText()).includes(real.latest.imm_start));
  const p=real.pressure_percentile;
  assert.equal(await page.locator('#basisPercentile').innerText(),p.value==null?'—':`${p.value.toFixed(1)}%`);
  if(level!=null) {
    assert.equal(await page.locator('#basisChart svg').count(),1);
    assert.ok((await page.locator('#basisSample').innerText()).includes(String(p.count)));
    await page.getByRole('button',{name:'최대 1년'}).click();
    assert.equal(await page.getByRole('button',{name:'최대 1년'}).getAttribute('aria-pressed'),'true');
    await page.locator('.basis-method summary').click();
    assert.ok((await page.locator('.basis-method').innerText()).includes('계절 조정'));
    await page.locator('.basis-method summary').click();
  }
  if(process.env.DASHBOARD_SCREENSHOT_DIR) await page.locator('#eurusd-basis').screenshot({path:join(process.env.DASHBOARD_SCREENSHOT_DIR,'eurusd-basis-desktop.png')});
  await page.setViewportSize({width:390,height:844});
  await page.waitForTimeout(150);
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true);
  if(level!=null) {
    const box=await page.locator('#basisChart svg').boundingBox();
    const viewBox=await page.locator('#basisChart svg').getAttribute('viewBox');
    assert.ok(Math.abs(Number(viewBox.split(' ')[2])-box.width)<2,'Mobile chart keeps legible native-size labels');
  }
  if(process.env.DASHBOARD_SCREENSHOT_DIR) await page.locator('#eurusd-basis').screenshot({path:join(process.env.DASHBOARD_SCREENSHOT_DIR,'eurusd-basis-mobile.png')});
  // These states are browser-only synthetic fixtures, never written to D1.
  let fixture={...real,latest:null,history:[],change_5d:{reason:'INSUFFICIENT_HISTORY'},pressure_percentile:{count:0},status:{state:'WAITING_FIRST_RUN'}};
  await page.route('**/api/xccy/eurusd',route=>route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(fixture)}));
  await page.reload({waitUntil:'domcontentloaded'});
  await page.waitForFunction(()=>document.getElementById('basisState').textContent==='첫 수집 대기');
  assert.equal(await page.locator('#basisLevel').innerText(),'—');
  assert.equal(await page.locator('#basisPercentile').innerText(),'—');
  assert.equal(await page.locator('#basisChart svg').count(),0);
  const rows=['2026-10-23','2026-10-26','2026-10-27','2026-10-28','2026-10-29','2026-10-30'].map((date,i)=>({date,basis_bp:-i,
    imm_start:i<3?'2026-09-16':'2026-12-16',imm_end:i<3?'2026-12-16':'2027-03-17'}));
  fixture={...real,...calculateBasis(rows),status:{state:'READY',stale:false}};
  await page.reload({waitUntil:'domcontentloaded'});
  await page.waitForFunction(()=>document.getElementById('basisChangeNote').textContent.includes('만기 전환'));
  assert.equal(await page.locator('#basisChange').innerText(),'—');
  assert.equal((await page.locator('#basisChart path').getAttribute('d')).match(/M/g).length,2);
  fixture={...fixture,status:{state:'ENTITLEMENT_REQUIRED',stale:true}};
  await page.reload({waitUntil:'domcontentloaded'});
  await page.waitForFunction(()=>document.getElementById('basisState').textContent.includes('접근 권한'));
  assert.ok((await page.locator('#basisNotice').innerText()).includes('마지막으로 저장된'));
  assert.equal(await page.locator('#basisLevel').innerText(),'-5.00 bp');
  assert.deepEqual(errors,[]);
  console.log(JSON.stringify({result:'passed',actual_source:real.source,actual_date:real.latest?.date || null,
    desktop:true,mobile_width:390,empty:true,contract_roll:true,cached_failure:true,page_errors:0}));
} finally {await browser.close();}
