"""Policy provisions extraction profile (#34): a product's policy_provisions PDFs → contractual fact proposals.

    python -m scripts.product_ingestion.facts.policy_provisions --product manulife-supreme-vhis-flexi-plan \
        [--manifest data/import/manulife/manifest.json] [--input data/import/manulife] \
        [--brochure-facts data/staging/product-facts] [--output data/staging/policy-facts]

Writes <slug>.json (policy facts) and <slug>-comparison.json (against the product's brochure facts). Local only:
no database, no network, no AI. Nothing is approved, superseded or written anywhere else.

A product may have one policy provisions document per plan and deductible (manifest document scope). Each fact
is read from every document, then merged at the scope its rule declares (policy_rules.py), and only if the loaded
documents agree:
  product  identical in every loaded document           → no plan or deductible condition
  plan     identical in every loaded document of a plan → plan_option condition (the printed label)
           and, for rows identical in every plan option of the product, no plan condition at all
  variant  per document                                 → plan_option + deductible_amount + deductible_currency
A declaration the documents contradict falls back to variant scope and is reported, never resolved silently.

source_authority comes from the evidence documents' type (vocabulary.DOCUMENT_AUTHORITY), never from wording:
every evidence document here is policy_provisions, so every fact is contractual.
"""
import argparse
import hashlib
import json
import sys
from pathlib import Path

from scripts.product_ingestion.facts import policy_rules
from scripts.product_ingestion.facts.model import CONFIDENCE, FactError, compact, fact, validate_fact
from scripts.product_ingestion.facts.pages import load_pages
from scripts.product_ingestion.facts.vocabulary import strongest_authority
from scripts.product_ingestion.manulife import plan_options
from scripts.product_ingestion.manulife.manifest import load_manifest
from scripts.product_ingestion.manulife.write_catalog import derive_slug

SCHEMA_VERSION = 1
DOCUMENT_TYPE = "policy_provisions"
MIN_TEXT_CHARS = 20
DEFAULT_MANIFEST = Path("data/import/manulife/manifest.json")
DEFAULT_INPUT = Path("data/import/manulife")
DEFAULT_BROCHURE_FACTS = Path("data/staging/product-facts")
DEFAULT_OUTPUT = Path("data/staging/policy-facts")
DEFAULT_CLASSIFICATIONS = Path("data/catalog/policy-classifications")
NOTICE = ("Policy provisions fact proposals for human review (#34). Each fact quotes its evidence from the cited "
          "page of each policy provisions document. Nothing is approved, superseded or written to a database.")


def _dumps(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True)


def scope_conditions(document_scope, slug):
    """Manifest document scope → fact conditions, in the documents' own wording for the plan."""
    conditions = {}
    if document_scope.get("plan_option"):
        label = plan_options.label_for(slug, document_scope["plan_option"])
        if label is None:
            raise ValueError(f"no recorded label for plan option {document_scope['plan_option']!r} of {slug}")
        conditions["plan_option"] = label
    if document_scope.get("deductible"):
        conditions["deductible_amount"] = document_scope["deductible"]["amount"]
        conditions["deductible_currency"] = document_scope["deductible"]["currency"]
    return conditions


def _conditions_for(item, scope, dims):
    conditions = dict(item["conditions"])
    if scope in (policy_rules.PLAN, policy_rules.VARIANT) and "plan_option" in dims:
        conditions["plan_option"] = dims["plan_option"]
    if scope == policy_rules.VARIANT:
        conditions.update({key: dims[key] for key in ("deductible_amount", "deductible_currency") if key in dims})
    return conditions


def read_document(document, pages, *, slug, product_name_zh):
    """One policy provisions document → (validated facts with their declared scope, warnings)."""
    text = policy_rules.PolicyText(pages)
    dims = scope_conditions(document.get("scope") or {}, slug)
    candidates = [item for rule in policy_rules.PRODUCT_RULES for item in rule(text)]
    warnings = []
    if dims.get("plan_option"):
        more, schedule_warnings = policy_rules.schedule(text, pages, product_name_zh, dims["plan_option"])
        candidates += more
        warnings += schedule_warnings
    sources = {page.number: page.sources for page in pages}
    accepted = []
    for item in candidates:
        built = fact(item["field"], item["value"], page=item["page"], evidence=item["evidence"],
                     filename=document["filename"], confidence=item["confidence"],
                     conditions=_conditions_for(item, item["scope"], dims), section=item["section"], notes=item["notes"])
        try:
            validate_fact(built, sources)
            for fragment in item["fragments"]:
                if not any(compact(fragment["evidence"]) in compact(t) for t in sources.get(fragment["page"], [])):
                    raise FactError(f"{item['field']}: fragment not found verbatim on page {fragment['page']}")
        except FactError as error:
            warnings.append(f"rejected: {error}")
            continue
        built["rule_scope"] = policy_rules.RULE_SCOPE
        accepted.append({"fact": built, "scope": item["scope"], "fragments": item["fragments"],
                         "generalise_over_plans": item["generalise_over_plans"]})
    return accepted, warnings


