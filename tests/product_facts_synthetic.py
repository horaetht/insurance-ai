"""Synthetic Product Facts for the schema tests (#31). Invented products and wording, shaped like the eight
cases the schema must carry without flattening (entry-age matrix, VHIS plan matrices, multiple-claim aspects,
currency × term × frequency matrix, annuity income, a conflict, multi-page evidence, a formula).

    python -m tests.product_facts_synthetic --write    # regenerate tests/fixtures/product-facts/*.json

The fixture is what scripts/product_ingestion/facts/db_records.py produces from these documents, so the
database tests (web/db/productFacts*.test.ts) and the Python transformer share one contract.
"""
import argparse
import copy
import json
import sys
from pathlib import Path

from scripts.product_ingestion.facts.db_records import transform
from scripts.product_ingestion.manulife.manifest import load_manifest

FIXTURES = Path("tests/fixtures")
OUTPUT = FIXTURES / "product-facts" / "db-records.json"
WRITER_OUTPUT = FIXTURES / "product-facts" / "writer-batch.json"
CATEGORY = {"entry_age": "eligibility", "premium_payment_term": "premium", "death_benefit": "coverage",
            "annual_benefit_limit": "health_benefits", "deductible_options": "health_benefits",
            "benefit_item_limit": "health_benefits", "multiple_claims": "illness_claims",
            "covered_condition_count": "illness_claims", "minimum_premium": "premium", "income_start": "income",
            "income_frequency": "income", "income_guarantee": "income", "non_guaranteed_income_option": "income",
            "key_exclusions": "risks_conditions", "waiting_period": "risks_conditions", "grace_period": "risks_conditions"}


def fact(field, value, conditions=None, page=1, evidence="合成證據", confidence="high", rule_scope="generic", **extra):
    item = {"field": field, "category": CATEGORY[field], "value": value, "conditions": conditions or {},
            "source": {"filename": extra.pop("filename", "synthetic-protector.pdf"), "page": page, "section": None},
            "evidence": evidence, "extraction_method": "deterministic", "confidence": confidence,
            "review_status": "needs_review", "notes": extra.pop("notes", None), "rule_scope": rule_scope}
    item.update(extra)
    return item


def _years(n):
    return {"value": n, "unit": "years"}


