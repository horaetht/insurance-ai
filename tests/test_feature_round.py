"""Brochure-feature data-apply round (#85): the allowlist decides, the generated SQL is atomic and scoped to the round.

Synthetic dry runs built from the committed allowlist; no PDF, staging file or database. The generated SQL itself is
run against PGlite with the local staged records in web/db/featureRound.test.ts (local only).
"""
import copy
import json
import unittest
from pathlib import Path

from scripts.product_ingestion.verify import feature_round, record

ALLOWLIST = json.loads(Path("scripts/product_ingestion/verify/feature_round_85.json").read_text(encoding="utf-8"))
FILENAMES = {"manulife-bright-care-pro": "manulife-bright-care-pro.pdf", "manuterm": "manu-term.pdf"}


def dryrun():
    """The dry run the allowlist describes: verified facts verified, every other fact an exception with its reason."""
    products = {slug: {"product_version_id": None, "checks": [], "facts": []} for slug in ALLOWLIST["products"]}
    for entry, result in [(e, "verified") for e in ALLOWLIST["record_verified"]] + [(e, "exception") for e in ALLOWLIST["not_recorded"]]:
        reason = entry.get("reason", "")
        products[entry["product"]]["facts"].append({
            "fact_id": entry["fact_id"], "fact_type": "synthetic", "fact_aspect": None, "conditions": {}, "value": {"stated": True},
            "draft": entry["fact_id"] in ALLOWLIST["insert_drafts"], "result": result,
            "reasons": [] if result == "verified" else [reason + ("{}" if reason.endswith(":") else "")],
            "method": "sentence", "locations": [],
            "documents": [[FILENAMES[entry["product"]], ALLOWLIST["documents"][entry["product"]]]], "evidence_pages": [2]})
    return {"policy_version": ALLOWLIST["policy_version"], "verifier_version": ALLOWLIST["verifier_version"], "products": products}


DRAFTS = [{"id": i} for i in ALLOWLIST["insert_drafts"]]


def find(report, fact_id):
    return next(f for p in report["products"].values() for f in p["facts"] if f["fact_id"] == fact_id)


class AllowlistTest(unittest.TestCase):
    def test_every_fact_once_and_the_counts(self):
        verified = [e["fact_id"] for e in ALLOWLIST["record_verified"]]
        skipped = [e["fact_id"] for e in ALLOWLIST["not_recorded"]]
        self.assertEqual((len(verified), len(skipped), len(set(verified + skipped))), (13, 26, 39))
        categories = {}
        for entry in ALLOWLIST["not_recorded"]:
            categories[entry["category"]] = categories.get(entry["category"], 0) + 1
        self.assertEqual(categories, {"facing_page_evidence": 8, "policy_confirmation": 15, "no_rule": 2, "value_differs": 1})
        self.assertTrue(set(ALLOWLIST["insert_drafts"]) <= set(verified))
        self.assertEqual(len(ALLOWLIST["insert_drafts"]), 4)

    def test_matching_dry_run_passes(self):
        self.assertEqual(len(feature_round.check(ALLOWLIST, dryrun(), DRAFTS)), 39)

    def test_any_disagreement_is_refused(self):
        verified_id = ALLOWLIST["record_verified"][1]["fact_id"]
        skipped_id = ALLOWLIST["not_recorded"][0]["fact_id"]

        def drop(r):
            r["products"]["manuterm"]["facts"].pop()

        def extra(r):
            r["products"]["manuterm"]["facts"].append({**copy.deepcopy(find(r, verified_id)), "fact_id": "00000000-0000-4000-8000-000000000099"})

        cases = {
            "not in the dry run": (drop, DRAFTS),
            "not in the allowlist": (extra, DRAFTS),
            "allowlisted as verified": (lambda r: find(r, verified_id).update(result="exception", reasons=["x"]), DRAFTS),
            "allowlisted as exception": (lambda r: find(r, skipped_id).update(reasons=["evidence_text_not_on_cited_page:p.9"]), DRAFTS),
            "dry run says verified": (lambda r: find(r, skipped_id).update(result="verified", reasons=[]), DRAFTS),
            "not the allowlisted brochure": (lambda r: find(r, verified_id).update(documents=[["x.pdf", "f" * 64]]), DRAFTS),
            "another policy or verifier": (lambda r: r.update(verifier_version="mv-1.1"), DRAFTS),
            "product-level checks": (lambda r: r["products"]["manuterm"]["checks"].append({"check": "x"}), DRAFTS),
            "not marked as a draft": (lambda r: find(r, ALLOWLIST["insert_drafts"][0]).update(draft=False), DRAFTS),
            "drafts file": (lambda r: None, DRAFTS[:3]),
        }
        for expected, (mutate, drafts) in cases.items():
            report = dryrun()
            mutate(report)
            with self.assertRaises(feature_round.RoundError) as caught:
                feature_round.check(ALLOWLIST, report, drafts)
            self.assertIn(expected, str(caught.exception), expected)


