"""Policy provisions next to brochures (#34): manifest scope, importer scope check, extraction profile, comparison.

Synthetic text only (合成自願醫保計劃, plans 甲 / 乙): the wording mirrors the structure of VHIS policy provisions so
the rules are exercised, but no insurer document is used. Nothing here touches a database or the network.
"""
import copy
import json
import unittest
from pathlib import Path
from unittest import mock

from scripts.product_ingestion.facts import policy_compare, policy_provisions, policy_rules
from scripts.product_ingestion.facts.pages import Page
from scripts.product_ingestion.facts.vocabulary import ConditionError, build_vocabulary, normalise_conditions
from scripts.product_ingestion.manulife import plan_options
from scripts.product_ingestion.manulife.import_pdfs import db_import_blockers, scope_check
from scripts.product_ingestion.manulife.manifest import validate_manifest
from scripts.validate_data import ROOT

SLUG = "synthetic-vhis-flexi"
NAME = "合成自願醫保計劃"
LABELS = {SLUG: {"a": "甲", "b": "乙"}}
PAGE_URL = f"https://www.manulife.com.hk/zh-hk/individual/products/health/vhis/{SLUG}.html"
PDF = "https://www.manulife.com.hk/content/dam/insurance/hk/zh-hk/documents/products/health/{}"


def general_pages(grace_days=31):
    return [
        Page(number=1, text=f"本頁內容屬於自願醫保認可產品（編號:F99999）的條款及保障。\n1\n第三部分 保費條文\n3. 寬限期\n"
                            f"本公司將給予保單持有人三十一（{grace_days}）日繳交保費的寬限期，由每期保費到期日起計。"),
        Page(number=2, text="2\n第四部分 續保條文\n本條款及保障會在繳交保費後於保單生效日起生效，並按本第四部分條款在每個保單年度續保，"
                            "受保人獲保證終生續保。"),
    ]


def schedule_page(label, deductible="0", annual="1,000,000", ward="普通房"):
    return Page(number=3, text="\n".join([
        "本頁內容屬於自願醫保認可產品（編號:F99999）的條款及保障。", "3", "保障表", f"{NAME}({label})", "指定病房級別",
        f"• 於香港、澳洲及新西蘭住院：{ward}", "I. 基本保障之保障項目(a) – (l)及", "III. 額外保障之保障項目(i) – (xv)",
        "的自付費", f"{deductible} 港元", "地域範圍限制", "地域範圍限制", "亞洲", "以下項目除外：", "• 額外保障之保障項目(xv)：全球",
        "延伸地域範圍限制", "保障項目 (3) (4) 賠償限額（港元）", "I. 基本保障", "(a) 病房及膳食 全數賠償 (5)",
        "(b) 外科醫生費 不論手術的分類全數賠償 (5)", "II. 其他保障", "(i) 恩恤身故賠償 $80,000",
        "III. 額外保障之保障項目(i) – (xv) 的", "每年保障限額", f"每保單年度${annual}", "註解–", "(5) 全數賠償是指不設分項賠償限額",
    ]))


def document(plan, deductible, filename=None):
    filename = filename or f"{plan}-{deductible}-ded.pdf"
    return {"filename": filename, "document_type": "policy_provisions", "source_url": PDF.format(filename), "language": "zh-HK",
            "scope": {"plan_option": plan, "deductible": {"amount": deductible, "currency": "HKD"},
                      "certified_plan_number": f"F99999-0{1 if plan == 'a' else 2}-000-01"}}


def extract(specs):
    """specs: [(document, pages)] → merged facts and scope report, as the CLI would produce."""
    per_document = []
    for doc, pages in specs:
        entries, warnings = policy_provisions.read_document(doc, pages, slug=SLUG, product_name_zh=NAME)
        assert not warnings, warnings
        per_document.append((doc, "0" * 64, entries))
    return policy_provisions.merge(per_document, SLUG)


def standard_specs(grace_b=31):
    a0 = general_pages() + [schedule_page("甲", "0")]
    a10 = general_pages() + [schedule_page("甲", "10,000")]
    b0 = general_pages(grace_b) + [schedule_page("乙", "0", annual="3,000,000", ward="半私家房")]
    return [(document("a", 0), a0), (document("a", 10000), a10), (document("b", 0), b0)]


def facts_of(facts, field, **conditions):
    return [f for f in facts if f["field"] == field and all(f["conditions"].get(k) == v for k, v in conditions.items())]


