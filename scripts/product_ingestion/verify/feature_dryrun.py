"""Dry run of the brochure feature rules (#85, mv-1.2). Local only: reads staged records and drafts, writes a report.

    python -m scripts.product_ingestion.verify.feature_dryrun \
        [--records data/staging/product-facts/db-records.json] [--drafts data/staging/feature-verify/drafts.json] \
        [--products manulife-bright-care-pro,manuterm] [--output data/staging/feature-verify/dryrun.json]

The input is the importer's local records, not the database: fact ids, statuses and conflicts there are not known
here (every fact is treated as needs_review without conflicts). The report says so. Nothing is recorded; turning
verdicts into SQL is record.py's job, and applying them needs its own authorisation.
"""
import argparse
import json
import sys
from pathlib import Path

from scripts.product_ingestion.verify import feature_rules, rules
from scripts.product_ingestion.verify.verify import Library, verify_product

# The dependencies the client templates need but a brochure cannot make usable (policy-confirmation types): included
# so the report shows them refused for that reason.
POLICY_DEPENDENCIES = ("claim_benefit", "death_benefit", "termination_conditions")


def export_facts(records, products, vocabulary, batch_names):
    flags = {(t["fact_type"], t["category"]): t for t in vocabulary}
    out = []
    for record in records:
        if record["product_slug"] not in products or record["fact_type"] not in (*feature_rules.FEATURE_TYPES, *POLICY_DEPENDENCIES):
            continue
        flag = flags.get((record["fact_type"], record["category"]), {})
        out.append({
            "fact_id": record["id"], "product_slug": record["product_slug"], "product_name": batch_names[record["product_slug"]],
            "version_label": record["version_label"], "fact_type": record["fact_type"], "category": record["category"],
            "fact_aspect": record.get("fact_aspect"), "value": record["value_jsonb"], "conditions": record.get("conditions_jsonb") or {},
            "review_status": record["review_status"], "source_authority": record["source_authority"],
            "requires_policy_confirmation": flag.get("requires_policy_confirmation"), "requires_human_review": flag.get("requires_human_review"),
            "conflicts_with": [],
            "evidence": [{"source_url": e["document"]["source_url"], "sha256": e["document"]["sha256"], "page_number": e["page_number"],
                          "evidence_text": e["evidence_text"], "document_type": "product_brochure", "active": True} for e in record["evidence"]],
            "draft": "draft" in (record.get("notes") or ""),
        })
    return out


def run(records, drafts, products, manifest, import_dir, vocabulary, batch):
    names = {p["slug"]: p["name_zh_hk"] for p in batch["products"]}
    facts = export_facts(records + drafts, products, vocabulary, names)
    library = Library(manifest, import_dir)
    try:
        report = {"policy_version": rules.POLICY_VERSION, "verifier_version": rules.VERIFIER_VERSION,
                  "input": "local staged records and drafts (not the database): ids, statuses and conflicts unconfirmed",
                  "products": {}}
        for slug in products:
            group = [f for f in facts if f["product_slug"] == slug]
            verdicts, _checks = verify_product(group, library)
            # Same shape as verify.py's output, so record.py can turn it into SQL, but with no product-level checks:
            # those look for summary-table rows among feature facts only and must never be recorded (record.py --facts-only).
            report["products"][slug] = {"product_version_id": None, "checks": [], "facts": [
                {"fact_id": f["fact_id"], "fact_type": f["fact_type"], "fact_aspect": f["fact_aspect"], "conditions": f["conditions"],
                 "value": f["value"], "draft": f["draft"], "result": verdicts[f["fact_id"]].result, "reasons": verdicts[f["fact_id"]].reasons,
                 "method": verdicts[f["fact_id"]].method, "locations": verdicts[f["fact_id"]].locations,
                 "documents": sorted({(library.filename(e["source_url"]), e["sha256"]) for e in f["evidence"]}),
                 "evidence_pages": [e["page_number"] for e in f["evidence"]]}
                for f in sorted(group, key=lambda f: (f["fact_type"], f["fact_aspect"] or "", f["fact_id"]))
            ]}
        return report
    finally:
        library.close()


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--records", type=Path, default=Path("data/staging/product-facts/db-records.json"))
    parser.add_argument("--drafts", type=Path, default=Path("data/staging/feature-verify/drafts.json"))
    parser.add_argument("--products", default="manulife-bright-care-pro,manuterm")
    parser.add_argument("--manifest", type=Path, default=Path("data/import/manulife/manifest.json"))
    parser.add_argument("--import-dir", type=Path, default=Path("data/import/manulife"))
    parser.add_argument("--catalog-batch", type=Path, default=Path("data/staging/manulife-import/catalog-batch.json"))
    parser.add_argument("--vocabulary", type=Path, default=Path("data/catalog/product-fact-vocabulary.json"))
    parser.add_argument("--output", type=Path, default=Path("data/staging/feature-verify/dryrun.json"))
    args = parser.parse_args(argv)
    load = lambda path: json.loads(path.read_text(encoding="utf-8"))  # noqa: E731
    report = run(load(args.records)["facts"], load(args.drafts)["facts"] if args.drafts.exists() else [], args.products.split(","),
                 load(args.manifest), args.import_dir, load(args.vocabulary)["fact_types"], load(args.catalog_batch))
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(report, ensure_ascii=False, indent=1), encoding="utf-8")
    for slug, product in report["products"].items():
        counts = {}
        for fact in product["facts"]:
            counts[fact["result"]] = counts.get(fact["result"], 0) + 1
        print(slug, counts)
    return 0


if __name__ == "__main__":
    sys.exit(main())
