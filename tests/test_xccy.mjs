import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {runCmeCollector} from '../scripts/cme_daily.mjs';
import {calculateBasis,parseCmePage,fetchCmeHistory,collectCmeBasis,buildBasisReport,
  handleXccy,CME_API,CME_TOKEN,CME_CSV,parseCmeCsv,csvMaturity,fetchCmeData} from '../src/xccy.js';

const now=new Date('2026-10-31T18:00:00Z');
const credentials={CME_API_ID:'test-api-id',CME_API_PASSWORD:'test-password'};
const row=(date,basis_bp=-10,start='2026-12-16',end='2027-03-17')=>
  ({date,basis_bp,imm_start:start,imm_end:end});
const six=['2026-10-23','2026-10-26','2026-10-27','2026-10-28','2026-10-29','2026-10-30']
  .map((date,i)=>row(date,-10-i));
const source=r=>({businessDt:r.date,indexValue:r.basis_bp,immStartDt:r.imm_start,
  immEndDt:r.imm_end,instrument:{productCode:'XEURBI',guidInt:'test-only'}});
const page=(rows,pageNumber=1,totalPages=1,totalElements=rows.length)=>
  ({payload:rows.map(source),metadata:{pageNumber,totalPages,totalElements}});
const json=(body,status=200)=>new Response(JSON.stringify(body),{status,headers:{'Content-Type':'application/json'}});
const fakeFetch=(pages=[page(six)])=>async(url,options)=>{
  if (url===CME_TOKEN) {
    assert.equal(options.method,'POST');
    assert.equal(options.body,'grant_type=client_credentials');
    assert.equal(options.headers.Authorization,'Basic '+btoa('test-api-id:test-password'));
    return json({access_token:'test-bearer-token'});
  }
  assert.ok(url.startsWith(CME_API+'?'));
  assert.equal(options.headers.Authorization,'Bearer test-bearer-token');
  assert.equal(options.headers['CME-Application-Name'],'us-funding-dashboard');
  assert.equal(new URL(url).searchParams.get('productCodes'),'XEURBI');
  return json(pages[Number(new URL(url).searchParams.get('pageNumber'))-1]);
};
function database(migrate=true) {
  const sql=new DatabaseSync(':memory:');
  sql.exec(readFileSync(new URL('../schema.sql',import.meta.url),'utf8'));
  if (migrate) {
    const migration=readFileSync(new URL('../migrations/0034_xccy.sql',import.meta.url),'utf8');
    sql.exec(migration); sql.exec(migration);
  }
  const db={prepare(text){
    let args=[];
    const statement={bind(...values){args=values;return statement;},
      async first(){return sql.prepare(text).get(...args) || null;},
      async all(){return {results:sql.prepare(text).all(...args)};},
      async run(){return sql.prepare(text).run(...args);}};
    return statement;
  },async batch(statements){
    sql.exec('BEGIN');
    try {const results=[];for (const s of statements) results.push(await s.run());sql.exec('COMMIT');return results;}
    catch(e){sql.exec('ROLLBACK');throw e;}
  }};
  return {sql,env:{...credentials,DB:db}};
}
test('5-day change uses six publications, preserves zero and reports direction',()=>{
  const m=calculateBasis(six);
  assert.equal(m.change_5d.basis_bp,-5);
  assert.equal(m.change_5d.from_date,'2026-10-23');
  assert.equal(m.change_5d.pressure_direction,'UP');
  assert.equal(m.latest.crosses_year_end,true);
  assert.equal(m.latest.tenor_days,91);
  assert.equal(calculateBasis(six.map(r=>({...r,basis_bp:0}))).change_5d.basis_bp,0);
});
test('nulls, thin history and IMM roll never become a zero change',()=>{
  const gap=six.map(r=>({...r}));gap[2].basis_bp=null;
  assert.equal(calculateBasis(gap).change_5d.reason,'MISSING_VALUE');
  assert.equal(calculateBasis(gap).change_5d.basis_bp,null);
  assert.equal(calculateBasis(six.slice(1)).change_5d.reason,'INSUFFICIENT_HISTORY');
  const roll=six.map((r,i)=>i<3?{...r,imm_start:'2026-09-16',imm_end:'2026-12-16'}:r);
  assert.equal(calculateBasis(roll).change_5d.reason,'CONTRACT_ROLL');
  assert.equal(calculateBasis(roll).last_roll,'2026-10-28');
  assert.equal(calculateBasis(roll).history[3].roll,true);
});
test('percentile has pressure sign, midrank ties, a trailing window and no future leakage',()=>{
  const history=Array.from({length:310},(_,i)=>{
    const date=new Date(Date.UTC(2025,0,1)+i*86400000).toISOString().slice(0,10);
    return row(date,-i);
  });
  assert.equal(calculateBasis(history).pressure_percentile.value,100);
  assert.equal(calculateBasis(history).pressure_percentile.count,252);
  assert.equal(calculateBasis(history.map(r=>({...r,basis_bp:1}))).pressure_percentile.value,50);
  const low=[...history.slice(0,-1),{...history.at(-1),basis_bp:500}];
  assert.equal(calculateBasis(low).pressure_percentile.value,0);
  const asOf=history[100].date;
  assert.deepEqual(calculateBasis(history,{asOf}),calculateBasis(history.slice(0,101),{asOf}));
  assert.equal(calculateBasis(history.slice(0,20)).pressure_percentile.value,null);
  assert.notEqual(calculateBasis(history.slice(0,21)).pressure_percentile.value,null);
  assert.equal(calculateBasis([]).latest,null);
});
test('official sample shape, date types and source validation',()=>{
  const officialShape={businessDt:'2026-02-06',indexValue:2.95,immStartDt:'2026-03-18',immEndDt:'2026-06-17',
    instrument:{guidInt:'495934661403787658',productCode:'XEURBI'}};
  const sample={payload:[officialShape],metadata:{pageNumber:1,totalPages:1,totalElements:1}};
  assert.equal(parseCmePage(sample,now).rows[0].basis_bp,2.95);
  const numeric=structuredClone(sample);numeric.payload[0].immStartDt=20260318;
  assert.equal(parseCmePage(numeric,now).rows[0].imm_start,'2026-03-18');
  for (const patch of [{businessDt:'2026-02-30'},{businessDt:'2026-11-02'},
    {indexValue:''},{indexValue:'-10'},{indexValue:Infinity},{immStartDt:'2026-03-19'},
    {immEndDt:'2026-03-18'},{instrument:{productCode:'WRONG'}}]) {
    const bad=structuredClone(sample);Object.assign(bad.payload[0],patch);
    assert.throws(()=>parseCmePage(bad,now));
  }
  const missing=structuredClone(sample);missing.payload[0].indexValue=null;
  assert.equal(parseCmePage(missing,now).rows[0].basis_bp,null);
});
test('OAuth, required headers and full pagination are checked before storage',async()=>{
  const pages=[page(six.slice(0,3),1,2,6),page(six.slice(3),2,2,6)];
  assert.deepEqual(await fetchCmeHistory(credentials,{fetcher:fakeFetch(pages),now}),six);
  await assert.rejects(fetchCmeHistory(credentials,{fetcher:fakeFetch([page(six,1,1,7)]),now}),/INCOMPLETE_HISTORY/);
  await assert.rejects(fetchCmeHistory(credentials,{fetcher:fakeFetch([page([six[0],six[0]])]),now}),/DUPLICATE_SOURCE_DATE/);
  const inconsistent=[pages[0],page(six.slice(3),2,2,7)];
  await assert.rejects(fetchCmeHistory(credentials,{fetcher:fakeFetch(inconsistent),now}),/INCONSISTENT_PAGINATION/);
});
test('SQLite migration is additive/idempotent; collection is idempotent and revisions replace old values',async()=>{
  const {sql,env}=database();
  sql.exec("INSERT INTO metrics(source,metric,observed_at,value,unit) VALUES('TEST','SOFR','2026-10-30',3.7,'percent')");
  const options={fetcher:fakeFetch(),now};
  assert.equal((await collectCmeBasis(env,options)).state,'READY');
  assert.equal((await collectCmeBasis(env,options)).state,'READY');
  assert.equal(sql.prepare('SELECT count(*) AS n FROM xccy_observations').get().n,6);
  const changed=six.map(r=>({...r}));changed[5].basis_bp=-20;
  await collectCmeBasis(env,{fetcher:fakeFetch([page(changed)]),now});
  assert.equal((await buildBasisReport(env,now)).latest.basis_bp,-20);
  assert.equal(sql.prepare("SELECT value FROM metrics WHERE metric='SOFR'").get().value,3.7);
  sql.close();
});
test('access failures preserve last good data and never expose error bodies or secrets',async()=>{
  const {sql,env}=database();
  await collectCmeBasis(env,{fetcher:fakeFetch(),now});
  const forbidden=async()=>json({message:'test-password test-bearer-token'},403);
  assert.equal((await collectCmeBasis(env,{fetcher:forbidden,now})).state,'PUBLIC_SOURCE_BLOCKED');
  const report=await buildBasisReport(env,now);
  assert.equal(report.latest.basis_bp,-15);
  assert.equal(report.status.last_success_at,now.toISOString());
  assert.equal(report.status.state,'PUBLIC_SOURCE_BLOCKED');
  assert.ok(!JSON.stringify(report).includes('test-password'));
  assert.ok(!JSON.stringify(report).includes('test-bearer-token'));
  sql.close();
});
test('missing migration remains an honest pending state; API credentials are optional',async()=>{
  const {sql,env}=database(false);
  assert.equal((await collectCmeBasis(env,{now})).state,'MIGRATION_REQUIRED');
  const noCredentials={DB:env.DB};
  assert.equal((await collectCmeBasis(noCredentials,{fetcher:()=>{throw new Error('must not fetch before migration');},now})).state,'MIGRATION_REQUIRED');
  const report=await buildBasisReport(noCredentials,now);
  assert.equal(report.latest,null);assert.equal(report.status.storage_ready,false);
  assert.equal(report.status.state,'MIGRATION_REQUIRED');
  assert.equal(report.status.api_source_active,false);
  assert.equal((await handleXccy(new Request('http://localhost/api/xccy/eurusd'),noCredentials)).status,200);
  assert.equal(await handleXccy(new Request('http://localhost/api/summary'),noCredentials),null);
  assert.equal((await handleXccy(new Request('http://localhost/api/xccy/nope'),noCredentials)).status,404);
  assert.equal((await handleXccy(new Request('http://localhost/api/xccy/eurusd',{method:'POST'}),noCredentials)).status,405);
  sql.close();
});
test('public CSV is parsed without authentication; blanks stay null and zero stays zero',async()=>{
  const text='\n2026-10-28,XEURBI,-4.53\r\n2026-10-29,XEURBI,\n2026-10-30,XEURBI,0\n';
  const parsed=parseCmeCsv(text,now);
  assert.equal(parsed[0].basis_bp,-4.53);assert.equal(parsed[1].basis_bp,null);assert.equal(parsed[2].basis_bp,0);
  assert.equal(parsed[2].imm_start,'2026-12-16');assert.equal(parsed[2].imm_end,'2027-03-17');
  assert.equal(parsed[2].maturity_source,'methodology');
  assert.equal(csvMaturity('2026-09-14').maturity_source,'unverified');
  assert.equal(csvMaturity('2026-09-08').imm_start,'2026-09-16');
  assert.equal(csvMaturity('2026-09-16').imm_start,'2026-12-16');
  for(const bad of ['2026-10-30,XEURBI,garbage','2026-11-02,XEURBI,1','2026-10-30,OTHER,2',
    '<html>Access denied</html>','2026-10-30,XEURBI,2\n2026-10-30,XEURBI,3']) assert.throws(()=>parseCmeCsv(bad,now));
  const {sql,env}=database();delete env.CME_API_ID;delete env.CME_API_PASSWORD;
  const fetcher=async(url,options)=>{assert.equal(url,CME_CSV);assert.equal(options.headers.Authorization,undefined);return new Response(text);};
  assert.equal((await collectCmeBasis(env,{fetcher,now})).state,'READY');
  const report=await buildBasisReport(env,now);
  assert.equal(report.latest.basis_bp,0);assert.equal(report.status.source_kind,'public_csv');
  sql.close();
});
test('unverified maturity blocks five-day comparison and cannot claim a roll date',()=>{
  const unknown=six.map((r,i)=>i===3?{...r,imm_start:null,imm_end:null,maturity_source:'unverified'}:r);
  const report=calculateBasis(unknown);
  assert.equal(report.change_5d.reason,'MATURITY_UNVERIFIED');
  assert.equal(report.change_5d.basis_bp,null);assert.equal(report.last_roll,null);
});
test('API failure falls back to public data without replacing exact API maturity metadata',async()=>{
  const {sql,env}=database();
  await collectCmeBasis(env,{fetcher:fakeFetch(),now});
  const fetcher=async url=>url===CME_TOKEN?json({},401):new Response('2026-10-30,XEURBI,-4.81\n');
  const result=await fetchCmeData(env,{fetcher,now});
  assert.equal(result.source_kind,'public_csv');assert.equal(result.api_error,'AUTH_REQUIRED');
  assert.equal((await collectCmeBasis(env,{fetcher,now})).state,'READY');
  const report=await buildBasisReport(env,now);
  assert.equal(report.latest.basis_bp,-4.81);assert.equal(report.latest.maturity_source,'api');
  assert.equal(report.status.source_kind,'public_csv');assert.equal(report.status.api_error,'AUTH_REQUIRED');
  sql.close();
});
test('storage batch rollback leaves both observations and success timestamp untouched',async()=>{
  const {sql,env}=database();
  await collectCmeBasis(env,{fetcher:fakeFetch(),now});
  const before=sql.prepare('SELECT * FROM xccy_observations ORDER BY business_date').all();
  sql.exec("CREATE TRIGGER fail_revision BEFORE UPDATE ON xccy_observations WHEN NEW.basis_bp = -999 BEGIN SELECT RAISE(ABORT,'fixture failure'); END");
  const changed=six.map((r,i)=>({...r,basis_bp:i===5?-999:5}));
  assert.equal((await collectCmeBasis(env,{fetcher:fakeFetch([page(changed)]),now})).state,'STORAGE_ERROR');
  assert.deepEqual(sql.prepare('SELECT * FROM xccy_observations ORDER BY business_date').all(),before);
  assert.equal((await buildBasisReport(env,now)).status.last_success_at,now.toISOString());
  sql.close();
});
test('old successful fetches and old publications are marked stale',async()=>{
  const {sql,env}=database();
  await collectCmeBasis(env,{fetcher:fakeFetch(),now});
  assert.equal((await buildBasisReport(env,now)).status.stale,false);
  assert.equal((await buildBasisReport(env,new Date('2026-11-05T18:00:00Z'))).status.stale,true);
  sql.close();
});
test('redirects and regressed snapshots cannot be accepted as a fresh collection',async()=>{
  const {sql,env}=database();
  await collectCmeBasis(env,{fetcher:fakeFetch(),now});
  delete env.CME_API_ID;delete env.CME_API_PASSWORD;
  const redirect=async(_url,options)=>{
    assert.equal(options.redirect,'manual');
    return new Response('',{status:302,headers:{location:'https://other.invalid/'}});
  };
  assert.equal((await collectCmeBasis(env,{fetcher:redirect,now})).state,'SOURCE_UNAVAILABLE');
  const older=async()=>new Response('2026-10-29,XEURBI,-9\n');
  assert.equal((await collectCmeBasis(env,{fetcher:older,now})).state,'SOURCE_REGRESSION');
  assert.equal((await buildBasisReport(env,now)).latest.basis_bp,-15);
  sql.close();
});
test('authenticated ingest validates data and derives CSV maturity on the server',async()=>{
  const {sql,env}=database();env.TREASURY_INGEST_TOKEN='test-ingest-only';
  const request=(body,token='test-ingest-only')=>new Request('http://localhost/api/xccy/ingest',{
    method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+token},body:JSON.stringify(body)});
  const body={product:'XEURBI',state:'READY',source_kind:'public_csv',rows:six.map(r=>({...r,imm_start:'2099-01-01'}))};
  assert.equal((await handleXccy(request(body,'wrong'),env)).status,401);
  assert.equal(sql.prepare('SELECT count(*) AS n FROM xccy_observations').get().n,0);
  const result=await handleXccy(request(body),env);assert.equal(result.status,200);
  assert.equal((await result.json()).stored,6);
  let report=await buildBasisReport(env,now);
  assert.equal(report.latest.imm_start,'2026-12-16');assert.equal(report.latest.maturity_source,'methodology');
  for(const patch of [{product:'OTHER'},{source_kind:'unknown'},{rows:[{date:'2026-10-30',basis_bp:'-1'}]},
    {rows:[six[0],six[0]]},{rows:[{date:'2026-02-30',basis_bp:-1}]},
    {state:'READY',rows:[]},{state:'<script>secret</script>'},{api_error:'secret-body'}]) {
    assert.equal((await handleXccy(request({...body,...patch}),env)).status,400);
  }
  const failure={product:'XEURBI',state:'PUBLIC_SOURCE_BLOCKED'};
  assert.equal((await handleXccy(request(failure),env)).status,200);
  report=await buildBasisReport(env,now);assert.equal(report.latest.basis_bp,-15);
  assert.equal(report.status.state,'PUBLIC_SOURCE_BLOCKED');
  const oversized=request(body);oversized.headers.set('Content-Length','1500001');
  assert.equal((await handleXccy(oversized,env)).status,413);
  sql.close();
});
test('workflow collector fetches public CSV, posts with the existing token and reports source failure',async()=>{
  const {sql,env}=database();env.TREASURY_INGEST_TOKEN='workflow-test-only';
  const client={CME_INGEST_URL:'http://localhost/api/xccy/ingest',TREASURY_INGEST_TOKEN:env.TREASURY_INGEST_TOKEN};
  let blocked=false,sourceRequests=0,posts=0;
  const fetcher=async(url,options)=>{
    if(url===CME_CSV) {
      sourceRequests++;assert.equal(options.headers.Authorization,undefined);
      return blocked?new Response('private upstream diagnostic',{status:403}):
        new Response(six.map(r=>`${r.date},XEURBI,${r.basis_bp}`).join('\n'));
    }
    posts++;assert.equal(options.headers.Authorization,'Bearer workflow-test-only');
    assert.ok(!options.body.includes('private upstream diagnostic'));
    return handleXccy(new Request(url,options),env);
  };
  const success=await runCmeCollector(client,fetcher);
  assert.equal(success.ok,true);assert.equal(success.stored,6);assert.equal(success.source_kind,'public_csv');
  blocked=true;
  assert.equal((await runCmeCollector(client,fetcher)).ok,false);
  assert.equal((await buildBasisReport(env,now)).status.state,'PUBLIC_SOURCE_BLOCKED');
  assert.equal((await buildBasisReport(env,now)).latest.basis_bp,-15);
  assert.equal(sourceRequests,2);assert.equal(posts,2);
  assert.equal((await runCmeCollector({},fetcher)).state,'INGEST_NOT_CONFIGURED');
  assert.equal((await runCmeCollector({...client,CME_INGEST_URL:'http://remote.invalid/api/xccy/ingest'},fetcher)).ok,false);
  sql.close();
});
