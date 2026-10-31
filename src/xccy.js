// Official XEURBI quotes are on the EUR leg, in bp, for a forward IMM quarter.
export const CME_SOURCE = 'https://www.cmegroup.com/market-data/cme-group-benchmark-administration/eur-usd-cross-currency-basis-index.html';
export const CME_API = 'https://markets.api.cmegroup.com/xccy/v1/history';
export const CME_TOKEN = 'https://auth.cmegroup.com/as/token.oauth2';
export const CME_CSV = 'https://www.cmegroup.com/reports/cme-xccy-basis-historical-data.csv';
const WINDOW = 252, MIN_HISTORY = 20, MAX_PAGES = 10;
const DAY = 86400000;
const reply = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: {'Content-Type':'application/json; charset=utf-8', 'Cache-Control':'no-store',
    'X-Content-Type-Options':'nosniff'}
});
export class CmeError extends Error {
  constructor(code) { super(code); this.code = code; }
}
export const hasCmeCredentials = env => Boolean(env.CME_API_ID && env.CME_API_PASSWORD);
const isoDay = now => new Intl.DateTimeFormat('en-CA', {
  timeZone:'Europe/London', year:'numeric', month:'2-digit', day:'2-digit'
}).format(now);
const dateOK = value => typeof value === 'string' && /^20\d{2}-\d{2}-\d{2}$/.test(value) &&
  Number.isFinite(Date.parse(value + 'T00:00:00Z')) &&
  new Date(value + 'T00:00:00Z').toISOString().slice(0,10) === value;
