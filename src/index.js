import { handleSox } from './sox.js';
import { handleXccy } from './xccy.js';
import { handleWeeklyBills, recordBillCoverage } from './bills.js';

const NYFED_RATES = "https://markets.newyorkfed.org/api/rates/all/latest.json";
const NYFED_RRP = "https://markets.newyorkfed.org/api/rp/reverserepo/all/results/last/10.json";
const NYFED_SRF = "https://markets.newyorkfed.org/api/rp/repo/all/results/last/20.json";
const TREASURY_AUCTIONED =
  "https://www.treasurydirect.gov/TA_WS/securities/auctioned?format=json&day=7";
const TREASURY_ANNOUNCED =
  "https://www.treasurydirect.gov/TA_WS/securities/announced?format=json&pagesize=100";
const FED_TGA_PREVIEW =
  "https://www.federalreserve.gov/datadownload/Preview.aspx?pi=5&preview=H41%2FH41%2FRESPPLLDT_N.WW&rel=H41";
const FED_RESERVES_PREVIEW =
  "https://www.federalreserve.gov/datadownload/Preview.aspx?pi=5&preview=H41%2FH41%2FRESH4R_N.WW&rel=H41";
const FED_IORB_TABLE =
  "https://www.federalreserve.gov/datadownload/DownloadTable.aspx?filetype=csv&label=include&layout=seriescolumn&rel=PRATES&series=c27939ee810cb2e929a920a6bd77d9f6&type=package";

export default {
  async fetch(request, env) {
    const bills = await handleWeeklyBills(request, env);
    if (bills) return bills;
    const xccy = await handleXccy(request, env);
    if (xccy) return xccy;
    const __sox = await handleSox(request, env);
    if (__sox) return __sox;

    const url = new URL(request.url);

    if (url.pathname === "/api/health")
      return json({ ok: true, now: new Date().toISOString() });

    if (url.pathname === "/api/summary")
      return json(await buildSummary(env.DB));

    if (url.pathname === "/api/settlements")
      return json(await buildSettlementCalendar(env.DB, 12));

    if (url.pathname === "/api/liquidity")
      return json(await buildLiquidityCalendar(env.DB, 5));

    if (url.pathname === "/api/debug/auctions") {
      const r = await env.DB.prepare(`
        SELECT cusip,security_type,security_term,auction_date,issue_date,maturity_date,
               offering_amt,total_accepted,status,fetched_at
        FROM auctions ORDER BY fetched_at DESC, auction_date DESC LIMIT 20
      `).all();
      return json({ count: r.results?.length || 0, rows: r.results || [] });
    }

    if (url.pathname === "/api/debug/runs") {
      const r = await env.DB.prepare(`
        SELECT id,started_at,finished_at,ok,message
        FROM collection_runs ORDER BY id DESC LIMIT 10
      `).all();
      return json({ rows: r.results || [] });
    }

    if (url.pathname === "/api/history") {
      const metric = url.searchParams.get("metric") || "SOFR";
      const limit = Math.min(Number(url.searchParams.get("limit") || 60), 500);
      const result = await env.DB.prepare(
        `SELECT metric, observed_at, value, unit
         FROM metrics WHERE metric=?
         ORDER BY observed_at DESC LIMIT ?`
      ).bind(metric, limit).all();
      return json({ metric, data: result.results.reverse() });
    }


    if (url.pathname === "/api/treasury-ingest" && request.method === "POST") {
      const auth = request.headers.get("authorization");
      if (!env.TREASURY_INGEST_TOKEN ||
          auth !== `Bearer ${env.TREASURY_INGEST_TOKEN}`) {
        return json({ error: "unauthorized" }, 401);
      }

      let body;
      try {
        body = await request.json();
      } catch {
        return json({ error: "invalid_json" }, 400);
      }

      const auctions = Array.isArray(body?.auctions) ? body.auctions : [];
      const couponSchedule = Array.isArray(body?.coupon_schedule)
        ? body.coupon_schedule : [];

      if (body?.bill_history) {
        if (auctions.length || couponSchedule.length) return json({error:'bill_history_requires_separate_receipt'},400);
        const result=await recordBillCoverage(env.DB,body.bill_history);
        return json(result.body,result.status);
      }

      if (!auctions.length && !couponSchedule.length) {
        return json({ error: "nothing_to_ingest" }, 400);
      }

      const auctionSql = `
        INSERT INTO auctions(
          cusip,security_type,security_term,auction_date,issue_date,maturity_date,
          offering_amt,total_accepted,soma_accepted,price_per_100,status,raw_json
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(cusip,auction_date) DO UPDATE SET
          security_type=excluded.security_type,
          security_term=excluded.security_term,
          issue_date=excluded.issue_date,
          maturity_date=excluded.maturity_date,
          offering_amt=COALESCE(excluded.offering_amt,auctions.offering_amt),
          total_accepted=COALESCE(excluded.total_accepted,auctions.total_accepted),
          soma_accepted=COALESCE(excluded.soma_accepted,auctions.soma_accepted),
          price_per_100=COALESCE(excluded.price_per_100,auctions.price_per_100),
          status=CASE WHEN excluded.status='actual' THEN 'actual' ELSE auctions.status END,
          fetched_at=datetime('now'),
          raw_json=excluded.raw_json
      `;

      const metricSql = `
        INSERT INTO metrics(source,metric,observed_at,value,unit,raw_json)
        VALUES(?,?,?,?,?,?)
        ON CONFLICT(metric,observed_at) DO UPDATE SET
          source=excluded.source,
          value=excluded.value,
          unit=excluded.unit,
          fetched_at=datetime('now'),
          raw_json=excluded.raw_json
      `;

      const statements = [];
      let skipped = 0;
      let auctionAccepted = 0;

      for (const row of auctions) {
        if (!row?.cusip || !row?.auction_date) {
          skipped++;
          continue;
        }

        const savedRow = { ...row };
        if (String(row.security_type).toLowerCase() === 'bill' && row.cash_management_bill == null) {
          // Older collectors omit this field. Preserve the verified classification
          // until the updated collector is present on the user's GitHub branch.
          const previous = await env.DB.prepare('SELECT raw_json FROM auctions WHERE cusip=? AND auction_date=?')
            .bind(row.cusip,row.auction_date).first();
          const flag = parseRaw(previous?.raw_json)?.cash_management_bill;
          if (typeof flag === 'boolean') savedRow.cash_management_bill = flag;
        }

        statements.push(
          env.DB.prepare(auctionSql).bind(
            row.cusip,
            row.security_type ?? null,
            row.security_term ?? null,
            row.auction_date,
            row.issue_date ?? null,
            row.maturity_date ?? null,
            usdToBn(row.offering_amt),
            usdToBn(row.total_accepted),
            usdToBn(row.soma_accepted),
            finiteOrNull(row.price_per_100),
            row.status === "actual" ? "actual" : "tentative",
            JSON.stringify(savedRow)
          )
        );
        auctionAccepted++;
      }

      let couponAccepted = 0;
      for (const row of couponSchedule) {
        const value = finiteOrNull(row?.coupon_payments_bn);
        const modeled = finiteOrNull(row?.modeled_securities_count);
        if (!row?.date || value == null || !Number.isInteger(modeled) || modeled <= 0) {
          skipped++;
          continue;
        }

        statements.push(
          env.DB.prepare(metricSql).bind(
            "TREASURY_GITHUB",
            "TREASURY_COUPON_PAYMENTS",
            row.date,
            value,
            "USD bn",
            JSON.stringify(row)
          )
        );
        couponAccepted++;
      }

      if (!statements.length)
        return json({error:'nothing_verified_to_ingest',skipped},422);
      await env.DB.batch(statements);

      return json({
        ok: true,
        accepted: auctionAccepted + couponAccepted,
        auctionAccepted,
        couponAccepted,
        skipped,
        source: body.source || "github-actions",
        batch: body.batch ?? null,
        collected_at: body.collected_at || null
      });
    }

    if (url.pathname === "/api/refresh" && request.method === "POST") {
      const auth = request.headers.get("authorization");
      if (!env.REFRESH_TOKEN || auth !== `Bearer ${env.REFRESH_TOKEN}`)
        return json({ error: "unauthorized" }, 401);
      return json(await collectAll(env));
    }

    return env.ASSETS.fetch(request);
  },

  async scheduled(_controller, env, ctx) {
    ctx.waitUntil(collectAll(env));
  }
};