def manifest_with(*documents):
    brochure = {"filename": "synthetic-leaflet.pdf", "document_type": "product_brochure", "source_url": PDF.format("leaflet.pdf")}
    return {"schema_version": 1,
            "insurer": {"slug": "manulife-hk", "name_en": "Manulife Hong Kong", "name_zh_hk": "宏利香港"},
            "products": [{"product_name_zh_hk": NAME, "product_name_en_hk": "Synthetic VHIS Flexi", "category": "health",
                          "subcategory": "vhis", "product_page_url": PAGE_URL, "documents": [brochure, *documents]}]}


class ManifestScopeTests(unittest.TestCase):
    def errors(self, *documents):
        return validate_manifest(manifest_with(*documents)).errors

    def test_brochure_and_scoped_policy_documents_coexist(self):
        result = validate_manifest(manifest_with(document("a", 0), document("a", 10000), document("b", 0)))
        self.assertEqual(result.errors, [])
        self.assertEqual(len(result.documents()), 4)

    def test_new_fields_are_optional(self):
        plain = {"filename": "p.pdf", "document_type": "policy_provisions", "source_url": PDF.format("p.pdf")}
        self.assertEqual(self.errors(plain), [])

    def test_scope_is_strict(self):
        def scoped(**scope):
            doc = document("a", 0)
            doc["scope"] = scope
            return doc
        cases = {
            "unknown keys": scoped(plan_option="a", product_category="health"),
            "must be {": scoped(deductible=22800),  # a bare number would hide the currency
            "integer >= 0": scoped(deductible={"amount": -1, "currency": "HKD"}),
            "got True": scoped(deductible={"amount": True, "currency": "HKD"}),
            "got '22800'": scoped(deductible={"amount": "22800", "currency": "HKD"}),
            "currency: must be one of": scoped(deductible={"amount": 0, "currency": "港元"}),
            "lower-case code": scoped(plan_option="精選"),
            "upper-case code": scoped(certified_plan_number="f00041 06"),
            "non-empty object": scoped(),
        }
        for expected, doc in cases.items():
            with self.subTest(expected):
                self.assertTrue(any(expected in error for error in self.errors(doc)), self.errors(doc))

    def test_language_is_zh_hk_or_en_hk(self):
        doc = document("a", 0)
        doc["language"] = "zh-Hant"
        self.assertTrue(any("language must be one of" in error for error in self.errors(doc)))

    def test_indistinguishable_documents_are_refused(self):
        twin = document("a", 0, filename="copy.pdf")
        self.assertTrue(any("same document_type, language and scope" in e for e in self.errors(document("a", 0), twin)))

    def test_committed_vhis_documents_keep_plan_and_deductible(self):
        manifest = json.loads((ROOT / "data/import/manulife/manifest.json").read_text(encoding="utf-8"))
        vhis = next(p for p in manifest["products"] if p["product_name_en_hk"] == "Manulife Supreme VHIS Flexi Plan")
        self.assertEqual(vhis["category"], "health")  # scope never leaks into the product classification
        scopes = {d["filename"]: d.get("scope") for d in vhis["documents"]}
        self.assertIsNone(scopes["vhis-supreme-leaflet.pdf"])
        self.assertEqual(scopes["advance-22800-ded-policy-provision-current.pdf"],
                         {"plan_option": "advance", "deductible": {"amount": 22800, "currency": "HKD"},
                          "certified_plan_number": "F00041-03-000-06"})
        for code in {s["plan_option"] for s in scopes.values() if s}:
            self.assertIsNotNone(plan_options.label_for("manulife-supreme-vhis-flexi-plan", code))


