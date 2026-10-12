"""Brochure feature rules (#85, verifier mv-1.2).

Synthetic tests run everywhere: a fake library with invented page text, exercising the rule engine (cited page only,
complete sentences, footnotes, value equality, ambiguity, unknown fields, policy-confirmation types, fact order).
Real-PDF tests run only where the local official PDFs and staged records exist (never in Git, so not in CI).
"""
import copy
import importlib.util
import json
import random
import unittest
from pathlib import Path

from scripts.product_ingestion.verify import feature_rules
from scripts.product_ingestion.verify.rules import squash

ROOT = Path(__file__).resolve().parents[1]
IMPORT_DIR = ROOT / "data/import/manulife"
RECORDS = ROOT / "data/staging/product-facts/db-records.json"
REAL = (IMPORT_DIR / "manu-term.pdf").exists() and (IMPORT_DIR / "manulife-bright-care-pro.pdf").exists() and RECORDS.exists() \
    and importlib.util.find_spec("pdfplumber") is not None

URL = "https://www.manulife.com.hk/content/dam/synthetic/term.pdf"


class FakeLibrary:
    """Pages of invented text; flow_text returns them squashed, as the real library does."""

    documents = {}  # no manifest: product checks find no brochure rows

    def __init__(self, pages):
        self.pages = {n: squash(t) for n, t in pages.items()}

    def filename(self, url):
        return url.rsplit("/", 1)[-1]

    def sha(self, filename):
        return "a" * 64

    def page_count(self, filename):
        return max(self.pages)

    def flow_text(self, filename, number):
        return self.pages.get(number, "")


# Invented brochure text in the shape of the real sentences (numbers changed so nothing here is a product fact).
P2 = ("您可以選擇於受保人 61 歲前，把「精選定期壽險」轉換為另一份終身壽險計劃，而無須提供健康證明 3 。"
      "您的保費於首 12 或 22 個保單年度（「首個水平保費期」）內保證不變。保費將於首個水平保費期完結時及其後每 12 年調整 2 ，"
      "您的保費於每次調整後的 12 個保單年度內維持不變。")
P3 = ("註：2. 我們保留權利於首個水平保費期完結時及其後每10年調整保費率。保費將按受保人當時已達年齡及當時適用之保費率調整。"
      "3. 新保單之身故賠償額不會高於本計劃於保單轉換日之身故賠償額。我們會於保單轉換日釐定適用之新保單及其條款及細則。")


def fact(fact_type, value, page, text, aspect=None, conditions=None, **extra):
    return {"fact_id": f"{fact_type}-{aspect}-{page}", "fact_type": fact_type, "fact_aspect": aspect, "conditions": conditions or {},
            "value": value, "source_authority": "product_summary", "requires_policy_confirmation": False, "requires_human_review": False,
            "evidence": [{"source_url": URL, "page_number": page, "evidence_text": text}], **extra}


CONVERSION = lambda age=61, page=2: fact(  # noqa: E731
    "conversion_options", {"convert_to": "whole_life_plan", "insured_age_below": age, "evidence_of_insurability_required": False},
    page, "選擇於受保人61歲前，把「精選定期壽險」轉換為另一份終身壽險計劃，而無須提供健康證明")