PROTECTOR = [
    # 1. entry age by issue region × premium term (never one widened range)
    *[fact("entry_age", {"min": {"value": 15, "unit": "days"}, "max": _years(high)},
           {"issue_region": region, "premium_payment_term": term}, page=3, evidence=f"{region}{term}投保年齡15日-{high}歲",
           rule_scope="pilot_v1")
      for region, term, high in (("HK", "5_years", 70), ("HK", "25_years", 65), ("MO", "5_years", 60),
                                 ("MO", "25_years", 50))],
    # 2. VHIS-style plan matrices: annual limit, deductible options, benefit item × plan
    *[fact("annual_benefit_limit", {"amount": amount, "currency": "HKD", "per": "policy_year"}, {"plan_option": plan},
           page=4, evidence=f"{plan}計劃：每保單年度{amount:,}港元", rule_scope="category")
      for plan, amount in (("甲", 1000000), ("乙", 3000000))],
    *[fact("deductible_options", {"options": [{"amount": a, "currency": "HKD"} for a in amounts], "per": "policy_year"},
           {"plan_option": plan}, page=4, evidence=f"{plan}計劃：自付費", rule_scope="category")
      for plan, amounts in (("甲", (0, 10000)), ("乙", (0, 20000, 40000)))],
    fact("benefit_item_limit", {"amount": 500, "currency": "HKD", "per_zh": "每連續24小時"},
         {"plan_option": "乙", "benefit_item": "示例現金保障"}, page=5, evidence="(iv)示例現金保障每連續24小時500港元",
         confidence="medium", rule_scope="category"),
    fact("benefit_item_limit", {"not_applicable": True}, {"plan_option": "甲", "benefit_item": "示例現金保障"}, page=5,
         evidence="(iv)示例現金保障不適用", confidence="medium", rule_scope="category"),
    # 3. multiple-claim aspects and "up to"
    fact("multiple_claims", {"total_up_to": {"percent": 300, "of": "nominal_amount"}}, {"aspect": "total"}, page=6,
         evidence="保障高達名義金額的300%", confidence="medium", rule_scope="category"),
    fact("multiple_claims", {"percent_of_nominal_each": 100, "until_insured_age": 85}, {"aspect": "per_claim"}, page=6,
         evidence="每次為名義金額的100%", rule_scope="category"),
    fact("covered_condition_count", {"up_to": 88}, page=2, evidence="涵蓋多達88種危疾及疾病", rule_scope="category"),
    # 6. conflicting premium-term descriptions: both kept
    fact("premium_payment_term", {"options": ["10_years", "20_years"]}, page=2, evidence="選擇10年或20年的保費繳付期",
         rule_scope="pilot_v1"),
    fact("premium_payment_term", {"to_age": 75}, page=3, evidence="保費繳付期至75歲", confidence="low",
         rule_scope="pilot_v1", notes="decoded table; column binding by order"),
    # 7. one fact stated on several pages, twice on its first page
    fact("grace_period", {"value": 31, "unit": "days"}, page=7, evidence="31天寬限期", rule_scope="pilot_v1",
         also_on_pages=[8, 9], also_found=[{"page": 7, "section": None, "evidence": "寬限期：31天"},
                                           {"page": 8, "section": None, "evidence": "您可獲31天寬限期"},
                                           {"page": 9, "section": "重要事項", "evidence": "寬限期為31天"}]),
    # 8. structured formula
    fact("death_benefit", {"higher_of": ["guaranteed_cash_value",
                                         {"percent": 105, "of": "single_premium_paid",
                                          "less": ["guaranteed_monthly_income_paid"]}],
                           "plus": ["terminal_bonus", "accumulated_amounts_with_interest"]},
         page=8, evidence="並加上以下之較高者", rule_scope="generic"),
    fact("death_benefit", {"components_zh": ["100%名義金額", "任何終期紅利"], "operators": "not_in_text_layer"},
         {"source_table": "plan_summary"}, page=3, evidence="100%名義金額任何終期紅利", confidence="medium",
         rule_scope="pilot_v1"),
]
SAVER = [
    # 4. currency × premium term × frequency; a single premium has no frequency
    fact("minimum_premium", {"options": [{"amount": 3500, "currency": "USD"}, {"amount": 30000, "currency": "HKD"},
                                         {"amount": 25000, "currency": "CNY"}]},
         {"premium_payment_term": "3_years", "payment_frequency": "annual"}, page=2, evidence="每年3,500美元／30,000港元",
         confidence="medium", rule_scope="layout", filename="synthetic-saver.pdf"),
    fact("minimum_premium", {"options": [{"amount": 315, "currency": "USD"}, {"amount": 2700, "currency": "HKD"}]},
         {"premium_payment_term": "3_years", "payment_frequency": "monthly"}, page=2, evidence="每月315美元／2,700港元",
         confidence="medium", rule_scope="layout", filename="synthetic-saver.pdf"),
    fact("minimum_premium", {"options": [{"amount": 6500, "currency": "USD"}]}, {"premium_payment_term": "single"},
         page=2, evidence="6,500美元（整付保費）", confidence="medium", rule_scope="layout", filename="synthetic-saver.pdf",
         notes="printed in the 每年 row, frequency not applicable"),
    # 5. annuity timing and monthly vs annual income, guaranteed vs not
    fact("income_start", {"from_policy_monthiversary": 1}, page=3, evidence="於第1個保單月結日起", rule_scope="category",
         filename="synthetic-saver.pdf"),
    fact("income_frequency", {"value": "monthly"}, page=3, evidence="保證每月入息", rule_scope="category",
         filename="synthetic-saver.pdf"),
    fact("income_guarantee", {"guaranteed": True, "level": "fixed", "while": "insured_alive"}, page=3,
         evidence="這份入息將保證不變", rule_scope="category", filename="synthetic-saver.pdf"),
    fact("non_guaranteed_income_option", {"frequency_options": ["monthly", "annual"], "guaranteed": False}, page=4,
         evidence="非保證入息按月或按年派發", rule_scope="category", filename="synthetic-saver.pdf"),
    # applies_to clean-up: a Chinese sub-benefit label and a person role
    fact("key_exclusions", {"items_zh": ["甲項", "乙項"], "count": 2}, {"applies_to": "示例預支保障"}, page=5,
         evidence="下列情況下將不符合示例預支保障資格", confidence="medium", filename="synthetic-saver.pdf"),
    fact("waiting_period", {"value": 2, "unit": "years"}, {"applies_to": "policyholder"}, page=5,
         evidence="保單持有人之緩接期", filename="synthetic-saver.pdf"),
    fact("waiting_period", {"value": 90, "unit": "days"}, {"applies_to": "specified_illness_benefit"}, page=5,
         evidence="緩接期是指…起計90天內", filename="synthetic-saver.pdf"),
]