def _evidence(entry, document, sha256):
    fact_item = entry["fact"]
    base = {"filename": document["filename"], "source_url": document["source_url"], "sha256": sha256,
            "document_type": document["document_type"], "document_scope": document.get("scope"),
            "section": fact_item["source"]["section"]}
    rows = [{**base, "page": fact_item["source"]["page"], "evidence": fact_item["evidence"], "role": "primary"}]
    rows += [{**base, "page": fragment["page"], "evidence": fragment["evidence"], "role": "supporting"}
             for fragment in entry["fragments"]]
    return rows


def merge(per_document, slug):
    """per_document: [(document, sha256, accepted entries)]. Returns (facts, scope_report)."""
    documents = [document for document, _sha, _entries in per_document]
    plan_of = {document["filename"]: plan_options.label_for(slug, (document.get("scope") or {}).get("plan_option"))
               for document in documents}
    all_plans = set(plan_options.PLAN_OPTION_LABELS.get(slug, {}).values())
    loaded_plans = {plan for plan in plan_of.values() if plan}
    groups = {}  # (field, conditions, value) → merged fact
    report = {"demoted_to_variant": [], "generalised_over_plans": []}

    def add(key_conditions, entry, document, sha256, scope):
        item = entry["fact"]
        key = (item["field"], _dumps(key_conditions), _dumps(item["value"]))
        merged = groups.setdefault(key, {"field": item["field"], "category": item["category"], "value": item["value"],
                                         "conditions": key_conditions, "scope": scope, "confidence": item["confidence"],
                                         "notes": item["notes"], "evidence": [], "documents": []})
        if CONFIDENCE.index(item["confidence"]) > CONFIDENCE.index(merged["confidence"]):
            merged["confidence"] = item["confidence"]  # the weakest reading wins
        merged["evidence"] += _evidence(entry, document, sha256)
        merged["documents"].append(document["filename"])

    # Declared scope, checked: every document the scope covers must state the same value.
    slots = {}
    for document, sha256, entries in per_document:
        for entry in entries:
            item = entry["fact"]
            slot = (item["field"], _dumps(item["conditions"]), entry["scope"])
            slots.setdefault(slot, []).append((document, sha256, entry))
    for (field, conditions, scope), hits in sorted(slots.items()):
        expected = (documents if scope == policy_rules.PRODUCT else
                    [d for d in documents if plan_of[d["filename"]] == json.loads(conditions).get("plan_option")]
                    if scope == policy_rules.PLAN else [hits[0][0]])
        values = {_dumps(entry["fact"]["value"]) for _d, _s, entry in hits}
        covered = {document["filename"] for document, _s, _e in hits}
        consistent = len(values) == 1 and covered == {d["filename"] for d in expected}
        for document, sha256, entry in hits:
            key_conditions = entry["fact"]["conditions"]
            effective = scope
            if not consistent and scope != policy_rules.VARIANT:
                effective = policy_rules.VARIANT
                key_conditions = {**key_conditions, **scope_conditions(document.get("scope") or {}, slug)}
            add(key_conditions, entry, document, sha256, effective)
        if not consistent and scope != policy_rules.VARIANT:
            report["demoted_to_variant"].append({"field": field, "conditions": json.loads(conditions), "declared": scope,
                                                 "values": len(values), "documents": sorted(covered)})

    # Plan rows identical in every plan option of the product (all of them loaded) need no plan condition.
    facts = list(groups.values())
    if all_plans and loaded_plans == all_plans:
        flagged = set()
        for document, _sha, entries in per_document:
            flagged |= {(entry["fact"]["field"], _dumps({k: v for k, v in entry["fact"]["conditions"].items()
                                                         if k != "plan_option"}))
                        for entry in entries if entry["generalise_over_plans"]}
        by_slot = {}
        for item in facts:
            if item["scope"] != policy_rules.PLAN:
                continue
            rest = {k: v for k, v in item["conditions"].items() if k != "plan_option"}
            if (item["field"], _dumps(rest)) in flagged:
                by_slot.setdefault((item["field"], _dumps(rest)), []).append(item)
        for (field, rest), items in by_slot.items():
            plans = {item["conditions"].get("plan_option") for item in items}
            if plans == all_plans and len({_dumps(item["value"]) for item in items}) == 1:
                merged = {**items[0], "conditions": json.loads(rest), "scope": policy_rules.PRODUCT,
                          "evidence": [row for item in items for row in item["evidence"]],
                          "documents": [name for item in items for name in item["documents"]],
                          "confidence": max((item["confidence"] for item in items), key=CONFIDENCE.index)}
                facts = [item for item in facts if item not in items] + [merged]
                report["generalised_over_plans"].append({"field": field, "conditions": json.loads(rest)})

    for item in facts:
        document_types = sorted({row["document_type"] for row in item["evidence"]})
        item.update(source_authority=strongest_authority(document_types), evidence_document_types=document_types,
                    review_status="needs_review", extraction_method="deterministic", rule_scope=policy_rules.RULE_SCOPE)
        item["documents"] = sorted(set(item["documents"]))
    facts.sort(key=lambda item: (item["field"], _dumps(item["conditions"]), _dumps(item["value"])))
    return facts, report


