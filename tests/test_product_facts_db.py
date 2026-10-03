"""Product Facts schema support (#31): vocabulary seed, condition clean-up, DB record transformer.

The database half is tested in web/db/productFacts*.test.ts (PGlite) against the same committed files.
"""
import copy
import io
import json
import tempfile
import re
import unittest
from pathlib import Path

from scripts.product_ingestion.facts import vocabulary
from scripts.product_ingestion.facts.db_records import fact_id, transform
from scripts.product_ingestion.facts.model import FIELD_CATEGORY, fact, finalise
from scripts.product_ingestion.facts.vocabulary import (ConditionError, DOCUMENT_AUTHORITY, build_vocabulary,
                                                        normalise_conditions, strongest_authority)
from scripts.product_ingestion.facts.load_vocabulary import APPLY_FUNCTION, PLAN_FUNCTION
from scripts.product_ingestion.facts.load_vocabulary import main as load_vocabulary
from tests import product_facts_synthetic
from tests.test_catalog_writer import DEV_REF, GOOD_ENV, SECRET, FakeTransport

MIGRATIONS = Path("supabase/migrations")


class VocabularyTests(unittest.TestCase):
    def test_committed_seed_file_is_current(self):
        self.assertEqual(vocabulary.main([]), 0, "run: python -m scripts.product_ingestion.facts.vocabulary --write")

    def test_every_fact_type_is_classified_once(self):
        types = build_vocabulary()["fact_types"]
        self.assertEqual({t["fact_type"] for t in types}, set(FIELD_CATEGORY))
        counts = {}
        for item in types:
            counts[item["classification"]] = counts.get(item["classification"], 0) + 1
        self.assertEqual(counts, {"core": 14, "shared": 22, "category_specific": 49, "product_specific": 9,
                                  "presentation_only": 9})
        self.assertEqual(sum(t["recommendation_use"] == "hard_filter" for t in types), 16)
        for item in types:
            self.assertEqual(item["requires_policy_confirmation"], item["recommendation_use"] == "policy_confirmation_required")
            self.assertIsNone(item["display_name_zh_hk"])  # left for a human writer, never machine-made

    def test_non_business_keys_are_documented_but_inactive(self):
        keys = {k["condition_key"]: k for k in build_vocabulary()["condition_keys"]}
        for key in ("aspect", "source_table", "applies_to"):
            self.assertFalse(keys[key]["business_condition"] or keys[key]["active"], key)
        self.assertEqual(keys["benefit_scope"]["value_kind"], "labelled_code_list")

    def test_authority_covers_every_document_type_in_the_schema(self):
        sql = (MIGRATIONS / "20261002120000_product_catalog_foundation.sql").read_text(encoding="utf-8")
        block = re.search(r"document_type text not null default 'other'\s+check \(document_type in \((.*?)\)\)", sql, re.S)
        self.assertEqual(set(re.findall(r"'([a-z_]+)'", block.group(1))), set(DOCUMENT_AUTHORITY))
        facts_sql = (MIGRATIONS / "20261006120000_product_facts_schema.sql").read_text(encoding="utf-8")
        for document_type, authority in DOCUMENT_AUTHORITY.items():
            if document_type != "other":
                self.assertRegex(facts_sql, rf"when '{document_type}' then '{authority}'")

    def test_a_brochure_is_never_contractual(self):
        self.assertEqual(strongest_authority(["product_brochure"]), "product_summary")
        self.assertEqual(strongest_authority(["product_brochure", "policy_provisions"]), "contractual")


class ConditionTests(unittest.TestCase):
    def test_business_conditions_pass_through(self):
        conditions = {"plan_option": "智選", "benefit_item": "病房及膳食"}
        self.assertEqual(normalise_conditions(conditions), (conditions, None, {}))

    def test_aspect_and_source_table_leave_conditions_but_are_kept(self):
        business, aspect, metadata = normalise_conditions({"aspect": "cap", "source_table": "plan_summary",
                                                           "issue_region": "HK"})
        self.assertEqual((business, aspect), ({"issue_region": "HK"}, "cap"))
        self.assertEqual(metadata["source_table"], "plan_summary")
        self.assertEqual(metadata["original_conditions"]["aspect"], "cap")

    def test_applies_to_becomes_person_role_or_benefit_scope(self):
        self.assertEqual(normalise_conditions({"applies_to": "insured"})[0], {"person_role": "insured"})
        self.assertEqual(normalise_conditions({"applies_to": "specified_illness_benefit"})[0],
                         {"benefit_scope": [{"code": "specified_illness_benefit", "label_zh_hk": None}]})
        self.assertEqual(normalise_conditions({"applies_to": "身心守護預支保障"})[0],
                         {"benefit_scope": [{"code": None, "label_zh_hk": "身心守護預支保障"}]})
        self.assertEqual(normalise_conditions({"applies_to": ["early", "juvenile", "icu_level_1"]})[0]["benefit_scope"],
                         [{"code": c, "label_zh_hk": None} for c in ("early", "juvenile", "icu_level_1")])

    def test_unknown_keys_are_refused(self):
        with self.assertRaises(ConditionError):
            normalise_conditions({"made_up": 1})


