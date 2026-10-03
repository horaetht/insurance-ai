import copy
import importlib.util
import json
import random
import shutil
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from scripts.product_ingestion.facts import rules
from scripts.product_ingestion.facts.extract import extract_product, main, summarise
from scripts.product_ingestion.facts.model import CATEGORIES, FactError, compact, fact, finalise, validate_fact
from scripts.product_ingestion.facts.pages import Page, load_pages
from scripts.product_ingestion.facts.semantic import FixtureNormalizer, build_prompt, to_facts
from tests.pdf_builder import build_pdf, cid_assignments

needs_pypdf = unittest.skipUnless(importlib.util.find_spec("pypdf"), "pypdf not installed: pip install -r requirements.txt")

FILE = "synthetic.pdf"
# Synthetic brochure wording: invented product, written in the style of a Hong Kong product brochure.
SUMMARY = ("計劃概覽\n保障年期 終身\n投保年齡 20–70歲 （最接近生日之年齡）\n保單貨幣 美元\n保證派息率 每年2.00%\n"
           "最低名義金額 20,000美元\n按每筆保費於繳款時扣除6.0%保費費用 。")
IMPORTANT = ("重要事項\n4.\n 保費年期及欠繳保費的後果\n由到期日起計您可獲31天寬限期，而期間保單仍然有效。\n"
             "13. 自殺\n於保單簽發日起計兩年內，若受保人自殺身亡，本公司之責任只限於退還保費。\n"
             "保單將會於下列情況終止：i. 受保人身故；ii. 保單退保；或iii. 我們批准您終止保單的書面要求；並以較早出現者為準。")
REGION_TABLE = ("計劃概覽\n"
                "保費繳付期*            整付保費          5年          10 年\n"
                "投保       香港        15日 - 75   歲    15日 - 70   歲    18 - 65   歲\n"
                "地區       澳門        15日 - 70   歲    15日 - 60   歲    18 - 50   歲\n")


def page(number, text, layout=""):
    return Page(number=number, text=text, layout=layout)


def run(pages):
    doc = rules.Document(FILE, pages)
    candidates, warnings = rules.extract(doc)
    facts, more = finalise(candidates, {p.number: p.sources for p in pages})
    return facts, warnings + more


def by_field(facts, field):
    return [item for item in facts if item["field"] == field]


def good_fact(**overrides):
    item = fact("grace_period", {"value": 31, "unit": "days"}, page=1, evidence="由到期日起計您可獲31天寬限期",
                filename=FILE, confidence="high")
    item.update(overrides)
    return item


PAGES = {1: ["由到期日起計您可獲 31 天寬限期，而期間保單仍然有效。"]}


class ValidationTests(unittest.TestCase):
    def assert_rejected(self, item, message):
        with self.assertRaisesRegex(FactError, message):
            validate_fact(item, PAGES)

    def test_valid_fact_and_whitespace_insensitive_grounding(self):
        validate_fact(good_fact(), PAGES)

    def test_source_and_page_are_required(self):
        self.assert_rejected(good_fact(source={"filename": None, "page": 1}), "source.filename")
        self.assert_rejected(good_fact(source={"filename": FILE, "page": None}), "source.page")
        self.assert_rejected(good_fact(source={"filename": FILE, "page": 9}), "does not exist")

    def test_no_fact_without_evidence_on_the_cited_page(self):
        self.assert_rejected(good_fact(evidence=""), "evidence is required")
        self.assert_rejected(good_fact(evidence="由到期日起計您可獲61天寬限期"), "not found verbatim")
        self.assert_rejected(good_fact(evidence="寬" * 200), "longer than")

    def test_enums(self):
        self.assert_rejected(good_fact(confidence="certain"), "confidence")
        self.assert_rejected(good_fact(extraction_method="guess"), "extraction_method")
        self.assert_rejected(good_fact(review_status="approved"), "review_status")
        self.assert_rejected(good_fact(field="premium_estimate", category="premium"), "unknown field")
        self.assert_rejected(good_fact(category="fees"), "category must be")

    def test_numbers_stay_numeric_and_money_keeps_its_currency(self):
        self.assert_rejected(good_fact(value={"percent": "2.00%"}), "percent must be numeric")
        self.assert_rejected(good_fact(value={"amount": 20000}), "currency")
        self.assert_rejected(good_fact(value={"options": [{"amount": "20,000", "currency": "USD"}]}), "numeric")
        validate_fact(good_fact(value={"options": [{"amount": 20000, "currency": "USD"}]}), PAGES)

    def test_empty_value_is_not_a_fact(self):
        self.assert_rejected(good_fact(value={}), "empty value")