async function collectAll(env) {
  const started = new Date().toISOString();
  const run = await env.DB.prepare(
    "INSERT INTO collection_runs(started_at, ok) VALUES (?,0)"
  ).bind(started).run();

  const tasks = [
    collectNyFedRates,
    collectRrp,
    collectSrf,
    collectFedOfficial
  ];

  let ok = true;
  const messages = [];
  for (const task of tasks) {
    try { messages.push(await task(env.DB)); }
    catch (e) {
      ok = false;
      messages.push(`${task.name}: ${e?.message || e}`);
    }
  }

  await env.DB.prepare(
    "UPDATE collection_runs SET finished_at=?,ok=?,message=? WHERE id=?"
  ).bind(new Date().toISOString(), ok ? 1 : 0, messages.join(" | "), run.meta.last_row_id).run();

  return { ok, messages };
}

async function collectNyFedRates(db) {
  const body = await fetchJson(NYFED_RATES);
  const wanted = new Set(["SOFR","EFFR","TGCR","BGCR"]);
  let count = 0;

  for (const r of body.refRates || []) {
    if (!wanted.has(r.type) || typeof r.percentRate !== "number") continue;
    await upsertMetric(db, "NYFED", r.type, r.effectiveDate, r.percentRate, "percent", r);

    if (r.type === "SOFR") {
      const extras = [
        ["percentPercentile25","SOFR_P25","percent"],
        ["percentPercentile75","SOFR_P75","percent"],
        ["percentPercentile99","SOFR_P99","percent"],
        ["volumeInBillions","SOFR_VOLUME","USD bn"]
      ];
      for (const [key, metric, unit] of extras)
        if (typeof r[key] === "number")
          await upsertMetric(db, "NYFED", metric, r.effectiveDate, r[key], unit, r);
    }
    count++;
  }
  return `NYFED_RATES:${count}`;
}

