"""Product Facts writer, policy provisions mode (#34.3): explicit input, selection, document resolution, one authority
rule, CONFIRMS / UNMATCHED refusal. Synthetic data; the database half is web/db/productFactsPolicyImport.test.ts.
"""
import ast
import copy
import io
import json
import shutil
import tempfile
import unittest
from pathlib import Path

from scripts.product_ingestion.facts import vocabulary
from scripts.product_ingestion.facts.db_records import fact_id, policy_fact_id, transform_policy
from scripts.product_ingestion.facts.write_facts import APPLY_FUNCTION, FACT_FIELDS, PLAN_FUNCTION, build_payload, main, preflight
from scripts.validate_data import ROOT
from tests import product_facts_synthetic as synthetic
from tests.test_catalog_writer import GOOD_ENV, SECRET, FakeTransport

SEED = json.loads(vocabulary.render())
IDS = synthetic.policy_fact_ids()
PLAN = {"facts_in_batch": 2, "products_resolved": 1, "versions_resolved": 1, "documents_resolved": 2,
        "facts": {"create": 2, "exists": 0, "exists_by_review_status": {}}, "evidence": {"create": 4, "exists": 0},
        "by_product": {"synthetic-protector": {"create": 2, "exists": 0}}, "blockers": []}


def checked(selected=None, mutate=None):
    """transform_policy + preflight → (records, all problems)."""
    document, comparison, batch = synthetic.policy_document(), synthetic.policy_comparison(), synthetic.policy_batch()
    if mutate:
        mutate(document, comparison, batch)
    records, problems = transform_policy(document, comparison, batch, selected)
    if records is not None and not problems:
        problems = preflight(records, SEED)[1]
    return records, problems


def has(problems, text):
    return any(text in problem for problem in problems)


class AuthorityRuleTests(unittest.TestCase):
    def test_one_mapping_for_every_path(self):
        cases = {("policy_provisions",): "contractual", ("regulatory_document",): "regulatory",
                 ("product_brochure",): "product_summary", ("supplementary_leaflet",): "product_summary",
                 ("premium_table",): "pricing_reference", ("hospital_list",): "operational_reference",
                 ("service_terms",): "operational_reference", ("other",): "unclassified",
                 ("product_brochure", "policy_provisions"): "contractual"}
        for types, authority in cases.items():
            self.assertIsNone(vocabulary.authority_problem(authority, list(types)), types)
        self.assertIn("exceeds", vocabulary.authority_problem("contractual", ["product_brochure"]))
        self.assertIn("does not match", vocabulary.authority_problem("product_summary", ["policy_provisions"]))
        self.assertIn("cannot be derived", vocabulary.authority_problem("contractual", []))
        self.assertIn("cannot be derived", vocabulary.authority_problem("contractual", ["leaflet"]))


class SelectionTests(unittest.TestCase):
    def test_two_selected_facts_and_only_their_evidence(self):
        records, problems = checked([IDS["REFINES"], IDS["NEW_CONTRACTUAL_ONLY"]])
        self.assertEqual(problems, [])
        self.assertEqual(sorted(f["id"] for f in records["facts"]), sorted([IDS["REFINES"], IDS["NEW_CONTRACTUAL_ONLY"]]))
        self.assertEqual(sum(len(f["evidence"]) for f in records["facts"]), 4)
        payload = build_payload(records)
        self.assertEqual(len(payload["facts"]), 2)
        texts = {e["evidence_text"] for f in payload["facts"] for e in f["evidence"]}
        self.assertFalse(any("54" in str(e["page_number"]) for f in payload["facts"] for e in f["evidence"]))  # no CONFIRMS row
        self.assertEqual(len(texts), 2)  # each fact's text from both plans' documents (identical wording per plan)

    def test_one_selected_fact(self):
        records, problems = checked([IDS["NEW_CONTRACTUAL_ONLY"]])
        self.assertEqual((problems, [f["id"] for f in records["facts"]]), ([], [IDS["NEW_CONTRACTUAL_ONLY"]]))

    def test_unknown_duplicate_and_empty_selection(self):
        self.assertTrue(has(checked(["00000000-0000-5000-8000-000000000000"])[1], "is not in the input"))
        self.assertTrue(has(checked([IDS["REFINES"], IDS["REFINES"]])[1], "duplicate --select ids"))
        self.assertTrue(has(checked([], None)[1], "no facts selected"))

    def test_without_selection_every_fact_is_checked_so_confirms_blocks_the_batch(self):
        _, problems = checked(None)
        self.assertTrue(has(problems, "confirm_requires_confirmation_rpc"))
        self.assertTrue(has(problems, "unmatched_requires_human_classification"))


