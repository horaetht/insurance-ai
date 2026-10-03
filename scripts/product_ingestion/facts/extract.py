"""Product facts prototype CLI (#28): manifest products → official brochure PDF → facts JSON for review.

    python -m scripts.product_ingestion.facts.extract \
        [--manifest data/import/manulife/manifest.json] [--input data/import/manulife] \
        [--output data/staging/product-facts] [--cns1-cid-map <cidToUnicode/Adobe-CNS1>]

Writes one <slug>.json per product plus summary.json. Local only: no database, no network, no AI call.
Every fact is needs_review; nothing here is approved for recommendations.
"""
import argparse
import json
import sys
from pathlib import Path

from scripts.product_ingestion.facts import rules
from scripts.product_ingestion.facts.model import CATEGORIES, FIELD_CATEGORY, SCHEMA_VERSION, finalise
from scripts.product_ingestion.facts.pages import load_cid_map, load_pages
from scripts.product_ingestion.facts.semantic import DisabledNormalizer, FixtureNormalizer, to_facts
from scripts.product_ingestion.manulife.import_pdfs import detect_document_code
from scripts.product_ingestion.manulife.manifest import load_manifest
from scripts.product_ingestion.manulife.write_catalog import derive_slug

DEFAULT_MANIFEST = Path("data/import/manulife/manifest.json")
DEFAULT_INPUT = Path("data/import/manulife")
DEFAULT_OUTPUT = Path("data/staging/product-facts")
NOTICE = ("Prototype facts for human review. Each fact quotes its evidence from the cited page; nothing is verified or "
          "approved. A field that is absent was not found, which does not mean the product lacks it.")


def extract_product(product, document, pdf_path, *, cid_map=None, normalizer=None):
    """Returns the per-product facts document (dict). Never raises for a bad PDF."""
    slug, _ = derive_slug(product)
    output = {
        "schema_version": SCHEMA_VERSION,
        "review_status": "needs_review",
        "notice": NOTICE,
        "product": {"slug": slug, "name_zh_hk": product.get("product_name_zh_hk"),
                    "name_en_hk": product.get("product_name_en_hk"), "document_code": None, "document_version": None,
                    "document_type": document["document_type"], "filename": document["filename"]},
        "facts": [],
        "unsupported_fields": [],
        "warnings": [],
    }
    try:
        pages = load_pages(pdf_path, cid_map)
    except (ValueError, OSError) as error:
        output["warnings"].append(f"pdf not read: {error}")
        output["unsupported_fields"] = sorted(FIELD_CATEGORY)
        return output
    for page in pages:
        output["warnings"] += page.warnings
    code, _date, version, _basis, _ = detect_document_code([(f"page_{p.number}", p.text) for p in pages])
    output["product"].update(document_code=code, document_version=version)

    doc = rules.Document(document["filename"], pages)
    candidates, warnings = rules.extract(doc)
    normalizer = normalizer or DisabledNormalizer()
    candidates += to_facts(normalizer.propose(document["filename"], pages), document["filename"])
    facts, finalise_warnings = finalise(candidates, {page.number: page.sources for page in pages})
    output["facts"] = facts
    output["warnings"] += warnings + finalise_warnings
    found = {item["field"] for item in facts}
    output["unsupported_fields"] = [field for fields in CATEGORIES.values() for field in fields if field not in found]
    return output


def summarise(products):
    """Cross-product view used for the schema analysis: common, shared, specific and conditional fields."""
    fields = {slug: sorted({f["field"] for f in doc["facts"]}) for slug, doc in products.items()}
    all_fields = sorted({field for values in fields.values() for field in values})
    presence = {field: sorted(slug for slug, values in fields.items() if field in values) for field in all_fields}
    conditional = {}
    for slug, doc in products.items():
        for item in doc["facts"]:
            if item["conditions"]:
                conditional.setdefault(item["field"], {}).setdefault(slug, sorted(set(item["conditions"])))
    counts = {}
    for slug, doc in products.items():
        confidence = {level: sum(f["confidence"] == level for f in doc["facts"]) for level in ("high", "medium", "low")}
        categories = sorted({f["category"] for f in doc["facts"]}, key=list(CATEGORIES).index)
        counts[slug] = {"facts": len(doc["facts"]), "confidence": confidence, "categories": categories,
                        "warnings": len(doc["warnings"]), "unsupported_fields": len(doc["unsupported_fields"])}
    total = len(products)
    return {
        "schema_version": SCHEMA_VERSION,
        "products": counts,
        "common_to_all": [f for f, slugs in presence.items() if len(slugs) == total],
        "shared_by_some": {f: slugs for f, slugs in presence.items() if 1 < len(slugs) < total},
        "product_specific": {f: slugs[0] for f, slugs in presence.items() if len(slugs) == 1},
        "conditional_fields": conditional,
    }


def _write(path, value):
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n", encoding="utf-8", newline="\n")


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--manifest", type=Path, default=DEFAULT_MANIFEST)
    parser.add_argument("--input", type=Path, default=DEFAULT_INPUT)
    parser.add_argument("--output", type=Path, default=DEFAULT_OUTPUT)
    parser.add_argument("--cns1-cid-map", type=Path, help="local cidToUnicode table for Adobe-CNS1 (not in the repo)")
    parser.add_argument("--semantic-fixture", type=Path, help="replay recorded AI proposals (no live AI calls)")
    args = parser.parse_args(argv)

    manifest = load_manifest(args.manifest)
    if not manifest.ok:
        print("invalid manifest:\n" + "\n".join(manifest.errors), file=sys.stderr)
        return 2
    cid_map = load_cid_map(args.cns1_cid_map) if args.cns1_cid_map else None
    normalizer = FixtureNormalizer(args.semantic_fixture) if args.semantic_fixture else DisabledNormalizer()
    args.output.mkdir(parents=True, exist_ok=True)
    products = {}
    for product in manifest.manifest["products"]:
        brochures = [d for d in product["documents"] if d["document_type"] == "product_brochure"]
        if not brochures:
            continue
        document = brochures[0]
        result = extract_product(product, document, args.input / document["filename"], cid_map=cid_map,
                                 normalizer=normalizer)
        slug = result["product"]["slug"]
        if not slug:
            print(f"skipped {document['filename']}: no slug", file=sys.stderr)
            continue
        products[slug] = result
        _write(args.output / f"{slug}.json", result)
        print(f"{slug}: {len(result['facts'])} facts, {len(result['warnings'])} warnings")
    _write(args.output / "summary.json", summarise(products))
    print(f"AI normalisation: {normalizer.name} (no live AI calls). Output: {args.output}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
