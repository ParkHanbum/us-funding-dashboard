import importlib.util
import contextlib
import io
import sys
from datetime import date
from pathlib import Path
import unittest
from unittest.mock import patch
from urllib.parse import parse_qs, urlparse

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('bill_collector', ROOT/'scripts/treasury_collector.py')
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)


def source_row(day='2026-11-25', **extra):
    return {'cusip':'912000001','securityType':'Bill','securityTerm':'4-Week',
            'originalSecurityTerm':'17-Week','competitiveAuctionCloseDate':day,
            'offeringAmount':'100000000000','cashManagementBill':'No',
            'grandTotalParAwarded':'110000000000',**extra}


class BillHistoryTests(unittest.TestCase):
    def test_history_failure_still_updates_existing_auctions_and_coupons(self):
        today=m.datetime.now(m.ZoneInfo('America/New_York')).date().isoformat()
        coupon={'rows':[{'date':today,'coupon_payments_bn':0,'modeled_securities_count':1}],
                'mspd_record_date':today,'soma_as_of':today,'mspd_rows':1,'soma_rows':1,
                'coupon_events':0,'skipped_no_cusip':0,'skipped_no_rate':0}
        def fetch(url):
            if url==m.AUCTIONED_URL:return [source_row(today)]
            if url==m.ANNOUNCED_URL:return []
            if url==m.FISCALDATA_URL:return {'data':[]}
            raise AssertionError('Unexpected source request')
        def publish(url,payload,token):
            count=len(payload.get('auctions',[]))
            return 200,{'accepted':count+len(payload.get('coupon_schedule',[])),
                        'auctionAccepted':count,'skipped':0}
        with patch.object(m,'fetch_json',side_effect=fetch), patch.object(m,'fetch_bill_history',side_effect=RuntimeError('unit history outage')), \
             patch.object(m,'build_coupon_schedule',return_value=coupon), patch.object(m,'post_json_retry',side_effect=publish) as posts, \
             patch.object(m,'INGEST_URL','http://localhost/unit-only'), patch.object(m,'INGEST_TOKEN','unit-only'), \
             patch.object(sys,'argv',['collector']), contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(m.main(),1)
        payloads=[call.args[1] for call in posts.call_args_list]
        self.assertTrue(any(p.get('auctions') for p in payloads))
        self.assertTrue(any(p.get('coupon_schedule') for p in payloads))
        self.assertFalse(any(p.get('bill_history') for p in payloads))

    def test_monthly_queries_use_current_date_field_and_preserve_reopenings(self):
        seen=[]
        def fetch(url):
            query=parse_qs(urlparse(url).query);seen.append(query)
            start=query['startDate'][0]
            day={'10/25/2026':'2026-10-26','11/01/2026':'2026-11-02','12/01/2026':'2026-12-01'}[start]
            return [source_row(day)]
        with patch.object(m,'fetch_json',side_effect=fetch):
            rows=m.fetch_bill_history(date(2026,10,25),date(2026,12,6))
        self.assertEqual(len(rows),3)
        self.assertTrue(all(q['dateFieldName']==['competitiveAuctionCloseDate'] for q in seen))
        self.assertTrue(all(r['cash_management_bill'] is False for r in rows))
        self.assertTrue(all(r['security_term']=='4-Week' for r in rows))
        self.assertTrue(all(r['status']=='actual' for r in rows))

    def test_cmb_flag_has_priority_over_standard_tenor(self):
        row=m.td_normalize(source_row(cashManagementBill='Yes'),'tentative')
        self.assertTrue(row['cash_management_bill'])
        self.assertEqual(row['status'],'actual')
        self.assertFalse(m.fiscal_normalize({'cash_management_bill_cmb':'No'})['cash_management_bill'])

    def test_ignored_date_filter_missing_amount_and_missing_cmb_flag_fail_closed(self):
        for row in [source_row('2026-10-01'),source_row(offeringAmount='null'),source_row(cashManagementBill='')]:
            with self.subTest(row=row), patch.object(m,'fetch_json',return_value=[row]):
                with self.assertRaisesRegex(RuntimeError,'missing fields|ignored'):
                    m.fetch_bill_history(date(2026,11,1),date(2026,11,30))

    def test_empty_full_month_cannot_become_zero_issuance(self):
        with patch.object(m,'fetch_json',return_value=[]):
            with self.assertRaisesRegex(RuntimeError,'Empty Treasury bill history'):
                m.fetch_bill_history(date(2026,11,1),date(2026,11,30))

    def test_repeated_full_pages_are_rejected(self):
        page=[source_row(cusip=f'9{i:08d}') for i in range(100)]
        with patch.object(m,'fetch_json',return_value=page):
            with self.assertRaisesRegex(RuntimeError,'repeated a page'):
                m.fetch_bill_history(date(2026,11,1),date(2026,11,30))

    def test_partial_ingest_cannot_publish_a_completeness_receipt(self):
        rows=[m.td_normalize(source_row(),'actual')]
        with patch.object(m,'post_json_retry',return_value=(200,{'auctionAccepted':0,'skipped':1})) as post:
            with self.assertRaisesRegex(RuntimeError,'not fully accepted'):
                m.publish_bill_history(rows,date(2026,11,1),date(2026,11,30),'http://localhost','unit-only')
        self.assertEqual(post.call_count,1)
        self.assertNotIn('bill_history',post.call_args.args[1])

    def test_successful_ingest_publishes_receipt_after_all_batches(self):
        rows=[m.td_normalize(source_row(cusip=f'9{i:08d}'),'actual') for i in range(21)]
        def post(url,payload,token):
            if 'bill_history' in payload:return 200,{'bill_history_verified':True}
            return 200,{'auctionAccepted':len(payload['auctions']),'skipped':0}
        with patch.object(m,'post_json_retry',side_effect=post) as calls:
            m.publish_bill_history(rows,date(2026,11,1),date(2026,11,30),'http://localhost','unit-only')
        self.assertEqual(calls.call_count,3)
        self.assertEqual(len(calls.call_args.args[1]['bill_history']['auctions']),21)


if __name__=='__main__':unittest.main()
