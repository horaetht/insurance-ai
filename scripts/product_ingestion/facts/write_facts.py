"""Development-only Product Facts writer (#32): staging facts → Supabase Development product_facts / evidence.

    python -m scripts.product_ingestion.facts.write_facts --preflight-only   # local checks, no network
    python -m scripts.product_ingestion.facts.write_facts --dry-run          # plan on Development, no writes
    python -m scripts.product_ingestion.facts.write_facts --apply            # write to Development
        [--facts data/staging/product-facts] [--manifest data/import/manulife/manifest.json]
        [--catalog-batch data/staging/manulife-import/catalog-batch.json] [--batch-output <file>]

Policy provisions facts (#34.3) are an explicit, separate input, never mixed with the brochure staging folder:

    python -m scripts.product_ingestion.facts.write_facts --dry-run
        --policy-facts data/staging/policy-facts/<slug>.json [--comparison <slug>-comparison.json]
        [--select <fact_id> ...]

Only the selected facts (default: all in the file) and their evidence enter the batch. Each must be REFINES,
NEW_CONTRACTUAL_ONLY or CONFLICTS in the comparison: CONFIRMS is added to the existing fact with
product_fact_confirm_contractual, UNMATCHED waits for a person. Relations (product_fact_relate) are never created
here. Every input's source_authority must be what its evidence document types support (vocabulary.authority_problem).

One mode is required; nothing is written without --apply. The batch comes from the one existing
transformation (db_records.transform), then a local preflight checks it completely; any problem stops the run
before a network request. Remote modes use the catalog writer's Development guard: SUPABASE_PROJECT_REF and
EXPECTED_SUPABASE_PROJECT_REF must equal the committed supabase/development-project.json ref (and the CLI
linked ref, if any) and SUPABASE_SECRET_KEY must be set; there is no Production configuration and the key is
never printed. The database (public.product_facts_plan_import / _apply_import, migration 20261007120000)
re-checks everything, creates needs_review facts only, reuses existing facts without touching their review
state, and writes in one transaction.
"""
import argparse
import json
import os
import re
import sys
from pathlib import Path

from scripts.product_ingestion.facts import vocabulary
from scripts.product_ingestion.facts.db_records import (DEFAULT_BATCH, DEFAULT_FACTS, DEFAULT_MANIFEST,
                                                        load_product_docs, transform, transform_policy)
from scripts.product_ingestion.manulife.manifest import load_manifest
from scripts.product_ingestion.manulife.write_catalog import GuardError, http_rpc, resolve_target

PLAN_FUNCTION = "product_facts_plan_import"
APPLY_FUNCTION = "product_facts_apply_import"
BATCH_SCHEMA_VERSION = 1
FACT_FIELDS = ("id", "product_slug", "version_label", "fact_type", "category", "fact_aspect", "value_jsonb",
               "conditions_jsonb", "value_shape", "confidence", "review_status", "extraction_method", "rule_scope",
               "notes", "source_authority")
REVIEW_FIELDS = ("reviewed_by", "reviewed_at", "review_note", "supersedes_fact_id")
_SHA256 = re.compile(r"^[0-9a-f]{64}$")
_ASPECT = re.compile(r"^[a-z][a-z0-9_]*$")
# The product_facts.rule_scope check constraint (migration 20261006120000).
RULE_SCOPES = ("pilot_v1", "generic", "category", "layout", "product")


def _canonical(value):
    # Detection only (the database computes the real fingerprint): object keys are a set, array order matters.
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def build_payload(records):
    """The RPC batch: exactly the fields the database reads, nothing reviewed, no vocabulary or catalog."""
    return {"schema_version": BATCH_SCHEMA_VERSION, "insurer_slug": records["catalog_batch"]["insurer"]["slug"],
            "facts": [{**{field: fact[field] for field in FACT_FIELDS},
                       "evidence": [{key: evidence[key] for key in ("document", "page_number", "source_section",
                                                                     "evidence_text", "extraction_metadata")}
                                    for evidence in fact["evidence"]]}
                      for fact in records["facts"]]}


