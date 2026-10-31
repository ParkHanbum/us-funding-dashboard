import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import worker from '../src/index.js';
const NativeDate=Date;
globalThis.Date=class extends NativeDate {
  constructor(...args){super(...(args.length?args:['2026-10-31T16:00:00Z']));}
  static now(){return NativeDate.parse('2026-10-31T16:00:00Z');}
};
function setup() {
 const sql=new DatabaseSync(':memory:');sql.exec(readFileSync(new URL('../schema.sql',import.meta.url),'utf8'));
 const DB={prepare(text){let args=[];const s={bind(...a){args=a;return s;},async first(){return sql.prepare(text).get(...args)||null;},
  async all(){return {results:sql.prepare(text).all(...args)};},async run(){return sql.prepare(text).run(...args);}};return s;},
  async batch(items){sql.exec('BEGIN');try{for(const s of items)await s.run();sql.exec('COMMIT');}catch(e){sql.exec('ROLLBACK');throw e;}}};
 const env={DB,TREASURY_INGEST_TOKEN:'treasury-unit-only'};
 const get=async(path='liquidity')=>(await worker.fetch(new Request('http://localhost/api/'+path),env)).json();
 const ingest=async(auctions=[],coupon_schedule=[])=>{
  const r=await worker.fetch(new Request('http://localhost/api/treasury-ingest',{method:'POST',
   headers:{Authorization:'Bearer treasury-unit-only','Content-Type':'application/json'},body:JSON.stringify({auctions,coupon_schedule})}),env);
  assert.equal(r.status,200);
 };
 return {sql,get,ingest};
}
const auction=(patch={})=>({cusip:'912000001',security_type:'Note',security_term:'2-Year',auction_date:'2026-10-29',
 issue_date:'2026-11-02',maturity_date:'2028-10-31',offering_amt:100e9,total_accepted:110e9,soma_accepted:10e9,
 price_per_100:100,cash_accrued_interest_per_100:0,status:'actual',maturing_date:'2026-10-31',
 est_pub_held_mat_by_type_amt:198e9,maturity_source:'treasurydirect-announcement',...patch});
const coupon=(value=2,verified=true)=>({date:'2026-11-02',coupon_payments_bn:value,
 modeled_securities_count:verified?406:undefined,securities_count:28,mspd_record_date:'2026-09-30',soma_as_of:'2026-10-28'});
test('empty calendar and unverified old coupon zero remain unknown',async()=>{
 const {sql,get}=setup();
 sql.prepare('INSERT INTO metrics(source,metric,observed_at,value,unit,raw_json) VALUES(?,?,?,?,?,?)')
  .run('LEGACY','TREASURY_COUPON_PAYMENTS','2026-11-02',0,'USD bn',JSON.stringify(coupon(0,false)));
 const data=await get(),day=data.days[0];
 assert.equal(day.issuanceFaceBn,null);assert.equal(day.publicMaturityBn,null);
 assert.equal(day.couponPaymentsBn,null);assert.equal(day.netCashAfterCouponsBn,null);
 assert.equal(day.status,'unavailable');assert.equal(day.risk,'PENDING');assert.equal(data.source.stale,true);sql.close();
});
test('real amounts exclude SOMA and deduplicate one maturity estimate across notes',async()=>{
 const {sql,get,ingest}=setup();await ingest([auction(),auction({cusip:'912000002'})],[coupon()]);
 const data=await get(),day=data.days[0];
 assert.equal(day.issuanceFaceBn,200);assert.equal(day.publicMaturityBn,198);
 assert.equal(day.couponPaymentsBn,2);assert.equal(day.netPrincipalDrainBn,2);
 assert.equal(day.netCashAfterCouponsBn,0);assert.equal(data.source.stale,false);sql.close();
});
test('missing accepted amount, SOMA or maturity cannot become zero',async()=>{
 for(const patch of [{total_accepted:null},{soma_accepted:null},{est_pub_held_mat_by_type_amt:null}]) {
  const {sql,get,ingest}=setup();await ingest([auction(patch)],[coupon()]);const day=(await get()).days[0];
  assert.equal(day.netPrincipalDrainBn,null);assert.equal(day.netCashAfterCouponsBn,null);
  if('total_accepted' in patch || 'soma_accepted' in patch) {
   assert.equal(day.issuanceFaceBn,null);assert.equal((await get('settlements')).days[0].grossFaceBn,null);
  } else assert.equal(day.publicMaturityBn,null);
  sql.close();
 }
});
test('explicit genuine zero survives, including fully SOMA-funded issuance',async()=>{
 const {sql,get,ingest}=setup();await ingest([auction({total_accepted:100e9,soma_accepted:100e9,est_pub_held_mat_by_type_amt:0})],[coupon(0)]);
 const day=(await get()).days[0];assert.equal(day.issuanceFaceBn,0);assert.equal(day.publicMaturityBn,0);
 assert.equal(day.couponPaymentsBn,0);assert.equal(day.netCashAfterCouponsBn,0);sql.close();
});
test('maturity coverage must include both bill and coupon buckets',async()=>{
 const {sql,get,ingest}=setup();await ingest([auction(),auction({cusip:'912000002',security_type:'Bill',est_pub_held_mat_by_type_amt:null})],[coupon()]);
 assert.equal((await get()).days[0].publicMaturityBn,null);sql.close();
});
test('unknown note accrual prevents a fabricated cash settlement estimate',async()=>{
 const {sql,get,ingest}=setup();await ingest([auction({cash_accrued_interest_per_100:null})],[coupon()]);
 assert.equal((await get()).days[0].cashProceedsBn,null);sql.close();
});
test('an old collector cannot overwrite a verified coupon snapshot with an unverified zero',async()=>{
 const {sql,get,ingest}=setup();await ingest([], [coupon(24.46)]);
 const DB={prepare(text){let args=[];const s={bind(...a){args=a;return s;},async run(){return sql.prepare(text).run(...args);}};return s;},
  async batch(){throw new Error('Unverified rows must never be written');}};
 const r=await worker.fetch(new Request('http://localhost/api/treasury-ingest',{method:'POST',
  headers:{Authorization:'Bearer guard-test','Content-Type':'application/json'},
  body:JSON.stringify({coupon_schedule:[coupon(0,false)]})}),{DB,TREASURY_INGEST_TOKEN:'guard-test'});
 assert.equal(r.status,422);assert.equal((await get()).days[0].couponPaymentsBn,24.46);sql.close();
});
