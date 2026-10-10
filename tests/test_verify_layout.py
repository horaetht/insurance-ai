"""Machine verification layout and rules on synthetic pages (#73). Runs in CI without any PDF: a fake page carries
positioned characters, the way pdfplumber reports them. Real layouts are covered by tests/test_verify_real_pdfs.py."""
import unittest

from scripts.product_ingestion.verify import rules
from scripts.product_ingestion.verify.layout import PageLayout

SIZE = 9.0


class FakePage:
    def __init__(self, chars, bbox=(0, 0, 595, 842), tables=()):
        self.chars, self.bbox, self._tables = chars, bbox, list(tables)

    def extract_tables(self):
        return self._tables


def put(chars, text, x, top):
    """Places text from x at top; CJK characters are 9 pt wide, ASCII 5 pt."""
    for char in text:
        width = 5.0 if ord(char) < 128 else 9.0
        if char.strip():
            chars.append({"text": char, "x0": x, "x1": x + width, "top": top, "size": SIZE})
        x += width
    return x


def raised(chars, digits, units, x, top):
    """Digits drawn 7.2 pt above their CJK units, interleaved: '15' '日至' '65' '歲'."""
    for digit, unit in zip(digits, units):
        x = put(chars, digit, x, top - 7.2)
        x = put(chars, unit, x, top)
    return x


def summary_page(*, macau_twenty_five="50", with_offpage=False):
    chars = []
    put(chars, "保費繳付期", 36, 100)
    for x, (n, unit) in zip((110, 200, 290), (("10", "年"), ("20", "年"), ("25", "年"))):
        raised(chars, [n], [unit], x, 100)
    put(chars, "投保年齡", 36, 130)
    put(chars, "香港", 74, 140)
    for x, hi in zip((110, 200, 290), ("75", "70", "65")):
        raised(chars, ["15", hi], ["日-", "歲"], x, 140)
    put(chars, "澳門", 74, 160)
    for x, hi in zip((110, 200, 290), ("70", "60", macau_twenty_five)):
        raised(chars, ["15", hi], ["日-", "歲"], x, 160)
    put(chars, "保障年期", 36, 190)
    put(chars, "終身", 110, 190)
    if with_offpage:
        put(chars, "投保年齡", -400, 130)
        put(chars, "99-99", -300, 130)
    return FakePage(chars)


class Layouts:
    def __init__(self, page):
        self._page = PageLayout(page)

    def page(self, document, number):
        return self._page


def entry_fact(hi, term, region, lo=15):
    return {"min": {"value": lo, "unit": "days"}, "max": {"value": hi, "unit": "years"}}, {"premium_payment_term": term, "issue_region": region}


class LayoutTest(unittest.TestCase):
    def test_raised_digits_rejoin_their_units(self):
        layout = PageLayout(summary_page())
        texts = [line.text for line in layout.lines]
        self.assertIn("投保年齡", texts)
        self.assertTrue(any("15日-75歲" in t for t in texts), texts)
        self.assertFalse(any(t.replace(" ", "").isdigit() for t in texts), "a digits-only line was left behind")

    def test_digits_that_would_overlap_other_text_stay_apart(self):
        chars = []
        put(chars, "12", 110, 92.8)  # 7.2 above, but on top of the CJK text below
        put(chars, "終身保障", 108, 100)
        lines = PageLayout(FakePage(chars)).lines
        self.assertEqual(len(lines), 2)

    def test_offpage_content_is_ignored(self):
        layout = PageLayout(summary_page(with_offpage=True))
        self.assertTrue(all(t.x0 >= -1 for line in layout.lines for t in line.tokens))