@mock.patch.dict(plan_options.PLAN_OPTION_LABELS, LABELS)
class ImporterScopeTests(unittest.TestCase):
    def pages(self, label="甲", deductible="0"):
        return [{"index": 0, "text": f"保障表\n{NAME}({label})\n的自付費\n{deductible} 港元\n只適用於甲及乙計劃級別"}]

    def check(self, scope, **page):
        return scope_check(scope, self.pages(**page), NAME, SLUG)

    def test_match_without_certified_number_in_text(self):
        result = self.check(document("a", 0)["scope"])
        self.assertEqual(result, {"status": "match", "fields": {"plan_option": "match", "deductible": "match",
                                                                "certified_plan_number": "not_found"}})

    def test_conflicts_and_unverified(self):
        scope = document("a", 0)["scope"]
        self.assertEqual(self.check(scope, label="乙")["status"], "conflict")
        self.assertEqual(self.check(scope, deductible="10,000")["status"], "conflict")
        self.assertEqual(scope_check(scope, [{"index": 0, "text": "沒有計劃標題"}], NAME, SLUG)["status"], "unverified")
        self.assertEqual(scope_check({"plan_option": "z"}, self.pages(), NAME, SLUG)["fields"]["plan_option"], "no_label")

    def test_blockers(self):
        record = {"status": "needs_review", "product": {"identity_source": "manifest", "identity_check": {"status": "match"}},
                  "document": {"source_url": PDF.format("x.pdf"), "type_check": "match", "language_check": "match",
                               "scope_check": {"status": "match"}}}
        self.assertEqual(db_import_blockers(record), [])
        for key, value, blocker in (("scope_check", {"status": "conflict"}, "scope_conflict"),
                                    ("scope_check", {"status": "unverified"}, "scope_unverified"),
                                    ("language_check", "conflict", "language_conflict")):
            broken = copy.deepcopy(record)
            broken["document"][key] = value
            self.assertIn(blocker, db_import_blockers(broken))


@mock.patch.dict(plan_options.PLAN_OPTION_LABELS, LABELS)
class ExtractionTests(unittest.TestCase):
    def test_product_scope_fact_is_one_fact_with_evidence_from_every_document(self):
        facts, report = extract(standard_specs())
        grace = facts_of(facts, "grace_period")
        self.assertEqual(len(grace), 1)
        self.assertEqual(grace[0]["conditions"], {})
        self.assertEqual(grace[0]["value"], {"value": 31, "unit": "days", "from": "premium_due_date"})
        self.assertEqual(len(grace[0]["documents"]), 3)
        self.assertEqual(report["demoted_to_variant"], [])

    def test_plan_and_deductible_dimensions_are_preserved(self):
        facts, _ = extract(standard_specs())
        limits = {f["conditions"]["plan_option"]: f["value"]["amount"] for f in facts_of(facts, "annual_benefit_limit")}
        self.assertEqual(limits, {"甲": 1_000_000, "乙": 3_000_000})
        self.assertEqual(len(facts_of(facts, "annual_benefit_limit", plan_option="甲")[0]["documents"]), 2)  # both 甲 deductibles
        deductibles = sorted((f["conditions"]["plan_option"], f["conditions"]["deductible_amount"], f["conditions"]["deductible_currency"],
                              f["value"]["amount"]) for f in facts_of(facts, "deductible_options"))
        self.assertEqual(deductibles, [("乙", 0, "HKD", 0), ("甲", 0, "HKD", 0), ("甲", 10000, "HKD", 10000)])
        for fact in facts:
            normalise_conditions(fact["conditions"])  # every condition key is in the vocabulary

    def test_rows_identical_in_every_plan_drop_the_plan_condition(self):
        facts, report = extract(standard_specs())
        ward_room = facts_of(facts, "benefit_item_limit", benefit_item="病房及膳食")
        self.assertEqual([(f["conditions"], f["scope"]) for f in ward_room], [({"benefit_item": "病房及膳食"}, "product")])
        self.assertIn({"field": "benefit_item_limit", "conditions": {"benefit_item": "病房及膳食"}}, report["generalised_over_plans"])
        # ward level differs by plan: stays per plan
        self.assertEqual(sorted(f["conditions"]["plan_option"] for f in facts_of(facts, "ward_level")), ["乙", "甲"])

    def test_a_contradicted_declaration_falls_back_to_variant_scope(self):
        facts, report = extract(standard_specs(grace_b=30))
        grace = facts_of(facts, "grace_period")
        self.assertEqual(sorted((f["conditions"]["plan_option"], f["conditions"]["deductible_amount"], f["value"]["value"]) for f in grace),
                         [("乙", 0, 30), ("甲", 0, 31), ("甲", 10000, 31)])
        self.assertEqual(report["demoted_to_variant"][0]["field"], "grace_period")

    def test_authority_comes_from_the_document_type_only(self):
        facts, _ = extract(standard_specs())
        self.assertEqual({f["source_authority"] for f in facts}, {"contractual"})
        self.assertEqual({f["review_status"] for f in facts}, {"needs_review"})
        self.assertFalse(any("supersedes_fact_id" in f or "reviewed_by" in f for f in facts))
        # the same wording in a document of another type never becomes contractual
        brochure = dict(document("a", 0), document_type="product_brochure")
        entries, _ = policy_provisions.read_document(brochure, standard_specs()[0][1], slug=SLUG, product_name_zh=NAME)
        facts, _ = policy_provisions.merge([(brochure, "0" * 64, entries)], SLUG)
        self.assertEqual({f["source_authority"] for f in facts}, {"product_summary"})

    def test_rules_find_nothing_rather_than_guess(self):
        empty = [Page(number=1, text="本頁沒有相關條文。")]
        entries, warnings = policy_provisions.read_document(document("a", 0), empty, slug=SLUG, product_name_zh=NAME)
        self.assertEqual(entries, [])
        self.assertEqual(warnings, ["schedule_not_found:甲"])

    def test_compatibility_ideographs_are_matched_but_evidence_stays_verbatim(self):
        text = "就最接近受保人五十(50)、六十(60)歲生日的續保日"  # 六 printed as U+F9D1, as in the real VHIS PDFs
        policy = policy_rules.PolicyText([Page(number=1, text=text)])
        self.assertIsNone(__import__("re").search(r"六十\(60\)", text))
        page, match = policy.search(r"五十\(50\)、六十\((\d+)\)歲")
        self.assertEqual((page, match.group(1)), (1, "60"))
        self.assertIn("六", match.group(0))  # evidence is the original text, not the folded one


