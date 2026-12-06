#!/usr/bin/env python3
import calendar
import argparse
import json
import math
import os
import re
import socket
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo
from pathlib import Path

AUCTIONED_URL = (
    "https://www.treasurydirect.gov/TA_WS/securities/"
    "auctioned?format=json&days=45"
)
ANNOUNCED_URL = (
    "https://www.treasurydirect.gov/TA_WS/securities/"
    "announced?format=json&days=45"
)
FISCALDATA_URL = (
    "https://api.fiscaldata.treasury.gov/services/api/fiscal_service/"
    "v1/accounting/od/auctions_query?sort=-auction_date&page%5Bsize%5D=250"
)
MSPD_BASE = (
    "https://api.fiscaldata.treasury.gov/services/api/fiscal_service/"
    "v1/debt/mspd/mspd_table_3_market"
)
NYFED_SOMA_LATEST = (
    "https://markets.newyorkfed.org/api/soma/asofdates/latest.json"
)
NYFED_SOMA_BY_DATE = (
    "https://markets.newyorkfed.org/api/soma/tsy/get/all/asof/{date}.json"
)

INGEST_URL = os.environ.get("TREASURY_INGEST_URL", "").strip()
INGEST_TOKEN = os.environ.get("TREASURY_INGEST_TOKEN", "").strip()

POST_CHUNK_SIZE = 20
POST_TIMEOUT = 90
POST_RETRIES = 3
COUPON_HORIZON_DAYS = 21
BILL_SEARCH_URL = "https://www.treasurydirect.gov/TA_WS/securities/search"


def fetch_json(url):
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": "us-funding-dashboard-github-actions/1.3",
            "Accept": "application/json",
        },
    )
    with urllib.request.urlopen(req, timeout=60) as resp:
        return json.load(resp)


def post_json_once(url, payload, token):
    data = json.dumps(payload, separators=(",", ":")).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=data,
        method="POST",
        headers={
            "User-Agent": "us-funding-dashboard-github-actions/1.3",
            "Accept": "application/json",
            "Content-Type": "application/json",
            "Authorization": f"Bearer {token}",
        },
    )
    with urllib.request.urlopen(req, timeout=POST_TIMEOUT) as resp:
        return resp.status, json.load(resp)


def post_json_retry(url, payload, token):
    last = None
    for attempt in range(1, POST_RETRIES + 1):
        try:
            return post_json_once(url, payload, token)
        except (
            TimeoutError,
            socket.timeout,
            urllib.error.URLError,
        ) as e:
            last = e
            if attempt == POST_RETRIES:
                raise
            time.sleep(2 ** (attempt - 1))
    raise last


def date_only(value):
    if value is None:
        return None
    s = str(value).strip()
    if not s or s.lower() == "null":
        return None
    if len(s) >= 10 and s[4:5] == "-" and s[7:8] == "-":
        try:
            return date.fromisoformat(s[:10]).isoformat()
        except ValueError:
            return None
    for fmt in ("%m/%d/%Y", "%m/%d/%Y %H:%M:%S"):
        try:
            return datetime.strptime(s, fmt).date().isoformat()
        except ValueError:
            pass
    return None


def number(value):
    if value is None:
        return None
    s = (
        str(value)
        .replace(",", "")
        .replace("$", "")
        .replace("%", "")
        .strip()
    )
    if not s or s.lower() in ("null", "none", "n/a"):
        return None
    try:
        result = float(s)
        return result if math.isfinite(result) else None
    except ValueError:
        return None


def normalized_key(key):
    return "".join(ch for ch in str(key).lower() if ch.isalnum())


def yes_no(value):
    text = str(value).strip().lower()
    if text in ("yes", "true", "1"):
        return True
    if text in ("no", "false", "0"):
        return False
    return None


def find_value_by_key(row, predicate):
    for key, value in row.items():
        if value is None:
            continue
        if predicate(normalized_key(key)):
            return value
    return None


def find_exactish(row, *names):
    for name in names:
        wanted = normalized_key(name)
        for key, value in row.items():
            if normalized_key(key) == wanted and value is not None and str(value).strip().lower() not in ('','null','none','n/a'):
                return value
    return None