class ClassificationTests(unittest.TestCase):
    def test_confirms_requires_the_confirmation_rpc(self):
        _, problems = checked([IDS["CONFIRMS"]])
        self.assertTrue(has(problems, "confirm_requires_confirmation_rpc"))
        self.assertTrue(has(problems, "product_fact_confirm_contractual"))

    def test_refines_new_and_conflicts_are_imported_as_new_needs_review_contractual_facts(self):
        records, problems = checked([IDS["REFINES"], IDS["NEW_CONTRACTUAL_ONLY"], IDS["CONFLICTS"]])
        self.assertEqual(problems, [])
        for fact in build_payload(records)["facts"]:
            self.assertEqual((fact["source_authority"], fact["review_status"]), ("contractual", "needs_review"))
            self.assertEqual(set(fact), set(FACT_FIELDS) | {"evidence"})  # no reviewer, supersedes or relation fields

    def test_unmatched_waits_for_a_person(self):
        self.assertTrue(has(checked([IDS["UNMATCHED"]])[1], "unmatched_requires_human_classification"))

    def test_a_fact_missing_from_the_comparison_is_blocked(self):
        def drop(document, comparison, batch):
            comparison["rows"] = [r for r in comparison["rows"] if r["class"] != "REFINES"]
        self.assertTrue(has(checked([IDS["REFINES"]], drop)[1], "not in the comparison"))


class ResolutionTests(unittest.TestCase):
    def test_multiple_policy_documents_resolve_by_url_and_hash(self):
        records, problems = checked([IDS["REFINES"]])
        self.assertEqual(problems, [])
        documents = {(e["document"]["source_url"], e["document"]["sha256"]) for e in records["facts"][0]["evidence"]}
        self.assertEqual(documents, {(d["source_url"], d["sha256"]) for d in synthetic.POLICY_DOCUMENTS})
        self.assertEqual(records["facts"][0]["version_label"], "MKTPP901C (02/2026)")

    def test_bad_sources_are_blocked(self):
        def evidence(document):
            return next(f for f in document["facts"] if f["field"] == "grace_period")["evidence"][0]
        cases = {
            "is not a catalog document": lambda d, c, b: evidence(d).update(source_url=synthetic.POLICY_URL.format("x")),
            "SHA-256 differs": lambda d, c, b: evidence(d).update(sha256="c" * 64),
            "in the catalog": lambda d, c, b: evidence(d).update(document_type="product_brochure"),
            "listed twice": lambda d, c, b: next(p for p in b["products"] if p["slug"] == synthetic.POLICY_SLUG)
                ["documents"].append(copy.deepcopy(synthetic.POLICY_DOCUMENTS[0])),
            "no version_label": lambda d, c, b: next(p for p in b["products"] if p["slug"] == synthetic.POLICY_SLUG)
                .update(version_label=None),
            "comparison is for": lambda d, c, b: c.update(product="synthetic-saver"),
        }
        for expected, mutate in cases.items():
            self.assertTrue(has(checked([IDS["REFINES"]], mutate)[1], expected), expected)
        _, problems = checked([IDS["REFINES"]], lambda d, c, b: d["product"].update(slug="unknown-product"))
        self.assertTrue(has(problems, "is not (exactly once) in the catalog batch"))

    def test_wrong_product_document_is_not_resolved_from_another_product(self):
        def borrow(document, comparison, batch):
            saver = next(p for p in batch["products"] if p["slug"] == "synthetic-saver")
            moved = next(p for p in batch["products"] if p["slug"] == synthetic.POLICY_SLUG)["documents"].pop()
            saver["documents"].append(moved)
        self.assertTrue(has(checked([IDS["REFINES"]], borrow)[1], "is not a catalog document of synthetic-protector"))

    def test_authority_must_match_the_evidence(self):
        def set_authority(value):
            return lambda d, c, b: next(f for f in d["facts"] if f["field"] == "grace_period").update(source_authority=value)
        self.assertTrue(has(checked([IDS["REFINES"]], set_authority("product_summary"))[1], "does not match its evidence"))
        records, _ = checked([IDS["REFINES"]])
        brochure = next(p for p in records["catalog_batch"]["products"] if p["slug"] == synthetic.POLICY_SLUG)["documents"][0]
        records["facts"][0]["evidence"] = [{**records["facts"][0]["evidence"][0],
                                            "document": {"product_slug": synthetic.POLICY_SLUG,
                                                         "source_url": brochure["source_url"], "sha256": brochure["sha256"]}}]
        self.assertTrue(has(preflight(records, SEED)[1], "exceeds what its evidence supports"))


class IdentityTests(unittest.TestCase):
    def test_ids_are_deterministic_and_content_derived(self):
        first, _ = checked([IDS["REFINES"]])
        second, _ = checked([IDS["REFINES"]])
        self.assertEqual(first["facts"][0]["id"], second["facts"][0]["id"])
        item, _ = synthetic.POLICY_FACTS[0]
        self.assertEqual(IDS["REFINES"], fact_id(synthetic.POLICY_SLUG, "MKTPP901C (02/2026)", item))
        changed = {**item, "value": {**item["value"], "value": 30}}
        self.assertNotEqual(policy_fact_id(synthetic.POLICY_SLUG, "MKTPP901C (02/2026)", changed), IDS["REFINES"])

    def test_committed_policy_fixture_is_current(self):
        self.assertEqual(synthetic.main([]), 0, "run: python -m tests.product_facts_synthetic --write")


