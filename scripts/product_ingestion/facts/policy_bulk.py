"""Bulk policy provisions facts (#34.4): a frozen manifest, bounded batches and a guarded per-batch executor.

    python -m scripts.product_ingestion.facts.policy_bulk manifest --product <slug> --completed <fact_id> ...
        [--policy-facts …/<slug>.json] [--comparison …/<slug>-comparison.json] [--brochure-facts …/<slug>.json]
        [--catalog-batch data/staging/manulife-import/catalog-batch.json] [--output …/<slug>-bulk-manifest.json]
    python -m scripts.product_ingestion.facts.policy_bulk run --manifest <file> --batch <batch_id> [--apply]

`manifest` is local only: it freezes what each remaining comparison row will do, with ids, fingerprints, evidence and
expected deltas, and splits the work into small batches. `run` executes exactly one batch on Development (there is
no "run everything"): without --apply it only reads and dry-runs; with --apply it writes that batch and verifies it.

What each class does (never anything else):
  CONFIRMS             product_fact_confirm_contractual, one call per policy document of the fact; the first call
                       raises the authority, later ones add evidence (one audit event per call, #34.2)
  REFINES / CONFLICTS  write_facts --policy-facts … --select <ids> --apply, then product_fact_relate per fact
  NEW_CONTRACTUAL_ONLY write_facts --policy-facts … --select <ids> --apply
  UNMATCHED            kept in the manifest for a person; never in a batch
Completed cases are listed explicitly (--completed) and recorded in the manifest; they are excluded everywhere.

Resume without a "completed" flag: before a batch the executor reads every item's actual state. Untouched or
already complete items are expected; a partly confirmed fact resumes with its missing fragments; anything else
(other content, other authority, foreign evidence, a different existing fact) stops the batch before any write.
After a write it checks the exact deltas, the invariants and that nothing outside the batch changed.
"""
import argparse
import hashlib
import io
import json
import os
import sys
import uuid
from pathlib import Path

from scripts.product_ingestion.facts.db_records import (normalise_conditions, policy_fact_id, semantic_fingerprint,
                                                        transform_policy)

SCHEMA_VERSION = 1
BATCH_LIMITS = {"confirm": {"facts": 8}, "refines": {"facts": 7}, "new": {"facts": 10, "evidence": 80}}
INVARIANT_TABLES = ("product_fact_review_events", "product_documents", "product_sources")
COUNT_TABLES = ("product_facts", "product_fact_evidence", "product_fact_authority_events", "product_fact_relations",
                *INVARIANT_TABLES)
CONTENT_KEYS = ("fact_type", "category", "fact_aspect", "value_jsonb", "conditions_jsonb")
ACTIVE_STATES = ("needs_review", "approved")


class Stop(Exception):
    """The batch must not continue (state differs from the manifest, or a check failed)."""