function sourceDate(value) {
  // The specification says number; the official sample actually uses ISO strings.
  if (Number.isInteger(value) && /^20\d{6}$/.test(String(value))) {
    const s = String(value); value = `${s.slice(0,4)}-${s.slice(4,6)}-${s.slice(6,8)}`;
  }
  if (!dateOK(value)) throw new CmeError('INVALID_SOURCE_DATE');
  return value;
}
function immDateOK(value) {
  const d = new Date(value + 'T00:00:00Z');
  return [2,5,8,11].includes(d.getUTCMonth()) && d.getUTCDay() === 3 &&
    d.getUTCDate() >= 15 && d.getUTCDate() <= 21;
}
export function csvMaturity(date) {
  const year=Number(date.slice(0,4));
  const imms=[];
  for (let y=year; y<=year+1; y++) for (const m of [2,5,8,11]) {
    const first=new Date(Date.UTC(y,m,1));
    const day=1+(3-first.getUTCDay()+7)%7+14;
    imms.push(new Date(Date.UTC(y,m,day)).toISOString().slice(0,10));
  }
  const index=imms.findIndex(d=>d>date), start=imms[index], end=imms[index+1];
  // CSV omits the IMM fields. Do not invent a holiday calendar for the two-business-day roll.
  // Conservatively withhold dates in the seven calendar days before the next IMM.
  if (!end || (Date.parse(start)-Date.parse(date))/DAY<=7)
    return {imm_start:null,imm_end:null,maturity_source:'unverified'};
  return {imm_start:start,imm_end:end,maturity_source:'methodology'};
}
export function parseCmeCsv(text, now = new Date()) {
  const today=isoDay(now), rows=[], seen=new Set();
  for (const line of text.replace(/^\uFEFF/,'').split(/\r?\n/)) {
    if (!line.trim()) continue;
    // Observed official format: YYYY-MM-DD,XEURBI,value (no header, leading blank line).
    const fields=line.split(',').map(x=>x.trim().replace(/^"(.*)"$/,'$1'));
    if (rows.length===0 && /^(date|business_?date|businessDt)$/i.test(fields[0])) continue;
    if (fields.length!==3 || !dateOK(fields[0]) || fields[0]>today || fields[1]!=='XEURBI')
      throw new CmeError('INVALID_CSV_SCHEMA');
    if (seen.has(fields[0])) throw new CmeError('DUPLICATE_SOURCE_DATE');
    seen.add(fields[0]);
    let value=null;
    if (!['','NA','N/A','null','.'].includes(fields[2])) {
      if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(fields[2])) throw new CmeError('INVALID_BASIS_VALUE');
      value=Number(fields[2]);
      if (!Number.isFinite(value) || Math.abs(value)>=10000) throw new CmeError('INVALID_BASIS_VALUE');
    }
    rows.push({date:fields[0],basis_bp:value,...csvMaturity(fields[0]),source_kind:'public_csv'});
  }
  if (!rows.length || rows.length>20000) throw new CmeError('INVALID_RESPONSE');
  return rows.sort((a,b)=>a.date.localeCompare(b.date));
}
export function parseCmePage(body, now = new Date()) {
  if (!body || !Array.isArray(body.payload) || !body.metadata) throw new CmeError('INVALID_RESPONSE');
  const {pageNumber, totalPages, totalElements} = body.metadata;
  if (![pageNumber,totalPages,totalElements].every(Number.isInteger) || pageNumber < 1 ||
      totalPages < 1 || totalPages > MAX_PAGES || pageNumber > totalPages || totalElements < 1 ||
      body.payload.length > 2000) throw new CmeError('INVALID_PAGINATION');
  const today = isoDay(now);
  const rows = body.payload.map(row => {
    if (row?.instrument?.productCode !== 'XEURBI') throw new CmeError('WRONG_PRODUCT');
    const date = sourceDate(row.businessDt), start = sourceDate(row.immStartDt), end = sourceDate(row.immEndDt);
    if (date > today || date >= start || start >= end || !immDateOK(start) || !immDateOK(end) ||
        (Date.parse(end)-Date.parse(start))/DAY < 80 || (Date.parse(end)-Date.parse(start))/DAY > 100)
      throw new CmeError('INVALID_REFERENCE_PERIOD');
    if (row.indexValue !== null && (typeof row.indexValue !== 'number' || !Number.isFinite(row.indexValue) ||
        Math.abs(row.indexValue) >= 10000)) throw new CmeError('INVALID_BASIS_VALUE');
    return {date, basis_bp:row.indexValue, imm_start:start, imm_end:end};
  });
  return {rows, pageNumber, totalPages, totalElements};
}
async function checkedFetch(fetcher, url, options = {}) {
  let r;
  // workerd supports manual/follow redirects. Treat all 3xx as a source error.
  try { r = await fetcher(url, {...options, redirect:'manual', signal:AbortSignal.timeout(15000)}); }
  catch { throw new CmeError('NETWORK_ERROR'); }
  if (!r.ok) throw new CmeError(r.status === 401 ? 'AUTH_REQUIRED' : r.status === 403 ?
    (String(url)===CME_CSV?'PUBLIC_SOURCE_BLOCKED':'ENTITLEMENT_REQUIRED') :
    r.status === 429 ? 'RATE_LIMITED' : 'SOURCE_UNAVAILABLE');
  return r;
}
async function safeJson(response) {
  let text;
  try {text=await response.text();} catch {throw new CmeError('NETWORK_ERROR');}
  if (text.length > 2_000_000) throw new CmeError('RESPONSE_TOO_LARGE');
  try { return JSON.parse(text); } catch { throw new CmeError('INVALID_RESPONSE'); }
}
export async function fetchCmeHistory(env, {fetcher = fetch, now = new Date()} = {}) {
  if (!hasCmeCredentials(env)) throw new CmeError('NOT_CONFIGURED');
  const bytes = new TextEncoder().encode(`${env.CME_API_ID}:${env.CME_API_PASSWORD}`);
  const basic = btoa(String.fromCharCode(...bytes));
  const auth = await safeJson(await checkedFetch(fetcher, CME_TOKEN, {method:'POST', headers:{
    'Content-Type':'application/x-www-form-urlencoded', 'Authorization':`Basic ${basic}`
  }, body:'grant_type=client_credentials'}));
  if (typeof auth.access_token !== 'string' || !auth.access_token ||
      /[\r\n]/.test(auth.access_token)) throw new CmeError('AUTH_REQUIRED');
  const headers = {
    'Authorization':`Bearer ${auth.access_token}`, 'Accept':'application/json',
    'CME-Application-Name':'us-funding-dashboard', 'CME-Application-Vendor':'ParkHanbum',
    'CME-Application-Version':'0.3.2', 'User-Agent':'us-funding-dashboard/0.3.2'
  };
  const byDate = new Map();
  let totalPages = 1, totalElements = null;
  for (let page = 1; page <= totalPages; page++) {
    const url = new URL(CME_API);
    url.search = new URLSearchParams({productCodes:'XEURBI', pageSize:'1000', pageNumber:String(page)});
    const parsed = parseCmePage(await safeJson(await checkedFetch(fetcher, url.href, {headers})), now);
    if (parsed.pageNumber !== page || (page > 1 && (parsed.totalPages !== totalPages ||
        parsed.totalElements !== totalElements))) throw new CmeError('INCONSISTENT_PAGINATION');
    totalPages = parsed.totalPages; totalElements = parsed.totalElements;
    for (const row of parsed.rows) {
      if (byDate.has(row.date)) throw new CmeError('DUPLICATE_SOURCE_DATE');
      byDate.set(row.date,row);
    }
  }
  if (byDate.size !== totalElements) throw new CmeError('INCOMPLETE_HISTORY');
  return [...byDate.values()].sort((a,b)=>a.date.localeCompare(b.date));
}
export async function fetchCmeData(env, options = {}) {
  let apiError=null;
  if (hasCmeCredentials(env)) {
    try {
      const rows=await fetchCmeHistory(env,options);
      return {rows:rows.map(r=>({...r,maturity_source:'api',source_kind:'api'})),source_kind:'api',api_error:null};
    } catch (e) {apiError=e instanceof CmeError?e.code:'NETWORK_ERROR';}
  }
  const response=await checkedFetch(options.fetcher || fetch,CME_CSV,{headers:{
    'Accept':'text/csv','User-Agent':'us-funding-dashboard/0.3.2'
  }});
  let text;
  try {text=await response.text();} catch {throw new CmeError('NETWORK_ERROR');}
  if (text.length>2_000_000) throw new CmeError('RESPONSE_TOO_LARGE');
  return {rows:parseCmeCsv(text,options.now),source_kind:'public_csv',api_error:apiError};
}
const hasPeriod = r => Boolean(r?.imm_start && r?.imm_end);
const samePeriod = (a,b) => hasPeriod(a) && hasPeriod(b) && a.imm_start === b.imm_start && a.imm_end === b.imm_end;
const yearEnd = row => hasPeriod(row) ? row.imm_start.slice(0,4) !== row.imm_end.slice(0,4) : null;
export function calculateBasis(rows, {asOf = '9999-12-31'} = {}) {
  // Keep explicit null publications in the five-day window; never compress gaps to zero.
  const sorted = rows.filter(r=>r.date <= asOf).slice().sort((a,b)=>a.date.localeCompare(b.date));
  const latest = sorted.at(-1) || null;
  const priorFive = sorted.at(-6) || null, fiveWindow = sorted.slice(-6);
  let changeReason = 'INSUFFICIENT_HISTORY', change = null;
  if (priorFive) {
    if (fiveWindow.some(r=>!hasPeriod(r))) changeReason = 'MATURITY_UNVERIFIED';
    else if (fiveWindow.some(r=>!samePeriod(r,latest))) changeReason = 'CONTRACT_ROLL';
    else if (fiveWindow.some(r=>r.basis_bp == null)) changeReason = 'MISSING_VALUE';
    else { change = Number((latest.basis_bp-priorFive.basis_bp).toFixed(2)); changeReason = null; }
  }
  const history = sorted.slice(0,-1).filter(r=>r.basis_bp != null).slice(-WINDOW);
  let percentile = null;
  if (latest?.basis_bp != null && history.length >= MIN_HISTORY) {
    const p = -latest.basis_bp;
    const less = history.filter(r=>-r.basis_bp < p).length;
    const equal = history.filter(r=>-r.basis_bp === p).length;
    percentile = Number((100*(less+0.5*equal)/history.length).toFixed(1));
  }
  const isRoll=(r,previous)=>hasPeriod(r) && hasPeriod(previous) && !samePeriod(previous,r);
  const rolls = sorted.filter((r,i)=>i > 0 && isRoll(r,sorted[i-1])).map(r=>r.date);
  return {
    latest:latest && {...latest, crosses_year_end:yearEnd(latest),
      tenor_days:hasPeriod(latest)?Math.round((Date.parse(latest.imm_end)-Date.parse(latest.imm_start))/DAY):null,
      days_to_start:hasPeriod(latest)?Math.round((Date.parse(latest.imm_start)-Date.parse(latest.date))/DAY):null},
    change_5d:{basis_bp:change, from_date:priorFive?.date || null, to_date:latest?.date || null,
      reason:changeReason, pressure_direction:change == null ? null : change < 0 ? 'UP' : change > 0 ? 'DOWN' : 'UNCHANGED'},
    pressure_percentile:{value:percentile, count:history.length, target_count:WINDOW,
      minimum_count:MIN_HISTORY, from_date:history[0]?.date || null, to_date:history.at(-1)?.date || null,
      definition:'midrank(-basis_bp), previous 252 valid publications, excluding current date',
      seasonally_adjusted:false},
    last_roll:rolls.at(-1) || null,
    history:sorted.slice(-253).map((r,i,a)=>({...r, crosses_year_end:yearEnd(r),
      roll:i > 0 && isRoll(r,a[i-1])}))
  };
}
export async function collectCmeBasis(env, options = {}) {
  const now = options.now || new Date(), attempted = now.toISOString();
  try {
    await env.DB.prepare('SELECT product FROM xccy_collection_state WHERE product=?').bind('XEURBI').first();
  } catch (e) {
    if (String(e).includes('no such table')) return {state:'MIGRATION_REQUIRED',stored:0};
    return {state:'STORAGE_ERROR',stored:0};
  }
  try {
    if (options.data?.state && options.data.state!=='READY') throw new CmeError(options.data.state);
    const {rows,source_kind,api_error} = options.data || await fetchCmeData(env, options);
    const previous=await env.DB.prepare('SELECT MAX(business_date) AS date FROM xccy_observations').first();
    if (previous?.date && rows.at(-1).date<previous.date) throw new CmeError('SOURCE_REGRESSION');
    const statements = [];
    // 16 rows × 6 bindings stays within D1's 100-parameter statement limit.
    for (let i=0; i<rows.length; i+=16) {
      const chunk=rows.slice(i,i+16);
      statements.push(env.DB.prepare(`INSERT INTO xccy_observations(business_date,basis_bp,imm_start,imm_end,maturity_source,source_kind)
        VALUES ${chunk.map(()=>'(?,?,?,?,?,?)').join(',')}
        ON CONFLICT(business_date) DO UPDATE SET basis_bp=excluded.basis_bp,
        imm_start=CASE WHEN excluded.maturity_source!='api' AND xccy_observations.maturity_source='api'
          THEN xccy_observations.imm_start ELSE excluded.imm_start END,
        imm_end=CASE WHEN excluded.maturity_source!='api' AND xccy_observations.maturity_source='api'
          THEN xccy_observations.imm_end ELSE excluded.imm_end END,
        maturity_source=CASE WHEN excluded.maturity_source!='api' AND xccy_observations.maturity_source='api'
          THEN 'api' ELSE excluded.maturity_source END,
        source_kind=excluded.source_kind,fetched_at=datetime('now')`)
        .bind(...chunk.flatMap(r=>[r.date,r.basis_bp,r.imm_start,r.imm_end,r.maturity_source,r.source_kind])));
    }
    statements.push(env.DB.prepare(`INSERT INTO xccy_collection_state(product,state,last_attempt_at,last_success_at,observations,source_kind,api_error)
      VALUES('XEURBI','READY',?,?,?,?,?) ON CONFLICT(product) DO UPDATE SET
      state='READY',last_attempt_at=excluded.last_attempt_at,last_success_at=excluded.last_success_at,
      observations=excluded.observations,source_kind=excluded.source_kind,api_error=excluded.api_error`)
      .bind(attempted,attempted,rows.length,source_kind,api_error));
    await env.DB.batch(statements);
    return {state:'READY', stored:rows.length};
  } catch (e) {
    // Neither upstream error bodies nor OAuth credentials are persisted or exposed.
    const state = e instanceof CmeError ? e.code : 'STORAGE_ERROR';
    try {
      await env.DB.prepare(`INSERT INTO xccy_collection_state(product,state,last_attempt_at)
        VALUES('XEURBI',?,?) ON CONFLICT(product) DO UPDATE SET
        state=excluded.state,last_attempt_at=excluded.last_attempt_at`).bind(state,attempted).run();
    } catch { return {state:'STORAGE_ERROR',stored:0}; }
    return {state,stored:0};
  }
}
export async function buildBasisReport(env, now = new Date()) {
  let rows = [], stored = null, storageReady = true;
  try {
    const data = await env.DB.prepare(`SELECT business_date AS date,basis_bp,imm_start,imm_end,maturity_source,source_kind
      FROM xccy_observations WHERE business_date <= ? ORDER BY business_date DESC LIMIT 600`)
      .bind(isoDay(now)).all();
    rows = data.results || [];
    stored = await env.DB.prepare('SELECT * FROM xccy_collection_state WHERE product=?').bind('XEURBI').first();
  } catch (e) {
    if (!String(e).includes('no such table')) throw e;
    storageReady = false;
  }
  const metrics = calculateBasis(rows, {asOf:isoDay(now)});
  const age = stored?.last_success_at ? (now-Date.parse(stored.last_success_at))/3600000 : null;
  const dateAge = metrics.latest ? (Date.parse(isoDay(now))-Date.parse(metrics.latest.date))/DAY : null;
  const stale = Boolean(metrics.latest && (age == null || age > 36 || dateAge > 7));
  return {product:'XEURBI', source:stored?.source_kind==='api'?'CME Cross Currency API':'CME historical CSV',
    source_url:CME_SOURCE, unit:'bp',
    quote_leg:'EUR', maturity_type:'forward_starting_IMM_3M', ...metrics,
    status:{state:!storageReady ? 'MIGRATION_REQUIRED' : stored?.state || 'WAITING_FIRST_RUN',
      configured:true, api_source_active:stored?.source_kind==='api', storage_ready:storageReady, stale,
      source_kind:stored?.source_kind || 'public_csv',api_error:stored?.api_error || null,
      last_attempt_at:stored?.last_attempt_at || null, last_success_at:stored?.last_success_at || null,
      publication_age_calendar_days:dateAge},
    methods:{five_day:'Five previous source publication dates; no comparison across an IMM roll or null value.',
      percentile:'Pressure = −EUR-leg basis. Midrank against up to 252 prior valid publications; at least 20 required.',
      csv_maturity:'Rule-derived next IMM quarter; dates withheld in the seven calendar days before IMM because CSV has no contract metadata or holiday calendar.',
      caveat:'Not seasonally adjusted. IMM horizon and year-end composition change. A repeated value does not establish whether inputs were refreshed.'},
    server_time:now.toISOString()};
}
export async function handleXccy(request, env) {
  const path = new URL(request.url).pathname;
  if (!path.startsWith('/api/xccy')) return null;
  if (path==='/api/xccy/ingest') {
    if (request.method!=='POST') return reply({error:'method_not_allowed'},405);
    if (!(await authorized(request,env))) return reply({error:'unauthorized'},401);
    if (Number(request.headers.get('content-length'))>1_500_000) return reply({error:'payload_too_large'},413);
    let data;
    try {
      const text=await request.text();
      if (new TextEncoder().encode(text).length>1_500_000) return reply({error:'payload_too_large'},413);
      data=validateIngest(JSON.parse(text));
    } catch {return reply({error:'invalid_xccy_payload'},400);}
    const result=await collectCmeBasis(env,{data});
    const status=['MIGRATION_REQUIRED','STORAGE_ERROR'].includes(result.state)?503:
      result.state==='SOURCE_REGRESSION'?409:200;
    return reply(result,status);
  }
  if (path !== '/api/xccy/eurusd') return reply({error:'not_found'},404);
  if (request.method !== 'GET') return reply({error:'method_not_allowed'},405);
  try { return reply(await buildBasisReport(env)); }
  catch { return reply({error:'xccy_storage_unavailable'},503); }
}
const SOURCE_ERRORS=new Set(['NOT_CONFIGURED','AUTH_REQUIRED','ENTITLEMENT_REQUIRED','PUBLIC_SOURCE_BLOCKED',
  'RATE_LIMITED','SOURCE_UNAVAILABLE','NETWORK_ERROR','INVALID_RESPONSE','INVALID_CSV_SCHEMA',
  'INVALID_PAGINATION','INVALID_SOURCE_DATE','INVALID_REFERENCE_PERIOD','INVALID_BASIS_VALUE',
  'WRONG_PRODUCT','INCONSISTENT_PAGINATION','DUPLICATE_SOURCE_DATE','INCOMPLETE_HISTORY','RESPONSE_TOO_LARGE']);