async function collectRrp(db) {
  const body = await fetchJson(NYFED_RRP);
  const ops = body?.repo?.operations || [];
  let count = 0;
  for (const op of ops) {
    if (op.auctionStatus !== "Results") continue;
    const valueBn = Number(op.totalAmtAccepted) / 1e9;
    if (!Number.isFinite(valueBn)) continue;
    await upsertMetric(db, "NYFED", "ON_RRP", op.operationDate, valueBn, "USD bn", op);
    if (Number.isFinite(Number(op.participatingCpty)))
      await upsertMetric(db, "NYFED", "ON_RRP_CPTY", op.operationDate, Number(op.participatingCpty), "count", op);
    count++;
  }
  return `ON_RRP:${count}`;
}

async function collectSrf(db) {
  const body = await fetchJson(NYFED_SRF);
  const ops = body?.repo?.operations || [];
  const byDate = new Map();

  for (const op of ops) {
    if (op.auctionStatus !== "Results") continue;
    const date = op.operationDate;
    const accepted = Number(op.totalAmtAccepted);
    if (!date || !Number.isFinite(accepted)) continue;
    byDate.set(date, (byDate.get(date) || 0) + accepted);
  }

  for (const [date, accepted] of byDate)
    await upsertMetric(db, "NYFED", "SRF_USAGE", date, accepted / 1e9, "USD bn", { summedFromOperations: true });

  return `SRF_DAYS:${byDate.size}`;
}


async function collectFedOfficial(db) {
  let count = 0;

  // IORB: Federal Reserve official policy-rates table.
  const iorbHtml = await fetchText(FED_IORB_TABLE);
  const iorbText = htmlToText(iorbHtml);
  const rowStart = iorbText.indexOf("RESBM_N.D");
  if (rowStart >= 0) {
    const row = iorbText.slice(rowStart, rowStart + 1400);
    const nums = [...row.matchAll(/\b(\d+\.\d+)\b/g)].map(m => Number(m[1]));
    const latest = nums.length ? nums[nums.length - 1] : null;
    if (Number.isFinite(latest)) {
      await upsertMetric(db, "FED", "IORB", isoDate(new Date()), latest, "percent", { source: FED_IORB_TABLE });
      count++;
    }
  }

  // Exact H.4.1 series, avoiding neighboring-row HTML parsing.
  const tga = await fetchFedPreviewObservation(FED_TGA_PREVIEW);
  if (tga) {
    await upsertMetric(db, "FED_H41", "TGA_H41", tga.date, tga.value / 1000, "USD bn", {
      series: "RESPPLLDT_N.WW",
      source: FED_TGA_PREVIEW
    });
    count++;
  }

  const reserves = await fetchFedPreviewObservation(FED_RESERVES_PREVIEW);
  if (reserves) {
    await upsertMetric(db, "FED_H41", "RESERVES", reserves.date, reserves.value / 1000, "USD bn", {
      series: "RESH4R_N.WW",
      source: FED_RESERVES_PREVIEW
    });
    count++;
  }

  return `FED_OFFICIAL:${count}`;
}

async function fetchFedPreviewObservation(url) {
  const html = await fetchText(url);
  const text = htmlToText(html);
  // Preview output contains: Unique ID | Time Period | Value, newest observation first.
  const m = text.match(/\b(20\d{2}-\d{2}-\d{2})\b\s+([0-9][0-9,]*)/);
  if (!m) throw new Error(`Unable to parse Fed preview ${url}`);
  return {
    date: m[1],
    value: Number(m[2].replaceAll(",", ""))
  };
}


async function collectTreasuryAuctions(db) {
  const recent = await fetchJson(TREASURY_AUCTIONED);
  const announced = await fetchJson(TREASURY_ANNOUNCED);
  let count = 0;

  for (const r of Array.isArray(recent) ? recent : []) {
    await upsertAuction(db, normalizeTreasuryDirect(r), "actual");
    count++;
  }
  for (const r of Array.isArray(announced) ? announced : []) {
    await upsertAuction(db, normalizeTreasuryDirect(r), "tentative");
    count++;
  }

  const sample = await db.prepare(`
    SELECT issue_date FROM auctions
    WHERE issue_date IS NOT NULL
    ORDER BY issue_date DESC LIMIT 1
  `).first();
  return `TREASURYDIRECT:${count}${sample?.issue_date ? ` latest_issue=${sample.issue_date}` : ""}`;
}

function normalizeTreasuryDirect(r) {
  return {
    cusip: r.cusip,
    security_type: r.securityType,
    security_term: r.securityTerm,
    auction_date: dateOnly(r.auctionDate),
    issue_date: dateOnly(r.issueDate),
    maturity_date: dateOnly(r.maturityDate),
    offering_amt: r.offeringAmount,
    total_accepted: r.totalAccepted,
    soma_accepted: r.somaAccepted,
    unadj_price: r.unadjustedPrice || r.pricePer100 || r.highPrice,
    adj_price: r.adjustedPrice,
    raw: r
  };
}

