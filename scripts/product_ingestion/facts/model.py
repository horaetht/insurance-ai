"""Fact model, validation, de-duplication and ordering (#28).

A fact is a dict:
  {"field", "category", "value", "conditions", "source": {"filename", "page", "section"},
   "evidence", "extraction_method", "confidence", "review_status", "notes"}

The central rule: a fact's evidence must appear verbatim (ignoring whitespace) in the text of the page it
cites. A fact that cannot point at its words in the PDF is not a fact, whoever produced it (rule or AI).
"""
import json
import re
import unicodedata

SCHEMA_VERSION = 1
CONFIDENCE = ("high", "medium", "low")
METHODS = ("deterministic", "ai", "hybrid")
REVIEW_STATUS = "needs_review"
MAX_EVIDENCE_CHARS = 160

# Field catalogue: the prototype's vocabulary, grouped as in the #28 brief. Unknown fields are rejected so a
# typo cannot silently create a new kind of fact.
# Fields added by the cross-category validation (#30) are appended, and the new groups (health_benefits,
# illness_claims, income) come last, so the ordering of earlier output is unchanged.
CATEGORIES = {
    "identity": ("product_type", "product_nature", "whole_life_or_term", "savings_component", "participating",
                 "universal_life_indicator", "plan_class", "plan_options"),
    "eligibility": ("entry_age", "age_basis", "issue_region", "smoker_relevance", "gender_relevance", "risk_classes"),
    "coverage": ("coverage_term", "death_benefit", "death_benefit_options", "death_benefit_payment_options",
                 "minimum_nominal_amount", "conversion_options", "nominal_amount_changes",
                 "maturity_benefit", "accidental_death_benefit", "additional_death_benefit", "congenital_condition_cover"),
    "premium": ("premium_payment_term", "level_premium_period", "premium_frequency", "policy_currency",
                "payment_currencies", "premium_guarantee", "flexible_premium", "premium_adjustment",
                "minimum_annual_premium", "maximum_premium",
                "minimum_premium", "premium_discount", "premium_holiday", "premium_waiver", "rider_availability",
                "underwriting"),
    "savings_value": ("guaranteed_cash_value", "non_guaranteed_bonus", "guaranteed_crediting_rate",
                      "crediting_rate_review", "withdrawals", "policy_loan", "target_asset_mix"),
    "fees": ("premium_charge", "insurance_charge", "nominal_amount_charge", "surrender_charge", "net_loan_cost"),
    "special_features": ("terminal_bonus_lock", "inflation_protection_option", "early_lapse_protection",
                         "change_of_insured", "automatic_premium_loan", "policy_reverse_mortgage_eligibility",
                         "coverage_beyond_age_100", "currency_conversion_option", "administrative_services"),
    "risks_conditions": ("grace_period", "suicide_clause_period", "cooling_off_period", "termination_conditions",
                         "key_exclusions", "liquidity_risk", "currency_risk", "credit_risk", "inflation_risk",
                         "early_surrender_risk", "waiting_period", "claim_conditions", "suitability_note"),
    "health_benefits": ("vhis_certification", "annual_benefit_limit", "lifetime_benefit_limit", "deductible_options",
                        "deductible_reduction_option", "ward_level", "geographical_coverage", "benefit_item_limit",
                        "coinsurance", "guaranteed_renewal", "benefit_limit_reset", "pre_existing_condition_cover",
                        "tax_deductible_premium"),
    "illness_claims": ("covered_condition_count", "claim_benefit", "aggregate_claim_limit", "multiple_claims",
                       "survival_period", "icu_benefit", "terminal_cancer_treatment_benefit"),
    "income": ("annuity_type", "income_start", "income_frequency", "income_duration", "income_guarantee",
               "income_payout_options", "non_guaranteed_income_option", "long_term_care_annual_benefit"),
}
FIELD_CATEGORY = {field: category for category, fields in CATEGORIES.items() for field in fields}
CATEGORY_ORDER = {category: index for index, category in enumerate(CATEGORIES)}
CURRENCIES = {"美元": "USD", "港元": "HKD", "澳門幣": "MOP", "人民幣": "CNY", "加元": "CAD", "澳元": "AUD",
              "英鎊": "GBP", "新加坡元": "SGD"}


class FactError(ValueError):
    """A fact breaks the model's rules."""


def compact(text):
    """Whitespace-free form used for matching and grounding (PDF text breaks lines and pads CJK with spaces)."""
    return re.sub(r"\s+", "", text or "")


_COMPATIBILITY_IDEOGRAPH = re.compile(r"[\uF900-\uFAFF]")


def fold_ideographs(text):
    """CJK compatibility ideographs (U+F900–U+FAFF, e.g. 六 U+F9D1) → their unified form, for matching only.

    Some PDFs print these code points; they look identical but break exact matching. Each maps to exactly one
    character, so positions are preserved and evidence can still be cut from the original text.
    """
    return _COMPATIBILITY_IDEOGRAPH.sub(lambda m: unicodedata.normalize("NFKC", m.group(0)), text or "")


def fact(field, value, *, page, evidence, filename, confidence, conditions=None, section=None,
         method="deterministic", notes=None):
    return {
        "field": field,
        "category": FIELD_CATEGORY.get(field),
        "value": value,
        "conditions": conditions or {},
        "source": {"filename": filename, "page": page, "section": section},
        "evidence": evidence,
        "extraction_method": method,
        "confidence": confidence,
        "review_status": REVIEW_STATUS,
        "notes": notes,
    }