def td_maturity_metadata(row):
    amount_raw = find_exactish(row, "privateHoldings", "estPubHeldMatByTypeAmt")
    if amount_raw is None:
        amount_raw = find_value_by_key(
            row,
            lambda k: (
                "maturing" in k and "held" in k
                and ("pub" in k or "public" in k)
                and ("est" in k or "estimated" in k)
            ),
        )
    date_raw = find_value_by_key(
        row,
        lambda k: "maturing" in k and "date" in k,
    )
    soma_raw = find_exactish(row, "somaHoldings", "somaHoldingsMaturing")
    if soma_raw is None:
        soma_raw = find_value_by_key(
            row, lambda k: "soma" in k and "maturing" in k,
        )

    return {
        "maturing_date": date_only(date_raw),
        "est_pub_held_mat_by_type_amt": number(amount_raw),
        "soma_holdings_maturing": number(soma_raw),
    }


def td_cash_metadata(row, security_type):
    st = str(security_type or "").lower()
    tips = "tips" in st or str(find_exactish(row, "tips", "inflationProtected") or "").lower() in (
        "yes", "true", "1"
    )

    adjusted_price = number(find_exactish(
        row, "adjustedPrice", "adjPrice"
    ))
    unadjusted_price = number(find_exactish(
        row, "unadjustedPrice", "pricePer100", "highPrice"
    ))

    accrued100 = number(find_exactish(
        row, "accruedInterestPer100"
    ))
    adjusted_accrued1000 = number(find_exactish(
        row,
        "adjustedAccruedInterestPer1000",
        "adjustedAccruedInterestPayablePer1000",
    ))
    unadjusted_accrued1000 = number(find_exactish(
        row, "unadjustedAccruedInterestPer1000"
    ))
    generic_accrued1000 = number(find_exactish(
        row, "accruedInterestPer1000"
    ))

    if tips:
        cash_price = adjusted_price if adjusted_price is not None else unadjusted_price
        if adjusted_accrued1000 is not None:
            cash_accrued100 = adjusted_accrued1000 / 10.0
        elif accrued100 is not None:
            cash_accrued100 = accrued100
        elif generic_accrued1000 is not None:
            cash_accrued100 = generic_accrued1000 / 10.0
        else:
            cash_accrued100 = None
        basis = "tips-adjusted"
    else:
        cash_price = unadjusted_price if unadjusted_price is not None else adjusted_price
        if accrued100 is not None:
            cash_accrued100 = accrued100
        elif unadjusted_accrued1000 is not None:
            cash_accrued100 = unadjusted_accrued1000 / 10.0
        elif generic_accrued1000 is not None:
            cash_accrued100 = generic_accrued1000 / 10.0
        else:
            cash_accrued100 = None
        basis = "nominal"

    price_amount = number(find_exactish(row, "pricePerAmount"))
    if cash_price is not None and price_amount is not None:
        cash_price = cash_price * 100 / price_amount if price_amount > 0 else None
    if cash_accrued100 is None:
        modern_interest = number(find_exactish(row,
            *(('adjustedAccruedInterest', 'accruedInterest', 'unadjustedAccruedInterest')
              if tips else ('accruedInterest', 'unadjustedAccruedInterest'))))
        denominator = number(find_exactish(row, "accruedInterestPerAmount"))
        if modern_interest == 0:
            cash_accrued100 = 0.0
        elif modern_interest is not None and denominator is not None and denominator > 0:
            cash_accrued100 = modern_interest * 100 / denominator
    if "bill" in st:
        cash_accrued100 = 0.0  # Discount bills have no coupon accrual.

    return {
        "cash_price_per_100": cash_price,
        "cash_accrued_interest_per_100": cash_accrued100,
        "cash_basis": basis,
        "tips": tips,
        "index_ratio_on_issue_date": number(find_exactish(
            row, "indexRatioOnIssueDate", "indexRatio"
        )),
        "interest_rate_pct": number(find_exactish(
            row, "interestRate", "interestRatePct"
        )),
        "first_interest_payment_date": date_only(find_exactish(
            row, "firstInterestPaymentDate"
        )),
    }


def td_normalize(row, status):
    security_type = row.get("securityType")
    maturity = td_maturity_metadata(row)
    cash = td_cash_metadata(row, security_type)

    result = {
        "cusip": row.get("cusip"),
        "security_type": security_type,
        "security_term": row.get("securityTerm"),
        "cash_management_bill": yes_no(row.get("cashManagementBill")),
        "announcement_date": date_only(row.get("announcementDate")),
        "auction_date": date_only(first(row, "auctionDate", "competitiveAuctionCloseDate", "noncompetitiveAuctionCloseDate")),
        "issue_date": date_only(row.get("issueDate")),
        "maturity_date": date_only(row.get("maturityDate")),
        "offering_amt": number(row.get("offeringAmount")),
        "total_accepted": number(first(row, "totalAccepted", "grandTotalParAwarded")),
        "soma_accepted": number(first(row, "somaAccepted", "somaNoncompetitiveParAwarded")),
        "price_per_100": number(
            row.get("unadjustedPrice")
            or row.get("pricePer100")
            or row.get("highPrice")
        ),
        "status": status,
        **maturity,
        **cash,
    }

    if maturity["est_pub_held_mat_by_type_amt"] is not None:
        result["maturity_source"] = "treasurydirect-announcement"

    if result["total_accepted"] is not None and result["total_accepted"] > 0:
        result["status"] = "actual"

    return result