async function authorized(request,env) {
  if (!env.TREASURY_INGEST_TOKEN) return false;
  const value=request.headers.get('authorization') || '';
  if (value.length>1024) return false;
  const bytes=new TextEncoder();
  const hashes=await Promise.all([value,'Bearer '+env.TREASURY_INGEST_TOKEN]
    .map(v=>crypto.subtle.digest('SHA-256',bytes.encode(v))));
  const a=new Uint8Array(hashes[0]),b=new Uint8Array(hashes[1]);
  let difference=0;for (let i=0;i<a.length;i++) difference|=a[i]^b[i];
  return difference===0;
}
function validateIngest(body) {
  if (body?.product!=='XEURBI') throw new CmeError('WRONG_PRODUCT');
  if (SOURCE_ERRORS.has(body.state)) {
    if (body.rows?.length) throw new CmeError('INVALID_RESPONSE');
    return {state:body.state};
  }
  if (body.state!=='READY' || !['api','public_csv'].includes(body.source_kind) ||
      !Array.isArray(body.rows) || !body.rows.length || body.rows.length>10000)
    throw new CmeError('INVALID_RESPONSE');
  if (body.api_error!=null && !SOURCE_ERRORS.has(body.api_error)) throw new CmeError('INVALID_RESPONSE');
  for (const r of body.rows) {
    if (!dateOK(r?.date) || !(r.basis_bp===null ||
        (typeof r.basis_bp==='number' && Number.isFinite(r.basis_bp)))) throw new CmeError('INVALID_RESPONSE');
  }
  let rows;
  if (body.source_kind==='public_csv') {
    // Derive CSV maturity on the server; do not trust caller-supplied contract fields.
    rows=parseCmeCsv(body.rows.map(r=>`${r.date},XEURBI,${r.basis_bp===null?'':r.basis_bp}`).join('\n'));
  } else {
    rows=[];
    for(let i=0;i<body.rows.length;i+=2000) {
      const chunk=body.rows.slice(i,i+2000);
      rows.push(...parseCmePage({payload:chunk.map(r=>({businessDt:r.date,indexValue:r.basis_bp,
        immStartDt:r.imm_start,immEndDt:r.imm_end,instrument:{productCode:'XEURBI'}})),
        metadata:{pageNumber:1,totalPages:1,totalElements:chunk.length}}).rows
        .map(r=>({...r,maturity_source:'api',source_kind:'api'})));
    }
    if (new Set(rows.map(r=>r.date)).size!==rows.length) throw new CmeError('DUPLICATE_SOURCE_DATE');
    rows.sort((a,b)=>a.date.localeCompare(b.date));
  }
  return {state:'READY',rows,source_kind:body.source_kind,api_error:body.api_error || null};
}
