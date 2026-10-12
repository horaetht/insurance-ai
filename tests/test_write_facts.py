"""Product Facts Development writer CLI (#32): local preflight, RPC payload, Development guard.

The database half (plan / apply functions) is tested in web/db/productFactsWriter.test.ts against the same
writer batch fixture, which this module checks is built by write_facts.build_payload.
"""
import copy
import io
import json
import shutil
import tempfile
import unittest
from pathlib import Path

from scripts.product_ingestion.facts import vocabulary
from scripts.product_ingestion.facts.write_facts import APPLY_FUNCTION, PLAN_FUNCTION, build_payload, main, preflight
from tests import product_facts_synthetic
from tests.test_catalog_writer import DEV_REF, GOOD_ENV, SECRET, FakeTransport

SEED = json.loads(vocabulary.render())
PLAN = {"facts_in_batch": 28, "products_resolved": 2, "versions_resolved": 2, "documents_resolved": 2,
        "facts": {"create": 28, "exists": 0, "exists_by_review_status": {}}, "evidence": {"create": 31, "exists": 0},
        "by_product": {"synthetic-protector": {"create": 18, "exists": 0}}, "blockers": []}


def records():
    return product_facts_synthetic.records()


class PreflightTests(unittest.TestCase):
    def test_synthetic_batch_passes(self):
        summary, problems = preflight(records(), SEED)
        self.assertEqual(problems, [])
        self.assertEqual((summary["facts"], summary["evidence"], summary["products"], summary["versions"],
                          summary["documents"], summary["conflict_groups"]), (28, 31, 2, 2, 2, 2))
        self.assertNotIn("aspect", summary["condition_keys"])
        self.assertIn("person_role", summary["condition_keys"])

    def problems_after(self, mutate):
        data = records()
        mutate(data["facts"][3], data)
        return preflight(data, SEED)[1]

    def test_each_blocker_is_found_offline(self):
        cases = {
            "only needs_review": lambda f, d: f.update(review_status="approved"),
            "without reviewer": lambda f, d: f.update(reviewed_by="00000000-0000-4000-8000-000000000001"),
            "active vocabulary": lambda f, d: f.update(fact_type="premium_estimate"),
            "not an active business condition": lambda f, d: f["conditions_jsonb"].update(aspect="cap"),
            "no evidence": lambda f, d: f.update(evidence=[]),
            "belongs to": lambda f, d: f["evidence"][0]["document"].update(product_slug="synthetic-saver"),
            "not the catalog document": lambda f, d: f["evidence"][0]["document"].update(sha256="f" * 64),
            "same semantic fact twice": lambda f, d: d["facts"].append({**copy.deepcopy(f), "id": "x"}),
            "source_authority": lambda f, d: f.update(source_authority="contractual"),
            "repeated evidence fragment": lambda f, d: f["evidence"].append(copy.deepcopy(f["evidence"][0])),
            "page_number": lambda f, d: f["evidence"][0].update(page_number=0),
            "not in the catalog batch": lambda f, d: f.update(version_label="MKTPP000C (01/2000)"),
            "unrepresentable": lambda f, d: d["report"]["unrepresentable"].append({"reason": "test"}),
            "rule_scope": lambda f, d: f.update(rule_scope="feature_dependency_v1"),  # #85: the database refuses it
        }
        for expected, mutate in cases.items():
            problems = self.problems_after(mutate)
            self.assertTrue(any(expected in p for p in problems), (expected, problems))

    def test_payload_carries_only_what_the_database_reads(self):
        payload = build_payload(records())
        self.assertEqual((payload["schema_version"], payload["insurer_slug"], len(payload["facts"])), (1, "manulife-hk", 28))
        fact = payload["facts"][0]
        self.assertNotIn("reviewed_by", fact)
        self.assertNotIn("supersedes_fact_id", fact)
        self.assertEqual(set(fact["evidence"][0]["document"]), {"product_slug", "source_url", "sha256"})
        self.assertNotIn("vocabulary", payload)
        self.assertNotIn("catalog_batch", payload)

    def test_committed_writer_fixture_is_current(self):
        self.assertEqual(product_facts_synthetic.main([]), 0, "run: python -m tests.product_facts_synthetic --write")