class ComparisonTests(unittest.TestCase):
    def brochure(self, field, value, **conditions):
        return {"field": field, "value": value, "conditions": conditions, "source": {"page": 9}, "evidence": "合成單張文字"}

    def policy(self, field, value, scope="product", **conditions):
        return {"field": field, "value": value, "conditions": conditions, "scope": scope, "source_authority": "contractual",
                "evidence": [{"filename": "a-0-ded.pdf", "page": 3, "evidence": "合成條款文字", "role": "primary"}]}

    def classify(self, policy, *brochure):
        return policy_compare.classify(policy, list(brochure))[0]

    def test_five_classes(self):
        grace = self.brochure("grace_period", {"value": 31, "unit": "days"})
        self.assertEqual(self.classify(self.policy("grace_period", {"value": 31, "unit": "days"}), grace), "CONFIRMS")
        self.assertEqual(self.classify(self.policy("grace_period", {"value": 31, "unit": "days", "from": "premium_due_date"}), grace),
                         "REFINES")
        self.assertEqual(self.classify(self.policy("grace_period", {"value": 30, "unit": "days"}), grace), "CONFLICTS")
        self.assertEqual(self.classify(self.policy("suicide_clause_period", {"value": 1, "unit": "years"}), grace),
                         "NEW_CONTRACTUAL_ONLY")
        ward = self.brochure("ward_level", {"ward_zh": "半私家房"}, plan_option="甲", region_zh="於亞洲其他地方")
        self.assertEqual(self.classify(self.policy("ward_level", {"ward_zh": "半私家房"}, "plan", plan_option="甲",
                                                   region_zh="於世界各地"), ward), "UNMATCHED")

    def test_scope_and_label_alignment(self):
        # a brochure fact without a plan condition speaks for every plan
        full = self.brochure("benefit_item_limit", {"full_cover": True}, benefit_item="入院前或出院後／日間手術前後的門診護理")
        policy = self.policy("benefit_item_limit", {"full_cover": True, "limits_zh": "30日"}, "plan", plan_option="甲",
                             benefit_item="入院前或出院後 /日間手術前後的門診護理")
        self.assertEqual(self.classify(policy, full), "REFINES")
        # labels: NFKC, whitespace, footnote marks and 之 do not make a different benefit
        cash = self.brochure("benefit_item_limit", {"amount": 1000, "currency": "HKD"}, plan_option="甲", benefit_item="較低病房級別之現金保障")
        self.assertEqual(self.classify(self.policy("benefit_item_limit", {"amount": 1000, "currency": "HKD"}, "plan",
                                                   plan_option="甲", benefit_item="較低病房級別現金保障"), cash), "CONFIRMS")
        # a plan-specific brochure fact does not speak for another plan
        self.assertEqual(self.classify(self.policy("benefit_item_limit", {"amount": 1000, "currency": "HKD"}, "plan",
                                                   plan_option="乙", benefit_item="較低病房級別現金保障"), cash), "UNMATCHED")

    def test_deductible_against_the_plans_options(self):
        options = self.brochure("deductible_options", {"options": [{"amount": 0, "currency": "HKD"}, {"amount": 10000, "currency": "HKD"}]},
                                plan_option="甲")
        listed = self.policy("deductible_options", {"amount": 10000, "currency": "HKD"}, "variant", plan_option="甲",
                             deductible_amount=10000, deductible_currency="HKD")
        unlisted = self.policy("deductible_options", {"amount": 5000, "currency": "HKD"}, "variant", plan_option="甲",
                               deductible_amount=5000, deductible_currency="HKD")
        self.assertEqual(self.classify(listed, options), "REFINES")
        self.assertEqual(self.classify(unlisted, options), "CONFLICTS")

    def test_by_plan_matrix_is_projected(self):
        matrix = self.brochure("geographical_coverage", {"by_plan": [{"plan_option": ["甲"], "region_zh": "亞洲，包括澳洲"},
                                                                     {"plan_option": ["乙"], "region_zh": "全球（美國除外）"}]},
                               treatment="non_emergency")
        same = self.policy("geographical_coverage", {"region_zh": "全球(美國除外)"}, "plan", plan_option="乙", treatment="non_emergency")
        worded = self.policy("geographical_coverage", {"region_zh": "亞洲"}, "plan", plan_option="甲", treatment="non_emergency")
        self.assertEqual(self.classify(same, matrix), "CONFIRMS")
        self.assertEqual(self.classify(worded, matrix), "UNMATCHED")  # not a conflict: definitions decide

    def test_proposals_never_approve_supersede_or_change_inputs(self):
        grace = self.brochure("grace_period", {"value": 31, "unit": "days"})
        policy_doc = {"facts": [self.policy("grace_period", {"value": 31, "unit": "days"}),
                                self.policy("grace_period", {"value": 30, "unit": "days"}),
                                self.policy("termination_conditions", {"events": ["x"]})]}
        brochure_doc = {"product": {"slug": SLUG, "document_version": "MKTPP999C (01/2026)"}, "facts": [grace]}
        before = copy.deepcopy((policy_doc, brochure_doc))
        result = policy_compare.compare(policy_doc, brochure_doc)
        self.assertEqual((policy_doc, brochure_doc), before)
        self.assertEqual(result["counts"], {"CONFIRMS": 1, "REFINES": 0, "CONFLICTS": 1, "NEW_CONTRACTUAL_ONLY": 1, "UNMATCHED": 0})
        for row in result["rows"]:
            self.assertEqual(row["proposal"]["review_status"], "needs_review")
            self.assertIsNone(row["proposal"]["supersedes_fact_id"])
        confirm = result["rows"][0]["proposal"]
        self.assertEqual(confirm["action"], "add_policy_evidence_to_existing_fact")
        self.assertEqual(result["rows"][0]["brochure_facts"][0]["evidence"], "合成單張文字")  # the brochure evidence stays


