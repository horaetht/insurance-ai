"""Draft facts for brochure-feature dependencies (#85). Local only: writes a JSON file, never the database.

    python -m scripts.product_ingestion.facts.feature_drafts \
        [--manifest data/import/manulife/manifest.json] [--import-dir data/import/manulife] \
        [--catalog-batch data/staging/manulife-import/catalog-batch.json] \
        [--existing data/staging/product-facts/db-records.json] [--output data/staging/feature-verify/drafts.json]

The client screen shows some features only with a condition the extraction did not capture (web/src/domain/
productIntro.ts). Each draft below is that condition, read from one footnote or sentence of the official brochure:

  Bright Care PRO   premium_guarantee / exception      note 1: the guarantee covers the basic premium during the premium
                                                          term; premiums and cash values from a higher nominal amount
                                                          (including inflation protection) are not guaranteed
                    inflation_protection_option / terms note 17: elect at application only; an extra premium on every
                                                          exercise, set by age and premium rate then (rates may change)
  ManuTerm          conversion_options / terms         note 3: the new policy's death benefit is capped at this plan's
                                                          on the conversion date; its terms are set on that date
                    premium_adjustment / basis         note 2 and p.2: adjusted by attained age and current premium
                                                          rates; level for 10 policy years after each adjustment

Records follow db_records.transform exactly (deterministic id, aspect taken out of the conditions, evidence with the
document's natural key and SHA-256, needs_review). The evidence text is the sentence as found on the visible page of
the cited page (verify.Library.flow_text); a draft whose sentence is not found, or found more than once, is refused.
Drafts are listed once per complete fact id, and never when the same id already exists in the staged records.
"""
import argparse
import json
import re
import sys
from pathlib import Path

from scripts.product_ingestion.facts.db_records import fact_id
from scripts.product_ingestion.facts.model import FIELD_CATEGORY
from scripts.product_ingestion.facts.vocabulary import build_vocabulary, normalise_conditions, strongest_authority

DRAFTS = [
    {
        "product_slug": "manulife-bright-care-pro", "filename": "manulife-bright-care-pro.pdf",
        "field": "premium_guarantee", "aspect": "exception", "conditions": {},
        "value": {"premium_guaranteed_during": "premium_payment_term", "not_guaranteed_when": "nominal_amount_increase",
                  "not_guaranteed_items": ["premium", "guaranteed_cash_value"], "includes_inflation_protection_option": True},
        "evidence": [(18, "註1", r"我們於保單簽發時所定之基本計劃名義金額所釐定的基本計劃保費在保費繳付期內將保證不變；惟因基本計劃名義金額增加（包括因行使通脹加保權益而增加基本計劃名義金額）而產生的保費及保證現金價值均並非保證不變")],
    },
    {
        "product_slug": "manulife-bright-care-pro", "filename": "manulife-bright-care-pro.pdf",
        "field": "inflation_protection_option", "aspect": "terms", "conditions": {},
        "value": {"election": "at_application_only", "extra_premium_each_exercise": True,
                  "extra_premium_basis": "age_and_premium_rate_at_exercise", "premium_rates_may_change": True},
        "evidence": [(19, "註17", r"如要附加通脹加保權益，您必須於申請此計劃時提出。否則，您於其後不可重新加入此項權益。"),
                     (19, "註17", r"於每次行使通脹加保權益後，均需要於保費繳付期內支付額外保費。該額外保費將根據受保人行使通脹加保權益時的年齡及保費率而定（保費率或會不時更改）。")],
    },
    {
        "product_slug": "manuterm", "filename": "manu-term.pdf",
        "field": "conversion_options", "aspect": "terms", "conditions": {},
        "value": {"new_policy_death_benefit_max": "converted_plan_death_benefit_on_conversion_date", "new_policy_terms_set_on_conversion_date": True},
        "evidence": [(3, "註3", r"新保單之身故賠償額不會高於本計劃於保單轉換日之身故賠償額。我們會於保單轉換日釐定適用之新保單及其條款及細則。")],
    },
    {
        "product_slug": "manuterm", "filename": "manu-term.pdf",
        "field": "premium_adjustment", "aspect": "basis", "conditions": {},
        "value": {"basis": "attained_age_and_current_premium_rates", "level_years_after_each_adjustment": 10},
        "evidence": [(3, "註2", r"保費將按受保人當時已達年齡及當時適用之保費率調整"),
                     (2, "首10年或20年保費不變", r"您的保費於每次調整後的10個保單年度內維持不變")],
    },
]


