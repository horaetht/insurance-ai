"""Turns machine-verification verdicts into SQL batches for the database functions (#73). Writes files only.

    python -m scripts.product_ingestion.verify.record --verdicts data/staging/machine-verify/mv-verdicts.json \
        --manifest data/import/manulife/manifest.json --import-dir data/import/manulife --output data/staging/machine-verify/sql

For every product it writes <slug>.dryrun.sql (begin; calls; summary; rollback) and <slug>.apply.sql (begin; calls;
summary; commit). The summary counts only this batch's records (its facts, written in this transaction), never the
whole verification table. Each fact call is public.product_fact_machine_verify_record, which refuses anything that does
not match the current database: other fact content, another policy version, or a document whose SHA-256 changed.
Re-running an applied batch is refused fact by fact as no_change. The apply file is one explicit transaction: after a
refusal the remaining statements fail and the final commit becomes a rollback.

--facts-only (#85) leaves out the product-level check. It does NOT filter verdicts: every fact in the file, exceptions
included, becomes a call. Brochure-feature rounds go through feature_round.py instead, which takes an explicit
allowlist and writes one atomic block; feature "product checks" look for summary-table rows among feature facts only,
so recording them would fail the product check, a readiness blocker that takes a published version out of the
catalogue.
"""
import argparse
import hashlib
import json
import sys
from pathlib import Path

from scripts.product_ingestion.verify import rules


def _literal(value):
    return "'" + json.dumps(value, ensure_ascii=False, sort_keys=True).replace("'", "''") + "'::jsonb"


def _sha(path, cache={}):  # noqa: B006 - small per-process cache
    if path not in cache:
        cache[path] = hashlib.sha256(Path(path).read_bytes()).hexdigest()
    return cache[path]


def documents_for(fact, manifest_urls, import_dir):
    """Evidence documents plus every document a verdict location cites, each with its local SHA-256."""
    docs = {filename: sha for filename, sha in fact["documents"]}
    for location in fact.get("locations", []):
        filename = location.get("document")
        if filename and filename in manifest_urls and filename not in docs:
            docs[filename] = _sha(Path(import_dir) / filename)
    return [{"source_url": manifest_urls[f], "sha256": sha} for f, sha in sorted(docs.items()) if f in manifest_urls]


def fact_call(fact, documents):
    request = {
        "fact_id": fact["fact_id"],
        "policy_version": rules.POLICY_VERSION,
        "verifier_version": rules.VERIFIER_VERSION,
        "method": fact["method"] or "none",
        "result": fact["result"],
        "reasons": fact["reasons"] if fact["result"] != "verified" else [],
        "locations": fact["locations"],
        "checked": {"fact_type": fact["fact_type"], "fact_aspect": fact.get("fact_aspect"), "value": fact["value"], "conditions": fact["conditions"]},
        "documents": documents,
    }
    return f"select public.product_fact_machine_verify_record({_literal(request)}) as r;"


def check_call(fact_id, checks, documents):
    request = {
        "policy_version": rules.POLICY_VERSION,
        "verifier_version": rules.VERIFIER_VERSION,
        "result": "failed" if any(c["result"] == "failed" for c in checks) else "passed",
        "checks": checks,
        "documents": documents,
    }
    # The version id is taken from one of the product's facts, so the batch never carries a stale id.
    return ("select public.product_version_machine_check_record(" + _literal(request)
            + f" || jsonb_build_object('product_version_id', (select product_version_id::text from public.product_facts where id = '{fact_id}'))) as r;")


def build(verdicts, manifest, import_dir, facts_only=False):
    urls = {d["filename"]: d["source_url"] for p in manifest["products"] for d in p["documents"]}
    batches = {}
    for slug, product in verdicts["products"].items():
        calls = []
        all_docs = {}
        for fact in product["facts"]:
            documents = documents_for(fact, urls, import_dir)
            for d in documents:
                all_docs[d["source_url"]] = d
            calls.append(fact_call(fact, documents))
        if product["facts"] and not facts_only:
            calls.append(check_call(product["facts"][0]["fact_id"], product["checks"], sorted(all_docs.values(), key=lambda d: d["source_url"])))
        batches[slug] = calls
    return batches


def batch_summary(fact_ids):
    """This batch's records only: its facts, written in this transaction (created_at is the transaction's now())."""
    ids = ", ".join(f"'{i}'" for i in fact_ids)
    return ("select count(*) filter (where m.result = 'verified') as verified, count(*) filter (where m.result = 'refuted') as refuted,"
            " count(*) filter (where m.result = 'exception') as exceptions from public.product_fact_machine_verifications m"
            f" where m.product_fact_id = any(array[{ids}]::uuid[]) and m.created_at = now();")


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--verdicts", type=Path, required=True)
    parser.add_argument("--manifest", type=Path, required=True)
    parser.add_argument("--import-dir", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--facts-only", action="store_true", help="fact verdicts only, no product-level check (feature batches)")
    args = parser.parse_args(argv)
    verdicts = json.loads(args.verdicts.read_text(encoding="utf-8"))
    if verdicts.get("policy_version") != rules.POLICY_VERSION or verdicts.get("verifier_version") != rules.VERIFIER_VERSION:
        print("verdicts were produced by another policy or verifier version; run verify.py again", file=sys.stderr)
        return 2
    manifest = json.loads(args.manifest.read_text(encoding="utf-8"))
    args.output.mkdir(parents=True, exist_ok=True)
    for slug, calls in build(verdicts, manifest, args.import_dir, facts_only=args.facts_only).items():
        summary = batch_summary([f["fact_id"] for f in verdicts["products"][slug]["facts"]])
        (args.output / f"{slug}.dryrun.sql").write_text("begin;\n" + "\n".join(calls) + "\n" + summary + "\nrollback;\n", encoding="utf-8")
        (args.output / f"{slug}.apply.sql").write_text("begin;\n" + "\n".join(calls) + "\n" + summary + "\ncommit;\n", encoding="utf-8")
        print(slug, len(calls), "calls")
    return 0


if __name__ == "__main__":
    sys.exit(main())