def documents():
    def doc(slug, filename, version, facts):
        # fresh copies: callers (tests) may mutate what they get
        return {"product": {"slug": slug, "filename": filename, "document_version": version},
                "facts": copy.deepcopy(facts)}
    return {"synthetic-protector": doc("synthetic-protector", "synthetic-protector.pdf", "MKTPP901C (02/2026)", PROTECTOR),
            "synthetic-saver": doc("synthetic-saver", "synthetic-saver.pdf", "MKTPP902C (03/2026)", SAVER)}


def records():
    manifest = load_manifest(FIXTURES / "catalog" / "manifest.json")
    batch = json.loads((FIXTURES / "catalog" / "batch.json").read_text(encoding="utf-8"))
    result = transform(documents(), manifest, batch)
    result.pop("vocabulary")  # the database tests load the committed vocabulary seed file itself
    return result


# ---------------------------------------------------------------------------------------------------
# Policy provisions facts (#34.3): two invented policy documents of synthetic-protector (plan 甲 / 乙), staged as
# scripts/product_ingestion/facts/policy_provisions.py writes them, with their comparison classes.
POLICY_SLUG = "synthetic-protector"
POLICY_URL = "https://www.manulife.com.hk/content/dam/insurance/hk/zh-hk/documents/products/health/synthetic-protector-{}.pdf"
POLICY_DOCUMENTS = [{"document_type": "policy_provisions", "title": None, "language": "zh-HK",
                     "source_url": POLICY_URL.format(plan), "sha256": letter * 64}
                    for plan, letter in (("a-0-ded", "a"), ("b-0-ded", "b"))]
POLICY_WRITER_OUTPUT = FIXTURES / "product-facts" / "policy-writer-batch.json"


def policy_batch():
    """The synthetic catalog batch with the two policy documents beside synthetic-protector's brochure."""
    batch = json.loads((FIXTURES / "catalog" / "batch.json").read_text(encoding="utf-8"))
    next(p for p in batch["products"] if p["slug"] == POLICY_SLUG)["documents"].extend(copy.deepcopy(POLICY_DOCUMENTS))
    return batch


def _policy_fact(field, value, conditions, label, pages, scope="product", evidence="合成條款"):
    item = {"field": field, "category": CATEGORY.get(field, "risks_conditions"), "value": value, "conditions": conditions,
            "scope": scope, "confidence": "high", "notes": None, "review_status": "needs_review",
            "extraction_method": "deterministic", "rule_scope": "category", "source_authority": "contractual",
            "evidence_document_types": ["policy_provisions"],
            "evidence": [{"filename": document["source_url"].rsplit("/", 1)[-1], "source_url": document["source_url"],
                          "sha256": document["sha256"], "document_type": "policy_provisions",
                          "document_scope": {"plan_option": plan}, "section": "合成條文", "page": page,
                          "evidence": f"{evidence}（{plan}）", "role": "primary"}
                         for (document, plan), page in zip(zip(POLICY_DOCUMENTS, ("a", "b")), pages)]}
    return item, label