def build(library, batch, existing_ids):
    """(records, problems). Nothing is written when a draft cannot be confirmed on its page."""
    vocabulary = build_vocabulary()
    shapes = {item["fact_type"]: item["default_value_shape"] for item in vocabulary["fact_types"]}
    products = {p["slug"]: p for p in batch["products"]}
    records, problems, seen = [], [], set()
    for draft in DRAFTS:
        product = products[draft["product_slug"]]
        document = next(d for d in product["documents"] if d["document_type"] == "product_brochure")
        if library.sha(draft["filename"]) != document["sha256"]:
            problems.append({"draft": draft["field"], "reason": "local PDF SHA-256 differs from the catalog batch"})
            continue
        evidence = []
        for page, section, pattern in draft["evidence"]:
            matches = re.findall(pattern, library.flow_text(draft["filename"], page))
            if len(matches) != 1:
                problems.append({"draft": draft["field"], "reason": f"sentence found {len(matches)} times on p.{page}"})
                break
            evidence.append({"document": {"product_slug": draft["product_slug"], "source_url": document["source_url"], "sha256": document["sha256"]},
                             "page_number": page, "source_section": section, "evidence_text": re.search(pattern, library.flow_text(draft["filename"], page)).group(0),
                             "extraction_metadata": {"source_filename": draft["filename"], "extraction_method": "deterministic",
                                                     "role": "primary" if not evidence else "supporting", "draft": "#85"}})
        else:
            item = {"field": draft["field"], "conditions": {**draft["conditions"], "aspect": draft["aspect"]}, "value": draft["value"]}
            identity = fact_id(draft["product_slug"], product["version_label"], item)
            conditions, aspect, _ = normalise_conditions(item["conditions"])
            if identity in seen or identity in existing_ids:
                problems.append({"draft": draft["field"], "reason": f"fact id {identity} already present"})
                continue
            seen.add(identity)
            records.append({
                "id": identity, "product_slug": draft["product_slug"], "version_label": product["version_label"],
                "fact_type": draft["field"], "category": FIELD_CATEGORY[draft["field"]], "fact_aspect": aspect,
                "value_jsonb": draft["value"], "conditions_jsonb": conditions, "value_shape": shapes[draft["field"]],
                "confidence": "high", "review_status": "needs_review", "extraction_method": "deterministic",
                "rule_scope": "feature_dependency_v1", "notes": "draft (#85): not written to any database",
                "source_authority": strongest_authority(["product_brochure"]), "evidence": evidence,
            })
    return records, problems


def main(argv=None):
    from scripts.product_ingestion.verify.verify import Library

    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--manifest", type=Path, default=Path("data/import/manulife/manifest.json"))
    parser.add_argument("--import-dir", type=Path, default=Path("data/import/manulife"))
    parser.add_argument("--catalog-batch", type=Path, default=Path("data/staging/manulife-import/catalog-batch.json"))
    parser.add_argument("--existing", type=Path, default=Path("data/staging/product-facts/db-records.json"))
    parser.add_argument("--output", type=Path, default=Path("data/staging/feature-verify/drafts.json"))
    args = parser.parse_args(argv)
    library = Library(json.loads(args.manifest.read_text(encoding="utf-8")), args.import_dir)
    try:
        existing = {r["id"] for r in json.loads(args.existing.read_text(encoding="utf-8"))["facts"]} if args.existing.exists() else set()
        records, problems = build(library, json.loads(args.catalog_batch.read_text(encoding="utf-8")), existing)
    finally:
        library.close()
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps({"schema_version": 1, "review_status": "needs_review",
                                       "notice": "Local drafts (#85). Nothing here is approved, verified or written to a database.",
                                       "facts": records, "report": {"drafts": len(records), "problems": problems}},
                                      ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"{len(records)} draft fact(s), {len(problems)} problem(s) → {args.output}")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