def preflight(records, seed):
    """Returns (summary, problems). Every check here is repeated by the database; this one runs offline."""
    problems = [f"unrepresentable: {item}" for item in records["report"]["unrepresentable"]]
    types = {t["fact_type"]: t for t in seed["fact_types"]}
    keys = {k["condition_key"] for k in seed["condition_keys"] if k["business_condition"] and k["active"]}
    catalog = {(p["slug"], d["source_url"], d["sha256"]): p["version_label"]
               for p in records["catalog_batch"]["products"] for d in p["documents"]}
    document_types = {(p["slug"], d["source_url"], d["sha256"]): d["document_type"]
                      for p in records["catalog_batch"]["products"] for d in p["documents"]}
    versions = {(p["slug"], p["version_label"]) for p in records["catalog_batch"]["products"]}
    seen, used_keys, documents = set(), set(), set()
    for fact in records["facts"]:
        where = f"{fact['product_slug']} {fact['fact_type']} {fact['id']}"
        known = types.get(fact["fact_type"])
        if known is None or known["category"] != fact["category"] or not known["active"]:
            problems.append(f"{where}: fact type / category not in the active vocabulary")
        if fact["review_status"] != "needs_review" or any(fact.get(field) is not None for field in REVIEW_FIELDS):
            problems.append(f"{where}: only needs_review facts without reviewer or supersedes link are imported")
        if fact["fact_aspect"] is not None and not _ASPECT.match(fact["fact_aspect"]):
            problems.append(f"{where}: fact_aspect format")
        if fact.get("rule_scope") is not None and fact["rule_scope"] not in RULE_SCOPES:
            problems.append(f"{where}: rule_scope {fact['rule_scope']!r} is not one the database accepts")
        for key in fact["conditions_jsonb"]:
            used_keys.add(key)
            if key not in keys:
                problems.append(f"{where}: condition key {key!r} is not an active business condition")
        if (fact["product_slug"], fact["version_label"]) not in versions:
            problems.append(f"{where}: version {fact['version_label']!r} is not in the catalog batch")
        identity = (fact["product_slug"], fact["version_label"], fact["fact_type"], fact["category"],
                    fact["fact_aspect"], _canonical(fact["value_jsonb"]), _canonical(fact["conditions_jsonb"]))
        if identity in seen:
            problems.append(f"{where}: same semantic fact twice in the batch")
        seen.add(identity)
        if not fact["evidence"]:
            problems.append(f"{where}: no evidence")
        fragments, evidence_types = set(), set()
        for evidence in fact["evidence"]:
            document = evidence["document"]
            key = (document.get("product_slug"), document.get("source_url"), document.get("sha256"))
            if document.get("product_slug") != fact["product_slug"]:
                problems.append(f"{where}: evidence document belongs to {document.get('product_slug')}")
            elif not _SHA256.match(document.get("sha256") or "") or catalog.get(key) != fact["version_label"]:
                problems.append(f"{where}: evidence document {document.get('source_url')} is not the catalog document "
                                "of this version")
            documents.add(key)
            if key in document_types:
                evidence_types.add(document_types[key])
            text = evidence["evidence_text"]
            if not isinstance(evidence["page_number"], int) or evidence["page_number"] < 1:
                problems.append(f"{where}: page_number")
            if not isinstance(text, str) or not text.strip() or len(text) > 2000:
                problems.append(f"{where}: evidence_text")
            fragment = (key, evidence["page_number"], text)
            if fragment in fragments:
                problems.append(f"{where}: repeated evidence fragment")
            fragments.add(fragment)
        # One rule for every input (brochure or policy provisions): the authority its evidence documents support.
        problem = vocabulary.authority_problem(fact["source_authority"], sorted(evidence_types))
        if problem:
            problems.append(f"{where}: {problem}")
    summary = {"facts": len(records["facts"]), "evidence": sum(len(f["evidence"]) for f in records["facts"]),
               "products": len({f["product_slug"] for f in records["facts"]}),
               "versions": len({(f["product_slug"], f["version_label"]) for f in records["facts"]}),
               "documents": len(documents), "fact_types": len({f["fact_type"] for f in records["facts"]}),
               "condition_keys": sorted(used_keys), "conflict_groups": len(records["report"]["conflict_groups"])}
    return summary, problems


def _read_json(path, problems):
    """A required input file, or None with a blocker (missing or malformed)."""
    try:
        return json.loads(Path(path).read_text(encoding="utf-8"))
    except OSError as error:
        problems.append(f"cannot read {path}: {type(error).__name__}")
    except ValueError:
        problems.append(f"{path} is not valid JSON")
    return None


def summarise(plan, out):
    print(f"  facts in batch {plan.get('facts_in_batch')}: products {plan.get('products_resolved')}, versions "
          f"{plan.get('versions_resolved')}, documents {plan.get('documents_resolved')}", file=out)
    facts, evidence = plan.get("facts") or {}, plan.get("evidence") or {}
    print(f"  facts: create {facts.get('create')}, exists {facts.get('exists')} "
          f"(existing review states {facts.get('exists_by_review_status')})", file=out)
    print(f"  evidence: create {evidence.get('create')}, exists {evidence.get('exists')}", file=out)
    for slug, counts in sorted((plan.get("by_product") or {}).items()):
        print(f"    - {slug}: {counts}", file=out)
    blockers = plan.get("blockers") or []
    for blocker in blockers[:50]:
        print(f"  BLOCKER: {json.dumps(blocker, ensure_ascii=False)}", file=out)
    if len(blockers) > 50:
        print(f"  … {len(blockers) - 50} more blockers", file=out)