class RuleTests(unittest.TestCase):
    def test_labelled_values_with_evidence_and_section(self):
        facts, warnings = run([page(1, SUMMARY), page(2, IMPORTANT)])
        self.assertEqual(warnings, [])
        values = {item["field"]: item["value"] for item in facts if not item["conditions"]}
        self.assertEqual(values["coverage_term"], {"type": "whole_of_life"})
        self.assertEqual(values["entry_age"], {"min": {"value": 20, "unit": "years"}, "max": {"value": 70, "unit": "years"}})
        self.assertEqual(values["age_basis"]["value"], "age_nearest_birthday")
        self.assertEqual(values["guaranteed_crediting_rate"], {"percent": 2.0, "per": "year"})
        self.assertEqual(values["minimum_nominal_amount"], {"amount": 20000, "currency": "USD"})
        self.assertEqual(values["premium_charge"], {"percent": 6.0, "of": "each_premium_payment"})
        self.assertEqual(values["suicide_clause_period"], {"value": 2, "unit": "years", "from": ["policy_issue_date"]})
        grace = by_field(facts, "grace_period")[0]
        self.assertEqual((grace["source"]["page"], grace["source"]["section"]), (2, "4.保費年期及欠繳保費的後果"))
        self.assertTrue(all(item["review_status"] == "needs_review" for item in facts))
        self.assertTrue(all(compact(item["evidence"]) in compact(SUMMARY + IMPORTANT) for item in facts))

    def test_conditional_entry_ages_are_preserved_not_flattened(self):
        facts, _ = run([page(1, "計劃概覽", REGION_TABLE)])
        ages = {(f["conditions"]["issue_region"], f["conditions"]["premium_payment_term"]): f["value"]
                for f in by_field(facts, "entry_age")}
        self.assertEqual(len(ages), 6)
        self.assertEqual(ages[("HK", "single")], {"min": {"value": 15, "unit": "days"}, "max": {"value": 75, "unit": "years"}})
        self.assertEqual(ages[("MO", "5_years")]["max"], {"value": 60, "unit": "years"})
        self.assertEqual(ages[("MO", "10_years")], {"min": {"value": 18, "unit": "years"}, "max": {"value": 50, "unit": "years"}})
        self.assertEqual(by_field(facts, "issue_region")[0]["value"], {"options": ["HK", "MO"]})

    def test_termination_list_keeps_every_item(self):
        facts, _ = run([page(1, IMPORTANT)])
        items = by_field(facts, "termination_conditions")[0]["value"]
        self.assertEqual(items, {"items_zh": ["受保人身故", "保單退保", "我們批准您終止保單的書面要求"], "count": 3})

    def test_unsupported_fact_is_omitted(self):
        facts, _ = run([page(1, "本產品適合有能力繳付保費的客戶。保障範圍請參閱保單條款。")])
        self.assertEqual(facts, [])

    def test_decoded_table_rows_are_low_confidence(self):
        decoded = "投保年齡)精選測試10：16 – 65（適用個首於 )水平保費期為10?年保的單）)精選測試20：16 – 55（適用個首於 )水平保費期為20?年保的單）"
        doc_page = page(1, decoded)
        doc_page.cid_decoded = True
        doc_page.decoded_mask = [True] * len(compact(decoded))
        facts, _ = run([doc_page])
        ages = by_field(facts, "entry_age")
        self.assertEqual([(f["conditions"], f["value"]["max"]["value"], f["confidence"]) for f in ages],
                         [({"level_premium_period_years": 10}, 65, "low"), ({"level_premium_period_years": 20}, 55, "low")])
        self.assertIn("Adobe-CNS1", ages[0]["notes"])

    def test_chinese_numerals(self):
        self.assertEqual([rules.cn_number(x) for x in ("一", "兩", "五", "十", "十五", "二十", "21", "x", "")],
                         [1, 2, 5, 10, 15, 20, 21, None, None])