class RowRulesTest(unittest.TestCase):
    def row(self, page, fact_type="entry_age"):
        return rules.find_row(Layouts(page), fact_type, "synthetic.pdf", 1)

    def test_conditions_come_from_column_headers_and_region_sub_rows(self):
        entries = rules.expected_entries(self.row(summary_page()))
        keys = {(c["issue_region"], c["premium_payment_term"], v["max"]["value"]) for c, v in entries}
        self.assertEqual(keys, {("HK", "10_years", 75), ("HK", "20_years", 70), ("HK", "25_years", 65),
                                ("MO", "10_years", 70), ("MO", "20_years", 60), ("MO", "25_years", 50)})
        self.assertTrue(all(v["min"] == {"value": 15, "unit": "days"} for _, v in entries))

    def test_payment_term_row_and_coverage_row(self):
        self.assertEqual(rules.payment_term_entries(self.row(summary_page(), "premium_payment_term")),
                         [({}, {"options": ["10_years", "20_years", "25_years"]})])
        self.assertEqual(rules.expected_entries(self.row(summary_page(), "coverage_term")), [({}, {"type": "whole_of_life"})])

    def test_identical_columns_need_no_condition_and_differing_ones_do(self):
        page = summary_page()
        row = self.row(page)
        self.assertTrue(row.columns_differ)
        chars = []
        put(chars, "投保年齡", 36, 130)
        put(chars, "18-60", 110, 130)
        single = rules.find_row(Layouts(FakePage(chars)), "entry_age", "s.pdf", 1)
        self.assertEqual(rules.expected_entries(single), [({}, {"min": {"value": 18, "unit": "years"}, "max": {"value": 60, "unit": "years"}})])

    def test_unparseable_cells_give_no_expectation(self):
        chars = []
        put(chars, "投保年齡", 36, 130)
        put(chars, "請參閱保單條款", 110, 130)
        row = rules.find_row(Layouts(FakePage(chars)), "entry_age", "s.pdf", 1)
        self.assertIsNone(rules.expected_entries(row))

    def test_ruled_table_with_plan_role_columns(self):
        table = [["", "計劃一覽", ""], ["", "基本計劃", "基本計劃附加保障"], ["最低名義金額", "100,000港元", "(1)基本計劃的名義金額;或(2)100,000港元以較低者為準"]]
        row = rules.find_row(Layouts(FakePage([], tables=[table])), "minimum_nominal_amount", "s.pdf", 1)
        self.assertEqual(rules.expected_entries(row), [
            ({"plan_role": "base_plan"}, {"amount": 100000, "currency": "HKD"}),
            ({"plan_role": "rider"}, {"lower_of": ["base_plan_nominal_amount", {"options": [{"amount": 100000, "currency": "HKD"}]}]}),
        ])


def matrix_page(*, label="保費繳付方式", single_mark="（整付保費）", five_monthly=("20美元／", "160港元"), three_monthly_hkd="240港元"):
    """A minimum-premium matrix like a savings plan summary (#76): modes as sub-rows, a merged single-premium cell."""
    chars = []
    put(chars, "保費繳付期", 36, 100)
    for x, text in ((110, "整付保費"), (200, "3年"), (290, "5年")):
        put(chars, text, x, 100)
    put(chars, label, 36, 130)
    put(chars, "最低保費要求", 110, 130)
    put(chars, "每年", 36, 150)
    put(chars, "300美元／", 200, 150), put(chars, "2,400港元", 200, 160)
    put(chars, "200美元／", 290, 150), put(chars, "1,600港元", 290, 160)
    put(chars, "每月", 36, 180)
    put(chars, "30美元／", 200, 180), put(chars, three_monthly_hkd, 200, 190)
    if five_monthly:
        put(chars, five_monthly[0], 290, 180), put(chars, five_monthly[1], 290, 190)
    # The merged single-premium cell, vertically centred across both sub-rows.
    put(chars, "600美元／", 110, 165), put(chars, "4,800港元", 110, 175)
    if single_mark:
        put(chars, single_mark, 106, 185)
    put(chars, "身故賠償", 36, 210)
    return FakePage(chars)


