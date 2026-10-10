"""Cross-category fact rules (#30): VHIS, critical illness, savings and annuity wording.

All pages are synthetic: invented plans written in the style of Hong Kong brochures. No insurer PDF is needed.
"""
import unittest
from unittest import mock

from scripts.product_ingestion.facts import category_rules, rules
from scripts.product_ingestion.facts.category_rules import _pct, document_authority, money_list
from scripts.product_ingestion.facts.extract import extract_product, summarise
from scripts.product_ingestion.facts.model import FIELD_CATEGORY, finalise
from scripts.product_ingestion.facts.pages import Page
from scripts.product_ingestion.facts.profiles import FIELD_PROFILE

FILE = "synthetic.pdf"

PLAN_SCHEDULE = ("計劃級別 智選計劃 精選計劃 優選計劃\n"
                 "III. 額外保障之保障項目(i) – (xv) 的每年保障限額 每保單年度1,000,000港元 每保單年度2,000,000港元 "
                 "每保單年度3,000,000港元\n"
                 "(iv) 示例現金保障 (3) 不適用 每連續24小時500港元 每連續24小時900港元\n"
                 "(v) 示例復康治療 每次200港元 每次400港元\n")
WARD_TABLE = ("計劃級別 地域範圍 指定病房級別\n智選計劃 於香港、澳洲及新西蘭 普通房 於中國內地 半私家房\n"
              "優選計劃 全球（美國除外） 標準私家房\n*1 註")
LIMITS = ("每年保障限額 •智選計劃：每保單年度1,000,000港元 •優選計劃：每保單年度9,000,000港元\n"
          "終身保障限額 •智選計劃：5,000,000港元 •優選計劃：40,000,000港元\n請參閱下表。\n")
DEDUCTIBLES = "•智選計劃：0港元／10,000港元 •優選計劃：0港元／20,000港元／40,000港元 每年自付費選項(每保單年度)"
CI = ("涵蓋多達88種危疾及疾病\n保障高達名義金額的300%癌症保障\n"
      "受保人可繼續享有以下持續守護保障，每次為名義金額的100%，直至受保人85歲\n•2次癌症索償•1次心臟病或中風索償\n"
      "早期危疾、兒童疾病及級別一深切治療保障之總賠償額不可超過基本計劃名義金額的80%\n"
      "•ADHD–基本計劃名義金額的5%(終身上限^為100,000港元／12,500美元)\n")
ANNUITY = ("示例即期年金保險計劃\n開始派發保證每月入息於第1個保單月結日起\n入息期 終身\n"
           "於受保人在世時終身支付保證每月入息。這份入息將保證不變。\n您可選擇以現金方式提取，或將其積存在本公司賺取利息。\n")
SAVINGS_INCOME = "非保證入息：最早可於繳清此計劃之保費後的保單周年日開始提取，非保證入息按月或按年派發。"
POLICY_YEARS = ("如選擇以5年繳付保費，在踏入第2個保單周年日後，您可隨時選擇實施最多2年的保費假期。\n"
                "首次申請實施保費假期為免費，其後每次申請保費假期須支付200港元的手續費。\n"
                "於第10個保單周年日或其後的任何保單周年日，您可行使權益，惟任何連續25個保單年度的終期紅利鎖定總百分比不超過50%。\n")
MATRIX = ("保費繳付期 整付保費 3年 5年\n投保年齡 0-80 0-80 0-75\n"
          "保費繳付方式 最低保費要求 每年 6,500美元／50,000港元（整付保費） 3,500美元／30,000港元 2,500美元／20,000港元 "
          "每月 315美元／2,700港元 225美元／1,800港元\n身故賠償\n")
AUTHORITY = ("本產品小冊子只提供本產品之一般資料，並不構成保單的一部分，及並未載有保單的所有條款。"
             "投保前，您應參閱保單條款以了解本產品之確實條款及細則。")
MARKETING = ("「示例計劃」為市場首創^的危疾保障，涵蓋範圍行業領先。\n"
             "例子：李先生40歲投保，於第10個保單年度確診癌症，獲賠500,000港元。")
ADMIN = "增值服務：免費醫療轉介服務（此為行政安排，並不屬於產品特點）"


def pages(*texts):
    return [Page(number=index + 1, text=text) for index, text in enumerate(texts)]