def _check_value(field, value, path="value"):
    """Numbers stay numbers and money keeps its currency, recursively."""
    if isinstance(value, dict):
        if "amount" in value:
            if not isinstance(value["amount"], (int, float)) or isinstance(value["amount"], bool):
                raise FactError(f"{field}: {path}.amount must be numeric")
            if value.get("currency") not in CURRENCIES.values():
                raise FactError(f"{field}: {path} money needs a currency code")
        if "percent" in value and (not isinstance(value["percent"], (int, float)) or isinstance(value["percent"], bool)):
            raise FactError(f"{field}: {path}.percent must be numeric")
        for key, item in value.items():
            _check_value(field, item, f"{path}.{key}")
    elif isinstance(value, list):
        for index, item in enumerate(value):
            _check_value(field, item, f"{path}[{index}]")


def validate_fact(item, pages):
    """Raises FactError. `pages` maps page number → list of texts the evidence may come from."""
    for key in ("field", "value", "source", "evidence", "extraction_method", "confidence", "review_status"):
        if key not in item:
            raise FactError(f"missing {key}")
    field = item["field"]
    if field not in FIELD_CATEGORY:
        raise FactError(f"unknown field {field!r}")
    if item.get("category") != FIELD_CATEGORY[field]:
        raise FactError(f"{field}: category must be {FIELD_CATEGORY[field]!r}")
    if item["confidence"] not in CONFIDENCE:
        raise FactError(f"{field}: confidence must be one of {CONFIDENCE}")
    if item["extraction_method"] not in METHODS:
        raise FactError(f"{field}: extraction_method must be one of {METHODS}")
    if item["review_status"] != REVIEW_STATUS:
        raise FactError(f"{field}: review_status must be {REVIEW_STATUS!r}")
    if not isinstance(item.get("conditions"), dict):
        raise FactError(f"{field}: conditions must be an object")
    source = item["source"] or {}
    if not source.get("filename"):
        raise FactError(f"{field}: source.filename is required")
    if not isinstance(source.get("page"), int) or isinstance(source.get("page"), bool) or source["page"] < 1:
        raise FactError(f"{field}: source.page must be a page number")
    evidence = item["evidence"]
    if not isinstance(evidence, str) or not compact(evidence):
        raise FactError(f"{field}: evidence is required")
    if len(evidence) > MAX_EVIDENCE_CHARS:
        raise FactError(f"{field}: evidence longer than {MAX_EVIDENCE_CHARS} characters")
    if item["value"] in (None, {}, []):
        raise FactError(f"{field}: an empty value is not a fact (omit it instead)")
    _check_value(field, item["value"])
    texts = pages.get(source["page"])
    if texts is None:
        raise FactError(f"{field}: page {source['page']} does not exist")
    if not any(compact(evidence) in compact(text) for text in texts):
        raise FactError(f"{field}: evidence not found verbatim on page {source['page']}")


def _key(item):
    return json.dumps([item["field"], item["conditions"], item["value"]], ensure_ascii=False, sort_keys=True)


def sort_key(item):
    return (CATEGORY_ORDER[item["category"]], CATEGORIES[item["category"]].index(item["field"]),
            json.dumps(item["conditions"], ensure_ascii=False, sort_keys=True),
            item["source"]["page"], item["evidence"])


def finalise(candidates, pages):
    """Validate, drop duplicates, flag conflicts and sort. Returns (facts, warnings); never raises."""
    accepted, warnings, seen = [], [], {}
    for item in candidates:
        try:
            validate_fact(item, pages)
        except FactError as error:
            warnings.append(f"rejected: {error}")
            continue
        key = _key(item)
        if key in seen:
            # Same field, conditions and value: one fact. Keep the better-supported copy, remember the other page.
            kept = seen[key]
            if CONFIDENCE.index(item["confidence"]) < CONFIDENCE.index(kept["confidence"]):
                primary = (item["source"]["page"], compact(item["evidence"]))
                item["also_on_pages"] = [p for p in kept.pop("also_on_pages", []) if p != primary[0]]
                item["also_found"] = [other for other in kept.pop("also_found", [])
                                      if (other["page"], compact(other["evidence"])) != primary]
                item, kept = kept, item
                seen[key] = kept
                accepted[accepted.index(item)] = kept
            pages_seen = kept.setdefault("also_on_pages", [])
            found = kept.setdefault("also_found", [])
            page = item["source"]["page"]
            if page != kept["source"]["page"] and page not in pages_seen:
                pages_seen.append(page)
            # The other copy's own words, verified on its own page. A different wording on the same page is a
            # separate fragment (one evidence row each later); only the same wording (whitespace aside) is dropped.
            fragments = [(kept["source"]["page"], compact(kept["evidence"]))]
            fragments += [(other["page"], compact(other["evidence"])) for other in found]
            if (page, compact(item["evidence"])) not in fragments:
                found.append({"page": page, "section": item["source"].get("section"), "evidence": item["evidence"]})
            for extra in ("also_on_pages", "also_found"):
                if not kept[extra]:
                    del kept[extra]
            continue
        seen[key] = item
        accepted.append(item)
    by_slot = {}
    for item in accepted:
        slot = json.dumps([item["field"], item["conditions"]], ensure_ascii=False, sort_keys=True)
        by_slot.setdefault(slot, []).append(item)
    for slot, items in by_slot.items():
        if len(items) > 1:
            field = items[0]["field"]
            warnings.append(f"conflict: {field} {items[0]['conditions'] or ''} has {len(items)} different values "
                            f"(pages {sorted(i['source']['page'] for i in items)}); kept all for review")
    for item in accepted:
        if "also_on_pages" in item:
            item["also_on_pages"].sort()
        if "also_found" in item:
            item["also_found"].sort(key=lambda found: (found["page"], found["evidence"]))
    accepted.sort(key=sort_key)
    return accepted, sorted(set(warnings), key=warnings.index)