class CliTests(unittest.TestCase):
    def setUp(self):
        self.directory = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.directory)
        self.policy = self.directory / "synthetic-protector.json"
        self.policy.write_text(json.dumps(synthetic.policy_document(), ensure_ascii=False), encoding="utf-8")
        (self.directory / "synthetic-protector-comparison.json").write_text(
            json.dumps(synthetic.policy_comparison(), ensure_ascii=False), encoding="utf-8")
        batch = self.directory / "catalog-batch.json"
        batch.write_text(json.dumps(synthetic.policy_batch(), ensure_ascii=False), encoding="utf-8")
        self.inputs = ["--manifest", "tests/fixtures/catalog/manifest.json", "--catalog-batch", str(batch)]
        self.selection = ["--policy-facts", str(self.policy), "--select", IDS["REFINES"], "--select", IDS["NEW_CONTRACTUAL_ONLY"]]

    def run_cli(self, *args, env=GOOD_ENV, transport=None):
        transport = transport or FakeTransport(body=PLAN)
        out, err = io.StringIO(), io.StringIO()
        code = main([*args, *self.inputs], env=env, transport=transport, out=out, err=err)
        return code, out.getvalue() + err.getvalue(), transport

    def test_preflight_reports_the_selection_and_never_connects(self):
        code, output, transport = self.run_cli("--preflight-only", *self.selection, env={})
        self.assertEqual((code, transport.calls), (0, []))
        self.assertIn("2 facts, 4 evidence rows", output)
        self.assertIn(f"{IDS['REFINES']} grace_period [REFINES] contractual synthetic-protector MKTPP901C (02/2026)", output)
        self.assertNotIn(IDS["CONFIRMS"], output)

    def test_dry_run_sends_exactly_the_selected_batch_to_the_plan(self):
        code, output, transport = self.run_cli("--dry-run", *self.selection)
        self.assertEqual(code, 0)
        self.assertEqual([c[2] for c in transport.calls], [PLAN_FUNCTION])
        expected = json.loads(synthetic.POLICY_WRITER_OUTPUT.read_text(encoding="utf-8"))["payload"]
        self.assertEqual(transport.calls[0][3], {"p_batch": expected})
        self.assertNotIn(SECRET, output)

    def test_apply_calls_only_the_import_function(self):
        code, _, transport = self.run_cli("--apply", *self.selection)
        self.assertEqual((code, [c[2] for c in transport.calls]), (0, [APPLY_FUNCTION]))  # never product_fact_relate

    def test_confirms_selection_never_connects(self):
        code, output, transport = self.run_cli("--apply", "--policy-facts", str(self.policy), "--select", IDS["CONFIRMS"])
        self.assertEqual((code, transport.calls), (1, []))
        self.assertIn("confirm_requires_confirmation_rpc", output)

    def test_inputs_are_explicit(self):
        for args in (["--select", IDS["REFINES"]], ["--facts", str(self.directory), "--policy-facts", str(self.policy)]):
            with self.assertRaises(SystemExit):
                main(["--preflight-only", *args, *self.inputs], env={}, transport=FakeTransport(), out=io.StringIO(),
                     err=io.StringIO())

    def test_missing_or_malformed_policy_input_is_a_blocker(self):
        code, output, transport = self.run_cli("--dry-run", "--policy-facts", str(self.directory / "missing.json"))
        self.assertEqual((code, transport.calls), (1, []))
        self.assertIn("cannot read", output)
        self.policy.write_text("{not json", encoding="utf-8")
        code, output, _ = self.run_cli("--dry-run", *self.selection)
        self.assertEqual(code, 1)
        self.assertIn("is not valid JSON", output)

    def test_brochure_mode_is_unchanged(self):
        # the default input, exactly as before #34.3 (see tests/test_write_facts.py for the full brochure behaviour)
        records = synthetic.records()
        summary, problems = preflight(records, SEED)
        self.assertEqual((problems, summary["facts"], summary["evidence"]), ([], 28, 31))
        self.assertEqual({f["source_authority"] for f in records["facts"]}, {"product_summary"})

    def test_writer_code_names_no_relation_review_or_confirmation_function(self):
        # Code strings only (docstrings explain what the writer does not do).
        tree = ast.parse((ROOT / "scripts/product_ingestion/facts/write_facts.py").read_text(encoding="utf-8"))
        docstrings = {id(node.body[0].value) for node in ast.walk(tree)
                      if isinstance(node, (ast.Module, ast.FunctionDef)) and node.body
                      and isinstance(node.body[0], ast.Expr) and isinstance(node.body[0].value, ast.Constant)}
        strings = [node.value for node in ast.walk(tree)
                   if isinstance(node, ast.Constant) and isinstance(node.value, str) and id(node) not in docstrings]
        for forbidden in ("product_fact_relate", "product_fact_review_", "product_fact_confirm_contractual"):
            self.assertFalse(any(forbidden in text for text in strings), forbidden)
        self.assertIn("product_facts_apply_import", strings)


if __name__ == "__main__":
    unittest.main()