async function upsertAuction(db, r, status) {
  const cusip = clean(r.cusip || r.announced_cusip || r.announced_cusip_number);
  const auctionDate = clean(r.auction_date);
  if (!cusip || !auctionDate) return;

  const offering = moneyToBn(r.offering_amt);
  const accepted = moneyToBn(r.total_accepted);
  const soma = moneyToBn(r.soma_accepted);
  const px = firstNumber(r.unadj_price, r.adj_price, r.high_price, r.price_per100);

  // completed auction rows override tentative rows for the same CUSIP/date
  await db.prepare(`
    INSERT INTO auctions(
      cusip,security_type,security_term,auction_date,issue_date,maturity_date,
      offering_amt,total_accepted,soma_accepted,price_per_100,status,raw_json
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(cusip,auction_date) DO UPDATE SET
      security_type=excluded.security_type,
      security_term=excluded.security_term,
      issue_date=excluded.issue_date,
      maturity_date=excluded.maturity_date,
      offering_amt=COALESCE(excluded.offering_amt,auctions.offering_amt),
      total_accepted=COALESCE(excluded.total_accepted,auctions.total_accepted),
      soma_accepted=COALESCE(excluded.soma_accepted,auctions.soma_accepted),
      price_per_100=COALESCE(excluded.price_per_100,auctions.price_per_100),
      status=CASE WHEN excluded.status='actual' THEN 'actual' ELSE auctions.status END,
      fetched_at=datetime('now'),
      raw_json=excluded.raw_json
  `).bind(
    cusip, clean(r.security_type), clean(r.security_term), auctionDate,
    clean(r.issue_date), clean(r.maturity_date),
    offering, accepted, soma, px, status, JSON.stringify(r.raw ?? r)
  ).run();
}

async function buildSummary(db) {
  const names = [
    "SOFR","EFFR","TGCR","BGCR","SOFR_P99","SOFR_VOLUME",
    "IORB","TGA_H41","RESERVES","ON_RRP","ON_RRP_CPTY","SRF_USAGE"
  ];
  const pairs = await Promise.all(names.map(async n => [n, await latest(db, n)]));
  const m = Object.fromEntries(pairs);
  if (!m.TGA && m.TGA_H41) m.TGA = m.TGA_H41;

  const tgaRows = await recent(db, "TGA_H41", 12);
  const stale = [];
  if (m.SOFR && m.EFFR && m.SOFR.observed_at !== m.EFFR.observed_at)
    stale.push("SOFR/EFFR date mismatch");

  const sofrIorb = spreadBp(m.SOFR, m.IORB);
  const srfBn = m.SRF_USAGE?.value ?? 0;

  let classification = "NEUTRAL";
  if (sofrIorb !== null && sofrIorb <= -2 && srfBn < 1) classification = "EASING";
  if (sofrIorb !== null && sofrIorb >= 3) classification = "WORSENING";
  if (srfBn >= 1) classification = "WORSENING";

  return {
    generatedAt: new Date().toISOString(),
    classification,
    stale,
    metrics: m,
    spreadsBp: {
      sofrEffr: spreadBp(m.SOFR, m.EFFR),
      sofrIorb: spreadBp(m.SOFR, m.IORB),
      effrIorb: spreadBp(m.EFFR, m.IORB)
    },
    tgaChangesBn: {
      oneDay: diff(tgaRows,0,1),
      fiveBusinessDays: diff(tgaRows,0,5),
      weekOverWeek: diff(tgaRows,0,5)
    }
  };
}

async function buildSettlementCalendar(db, daysAhead=12) {
  const today = new Date();
  const from = isoDate(today);
  const to = isoDate(new Date(today.getTime() + daysAhead*86400000));

  const r = await db.prepare(`
    SELECT cusip,security_type,security_term,auction_date,issue_date,maturity_date,
           offering_amt,total_accepted,soma_accepted,price_per_100,status,raw_json
    FROM auctions
    WHERE issue_date >= ? AND issue_date <= ?
    ORDER BY issue_date, security_type, security_term
  `).bind(from,to).all();

  const groups = {};
  for (const row of r.results || []) {
    const d = row.issue_date;
    if (!d) continue;

    if (!groups[d]) groups[d] = {
      settlementDate: d,
      grossFaceBn: 0,
      actualFaceBn: 0,
      tentativeFaceBn: 0,
      rows: []
    };

    const faceBn = publicIssuanceBn(row);
    groups[d].grossFaceBn += faceBn ?? 0;

    if (row.status === "actual")
      groups[d].actualFaceBn += faceBn ?? 0;
    else
      groups[d].tentativeFaceBn += faceBn ?? 0;

    groups[d].rows.push({
      ...row,
      public_face_bn: faceBn,
      offering_amt: storedMoneyBn(row.offering_amt),
      total_accepted: storedMoneyBn(row.total_accepted),
      soma_accepted: storedMoneyBn(row.soma_accepted)
    });
  }

  return {
    from,
    to,
    note: "Treasury auction data is collected by GitHub Actions and stored in D1. Amounts returned by this endpoint are USD billions.",
    source: await treasurySourceStatus(db),
    days: Object.values(groups).map(g=>({...g,
      grossFaceBn:g.rows.some(r=>r.public_face_bn==null)?null:g.grossFaceBn,
      actualFaceBn:g.rows.some(r=>r.status==='actual' && r.public_face_bn==null)?null:g.actualFaceBn,
      tentativeFaceBn:g.rows.some(r=>r.status!=='actual' && r.public_face_bn==null)?null:g.tentativeFaceBn}))
  };
}