class CliTests(unittest.TestCase):
    def setUp(self):
        self.directory = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.directory)
        for slug, doc in product_facts_synthetic.documents().items():
            (self.directory / f"{slug}.json").write_text(json.dumps(doc, ensure_ascii=False), encoding="utf-8")
        self.inputs = ["--facts", str(self.directory), "--manifest", "tests/fixtures/catalog/manifest.json",
                       "--catalog-batch", "tests/fixtures/catalog/batch.json"]

    def run_cli(self, *args, env=GOOD_ENV, transport=None):
        transport = transport or FakeTransport(body=PLAN)
        out, err = io.StringIO(), io.StringIO()
        code = main([*args, *self.inputs], env=env, transport=transport, out=out, err=err)
        return code, out.getvalue() + err.getvalue(), transport

    def test_a_mode_is_required(self):
        with self.assertRaises(SystemExit):
            main(self.inputs, env=GOOD_ENV, transport=FakeTransport(), out=io.StringIO(), err=io.StringIO())

    def test_preflight_only_needs_no_credentials_or_network_and_can_write_the_batch(self):
        output_path = self.directory / "out" / "writer-batch.json"
        code, output, transport = self.run_cli("--preflight-only", "--batch-output", str(output_path), env={})
        self.assertEqual((code, transport.calls), (0, []))
        self.assertIn("28 facts, 31 evidence rows, 2 products", output)
        self.assertEqual(json.loads(output_path.read_text(encoding="utf-8")), build_payload(records()))

    def test_dry_run_calls_only_the_plan_on_development(self):
        code, output, transport = self.run_cli("--dry-run")
        self.assertEqual(code, 0)
        self.assertEqual([(c[0], c[2]) for c in transport.calls], [(DEV_REF, PLAN_FUNCTION)])
        self.assertEqual(transport.calls[0][3], {"p_batch": build_payload(records())})
        self.assertIn("Dry run only", output)
        self.assertNotIn(SECRET, output)

    def test_apply_calls_apply(self):
        code, _, transport = self.run_cli("--apply")
        self.assertEqual((code, [c[2] for c in transport.calls]), (0, [APPLY_FUNCTION]))

    def test_development_guard_and_missing_secret_stop_before_any_call(self):
        for env in ({}, {**GOOD_ENV, "SUPABASE_PROJECT_REF": "abcdefghijklmnopqrst"},
                    {**GOOD_ENV, "EXPECTED_SUPABASE_PROJECT_REF": "abcdefghijklmnopqrst"},
                    {k: v for k, v in GOOD_ENV.items() if k != "SUPABASE_SECRET_KEY"}):
            for mode in ("--dry-run", "--apply"):
                code, output, transport = self.run_cli(mode, env=env)
                self.assertEqual((code, transport.calls), (2, []), (mode, env.keys()))
                self.assertNotIn(SECRET, output)

    def test_local_blocker_never_connects(self):
        doc = product_facts_synthetic.documents()["synthetic-saver"]
        doc["facts"][0]["review_status"] = "approved"
        (self.directory / "synthetic-saver.json").write_text(json.dumps(doc, ensure_ascii=False), encoding="utf-8")
        code, output, transport = self.run_cli("--apply")
        self.assertEqual((code, transport.calls), (1, []))
        self.assertIn("nothing sent", output)

    def test_database_blockers_fail_the_run(self):
        body = {**PLAN, "blockers": [{"fact": 0, "blocker": "unresolved_version", "detail": "x"}]}
        code, output, _ = self.run_cli("--dry-run", transport=FakeTransport(body=body))
        self.assertEqual(code, 1)
        self.assertIn("unresolved_version", output)


if __name__ == "__main__":
    unittest.main()