class FinaliseEvidenceTests(unittest.TestCase):
    PAGES = {1: ["由到期日起計您可獲31天寬限期"], 2: ["寬限期為31天"], 3: ["31天寬限期"]}

    def grace(self, page, evidence, confidence="high"):
        return fact("grace_period", {"value": 31, "unit": "days"}, page=page, evidence=evidence, filename="x.pdf",
                    confidence=confidence)

    def test_duplicates_keep_each_page_s_own_evidence(self):
        facts, _ = finalise([self.grace(2, "寬限期為31天", "medium"), self.grace(1, "您可獲31天寬限期"),
                             self.grace(3, "31天寬限期", "medium")], self.PAGES)
        self.assertEqual(len(facts), 1)
        kept = facts[0]
        self.assertEqual((kept["source"]["page"], kept["evidence"]), (1, "您可獲31天寬限期"))
        self.assertEqual(kept["also_on_pages"], [2, 3])
        self.assertEqual([(f["page"], f["evidence"]) for f in kept["also_found"]], [(2, "寬限期為31天"), (3, "31天寬限期")])


    def test_same_page_different_wording_is_a_separate_fragment(self):
        pages = {1: ["您可獲31天寬限期。寬限期為31天"], 2: ["寬限期為31天"]}
        facts, _ = finalise([self.grace(1, "您可獲31天寬限期"), self.grace(1, "寬限期為31天"),
                             self.grace(1, "您可獲 31天寬限期"), self.grace(2, "寬限期為31天")], pages)
        kept = facts[0]
        self.assertEqual(kept["also_on_pages"], [2])
        # the whitespace variant is the same wording; the second wording on page 1 is kept
        self.assertEqual([(f["page"], f["evidence"]) for f in kept["also_found"]], [(1, "寬限期為31天"), (2, "寬限期為31天")])

    def test_a_better_copy_does_not_repeat_its_own_fragment(self):
        pages = {1: ["您可獲31天寬限期"], 2: ["您可獲31天寬限期"]}
        facts, _ = finalise([self.grace(2, "您可獲31天寬限期", "medium"), self.grace(1, "您可獲31天寬限期", "medium"),
                             self.grace(1, "您可獲31天寬限期")], pages)
        kept = facts[0]
        self.assertEqual((kept["source"]["page"], kept["confidence"]), (1, "high"))
        self.assertEqual(kept["also_on_pages"], [2])
        self.assertEqual([f["page"] for f in kept["also_found"]], [2])