def main(argv=None, env=None, transport=http_rpc, out=sys.stdout, err=sys.stderr):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--preflight-only", action="store_true", help="local checks only; no credentials, no network")
    mode.add_argument("--dry-run", action="store_true", help="plan against Development; zero writes")
    mode.add_argument("--apply", action="store_true", help="write needs_review facts to Development")
    parser.add_argument("--facts", type=Path, help=f"brochure facts folder (default {DEFAULT_FACTS})")
    parser.add_argument("--policy-facts", type=Path, help="one policy provisions facts file (policy_provisions.py)")
    parser.add_argument("--comparison", type=Path, help="its comparison (default: <policy-facts stem>-comparison.json)")
    parser.add_argument("--select", action="append", metavar="FACT_ID",
                        help="policy mode: import only this fact (repeatable)")
    parser.add_argument("--manifest", type=Path, default=DEFAULT_MANIFEST)
    parser.add_argument("--catalog-batch", type=Path, default=DEFAULT_BATCH)
    parser.add_argument("--vocabulary", type=Path, default=vocabulary.SEED_PATH)
    parser.add_argument("--batch-output", type=Path, help="also write the RPC batch to this file")
    args = parser.parse_args(argv)
    env = os.environ if env is None else env
    policy_mode = args.policy_facts is not None
    if policy_mode and args.facts is not None:
        parser.error("--facts and --policy-facts are separate inputs; give one")
    if args.select and not policy_mode:
        parser.error("--select is only available with --policy-facts")

    try:
        manifest = load_manifest(args.manifest)
        batch = json.loads(args.catalog_batch.read_text(encoding="utf-8"))
        seed_text = args.vocabulary.read_text(encoding="utf-8")
        product_docs = None if policy_mode else load_product_docs(args.facts or DEFAULT_FACTS)
    except (OSError, ValueError) as error:
        print(f"cannot read inputs: {type(error).__name__}: {error}", file=err)
        return 2
    problems = [] if manifest.ok else [f"invalid manifest: {e}" for e in manifest.errors]
    if seed_text.replace("\r\n", "\n") != vocabulary.render():
        problems.append(f"{args.vocabulary} is not the generated vocabulary seed")
    records = None
    if policy_mode:
        comparison_path = args.comparison or args.policy_facts.with_name(f"{args.policy_facts.stem}-comparison.json")
        policy_doc, comparison = _read_json(args.policy_facts, problems), _read_json(comparison_path, problems)
        if policy_doc is not None and comparison is not None and not problems:
            records, transform_problems = transform_policy(policy_doc, comparison, batch, args.select)
            problems += transform_problems
    elif not product_docs:
        problems.append(f"no product facts in {args.facts or DEFAULT_FACTS}")
    summary = {}
    if not problems:
        if records is None:
            records = transform(product_docs, manifest, batch)
        summary, problems = preflight(records, json.loads(seed_text))
    if problems:
        print(f"Preflight blocked ({len(problems)}); nothing sent to the database:", file=err)
        for problem in problems[:50]:
            print(f"  {problem}", file=err)
        return 1
    print(f"Preflight passed: {summary['facts']} facts, {summary['evidence']} evidence rows, {summary['products']} "
          f"products, {summary['versions']} versions, {summary['documents']} documents, {summary['fact_types']} fact "
          f"types, {len(summary['condition_keys'])} condition keys, {summary['conflict_groups']} conflict groups "
          "kept for review. All needs_review.", file=out)
    if policy_mode:
        print(f"Policy provisions facts selected ({len(records['facts'])} of {records['report']['facts_in']}):", file=out)
        for fact in records["facts"]:
            files = sorted({e["document"]["source_url"].rsplit("/", 1)[-1] for e in fact["evidence"]})
            print(f"  {fact['id']} {fact['fact_type']} [{fact['comparison_class']}] {fact['source_authority']} "
                  f"{fact['product_slug']} {fact['version_label']}: {len(fact['evidence'])} evidence rows from {files}",
                  file=out)
    payload = build_payload(records)
    if args.batch_output:
        args.batch_output.parent.mkdir(parents=True, exist_ok=True)
        args.batch_output.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8",
                                     newline="\n")
    if args.preflight_only:
        return 0

    try:
        project_ref, secret = resolve_target(env)
    except GuardError as error:
        print(f"Refused: {error}", file=err)
        return 2
    function = APPLY_FUNCTION if args.apply else PLAN_FUNCTION
    print(f"Target: Supabase Development project {project_ref} ({'APPLY' if args.apply else 'dry-run, no writes'})", file=out)
    status, body = transport(project_ref, secret, function, {"p_batch": payload})
    if status != 200 or not isinstance(body, dict):
        message = body if isinstance(body, dict) else {}
        print(f"Database call failed ({status}): {message.get('message')} {message.get('details') or ''}".rstrip(),
              file=err)
        return 1
    summarise(body, out)
    if body.get("blockers"):
        print("Blocked by the database plan; nothing written.", file=err)
        return 1
    print("Applied." if args.apply else "Dry run only: nothing was written.", file=out)
    return 0


if __name__ == "__main__":
    sys.exit(main())
