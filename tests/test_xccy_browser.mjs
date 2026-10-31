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
  if(real.change_5d?.basis_bp>0) assert.ok((await page.locator('#basisReadingText').innerText()).includes('느슨해진 방향'));
  if(real.change_5d?.basis_bp<0) assert.ok((await page.locator('#basisReadingText').innerText()).includes('타이트해진 방향'));
  if(p.value!=null) assert.ok((await page.locator('#basisReadingText').innerText()).includes(`직전 ${p.count}개`));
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
  assert.ok((await page.locator('#basisReadingText').innerText()).includes('해석을 보류'));
  assert.equal(await page.locator('#basisChart svg').count(),0);
  const rows=['2026-09-08','2026-09-09','2026-09-10','2026-09-11','2026-09-14','2026-09-15'].map((date,i)=>({date,basis_bp:-i,
    imm_start:i<4?'2026-09-16':'2026-12-16',imm_end:i<4?'2026-12-16':'2027-03-17'}));
  fixture={...real,...calculateBasis(rows),status:{state:'READY',stale:false}};
  await page.reload({waitUntil:'domcontentloaded'});
  await page.waitForFunction(()=>document.getElementById('basisChangeNote').textContent.includes('만기 전환'));
  assert.equal(await page.locator('#basisChange').innerText(),'—');
  assert.ok((await page.locator('#basisReadingText').innerText()).includes('만기 전환이 포함돼 5일 방향 비교는 보류'));
  assert.equal((await page.locator('#basisChart path').getAttribute('d')).match(/M/g).length,2);
  fixture={...fixture,status:{state:'ENTITLEMENT_REQUIRED',stale:true}};
  await page.reload({waitUntil:'domcontentloaded'});
  await page.waitForFunction(()=>document.getElementById('basisState').textContent.includes('접근 권한'));
  assert.ok((await page.locator('#basisNotice').innerText()).includes('마지막으로 저장된'));
  assert.equal(await page.locator('#basisLevel').innerText(),'-5.00 bp');
  assert.ok((await page.locator('#basisReadingLabel').innerText()).includes('마지막 저장값'));
  // The level can be positive while a negative change still signals relative tightening.
  const positiveRows=['2026-10-23','2026-10-26','2026-10-27','2026-10-28','2026-10-29','2026-10-30']
    .map((date,i)=>({date,basis_bp:3-i*.2,imm_start:'2026-12-16',imm_end:'2027-03-17'}));
  fixture={...real,...calculateBasis(positiveRows),status:{state:'READY',stale:false}};
  await page.reload({waitUntil:'domcontentloaded'});
  await page.waitForFunction(()=>document.getElementById('basisLevel').textContent==='+2.00 bp');
  assert.ok((await page.locator('#basisReadingText').innerText()).includes('프리미엄이 역전'));
  assert.ok((await page.locator('#basisReadingText').innerText()).includes('타이트해진 방향'));
  fixture={...fixture,...calculateBasis(positiveRows.map(r=>({...r,basis_bp:0})))};
  await page.reload({waitUntil:'domcontentloaded'});
  await page.waitForFunction(()=>document.getElementById('basisLevel').textContent==='0.00 bp');
  const zeroReading=await page.locator('#basisReadingText').innerText();
  assert.ok(zeroReading.includes('0bp에 가깝습니다'));assert.ok(zeroReading.includes('같은 수준'));
  assert.deepEqual(errors,[]);
  console.log(JSON.stringify({result:'passed',actual_source:real.source,actual_date:real.latest?.date || null,
    desktop:true,mobile_width:390,empty:true,contract_roll:true,cached_failure:true,guide_directions:true,zero_is_not_missing:true,page_errors:0}));
} finally {await browser.close();}