def first(row, *keys):
    for key in keys:
        v = row.get(key)
        if v is not None and str(v).strip().lower() not in ("", "null"):
            return v
    return None


def fiscal_normalize(row):
    accepted = number(first(row, "total_accepted", "total_accepted_amt"))
    offering = number(first(row, "offering_amt", "offering_amount"))
    soma = number(first(row, "soma_accepted", "soma_accepted_amt"))

    security_type = first(row, "security_type")
    tips = "tips" in str(security_type or "").lower() or str(row.get("inflation_index_security", "")).lower() in ("yes", "true", "1")

    unadj_price = number(first(
        row, "unadj_price", "price_per100", "price_per_100", "high_price"
    ))
    adj_price = number(first(row, "adj_price", "adjusted_price"))

    # FiscalData data dictionary names have varied by vintage. Canonicalize
    # to per-$100 here; TreasuryDirect values take precedence after merge.
    accrued100 = number(first(row, "accrued_interest_per_100", "accrued_int_per100"))
    unadj_ai1000 = number(first(
        row, "unadj_accrued_int", "unadjusted_accrued_interest_per_1000", "unadj_accrued_int_per1000", "accrued_int_per1000"
    ))
    adj_ai1000 = number(first(
        row, "adj_accrued_int", "adjusted_accrued_interest_per_1000", "adj_accrued_int_per1000"
    ))

    cash_price = (adj_price or unadj_price) if tips else (unadj_price or adj_price)
    if tips and adj_ai1000 is not None:
        cash_ai100 = adj_ai1000 / 10.0
    elif accrued100 is not None:
        cash_ai100 = accrued100
    elif unadj_ai1000 is not None:
        cash_ai100 = unadj_ai1000 / 10.0
    else:
        cash_ai100 = 0.0 if "bill" in str(security_type or "").lower() else None

    return {
        "cusip": first(row, "cusip"),
        "security_type": security_type,
        "security_term": first(row, "security_term"),
        "cash_management_bill": yes_no(first(row, "cash_management_bill_cmb", "cash_management_bill")),
        "announcement_date": date_only(first(row, "announcemt_date", "announcement_date")),
        "auction_date": date_only(first(row, "auction_date", "record_date")),
        "issue_date": date_only(first(row, "issue_date")),
        "maturity_date": date_only(first(row, "maturity_date")),
        "offering_amt": offering,
        "total_accepted": accepted,
        "soma_accepted": soma,
        "price_per_100": unadj_price,
        "adjusted_price": adj_price,
        "cash_price_per_100": cash_price,
        "cash_accrued_interest_per_100": cash_ai100,
        "cash_basis": "tips-adjusted" if tips else "nominal",
        "tips": tips,
        "index_ratio_on_issue_date": number(first(
            row, "index_ratio_on_issue_date", "index_ratio"
        )),
        "interest_rate_pct": number(first(row, "interest_rate", "interest_rate_pct", "int_rate")),
        "maturing_date": date_only(first(row, "mat_date", "maturing_date")),
        "est_pub_held_mat_by_type_amt": number(first(
            row, "est_pub_held_mat_by_type_amt"
        )),
        "soma_holdings_maturing": number(first(
            row, "soma_holdings", "soma_holdings_maturing"
        )),
        "maturity_source": (
            "fiscaldata"
            if first(row, "est_pub_held_mat_by_type_amt") is not None
            else None
        ),
        "reopening": first(row, "reopening"),
        "status": "actual" if accepted is not None and accepted > 0 else "tentative",
    }


def merge_rows(primary, extra):
    out = dict(primary)
    prefer_existing = {
        "security_type", "security_term", "auction_date", "issue_date", "maturity_date",
        "cash_management_bill", "announcement_date",
        "offering_amt", "total_accepted", "soma_accepted", "price_per_100", "interest_rate_pct", "tips",
        "maturing_date",
        "est_pub_held_mat_by_type_amt",
        "soma_holdings_maturing",
        "maturity_source",
        "cash_price_per_100",
        "cash_accrued_interest_per_100",
        "cash_basis",
        "index_ratio_on_issue_date",
    }

    for k, v in extra.items():
        if v is None:
            continue

        if k in prefer_existing and out.get(k) is not None:
            continue

        if k == "status" and out.get("status") == "actual":
            continue

        out[k] = v
    return out