class FinaliseTests(unittest.TestCase):
    def test_duplicates_merge_keeping_the_better_copy(self):
        pages = {1: ["保證派息率 每年2.00%"], 2: ["保證派息率 每年2.00%"]}
        low = fact("guaranteed_crediting_rate", {"percent": 2.0, "per": "year"}, page=1, evidence="保證派息率每年2.00%",
                   filename=FILE, confidence="low")
        high = copy.deepcopy(low)
        high.update(confidence="high", source={"filename": FILE, "page": 2, "section": None})
        facts, warnings = finalise([low, high], pages)
        self.assertEqual(len(facts), 1)
        self.assertEqual((facts[0]["confidence"], facts[0]["source"]["page"], facts[0]["also_on_pages"]), ("high", 2, [1]))
        self.assertEqual(warnings, [])

    def test_conflicting_values_are_kept_and_flagged(self):
        pages = {1: ["保費繳付期 至75歲", "選擇10年或20年的保費繳付期"]}
        one = fact("premium_payment_term", {"to_age": 75}, page=1, evidence="保費繳付期至75歲", filename=FILE, confidence="high")
        two = fact("premium_payment_term", {"options": ["10_years", "20_years"]}, page=1,
                   evidence="選擇10年或20年的保費繳付期", filename=FILE, confidence="medium")
        facts, warnings = finalise([one, two], pages)
        self.assertEqual(len(facts), 2)
        self.assertTrue(warnings[0].startswith("conflict: premium_payment_term"))

    def test_output_order_is_deterministic(self):
        facts, _ = run([page(1, SUMMARY), page(2, IMPORTANT), page(3, "", REGION_TABLE)])
        pages = {1: [SUMMARY, ""], 2: [IMPORTANT, ""], 3: ["", REGION_TABLE]}
        for seed in range(5):
            shuffled = copy.deepcopy(facts)
            random.Random(seed).shuffle(shuffled)
            self.assertEqual(finalise(shuffled, pages)[0], facts)
        order = [list(CATEGORIES).index(item["category"]) for item in facts]
        self.assertEqual(order, sorted(order))

    def test_rejected_facts_are_reported_not_raised(self):
        bad = good_fact(evidence="不存在的句子")
        facts, warnings = finalise([bad], PAGES)
        self.assertEqual(facts, [])
        self.assertTrue(warnings[0].startswith("rejected:"))


class SemanticTests(unittest.TestCase):
    def test_ai_proposals_are_validated_like_rules(self):
        pages = {1: ["本產品是一份具有儲蓄成分的長期分紅人壽保單"]}
        proposals = [
            {"field": "participating", "value": {"value": True}, "page": 1, "evidence": "長期分紅人壽保單"},
            {"field": "guaranteed_crediting_rate", "value": {"percent": 4.0}, "page": 1, "evidence": "保證回報4%"},
            {"field": "participating", "value": {"value": True}, "page": 1, "evidence": "長期分紅人壽保單",
             "confidence": "high"},
        ]
        facts, warnings = finalise(to_facts(proposals, FILE), pages)
        self.assertEqual(len(facts), 1)
        self.assertEqual((facts[0]["extraction_method"], facts[0]["confidence"]), ("ai", "medium"))
        self.assertTrue(any("not found verbatim" in warning for warning in warnings))

    def test_prompt_forbids_outside_knowledge(self):
        prompt = build_prompt(FILE, 3, "保證派息率 每年2.00%")
        self.assertIn("Do not use outside insurance knowledge", prompt)
        self.assertIn("No quote, no fact.", prompt)
        self.assertIn("保證派息率 每年2.00%", prompt)