def sha256_of(path):
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for block in iter(lambda: handle.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def extract_policy_facts(product, input_dir):
    """Manifest product → the policy facts document. Only its policy_provisions documents are read."""
    slug, _ = derive_slug(product)
    documents = [d for d in product["documents"] if d["document_type"] == DOCUMENT_TYPE]
    per_document, warnings = [], []
    for document in documents:
        path = Path(input_dir) / document["filename"]
        try:
            pages = load_pages(path)
        except (ValueError, OSError) as error:
            warnings.append(f"{document['filename']}: pdf not read: {error}")
            continue
        entries, document_warnings = read_document(document, pages, slug=slug,
                                                   product_name_zh=product.get("product_name_zh_hk"))
        warnings += [f"{document['filename']}: {warning}" for warning in document_warnings]
        # A page with only its number (a few characters) is drawn as images: nothing on it was read.
        empty = [page.number for page in pages if len(compact(page.text)) < MIN_TEXT_CHARS]
        if empty:
            warnings.append(f"{document['filename']}: no text layer on pages {empty} (not read; no OCR)")
        per_document.append((document, sha256_of(path), entries))
    facts, scope_report = merge(per_document, slug)
    return {"schema_version": SCHEMA_VERSION, "notice": NOTICE, "review_status": "needs_review",
            "product": {"slug": slug, "name_zh_hk": product.get("product_name_zh_hk"),
                        "name_en_hk": product.get("product_name_en_hk")},
            "documents": [{"filename": d["filename"], "source_url": d["source_url"], "sha256": sha,
                           "document_type": d["document_type"], "language": d.get("language"), "scope": d.get("scope"),
                           "facts_read": len(entries)} for d, sha, entries in per_document],
            "facts": facts, "scope_report": scope_report, "warnings": warnings}


def _write(path, value):
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n", encoding="utf-8", newline="\n")


def main(argv=None):
    from scripts.product_ingestion.facts import policy_compare

    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--product", required=True, help="product slug")
    parser.add_argument("--manifest", type=Path, default=DEFAULT_MANIFEST)
    parser.add_argument("--input", type=Path, default=DEFAULT_INPUT)
    parser.add_argument("--brochure-facts", type=Path, default=DEFAULT_BROCHURE_FACTS)
    parser.add_argument("--output", type=Path, default=DEFAULT_OUTPUT)
    parser.add_argument("--classifications", type=Path,
                        help=f"human classifications (default {DEFAULT_CLASSIFICATIONS}/<product>.json when it exists)")
    args = parser.parse_args(argv)
    manifest = load_manifest(args.manifest)
    if not manifest.ok:
        print("invalid manifest:\n" + "\n".join(manifest.errors), file=sys.stderr)
        return 2
    product = next((p for p in manifest.manifest["products"] if derive_slug(p)[0] == args.product), None)
    if product is None:
        print(f"product {args.product!r} is not in the manifest", file=sys.stderr)
        return 2
    if not any(d["document_type"] == DOCUMENT_TYPE for d in product["documents"]):
        print(f"{args.product} has no policy_provisions document in the manifest", file=sys.stderr)
        return 2
    result = extract_policy_facts(product, args.input)
    brochure = json.loads((args.brochure_facts / f"{args.product}.json").read_text(encoding="utf-8"))
    path = args.classifications or DEFAULT_CLASSIFICATIONS / f"{args.product}.json"
    decisions = json.loads(path.read_text(encoding="utf-8")) if path.exists() else None
    try:
        comparison = policy_compare.compare(result, brochure, policy_compare.load_classifications(decisions, args.product))
    except ValueError as error:
        print(f"human classifications refused: {error}", file=sys.stderr)
        return 2
    args.output.mkdir(parents=True, exist_ok=True)
    _write(args.output / f"{args.product}.json", result)
    _write(args.output / f"{args.product}-comparison.json", comparison)
    print(f"{args.product}: {len(result['documents'])} policy documents, {len(result['facts'])} facts, "
          f"{len(result['warnings'])} warnings")
    print("classification: " + ", ".join(f"{k} {v}" for k, v in comparison["counts"].items()))
    print(f"human classifications ({path if decisions else 'none'}): {comparison['human_classifications']}")
    print(f"Output: {args.output} (local only; nothing approved, superseded or written to a database)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