def merge_announcement_into_result(result_row, announcement_row):
    out = dict(result_row)

    for key in (
        "maturing_date",
        "est_pub_held_mat_by_type_amt",
        "soma_holdings_maturing",
        "maturity_source",
    ):
        value = announcement_row.get(key)
        if value is not None:
            out[key] = value

    if out.get("offering_amt") is None and announcement_row.get("offering_amt") is not None:
        out["offering_amt"] = announcement_row["offering_amt"]

    return out


def chunks(items, n):
    for i in range(0, len(items), n):
        yield items[i:i+n]


def fetch_bill_history(start, end):
    """Fetch every bill auction, including reopenings, with bounded monthly searches.

    The 'auctioned' endpoint is a latest-security snapshot, not a historical auction
    ledger. Reject ignored filters, repeated pages and incomplete records.
    """
    if start > end or (end - start).days > 400:
        raise ValueError("Bill history range must be at most 400 days")
    found = {}
    cursor = start
    while cursor <= end:
        month_end = date(cursor.year, cursor.month, calendar.monthrange(cursor.year, cursor.month)[1])
        stop = min(month_end, end)
        seen_page = set()
        month_rows = 0
        for page in range(20):
            query = urllib.parse.urlencode({
                "format": "json", "type": "Bill",
                "dateFieldName": "competitiveAuctionCloseDate",
                "startDate": cursor.strftime("%m/%d/%Y"),
                "endDate": stop.strftime("%m/%d/%Y"),
                "pagesize": 100, "pagenum": page,
            })
            data = fetch_json(BILL_SEARCH_URL + "?" + query)
            if not isinstance(data, list) or len(data) > 100:
                raise RuntimeError("Invalid or oversized Treasury bill history response")
            signature = json.dumps(data, sort_keys=True, separators=(",", ":"))
            if data and signature in seen_page:
                raise RuntimeError("Treasury bill history pagination repeated a page")
            seen_page.add(signature)
            for item in data:
                row = td_normalize(item, "tentative")
                if (row["security_type"] != "Bill" or not re.fullmatch(r"[A-Z0-9]{9}", row["cusip"] or "")
                        or not row["auction_date"] or not cursor.isoformat() <= row["auction_date"] <= stop.isoformat()
                        or row["offering_amt"] is None or row["offering_amt"] < 0
                        or not isinstance(row["cash_management_bill"], bool) or not row["security_term"]):
                    raise RuntimeError("Treasury bill history has missing fields or ignored its date/type filter")
                key = (row["cusip"], row["auction_date"])
                if key in found:
                    raise RuntimeError("Duplicate auction in Treasury bill history")
                found[key] = row
                month_rows += 1
            if len(data) < 100:
                break
        else:
            raise RuntimeError("Treasury bill history exceeded pagination limit")
        if (stop - cursor).days >= 7 and month_rows == 0:
            raise RuntimeError("Empty Treasury bill history interval; refusing false zero issuance")
        cursor = stop + timedelta(days=1)
    return sorted(found.values(), key=lambda r: (r["auction_date"], r["cusip"]))


def bill_history_manifest(rows, start, end):
    return {"source": BILL_SEARCH_URL, "from": start.isoformat(), "through": end.isoformat(),
            "auctions": [{key: row[key] for key in ("cusip", "auction_date", "security_term",
                         "offering_amt", "cash_management_bill", "status")} for row in rows]}


def publish_bill_history(rows, start, end, url, token):
    """Write the completeness receipt only after every row is acknowledged."""
    for index, batch in enumerate(chunks(rows, POST_CHUNK_SIZE), start=1):
        _, result = post_json_retry(url, {"source": "treasurydirect-bill-history", "batch": index,
            "collected_at": datetime.now(timezone.utc).isoformat(), "auctions": batch}, token)
        if result.get("auctionAccepted") != len(batch) or result.get("skipped") != 0:
            raise RuntimeError("Treasury bill history batch was not fully accepted")
    _, result = post_json_retry(url, {"bill_history": bill_history_manifest(rows, start, end)}, token)
    if not result.get("bill_history_verified"):
        raise RuntimeError("Treasury bill history completeness was not verified")
    return result


# ---------------------------------------------------------------------
# Coupon schedule
# ---------------------------------------------------------------------

def nth_weekday(year, month, weekday, n):
    d = date(year, month, 1)
    delta = (weekday - d.weekday()) % 7
    return d + timedelta(days=delta + 7 * (n - 1))


