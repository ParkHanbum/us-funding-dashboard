import importlib.util
import json
from pathlib import Path
import sys
import unittest
from datetime import date
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('treasury', ROOT / 'scripts/treasury_collector.py')
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)


class TreasurySourceTests(unittest.TestCase):
    def test_current_treasurydirect_result_and_legacy_fields(self):
        row = {'cusip':'912797VZ7','securityType':'Bill','securityTerm':'4-Week',
               'competitiveAuctionCloseDate':'2026-10-29T00:00:00','issueDate':'2026-11-03T00:00:00',
               'grandTotalParAwarded':'120859718900','somaNoncompetitiveParAwarded':'5859394300',
               'offeringAmount':'115000000000','privateHoldings':'254590471200',
               'somaHoldings':'15285376300','maturingDate':'2026-11-03T00:00:00','highPrice':'99.7'}
        r = m.td_normalize(row, 'actual')
        self.assertEqual(r['auction_date'], '2026-10-29')
        self.assertAlmostEqual(r['total_accepted'] - r['soma_accepted'], 115000324600)
        self.assertEqual(r['est_pub_held_mat_by_type_amt'], 254590471200)
        self.assertEqual(r['maturity_source'], 'treasurydirect-announcement')
        self.assertEqual(r['cash_accrued_interest_per_100'], 0)
        old = m.td_normalize({'cusip':'912000001','auctionDate':'2026-10-29','totalAccepted':'10','somaAccepted':'0'}, 'actual')
        self.assertEqual(old['total_accepted'], 10)
        self.assertEqual(old['soma_accepted'], 0)

    def test_cash_accrual_uses_declared_100_or_1000_denominator(self):
        for denom, expected in [('1000', .026934), ('100', .26934)]:
            r = m.td_cash_metadata({'highPrice':'99.5','pricePerAmount':'100',
                'accruedInterest':'.26934','accruedInterestPerAmount':denom}, 'Note')
            self.assertAlmostEqual(r['cash_accrued_interest_per_100'], expected)
        self.assertIsNone(m.td_cash_metadata({'highPrice':'99'}, 'Note')['cash_accrued_interest_per_100'])
        r=m.td_cash_metadata({'unadjustedPrice':'null','highPrice':'99',
            'accruedInterest':'null','unadjustedAccruedInterest':'3','accruedInterestPerAmount':'1000'},'Note')
        self.assertEqual(r['cash_price_per_100'],99)
        self.assertEqual(r['cash_accrued_interest_per_100'],.3)

    def test_tips_adjusted_values_have_priority(self):
        r = m.td_cash_metadata({'inflationProtected':'Yes','accruedInterest':'2',
            'adjustedAccruedInterest':'3','accruedInterestPerAmount':'1000',
            'unadjustedPrice':'99','adjustedPrice':'102'}, 'Note')
        self.assertEqual(r['cash_price_per_100'], 102)
        self.assertEqual(r['cash_accrued_interest_per_100'], .3)

    def test_missing_numbers_and_invalid_dates_stay_unavailable(self):
        for value in [None, '', 'null', 'NaN', 'Infinity']:
            self.assertIsNone(m.number(value))
        self.assertEqual(m.number('0'), 0)
        self.assertIsNone(m.date_only('2026-02-30'))
        r=m.td_normalize({'cusip':'912000001','competitiveAuctionCloseDate':'2026-10-29'},'tentative')
        self.assertIsNone(r['total_accepted']); self.assertIsNone(r['est_pub_held_mat_by_type_amt'])

    def test_older_fiscal_values_cannot_overwrite_primary_treasury(self):
        r=m.merge_rows({'issue_date':'2026-11-02','total_accepted':100,'status':'actual'},
            {'issue_date':'2026-10-31','total_accepted':80,'status':'tentative','cash_price_per_100':99})
        self.assertEqual(r['issue_date'], '2026-11-02');self.assertEqual(r['total_accepted'],100)
        self.assertEqual(r['cash_price_per_100'],99);self.assertEqual(r['status'],'actual')

    def test_mspd_cusip_column_and_totals(self):
        self.assertEqual(m.mspd_cusip({'security_class2_desc':'91282CJC6'}),'91282CJC6')
        self.assertEqual(m.mspd_cusip({'security_class2_desc':'Total Notes'}),'')

    def test_stated_month_end_payment_rolls_to_monday(self):
        # An April-30 maturity must still use the explicit October-31 coupon date.
        dates=m.coupon_payment_dates(date(2030,4,30),date(2026,10,31),date(2026,11,7),['04/30','10/31'])
        self.assertEqual(dates,[date(2026,11,2)])

    def test_invalid_schema_is_a_failure_not_a_successful_empty_update(self):
        with patch.object(m,'fetch_json',return_value=[{'cusip':'912000001','unrecognizedDate':'2026-10-29'}]), patch.object(sys,'argv',['collector','--dry-run']):
            with self.assertRaisesRegex(RuntimeError, 'none had a valid'):
                m.main()

    def test_empty_inventory_cannot_publish_zero_coupon_schedule(self):
        responses=[{'data':[{'record_date':'2026-09-30'}]},{'data':[]}]
        with patch.object(m,'fetch_json',side_effect=responses):
            with self.assertRaisesRegex(RuntimeError, 'inventory is empty'):
                m.build_coupon_schedule()

    def test_no_recognized_instruments_cannot_publish_zero_coupon_schedule(self):
        responses=[{'data':[{'record_date':'2026-09-30'}]},
                   {'data':[{'security_class1_desc':'Notes','security_class2_desc':'bad'}]},
                   {'soma':{'asOfDates':['2026-10-28']}}, {'soma':{'holdings':[{'cusip':'912000001','parValue':'1'}]}}]
        with patch.object(m,'fetch_json',side_effect=responses):
            with self.assertRaisesRegex(RuntimeError, 'No MSPD securities'):
                m.build_coupon_schedule()

if __name__=='__main__': unittest.main()