class GeneratedSqlTest(unittest.TestCase):
    def setUp(self):
        report = dryrun()
        facts = {f["fact_id"]: f for p in report["products"].values() for f in p["facts"]}
        docs = lambda f: [{"source_url": f"https://example.test/{f['documents'][0][0]}", "sha256": f["documents"][0][1]}]  # noqa: E731
        self.verify_calls = [record.fact_call(facts[e["fact_id"]], docs(facts[e["fact_id"]])) for e in ALLOWLIST["record_verified"]]
        self.rollback_calls = [record.fact_call({**facts[e["fact_id"]], "result": "exception", "reasons": ["rolled_back"]}, docs(facts[e["fact_id"]]))
                               for e in ALLOWLIST["record_verified"]]
        self.batch = {"schema_version": 1, "insurer_slug": "x", "facts": [{"id": i, "evidence": [{}]} for i in ALLOWLIST["insert_drafts"]]}

    def test_apply_is_one_block_with_only_the_allowlisted_verified_calls(self):
        sql = feature_round.apply_block(ALLOWLIST, self.verify_calls, self.batch)
        self.assertTrue(sql.startswith("do $round$") and sql.rstrip().endswith("end $round$;"))
        self.assertEqual(sql.count("$round$"), 2)
        self.assertEqual(sql.count("perform public.product_fact_machine_verify_record("), 13)
        self.assertEqual(sql.count("public.product_facts_apply_import("), 1)
        self.assertNotIn('"result": "exception"', sql)
        self.assertNotIn("product_version_machine_check_record", sql)
        for entry in ALLOWLIST["not_recorded"]:
            self.assertNotIn(f'"fact_id": "{entry["fact_id"]}"', sql)
        for guard in ("a draft fact id already exists", "existing needs_review facts", "withdrawn human approval",
                      "usable machine-verified facts", "a product, version or readiness changed", "a not-recorded fact changed"):
            self.assertIn(guard, sql)

    def test_rollback_touches_only_this_round_and_checks_human_approval(self):
        sql = feature_round.rollback_block(ALLOWLIST, self.rollback_calls)
        self.assertEqual(sql.count("$round$"), 2)
        self.assertEqual(sql.count("perform public.product_fact_machine_verify_record("), 13)
        self.assertNotIn('"result": "verified"', sql)
        self.assertIn("human-approved", sql)
        self.assertIn("unusable facts", sql)
        self.assertNotIn("product_fact_machine_policy", sql)  # no global policy bump
        for entry in ALLOWLIST["not_recorded"]:
            self.assertNotIn(f'"fact_id": "{entry["fact_id"]}"', sql)

    def test_summaries_are_scoped_to_the_round(self):
        status = feature_round.status_query(ALLOWLIST, this_transaction=True)
        self.assertIn("m.product_fact_id = f.id and m.created_at = now()", status)
        self.assertNotIn("from public.product_fact_machine_verifications m;", status)
        summary = record.batch_summary(["00000000-0000-4000-8000-000000000001"])
        self.assertIn("m.product_fact_id = any(array['00000000-0000-4000-8000-000000000001']::uuid[]) and m.created_at = now()", summary)

    def test_a_tag_inside_the_block_is_refused(self):
        with self.assertRaises(feature_round.RoundError):
            feature_round.apply_block(ALLOWLIST, self.verify_calls + ["select x('$round$') as r;"], self.batch)

    def test_committed_read_only_check_is_the_allowlist_precheck(self):
        committed = feature_round.COMMITTED_CHECK.read_text(encoding="utf-8")
        self.assertEqual(committed, feature_round.committed_check(ALLOWLIST))
        body = committed.split("begin transaction read only;", 1)[1]
        self.assertTrue(body.rstrip().endswith("rollback;"))
        for word in ("insert ", "update ", "delete ", "perform ", "_record(", "_apply"):
            self.assertNotIn(word, body.lower())
        for fact_id in [e["fact_id"] for e in ALLOWLIST["record_verified"] + ALLOWLIST["not_recorded"]]:
            self.assertIn(fact_id, committed)


if __name__ == "__main__":
    unittest.main()