def run(*texts, pilot=False):
    doc_pages = pages(*texts)
    doc = rules.Document(FILE, doc_pages)
    candidates, warnings = category_rules.extract_category(doc)
    if pilot:
        more, more_warnings = rules.extract(doc)
        candidates += more
        warnings += more_warnings
    facts, finalise_warnings = finalise(candidates, {page.number: page.sources for page in doc_pages})
    return facts, warnings + finalise_warnings


def by_field(facts, field):
    return [item for item in facts if item["field"] == field]


def by_condition(facts, field, **conditions):
    return [item for item in by_field(facts, field)
            if all(item["conditions"].get(key) == value for key, value in conditions.items())]


class NestedConditionalTableTests(unittest.TestCase):
    def test_plan_columns_bind_only_when_every_plan_has_a_cell(self):
        facts, warnings = run(PLAN_SCHEDULE)
        rows = by_field(facts, "benefit_item_limit")
        self.assertEqual({item["conditions"]["benefit_item"] for item in rows}, {"示例現金保障"})
        self.assertEqual(by_condition(facts, "benefit_item_limit", plan_option="智選")[0]["value"], {"not_applicable": True})
        self.assertEqual(by_condition(facts, "benefit_item_limit", plan_option="優選")[0]["value"],
                         {"amount": 900, "currency": "HKD", "per_zh": "每連續24小時"})
        self.assertTrue(all(item["confidence"] == "medium" for item in rows))
        # two values for three plans is a merged cell: reported, never guessed
        gaps = [w for w in warnings if w.startswith("gap:")]
        self.assertEqual(len(gaps), 1)
        self.assertIn("示例復康治療", gaps[0])
        self.assertIn("2 values for 3 plans", gaps[0])

    def test_range_heading_is_not_a_schedule_row(self):
        facts, _ = run(PLAN_SCHEDULE)
        self.assertFalse([item for item in facts if "每年保障限額" in item["conditions"].get("benefit_item", "")])

    def test_ward_level_keeps_plan_and_region(self):
        facts, _ = run(WARD_TABLE)
        wards = {(i["conditions"]["plan_option"], i["conditions"]["region_zh"]): i["value"]["ward_zh"]
                 for i in by_field(facts, "ward_level")}
        self.assertEqual(wards, {("智選", "於香港、澳洲及新西蘭"): "普通房", ("智選", "於中國內地"): "半私家房",
                                 ("優選", "全球（美國除外）"): "標準私家房"})


class MoneyAndLimitTests(unittest.TestCase):
    def test_money_keeps_every_currency_in_order(self):
        self.assertEqual(money_list("6,500美元／50,000港元／43,000人民幣／10,000新加坡元"),
                         [{"amount": 6500, "currency": "USD"}, {"amount": 50000, "currency": "HKD"},
                          {"amount": 43000, "currency": "CNY"}, {"amount": 10000, "currency": "SGD"}])

    def test_annual_and_lifetime_limits_are_separate_fields(self):
        facts, _ = run(LIMITS)
        annual = by_condition(facts, "annual_benefit_limit", plan_option="優選")[0]["value"]
        lifetime = by_condition(facts, "lifetime_benefit_limit", plan_option="優選")[0]["value"]
        self.assertEqual(annual, {"amount": 9000000, "currency": "HKD", "per": "policy_year"})
        self.assertEqual(lifetime, {"amount": 40000000, "currency": "HKD", "per": "lifetime"})
        self.assertEqual(by_field(facts, "plan_options")[0]["value"], {"options_zh": ["智選", "優選"]})

    def test_deductible_options_are_per_plan(self):
        facts, _ = run(DEDUCTIBLES)
        top = by_condition(facts, "deductible_options", plan_option="優選")[0]["value"]
        self.assertEqual([option["amount"] for option in top["options"]], [0, 20000, 40000])
        self.assertEqual(top["per"], "policy_year")
        self.assertEqual(len(by_field(facts, "deductible_options")), 2)

    def test_minimum_premium_matrix(self):
        facts, _ = run(MATRIX)
        monthly = by_condition(facts, "minimum_premium", premium_payment_term="5_years", payment_frequency="monthly")
        self.assertEqual(monthly[0]["value"]["options"], [{"amount": 225, "currency": "USD"},
                                                          {"amount": 1800, "currency": "HKD"}])
        single = by_condition(facts, "minimum_premium", premium_payment_term="single")
        self.assertEqual(len(single), 1)
        # a single premium is paid once: no payment frequency even though it is printed in the 每年 row
        self.assertNotIn("payment_frequency", single[0]["conditions"])
        self.assertIn("frequency not applicable", single[0]["notes"])

    def test_payment_modes_per_term_from_the_matrix(self):
        facts, _ = run(MATRIX)
        modes = {f["conditions"]["premium_payment_term"]: f["value"]["options"] for f in by_field(facts, "premium_frequency")}
        regular = modes.pop("5_years")
        self.assertEqual(modes.pop("single"), ["single"])  # the merged （整付保費） cell: paid once
        self.assertEqual(regular[0], "annual")
        self.assertIn("monthly", regular)
        self.assertTrue(all(v == regular for v in modes.values()))
        for item in by_field(facts, "premium_frequency"):
            self.assertIn("計劃概覽 row 保費繳付方式", item["notes"])

    def test_entry_age_without_printed_unit_is_medium(self):
        facts, _ = run(MATRIX)
        ages = by_field(facts, "entry_age")
        self.assertEqual({item["conditions"]["premium_payment_term"]: item["value"]["max"]["value"] for item in ages},
                         {"single": 80, "3_years": 80, "5_years": 75})
        self.assertTrue(all(item["confidence"] == "medium" and "not printed" in item["notes"] for item in ages))

    def test_single_column_entry_age_is_unconditional(self):
        facts, _ = run("保費繳付期 整付保費\n投保年齡 40歲至85歲\n")
        ages = by_field(facts, "entry_age")
        self.assertEqual(len(ages), 1)
        self.assertEqual(ages[0]["conditions"], {})
        self.assertEqual(ages[0]["confidence"], "high")
        self.assertEqual(by_field(facts, "premium_payment_term")[0]["value"], {"options": ["single"]})