async function buildLiquidityCalendar(db, businessDays=5) {
  const dates = nextBusinessDatesNY(businessDays);
  if (!dates.length)
    return { generatedAt: new Date().toISOString(), days: [] };

  const from = dates[0];
  const to = dates[dates.length - 1];

  const [auctionResult, couponResult, funding] = await Promise.all([
    db.prepare(`
      SELECT cusip,security_type,security_term,auction_date,issue_date,maturity_date,
             offering_amt,total_accepted,soma_accepted,price_per_100,status,raw_json
      FROM auctions
      WHERE issue_date >= ? AND issue_date <= ?
      ORDER BY issue_date, auction_date, security_type, security_term
    `).bind(from,to).all(),

    db.prepare(`
      SELECT observed_at,value,raw_json,fetched_at
      FROM metrics
      WHERE metric='TREASURY_COUPON_PAYMENTS'
        AND observed_at >= ? AND observed_at <= ?
      ORDER BY observed_at
    `).bind(from,to).all(),

    currentFundingContext(db)
  ]);

  const rowsByDate = new Map(dates.map(d => [d, []]));
  for (const row of auctionResult.results || []) {
    if (rowsByDate.has(row.issue_date))
      rowsByDate.get(row.issue_date).push(row);
  }

  const couponByDate = new Map();
  for (const row of couponResult.results || []) {
    const raw = parseRaw(row.raw_json);
    couponByDate.set(row.observed_at, {
      value: Number(row.value),
      raw,
      fetched_at: row.fetched_at
    });
  }

  const days = dates.map(date => {
    const rows = rowsByDate.get(date) || [];
    const coupon = couponByDate.get(date) || null;

    let issuanceFaceBn = 0;
    let actualIssuanceBn = 0;
    let tentativeIssuanceBn = 0;
    let cashProceedsBn = 0;
    let cashKnown = rows.length > 0;
    let issuanceKnown = rows.length > 0;

    const maturityMap = new Map();

    for (const row of rows) {
      const face = publicIssuanceBn(row);
      if (face == null) issuanceKnown = false;
      else {
        issuanceFaceBn += face;
        if (row.status === "actual") actualIssuanceBn += face;
        else tentativeIssuanceBn += face;
      }

      const raw = parseRaw(row.raw_json);
      const cashPrice = firstFinite(
        raw.cash_price_per_100,
        raw.adjusted_price,
        raw.price_per_100,
        row.price_per_100
      );
      const cashAccrued = firstFinite(
        raw.cash_accrued_interest_per_100,
        raw.adjusted_accrued_interest_per_100,
        raw.accrued_interest_per_100
      ) ?? (String(row.security_type).toLowerCase().includes('bill') ? 0 : null);

      if (row.status === "actual" && face != null && cashPrice != null && cashAccrued != null) {
        cashProceedsBn += face * (cashPrice + cashAccrued) / 100;
      } else {
        cashKnown = false;
      }

      const matBn = rawMoneyBn(raw.est_pub_held_mat_by_type_amt);
      const matDate = raw.maturing_date || raw.mat_date || null;
      const matSource = raw.maturity_source || null;

      const maturityUsable =
        matBn != null &&
        matDate != null &&
        (matSource === "treasurydirect-announcement" || matBn > 0);

      if (maturityUsable) {
        const bucket = maturityBucket(row.security_type);
        const key = `${date}|${matDate}|${bucket}`;
        const old = maturityMap.get(key);
        if (old == null || matBn > old)
          maturityMap.set(key, matBn);
      }
    }

    const publicMaturityBn = [...maturityMap.values()]
      .reduce((a,b) => a+b, 0);

    const expectedBuckets = new Set(rows.map(r=>maturityBucket(r.security_type)));
    const coveredBuckets = new Set([...maturityMap.keys()].map(k=>k.split('|').at(-1)));
    const hasMaturityEstimate = expectedBuckets.size > 0 && [...expectedBuckets].every(k=>coveredBuckets.has(k));
    const netPrincipalDrainBn = hasMaturityEstimate && issuanceKnown
      ? issuanceFaceBn - publicMaturityBn
      : null;

    const netCashBeforeCouponsBn = hasMaturityEstimate && cashKnown
      ? cashProceedsBn - publicMaturityBn
      : null;

    const couponVerified = coupon && Number(coupon.raw.modeled_securities_count) > 0;
    const couponPaymentsBn = couponVerified ? finiteOrNull(coupon.value) : null;

    const netCashAfterCouponsBn =
      netCashBeforeCouponsBn != null && couponPaymentsBn != null
        ? netCashBeforeCouponsBn - couponPaymentsBn
        : null;

    const principalAfterCouponsBn =
      netPrincipalDrainBn != null && couponPaymentsBn != null
        ? netPrincipalDrainBn - couponPaymentsBn
        : null;

    const riskCashBn = netCashAfterCouponsBn ?? principalAfterCouponsBn;
    const combinedRisk = fundingRisk(riskCashBn, funding);

    return {
      date,
      issuanceFaceBn: issuanceKnown ? round3(issuanceFaceBn) : null,
      actualIssuanceBn: issuanceKnown ? round3(actualIssuanceBn) : null,
      tentativeIssuanceBn: issuanceKnown ? round3(tentativeIssuanceBn) : null,
      publicMaturityBn: hasMaturityEstimate ? round3(publicMaturityBn) : null,
      couponPaymentsBn: couponPaymentsBn == null ? null : round3(couponPaymentsBn),
      couponBreakdown: coupon?.raw ? {
        notesBondsBn: finiteOrNull(coupon.raw.notes_bonds_bn),
        tipsBn: finiteOrNull(coupon.raw.tips_bn),
        securitiesCount: coupon.raw.securities_count ?? null,
        modeledSecuritiesCount: coupon.raw.modeled_securities_count ?? null,
        coverage: coupon.raw.coverage ?? null,
        mspdRecordDate: coupon.raw.mspd_record_date ?? null,
        somaAsOf: coupon.raw.soma_as_of ?? null,
        frnIncluded: coupon.raw.frn_included ?? false
      } : null,
      netPrincipalDrainBn:
        netPrincipalDrainBn == null ? null : round3(netPrincipalDrainBn),
      cashProceedsBn: cashKnown ? round3(cashProceedsBn) : null,
      netCashBeforeCouponsBn:
        netCashBeforeCouponsBn == null ? null : round3(netCashBeforeCouponsBn),
      netCashAfterCouponsBn:
        netCashAfterCouponsBn == null ? null : round3(netCashAfterCouponsBn),
      status: rows.some(r => r.status !== "actual")
        ? "tentative" : (rows.length ? "actual" : "unavailable"),
      risk: combinedRisk.level,
      riskScore: combinedRisk.score,
      riskDrivers: combinedRisk.drivers,
      maturitySource: hasMaturityEstimate ? "Treasury announcement" : null,
      cashConfidence: cashKnown ? "auction settlement" : null,
      couponConfidence: couponVerified ? "MSPD/SOMA" : null,
      confidence: hasMaturityEstimate ? "official-maturity" : "maturity-pending",
      rows: rows.map(row => ({
        cusip: row.cusip,
        security_type: row.security_type,
        security_term: row.security_term,
        auction_date: row.auction_date,
        issue_date: row.issue_date,
        status: row.status,
        public_face_bn: publicIssuanceBn(row)
      }))
    };
  });

  return {
    generatedAt: new Date().toISOString(),
    from,
    to,
    fundingContext: funding,
    source: await treasurySourceStatus(db),
    methodology: {
      issuance: "Public issuance = total accepted minus SOMA when auction results are available; otherwise announced offering amount.",
      maturity: "TreasuryDirect offering-announcement field: estimated publicly held maturing securities by type, deduplicated by settlement date and Bill/Coupon bucket.",
      settlementCash: "Actual auction settlement cash uses the Treasury auction price plus accrued interest per $100. TIPS prefer adjusted price and adjusted accrued interest.",
      coupons: "Notes/Bonds/TIPS coupon outflows are estimated from the latest MSPD CUSIP-level outstanding snapshot less NY Fed SOMA holdings. TIPS use MSPD inflation-adjusted outstanding. FRN coupons are intentionally excluded because exact FRN interest requires the daily 13-week bill index over the accrual period.",
      netCash: "Positive = private-sector cash drain. Net cash after coupons = auction settlement cash - public maturities - modeled coupon payments.",
      risk: "Transparent dashboard heuristic combining daily net cash drain with current SOFR-IORB and SRF usage. ON RRP and reserve balances are displayed as context but not scored."
    },
    days
  };
}

