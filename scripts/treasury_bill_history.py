#!/usr/bin/env python3
"""Preview historical bill auctions; ingestion requires an explicit --ingest flag."""
import argparse
import json
import os
from datetime import date, datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo
from treasury_collector import fetch_bill_history, bill_history_manifest, publish_bill_history, date_only


def main():
    today = datetime.now(ZoneInfo("America/New_York")).date()
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--start", default=(today-timedelta(days=today.weekday()+51*7)).isoformat())
    parser.add_argument("--end", default=today.isoformat())
    parser.add_argument("--output", type=Path)
    parser.add_argument("--ingest", action="store_true", help="Write verified auctions to TREASURY_INGEST_URL")
    args = parser.parse_args()
    start = date_only(args.start)
    end = date_only(args.end)
    if start != args.start or end != args.end:
        parser.error("Dates must be valid YYYY-MM-DD values")
    start, end = date.fromisoformat(start), date.fromisoformat(end)
    if end > today:
        parser.error("Historical coverage cannot include future dates")
    url = os.environ.get("TREASURY_INGEST_URL", "").strip()
    token = os.environ.get("TREASURY_INGEST_TOKEN", "").strip()
    if args.ingest and (not url or not token):
        parser.error("Ingestion URL and token are required for --ingest")
    rows = fetch_bill_history(start, end)
    payload = {"source":"treasurydirect-bill-history","auctions":rows,
               "bill_history":bill_history_manifest(rows,start,end)}
    if args.output:
        args.output.write_text(json.dumps(payload,indent=2),encoding="utf-8")
    receipt = publish_bill_history(rows,start,end,url,token) if args.ingest else None
    print(json.dumps({"preview_only":not args.ingest,"from":start.isoformat(),"through":end.isoformat(),
        "auctions":len(rows),"cash_management_auctions":sum(row["cash_management_bill"] for row in rows),
        "offering_bn":round(sum(row["offering_amt"] for row in rows)/1e9,3),
        "receipt":receipt,"output":str(args.output) if args.output else None},indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