def last_weekday(year, month, weekday):
    d = date(year, month, calendar.monthrange(year, month)[1])
    delta = (d.weekday() - weekday) % 7
    return d - timedelta(days=delta)


def observed_fixed(year, month, day):
    d = date(year, month, day)
    if d.weekday() == 5:
        return d - timedelta(days=1)
    if d.weekday() == 6:
        return d + timedelta(days=1)
    return d


def fed_holidays(year):
    holidays = {
        observed_fixed(year, 1, 1),
        nth_weekday(year, 1, 0, 3),   # MLK
        nth_weekday(year, 2, 0, 3),   # Washington's Birthday
        last_weekday(year, 5, 0),     # Memorial
        observed_fixed(year, 6, 19),  # Juneteenth
        observed_fixed(year, 7, 4),   # Independence
        nth_weekday(year, 9, 0, 1),   # Labor
        nth_weekday(year, 10, 0, 2),  # Columbus
        observed_fixed(year, 11, 11), # Veterans
        nth_weekday(year, 11, 3, 4),  # Thanksgiving
        observed_fixed(year, 12, 25), # Christmas
    }

    # A Saturday Jan 1 can be observed on Dec 31 of the previous year.
    next_new_year_obs = observed_fixed(year + 1, 1, 1)
    if next_new_year_obs.year == year:
        holidays.add(next_new_year_obs)

    return holidays


def next_fed_business_day(d):
    holidays = fed_holidays(d.year) | fed_holidays(d.year + 1)
    while d.weekday() >= 5 or d in holidays:
        d += timedelta(days=1)
    return d


def fixed_coupon_scheduled_on(d, maturity):
    if d.day != maturity.day:
        return False
    months = (maturity.year - d.year) * 12 + (maturity.month - d.month)
    return months >= 0 and months % 6 == 0


def coupon_payment_dates(maturity, start, end, stated_dates=None):
    stated = [value for value in (stated_dates or []) if value not in (None, "", "null")]
    if stated:
        out = set()
        for value in stated:
            if not re.fullmatch(r"\d{2}/\d{2}", str(value)):
                raise RuntimeError("Invalid MSPD interest payment date")
            month, day = map(int, value.split('/'))
            for year in range(start.year - 1, end.year + 1):
                if month == 2 and day == 29 and not calendar.isleap(year):
                    scheduled = date(year, 2, 28)
                else:
                    scheduled = date(year, month, day)
                paid = next_fed_business_day(scheduled)
                if scheduled <= maturity and start <= paid <= end:
                    out.add(paid)
        return sorted(out)
    # Check a few days before the requested range because a scheduled
    # weekend/holiday payment can roll into the range.
    scan_start = start - timedelta(days=4)
    d = scan_start
    out = set()

    while d <= end:
        if fixed_coupon_scheduled_on(d, maturity):
            paid = next_fed_business_day(d)
            if start <= paid <= end:
                out.add(paid)
        d += timedelta(days=1)

    return sorted(out)


def parse_latest_soma_date(body):
    candidates = []

    def walk(obj):
        if isinstance(obj, dict):
            for v in obj.values():
                walk(v)
        elif isinstance(obj, list):
            for v in obj:
                walk(v)
        elif isinstance(obj, str):
            d = date_only(obj)
            if d:
                candidates.append(d)

    walk(body)
    return max(candidates) if candidates else None


def extract_soma_holdings(body):
    if not isinstance(body, dict):
        return []
    soma = body.get("soma")
    if isinstance(soma, dict) and isinstance(soma.get("holdings"), list):
        return soma["holdings"]

    # Defensive recursive fallback.
    stack = [body]
    while stack:
        x = stack.pop()
        if isinstance(x, dict):
            if isinstance(x.get("holdings"), list):
                return x["holdings"]
            stack.extend(x.values())
        elif isinstance(x, list):
            stack.extend(x)
    return []


def first_semantic(row, *needles):
    for key, value in row.items():
        nk = normalized_key(key)
        if all(n in nk for n in needles):
            return value
    return None


def mspd_cusip(row):
    value = str(
        first(row, "cusip", "cusip_number", "cusip_nbr", "security_class2_desc")
        or first_semantic(row, "cusip")
        or ""
    ).strip()
    return value if re.fullmatch(r"[A-Z0-9]{9}", value) else ""


def mspd_class(row):
    return str(
        first(row, "security_class1_desc", "security_class_desc")
        or first_semantic(row, "security", "class")
        or ""
    ).strip()