def _sha256(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def _key(field, conditions, value):
    return json.dumps([field, conditions, value], ensure_ascii=False, sort_keys=True)


def _filename(url):
    return url.rsplit("/", 1)[-1]


# ---------------------------------------------------------------------------------------------------
# Manifest

def build_manifest(policy_doc, comparison, batch, brochure_doc, completed, sources=None):
    """Deterministic: the same inputs give the same manifest. Raises ValueError when the inputs disagree."""
    slug = policy_doc["product"]["slug"]
    product = next(p for p in batch["products"] if p["slug"] == slug)
    version = product["version_label"]
    staged = {_key(f["field"], f["conditions"], f["value"]): f for f in policy_doc["facts"]}
    brochure = {}
    for item in brochure_doc["facts"]:
        from scripts.product_ingestion.facts.db_records import fact_id
        brochure[fact_id(slug, brochure_doc["product"]["document_version"], item)] = item
    records, problems = transform_policy(policy_doc, comparison, batch, None)
    # Over the whole file, CONFIRMS and UNMATCHED rows are expected to be refused for import (they are routed below);
    # any other problem (evidence resolution, conditions, selection) means the inputs are not consistent.
    unexpected = [p for p in problems
                  if "confirm_requires_confirmation_rpc" not in p and "requires_human_classification" not in p]
    if records is None or unexpected:
        raise ValueError("; ".join(unexpected or problems))
    by_id = {record["id"]: record for record in records["facts"]}
    completed = sorted(set(completed))
    manifest = {"schema_version": SCHEMA_VERSION, "product_slug": slug, "product_version": version,
                "sources": sources or {}, "excluded_completed": completed,
                "confirms": [], "refines": [], "conflicts": [], "new_contractual_only": [], "unmatched": []}
    seen_targets = set()
    for row in comparison["rows"]:
        fact = staged[_key(row["field"], row["conditions"], row["policy_value"])]
        new_id = policy_fact_id(slug, version, fact)
        label = row["class"]
        if label == "CONFIRMS":
            target_id = row["proposal"]["target_fact_id"]
            if target_id in completed:
                continue
            if target_id in seen_targets:
                raise ValueError(f"two policy facts confirm {target_id}: merge them before a bulk run")
            seen_targets.add(target_id)
            target = brochure.get(target_id)
            if target is None:
                raise ValueError(f"CONFIRMS target {target_id} is not a brochure fact of {slug}")
            conditions, aspect, _ = normalise_conditions(target["conditions"])
            content = {"fact_type": target["field"], "category": target["category"], "fact_aspect": aspect,
                       "value_jsonb": target["value"], "conditions_jsonb": conditions}
            calls = {}
            for fragment in fact["evidence"]:
                calls.setdefault(fragment["source_url"], {"source_url": fragment["source_url"], "sha256": fragment["sha256"],
                                                          "evidence": []})["evidence"].append(
                    {"page_number": fragment["page"], "evidence_text": fragment["evidence"],
                     "source_section": fragment.get("section"),
                     "extraction_metadata": {"source_filename": fragment.get("filename"), "role": fragment.get("role"),
                                             "document_scope": fragment.get("document_scope"), "phase": "34.4"}})
            manifest["confirms"].append({
                "existing_fact_id": target_id, "comparison_class": label, "content": content,
                "semantic_fingerprint": semantic_fingerprint(*(content[k] for k in CONTENT_KEYS)),
                "expected_source_authority": "product_summary", "allowed_review_status": list(ACTIVE_STATES),
                "confidence": fact["confidence"],
                "policy_content_differs": [row["field"], row["conditions"], row["policy_value"]]
                                          != [target["field"], target["conditions"], target["value"]],
                "calls": sorted(calls.values(), key=lambda call: call["source_url"]),
            })
            continue
        if new_id in completed:
            continue
        if label == "UNMATCHED":
            manifest["unmatched"].append({
                "local_fact_id": new_id, "fact_type": row["field"], "conditions": row["conditions"],
                "value": row["policy_value"], "reason": row["reason"],
                "policy_evidence": [{"filename": e["filename"], "page": e["page"], "evidence": e["evidence"]}
                                    for e in row["policy_evidence"]],
                "brochure_candidates": [{"fact_id": b["fact_id"], "conditions": b["conditions"], "value": b["value"],
                                         "page": b["page"], "evidence": b["evidence"]} for b in row["brochure_facts"]],
                "status": "awaiting_human_classification"})
            continue
        record = by_id[new_id]
        entry = {"new_fact_id": new_id, "comparison_class": label, "fact_type": record["fact_type"],
                 "fact_aspect": record["fact_aspect"], "conditions_jsonb": record["conditions_jsonb"],
                 "value_jsonb": record["value_jsonb"],
                 "semantic_fingerprint": semantic_fingerprint(record["fact_type"], record["category"],
                                                              record["fact_aspect"], record["value_jsonb"],
                                                              record["conditions_jsonb"]),
                 "evidence_count": len(record["evidence"]),
                 "documents": sorted({_filename(e["document"]["source_url"]) for e in record["evidence"]})}
        if label in ("REFINES", "CONFLICTS"):
            targets = row["proposal"]["related_brochure_fact_ids"]
            if len(targets) != 1:
                raise ValueError(f"{new_id}: {label} needs exactly one target, got {targets}")
            entry.update(target_existing_fact_id=targets[0], relation=label.lower())
            manifest["refines" if label == "REFINES" else "conflicts"].append(entry)
        elif label == "NEW_CONTRACTUAL_ONLY":
            manifest["new_contractual_only"].append(entry)
        else:
            raise ValueError(f"unknown comparison class {label}")
    for section, key in (("confirms", "existing_fact_id"), ("refines", "new_fact_id"), ("conflicts", "new_fact_id"),
                         ("new_contractual_only", "new_fact_id"), ("unmatched", "local_fact_id")):
        manifest[section].sort(key=lambda item: (item.get("fact_type") or item["content"]["fact_type"], item[key]))
    manifest["batches"] = plan_batches(manifest)
    manifest["totals"] = totals(manifest)
    return manifest


def _chunks(items, limit_facts, limit_evidence=None, size=lambda item: 0):
    batch, evidence = [], 0
    for item in items:
        if batch and (len(batch) >= limit_facts or (limit_evidence and evidence + size(item) > limit_evidence)):
            yield batch
            batch, evidence = [], 0
        batch.append(item)
        evidence += size(item)
    if batch:
        yield batch


def _pack_by_type(items, type_of, limit):
    """Keep one fact type together when it fits; a type larger than the limit is split on its own."""
    groups = {}
    for item in items:
        groups.setdefault(type_of(item), []).append(item)
    batch = []
    for name in sorted(groups):
        group = groups[name]
        if len(group) > limit:
            if batch:
                yield batch
                batch = []
            yield from _chunks(group, limit)
            continue
        if len(batch) + len(group) > limit:
            yield batch
            batch = []
        batch += group
    if batch:
        yield batch


def plan_batches(manifest):
    batches = []
    for number, items in enumerate(_pack_by_type(manifest["confirms"], lambda c: c["content"]["fact_type"],
                                                 BATCH_LIMITS["confirm"]["facts"]), 1):
        calls = sum(len(c["calls"]) for c in items)
        batches.append({"batch_id": f"confirm-{number:02d}", "kind": "confirm",
                        "fact_ids": [c["existing_fact_id"] for c in items],
                        "expected_delta": {"product_facts": 0,
                                           "product_fact_evidence": sum(len(call["evidence"]) for c in items for call in c["calls"]),
                                           "product_fact_authority_events": calls, "product_fact_relations": 0},
                        "rpc_calls": calls})
    for kind, section in (("refines", "refines"), ("conflicts", "conflicts")):
        for number, items in enumerate(_chunks(manifest[section], BATCH_LIMITS["refines"]["facts"]), 1):
            batches.append({"batch_id": f"{kind}-{number:02d}", "kind": kind, "fact_ids": [i["new_fact_id"] for i in items],
                            "expected_delta": {"product_facts": len(items),
                                               "product_fact_evidence": sum(i["evidence_count"] for i in items),
                                               "product_fact_authority_events": 0, "product_fact_relations": len(items)}})
    limits = BATCH_LIMITS["new"]
    for number, items in enumerate(_chunks(manifest["new_contractual_only"], limits["facts"], limits["evidence"],
                                           lambda item: item["evidence_count"]), 1):
        batches.append({"batch_id": f"new-{number:02d}", "kind": "new", "fact_ids": [i["new_fact_id"] for i in items],
                        "expected_delta": {"product_facts": len(items),
                                           "product_fact_evidence": sum(i["evidence_count"] for i in items),
                                           "product_fact_authority_events": 0, "product_fact_relations": 0}})
    return batches


def totals(manifest):
    total = {"product_facts": 0, "product_fact_evidence": 0, "product_fact_authority_events": 0, "product_fact_relations": 0}
    for batch in manifest["batches"]:
        for key, value in batch["expected_delta"].items():
            total[key] += value
    return {"delta": total, "confirms": len(manifest["confirms"]), "confirm_rpc_calls": sum(len(c["calls"]) for c in manifest["confirms"]),
            "refines": len(manifest["refines"]), "conflicts": len(manifest["conflicts"]),
            "new_contractual_only": len(manifest["new_contractual_only"]), "unmatched": len(manifest["unmatched"])}


# ---------------------------------------------------------------------------------------------------
# Executor

def _evidence_key(filename, page, text):
    return filename, int(page), text


class Executor:
    """Runs one batch against a remote (Development, or a fake in tests). Never more than the batch."""

    def __init__(self, manifest, remote, actor_id, out=sys.stdout):
        self.manifest, self.remote, self.actor_id, self.out = manifest, remote, actor_id, out
        self.confirms = {c["existing_fact_id"]: c for c in manifest["confirms"]}
        self.new = {i["new_fact_id"]: i for section in ("refines", "conflicts", "new_contractual_only")
                    for i in manifest[section]}

    def say(self, text):
        print(text, file=self.out)

    def batch(self, batch_id):
        found = [b for b in self.manifest["batches"] if b["batch_id"] == batch_id]
        if len(found) != 1:
            raise Stop(f"batch {batch_id!r} is not in the manifest")
        return found[0]

    # -- state ------------------------------------------------------------------------------------
    def confirm_remaining(self, item):
        """The calls (with only their missing fragments) this fact still needs; Stop if its state is unexpected."""
        detail = self.remote.detail(item["existing_fact_id"])
        if not isinstance(detail, dict):
            raise Stop(f"{item['existing_fact_id']}: {detail}")
        fact = detail["fact"]
        if {k: fact[k] for k in CONTENT_KEYS} != item["content"]:
            raise Stop(f"{item['existing_fact_id']}: content differs from the manifest")
        if fact["review_status"] not in item["allowed_review_status"]:
            raise Stop(f"{item['existing_fact_id']}: review_status {fact['review_status']}")
        wanted = {_evidence_key(_filename(call["source_url"]), e["page_number"], e["evidence_text"])
                  for call in item["calls"] for e in call["evidence"]}
        present = {_evidence_key(e["document_filename"], e["page_number"], e["evidence_text"])
                   for e in detail["evidence"] if e["document_type"] == "policy_provisions"}
        if present - wanted:
            raise Stop(f"{item['existing_fact_id']}: policy evidence not in the manifest is attached")
        expected_authority = "contractual" if present else item["expected_source_authority"]
        if fact["source_authority"] != expected_authority:
            raise Stop(f"{item['existing_fact_id']}: source_authority {fact['source_authority']}, expected {expected_authority}")
        remaining = []
        for call in item["calls"]:
            missing = [e for e in call["evidence"]
                       if _evidence_key(_filename(call["source_url"]), e["page_number"], e["evidence_text"]) not in present]
            if missing:
                remaining.append({**call, "evidence": missing})
        return remaining, fact

    def new_state(self, fact_id):
        """'absent' or 'present' (exactly the manifest's fact); Stop otherwise."""
        item = self.new[fact_id]
        detail = self.remote.detail(fact_id)
        if detail == "not_found":
            return "absent", None
        if not isinstance(detail, dict):
            raise Stop(f"{fact_id}: {detail}")
        fact = detail["fact"]
        same = (fact["fact_type"], fact["fact_aspect"], fact["value_jsonb"], fact["conditions_jsonb"], fact["source_authority"]) \
            == (item["fact_type"], item["fact_aspect"], item["value_jsonb"], item["conditions_jsonb"], "contractual")
        if not same or len(detail["evidence"]) != item["evidence_count"] or \
                {e["document_type"] for e in detail["evidence"]} != {"policy_provisions"}:
            raise Stop(f"{fact_id}: an existing fact with this id differs from the manifest")
        return "present", detail

    def relation_done(self, item, detail):
        if detail is None:
            return False
        related = [r for r in detail.get("relations", []) if r["other_fact"]["id"] == item["target_existing_fact_id"]]
        if any(r["relation_type"] != item["relation"] for r in related):
            raise Stop(f"{item['new_fact_id']}: another relation to its target exists")
        return bool(related)

    # -- one batch ----------------------------------------------------------------------------------
    def run(self, batch_id, apply=False):
        batch = self.batch(batch_id)
        scope = set(batch["fact_ids"]) | {self.new[i]["target_existing_fact_id"] for i in batch["fact_ids"]
                                          if i in self.new and "target_existing_fact_id" in self.new[i]}
        before = self.remote.counts()
        snapshot = self.remote.snapshot(exclude=scope)
        delta = {"product_facts": 0, "product_fact_evidence": 0, "product_fact_authority_events": 0, "product_fact_relations": 0}
        work = {"confirm": [], "import": [], "relate": []}
        if batch["kind"] == "confirm":
            for fact_id in batch["fact_ids"]:
                remaining, _ = self.confirm_remaining(self.confirms[fact_id])
                for call in remaining:
                    work["confirm"].append((fact_id, call))
                    delta["product_fact_evidence"] += len(call["evidence"])
                    delta["product_fact_authority_events"] += 1
        else:
            for fact_id in batch["fact_ids"]:
                item = self.new[fact_id]
                state, detail = self.new_state(fact_id)
                if state == "absent":
                    work["import"].append(fact_id)
                    delta["product_facts"] += 1
                    delta["product_fact_evidence"] += item["evidence_count"]
                if "relation" in item:
                    target = self.remote.detail(item["target_existing_fact_id"])
                    if not isinstance(target, dict) or target["fact"]["review_status"] not in ACTIVE_STATES:
                        raise Stop(f"{fact_id}: relation target {item['target_existing_fact_id']} is not active")
                    if not self.relation_done(item, detail):
                        work["relate"].append(item)
                        delta["product_fact_relations"] += 1
        done = len(batch["fact_ids"]) - len({f for f, _ in work["confirm"]} | set(work["import"]) | {i["new_fact_id"] for i in work["relate"]})
        self.say(f"{batch_id}: {len(batch['fact_ids'])} facts, {done} already complete; planned delta {delta}")
        if work["import"]:
            code, plan = self.remote.writer("--dry-run", batch["fact_ids"])
            body = plan.get("body") or {}
            expected = {"create": len(work["import"]), "exists": len(batch["fact_ids"]) - len(work["import"])}
            if code != 0 or body.get("facts", {}).get("create") != expected["create"] \
                    or body.get("facts", {}).get("exists") != expected["exists"] or body.get("blockers"):
                raise Stop(f"{batch_id}: writer dry-run {code} {json.dumps(body, ensure_ascii=False)[:300]}")
            self.say(f"  writer dry-run: facts {body['facts']}, evidence {body.get('evidence')}")
        if not apply:
            self.say("  read-only: nothing written (add --apply to write this batch)")
            return delta
        for fact_id, call in work["confirm"]:
            document = self.remote.document_id(call["source_url"], call["sha256"])
            result = self.remote.rpc("product_fact_confirm_contractual", {
                "fact_id": fact_id, "product_document_id": document, "evidence": call["evidence"],
                "expected": self.confirms[fact_id]["content"], "actor_id": self.actor_id,
                "reason": f"Phase 34.4 bulk {batch_id}", "correlation_id": str(uuid.uuid4())})
            if not isinstance(result, dict) or result.get("result") not in ("confirmed", "evidence_added"):
                raise Stop(f"{batch_id}: confirm {fact_id} {_filename(call['source_url'])}: {result}")
            self.say(f"  confirm {fact_id} {_filename(call['source_url'])}: {result['result']}")
        if work["import"]:
            code, applied = self.remote.writer("--apply", batch["fact_ids"])
            if code != 0:
                raise Stop(f"{batch_id}: writer apply failed ({code})")
            self.say(f"  writer apply: {applied.get('body', {}).get('facts')}")
        for item in work["relate"]:
            result = self.remote.rpc("product_fact_relate", {"relation_type": item["relation"], "source_fact_id": item["new_fact_id"],
                                                             "target_fact_id": item["target_existing_fact_id"],
                                                             "actor_id": self.actor_id, "note": f"Phase 34.4 bulk {batch_id}"})
            if not isinstance(result, dict) or result.get("result") != "created":
                raise Stop(f"{batch_id}: relate {item['new_fact_id']}: {result}")
            self.say(f"  relate {item['relation']} {item['new_fact_id']} -> {item['target_existing_fact_id']}")
        after = self.remote.counts()
        expected = {table: before[table] + delta.get(table, 0) for table in before}
        if after != expected:
            raise Stop(f"{batch_id}: counts {after} != expected {expected}")
        if self.remote.snapshot(exclude=scope) != snapshot:
            raise Stop(f"{batch_id}: something outside the batch changed")
        for fact_id in batch["fact_ids"]:
            if batch["kind"] == "confirm":
                remaining, fact = self.confirm_remaining(self.confirms[fact_id])
                if remaining or fact["source_authority"] != "contractual":
                    raise Stop(f"{batch_id}: {fact_id} not fully confirmed")
            else:
                state, detail = self.new_state(fact_id)
                if state != "present" or ("relation" in self.new[fact_id] and not self.relation_done(self.new[fact_id], detail)):
                    raise Stop(f"{batch_id}: {fact_id} incomplete")
        self.say(f"  verified: counts {after}; nothing outside the batch changed")
        return delta


class DevelopmentRemote:
    """Development through the writer's guard and transport (service role, PostgREST). Prints no key."""

    def __init__(self, env, policy_facts, comparison):
        from scripts.product_ingestion.manulife.write_catalog import http_rpc, resolve_target
        self.ref, self.secret = resolve_target(env)
        self.http_rpc, self.policy_facts, self.comparison = http_rpc, policy_facts, comparison
        self.headers = {"apikey": self.secret, **({"Authorization": f"Bearer {self.secret}"} if self.secret.startswith("eyJ") else {})}

    def rpc(self, function, request):
        status, body = self.http_rpc(self.ref, self.secret, function, {"p_request": request})
        if status == 200:
            return body
        message = body.get("message", "") if isinstance(body, dict) else ""
        return message.split("product_fact_review:", 1)[1] if "product_fact_review:" in message else f"http_{status}"

    def detail(self, fact_id):
        return self.rpc("product_fact_review_detail", {"fact_id": fact_id})

    def _get(self, path, extra=None):
        from urllib.request import Request, urlopen
        request = Request(f"https://{self.ref}.supabase.co/rest/v1/{path}", headers={**self.headers, **(extra or {})})
        with urlopen(request, timeout=60) as response:  # noqa: S310 - host built from the guarded ref
            return response.headers, json.loads(response.read() or b"null")

    def counts(self):
        result = {}
        for table in COUNT_TABLES:
            headers, _ = self._get(f"{table}?select=id", {"Prefer": "count=exact", "Range-Unit": "items", "Range": "0-0"})
            result[table] = int(headers["Content-Range"].rsplit("/", 1)[1])
        return result

    def _all(self, path):
        rows, start = [], 0
        while True:
            _, page = self._get(path, {"Range-Unit": "items", "Range": f"{start}-{start + 999}"})
            rows += page
            if len(page) < 1000:
                return rows
            start += 1000

    def snapshot(self, exclude):
        facts = [r for r in self._all("product_facts?select=id,source_authority,review_status,reviewed_by,updated_at,"
                                      "semantic_fingerprint&order=id") if r["id"] not in exclude]
        evidence = [r for r in self._all("product_fact_evidence?select=id,product_fact_id&order=id")
                    if r["product_fact_id"] not in exclude]
        return hashlib.sha256(json.dumps([facts, evidence], sort_keys=True).encode()).hexdigest()

    def document_id(self, source_url, sha256):
        from urllib.parse import quote
        _, rows = self._get(f"product_documents?select=id,sha256,document_type,active&source_url=eq.{quote(source_url, safe='')}")
        if len(rows) != 1 or rows[0]["sha256"] != sha256 or rows[0]["document_type"] != "policy_provisions" or not rows[0]["active"]:
            raise Stop(f"document {source_url} does not resolve to one active policy_provisions document with that SHA-256")
        return rows[0]["id"]

    def writer(self, mode, fact_ids):
        from scripts.product_ingestion.facts import write_facts
        captured, out = {}, io.StringIO()

        def transport(project_ref, key, function, payload):
            status, body = self.http_rpc(project_ref, key, function, payload)
            captured.update(function=function, status=status, body=body)
            return status, body
        args = [mode, "--policy-facts", str(self.policy_facts), "--comparison", str(self.comparison)]
        for fact_id in fact_ids:
            args += ["--select", fact_id]
        code = write_facts.main(args, transport=transport, out=out, err=out)
        return code, captured


# ---------------------------------------------------------------------------------------------------
def main(argv=None, env=None, out=sys.stdout):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest="command", required=True)
    build = commands.add_parser("manifest", help="local: freeze the remaining work into a manifest")
    build.add_argument("--product", required=True)
    build.add_argument("--completed", action="append", default=[], metavar="FACT_ID")
    build.add_argument("--completed-from-manifest", type=Path, action="append", default=[], metavar="MANIFEST",
                       help="treat every fact of an earlier, fully applied manifest as completed (its batches and exclusions)")
    build.add_argument("--policy-facts", type=Path)
    build.add_argument("--comparison", type=Path)
    build.add_argument("--brochure-facts", type=Path)
    build.add_argument("--catalog-batch", type=Path, default=Path("data/staging/manulife-import/catalog-batch.json"))
    build.add_argument("--output", type=Path)
    run = commands.add_parser("run", help="Development: one batch (read-only unless --apply)")
    run.add_argument("--manifest", type=Path, required=True)
    run.add_argument("--batch", required=True)
    run.add_argument("--apply", action="store_true")
    args = parser.parse_args(argv)
    env = os.environ if env is None else env

    if args.command == "manifest":
        policy = args.policy_facts or Path(f"data/staging/policy-facts/{args.product}.json")
        comparison = args.comparison or policy.with_name(f"{policy.stem}-comparison.json")
        brochure = args.brochure_facts or Path(f"data/staging/product-facts/{args.product}.json")
        sources = {"policy_facts": {"path": policy.as_posix(), "sha256": _sha256(policy)},
                   "comparison": {"path": comparison.as_posix(), "sha256": _sha256(comparison)},
                   "brochure_facts": {"path": brochure.as_posix(), "sha256": _sha256(brochure)},
                   "catalog_batch": {"path": args.catalog_batch.as_posix(), "sha256": _sha256(args.catalog_batch)}}
        completed = list(args.completed)
        for earlier in args.completed_from_manifest:
            previous = json.loads(earlier.read_text(encoding="utf-8"))
            completed += previous["excluded_completed"] + [f for b in previous["batches"] for f in b["fact_ids"]]
        manifest = build_manifest(json.loads(policy.read_text(encoding="utf-8")), json.loads(comparison.read_text(encoding="utf-8")),
                                  json.loads(args.catalog_batch.read_text(encoding="utf-8")),
                                  json.loads(brochure.read_text(encoding="utf-8")), completed, sources)
        output = args.output or policy.with_name(f"{policy.stem}-bulk-manifest.json")
        output.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8", newline="\n")
        print(f"manifest {output}: {json.dumps(manifest['totals'], ensure_ascii=False)}", file=out)
        for batch in manifest["batches"]:
            print(f"  {batch['batch_id']}: {len(batch['fact_ids'])} facts, delta {batch['expected_delta']}", file=out)
        return 0

    manifest = json.loads(args.manifest.read_text(encoding="utf-8"))
    for name, source in manifest["sources"].items():
        if _sha256(source["path"]) != source["sha256"]:
            print(f"STOP: {source['path']} changed since the manifest was built ({name})", file=out)
            return 1
    actor = env.get("PRODUCT_FACT_REVIEWER_ID", "")
    try:
        uuid.UUID(actor)
        remote = DevelopmentRemote(env, manifest["sources"]["policy_facts"]["path"], manifest["sources"]["comparison"]["path"])
    except ValueError:
        print("STOP: PRODUCT_FACT_REVIEWER_ID must be a UUID", file=out)
        return 2
    except Exception as error:  # GuardError: wrong project or missing key (the message never contains the key)
        print(f"STOP: {error}", file=out)
        return 2
    print(f"Target: Development {remote.ref} ({'APPLY' if args.apply else 'read-only'}) batch {args.batch}", file=out)
    try:
        Executor(manifest, remote, actor, out).run(args.batch, apply=args.apply)
    except Stop as stop:
        print(f"STOP: {stop}", file=out)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