class VocabularyLoaderTests(unittest.TestCase):
    PLAN = {"fact_types": [{"fact_type": "entry_age", "action": "create"}],
            "condition_keys": [{"condition_key": "plan_option", "action": "update", "changes": ["description"]}],
            "unlisted": {"fact_types": ["old_type"], "condition_keys": []}, "blockers": []}

    def run_cli(self, *args, env=GOOD_ENV, transport=None):
        transport = transport or FakeTransport(body=self.PLAN)
        out, err = io.StringIO(), io.StringIO()
        code = load_vocabulary(list(args), env=env, transport=transport, out=out, err=err)
        return code, out.getvalue() + err.getvalue(), transport

    def test_a_mode_is_required(self):
        with self.assertRaises(SystemExit):
            self.run_cli()

    def test_preflight_only_needs_no_credentials_or_network(self):
        code, output, transport = self.run_cli("--preflight-only", env={})
        self.assertEqual((code, transport.calls), (0, []))
        self.assertIn("103 fact types, 27 condition keys", output)

    def test_dry_run_calls_only_the_plan_on_development(self):
        code, output, transport = self.run_cli("--dry-run")
        self.assertEqual(code, 0)
        self.assertEqual([(c[0], c[2]) for c in transport.calls], [(DEV_REF, PLAN_FUNCTION)])
        body = transport.calls[0][3]["p_vocabulary"]
        self.assertEqual((len(body["fact_types"]), len(body["condition_keys"])), (103, 27))
        self.assertNotIn("document_authority", body)
        self.assertIn("kept, never deleted", output)
        self.assertIn("Dry run only", output)
        self.assertNotIn(SECRET, output)

    def test_apply_calls_apply(self):
        code, output, transport = self.run_cli("--apply")
        self.assertEqual((code, [c[2] for c in transport.calls]), (0, [APPLY_FUNCTION]))

    def test_guard_refuses_other_projects_before_any_call(self):
        for env in ({}, {**GOOD_ENV, "SUPABASE_PROJECT_REF": "abcdefghijklmnopqrst"},
                    {**GOOD_ENV, "EXPECTED_SUPABASE_PROJECT_REF": "abcdefghijklmnopqrst"},
                    {k: v for k, v in GOOD_ENV.items() if k != "SUPABASE_SECRET_KEY"}):
            code, _, transport = self.run_cli("--dry-run", env=env)
            self.assertEqual((code, transport.calls), (2, []))

    def test_blockers_and_stale_files_stop(self):
        code, output, _ = self.run_cli("--dry-run", transport=FakeTransport(body={**self.PLAN, "blockers": [
            {"fact_type": "entry_age", "blocker": "reactivation_not_allowed"}]}))
        self.assertEqual(code, 1)
        self.assertIn("reactivation_not_allowed", output)
        with tempfile.TemporaryDirectory() as directory:
            stale = Path(directory) / "vocabulary.json"
            data = json.loads(vocabulary.render())
            data["fact_types"][0]["classification"] = "shared"
            stale.write_text(json.dumps(data), encoding="utf-8")
            code, output, transport = self.run_cli("--dry-run", "--vocabulary", str(stale))
            self.assertEqual((code, transport.calls), (1, []))
            self.assertIn("not the generated seed", output)


class TransformTests(unittest.TestCase):
    def setUp(self):
        self.records = product_facts_synthetic.records()

    def test_committed_synthetic_fixture_is_current(self):
        self.assertEqual(product_facts_synthetic.main([]), 0, "run: python -m tests.product_facts_synthetic --write")

    def test_every_fact_becomes_one_needs_review_record_with_evidence(self):
        report = self.records["report"]
        self.assertEqual((report["facts_in"], report["facts_out"], report["unrepresentable"]), (28, 28, []))
        for record in self.records["facts"]:
            self.assertEqual(record["review_status"], "needs_review")
            self.assertGreaterEqual(len(record["evidence"]), 1)
            self.assertEqual(record["source_authority"], "product_summary")
        grace = next(r for r in self.records["facts"] if r["fact_type"] == "grace_period")
        self.assertEqual([e["page_number"] for e in grace["evidence"]], [7, 7, 8, 9])

    def test_ids_are_deterministic(self):
        self.assertEqual(self.records, product_facts_synthetic.records())
        item = product_facts_synthetic.PROTECTOR[0]
        self.assertEqual(fact_id("a", "v", item), fact_id("a", "v", copy.deepcopy(item)))
        self.assertNotEqual(fact_id("a", "v", item), fact_id("a", "v2", item))

    def test_conflicts_are_reported_not_merged(self):
        groups = {group["slot"][2]: len(group["fact_ids"]) for group in self.records["report"]["conflict_groups"]}
        self.assertEqual(groups, {"death_benefit": 2, "premium_payment_term": 2})

    def test_a_version_mismatch_is_refused_not_altered(self):
        docs = product_facts_synthetic.documents()
        docs["synthetic-saver"]["product"]["document_version"] = "MKTPP902C (09/2026)"
        manifest = product_facts_synthetic.load_manifest(product_facts_synthetic.FIXTURES / "catalog" / "manifest.json")
        batch = json.loads((product_facts_synthetic.FIXTURES / "catalog" / "batch.json").read_text(encoding="utf-8"))
        result = transform(docs, manifest, batch)
        refused = result["report"]["unrepresentable"]
        self.assertEqual(len(refused), len(product_facts_synthetic.SAVER))
        self.assertTrue(all("version mismatch" in item["reason"] for item in refused))
        self.assertTrue(all(r["product_slug"] == "synthetic-protector" for r in result["facts"]))


if __name__ == "__main__":
    unittest.main()
