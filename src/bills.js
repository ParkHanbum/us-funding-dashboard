// Offering sizes are grouped by auction date, independently of settlement cash flows.
export const BILL_SERIES = [
  ['4W', '4주', '#d4f4ef'], ['6W', '6주', '#a9e6dd'],
  ['8W', '8주', '#76d2c5'], ['13W', '13주', '#46b9aa'],
  ['17W', '17주', '#2b9e90'], ['26W', '26주', '#207d73'],
  ['52W', '52주', '#185f59'], ['CMB', 'Cash management', '#f1f5f9'],
  ['OTHER', '미분류', '#8899b1']
].map(([key, label, color]) => ({key, label, color}));

const RUN_KIND = 'treasury-bill-history';
const SOURCE = 'https://www.treasurydirect.gov/TA_WS/securities/search';
const DAY = 86400000;
const finite = v => v == null || String(v).trim() === '' || !Number.isFinite(Number(v)) ? null : Number(v);
const rawOf = row => {try {return JSON.parse(row.raw_json || '{}');} catch {return {};}};
const iso = d => d.toISOString().slice(0, 10);
const shift = (date, days) => iso(new Date(Date.parse(date + 'T00:00:00Z') + days * DAY));
const rounded = n => n == null ? null : Math.round(n * 1e6) / 1e6;
export function validDate(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(value + 'T00:00:00Z')) && iso(new Date(value + 'T00:00:00Z')) === value;
}
export function newYorkDate() {
  return new Intl.DateTimeFormat('en-CA', {timeZone:'America/New_York',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
}
export function monday(date) {
  const day = new Date(date + 'T00:00:00Z').getUTCDay();
  return shift(date, -((day + 6) % 7));
}
export function billCategory(row) {
  const raw = rawOf(row);
  const flag = raw.cash_management_bill ?? raw.cashManagementBill ?? raw.cash_management_bill_cmb;
  if (flag === true || /^(yes|true|1)$/i.test(String(flag))) return 'CMB';
  if (/cash\s*management|\bCMB\b/i.test(String(row.security_type || '') + ' ' + String(raw.securityDescription || raw.type || ''))) return 'CMB';
  const term = String(row.security_term || '').trim().match(/^(4|6|8|13|17|26|52)[\s-]*weeks?$/i);
  // Old records omitted the CMB flag. Do not guess whether a standard-tenor CMB was regular issuance.
  const regular = flag === false || /^(no|false|0)$/i.test(String(flag));
  return term && regular ? term[1] + 'W' : 'OTHER';
}
function mergeCoverage(ranges) {
  const sorted = ranges.filter(r => validDate(r.from) && validDate(r.through) && r.from <= r.through)
    .sort((a,b) => a.from.localeCompare(b.from));
  const result = [];
  for (const range of sorted) {
    const last = result.at(-1);
    if (last && range.from <= shift(last.through, 1)) last.through = range.through > last.through ? range.through : last.through;
    else result.push({from:range.from, through:range.through});
  }
  return result;
}
const covers = (ranges, from, through) => ranges.some(r => r.from <= from && r.through >= through);

export function aggregateBills(rows, coverage, {weeks=26, asOf=newYorkDate()} = {}) {
  const current = monday(asOf), from = shift(current, -7 * (weeks - 1));
  const through = shift(current, 13), ranges = mergeCoverage(coverage);
  const buckets = new Map();
  for (let date=from; date<=through; date=shift(date, 7)) {
    buckets.set(date, {week_start:date,week_end:shift(date,6),rows:[],series:BILL_SERIES.map(s => ({...s,confirmed_bn:0,announced_bn:0,count:0,missing:0}))});
  }
  // The database key is CUSIP + auction date: a reopening on another date is a new auction.
  const seen = new Set();
  for (const row of rows) {
    if (!/^(bill|cmb|cash management bill)$/i.test(row.security_type || '') || !validDate(row.auction_date)) continue;
    const key = row.cusip + '/' + row.auction_date;
    if (seen.has(key)) continue;
    seen.add(key);
    const week = buckets.get(monday(row.auction_date));
    if (!week) continue;
    const category = billCategory(row), amount = finite(row.offering_amt);
    const series = week.series.find(s => s.key === category);
    const confirmed = row.status === 'actual' && row.auction_date <= asOf;
    series.count++;
    if (amount == null || amount < 0) series.missing++;
    else series[confirmed ? 'confirmed_bn' : 'announced_bn'] += amount;
    week.rows.push({cusip:row.cusip,auction_date:row.auction_date,issue_date:row.issue_date,
      security_term:row.security_term,category,offering_bn:amount != null && amount >= 0 ? amount : null,
      status:confirmed ? 'confirmed' : 'announced'});
  }
  const output = [...buckets.values()].map(week => {
    const archived = covers(ranges,week.week_start,week.week_end);
    const closed = week.week_end <= asOf;
    const missing = week.series.reduce((n,s) => n+s.missing,0);
    const unclassified = week.series.find(s => s.key === 'OTHER').count;
    let known = null;
    for (const s of week.series) {
      if (s.count > s.missing) known = (known ?? 0) + s.confirmed_bn + s.announced_bn;
      for (const [field,status] of [['confirmed_bn','confirmed'],['announced_bn','announced']]) {
        const group=week.rows.filter(r=>r.category===s.key && r.status===status);
        const available=group.filter(r=>r.offering_bn!=null);
        s[field]=available.length ? rounded(available.reduce((n,r)=>n+r.offering_bn,0)) : !group.length && archived ? 0 : null;
      }
      s.amount_bn = s.missing ? null : s.count || archived ? rounded((s.confirmed_bn ?? 0) + (s.announced_bn ?? 0)) : null;
    }
    if (!week.rows.length && archived) known = 0;
    const status = closed && archived && !missing && !unclassified ? 'complete'
      : week.week_start > asOf ? (week.rows.length ? 'announced' : 'unannounced')
      : !closed && week.week_start === current ? 'in_progress' : week.rows.length ? 'partial' : 'missing';
    return {...week,status,archive_verified:archived,missing_amount_count:missing,unclassified_count:unclassified,
      known_total_bn:rounded(known),total_bn:status === 'complete' ? rounded(known) : null,
      confirmed_bn:sumKnownStatus(week.rows,'confirmed',archived),
      announced_bn:sumKnownStatus(week.rows,'announced',archived)};
  });
  const history = output.filter(w => w.week_start <= current);
  const latest = history.filter(w => w.status === 'complete').at(-1) || null;
  const previous = latest && history.find(w => w.week_start === shift(latest.week_start,-7) && w.status === 'complete');
  const allComplete = history.every(w => w.status === 'complete');
  const knownWeeks = history.filter(w => w.known_total_bn != null);
  return {as_of:asOf,from,through,unit:'USD bn',date_basis:'auction_date',amount_basis:'announced_offering',
    series:BILL_SERIES,weeks:output,coverage:ranges,
    summary:{latest_complete_week:latest?.week_start || null,latest_complete_bn:latest?.total_bn ?? null,
      previous_week_change_bn:previous ? rounded(latest.total_bn-previous.total_bn) : null,
      period_total_bn:allComplete ? rounded(history.reduce((n,w) => n+w.total_bn,0)) : null,
      known_period_bn:knownWeeks.length ? rounded(knownWeeks.reduce((n,w) => n+w.known_total_bn,0)) : null,
      complete_weeks:history.filter(w => w.status === 'complete').length,requested_weeks:weeks},
    method:{week:'Monday–Sunday; U.S. Treasury auction dates.',
      amount:'Announced offering face amount, not total accepted, net issuance or settlement cash. SOMA add-ons are not added.',
      completeness:'A full week requires a verified historical search covering the entire week. Missing records and amounts are not filled with zero.',
      planned:'Dashed segments show only announced auctions; unannounced amounts are not estimated.',source:SOURCE}};
}

function sumKnownStatus(rows,status,archived) {
  const group=rows.filter(r=>r.status===status), available=group.filter(r=>r.offering_bn!=null);
  return available.length ? rounded(available.reduce((n,r)=>n+r.offering_bn,0)) : !group.length && archived ? 0 : null;
}

export async function buildWeeklyBills(db, options={}) {
  const weeks=options.weeks || 26, asOf=options.asOf || newYorkDate();
  const from=shift(monday(asOf), -7*(weeks-1)), through=shift(monday(asOf),13);
  const [auctions, runs] = await Promise.all([
    db.prepare(`SELECT cusip,security_type,security_term,auction_date,issue_date,offering_amt,status,raw_json,fetched_at
      FROM auctions WHERE auction_date>=? AND auction_date<=? ORDER BY auction_date,cusip`).bind(from,through).all(),
    db.prepare("SELECT message,finished_at FROM collection_runs WHERE ok=1 AND message LIKE ? ORDER BY id DESC LIMIT 4096")
      .bind('{"kind":"'+RUN_KIND+'",%').all()
  ]);
  const coverage=[];
  for (const run of runs.results || []) {try {const r=JSON.parse(run.message);if(r.kind === RUN_KIND) coverage.push(r);} catch {}}
  const data=aggregateBills(auctions.results || [],coverage,{weeks,asOf});
  const received=(auctions.results || []).map(r => r.fetched_at).filter(Boolean).sort().at(-1) || null;
  return {...data,last_received_at:received,coverage_checked_at:runs.results?.[0]?.finished_at || null};
}

export async function recordBillCoverage(db, manifest) {
  const fail = (error,status=422) => ({status,body:{error}});
  if (!manifest || manifest.source !== SOURCE || !validDate(manifest.from) || !validDate(manifest.through) ||
      manifest.from > manifest.through || manifest.through > newYorkDate() ||
      (Date.parse(manifest.through)-Date.parse(manifest.from))/DAY > 400 || !Array.isArray(manifest.auctions) || manifest.auctions.length > 1500)
    return fail('invalid_bill_history_manifest');
  const expected=new Map();
  for (const row of manifest.auctions) {
    if (!/^[A-Z0-9]{9}$/.test(row.cusip || '') || !validDate(row.auction_date) ||
        row.auction_date < manifest.from || row.auction_date > manifest.through ||
        finite(row.offering_amt) == null || finite(row.offering_amt) < 0 || typeof row.cash_management_bill !== 'boolean' ||
        !row.security_term || !['actual','tentative'].includes(row.status)) return fail('invalid_bill_history_record');
    const key=row.cusip+'/'+row.auction_date;
    if (expected.has(key)) return fail('duplicate_bill_history_record');
    expected.set(key,row);
  }
  const stored=await db.prepare(`SELECT cusip,auction_date,security_type,security_term,offering_amt,status,raw_json
    FROM auctions WHERE auction_date>=? AND auction_date<=? AND lower(security_type) IN ('bill','cmb','cash management bill')`)
    .bind(manifest.from,manifest.through).all();
  if ((stored.results || []).length !== expected.size) return fail('bill_history_count_mismatch',409);
  for (const row of stored.results || []) {
    const wanted=expected.get(row.cusip+'/'+row.auction_date), value=finite(row.offering_amt), raw=rawOf(row);
    if (!wanted || value == null || Math.abs(value-wanted.offering_amt/1e9)>1e-8 ||
        row.security_term !== wanted.security_term || raw.cash_management_bill !== wanted.cash_management_bill ||
        (wanted.status === 'actual' && row.status !== 'actual')) return fail('bill_history_data_mismatch',409);
  }
  const message=JSON.stringify({kind:RUN_KIND,from:manifest.from,through:manifest.through,
    count:expected.size,source:SOURCE});
  // One receipt per covered interval; repeated hourly collection does not create duplicate history.
  const existing=await db.prepare('SELECT id FROM collection_runs WHERE ok=1 AND message=? LIMIT 1').bind(message).first();
  if (existing) await db.prepare("UPDATE collection_runs SET finished_at=datetime('now') WHERE id=?").bind(existing.id).run();
  else await db.prepare("INSERT INTO collection_runs(started_at,finished_at,ok,message) VALUES(datetime('now'),datetime('now'),1,?)").bind(message).run();
  return {status:200,body:{ok:true,bill_history_verified:true,from:manifest.from,through:manifest.through,count:expected.size}};
}

export async function handleWeeklyBills(request, env) {
  const url=new URL(request.url);
  if (url.pathname !== '/api/treasury-bills') return null;
  if (request.method !== 'GET') return new Response(JSON.stringify({error:'method_not_allowed'}),{status:405,headers:{'Content-Type':'application/json','Allow':'GET'}});
  const requested=url.searchParams.get('weeks') ?? '26';
  if (!/^(13|26|52)$/.test(requested)) return new Response(JSON.stringify({error:'weeks_must_be_13_26_or_52'}),{status:400,headers:{'Content-Type':'application/json'}});
  return new Response(JSON.stringify(await buildWeeklyBills(env.DB,{weeks:Number(requested)})),{headers:{'Content-Type':'application/json','Cache-Control':'no-store'}});
}