class FeatureRuleEngineTest(unittest.TestCase):
    def verdict(self, f, pages=None):
        return feature_rules.verify_feature(f, FakeLibrary(pages or {2: P2, 3: P3}))

    def test_complete_sentence_and_footnote_verify(self):
        v = self.verdict(CONVERSION())
        self.assertEqual(v.result, "verified", v.reasons)
        self.assertEqual([(loc["page"], loc.get("role")) for loc in v.locations], [(2, None), (3, "footnote")])

    def test_a_wrong_number_is_an_exception_never_a_repair(self):
        v = self.verdict(CONVERSION(age=65))
        self.assertEqual(v.result, "exception")
        self.assertTrue(v.reasons[0].startswith("value_differs_from_source:"), v.reasons)
        self.assertIn('"insured_age_below": 61', v.reasons[0])

    def test_only_the_cited_page_counts(self):
        # The sentence is on p.2; a fact citing p.3 is not verified by p.2's text.
        v = self.verdict(CONVERSION(page=3))
        self.assertEqual((v.result, v.reasons), ("exception", ["evidence_text_not_on_cited_page:p.3"]))

    def test_a_missing_footnote_is_an_exception(self):
        v = self.verdict(CONVERSION(), {2: P2, 3: "註：2. 其他內容。"})
        self.assertEqual(v.result, "exception")
        self.assertTrue(v.reasons[0].startswith("footnote_missing:"), v.reasons)

    def test_two_different_readings_on_the_cited_pages_are_ambiguous(self):
        twice = P2 + "您可以選擇於受保人 60 歲前，把「精選定期壽險」轉換為另一份終身壽險計劃，而無須提供健康證明 3 。"
        v = self.verdict(CONVERSION(), {2: twice, 3: P3})
        self.assertEqual((v.result, v.reasons), ("exception", ["sentence_ambiguous_on_cited_pages:main"]))

    def test_an_unknown_value_field_is_not_ignored(self):
        f = CONVERSION()
        f["value"] = {**f["value"], "standard_policies_only": True}
        v = self.verdict(f)
        self.assertEqual(v.result, "exception")
        self.assertTrue(v.reasons[0].startswith("value_differs_from_source:"))

    def test_an_unhandled_aspect_or_condition_has_no_rule(self):
        for f in (dict(CONVERSION(), fact_aspect="cap"), dict(CONVERSION(), conditions={"issue_region": "MO"})):
            self.assertEqual(self.verdict(f).reasons, ["no_rule_for_fact_shape"])

    def test_a_policy_confirmation_type_is_never_verified_from_a_brochure(self):
        f = dict(CONVERSION(), requires_policy_confirmation=True)
        self.assertEqual(self.verdict(f).reasons, ["requires_policy_confirmation_not_by_brochure"])
        self.assertEqual(self.verdict(dict(f, source_authority="contractual")).result, "verified")
        self.assertEqual(self.verdict(dict(CONVERSION(), requires_human_review=True)).reasons, ["requires_human_review"])

    def test_a_dependency_draft_needs_every_part(self):
        basis = fact("premium_adjustment", {"basis": "attained_age_and_current_premium_rates", "level_years_after_each_adjustment": 12},
                     3, "保費將按受保人當時已達年齡及當時適用之保費率調整", aspect="basis")
        basis["evidence"].append({"source_url": URL, "page_number": 2, "evidence_text": "您的保費於每次調整後的12個保單年度內維持不變"})
        self.assertEqual(self.verdict(basis).result, "verified")
        one_page = copy.deepcopy(basis)
        one_page["evidence"] = one_page["evidence"][:1]  # the "level for N years" sentence is on a page it does not cite
        self.assertEqual(self.verdict(one_page).reasons, ["sentence_not_on_cited_page:basis"])

    def test_a_description_that_does_not_print_participation_is_not_verified(self):
        f = fact("product_nature", {"description_zh": "沒有儲蓄成分的保障計劃", "participating": False, "long_term": False},
                 4, "本產品是一份沒有儲蓄成分的保障計劃")
        v = feature_rules.verify_feature(f, FakeLibrary({4: "本產品是一份沒有儲蓄成分的保障計劃。本產品沒有現金價值。"}))
        self.assertEqual(v.result, "exception")
        self.assertIn("not_stated", v.reasons[0])

    def test_verdicts_do_not_depend_on_fact_order(self):
        from scripts.product_ingestion.verify import verify as engine

        facts = [CONVERSION(), CONVERSION(age=65), CONVERSION(page=3)]
        for f, fid in zip(facts, ("a", "b", "c")):
            f["fact_id"] = fid
        library = FakeLibrary({2: P2, 3: P3})
        original = engine.document_checks
        engine.document_checks = lambda fact, lib: []  # source rules are tested with the real PDFs below
        try:
            results = []
            for seed in range(4):
                shuffled = facts[:]
                random.Random(seed).shuffle(shuffled)
                verdicts, _ = engine.verify_product([dict(f, review_status="needs_review") for f in shuffled], library)
                results.append({k: (v.result, v.reasons) for k, v in verdicts.items()})
        finally:
            engine.document_checks = original
        self.assertTrue(all(r == results[0] for r in results))
        self.assertEqual(results[0]["a"][0], "verified")


