"""Bulk policy facts tooling (#34.4): frozen manifest, batches, and the per-batch executor against an in-memory
Development stand-in. Synthetic data only; no network.
"""
import copy
import io
import json
import unittest
import unittest.mock

from scripts.product_ingestion.facts import policy_bulk
from scripts.product_ingestion.facts.db_records import policy_fact_id, transform_policy
from scripts.product_ingestion.facts.policy_bulk import CONTENT_KEYS, Executor, Stop, build_manifest
from scripts.product_ingestion.facts.policy_compare import compare, load_classifications
from tests import product_facts_synthetic as synthetic

SLUG = synthetic.POLICY_SLUG
ACTOR = "00000000-0000-4000-8000-000000000002"


def inputs():
    """Synthetic policy facts with every class: REFINES, NEW, CONFIRMS (one and two documents) and UNMATCHED."""
    policy = synthetic.policy_document()
    extra = [synthetic._policy_fact("annual_benefit_limit", {"amount": 3000000, "currency": "HKD", "per": "policy_year"},
                                    {"plan_option": "乙"}, "CONFIRMS", (54, 54), scope="plan", evidence="乙每年保障限額"),
             synthetic._policy_fact("benefit_item_limit", {"amount": 500, "currency": "HKD", "per_zh": "每連續24小時"},
                                    {"plan_option": "丙", "benefit_item": "示例現金保障"}, "UNMATCHED", (60,), scope="plan")]
    policy["facts"] += [copy.deepcopy(item) for item, _ in extra]
    brochure = synthetic.documents()[SLUG]
    comparison = compare(policy, brochure)
    return policy, comparison, synthetic.policy_batch(), brochure


def manifest(completed=()):
    policy, comparison, batch, brochure = inputs()
    return build_manifest(policy, comparison, batch, brochure, list(completed))


class FakeDevelopment:
    """Just enough of Development for the executor: facts, evidence, relations, the two RPCs and the writer."""

    def __init__(self):
        self.policy, self.comparison, self.batch, _ = inputs()
        self.facts, self.relations, self.events, self.writer_calls = {}, set(), 0, []
        for record in synthetic.records()["facts"]:
            self.facts[record["id"]] = {
                "fact": {**{k: record[k] for k in CONTENT_KEYS}, "source_authority": record["source_authority"],
                         "review_status": "needs_review", "reviewed_by": None},
                "evidence": [{"document_filename": e["document"]["source_url"].rsplit("/", 1)[-1],
                              "document_type": "product_brochure", "page_number": e["page_number"],
                              "evidence_text": e["evidence_text"]} for e in record["evidence"]]}

    def counts(self):
        return {"product_facts": len(self.facts), "product_fact_evidence": sum(len(f["evidence"]) for f in self.facts.values()),
                "product_fact_authority_events": self.events, "product_fact_relations": len(self.relations),
                "product_fact_review_events": 0, "product_documents": 4, "product_sources": 6}

    def detail(self, fact_id):
        if fact_id not in self.facts:
            return "not_found"
        relations = [{"relation_type": kind, "other_fact": {"id": b if a == fact_id else a}}
                     for kind, a, b in self.relations if fact_id in (a, b)]
        return copy.deepcopy({**self.facts[fact_id], "relations": relations})

    def snapshot(self, exclude):
        return json.dumps({k: (v["fact"], len(v["evidence"])) for k, v in self.facts.items() if k not in exclude},
                          sort_keys=True, ensure_ascii=False)

    def document_id(self, source_url, sha256):
        return source_url

    def rpc(self, function, request):
        if function == "product_fact_confirm_contractual":
            fact = self.facts[request["fact_id"]]
            if {k: fact["fact"][k] for k in CONTENT_KEYS} != request["expected"]:
                return "semantic_mismatch"
            filename = request["product_document_id"].rsplit("/", 1)[-1]
            present = {(e["document_filename"], e["page_number"], e["evidence_text"]) for e in fact["evidence"]}
            added = [e for e in request["evidence"] if (filename, e["page_number"], e["evidence_text"]) not in present]
            if not added:
                return {"result": "already_confirmed"}
            fact["evidence"] += [{"document_filename": filename, "document_type": "policy_provisions",
                                  "page_number": e["page_number"], "evidence_text": e["evidence_text"]} for e in added]
            self.events += 1
            old, fact["fact"]["source_authority"] = fact["fact"]["source_authority"], "contractual"
            return {"result": "confirmed" if old != "contractual" else "evidence_added", "evidence_ids": ["x"] * len(added)}
        if function == "product_fact_relate":
            pair = {request["source_fact_id"], request["target_fact_id"]}
            if any({a, b} == pair for _, a, b in self.relations):
                return "duplicate_relation"
            self.relations.add((request["relation_type"], request["source_fact_id"], request["target_fact_id"]))
            return {"result": "created"}
        raise AssertionError(function)

    def writer(self, mode, fact_ids):
        self.writer_calls.append((mode, list(fact_ids)))
        records, problems = transform_policy(self.policy, self.comparison, self.batch, list(fact_ids))
        if problems:
            return 1, {"body": {"blockers": problems}}
        create = [r for r in records["facts"] if r["id"] not in self.facts]
        body = {"facts": {"create": len(create), "exists": len(records["facts"]) - len(create)},
                "evidence": {"create": sum(len(r["evidence"]) for r in create)}, "blockers": []}
        if mode == "--apply":
            for record in create:
                self.facts[record["id"]] = {
                    "fact": {**{k: record[k] for k in CONTENT_KEYS}, "source_authority": "contractual",
                             "review_status": "needs_review", "reviewed_by": None},
                    "evidence": [{"document_filename": e["document"]["source_url"].rsplit("/", 1)[-1],
                                  "document_type": "policy_provisions", "page_number": e["page_number"],
                                  "evidence_text": e["evidence_text"]} for e in record["evidence"]]}
        return 0, {"body": body}