async function currentFundingContext(db) {
  const [sofr, iorb, srf, rrp, reserves] = await Promise.all([
    latest(db, "SOFR"),
    latest(db, "IORB"),
    latest(db, "SRF_USAGE"),
    latest(db, "ON_RRP"),
    latest(db, "RESERVES")
  ]);

  return {
    sofrIorbBp: spreadBp(sofr, iorb),
    srfBn: srf?.value ?? null,
    onRrpBn: rrp?.value ?? null,
    reservesBn: reserves?.value ?? null,
    sofrDate: sofr?.observed_at ?? null,
    iorbDate: iorb?.observed_at ?? null
  };
}

function fundingRisk(netCashDrainBn, funding) {
  if (netCashDrainBn == null)
    return { level: "PENDING", score: null, drivers: ["cash-flow pending"] };

  let score = 0;
  const drivers = [];

  if (netCashDrainBn >= 75) {
    score += 3; drivers.push("cash drain ≥ $75bn");
  } else if (netCashDrainBn >= 25) {
    score += 2; drivers.push("cash drain ≥ $25bn");
  } else if (netCashDrainBn > 0) {
    score += 1; drivers.push("positive cash drain");
  } else {
    drivers.push("cash addition / no drain");
  }

  const spread = funding?.sofrIorbBp;
  if (spread != null) {
    if (spread >= 5) {
      score += 3; drivers.push("SOFR-IORB ≥ +5bp");
    } else if (spread >= 2) {
      score += 2; drivers.push("SOFR-IORB ≥ +2bp");
    } else if (spread >= 0) {
      score += 1; drivers.push("SOFR-IORB non-negative");
    } else {
      drivers.push("SOFR below IORB");
    }
  }

  const srf = funding?.srfBn;
  if (srf != null) {
    if (srf >= 5) {
      score += 3; drivers.push("SRF ≥ $5bn");
    } else if (srf >= 1) {
      score += 2; drivers.push("SRF ≥ $1bn");
    } else if (srf > 0) {
      score += 1; drivers.push("SRF usage > 0");
    } else {
      drivers.push("SRF unused");
    }
  }

  const level = score >= 5 ? "HIGH" : score >= 3 ? "MODERATE" : "LOW";
  return { level, score, drivers };
}