class ClaimTests(unittest.TestCase):
    def test_up_to_is_preserved(self):
        facts, _ = run(CI)
        self.assertEqual(by_field(facts, "covered_condition_count")[0]["value"], {"up_to": 88})
        total = by_condition(facts, "multiple_claims", aspect="total")[0]
        self.assertEqual(total["value"], {"total_up_to": {"percent": 300, "of": "nominal_amount"}})
        self.assertEqual(total["confidence"], "medium")

    def test_multiple_claim_aspects_do_not_conflict(self):
        facts, warnings = run(CI)
        aspects = {item["conditions"]["aspect"] for item in by_field(facts, "multiple_claims")}
        self.assertEqual(aspects, {"total", "per_claim", "claim_counts"})
        self.assertFalse([w for w in warnings if w.startswith("conflict")])
        counts = by_condition(facts, "multiple_claims", aspect="claim_counts")[0]["value"]["additional_claims"]
        self.assertEqual(counts, [{"claim_type": "cancer", "count": 2}, {"claim_type": "heart_attack_or_stroke", "count": 1}])

    def test_percentages_name_their_base(self):
        facts, _ = run(CI)
        limit = by_field(facts, "aggregate_claim_limit")[0]
        self.assertEqual(limit["value"], {"maximum": {"percent": 80, "of": "nominal_amount"}})
        self.assertEqual(limit["conditions"], {"applies_to": ["early", "juvenile", "icu_level_1"]})
        adhd = by_condition(facts, "claim_benefit", condition_zh="ADHD")[0]["value"]
        self.assertEqual(adhd["percent_of_nominal"], 5)
        self.assertEqual(adhd["lifetime_cap"]["options"], [{"amount": 100000, "currency": "HKD"},
                                                           {"amount": 12500, "currency": "USD"}])
        self.assertEqual((_pct("0.5"), _pct("3.0")), (0.5, 3))