class VocabularyAndSafetyTests(unittest.TestCase):
    def test_deductible_condition_keys(self):
        keys = {k["condition_key"]: k for k in build_vocabulary()["condition_keys"]}
        self.assertEqual((keys["deductible_amount"]["value_kind"], keys["deductible_currency"]["value_kind"]), ("integer", "enum"))
        self.assertTrue(keys["deductible_amount"]["business_condition"] and keys["deductible_amount"]["active"])
        self.assertNotIn("deductible_hkd", keys)
        self.assertEqual(normalise_conditions({"plan_option": "甲", "deductible_amount": 0, "deductible_currency": "HKD"})[0],
                         {"plan_option": "甲", "deductible_amount": 0, "deductible_currency": "HKD"})
        for bad in ({"deductible_amount": 0}, {"deductible_currency": "HKD"},
                    {"deductible_amount": "0", "deductible_currency": "HKD"}, {"deductible_amount": -5, "deductible_currency": "HKD"}):
            with self.assertRaises(ConditionError):
                normalise_conditions(bad)

    def test_prototype_is_local_only(self):
        for module in ("policy_rules", "policy_provisions", "policy_compare"):
            source = (ROOT / "scripts/product_ingestion/facts" / f"{module}.py").read_text(encoding="utf-8")
            for forbidden in ("urllib", "http_rpc", "urlopen", "requests", "write_facts", "SUPABASE", "anthropic", "openai"):
                self.assertNotIn(forbidden, source, f"{module} must not use {forbidden}")

    def test_output_folder_is_git_ignored(self):
        self.assertIn("data/staging/policy-facts/", (ROOT / ".gitignore").read_text(encoding="utf-8"))


if __name__ == "__main__":
    unittest.main()