def build_coupon_schedule():
    latest_url = (
        MSPD_BASE
        + "?fields=record_date&sort=-record_date&page%5Bsize%5D=1"
    )
    latest_body = fetch_json(latest_url)
    latest_rows = latest_body.get("data", []) if isinstance(latest_body, dict) else []
    if not latest_rows:
        raise RuntimeError("MSPD latest record date missing")

    mspd_date = date_only(latest_rows[0].get("record_date"))
    if not mspd_date:
        raise RuntimeError("MSPD latest record date invalid")

    query = urllib.parse.urlencode({
        "filter": f"record_date:eq:{mspd_date}",
        "page[size]": "10000",
    })
    mspd_body = fetch_json(MSPD_BASE + "?" + query)
    mspd_rows = mspd_body.get("data", []) if isinstance(mspd_body, dict) else []
    if not mspd_rows:
        raise RuntimeError("MSPD inventory is empty; coupon zero is unverified")

    soma_latest_body = fetch_json(NYFED_SOMA_LATEST)
    soma_as_of = parse_latest_soma_date(soma_latest_body)
    if not soma_as_of:
        raise RuntimeError("NY Fed SOMA latest as-of date missing")

    soma_body = fetch_json(NYFED_SOMA_BY_DATE.format(date=soma_as_of))
    soma_rows = extract_soma_holdings(soma_body)
    if not soma_rows:
        raise RuntimeError("SOMA inventory is empty; public coupon amount is unverified")

    soma_by_cusip = {}
    for row in soma_rows:
        cusip = str(
            row.get("cusip")
            or first_semantic(row, "cusip")
            or ""
        ).strip()
        if not cusip:
            continue

        par = number(
            row.get("parValue")
            or row.get("par_value")
            or first_semantic(row, "par", "value")
        ) or 0.0
        inflation = number(
            row.get("inflationCompensation")
            or row.get("inflation_compensation")
            or first_semantic(row, "inflation", "compensation")
        ) or 0.0

        soma_by_cusip[cusip] = {
            "par_usd": par,
            "inflation_usd": inflation,
        }

    today_ny = datetime.now(ZoneInfo("America/New_York")).date()
    start = today_ny
    end = start + timedelta(days=COUPON_HORIZON_DAYS)

    schedule = {
        (start + timedelta(days=i)).isoformat(): {
            "date": (start + timedelta(days=i)).isoformat(),
            "coupon_payments_bn": 0.0,
            "notes_bonds_bn": 0.0,
            "tips_bn": 0.0,
            "securities_count": 0,
            "coverage": "notes-bonds-tips-ex-soma",
            "mspd_record_date": mspd_date,
            "soma_as_of": soma_as_of,
            "frn_included": False,
        }
        for i in range((end - start).days + 1)
    }

    used = 0
    modeled_securities = 0
    skipped_no_cusip = 0
    skipped_no_rate = 0

    for row in mspd_rows:
        cls = mspd_class(row).lower()

        is_note = "note" in cls and "floating" not in cls
        is_bond = "bond" in cls
        is_tips = "inflation" in cls or "tips" in cls
        is_frn = "floating" in cls or "frn" in cls

        if is_frn:
            # Exact FRN coupon requires the daily 13-week bill index over the
            # accrual period. Keep it out rather than inject a rough proxy.
            continue
        if not (is_note or is_bond or is_tips):
            continue

        cusip = mspd_cusip(row)
        if not cusip:
            skipped_no_cusip += 1
            continue

        maturity_s = date_only(
            first(row, "maturity_date")
            or first_semantic(row, "maturity", "date")
        )
        if not maturity_s:
            continue

        try:
            maturity = date.fromisoformat(maturity_s)
        except ValueError:
            continue

        coupon_rate = number(
            first(row, "interest_rate_pct", "interest_rate")
            or first_semantic(row, "interest", "rate")
        )
        if coupon_rate is None:
            skipped_no_rate += 1
            continue

        outstanding_mil = number(
            first(row, "outstanding_amt", "current_month_outstanding_amt")
            or first_semantic(row, "outstanding", "amt")
        )
        if outstanding_mil is None or outstanding_mil <= 0:
            continue

        total_outstanding_usd = outstanding_mil * 1_000_000.0

        soma = soma_by_cusip.get(cusip, {"par_usd": 0.0, "inflation_usd": 0.0})
        soma_usd = soma["par_usd"] + (soma["inflation_usd"] if is_tips else 0.0)

        public_outstanding_usd = max(total_outstanding_usd - soma_usd, 0.0)
        if public_outstanding_usd <= 0:
            continue

        coupon_bn = (
            public_outstanding_usd
            * (coupon_rate / 100.0)
            / 2.0
            / 1_000_000_000.0
        )
        modeled_securities += 1
        if coupon_bn <= 0:
            continue

        payment_dates = coupon_payment_dates(maturity, start, end, [row.get(f"interest_pay_date_{i}") for i in range(1,5)])
        for paid in payment_dates:
            key = paid.isoformat()
            if key not in schedule:
                continue
            schedule[key]["coupon_payments_bn"] += coupon_bn
            if is_tips:
                schedule[key]["tips_bn"] += coupon_bn
            else:
                schedule[key]["notes_bonds_bn"] += coupon_bn
            schedule[key]["securities_count"] += 1
            used += 1

    if not modeled_securities:
        raise RuntimeError("No MSPD securities could be modeled; refusing an all-zero coupon schedule")
    rows = []
    for d in sorted(schedule):
        item = schedule[d]
        item["modeled_securities_count"] = modeled_securities
        for field in ("coupon_payments_bn", "notes_bonds_bn", "tips_bn"):
            item[field] = round(item[field], 6)
        rows.append(item)

    return {
        "rows": rows,
        "mspd_record_date": mspd_date,
        "soma_as_of": soma_as_of,
        "mspd_rows": len(mspd_rows),
        "soma_rows": len(soma_rows),
        "coupon_events": used,
        "modeled_securities_count": modeled_securities,
        "skipped_no_cusip": skipped_no_cusip,
        "skipped_no_rate": skipped_no_rate,
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--dry-run', action='store_true')
    parser.add_argument('--output', type=Path)
    args = parser.parse_args()
    if not args.dry_run and not INGEST_URL:
        print("TREASURY_INGEST_URL is missing", file=sys.stderr)
        return 2
    if not args.dry_run and not INGEST_TOKEN:
        print("TREASURY_INGEST_TOKEN is missing", file=sys.stderr)
        return 2

    auctioned = fetch_json(AUCTIONED_URL)
    announced = fetch_json(ANNOUNCED_URL)
    if not isinstance(auctioned, list) or not isinstance(announced, list):
        raise RuntimeError("TreasuryDirect response schema is invalid")

    dedup = {}
    for item in auctioned if isinstance(auctioned, list) else []:
        row = td_normalize(item, "actual")
        if row["cusip"] and row["auction_date"]:
            dedup[(row["cusip"], row["auction_date"])] = row

    for item in announced if isinstance(announced, list) else []:
        row = td_normalize(item, "tentative")
        if not row["cusip"] or not row["auction_date"]:
            continue

        key = (row["cusip"], row["auction_date"])
        old = dedup.get(key)

        if old is None:
            dedup[key] = row
        elif old.get("status") == "actual":
            dedup[key] = merge_announcement_into_result(old, row)
        else:
            dedup[key] = merge_rows(old, row)

    td_valid = len(dedup)
    if not td_valid:
        raise RuntimeError("TreasuryDirect returned records but none had a valid CUSIP and auction date")
    today_ny = datetime.now(ZoneInfo("America/New_York")).date()
    bill_start = today_ny - timedelta(days=45)
    bill_rows = None
    bill_error = None
    try:
        bill_rows = fetch_bill_history(bill_start, today_ny)
    except Exception as exc:
        # Keep the existing auction/coupon ingestion working, but report the new
        # history failure and never certify an incomplete archive.
        bill_error = str(exc)
    for row in bill_rows or []:
        key = (row["cusip"], row["auction_date"])
        dedup[key] = merge_rows(row, dedup.get(key, {}))
    fiscal_count = 0
    fiscal_error = None
    try:
        body = fetch_json(FISCALDATA_URL)
        fiscal_rows = body.get("data", []) if isinstance(body, dict) else []
        fiscal_count = len(fiscal_rows)

        for item in fiscal_rows:
            rich = fiscal_normalize(item)
            if not rich["cusip"] or not rich["auction_date"]:
                continue
            key = (rich["cusip"], rich["auction_date"])
            if key in dedup:
                dedup[key] = merge_rows(dedup[key], rich)
            else:
                dedup[key] = rich
    except Exception as e:
        fiscal_error = str(e)

    coupon = None
    coupon_error = None
    try:
        coupon = build_coupon_schedule()
    except Exception as e:
        coupon_error = str(e)

    all_rows = list(dedup.values())
    latest_auction = max((r['auction_date'] for r in all_rows), default=None)
    if not latest_auction or date.fromisoformat(latest_auction) < today_ny - timedelta(days=7):
        raise RuntimeError(f"Treasury auction snapshot is stale: latest auction {latest_auction}")
    if date.fromisoformat(latest_auction) > today_ny + timedelta(days=31):
        raise RuntimeError("Treasury auction date is unexpectedly far in the future")
    if args.dry_run:
        payload = {"source":"github-actions-treasury", "collected_at":datetime.now(timezone.utc).isoformat(),
                   "auctions":all_rows, "coupon_schedule":coupon['rows'] if coupon else [],
                   "bill_history":bill_history_manifest(bill_rows,bill_start,today_ny) if bill_rows is not None else None,
                   "diagnostics":{"td_valid_rows":td_valid,"latest_auction":latest_auction,
                                  "coupon_error":coupon_error,"fiscal_error":fiscal_error,"bill_history_error":bill_error}}
        if args.output:
            args.output.write_text(json.dumps(payload, indent=2), encoding='utf-8')
        print(json.dumps({"dry_run":True,"auction_rows":len(all_rows),"td_valid_rows":td_valid,
                          "latest_auction":latest_auction,"coupon_error":coupon_error,"bill_history_error":bill_error,
                          "modeled_securities_count":coupon.get('modeled_securities_count') if coupon else None,
                          "coupon_events":coupon.get('coupon_events') if coupon else None}, indent=2))
        return 1 if coupon_error or bill_error else 0
    total_accepted = 0
    total_skipped = 0
    responses = []

    for idx, batch in enumerate(chunks(all_rows, POST_CHUNK_SIZE), start=1):
        payload = {
            "source": "github-actions-treasury",
            "collected_at": datetime.now(timezone.utc).isoformat(),
            "batch": idx,
            "auctions": batch,
        }
        status, result = post_json_retry(INGEST_URL, payload, INGEST_TOKEN)
        if result.get("auctionAccepted") != len(batch) or result.get("skipped") != 0:
            raise RuntimeError("Treasury auction batch was not fully accepted")
        responses.append({"batch": idx, "status": status, "result": result})
        total_accepted += int(result.get("accepted", 0))
        total_skipped += int(result.get("skipped", 0))

    bill_receipt = None
    if bill_rows is not None:
        try:
            _, bill_receipt = post_json_retry(INGEST_URL,
                {"bill_history": bill_history_manifest(bill_rows, bill_start, today_ny)}, INGEST_TOKEN)
            if not bill_receipt.get("bill_history_verified"):
                raise RuntimeError("Treasury bill history completeness was not verified")
        except Exception as exc:
            bill_error = str(exc)

    coupon_response = None
    if coupon is not None:
        payload = {
            "source": "github-actions-treasury",
            "collected_at": datetime.now(timezone.utc).isoformat(),
            "auctions": [],
            "coupon_schedule": coupon["rows"],
        }
        status, coupon_response = post_json_retry(
            INGEST_URL, payload, INGEST_TOKEN
        )

    print(json.dumps({
        "treasurydirect_auctioned_rows":
            len(auctioned) if isinstance(auctioned, list) else 0,
        "treasurydirect_announced_rows":
            len(announced) if isinstance(announced, list) else 0,
        "fiscaldata_rows": fiscal_count,
        "fiscaldata_error": fiscal_error,
        "bill_history_rows": len(bill_rows) if bill_rows is not None else None,
        "bill_history_error": bill_error,
        "bill_history_receipt": bill_receipt,
        "dedup_rows": len(all_rows),
        "maturity_metadata_rows": sum(
            1 for row in all_rows
            if row.get("maturity_source") == "treasurydirect-announcement"
            and row.get("est_pub_held_mat_by_type_amt") is not None
        ),
        "cash_metadata_rows": sum(
            1 for row in all_rows
            if row.get("cash_price_per_100") is not None
        ),
        "coupon_schedule_error": coupon_error,
        "coupon_schedule": None if coupon is None else {
            "mspd_record_date": coupon["mspd_record_date"],
            "soma_as_of": coupon["soma_as_of"],
            "mspd_rows": coupon["mspd_rows"],
            "soma_rows": coupon["soma_rows"],
            "coupon_events": coupon["coupon_events"],
            "days": len(coupon["rows"]),
            "skipped_no_cusip": coupon["skipped_no_cusip"],
            "skipped_no_rate": coupon["skipped_no_rate"],
        },
        "coupon_ingest_response": coupon_response,
        "batches": len(responses),
        "accepted": total_accepted,
        "skipped": total_skipped,
        "responses": responses,
    }, indent=2))

    return 1 if coupon_error or bill_error else 0


if __name__ == "__main__":
    raise SystemExit(main())