class IncomeTests(unittest.TestCase):
    def test_annuity_timing_frequency_and_guarantee(self):
        facts, _ = run(ANNUITY)
        self.assertEqual(by_field(facts, "income_start")[0]["value"], {"from_policy_monthiversary": 1})
        self.assertEqual(by_field(facts, "income_frequency")[0]["value"], {"value": "monthly"})
        self.assertEqual(by_field(facts, "income_duration")[0]["value"], {"value": "lifetime"})
        self.assertEqual(by_field(facts, "income_guarantee")[0]["value"]["guaranteed"], True)
        self.assertEqual(by_field(facts, "income_payout_options")[0]["value"]["accumulation_rate_guaranteed"], False)
        annuity_type = by_field(facts, "annuity_type")[0]
        self.assertEqual((annuity_type["value"], annuity_type["confidence"]), ({"value": "immediate"}, "medium"))

    def test_monthly_or_annual_non_guaranteed_income_stays_separate(self):
        facts, _ = run(ANNUITY, SAVINGS_INCOME)
        option = by_field(facts, "non_guaranteed_income_option")[0]["value"]
        self.assertEqual(option["frequency_options"], ["monthly", "annual"])
        self.assertIs(option["guaranteed"], False)
        # the guaranteed monthly annuity income is a different field with its own guarantee flag
        self.assertIs(by_field(facts, "income_guarantee")[0]["value"]["guaranteed"], True)


class PolicyYearTests(unittest.TestCase):
    def test_policy_year_conditions(self):
        facts, _ = run(POLICY_YEARS)
        holiday = by_condition(facts, "premium_holiday", premium_payment_term="5_years")[0]["value"]
        self.assertEqual(holiday, {"after_policy_anniversary": 2, "max_years": 2})
        fee = by_condition(facts, "premium_holiday", aspect="fee")[0]["value"]
        self.assertEqual(fee["subsequent_fee"], {"amount": 200, "currency": "HKD"})
        lock = by_field(facts, "terminal_bonus_lock")[0]["value"]
        self.assertEqual(lock["max_locked"], {"percent": 50, "per": "any_25_consecutive_policy_years"})


class ExclusionAndAuthorityTests(unittest.TestCase):
    def test_marketing_claims_and_illustrations_are_not_facts(self):
        facts, _ = run(MARKETING, pilot=True)
        self.assertEqual(facts, [])

    def test_administrative_services_are_marked_not_extracted(self):
        facts, _ = run(ADMIN, pilot=True)
        self.assertEqual([item["field"] for item in facts], ["administrative_services"])
        self.assertIs(facts[0]["value"]["product_feature"], False)

    def test_authority_disclaimer(self):
        authority = document_authority(rules.Document(FILE, pages(AUTHORITY)))
        self.assertEqual(authority["governing_document"], "policy_provisions")
        self.assertIs(authority["brochure_is_contract"], False)
        self.assertEqual((authority["page"], authority["policy_provision_references_on_pages"]), (1, [1]))
        missing = document_authority(rules.Document(FILE, pages("保障年期 終身")))
        self.assertEqual((missing["governing_document"], missing["brochure_is_contract"]), ("unknown", None))

    def test_issue_region(self):
        facts, _ = run("如保單於澳門簽發，冷靜期為21日。", pilot=True)
        region = by_field(facts, "issue_region")[0]
        self.assertEqual((region["value"], region["confidence"]), ({"options": ["HK", "MO"]}, "medium"))


class DuplicateConflictTests(unittest.TestCase):
    RENEWAL = "保障期為一年。於繳付保費後，在受保人在世期間保證每年續保。"

    def test_duplicates_merge_with_their_pages(self):
        facts, warnings = run(self.RENEWAL, self.RENEWAL)
        renewal = by_field(facts, "guaranteed_renewal")
        self.assertEqual(len(renewal), 1)
        self.assertEqual((renewal[0]["source"]["page"], renewal[0]["also_on_pages"]), (1, [2]))
        self.assertFalse([w for w in warnings if w.startswith("conflict")])

    def test_conflicts_are_kept_and_flagged(self):
        facts, warnings = run("受保人之緩接期是指於下列日期（以較後者為準）起計90天內",
                              "受保人之緩接期是指於下列日期（以較後者為準）起計60天內")
        values = sorted(item["value"]["value"] for item in by_field(facts, "waiting_period"))
        self.assertEqual(values, [60, 90])
        self.assertEqual(len([w for w in warnings if w.startswith("conflict: waiting_period")]), 1)