def batch_of(plan, kind):
    return next(b for b in plan["batches"] if b["kind"] == kind)


class ManifestTests(unittest.TestCase):
    def test_classes_are_routed(self):
        plan = manifest()
        self.assertEqual([len(plan[k]) for k in ("confirms", "refines", "new_contractual_only", "unmatched")], [2, 1, 3, 1])
        two_documents = next(c for c in plan["confirms"] if c["content"]["conditions_jsonb"] == {"plan_option": "乙"})
        self.assertEqual(len(two_documents["calls"]), 2)  # every distinct policy document is kept, none dropped
        self.assertEqual(plan["totals"]["confirm_rpc_calls"], 3)

    def test_deterministic_and_completed_cases_excluded(self):
        refines_id = manifest()["refines"][0]["new_fact_id"]
        confirm_id = manifest()["confirms"][0]["existing_fact_id"]
        first, second = manifest([refines_id, confirm_id]), manifest([confirm_id, refines_id])
        self.assertEqual(json.dumps(first, sort_keys=True), json.dumps(second, sort_keys=True))
        self.assertEqual(first["excluded_completed"], sorted([refines_id, confirm_id]))
        listed = {f for b in first["batches"] for f in b["fact_ids"]}
        self.assertNotIn(refines_id, listed)
        self.assertNotIn(confirm_id, listed)

    def test_batches_cover_exactly_the_remaining_work_and_never_unmatched(self):
        plan = manifest()
        listed = [f for b in plan["batches"] for f in b["fact_ids"]]
        expected = [c["existing_fact_id"] for c in plan["confirms"]] + \
                   [i["new_fact_id"] for s in ("refines", "conflicts", "new_contractual_only") for i in plan[s]]
        self.assertEqual(sorted(listed), sorted(expected))
        self.assertEqual(len(listed), len(set(listed)))
        self.assertFalse({u["local_fact_id"] for u in plan["unmatched"]} & set(listed))
        self.assertEqual(plan["unmatched"][0]["status"], "awaiting_human_classification")

    def test_relations_one_to_one_with_refines_and_none_for_new(self):
        plan = manifest()
        self.assertTrue(all(i["relation"] == "refines" and i["target_existing_fact_id"] for i in plan["refines"]))
        self.assertTrue(all("relation" not in i for i in plan["new_contractual_only"]))
        self.assertEqual(sum(b["expected_delta"]["product_fact_relations"] for b in plan["batches"]), len(plan["refines"]))

    def test_batch_limits(self):
        policy, comparison, batch, brochure = inputs()
        with unittest.mock.patch.dict(policy_bulk.BATCH_LIMITS, {"new": {"facts": 2, "evidence": 80}}):
            plan = build_manifest(policy, comparison, batch, brochure, [])
        self.assertEqual([len(b["fact_ids"]) for b in plan["batches"] if b["kind"] == "new"], [2, 1])

    def test_inconsistent_inputs_stop_the_manifest(self):
        policy, comparison, batch, brochure = inputs()
        policy["facts"][0]["evidence"][0]["sha256"] = "c" * 64
        with self.assertRaises(ValueError):
            build_manifest(policy, comparison, batch, brochure, [])