@needs_pypdf
class PdfTests(unittest.TestCase):
    def setUp(self):
        self.directory = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.directory)

    def product(self, filename="synthetic.pdf"):
        return ({"product_name_zh_hk": "合成測試萬用壽險", "product_name_en_hk": "Synthetic Universal",
                 "product_page_url": "https://www.manulife.com.hk/zh-hk/individual/products/life/life-protection/synthetic-universal.html",
                 "documents": []},
                {"filename": filename, "document_type": "product_brochure", "source_url": None})

    def test_end_to_end_from_a_pdf(self):
        pdf = build_pdf([SUMMARY.splitlines(), IMPORTANT.splitlines(), ["MKTPP900C (01/2026)"]])
        (self.directory / "synthetic.pdf").write_bytes(pdf)
        product, document = self.product()
        result = extract_product(product, document, self.directory / "synthetic.pdf")
        self.assertEqual(result["product"]["slug"], "synthetic-universal")
        self.assertEqual(result["product"]["document_version"], "MKTPP900C (01/2026)")
        fields = {item["field"] for item in result["facts"]}
        self.assertTrue({"entry_age", "grace_period", "guaranteed_crediting_rate", "minimum_nominal_amount"} <= fields)
        self.assertIn("risk_classes", result["unsupported_fields"])
        self.assertEqual(result, extract_product(product, document, self.directory / "synthetic.pdf"))  # deterministic

    def test_cns1_font_without_unicode_map(self):
        pages = [["Plan 10", "投保年齡20–70歲（最接近生日之年齡）"]]
        (self.directory / "synthetic.pdf").write_bytes(build_pdf(pages, cns1_without_unicode=True))
        raw = load_pages(self.directory / "synthetic.pdf")
        self.assertTrue(raw[0].cid_fonts_without_unicode)
        self.assertIn("--cns1-cid-map", raw[0].warnings[0])
        table = [0] * (max(cid_assignments(pages).values()) + 1)
        for char, cid in cid_assignments(pages).items():
            table[cid] = ord(char)
        decoded = load_pages(self.directory / "synthetic.pdf", table)
        self.assertIn("投保年齡20–70歲", decoded[0].text)
        facts, _ = run(decoded)
        age = by_field(facts, "entry_age")[0]
        self.assertEqual((age["value"]["max"]["value"], age["confidence"]), (70, "medium"))  # decoded text: capped

    def test_malformed_pdf_fails_gracefully(self):
        (self.directory / "synthetic.pdf").write_bytes(b"%PDF-1.7 broken")
        product, document = self.product()
        result = extract_product(product, document, self.directory / "synthetic.pdf")
        self.assertEqual(result["facts"], [])
        self.assertTrue(result["warnings"][0].startswith("pdf not read"))
        with mock.patch.object(rules, "STRUCTURED_RULES", (lambda doc: 1 / 0,)):
            facts, warnings = run([page(1, SUMMARY)])
        self.assertTrue(facts)
        self.assertTrue(any("ZeroDivisionError" in warning for warning in warnings))

    def test_cli_writes_per_product_json_and_summary(self):
        (self.directory / "synthetic.pdf").write_bytes(build_pdf([SUMMARY.splitlines()]))
        product, document = self.product()
        manifest = {"schema_version": 1,
                    "insurer": {"slug": "manulife-hk", "name_en": "Manulife Hong Kong", "name_zh_hk": "宏利香港"},
                    "products": [{**product, "category": "life", "subcategory": "life_protection",
                                  "documents": [document]}]}
        (self.directory / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False), encoding="utf-8")
        output = self.directory / "out"
        with mock.patch("builtins.print"):
            self.assertEqual(main(["--manifest", str(self.directory / "manifest.json"), "--input", str(self.directory),
                                   "--output", str(output)]), 0)
        self.assertEqual(sorted(p.name for p in output.iterdir()), ["summary.json", "synthetic-universal.json"])
        summary = json.loads((output / "summary.json").read_text(encoding="utf-8"))
        self.assertIn("entry_age", summary["common_to_all"])


class SummaryTests(unittest.TestCase):
    def test_common_shared_specific_and_conditional(self):
        def doc(*facts):
            return {"facts": list(facts), "warnings": [], "unsupported_fields": []}

        def f(field, conditions=None):
            item = fact(field, {"value": True}, page=1, evidence="x", filename=FILE, confidence="high", conditions=conditions)
            return item

        summary = summarise({"a": doc(f("grace_period"), f("entry_age", {"issue_region": "HK"})),
                             "b": doc(f("grace_period"), f("entry_age")),
                             "c": doc(f("grace_period"), f("risk_classes"))})
        self.assertEqual(summary["common_to_all"], ["grace_period"])
        self.assertEqual(summary["shared_by_some"], {"entry_age": ["a", "b"]})
        self.assertEqual(summary["product_specific"], {"risk_classes": "c"})
        self.assertEqual(summary["conditional_fields"], {"entry_age": {"a": ["issue_region"]}})


if __name__ == "__main__":
    unittest.main()
