import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mkdir,writeFile} from 'node:fs/promises';
import {join} from 'node:path';

const require=createRequire(import.meta.url), {chromium}=require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const base=(process.argv[2] || 'http://127.0.0.1:8788').replace(/\/$/,'');
assert.ok(['127.0.0.1','localhost','[::1]'].includes(new URL(base).hostname),'Browser fixtures are local only');
const response=await fetch(base+'/api/treasury-bills?weeks=26');assert.equal(response.status,200);
const real=await response.json(), folder=process.env.DASHBOARD_SCREENSHOT_DIR;
if(folder)await mkdir(folder,{recursive:true});
const browser=await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_EXECUTABLE_PATH || undefined});
const page=await browser.newPage({viewport:{width:1440,height:1100}}), errors=[];
page.on('pageerror',e=>errors.push(e.message));
const wait=()=>page.waitForFunction(()=>document.querySelectorAll('#billChart [data-bill-week]').length>0);
try{
  await page.goto(base+'/#treasury-bills',{waitUntil:'domcontentloaded'});await wait();
  assert.equal(await page.locator('#billChart svg').count(),1);
  assert.equal(await page.locator('[data-bill-week]').count(),27);
  assert.ok((await page.locator('#billLatest').innerText()).includes(String(real.summary.latest_complete_bn)));
  const complete=real.weeks.find(w=>w.status==='complete' && w.series.some(s=>s.key==='CMB' && s.count));
  const chosen=complete || real.weeks.find(w=>w.status==='complete');
  assert.ok(chosen,'Real historical source must produce verified weekly bars');
  await page.locator(`[data-bill-week="${chosen.week_start}"]`).click();
  assert.ok((await page.locator('#billDetail').innerText()).includes(chosen.week_start));
  assert.ok((await page.locator('#billDetail').innerText()).includes('확인 완료'));
  assert.equal(await page.locator('#billLegend .bill-swatch').count(),8);
  assert.ok(await page.locator('.bill-segment-planned').count()>0,'Announced upcoming amounts must be dashed');
  const bar=page.locator(`[data-bill-week="${chosen.week_start}"]`);
  await bar.focus();await page.keyboard.press('ArrowRight');
  assert.equal(await page.evaluate(()=>document.activeElement?.getAttribute('data-bill-week')),
    real.weeks[real.weeks.indexOf(chosen)+1].week_start);
  await page.locator('#billTitle').click();
  if(folder)await page.locator('#treasury-bills').screenshot({path:join(folder,'treasury-bills-desktop.png')});
  await page.getByRole('button',{name:'52주',exact:true}).click();
  await page.waitForFunction(()=>document.querySelectorAll('[data-bill-week]').length===53);
  assert.equal(await page.getByRole('button',{name:'52주',exact:true}).getAttribute('aria-pressed'),'true');
  await page.getByRole('button',{name:'13주',exact:true}).click();
  await page.waitForFunction(()=>document.querySelectorAll('[data-bill-week]').length===14);
  await page.setViewportSize({width:390,height:844});
  await page.waitForFunction(()=>{const el=document.getElementById('billChartScroll');return el.scrollWidth<=el.clientWidth || el.scrollLeft>=el.scrollWidth-el.clientWidth-2;});
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true);
  assert.ok(await page.locator('#billChartScroll').evaluate(el=>el.scrollWidth>el.clientWidth),'Mobile keeps readable bars inside a scrollable chart');
  if(folder)await page.locator('#treasury-bills').screenshot({path:join(folder,'treasury-bills-mobile.png')});

  // Synthetic edge cases are intercepted in this browser only, never stored in D1.
  let fixture=structuredClone(real);
  fixture.weeks=fixture.weeks.map(w=>({...w,rows:[],status:'missing',archive_verified:false,
    total_bn:null,known_total_bn:null,series:w.series.map(s=>({...s,count:0,missing:0,amount_bn:null,confirmed_bn:null,announced_bn:null}))}));
  fixture.summary={latest_complete_week:null,latest_complete_bn:null,previous_week_change_bn:null,
    period_total_bn:null,known_period_bn:null,complete_weeks:0,requested_weeks:26};
  fixture.last_received_at=null;
  await page.route('**/api/treasury-bills?*',route=>route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(fixture)}));
  await page.reload({waitUntil:'domcontentloaded'});await wait();
  assert.equal(await page.locator('#billLatest').innerText(),'—');
  assert.equal(await page.locator('#billPeriod').innerText(),'—');
  await page.locator('[data-bill-week]').first().click();
  const empty=await page.locator('#billDetail').innerText();
  assert.ok(empty.includes('자료 없음'));assert.ok(!empty.includes('$0'));
  assert.equal(await page.locator('.bill-segment').count(),0);
  const zero=fixture.weeks[0];zero.status='complete';zero.archive_verified=true;zero.total_bn=0;zero.known_total_bn=0;
  zero.series=zero.series.map(s=>({...s,confirmed_bn:0,announced_bn:0,amount_bn:0}));
  fixture.summary.latest_complete_week=zero.week_start;fixture.summary.latest_complete_bn=0;
  await page.reload({waitUntil:'domcontentloaded'});await wait();
  assert.equal(await page.locator('#billLatest').innerText(),'$0bn');
  await page.route('**/api/treasury-bills?*',route=>route.fulfill({status:503,body:'unavailable'}));
  await page.reload({waitUntil:'domcontentloaded'});
  await page.waitForFunction(()=>document.getElementById('billNotice').textContent.includes('갱신 실패'));
  assert.equal(await page.locator('#billLatest').innerText(),'—');
  assert.deepEqual(errors,[]);
  const result={result:'passed',actual_source:true,actual_latest_week:real.summary.latest_complete_week,
    desktop:true,mobile_width:390,range_buttons:[13,26,52],keyboard:true,planned:true,missing:true,genuine_zero:true,error_state:true,page_errors:0};
  if(folder)await writeFile(join(folder,'browser-result.json'),JSON.stringify(result,null,2));
  console.log(JSON.stringify(result));
}finally{await browser.close();}