class PilotCompatibilityTests(unittest.TestCase):
    def test_multi_currency_wording_does_not_produce_single_currency_pilot_facts(self):
        facts, warnings = run("最低名義金額100,000港元／12,500美元\n保單貨幣港元或美元", pilot=True)
        self.assertEqual([item["value"] for item in by_field(facts, "minimum_nominal_amount")],
                         [{"options": [{"amount": 100000, "currency": "HKD"}, {"amount": 12500, "currency": "USD"}]}])
        self.assertEqual([item["value"] for item in by_field(facts, "policy_currency")], [{"options": ["HKD", "USD"]}])
        self.assertFalse([w for w in warnings if w.startswith("conflict")])

    def test_single_currency_pilot_wording_unchanged(self):
        facts, _ = run("最低名義金額20,000美元\n保單貨幣美元", pilot=True)
        self.assertEqual(by_field(facts, "minimum_nominal_amount")[0]["value"], {"amount": 20000, "currency": "USD"})
        self.assertEqual(by_field(facts, "policy_currency")[0]["value"], {"currency": "USD"})


class RuleScopeAndProfileTests(unittest.TestCase):
    def test_every_rule_declares_a_known_scope(self):
        scopes = {rule[5] for rule in category_rules.RULES}
        self.assertLessEqual(scopes, {"generic", "category", "layout", "product"})
        product = [rule for rule in category_rules.RULES if rule[5] == "product"]
        # product-specific workarounds stay rare, isolated and below high confidence
        self.assertEqual(len(product), 1)
        self.assertEqual(product[0][3], "medium")

    def test_every_field_has_a_profile(self):
        self.assertEqual(set(FIELD_PROFILE), set(FIELD_CATEGORY))
        shapes = {"SCALAR", "ENUM", "RANGE", "MONEY", "PERCENTAGE", "DURATION", "LIST", "STRUCTURED",
                  "CONDITIONAL_MATRIX", "FORMULA", "TEXTUAL_RULE"}
        uses = {"HARD_FILTER", "COMPARISON", "EXPLANATION_ONLY", "HUMAN_REVIEW_REQUIRED", "POLICY_CONFIRMATION_REQUIRED"}
        for field, (shape, use) in FIELD_PROFILE.items():
            self.assertIn(shape, shapes, field)
            self.assertIn(use, uses, field)


class ExtractProductTests(unittest.TestCase):
    def test_rule_scopes_and_authority_reach_the_product_document(self):
        product = {"product_name_zh_hk": "合成測試危疾計劃", "product_name_en_hk": "Synthetic Care",
                   "product_page_url": "https://www.manulife.com.hk/zh-hk/individual/products/health/critical-illness/"
                                       "synthetic-care.html", "documents": []}
        document = {"filename": FILE, "document_type": "product_brochure", "source_url": None}
        with mock.patch("scripts.product_ingestion.facts.extract.load_pages",
                        return_value=pages(AUTHORITY, "保單貨幣美元\n" + CI)):
            result = extract_product(product, document, "unused.pdf")
        self.assertEqual(result["document_authority"]["governing_document"], "policy_provisions")
        scopes = {item["field"]: item["rule_scope"] for item in result["facts"]}
        self.assertEqual(scopes["policy_currency"], "pilot_v1")
        self.assertEqual(scopes["covered_condition_count"], "category")
        self.assertTrue(all(item["review_status"] == "needs_review" for item in result["facts"]))


class SummaryTests(unittest.TestCase):
    def test_groups_condition_keys_and_authority(self):
        vhis, _ = run(LIMITS)
        ci, _ = run(CI)
        products = {
            "vhis-plan": {"facts": vhis, "warnings": ["gap: x"], "unsupported_fields": [],
                          "document_authority": {"governing_document": "policy_provisions"}},
            "ci-plan": {"facts": ci, "warnings": [], "unsupported_fields": [], "document_authority": None},
        }
        summary = summarise(products, {"vhis-plan": "vhis", "ci-plan": "critical_illness"})
        self.assertEqual(summary["by_group"]["groups"], ["critical_illness", "vhis"])
        self.assertEqual(summary["by_group"]["presence"]["annual_benefit_limit"], ["vhis"])
        self.assertEqual(summary["condition_keys"]["plan_option"]["products"], ["vhis-plan"])
        self.assertIn("aspect", summary["condition_keys"])
        self.assertEqual(summary["products"]["vhis-plan"]["gaps"], 1)
        self.assertEqual(summary["products"]["vhis-plan"]["governing_document"], "policy_provisions")
        self.assertEqual(summary["products"]["ci-plan"]["governing_document"], "unknown")
        self.assertEqual(summary["field_profiles"]["annual_benefit_limit"],
                         {"shape": "CONDITIONAL_MATRIX", "use": "COMPARISON"})


if __name__ == "__main__":
    unittest.main()
