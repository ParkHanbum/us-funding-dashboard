import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {aggregateBills,billCategory,monday,validDate} from '../src/bills.js';
import worker from '../src/index.js';

const RealDate=Date;
globalThis.Date=class extends RealDate {
  constructor(...args){super(...(args.length?args:['2026-12-06T15:00:00Z']));}
  static now(){return RealDate.parse('2026-12-06T15:00:00Z');}
};
const coverage=[{from:'2026-11-23',through:'2026-11-29'}];
const row=(patch={})=>({cusip:'912000001',security_type:'Bill',security_term:'4-Week',auction_date:'2026-11-25',
  issue_date:'2026-12-01',offering_amt:100,total_accepted:110,soma_accepted:10,status:'actual',
  raw_json:JSON.stringify({cash_management_bill:false,originalSecurityTerm:'17-Week'}),...patch});
const aggregate=(rows,ranges=coverage)=>aggregateBills(rows,ranges,{weeks:1,asOf:'2026-11-29'});

function setup(){
  const sql=new DatabaseSync(':memory:');sql.exec(readFileSync(new URL('../schema.sql',import.meta.url),'utf8'));
  const DB={prepare(text){let args=[];const s={bind(...a){args=a;return s;},async first(){return sql.prepare(text).get(...args)||null;},
    async all(){return {results:sql.prepare(text).all(...args)};},async run(){return sql.prepare(text).run(...args);}};return s;},
    async batch(items){sql.exec('BEGIN');try{for(const s of items)await s.run();sql.exec('COMMIT');}catch(e){sql.exec('ROLLBACK');throw e;}}};
  const env={DB,TREASURY_INGEST_TOKEN:'bill-unit-only'};
  const post=async(body,auth='bill-unit-only')=>worker.fetch(new Request('http://localhost/api/treasury-ingest',{method:'POST',
    headers:{Authorization:'Bearer '+auth,'Content-Type':'application/json'},body:JSON.stringify(body)}),env);
  const get=async(path='/api/treasury-bills?weeks=13')=>worker.fetch(new Request('http://localhost'+path),env);
  return {sql,env,post,get};
}
const offered=(patch={})=>({cusip:'912000001',security_type:'Bill',security_term:'4-Week',cash_management_bill:false,
  auction_date:'2026-11-25',issue_date:'2026-12-01',offering_amt:100e9,total_accepted:110e9,soma_accepted:10e9,status:'actual',...patch});
const manifest=(rows)=>({source:'https://www.treasurydirect.gov/TA_WS/securities/search',...coverage[0],auctions:rows});