class ExecutorTests(unittest.TestCase):
    def setUp(self):
        self.plan, self.dev, self.out = manifest(), FakeDevelopment(), io.StringIO()
        self.executor = Executor(self.plan, self.dev, ACTOR, self.out)

    def test_read_only_run_writes_nothing(self):
        before = self.dev.counts()
        delta = self.executor.run(batch_of(self.plan, "confirm")["batch_id"])
        self.assertEqual(self.dev.counts(), before)
        self.assertEqual(delta["product_fact_authority_events"], 3)

    def test_confirm_batch_then_rerun_is_a_no_op(self):
        batch = batch_of(self.plan, "confirm")
        before = self.dev.counts()
        self.executor.run(batch["batch_id"], apply=True)
        after = self.dev.counts()
        self.assertEqual(after["product_fact_evidence"] - before["product_fact_evidence"], batch["expected_delta"]["product_fact_evidence"])
        self.assertEqual(after["product_fact_authority_events"], 3)
        for fact_id in batch["fact_ids"]:
            fact = self.dev.facts[fact_id]["fact"]
            self.assertEqual((fact["source_authority"], fact["review_status"], fact["reviewed_by"]), ("contractual", "needs_review", None))
        zero = dict.fromkeys(("product_facts", "product_fact_evidence", "product_fact_authority_events", "product_fact_relations"), 0)
        self.assertEqual(self.executor.run(batch["batch_id"], apply=True), zero)
        self.assertEqual(self.dev.counts(), after)
        self.assertFalse(any(mode for mode, _ in self.dev.writer_calls))  # CONFIRMS never goes through the writer

    def test_partial_confirmation_resumes_with_the_missing_fragments(self):
        item = next(c for c in self.plan["confirms"] if len(c["calls"]) == 2)
        call = item["calls"][0]
        self.dev.rpc("product_fact_confirm_contractual", {"fact_id": item["existing_fact_id"], "product_document_id": call["source_url"],
                                                          "evidence": call["evidence"], "expected": item["content"]})
        delta = self.executor.run(batch_of(self.plan, "confirm")["batch_id"], apply=True)
        self.assertEqual(delta["product_fact_authority_events"], 2)  # 3 calls in the batch, one already done
        self.assertEqual(self.dev.events, 3)

    def test_unexpected_state_stops_before_any_write(self):
        item = self.plan["confirms"][0]
        self.dev.facts[item["existing_fact_id"]]["fact"]["source_authority"] = "regulatory"
        before = self.dev.counts()
        with self.assertRaises(Stop):
            self.executor.run(batch_of(self.plan, "confirm")["batch_id"], apply=True)
        self.assertEqual(self.dev.counts(), before)
        self.setUp()
        self.dev.facts[item["existing_fact_id"]]["evidence"].append({"document_filename": "other.pdf", "document_type": "policy_provisions",
                                                                     "page_number": 1, "evidence_text": "外來條款"})
        self.dev.facts[item["existing_fact_id"]]["fact"]["source_authority"] = "contractual"
        with self.assertRaisesRegex(Stop, "not in the manifest"):
            self.executor.run(batch_of(self.plan, "confirm")["batch_id"], apply=True)
        self.setUp()
        self.dev.facts[item["existing_fact_id"]]["fact"]["review_status"] = "rejected"
        with self.assertRaisesRegex(Stop, "review_status"):
            self.executor.run(batch_of(self.plan, "confirm")["batch_id"])

    def test_refines_batch_imports_then_relates_and_resumes(self):
        batch = batch_of(self.plan, "refines")
        item = self.plan["refines"][0]
        # a prior run imported the fact but stopped before the relation
        self.dev.writer("--apply", [item["new_fact_id"]])
        delta = self.executor.run(batch["batch_id"], apply=True)
        self.assertEqual((delta["product_facts"], delta["product_fact_relations"]), (0, 1))
        self.assertIn(("refines", item["new_fact_id"], item["target_existing_fact_id"]), self.dev.relations)
        self.assertEqual(self.dev.facts[item["target_existing_fact_id"]]["fact"]["review_status"], "needs_review")
        self.assertEqual(self.executor.run(batch["batch_id"], apply=True)["product_fact_relations"], 0)
        self.assertEqual(len(self.dev.relations), 1)

    def test_new_batch_imports_only_its_facts_without_relations(self):
        batch = batch_of(self.plan, "new")
        self.executor.run(batch["batch_id"], apply=True)
        self.assertEqual(self.dev.relations, set())
        writes = [ids for mode, ids in self.dev.writer_calls if mode == "--apply"]
        self.assertEqual(writes, [batch["fact_ids"]])
        self.assertFalse(set(writes[0]) & {c["existing_fact_id"] for c in self.plan["confirms"]})

    def test_a_different_existing_fact_with_a_planned_id_stops_the_batch(self):
        item = self.plan["new_contractual_only"][0]
        self.dev.facts[item["new_fact_id"]] = {"fact": {"fact_type": "x", "category": "x", "fact_aspect": None, "value_jsonb": {},
                                                        "conditions_jsonb": {}, "source_authority": "contractual",
                                                        "review_status": "needs_review", "reviewed_by": None}, "evidence": []}
        with self.assertRaisesRegex(Stop, "differs from the manifest"):
            self.executor.run(batch_of(self.plan, "new")["batch_id"])

    def test_unknown_batch_and_no_default_run_all(self):
        with self.assertRaises(Stop):
            self.executor.run("everything")
        with self.assertRaises(SystemExit):
            policy_bulk.main(["run", "--manifest", "x.json"], env={}, out=io.StringIO())

    def test_ids_are_the_writer_ids(self):
        item = self.plan["refines"][0]
        policy, _, batch, _ = inputs()
        version = next(p for p in batch["products"] if p["slug"] == SLUG)["version_label"]
        staged = next(f for f in policy["facts"] if f["field"] == "grace_period")
        self.assertEqual(item["new_fact_id"], policy_fact_id(SLUG, version, staged))


