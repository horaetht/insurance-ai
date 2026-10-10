"""Machine verification against the real official PDFs (#73): known-good facts pass, and every kind of error fails.

The PDFs and the fact export are local only (never in Git), so this test skips when they are absent (CI). It is the
evidence for the verifier on real layouts: raised digits, unruled and ruled tables, region sub-rows, two-column pages,
footnotes and the known ManuTerm mislabel. Synthetic layout tests are in tests/test_verify_layout.py.
"""
import copy
import importlib.util
import json
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
EXPORT = ROOT / "data/staging/machine-verify/hard-filter-facts.json"
STAGED = ROOT / "data/staging/product-facts"  # importer output (#76), used for facts not yet in the export
MANIFEST = ROOT / "data/import/manulife/manifest.json"
IMPORT_DIR = ROOT / "data/import/manulife"
AVAILABLE = EXPORT.exists() and (IMPORT_DIR / "manu-term.pdf").exists() and importlib.util.find_spec("pdfplumber") is not None


@unittest.skipUnless(AVAILABLE, "local official PDFs and fact export not present")
class RealPdfVerificationTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        from scripts.product_ingestion.verify.verify import Library, verify_product

        cls.verify_product = staticmethod(verify_product)
        cls.library = Library(json.loads(MANIFEST.read_text(encoding="utf-8")), IMPORT_DIR)
        cls.facts = json.loads(EXPORT.read_text(encoding="utf-8"))["facts"]

    @classmethod
    def tearDownClass(cls):
        cls.library.close()

    def product(self, slug):
        return copy.deepcopy([f for f in self.facts if f["product_slug"] == slug])

    def genesis(self):
        """Genesis Centurion with its payment-mode and minimum-premium facts (#76). Taken from the export when it has
        them; otherwise from the importer's local output, so the test compares the importer's text parse with the
        verifier's geometry parse either way."""
        facts = self.product("genesis-centurion")
        have = {f["fact_type"] for f in facts}
        staged = json.loads((STAGED / "genesis-centurion.json").read_text(encoding="utf-8"))["facts"]
        template = next(f for f in facts if f["fact_type"] == "entry_age")
        for index, item in enumerate(s for s in staged if s["field"] in ("premium_frequency", "minimum_premium") and s["field"] not in have):
            fact = copy.deepcopy(template)
            fact.update(fact_id=f"00000000-0000-4000-8000-{index:012d}", fact_type=item["field"], category=item["category"],
                        value=item["value"], conditions=item["conditions"], conflicts_with=[])
            fact["evidence"] = [dict(template["evidence"][0], page_number=item["source"]["page"], evidence_text=item["evidence"])]
            facts.append(fact)
        return facts

    def run_product(self, facts):
        verdicts, checks = self.verify_product(facts, self.library)
        return {fid: v.result for fid, v in verdicts.items()}, verdicts, checks

    def find(self, facts, fact_type, **conditions):
        return next(f for f in facts if f["fact_type"] == fact_type and all(f["conditions"].get(k) == v for k, v in conditions.items()))

    # --- known-good ------------------------------------------------------------------------------------------

    def test_layouts_verify_conditional_entry_ages(self):
        for slug, expected in [("manulife-bright-care-pro", 3), ("manupremier-protector", 10), ("genesis-centurion", 3), ("manuterm", 2)]:
            facts = self.product(slug)
            results, _, _ = self.run_product(facts)
            ages = [f for f in facts if f["fact_type"] == "entry_age"]
            self.assertEqual(len(ages), expected, slug)
            self.assertEqual({results[f["fact_id"]] for f in ages}, {"verified"}, slug)

    def test_stacked_two_column_page_and_unconditional_rows(self):
        results, _, _ = self.run_product(self.product("universal-life"))
        self.assertEqual(set(results.values()), {"verified"})

    def test_manuterm_mislabel_is_refuted_and_the_table_value_verified(self):
        facts = self.product("manuterm")
        results, verdicts, _ = self.run_product(facts)
        wrong = self.find(facts, "premium_payment_term") if facts[0] else None
        terms = [f for f in facts if f["fact_type"] == "premium_payment_term"]
        by_value = {json.dumps(f["value"], sort_keys=True): results[f["fact_id"]] for f in terms}
        self.assertEqual(by_value, {'{"options": ["10_years", "20_years"]}': "refuted", '{"to_age": 75}': "verified"})
        self.assertTrue(wrong)

    def test_missed_hard_condition_row_is_reported(self):
        facts = [f for f in self.genesis() if f["fact_type"] != "premium_frequency"]
        _, _, checks = self.run_product(facts)
        failed = [c["check"] for c in checks if c["result"] == "failed"]
        self.assertEqual(failed, ["row_without_fact:premium_frequency", "matrix_without_fact:premium_frequency"])

    # --- the minimum-premium matrix (#76) ----------------------------------------------------------------------

    def test_genesis_matrix_verifies_every_mode_term_and_currency(self):
        facts = self.genesis()
        results, verdicts, checks = self.run_product(facts)
        self.assertEqual(set(results.values()), {"verified"}, {k: v.reasons for k, v in verdicts.items() if v.result != "verified"})
        self.assertEqual([c["check"] for c in checks if c["result"] == "failed"], [])
        frequency = {json.dumps(f["conditions"], sort_keys=True): f["value"]["options"] for f in facts if f["fact_type"] == "premium_frequency"}
        self.assertEqual(frequency, {'{"premium_payment_term": "3_years"}': ["annual", "semi_annual", "quarterly", "monthly"],
                                     '{"premium_payment_term": "5_years"}': ["annual", "semi_annual", "quarterly", "monthly"],
                                     '{"premium_payment_term": "single"}': ["single"]})
        self.assertEqual(sum(f["fact_type"] == "minimum_premium" for f in facts), 9)
        location = verdicts[self.find(facts, "premium_frequency", premium_payment_term="3_years")["fact_id"]].locations[0]
        self.assertEqual((location["page"], location["row"], location["header"], location["columns"], location["sub_rows"]),
                         (21, "保費繳付方式", "最低保費要求", ["整付保費", "3年", "5年"], ["每年", "每半年", "每季", "每月"]))
        self.assertIn({"column": "整付保費", "sub_row": None,
                       "text": "6,500美元／50,000港元／43,000人民幣／8,500加元／8,500澳元／4,000英鎊／10,000新加坡元（整付保費）"}, location["cells"])

    def test_matrix_errors_do_not_pass(self):
        def mutated(fact_type, conditions, change):
            facts = self.genesis()
            fact = self.find(facts, fact_type, **conditions)
            change(fact)
            return facts, fact
        cases = [
            # a monthly minimum stored as the annual one, or multiplied into a yearly figure
            ("minimum_premium", {"premium_payment_term": "3_years", "payment_frequency": "monthly"}, lambda f: f["conditions"].update(payment_frequency="annual")),
            ("minimum_premium", {"premium_payment_term": "3_years", "payment_frequency": "monthly"}, lambda f: f["value"]["options"][0].update(amount=315 * 12)),
            # wrong column, wrong currency, a converted amount, a dropped currency
            ("minimum_premium", {"premium_payment_term": "5_years", "payment_frequency": "annual"}, lambda f: f["conditions"].update(premium_payment_term="3_years")),
            ("minimum_premium", {"premium_payment_term": "single"}, lambda f: f["value"]["options"][0].update(currency="HKD")),
            ("minimum_premium", {"premium_payment_term": "single"}, lambda f: f["value"]["options"][1].update(amount=50700)),
            ("minimum_premium", {"premium_payment_term": "single"}, lambda f: f["value"]["options"].pop()),
            # the single-premium cell read as a payment mode, a mode dropped or added, a missing term condition
            ("minimum_premium", {"premium_payment_term": "single"}, lambda f: f["conditions"].update(payment_frequency="annual")),
            ("premium_frequency", {"premium_payment_term": "3_years"}, lambda f: f["value"]["options"].remove("monthly")),
            ("premium_frequency", {"premium_payment_term": "single"}, lambda f: f["value"].update(options=["single", "annual"])),
            ("premium_frequency", {"premium_payment_term": "5_years"}, lambda f: f.update(conditions={})),
        ]
        for fact_type, conditions, change in cases:
            facts, fact = mutated(fact_type, conditions, change)
            self.assert_not_verified(facts, fact)

    def test_matrix_completeness_and_currency_consistency(self):
        facts = self.genesis()
        facts.remove(self.find(facts, "minimum_premium", premium_payment_term="5_years", payment_frequency="quarterly"))
        results, verdicts, _ = self.run_product(facts)
        for fact in facts:
            if fact["fact_type"] == "minimum_premium":
                self.assertEqual(results[fact["fact_id"]], "exception")
        facts = self.genesis()
        self.find(facts, "policy_currency")["value"]["options"].remove("SGD")
        results, verdicts, _ = self.run_product(facts)
        for fact in facts:
            if fact["fact_type"] in ("minimum_premium", "premium_frequency"):
                self.assertIn("matrix_currencies_differ_from_policy_currency", verdicts[fact["fact_id"]].reasons)

    # --- errors that must not pass ------------------------------------------------------------------------------

    def assert_not_verified(self, facts, fact):
        results, verdicts, _ = self.run_product(facts)
        self.assertNotEqual(results[fact["fact_id"]], "verified", verdicts[fact["fact_id"]].reasons)
        return verdicts[fact["fact_id"]]

    def test_wrong_column(self):
        facts = self.product("manulife-bright-care-pro")
        ten = self.find(facts, "entry_age", premium_payment_term="10_years")
        twenty_five = self.find(facts, "entry_age", premium_payment_term="25_years")
        ten["value"], twenty_five["value"] = twenty_five["value"], ten["value"]
        self.assert_not_verified(facts, ten)
        self.assert_not_verified(facts, twenty_five)

    def test_wrong_region_sub_row(self):
        facts = self.product("manupremier-protector")
        hk = self.find(facts, "entry_age", issue_region="HK", premium_payment_term="25_years")
        hk["conditions"]["issue_region"] = "MO"  # MO/25 years is 50, HK/25 years is 65
        self.assert_not_verified(facts, hk)

    def test_missing_condition(self):
        facts = self.product("manupremier-protector")
        fact = self.find(facts, "entry_age", issue_region="HK", premium_payment_term="5_years")
        del fact["conditions"]["issue_region"]
        self.assert_not_verified(facts, fact)
        facts = self.product("manulife-bright-care-pro")
        fact = self.find(facts, "entry_age", premium_payment_term="10_years")
        fact["conditions"] = {}
        self.assert_not_verified(facts, fact)

    def test_missed_variant_blocks_the_whole_row(self):
        facts = self.product("manulife-bright-care-pro")
        dropped = self.find(facts, "entry_age", premium_payment_term="25_years")
        facts.remove(dropped)
        results, verdicts, _ = self.run_product(facts)
        for fact in facts:
            if fact["fact_type"] == "entry_age":
                self.assertEqual(results[fact["fact_id"]], "exception")
                self.assertTrue(any(r.startswith("row_has_variants_not_stored") for r in verdicts[fact["fact_id"]].reasons))

    def test_wrong_unit_amount_currency_and_bound(self):
        cases = [
            ("manulife-bright-care-pro", "entry_age", {"premium_payment_term": "10_years"}, lambda v: v["min"].update(unit="years")),
            ("manulife-bright-care-pro", "minimum_nominal_amount", {}, lambda v: v["options"][0].update(amount=10000)),
            ("genesis-centurion", "policy_currency", {}, lambda v: v["options"].remove("SGD")),
            ("goldenstart", "entry_age", {}, lambda v: v["max"].update(value=86)),
            ("universal-life", "payment_currencies", {}, lambda v: v.pop("restrictions")),
        ]
        for slug, fact_type, conditions, mutate in cases:
            facts = self.product(slug)
            fact = self.find(facts, fact_type, **conditions)
            mutate(fact["value"])
            self.assert_not_verified(facts, fact)

    def test_plan_role_column_swap(self):
        facts = self.product("manuterm")
        base = self.find(facts, "minimum_nominal_amount", plan_role="base_plan")
        rider = self.find(facts, "minimum_nominal_amount", plan_role="rider")
        base["conditions"], rider["conditions"] = rider["conditions"], base["conditions"]
        self.assert_not_verified(facts, base)
        self.assert_not_verified(facts, rider)

    def test_source_conflict(self):
        facts = self.product("goldenstart")
        fact = self.find(facts, "entry_age")
        fact["conflicts_with"] = ["00000000-0000-4000-8000-000000000001"]
        verdict = self.assert_not_verified(facts, fact)
        self.assertIn("unresolved_conflict", verdict.reasons)

    def test_changed_document_or_version(self):
        facts = self.product("universal-life")
        fact = self.find(facts, "entry_age")
        fact["evidence"][0]["sha256"] = "0" * 64
        self.assertIn("sha256_mismatch", self.assert_not_verified(facts, fact).reasons)
        facts = self.product("universal-life")
        fact = self.find(facts, "entry_age")
        for item in facts:
            item["version_label"] = "MKTPP63C (03/2026)"
        self.assertIn("version_label_not_in_document", self.assert_not_verified(facts, fact).reasons)

    def test_wrong_product_document(self):
        facts = self.product("universal-life")
        fact = self.find(facts, "entry_age")
        fact["product_name"] = "精選定期壽險"
        self.assertIn("document_of_another_product", self.assert_not_verified(facts, fact).reasons)

    def test_text_rules_reject_wrong_values(self):
        cases = [
            ("manulife-supreme-vhis-flexi-plan", "savings_component", lambda f: f["value"].update(value=True)),
            ("goldenstart", "plan_options", lambda f: f["value"]["options_zh"].pop()),
            ("universal-life", "issue_region", lambda f: f["value"].update(options=["HK"])),
            ("manulife-supreme-vhis-flexi-plan", "age_basis", lambda f: f["value"].update(value="age_nearest_birthday")),
            ("manuterm", "whole_life_or_term", lambda f: f["value"].update(value="whole_life")),
        ]
        for slug, fact_type, mutate in cases:
            facts = self.product(slug)
            fact = self.find(facts, fact_type)
            mutate(fact)
            self.assert_not_verified(facts, fact)

    def test_deductible_wrong_plan_or_amount(self):
        facts = self.product("manulife-supreme-vhis-flexi-plan")
        leaflet = self.find(facts, "deductible_options", plan_option="智選")
        leaflet["conditions"]["plan_option"] = "精選"  # 精選 has an 8,000 option, 智選 does not
        self.assert_not_verified(facts, leaflet)
        facts = self.product("manulife-supreme-vhis-flexi-plan")
        provision = next(f for f in facts if f["fact_type"] == "deductible_options" and f["conditions"].get("deductible_amount") == 22800)
        provision["value"]["amount"] = 45000
        self.assert_not_verified(facts, provision)


if __name__ == "__main__":
    unittest.main()
