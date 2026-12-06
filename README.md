# U.S. Funding Stress Dashboard

Cloudflare Worker + D1 dashboard for funding rates, Treasury settlements and coupon-adjusted liquidity risk.

## Weekly Treasury bill auction history (deployed 2026-12-07 KST)

The weekly stacked chart groups **announced offering face amounts by auction date**, Monday–Sunday, in USD billions. It separates 4-, 6-, 8-, 13-, 17-, 26- and 52-week bills and Cash Management Bills. The current auction's tenor is used, so a 4-week reopening of an originally 17-week bill remains in the 4-week series. A CMB stays in its own series even when it has a standard tenor. The chart supports 13/26/52 weeks, keyboard/touch selection and mobile horizontal scrolling. Solid bars identify auctions with published results; dashed segments identify announced auctions with results still pending. Unannounced amounts are not projected. Offering amounts are not accepted totals, net issuance, outstanding debt or settlement cash; SOMA add-ons are not added.

`GET /api/treasury-bills?weeks=26` reads the existing `auctions` table. A week is marked complete only after the full historical date interval has been fetched and its keys, amounts and CMB flags have been checked against saved rows. Missing amounts, missing weeks and unverified CMB flags remain explicit; no missing value is filled with zero. The period total and week-over-week change require the relevant weeks to be complete; otherwise the known subtotal is labeled as a lower bound. A zero is allowed only when actually reported or supported by a verified empty historical interval.