@unittest.skipUnless(REAL, "local official PDFs and staged records not present")
class RealBrochureFeatureTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        from scripts.product_ingestion.facts import feature_drafts
        from scripts.product_ingestion.verify import feature_dryrun
        from scripts.product_ingestion.verify.verify import Library

        load = lambda p: json.loads((ROOT / p).read_text(encoding="utf-8"))  # noqa: E731
        cls.manifest, cls.batch = load("data/import/manulife/manifest.json"), load("data/staging/manulife-import/catalog-batch.json")
        cls.records = load("data/staging/product-facts/db-records.json")["facts"]
        cls.vocabulary = load("data/catalog/product-fact-vocabulary.json")["fact_types"]
        library = Library(cls.manifest, IMPORT_DIR)
        try:
            cls.drafts, cls.problems = feature_drafts.build(library, cls.batch, {r["id"] for r in cls.records})
        finally:
            library.close()
        cls.dryrun = staticmethod(lambda records, drafts: feature_dryrun.run(records, drafts, ["manulife-bright-care-pro", "manuterm"], cls.manifest,
                                                                         IMPORT_DIR, cls.vocabulary, cls.batch))
        cls.report = cls.dryrun(cls.records, cls.drafts)

    def results(self, report=None):
        return {f["fact_id"]: (f["result"], f["reasons"]) for p in (report or self.report)["products"].values() for f in p["facts"]}

    def test_drafts_are_found_on_their_pages_once_each(self):
        self.assertEqual(self.problems, [])
        self.assertEqual(len({d["id"] for d in self.drafts}), 4)
        self.assertTrue(all(d["review_status"] == "needs_review" and d["source_authority"] == "product_summary" for d in self.drafts))

    def test_known_verdicts(self):
        results = self.results()
        verified = {fid for fid, (r, _) in results.items() if r == "verified"}
        expected = {
            "0b223036-885c-5e3b-b68c-9436cbff66a2", "8cfe1776-59e5-5a7a-a82b-2c9fb84789fd", "00987fe9-197c-55e4-a351-5dd30d01e3f7",
            "bf62df4e-3ac7-5e37-9420-fee22d10297d", "112195ea-f9a4-517b-8122-672ec33bea0b", "0477fe14-6554-5462-aa86-60d3100196ae",
            "f32e0f9d-536f-5a25-a4ad-37f3ed03dee4", "aadd9d1e-7c7e-5145-a441-3778d539c98f", "c6f47ff6-a7a2-5c57-816b-35fed00c1a41",
            *(d["id"] for d in self.drafts),
        }
        self.assertEqual(verified, expected)
        # Facing-page duplicates of a spread are not evidence; policy-confirmation types are never verified.
        self.assertIn("evidence_text_not_on_cited_page:p.5", results["1d0cc32f-0acd-54cb-851b-f6d0a4ec8c30"][1])
        self.assertEqual(results["39eb6a32-b2de-54a0-9a51-a6be06604ead"][1], ["requires_policy_confirmation_not_by_brochure"])
        self.assertEqual(results["aaaa2d82-d834-5133-88b1-19803c24fd8c"][1], ["requires_policy_confirmation_not_by_brochure"])

    def mutate(self, fact_id, change):
        records = copy.deepcopy(self.records)
        target = next(r for r in records if r["id"] == fact_id)
        change(target)
        return self.results(self.dryrun(records, self.drafts))[fact_id]

    def test_every_kind_of_error_fails(self):
        conversion = "0b223036-885c-5e3b-b68c-9436cbff66a2"
        cases = {
            "number": lambda r: r["value_jsonb"].update(insured_age_below=60),
            "page": lambda r: r["evidence"][0].update(page_number=4),
            "version": lambda r: r.update(version_label="MKTPP41C (01/2026)"),
            "sha": lambda r: r["evidence"][0]["document"].update(sha256="0" * 64),
            "unknown field": lambda r: r["value_jsonb"].update(extra=True),
            "aspect": lambda r: r.update(fact_aspect="terms"),
        }
        for name, change in cases.items():
            with self.subTest(name):
                self.assertEqual(self.mutate(conversion, change)[0], "exception")

    def test_the_report_turns_into_fact_calls_only(self):
        from scripts.product_ingestion.verify import record

        report = json.loads(json.dumps(self.report))  # as written to disk
        batches = record.build(report, self.manifest, IMPORT_DIR, facts_only=True)
        calls = [c for calls in batches.values() for c in calls]
        self.assertEqual(len(calls), sum(len(p["facts"]) for p in report["products"].values()))
        self.assertTrue(all("product_fact_machine_verify_record" in c and '"mv-1.2"' in c for c in calls))
        self.assertFalse(any("product_version_machine_check_record" in c for c in calls))

    def test_order_of_records_changes_nothing(self):
        shuffled = self.records[:]
        random.Random(7).shuffle(shuffled)
        self.assertEqual(self.results(self.dryrun(shuffled, list(reversed(self.drafts)))), self.results())


class RecordFactsOnlyTest(unittest.TestCase):
    """record.py --facts-only never writes a product-level check (a failed one would block a published version)."""

    def test_product_check_is_left_out(self):
        from scripts.product_ingestion.verify import record

        manifest = {"products": [{"documents": [{"filename": "term.pdf", "source_url": URL}]}]}
        verdicts = {"products": {"syn": {"checks": [{"check": "row_without_fact:entry_age", "result": "failed"}], "facts": [
            {"fact_id": "00000000-0000-4000-8000-000000000001", "fact_type": "conversion_options", "fact_aspect": None, "value": {}, "conditions": {},
             "result": "verified", "reasons": [], "locations": [], "method": "feature:main", "documents": [["term.pdf", "a" * 64]]}]}}}
        with_check = record.build(verdicts, manifest, ".")["syn"]
        facts_only = record.build(verdicts, manifest, ".", facts_only=True)["syn"]
        self.assertTrue(any("product_version_machine_check_record" in c for c in with_check))
        self.assertEqual(len(facts_only), 1)
        self.assertIn("product_fact_machine_verify_record", facts_only[0])


if __name__ == "__main__":
    unittest.main()
