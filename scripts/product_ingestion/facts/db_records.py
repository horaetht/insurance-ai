"""Local prototype (#31): product facts JSON → database-ready Product Facts records. Writes a file only.

    python -m scripts.product_ingestion.facts.db_records \
        [--facts data/staging/product-facts] [--manifest data/import/manulife/manifest.json] \
        [--catalog-batch data/staging/manulife-import/catalog-batch.json] \
        [--output data/staging/product-facts/db-records.json]

The catalog batch is the one write_catalog --preflight-only --batch-output produces; it identifies each product
version (slug + version_label) and document (slug + source_url). Records reference those natural keys, so a
loader resolves them to row ids inside its own transaction. No database, no network, no AI.

Nothing is approved: every record is needs_review. Records are refused (listed in report.unrepresentable)
rather than altered when they do not fit the schema.
"""
import argparse
import json
import sys
import uuid
from pathlib import Path

from scripts.product_ingestion.facts.model import FIELD_CATEGORY
from scripts.product_ingestion.facts.vocabulary import (DOCUMENT_AUTHORITY, ConditionError, build_vocabulary,
                                                        normalise_conditions, strongest_authority)
from scripts.product_ingestion.manulife.manifest import load_manifest

RECORDS_SCHEMA_VERSION = 1
# Fixed namespace so the same fact always gets the same id (idempotent loads, stable review links).
FACT_NAMESPACE = uuid.UUID("6d1f3a52-7c1e-4f0e-9a51-31a0c0f4b331")
DEFAULT_FACTS = Path("data/staging/product-facts")
DEFAULT_BATCH = Path("data/staging/manulife-import/catalog-batch.json")
DEFAULT_MANIFEST = Path("data/import/manulife/manifest.json")


def fact_id(slug, version_label, item):
    identity = [slug, version_label, item["field"], item["conditions"], item["value"]]
    return str(uuid.uuid5(FACT_NAMESPACE, json.dumps(identity, ensure_ascii=False, sort_keys=True)))


def _documents(manifest, batch):
    """filename → {product_slug, source_url, document_type, version_label} for documents in the batch."""
    batch_urls = {(product["slug"], document["source_url"]): (product, document)
                  for product in batch["products"] for document in product["documents"]}
    found = {}
    for filename, (_product, document) in manifest.documents().items():
        for (slug, url), (product, batch_document) in batch_urls.items():
            if url == document.get("source_url"):
                found[filename] = {"product_slug": slug, "source_url": url, "sha256": batch_document.get("sha256"),
                                   "document_type": document["document_type"],
                                   "version_label": product["version_label"]}
    return found