Historical retrieval uses the official [TreasuryDirect security search](https://www.treasurydirect.gov/TA_WS/securities/search?format=json&type=Bill&dateFieldName=competitiveAuctionCloseDate&startDate=05%2F01%2F2026&endDate=05%2F31%2F2026&pagesize=100&pagenum=0). It splits the request into calendar months and checks pagination, date/type filters, identifiers, amounts and CMB flags. The `competitiveAuctionCloseDate` filter is necessary: the legacy `auctionDate` search returned an error in verification. The recent `auctioned?days=365` response contained only 90 bill records; the date-bounded ledger recovered 328 auctions over 52 weeks, including distinct reopenings and three CMBs. The official [bill description](https://www.treasurydirect.gov/marketable-securities/treasury-bills/) documents the regular tenors and irregular CMBs.

The existing hourly Treasury collector refreshes the last 45 days through that historical search, retains all earlier auctions, and preserves CMB metadata. It uses the same authenticated ingest route and secret. A completeness receipt is sent only after every auction batch succeeds; the Worker checks the manifest against saved rows before recording the covered interval in the existing `collection_runs` table. Repeated receipts are idempotent. A historical-source failure does not prevent the existing auction/coupon writes; it prevents a new completeness claim and makes the job report the history error. Workflow count, schedules, D1 schema/binding, CME collection and SOX settings are unchanged.

The receiving Worker also preserves an already verified CMB flag when an older collector omits that field, so a scheduled run before the user pushes cannot erase the chart's tenor classification. Explicit new classifications still replace old values.

Preview a 52-week backfill without writing to any database:

```sh
python3 scripts/treasury_bill_history.py --output /private/tmp/treasury-bills-preview.json
```

Explicit `--start YYYY-MM-DD --end YYYY-MM-DD` dates are supported, up to 400 days. To ingest an approved backfill, configure `TREASURY_INGEST_URL` and `TREASURY_INGEST_TOKEN` in the execution environment and add `--ingest`. The default is preview-only; the script does not read or print secret values. Deploy the receiving Worker before enabling the updated GitHub collector. The user performs Git pushes.

The initial read-only production comparison found **255 stored auctions versus 328 source auctions** for **2025-12-08–2026-12-06**, with **73 missing keys and no unexpected stored keys**. Applying the source to a local copy preserved funding metrics and the CME observation. The latest complete week, **2026-11-30–12-06**, totals **$537bn**, compared with **$601bn** the preceding week. The 52-week offering total is **$27,244bn**; this is gross recurring auction volume. Three currently announced upcoming bills total **$267bn**, shown separately as incomplete future coverage.

After explicit user approval, the production backfill applied 328 historical and three upcoming auction records in 18 statements, adding 73 keys and bringing the stored auction count to 518. The 184 existing note/bond records, 15 latest metric keys, 84 CME observations and D1 schema were verified unchanged. The chart was deployed on 2026-12-07 KST as Worker version `11d07978-ba30-4238-9ef6-37a8b205bcc1`. All six deployed asset hashes matched the checkout. Production API checks confirmed all 52 historical weeks and the totals above; desktop/mobile, period selection and existing dashboard regression checks passed without page errors. The 62 unit tests and build passed. The changes were fast-forwarded into local main. Workflow count, Worker and GitHub schedules, D1 binding, existing secret names and SOX disablement remain unchanged. The updated collector will be used by the existing hourly GitHub job after the user's Git push; no push was executed. See [production verification](research/bill-auctions/2026-12-07-production.json).

Verification commands:

```sh
node --test tests/test_bills.mjs tests/test_treasury_worker.mjs tests/test_xccy.mjs
python3 -m unittest discover -s tests -p test_bill_history.py -v
python3 -m unittest discover -s tests -p test_treasury_collector.py -v
node tests/test_bills_browser.mjs http://127.0.0.1:8788
node tests/test_dashboard_browser.mjs http://127.0.0.1:8788
```

Browser tests use the existing Playwright setup (`PLAYWRIGHT_MODULE`, `PLAYWRIGHT_EXECUTABLE_PATH`, optional `DASHBOARD_SCREENSHOT_DIR`). The dedicated bill test is local-only because it intercepts synthetic missing/zero/error states inside the browser. It never writes fixtures to D1.

## Treasury source repair (deployed 2026-11-01 KST)

The liquidity heatmap showed no settlements for November 2–6 despite successful scheduled jobs. Production inspection found 383 stored auctions with a latest auction date of **2026-10-22** and latest issue date of **2026-10-30**, while the latest receipt was **2026-11-01 00:44 KST**. The job had run; receipt time did not establish source freshness. The exact first occurrence cannot be reconstructed from overwritten receipt timestamps.

Two source mappings were wrong:

- Current TreasuryDirect records use `competitiveAuctionCloseDate`, `grandTotalParAwarded`, `somaNoncompetitiveParAwarded` and `privateHoldings`. The collector expected older aliases and discarded all TreasuryDirect records lacking `auctionDate`, silently falling back to lagging FiscalData. Both current and legacy aliases now work. The recent-results query uses `days=45`. Primary TreasuryDirect values take precedence over older FiscalData values. Accrued interest uses its stated per-100/per-1000 denominator; missing note accrual is not assumed zero, while bills correctly have no coupon accrual.
- MSPD Table 3 stores each CUSIP in `security_class2_desc`. The old coupon parser missed every security and published zeros. It now validates that column, uses explicit `interest_pay_date_1`–`4` (including month-end payments rolling to a Fed business day), and records the number of modeled securities. The actual snapshot contains **406 modeled securities** and **108 coupon events** over the 22-day horizon. Empty or unrecognized inventories cannot publish an all-zero schedule.

Source references are the official [TreasuryDirect recent results](https://www.treasurydirect.gov/TA_WS/securities/auctioned?format=json&days=45), [announced securities](https://www.treasurydirect.gov/TA_WS/securities/announced?format=json&days=45), [offering XML for November 3 bills](https://www.treasurydirect.gov/xml/A_20261027_1.xml) and [MSPD API](https://api.fiscaldata.treasury.gov/services/api/fiscal_service/v1/debt/mspd/mspd_table_3_market). Announcement XML independently confirmed the maturing-date/public-holdings fields.

The Worker now preserves null amounts, requires maturity coverage for every bill/coupon bucket present, and withholds cash totals when accrued interest is unknown. Days without published settlement records show **TBD**, with their source date visible. A genuine reported zero remains zero. Coupon snapshots must identify a positive modeled-security count; an old collector cannot overwrite a verified snapshot with an unverified zero. Completely unverified ingest requests receive HTTP 422, and ingest acceptance counts reflect actual stored rows. Coupon collection failures return a nonzero collector exit status instead of a green job.

The real-source local preview restored ten upcoming securities across three settlement dates:

| Settlement date | Public issuance, $bn | Public maturity, $bn | Modeled coupon, $bn | Net cash after coupon, $bn |
| --- | ---: | ---: | ---: | ---: |
| 2026-11-02 | 213.000 | 230.404 | 24.460 | -42.259 |
| 2026-11-03 | 300.002 | 254.590 | 0.000 | 43.347 |
| 2026-11-05 | 277.000 announced | 268.991 | 0.000 | Pending actual auction prices |

November 4 and 6 have no published settlement records in this snapshot and are left unavailable, not fabricated as zero issuance. The coupon amounts remain estimates based on September 30 MSPD less October 28 SOMA; FRNs remain excluded from the coupon model.

Validation passed 10 Treasury Python tests, 7 Treasury Worker/SQLite tests, 16 retained CME tests, retained SOX route checks, a Worker build dry run and desktop/mobile browser checks. The user then approved production recovery, deployment and local main integration. The protection against unverified coupon overwrites was deployed first as Worker version `af7920c2-443a-43df-bc0e-37ea9fb6a2d7`. The verified 268 auction records and 22 coupon dates were applied to the existing production DB in 20-record SQL batches (15 statements total), with a recovery bookmark recorded beforehand. Production now contains 401 auction records, including ten upcoming securities; its latest auction/announced date is November 3 and latest settlement date is November 5.

Production API and desktop/mobile checks confirmed the table above, source freshness, three upcoming settlement days, and unavailable issuance remaining null on November 4 and 6. Existing table definitions were compared unchanged; 13 funding metric keys, all 60 CME observations, both existing secret names, workflow count, schedules, Worker URL and D1 binding were preserved. The fix was fast-forwarded to local main. Git push remains exclusively the user's responsibility: the corrected Python collector must reach GitHub's default branch for subsequent scheduled runs. Until then, the old collector's unverified coupon payload is rejected rather than replacing the repaired snapshot with zeros.

```bash
python3 -m unittest discover -s tests -p test_treasury_collector.py -v
node --test tests/test_treasury_worker.mjs
# Read-only collection preview; no ingest token required:
python3 scripts/treasury_collector.py --dry-run --output /tmp/treasury-preview.json
```

## EUR/USD basis indicator (deployed 2026-11-01 KST)

The interpretation-guide update adds Korean explanations directly below the chart: the relative EUR/USD funding-price gap, downward/upward examples, dollar hedging demand, dollar supply and dealer balance-sheet capacity, and quarter/year-end effects. A reading of the actual published level, five-publication direction and historical percentile updates from the existing API. It distinguishes the level from its recent direction, handles positive and genuine zero quotes, withholds direction on an IMM roll or missing data, and labels cached observations. Additional notes explain zero/positive basis, the EUR-leg bp convention, the forward IMM period and the limited meaning of historical percentiles. References link to the CME index definition and [BIS analysis of hedging demand and intermediary costs](https://www.bis.org/publications/qr-201609/covered-interest-parity-lost-understanding-cross-currency-basis). This is a display-only update; calculations, APIs, D1 data, collectors, workflows, schedules and secrets are unchanged. Desktop/mobile and direction/missing-value browser checks and the build dry run passed. After the user's approval, the guide was fast-forwarded to local main and deployed on 2026-11-01 KST as Worker version `d23a6a98-5c5d-4662-8472-41e366cc813e`. Production desktop/mobile checks confirmed the guide, current-value interpretation and expandable notes, with no page errors. All four deployed asset hashes matched the checkout; existing rate metric keys, Treasury liquidity amounts and the CME observation were preserved. Git push remains the user's responsibility.

The EUR/USD panel adds the CME XEURBI level in bp, its change from five prior CME publication dates, a trailing pressure percentile and the forward-starting IMM reference quarter. A Node collector runs as an additional step in the **existing** hourly Treasury workflow and posts to `/api/xccy/ingest` with the **existing** `TREASURY_INGEST_TOKEN`. There is still one workflow. Its `17 * * * *` schedule, original Treasury step, and the Worker's `0 * * * *` funding schedule are unchanged. The CME step runs even if a preceding step fails, unless the job is cancelled, and has `continue-on-error: true`; a CME failure does not replace the Treasury step's outcome or discard good stored values. No CME requests are added to Worker cron.

The default source is CME's [public historical CSV](https://www.cmegroup.com/reports/cme-xccy-basis-historical-data.csv), linked from the [official XEURBI page](https://www.cmegroup.com/market-data/cme-group-benchmark-administration/eur-usd-cross-currency-basis-index.html). The actual Node download was validated with the implemented parser: 60 observations from 2026-08-07 through 2026-10-30, HTTP 200. **Direct Worker requests returned HTTP 403**, which is why collection runs outside the Worker. Python/curl requests also varied. No third-party proxy, browser login or API credential is required for the default Node path. GitHub publication and the first hosted collector run remain pending the user's push of the workflow change to the default branch. Failures are posted as a separate source status and preserve the previous snapshot.

The official [Cross Currency API](https://cmegroupclientsite.atlassian.net/wiki/spaces/EPICSANDBOX/pages/457320601/CME+Cross+Currency+API) is an optional preferred source when an entitled `CME_API_ID` and `CME_API_PASSWORD` are available in the **collector's** environment; the Worker does not need those credentials. OAuth uses `https://auth.cmegroup.com/as/token.oauth2`; history uses `https://markets.api.cmegroup.com/xccy/v1/history?productCodes=XEURBI`. All pages and official IMM metadata are validated before committing the snapshot. If authentication or API access fails, the collector tries the public CSV. Existing exact API maturity dates survive a CSV fallback. The unauthenticated API returned HTTP 401 during the source check. The user does not currently hold API credentials; none were created or changed.

Calculation details:

- Level: the official EUR-leg quote, without a sign flip. A more negative quote indicates relatively greater synthetic USD funding pressure.
- Five-day change: current quote minus the quote five earlier **source publication dates**, using six records. Explicit nulls are retained. This is not five calendar days or a spot/interest-rate approximation. A null or an unresolved/different reference period anywhere in that window suppresses the comparison.
- Pressure percentile: midrank of `-basis_bp` against up to 252 **previous** valid observations, excluding the current publication. At least 20 historical values are required. The panel shows the actual sample count and date range; a 59-point history is not presented as a full year. Ties receive half weight. The result is neither seasonally adjusted nor a crisis probability.
- Maturity: the API provides exact `immStartDt`/`immEndDt`. The CSV has only date, ticker and level. For CSV records, dates are explicitly labeled **methodology-derived**: the next quarterly third-Wednesday IMM to the following one. The seven calendar days preceding IMM are conservatively left unresolved, because the CSV omits contract metadata and the holiday calendar needed for CME's two-business-day roll. No weekday-only holiday approximation is used. Unresolved intervals break the chart and block five-day comparisons. This is a forward-starting quarter, not spot-starting three months.
- Year-end is determined from the actual/derived interval crossing December 31; it is not guessed from the observation month. The panel warns that changing IMM horizons and year-end composition affect historical comparisons. Equal index levels do not prove that underlying markers were refreshed: CME may republish a prior value.
- Missing values remain null. Failed or regressed source snapshots do not overwrite good data. SQLite writes and success status commit together. Collection time and source publication date are separate.

Source methodology: [CME XEURBI Methodology, v1.2](https://www.cmegroup.com/market-data/files/cme-eur-usd-cross-currency-basis-index-methodology.pdf), sections 3.2, 5.2 and 6.1. The API's official sample uses ISO dates, although its field table describes the IMM dates as numbers; both ISO and YYYYMMDD numeric dates are supported.

Read-only source check:

```bash
node scripts/cme_probe.mjs
# Optional only when credentials are already set in the environment:
node scripts/cme_probe.mjs --authenticated
```

Local setup and checks (Node 22.13+ for the SQLite tests):

```bash
npm ci
npx wrangler d1 execute funding-dashboard-db --local --file=./schema.sql
npx wrangler d1 execute funding-dashboard-db --local --file=./migrations/0034_xccy.sql
node --test tests/test_xccy.mjs
node tests/test_sox_worker.mjs
npx wrangler deploy --dry-run
npx wrangler dev --local --ip 127.0.0.1 --port 8788 --var TREASURY_INGEST_TOKEN:local-cme-test-only
```

From a second terminal, run the same collector that the workflow uses, with a **local test-only token**:

```bash
CME_INGEST_URL=http://127.0.0.1:8788/api/xccy/ingest \
TREASURY_INGEST_TOKEN=local-cme-test-only node scripts/cme_daily.mjs
```

This complete path (actual CME CSV → Node collector → authenticated local Worker → local D1) was verified to store 60 observations and return `READY`. Open `http://127.0.0.1:8788/#eurusd-basis`; the panel reads `/api/xccy/eurusd` and refreshes every five minutes independently of the funding panels. Before the first successful collection it displays a pending state, not fabricated values. An unapplied migration is also reported without breaking existing routes. Source failures and ingest failures return a nonzero collector exit status without logging secret values or upstream diagnostic bodies.

Browser checks:

```bash
node tests/test_dashboard_browser.mjs http://127.0.0.1:8788
node tests/test_xccy_browser.mjs http://127.0.0.1:8788
```

Use the existing `PLAYWRIGHT_MODULE`, optional `PLAYWRIGHT_EXECUTABLE_PATH` and `DASHBOARD_SCREENSHOT_DIR` variables if Playwright is installed outside this checkout. The XCCY browser test reads the actual local report, then uses browser-only fixtures to check empty data, contract rolls and failed access; those fixtures never enter D1.

Actual source calculation check: 2026-10-30 level **-4.81 bp**; five-publication change from 2026-10-23 **+0.62 bp**; pressure percentile **94.9**, based on the preceding **59** observations (2026-08-07–2026-10-29). CSV-derived reference dates are **2026-12-16–2027-03-17**, 91 days, including year-end. These calculations were independently cross-checked using decimal arithmetic on the downloaded CSV.

The user approved production DB changes and deployment on 2026-11-01 KST. Additive `0034_xccy.sql` was applied to the existing production D1, creating only `xccy_observations` and `xccy_collection_state`. All pre-existing table definitions were verified unchanged. A fresh public CSV download populated 60 real observations, with collection state `READY`; no synthetic fixtures were uploaded. The initial EUR/USD rollout used Worker version `757c4729-2741-47c1-ac85-c66db7ab6e4c` at [the existing dashboard](https://us-funding-dashboard.nb2sy.workers.dev/#eurusd-basis); the later interpretation-guide deployment is recorded above.

Production verification passed all five dashboard API routes, the four deployed asset file hashes, unauthenticated-ingest rejection (401), the existing funding dashboard browser checks, and dedicated EUR/USD desktop/mobile checks. The API returns -4.81 bp, +0.62 bp five-publication change and pressure percentile 94.9 against 59 prior values. Existing funding metrics (13 keys), five-day liquidity display, Worker hourly schedule, D1 binding, Worker URL and both existing secret names were preserved. Secret values were not retrieved or changed.

Local verification passed 16 calculation/source/storage/ingest tests, the retained Worker route tests, both desktop/mobile browser suites and the Worker build dry run. No Git push or remote workflow change was performed. The new scheduled CME step becomes active after the user incorporates the workflow change into GitHub's default branch; its first hosted run and publication date still need checking. The live chart is currently initialized from the verified production bootstrap. Publishing local commits remains exclusively the user's responsibility.

The entire SOX correlation section was removed at the user's request on 2026-10-13, including its daily, original and overfit tabs. SOX automatic collection was then stopped by removing its step from the existing workflow. The dashboard retains the funding panels and adds the independent EUR/USD basis panel above. Funding collection continues with the original Treasury step and Worker hourly cron; research history, D1 binding and ingest secret remain in place.

## Retained SOX data and research

- Original sample: six U1/drawdown points and eight U4/rebound points, with separate descriptive regressions.
- Daily sample: every eligible session under `tga-public-face-residual-v1`, with no outcome-based event selection.
- The SOX API retains the original and last collected daily samples separately; the dashboard does not request or render them. New SOX snapshots are not scheduled.
- The model measures absolute mismatch magnitude, not a signed net cash drain: `U1 = |ΔTGA − N|`; `ΔTGA` is a balance change. Reversing the subtraction gives the same magnitude. U4 sums the signed residuals first.
- Missing inputs and prices remain unavailable. A verified no-principal day may be a genuine zero; an unverified maturity cannot.
- The model uses face-value issuance less SOMA and verified public maturity estimates. It is separate from the existing coupon-adjusted cash-flow heatmap.
- Input revisions retain hashes and the first complete observation time. Outcomes require the following four/five market sessions.

`config/sox-model.json` retains `sox.public_use_confirmed=false` and records the user's confirmed personal, noncommercial research use as `sox.personal_use_confirmed=true`. These analysis-scope flags do not schedule collection; the automatic SOX workflow step is absent. If explicitly run for research, the collector retains derived results with Nasdaq/FRED source metadata. It does not claim a general service or redistribution license. [FRED's terms](https://fred.stlouisfed.org/legal/) allow personal or noncommercial educational use of pre-approval series; other uses require the data owner's permission. [NASDAQSOX](https://fred.stlouisfed.org/series/NASDAQSOX) is owned by Nasdaq.

The two confirmations are separate. Turning both off stops SOX collection and hides derived outcomes (`LICENSE_REQUIRED`), while retaining private revision history and continuing Treasury updates. Raw SOX closes remain restricted to the authenticated inputs endpoint in either mode. The daily FRED CSV download uses curl, which is available on the existing GitHub Ubuntu runner, with request/time/size limits. It does not scrape the HTML graph page.

The original CSV estimates and selected events are preserved. The original selection algorithm is not reconstructed, and these regressions are descriptive associations.

The overfit chart renderer and its request-time calculation were removed. `/api/sox` no longer returns an `overfit` field or queries private daily inputs to build that chart. Past exploration reports remain under `research/`.

The separate daily sample now backfills the available source window with historical monthly MSPD inventories. Each day uses the latest inventory strictly before that date. Auctions include issues after the oldest inventory, so bills issued before the chart's start cannot disappear from its maturity schedule. Weekend/holiday maturity announcements use the actual Fed business payment day. Dates with missing inputs remain pending.

```text
d_t = ΔTGA_t − N_t
U1_t = |d_t|
U4_t = |d_t + d_(t−1) + d_(t−2) + d_(t−3)|
4-session drawdown = 100 × [1 − min(P_t,…,P_(t+4)) / P_t]
session-5 rebound = 100 × [P_(t+5) / min(P_t,…,P_(t+4)) − 1]
```

The existing `Treasury collector` workflow preserves its original Treasury collection step after checkout and Python setup, and adds the independent CME step described above. Its `17 * * * *` cron, manual trigger and original Treasury environment remain unchanged. The Worker continues its `0 * * * *` funding-metric updates. Neither automatic path invokes `scripts/sox_daily.py`; stopping the SOX step itself requires no Worker redeployment or DB migration.

The retained SOX script has its own daily gate and source-publication retry handling for explicit research runs. It is no longer called by scheduled or manually dispatched Treasury workflows.

## Local checks

From the repository root:

```bash
npm ci
python3 scripts/sox_selftest.py
python3 -m unittest discover -s tests -p test_sox_collector.py -v
node tests/test_sox_worker.mjs
npx wrangler deploy --dry-run
```

The runtime test writes fixtures to a local Worker only. Initialize its local D1, then run the Worker with a local test token:

```bash
npx wrangler d1 execute funding-dashboard-db --local --file=./schema.sql
npx wrangler d1 execute funding-dashboard-db --local --file=./migrations/0033_sox.sql
npx wrangler dev --local --ip 127.0.0.1 --port 8787 --var TREASURY_INGEST_TOKEN:local-sox-test-only
```

In another terminal:

```bash
node tests/test_sox_runtime.mjs
node tests/test_dashboard_browser.mjs
```

The dashboard browser test is read-only. It verifies the remaining funding panels, loaded values, settlement rows, liquidity rows, mobile width and absence of SOX requests, including an old `#sox-research` bookmark. It also accepts the production dashboard URL as an explicit argument. The test requires Playwright and its Chromium headless shell; `PLAYWRIGHT_MODULE`, `PLAYWRIGHT_BROWSERS_PATH` and optional `DASHBOARD_SCREENSHOT_DIR` can point to an existing test environment.

Runtime fixtures should use a separate disposable local D1 rather than overwrite real inputs. They contain synthetic prices, and the runtime test rejects production URLs.

## Exploratory factor study

The user-requested overfit experiment is isolated in [research/sox-factor-search/report.html](research/sox-factor-search/report.html). It compares predefined Treasury/market/calendar factor recipes, post-hoc X-only subgroup searches, explicitly outcome-selected eight-point demonstrations, and a flexible nonlinear training fit. It also reports chronological diagnostics with overlapping outcome windows removed at the split boundary. It does not change the collector, chart model, original sample, schedules or production data.

`research/sox-factor-search/analyze.py` reads a real local SOX SQLite snapshot in read-only mode and checks its baseline values against a saved public production API response. It requires numpy/pandas, with matplotlib for `--plots`. Pass `--database <local-sqlite-path>` and `--production-snapshot <matched-api-json-path>`. Results include derived factor/outcome CSVs, factor definitions, selection dates, JSON metrics and PNG/SVG figures; raw SOX closes are excluded. Training-only selection, future-input perturbation and split-boundary checks run before writing results.

High correlations selected after searching the complete sample are exploratory, not validation scores. The later-period split is diagnostic on an already inspected short dataset, not a pristine prospective trading backtest. Treasury inputs are retrospective; the study does not reconstruct historical coupon-adjusted net cash.

After the user clarified that the intended scope was every valid date since 2026-07-20 and single factors only, [the corrected full-period study](research/sox-full-period/report.html) independently fetched July 20–22 and prior context from official sources. Every candidate uses the same 55 drawdown or 54 rebound dates through the available 2026-10-09 closes; no date gates or fitted factor combinations are used. The 4,635 recipes include up to 60-session windows and 40-session lags. Maximum absolute full-sample correlations are about 0.66. This archived research does not write production inputs and remains available after removal of the dashboard's SOX section.

## Production rollout

Production migration, deployment and main changes require the user's approval. For the original SOX installation, `migrations/0033_sox.sql` creates three retained SOX tables without replacing the existing schema or database. Chart removal requires no migration or data deletion. The new EUR/USD feature instead needs the additive `0034_xccy.sql` migration, followed by Worker deployment and live checks. Publishing repository changes remains exclusively the user's responsibility; the agent must never push.

Keep the current `wrangler.jsonc`, D1 ID, Worker URL, cron schedules and `TREASURY_INGEST_TOKEN`. Keep the general SOX public-use flag disabled until permission for that scope is confirmed. Personal research confirmation remains recorded, but collection is controlled separately: the workflow currently collects Treasury inputs only.

Retained data endpoints: `/api/sox` and `/api/sox/status`. The former serves the derived results for the confirmed analysis scope. `/api/sox/state` and `/api/sox/ingest` require the existing ingest token. Responses exclude raw SOX closes at both top level and inside nested report structures, and hide outcomes when neither scope is confirmed. The funding dashboard does not call these endpoints.

See [the implementation and validation record](SOX_V33_VALIDATION.md) for the fixes, executed checks and remaining production verification.