function publicIssuanceBn(row) {
  const offering = storedMoneyBn(row.offering_amt);
  const accepted = storedMoneyBn(row.total_accepted);
  const soma = storedMoneyBn(row.soma_accepted);

  if (row.status === "actual") {
    if (accepted == null || soma == null) return null;
    const publicAccepted = accepted - soma;
    return publicAccepted >= 0 ? publicAccepted : null;
  }
  return offering;
}

function storedMoneyBn(value) {
  if (value == null || String(value).trim() === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.abs(n) > 1_000_000 ? n / 1e9 : n;
}

function rawMoneyBn(value) {
  if (value == null || String(value).trim() === '') return null;
  const n = Number(String(value ?? "").replaceAll(",", "").replaceAll("$",""));
  if (!Number.isFinite(n)) return null;
  return Math.abs(n) > 1_000_000 ? n / 1e9 : n;
}

function usdToBn(value) {
  if (value == null || String(value).trim() === '') return null;
  const n = Number(String(value ?? "").replaceAll(",", "").replaceAll("$",""));
  return Number.isFinite(n) ? n / 1e9 : null;
}

function finiteOrNull(value) {
  if (value == null || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function firstFinite(...values) {
  for (const value of values) {
    if (value == null || value === "") continue;
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function parseRaw(raw) {
  if (!raw) return {};
  try { return typeof raw === "string" ? JSON.parse(raw) : raw; }
  catch { return {}; }
}

function maturityBucket(securityType) {
  const s = String(securityType || "").toLowerCase();
  return s.includes("bill") ? "bill" : "coupon";
}

async function treasurySourceStatus(db) {
  const row = await db.prepare(`SELECT MAX(auction_date) AS latest_auction_date,
    MAX(issue_date) AS latest_issue_date,MAX(fetched_at) AS last_received_at FROM auctions`).first();
  const latest = row?.latest_auction_date || null;
  const age = latest ? (Date.parse(todayNewYorkISO()) - Date.parse(latest))/86400000 : null;
  return {latestAuctionDate:latest,latestIssueDate:row?.latest_issue_date || null,
    lastReceivedAt:row?.last_received_at || null,stale:age == null || age > 7,
    missingAmountPolicy:'unavailable, never assumed zero'};
}

function todayNewYorkISO() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric", month: "2-digit", day: "2-digit"
  }).formatToParts(new Date());

  const get = type => parts.find(x => x.type === type)?.value;
  return `${get("year")}-${get("month")}-${get("day")}`;
}

function nextBusinessDatesNY(count) {
  const out = [];
  let d = new Date(`${todayNewYorkISO()}T12:00:00Z`);

  while (out.length < count) {
    if (isFedBusinessDay(d))
      out.push(isoDate(d));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}

function isFedBusinessDay(d) {
  const dow = d.getUTCDay();
  if (dow === 0 || dow === 6) return false;

  const iso = isoDate(d);
  return !fedHolidaySet(d.getUTCFullYear()).has(iso);
}

function fedHolidaySet(year) {
  const result = new Set();

  const addFixedObserved = (y,m,day) => {
    const d = new Date(Date.UTC(y,m-1,day));
    if (d.getUTCDay() === 6) d.setUTCDate(d.getUTCDate()-1);
    else if (d.getUTCDay() === 0) d.setUTCDate(d.getUTCDate()+1);
    result.add(isoDate(d));
  };

  const nthWeekday = (y,m,weekday,n) => {
    const d = new Date(Date.UTC(y,m-1,1));
    const delta = (weekday - d.getUTCDay() + 7) % 7;
    d.setUTCDate(1 + delta + 7*(n-1));
    result.add(isoDate(d));
  };

  const lastWeekday = (y,m,weekday) => {
    const d = new Date(Date.UTC(y,m,0));
    const delta = (d.getUTCDay() - weekday + 7) % 7;
    d.setUTCDate(d.getUTCDate()-delta);
    result.add(isoDate(d));
  };

  addFixedObserved(year,1,1);
  nthWeekday(year,1,1,3);
  nthWeekday(year,2,1,3);
  lastWeekday(year,5,1);
  addFixedObserved(year,6,19);
  addFixedObserved(year,7,4);
  nthWeekday(year,9,1,1);
  nthWeekday(year,10,1,2);
  addFixedObserved(year,11,11);
  nthWeekday(year,11,4,4);
  addFixedObserved(year,12,25);

  // Saturday Jan 1 of next year may be observed on Dec 31 this year.
  const next = new Date(Date.UTC(year+1,0,1));
  if (next.getUTCDay() === 6) {
    next.setUTCDate(next.getUTCDate()-1);
    result.add(isoDate(next));
  }

  return result;
}

function round3(v) {
  return Number(Number(v).toFixed(3));
}


async function fetchText(url) {
  const r = await fetch(url, { headers: { "user-agent": "us-funding-dashboard/0.2.1" } });
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  return await r.text();
}

function htmlToText(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;|&#160;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/\s+/g, " ")
    .trim();
}

function chunkAfter(text, needle, n=250) {
  const i = text.indexOf(needle);
  return i >= 0 ? text.slice(i, i+n) : "";
}

function extractCommaNumbers(text) {
  return [...text.matchAll(/(?<![\d.])([+-]?\s*\d{1,3}(?:,\d{3})+)(?![\d.])/g)]
    .map(m => Number(m[1].replace(/\s/g, "").replaceAll(",", "")))
    .filter(Number.isFinite);
}

function parseH41Wednesday(text) {
  const m = text.match(/Wednesday\s+([A-Z][a-z]{2})\s+(\d{1,2}),\s+(\d{4})/);
  if (!m) return null;
  const months = {Jan:0,Feb:1,Mar:2,Apr:3,May:4,Jun:5,Jul:6,Aug:7,Sep:8,Oct:9,Nov:10,Dec:11};
  return isoDate(new Date(Date.UTC(Number(m[3]), months[m[1]], Number(m[2]))));
}

function dateOnly(v) {
  if (!v) return null;
  const s = String(v).trim();

  // TreasuryDirect usually returns YYYY-MM-DDT00:00:00.
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;

  // Be defensive if an endpoint switches to MM/DD/YYYY.
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (m)
    return `${m[3]}-${String(m[1]).padStart(2,"0")}-${String(m[2]).padStart(2,"0")}`;

  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0,10);
}

async function fetchJson(url) {
  const r = await fetch(url, { headers: { "user-agent": "us-funding-dashboard/0.2" } });
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  return await r.json();
}

async function upsertMetric(db, source, metric, observedAt, value, unit, raw) {
  await db.prepare(`
    INSERT INTO metrics(source,metric,observed_at,value,unit,raw_json)
    VALUES(?,?,?,?,?,?)
    ON CONFLICT(metric,observed_at) DO UPDATE SET
      value=excluded.value,unit=excluded.unit,fetched_at=datetime('now'),
      raw_json=excluded.raw_json
  `).bind(source,metric,observedAt,value,unit,JSON.stringify(raw)).run();
}

async function latest(db, metric) {
  return await db.prepare(`
    SELECT metric,observed_at,value,unit,fetched_at
    FROM metrics WHERE metric=? ORDER BY observed_at DESC LIMIT 1
  `).bind(metric).first();
}

async function recent(db, metric, limit=12) {
  const r = await db.prepare(`
    SELECT observed_at,value FROM metrics WHERE metric=?
    ORDER BY observed_at DESC LIMIT ?
  `).bind(metric,limit).all();
  return r.results || [];
}

function diff(rows,a,b) {
  if (!rows[a] || !rows[b]) return null;
  return Number((rows[a].value - rows[b].value).toFixed(3));
}
function spreadBp(a,b) {
  if (!a || !b) return null;
  return Number(((a.value-b.value)*100).toFixed(1));
}
function clean(x) {
  if (x === null || x === undefined || x === "null") return null;
  return String(x);
}
function moneyToBn(x) {
  const cleaned = String(x ?? "").replace(/[^0-9+\-.]/g, "");
  const n = Number(cleaned);
  if (!Number.isFinite(n)) return null;
  return n / 1e9;
}
function firstNumber(...xs) {
  for (const x of xs) {
    const n = Number(x);
    if (Number.isFinite(n)) return n;
  }
  return null;
}
function isoDate(d) { return d.toISOString().slice(0,10); }
function json(body,status=200) {
  return new Response(JSON.stringify(body,null,2), {
    status, headers: {"content-type":"application/json; charset=utf-8"}
  });
}