def transform(product_docs, manifest, batch):
    """product_docs: slug → facts document (extract.py output). Returns the records document."""
    vocabulary = build_vocabulary()
    shapes = {item["fact_type"]: item["default_value_shape"] for item in vocabulary["fact_types"]}
    documents = _documents(manifest, batch)
    records, unrepresentable, products = [], [], {}
    for slug, doc in sorted(product_docs.items()):
        filename = doc["product"]["filename"].lower()
        document = documents.get(filename)
        problem = None
        if document is None:
            problem = f"document {filename} is not in the catalog batch"
        elif document["product_slug"] != slug:
            problem = f"document {filename} belongs to {document['product_slug']}, not {slug}"
        elif document["version_label"] is None or document["version_label"] != doc["product"]["document_version"]:
            problem = (f"version mismatch: facts from {doc['product']['document_version']!r}, "
                       f"catalog version {document['version_label']!r}")
        if problem:
            unrepresentable += [{"product_slug": slug, "fact_type": item["field"], "reason": problem}
                                for item in doc["facts"]]
            continue
        counts = products.setdefault(slug, {"facts": 0, "evidence": 0, "version_label": document["version_label"]})
        # Natural key of the product_documents row: same product, same official URL, same file (SHA-256).
        reference = {"product_slug": slug, "source_url": document["source_url"], "sha256": document["sha256"]}
        for item in doc["facts"]:
            try:
                conditions, aspect, metadata = normalise_conditions(item["conditions"])
            except ConditionError as error:
                unrepresentable.append({"product_slug": slug, "fact_type": item["field"], "reason": str(error)})
                continue
            if item["field"] not in FIELD_CATEGORY or item["review_status"] != "needs_review":
                unrepresentable.append({"product_slug": slug, "fact_type": item["field"],
                                        "reason": "unknown fact type or not needs_review"})
                continue
            base = {"source_filename": doc["product"]["filename"], "extraction_method": item["extraction_method"]}
            evidence = [{"document": reference, "page_number": item["source"]["page"],
                         "source_section": item["source"].get("section"), "evidence_text": item["evidence"],
                         "extraction_metadata": {**base, "role": "primary", **metadata}}]
            for other in item.get("also_found", []):
                evidence.append({"document": reference, "page_number": other["page"],
                                 "source_section": other.get("section"), "evidence_text": other["evidence"],
                                 "extraction_metadata": {**base, "role": "duplicate"}})
            records.append({
                "id": fact_id(slug, document["version_label"], item),
                "product_slug": slug,
                "version_label": document["version_label"],
                "fact_type": item["field"],
                "category": item["category"],
                "fact_aspect": aspect,
                "value_jsonb": item["value"],
                "conditions_jsonb": conditions,
                "value_shape": shapes[item["field"]],
                "confidence": item["confidence"],
                "review_status": "needs_review",
                "extraction_method": item["extraction_method"],
                "rule_scope": item.get("rule_scope"),
                "notes": item.get("notes"),
                "source_authority": strongest_authority([document["document_type"]]),
                "evidence": evidence,
            })
            counts["facts"] += 1
            counts["evidence"] += len(evidence)
    return {"schema_version": RECORDS_SCHEMA_VERSION, "review_status": "needs_review",
            "notice": "Local prototype output. Nothing here is approved or written to a database.",
            "catalog_batch": batch, "vocabulary": vocabulary, "facts": records,
            "report": {"facts_in": sum(len(doc["facts"]) for doc in product_docs.values()),
                       "facts_out": len(records), "evidence_rows": sum(len(r["evidence"]) for r in records),
                       "products": products, "conflict_groups": conflict_groups(records),
                       "unrepresentable": unrepresentable}}


def conflict_groups(records):
    """Same version, fact type, aspect and conditions with different values: kept side by side for review."""
    slots = {}
    for record in records:
        slot = json.dumps([record["product_slug"], record["version_label"], record["fact_type"], record["fact_aspect"],
                           record["conditions_jsonb"]], ensure_ascii=False, sort_keys=True)
        slots.setdefault(slot, []).append(record["id"])
    return [{"slot": json.loads(slot), "fact_ids": sorted(ids)} for slot, ids in sorted(slots.items()) if len(ids) > 1]


def load_product_docs(facts_dir, skip=("summary.json", "db-records.json", "writer-batch.json")):
    """slug → per-product facts document (extract.py output) from the staging directory."""
    product_docs = {}
    for path in sorted(Path(facts_dir).glob("*.json")):
        if path.name in skip:
            continue
        doc = json.loads(path.read_text(encoding="utf-8"))
        product_docs[doc["product"]["slug"]] = doc
    return product_docs


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--facts", type=Path, default=DEFAULT_FACTS)
    parser.add_argument("--manifest", type=Path, default=DEFAULT_MANIFEST)
    parser.add_argument("--catalog-batch", type=Path, default=DEFAULT_BATCH)
    parser.add_argument("--output", type=Path, default=DEFAULT_FACTS / "db-records.json")
    args = parser.parse_args(argv)
    manifest = load_manifest(args.manifest)
    if not manifest.ok:
        print("invalid manifest:\n" + "\n".join(manifest.errors), file=sys.stderr)
        return 2
    batch = json.loads(args.catalog_batch.read_text(encoding="utf-8"))
    result = transform(load_product_docs(args.facts, skip=("summary.json", "writer-batch.json", args.output.name)),
                       manifest, batch)
    args.output.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8", newline="\n")
    report = result["report"]
    print(f"facts in {report['facts_in']}, records {report['facts_out']}, evidence rows {report['evidence_rows']}, "
          f"conflict groups {len(report['conflict_groups'])}, unrepresentable {len(report['unrepresentable'])}")
    print(f"Output: {args.output} (local only)")
    return 0 if not report["unrepresentable"] else 1


if __name__ == "__main__":
    sys.exit(main())