POLICY_FACTS = [
    # REFINES the brochure's 31-day grace period (adds the starting point)
    _policy_fact("grace_period", {"value": 31, "unit": "days", "from": "premium_due_date"}, {}, "REFINES", (10, 10)),
    # NEW_CONTRACTUAL_ONLY
    _policy_fact("claim_conditions", {"value": 90, "unit": "days", "from": "discharge_or_completion_of_medical_service"},
                 {"aspect": "submission_deadline"}, "NEW_CONTRACTUAL_ONLY", (13, 13)),
    # CONFIRMS the brochure's plan 甲 annual limit: must use the confirmation RPC
    _policy_fact("annual_benefit_limit", {"amount": 1000000, "currency": "HKD", "per": "policy_year"},
                 {"plan_option": "甲"}, "CONFIRMS", (54,), scope="plan"),
    # UNMATCHED: waits for a person
    _policy_fact("geographical_coverage", {"region_zh": "亞洲"}, {"plan_option": "甲", "treatment": "non_emergency"},
                 "UNMATCHED", (52,), scope="plan"),
    # CONFLICTS (synthetic only): imported as a separate fact like REFINES
    _policy_fact("waiting_period", {"value": 1, "unit": "years"}, {"applies_to": "policyholder"}, "CONFLICTS", (20, 20)),
]


def policy_document():
    return {"schema_version": 1, "review_status": "needs_review", "product": {"slug": POLICY_SLUG},
            "facts": [copy.deepcopy(item) for item, _ in POLICY_FACTS]}


def policy_comparison():
    return {"schema_version": 1, "product": POLICY_SLUG,
            "rows": [{"class": label, "field": item["field"], "conditions": item["conditions"],
                      "policy_value": item["value"]} for item, label in POLICY_FACTS]}


def policy_records(selected=None):
    from scripts.product_ingestion.facts.db_records import transform_policy
    return transform_policy(policy_document(), policy_comparison(), policy_batch(), selected)


def policy_fact_ids():
    """label → fact id of the synthetic policy facts."""
    from scripts.product_ingestion.facts.db_records import policy_fact_id
    version = next(p for p in policy_batch()["products"] if p["slug"] == POLICY_SLUG)["version_label"]
    return {label: policy_fact_id(POLICY_SLUG, version, item) for item, label in POLICY_FACTS}


def render_policy_writer_batch():
    """The catalog batch (with policy documents) and the writer payload for the REFINES + NEW_CONTRACTUAL_ONLY facts."""
    from scripts.product_ingestion.facts.write_facts import build_payload
    ids = policy_fact_ids()
    records, problems = policy_records([ids["REFINES"], ids["NEW_CONTRACTUAL_ONLY"]])
    assert not problems, problems
    return json.dumps({"catalog_batch": policy_batch(), "payload": build_payload(records)}, ensure_ascii=False,
                      indent=2) + "\n"


def render():
    return json.dumps(records(), ensure_ascii=False, indent=2) + "\n"


def render_writer_batch():
    """The RPC batch the facts writer sends (write_facts.build_payload over the same records)."""
    from scripts.product_ingestion.facts.write_facts import build_payload
    return json.dumps(build_payload(records()), ensure_ascii=False, indent=2) + "\n"


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--write", action="store_true")
    args = parser.parse_args(argv)
    outputs = ((OUTPUT, render()), (WRITER_OUTPUT, render_writer_batch()),
               (POLICY_WRITER_OUTPUT, render_policy_writer_batch()))
    if args.write:
        OUTPUT.parent.mkdir(parents=True, exist_ok=True)
        for path, text in outputs:
            path.write_text(text, encoding="utf-8", newline="\n")
            print(f"wrote {path}")
        return 0
    return 0 if all(path.exists() and path.read_text(encoding="utf-8") == text for path, text in outputs) else 1


if __name__ == "__main__":
    sys.exit(main())