class MatrixTest(unittest.TestCase):
    def matrix(self, page):
        return rules.find_matrix(Layouts(page), "synthetic.pdf", 1)

    def test_modes_terms_and_the_merged_single_premium_cell(self):
        matrix = self.matrix(matrix_page())
        usd_hkd = lambda usd, hkd: {"options": [{"amount": usd, "currency": "USD"}, {"amount": hkd, "currency": "HKD"}]}  # noqa: E731
        self.assertEqual(rules.matrix_entries(matrix, "minimum_premium"), [
            ({"premium_payment_term": "single"}, usd_hkd(600, 4800)),
            ({"premium_payment_term": "3_years", "payment_frequency": "annual"}, usd_hkd(300, 2400)),
            ({"premium_payment_term": "3_years", "payment_frequency": "monthly"}, usd_hkd(30, 240)),
            ({"premium_payment_term": "5_years", "payment_frequency": "annual"}, usd_hkd(200, 1600)),
            ({"premium_payment_term": "5_years", "payment_frequency": "monthly"}, usd_hkd(20, 160)),
        ])
        self.assertEqual(rules.matrix_entries(matrix, "premium_frequency"), [
            ({"premium_payment_term": "single"}, {"options": ["single"]}),
            ({"premium_payment_term": "3_years"}, {"options": ["annual", "monthly"]}),
            ({"premium_payment_term": "5_years"}, {"options": ["annual", "monthly"]}),
        ])
        self.assertEqual(matrix.location["sub_rows"], ["每年", "每月"])

    def test_anything_ambiguous_is_not_parsed(self):
        self.assertIsNone(self.matrix(matrix_page(five_monthly=None)))  # an empty cell is not "mode not offered"
        self.assertIsNone(self.matrix(matrix_page(single_mark=None)))  # an unmarked single-premium cell
        self.assertIsNone(self.matrix(matrix_page(three_monthly_hkd="240人民幣")))  # currencies differ between cells
        self.assertIsNone(self.matrix(matrix_page(three_monthly_hkd="240港元起")))  # extra words in a money cell
        self.assertIsNone(self.matrix(matrix_page(label="保費繳付方式*")))  # a footnote marker on the row label

    def test_an_inline_mode_row_is_not_a_matrix(self):
        chars = []
        put(chars, "保費繳付方式", 36, 130)
        put(chars, "每年／每月", 110, 130)
        page = FakePage(chars)
        self.assertIsNone(self.matrix(page))
        self.assertEqual(rules.expected_entries(rules.find_row(Layouts(page), "premium_frequency", "s.pdf", 1)), [({}, {"options": ["annual", "monthly"]})])


class ParsersTest(unittest.TestCase):
    def test_parsers_refuse_what_they_do_not_understand(self):
        self.assertEqual(rules.parse_payment_term("整付保費"), "single")
        self.assertEqual(rules.parse_payment_term("至75歲"), {"to_age": 75})
        self.assertIsNone(rules.parse_payment_term("視乎計劃而定"))
        self.assertEqual(rules.parse_currencies("美元／港元或人民幣"), ["USD", "HKD", "CNY"])
        self.assertIsNone(rules.parse_currencies("美元／日圓"))
        self.assertEqual(rules.parse_frequencies("每年／每月"), ["annual", "monthly"])
        self.assertIsNone(rules.parse_frequencies("每年／隨時"))
        self.assertEqual(rules.parse_age_ranges("15日至65歲"), [({}, {"min": {"value": 15, "unit": "days"}, "max": {"value": 65, "unit": "years"}})])

    def test_canonical_ignores_key_order_and_option_order_only(self):
        a = {"min": {"value": 1, "unit": "days"}, "max": {"value": 2, "unit": "years"}}
        b = {"max": {"unit": "years", "value": 2}, "min": {"unit": "days", "value": 1}}
        self.assertEqual(rules.canonical(a), rules.canonical(b))
        self.assertEqual(rules.canonical({"options": ["USD", "HKD"]}), rules.canonical({"options": ["HKD", "USD"]}))
        self.assertNotEqual(rules.canonical({"lower_of": ["x", "y"]}), rules.canonical({"lower_of": ["y", "x"]}))


if __name__ == "__main__":
    unittest.main()
