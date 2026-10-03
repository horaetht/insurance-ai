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

from scripts.product_ingestion.facts import category_rules, rules
from scripts.product_ingestion.facts.profiles import FIELD_PROFILE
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
        "document_authority": None,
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
    output["document_authority"] = category_rules.document_authority(doc)
    candidates, warnings = rules.extract(doc)
    for item in candidates:
        item.setdefault("rule_scope", "pilot_v1")  # the life-brochure rules of #28
    more, more_warnings = category_rules.extract_category(doc)
    candidates += more
    warnings += more_warnings
    normalizer = normalizer or DisabledNormalizer()
    candidates += to_facts(normalizer.propose(document["filename"], pages), document["filename"])
    facts, finalise_warnings = finalise(candidates, {page.number: page.sources for page in pages})
    output["facts"] = facts
    output["warnings"] += warnings + finalise_warnings
    found = {item["field"] for item in facts}
    output["unsupported_fields"] = [field for fields in CATEGORIES.values() for field in fields if field not in found]
    return output


def _scalar_values(value):
    if isinstance(value, list):
        return [json.dumps(v, ensure_ascii=False, sort_keys=True) if isinstance(v, (dict, list)) else v for v in value]
    return [json.dumps(value, ensure_ascii=False, sort_keys=True) if isinstance(value, dict) else value]


def summarise(products, groups=None):
    """Cross-product view for the schema analysis. `groups` maps slug → product group (e.g. subcategory)."""
    groups = groups or {slug: slug for slug in products}
    fields = {slug: sorted({f["field"] for f in doc["facts"]}) for slug, doc in products.items()}
    all_fields = sorted({field for values in fields.values() for field in values})
    presence = {field: sorted(slug for slug, values in fields.items() if field in values) for field in all_fields}
    group_names = sorted(set(groups.values()))
    by_group = {field: sorted({groups[slug] for slug in slugs}) for field, slugs in presence.items()}
    conditional, condition_keys, scopes = {}, {}, {}
    for slug, doc in products.items():
        for item in doc["facts"]:
            scopes[item.get("rule_scope", "unknown")] = scopes.get(item.get("rule_scope", "unknown"), 0) + 1
            if not item["conditions"]:
                continue
            keys = conditional.setdefault(item["field"], {}).setdefault(slug, [])
            for key, value in item["conditions"].items():
                if key not in keys:
                    keys.append(key)
                entry = condition_keys.setdefault(key, {"products": [], "fields": [], "values": []})
                for target, add in (("products", slug), ("fields", item["field"])):
                    if add not in entry[target]:
                        entry[target].append(add)
                for observed in _scalar_values(value):
                    if observed not in entry["values"]:
                        entry["values"].append(observed)
    for field in conditional.values():
        for slug in field:
            field[slug].sort()
    for entry in condition_keys.values():
        for key in ("products", "fields"):
            entry[key].sort()
    counts = {}
    for slug, doc in products.items():
        confidence = {level: sum(f["confidence"] == level for f in doc["facts"]) for level in ("high", "medium", "low")}
        categories = sorted({f["category"] for f in doc["facts"]}, key=list(CATEGORIES).index)
        counts[slug] = {"group": groups[slug], "facts": len(doc["facts"]), "confidence": confidence,
                        "categories": categories, "warnings": len(doc["warnings"]),
                        "conflicts": sum(w.startswith("conflict") for w in doc["warnings"]),
                        "gaps": sum(w.startswith("gap") for w in doc["warnings"]),
                        "governing_document": (doc.get("document_authority") or {}).get("governing_document", "unknown"),
                        "unsupported_fields": len(doc["unsupported_fields"])}
    total = len(products)
    return {
        "schema_version": SCHEMA_VERSION,
        "products": counts,
        "totals": {"facts": sum(c["facts"] for c in counts.values()), "fact_types": len(all_fields),
                   "condition_keys": len(condition_keys), "rule_scopes": dict(sorted(scopes.items()))},
        "common_to_all": [f for f, slugs in presence.items() if len(slugs) == total],
        "shared_by_some": {f: slugs for f, slugs in presence.items() if 1 < len(slugs) < total},
        "product_specific": {f: slugs[0] for f, slugs in presence.items() if len(slugs) == 1},
        "by_group": {"groups": group_names, "presence": by_group},
        "conditional_fields": conditional,
        "condition_keys": dict(sorted(condition_keys.items())),
        "field_profiles": {f: {"shape": FIELD_PROFILE[f][0], "use": FIELD_PROFILE[f][1]} for f in all_fields},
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
    products, groups = {}, {}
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
        groups[slug] = product.get("subcategory") or product.get("category") or "unclassified"
        _write(args.output / f"{slug}.json", result)
        print(f"{slug}: {len(result['facts'])} facts, {len(result['warnings'])} warnings")
    _write(args.output / "summary.json", summarise(products, groups))
    print(f"AI normalisation: {normalizer.name} (no live AI calls). Output: {args.output}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