test('weekly bars use auction date and offering amount; keep distinct reopenings and exclude notes',()=>{
  const a=row(), result=aggregate([a,a,row({auction_date:'2026-11-27',offering_amt:80}),row({security_type:'Note',offering_amt:999})]);
  const week=result.weeks[0];
  assert.equal(week.total_bn,180);assert.equal(week.rows.length,2);
  assert.equal(week.series.find(s=>s.key==='4W').amount_bn,180);
  assert.equal(result.weeks[1].known_total_bn,null,'December settlement must not move November auction size');
});
test('a standard-tenor CMB is separate and an original longer tenor does not reclassify a reopening',()=>{
  assert.equal(billCategory(row()),'4W');
  assert.equal(billCategory(row({raw_json:'{"cash_management_bill":true}'})),'CMB');
  assert.equal(billCategory(row({security_type:'Cash Management Bill',raw_json:'{}'})),'CMB');
  const week=aggregate([row(),row({cusip:'912000002',offering_amt:15,raw_json:'{"cash_management_bill":true}'})]).weeks[0];
  assert.equal(week.series.find(s=>s.key==='CMB').amount_bn,15);assert.equal(week.total_bn,115);
});
test('legacy records without a CMB flag remain unclassified and cannot certify the weekly total',()=>{
  const week=aggregate([row({raw_json:'{}'})]).weeks[0];
  assert.equal(week.status,'partial');assert.equal(week.total_bn,null);
  assert.equal(week.known_total_bn,100);assert.equal(week.unclassified_count,1);
});
test('missing amounts are not zero and explicit genuine zero remains valid',()=>{
  for(const amount of [null,'',NaN,Infinity,-1]){
    const week=aggregate([row({offering_amt:amount})]).weeks[0];
    assert.equal(week.total_bn,null);assert.equal(week.known_total_bn,null);assert.equal(week.missing_amount_count,1);
  }
  const week=aggregate([row({offering_amt:0})]).weeks[0];
  assert.equal(week.total_bn,0);assert.equal(week.status,'complete');
});
test('an empty unverified week stays missing, whereas a verified empty interval can represent a true zero',()=>{
  assert.equal(aggregate([],[]).weeks[0].known_total_bn,null);
  assert.equal(aggregate([],[]).weeks[0].status,'missing');
  assert.equal(aggregate([]).weeks[0].total_bn,0);
  assert.equal(aggregate([row()],[]).weeks[0].total_bn,null);
});
test('adjacent coverage intervals merge but even a one-day hole prevents a complete-week claim',()=>{
  assert.equal(aggregate([row()],[{from:'2026-11-23',through:'2026-11-25'},{from:'2026-11-26',through:'2026-11-29'}]).weeks[0].total_bn,100);
  assert.equal(aggregate([row()],[{from:'2026-11-23',through:'2026-11-25'},{from:'2026-11-27',through:'2026-11-29'}]).weeks[0].total_bn,null);
});
test('future rows are planned even if mislabeled actual; unannounced future weeks remain unknown',()=>{
  const next=row({auction_date:'2026-12-01'}), result=aggregate([next]);
  assert.equal(result.weeks[1].status,'announced');assert.equal(result.weeks[1].confirmed_bn,null);
  assert.equal(result.weeks[1].announced_bn,100);assert.equal(result.weeks[1].total_bn,null);
  assert.equal(aggregate([]).weeks[1].status,'unannounced');assert.equal(aggregate([]).weeks[1].known_total_bn,null);
});
test('Monday grouping crosses calendar years correctly and rejects impossible dates',()=>{
  assert.equal(monday('2027-01-03'),'2026-12-28');assert.equal(monday('2027-01-04'),'2027-01-04');
  assert.equal(validDate('2026-02-30'),false);assert.equal(validDate('2026-02-28'),true);
});
test('week change and range sums are withheld unless relevant weeks are fully verified',()=>{
  const rows=[row({auction_date:'2026-11-18',offering_amt:90}),row()];
  const result=aggregateBills(rows,[{from:'2026-11-16',through:'2026-11-29'}],{weeks:2,asOf:'2026-11-29'});
  assert.equal(result.summary.previous_week_change_bn,10);assert.equal(result.summary.period_total_bn,190);
  const partial=aggregateBills(rows,coverage,{weeks:2,asOf:'2026-11-29'});
  assert.equal(partial.summary.previous_week_change_bn,null);assert.equal(partial.summary.period_total_bn,null);
  assert.equal(partial.summary.known_period_bn,190);
});
test('API bounds the chart range, rejects writes, and requires the existing secret for archive receipts',async()=>{
  const {sql,env,get,post}=setup();
  assert.equal((await get('/api/treasury-bills?weeks=100000')).status,400);
  assert.equal((await worker.fetch(new Request('http://localhost/api/treasury-bills',{method:'POST'}),env)).status,405);
  assert.equal((await post({bill_history:manifest([])},'wrong')).status,401);
  assert.equal((await get()).status,200);sql.close();
});
test('a coverage receipt checks every saved key, amount and CMB flag after all batches and is idempotent',async()=>{
  const {sql,post,get}=setup(), a=offered(), proof=manifest([a]);
  sql.prepare('INSERT INTO collection_runs(started_at,ok,message) VALUES(?,1,?)').run('2026-11-29','funding collection unchanged');
  assert.equal((await post({bill_history:proof})).status,409);
  assert.equal((await post({auctions:[a]})).status,200);
  const wrong=manifest([{...a,offering_amt:99e9}]);assert.equal((await post({bill_history:wrong})).status,409);
  assert.equal((await post({bill_history:proof})).status,200);
  assert.equal((await post({auctions:[a]})).status,200);
  assert.equal((await post({bill_history:proof})).status,200);
  assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM auctions').get().n,1);
  assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM collection_runs').get().n,2);
  assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM metrics').get().n,0);
  const data=await (await get()).json(), week=data.weeks.find(w=>w.week_start==='2026-11-23');
  assert.equal(week.total_bn,100);assert.equal(week.series.find(s=>s.key==='4W').amount_bn,100);sql.close();
});
test('an extra stored auction blocks false completeness, and invalid future manifests make no writes',async()=>{
  const {sql,post}=setup(), a=offered();
  await post({auctions:[a,offered({cusip:'912000002'})]});
  assert.equal((await post({bill_history:manifest([a])})).status,409);
  assert.equal((await post({bill_history:{...manifest([a]),through:'2099-01-01'}})).status,422);
  assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM collection_runs').get().n,0);sql.close();
});

test('legacy collector updates preserve verified CMB flags until the user pushes the new collector',async()=>{
  for(const flag of [false,true]){
    const {sql,post,get}=setup(), a=offered({cash_management_bill:flag});
    await post({auctions:[a]});assert.equal((await post({bill_history:manifest([a])})).status,200);
    const legacy={...a};delete legacy.cash_management_bill;
    await post({auctions:[legacy]});
    assert.equal(JSON.parse(sql.prepare('SELECT raw_json FROM auctions').get().raw_json).cash_management_bill,flag);
    const week=(await (await get()).json()).weeks.find(w=>w.week_start==='2026-11-23');
    assert.equal(week.status,'complete');assert.equal(week.series.find(s=>s.key===(flag?'CMB':'4W')).amount_bn,100);
    await post({auctions:[{...a,cash_management_bill:!flag}]});
    assert.equal(JSON.parse(sql.prepare('SELECT raw_json FROM auctions').get().raw_json).cash_management_bill,!flag);
    sql.close();
  }
});