if __name__ == "__main__":
    unittest.main()


class HumanClassificationTests(unittest.TestCase):
    """#34.5: a person's decision for an UNMATCHED row, applied only once approved."""

    def setUp(self):
        self.policy, self.comparison, self.batch, self.brochure = inputs()
        row = next(r for r in self.comparison["rows"] if r["class"] == "UNMATCHED")
        self.local_id = row["policy_fact_id"]
        self.target = next(b["fact_id"] for b in row["brochure_facts"] if b["conditions"].get("plan_option") == "乙")

    def decisions(self, **changes):
        entry = {"policy_fact_id": self.local_id, "fact_type": "benefit_item_limit", "from_class": "UNMATCHED",
                 "class": "REFINES", "target_fact_ids": [self.target], "status": "proposed", "confidence": "high",
                 "reason": "合成理由", "sources": ["p60"]}
        entry.update(changes)
        return {"schema_version": 1, "product_slug": SLUG, "classifications": [entry]}

    def run_compare(self, decisions):
        return compare(self.policy, self.brochure, load_classifications(decisions, SLUG))

    def row(self, comparison):
        return next(r for r in comparison["rows"] if r["policy_fact_id"] == self.local_id)

    def test_proposed_changes_nothing(self):
        result = self.run_compare(self.decisions())
        self.assertEqual(self.row(result)["class"], "UNMATCHED")
        self.assertEqual(self.row(result)["proposed_classification"]["class"], "REFINES")
        self.assertEqual(result["counts"], self.comparison["counts"])
        self.assertEqual(result["human_classifications"], {"approved": 0, "proposed": 1})

    def test_approved_routes_the_row_to_its_target(self):
        result = self.run_compare(self.decisions(status="approved"))
        row = self.row(result)
        self.assertEqual((row["class"], row["classification_source"]), ("REFINES", "human"))
        self.assertEqual(row["proposal"]["related_brochure_fact_ids"], [self.target])
        plan = build_manifest(self.policy, result, self.batch, self.brochure, [])
        self.assertEqual([i["new_fact_id"] for i in plan["refines"] if i["target_existing_fact_id"] == self.target], [self.local_id])
        self.assertEqual(plan["unmatched"], [])

    def test_bad_or_stale_decisions_are_refused(self):
        cases = {
            "rules now say": self.decisions(from_class="REFINES"),
            "is not a brochure fact": self.decisions(target_fact_ids=["00000000-0000-5000-8000-000000000000"]),
            "class must be": self.decisions(**{"class": "CONFIRMS"}),
            "exactly one target": self.decisions(target_fact_ids=[]),
            "no target": self.decisions(**{"class": "NEW_CONTRACTUAL_ONLY"}),
            "reason is required": self.decisions(reason=" "),
            "status must be": self.decisions(status="done"),
            "unknown keys": self.decisions(note="x"),
            "not in the policy file": self.decisions(policy_fact_id="00000000-0000-5000-8000-000000000001"),
        }
        for expected, decisions in cases.items():
            with self.subTest(expected), self.assertRaisesRegex(ValueError, expected):
                self.run_compare(decisions)
        with self.assertRaisesRegex(ValueError, "are for"):
            load_classifications({**self.decisions(), "product_slug": "other"}, SLUG)
        twice = self.decisions()
        twice["classifications"] *= 2
        with self.assertRaisesRegex(ValueError, "classified twice"):
            load_classifications(twice, SLUG)

    def test_committed_vhis_decisions_are_well_formed_and_approved(self):
        # Approved by the product owner in #34.5: the five VHIS UNMATCHED rows are REFINES of one brochure fact each.
        from scripts.validate_data import ROOT
        data = json.loads((ROOT / "data/catalog/policy-classifications/manulife-supreme-vhis-flexi-plan.json").read_text(encoding="utf-8"))
        entries = load_classifications(data, "manulife-supreme-vhis-flexi-plan")
        self.assertEqual(len(entries), 5)
        self.assertEqual({e["status"] for e in entries.values()}, {"approved"})
        self.assertEqual({(e["from_class"], e["class"]) for e in entries.values()}, {("UNMATCHED", "REFINES")})
        self.assertTrue(all(len(e["target_fact_ids"]) == 1 for e in entries.values()))

    def test_completed_from_an_earlier_manifest_leaves_only_new_work(self):
        earlier = manifest()
        result = self.run_compare(self.decisions(status="approved"))
        completed = earlier["excluded_completed"] + [f for b in earlier["batches"] for f in b["fact_ids"]]
        plan = build_manifest(self.policy, result, self.batch, self.brochure, completed)
        self.assertEqual([(b["kind"], b["fact_ids"]) for b in plan["batches"]], [("refines", [self.local_id])])
