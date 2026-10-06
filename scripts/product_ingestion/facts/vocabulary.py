"""Product Facts vocabulary (#31): fact types, condition keys and source authority, as reviewable data.

    python -m scripts.product_ingestion.facts.vocabulary            # check the committed seed file is current
    python -m scripts.product_ingestion.facts.vocabulary --write    # regenerate it

The seed file (data/catalog/product-fact-vocabulary.json) is generated from model.CATEGORIES and
profiles.FIELD_PROFILE plus the tables below, committed, and loaded by server-side code with the service role.
It is deliberately not part of a migration: vocabularies evolve, and a data change should not need a schema
change. Nothing here touches a database.
"""
import argparse
import json
import re
import sys
from pathlib import Path

from scripts.product_ingestion.facts.model import CATEGORIES, FIELD_CATEGORY
from scripts.product_ingestion.facts.profiles import FIELD_PROFILE

SEED_PATH = Path("data/catalog/product-fact-vocabulary.json")
SEED_SCHEMA_VERSION = 1

# Profile shapes (profiles.py) → database value_shape vocabulary.
VALUE_SHAPES = {"SCALAR": "scalar", "RANGE": "range", "MONEY": "money", "PERCENTAGE": "percentage",
                "DURATION": "duration", "ENUM": "enum", "LIST": "list", "STRUCTURED": "object",
                "CONDITIONAL_MATRIX": "conditional_matrix", "FORMULA": "formula", "TEXTUAL_RULE": "textual_rule"}
RECOMMENDATION_USES = {"HARD_FILTER": "hard_filter", "COMPARISON": "comparison", "EXPLANATION_ONLY": "explanation_only",
                       "HUMAN_REVIEW_REQUIRED": "human_review_required",
                       "POLICY_CONFIRMATION_REQUIRED": "policy_confirmation_required"}

# Classification (docs/PRODUCT_FACTS_ANALYSIS.md, #30 section F). Explicit so the seed does not change when a
# new brochure happens to add or remove a group; every other field is category_specific.
CORE = {"product_type", "product_nature", "savings_component", "entry_age", "age_basis", "issue_region",
        "coverage_term", "premium_payment_term", "premium_frequency", "policy_currency", "cooling_off_period",
        "grace_period", "termination_conditions", "key_exclusions"}
SHARED = {"whole_life_or_term", "participating", "plan_class", "plan_options", "death_benefit",
          "minimum_nominal_amount", "accidental_death_benefit", "congenital_condition_cover", "premium_guarantee",
          "maximum_premium", "minimum_premium", "guaranteed_cash_value", "non_guaranteed_bonus", "withdrawals",
          "policy_loan", "terminal_bonus_lock", "inflation_protection_option", "change_of_insured",
          "automatic_premium_loan", "suicide_clause_period", "waiting_period", "covered_condition_count"}
PRODUCT_SPECIFIC = {"additional_death_benefit", "premium_discount", "early_lapse_protection",
                    "policy_reverse_mortgage_eligibility", "coverage_beyond_age_100", "deductible_reduction_option",
                    "benefit_limit_reset", "terminal_cancer_treatment_benefit", "long_term_care_annual_benefit"}
PRESENTATION_ONLY = {"target_asset_mix", "administrative_services", "liquidity_risk", "currency_risk", "credit_risk",
                     "inflation_risk", "early_surrender_risk", "suitability_note", "tax_deductible_premium"}


def classification(field):
    for name, members in (("presentation_only", PRESENTATION_ONLY), ("product_specific", PRODUCT_SPECIFIC),
                          ("core", CORE), ("shared", SHARED)):
        if field in members:
            return name
    return "category_specific"


# Condition keys after the #31 clean-up. (key, value_kind, business_condition, active, description)
#   enum               one controlled English code
#   enum_list          a list of codes; the fact applies to each listed value
#   enum_or_enum_list  either form (premium_payment_term on rider_availability is a list)
#   integer            a number in the unit the key names
#   text_zh            brochure wording, not yet mapped to codes (needs a human-built code table)
#   labelled_code_list [{"code": str | null, "label_zh_hk": str | null}, ...]: code when the brochure concept has
#                      one, the brochure's own label otherwise; never both invented
#   internal           not a business condition; kept only to document why it is refused
CONDITION_KEYS = (
    ("premium_payment_term", "enum_or_enum_list", True, True, "Only for this premium payment term (single, N_years)."),
    ("premium_payment_term_not", "enum", True, True, "Not for this premium payment term."),
    ("payment_frequency", "enum", True, True, "Only for this premium payment frequency."),
    ("policy_currency", "enum_or_enum_list", True, True, "Only for this policy currency (ISO 4217)."),
    ("issue_region", "enum", True, True, "Only for policies issued in this region (HK, MO)."),
    ("level_premium_period_years", "integer", True, True, "Only for this level premium period (term plans)."),
    ("plan_role", "enum", True, True, "Base plan or rider column."),
    ("plan_option", "text_zh", True, True, "Plan level / option named by the product (e.g. 智選, 盛享)."),
    ("death_benefit_option", "enum", True, True, "Only under this death benefit option (level, increasing)."),
    ("after_policy_year", "integer", True, True, "Applies after this policy year."),
    ("illness_stage", "enum", True, True, "Critical illness claim class (major, early, juvenile)."),
    ("condition_zh", "text_zh", True, True, "Named covered illness within a claim class (brochure wording)."),
    ("icu_level", "integer", True, True, "Intensive care benefit level."),
    ("trigger", "enum", True, True, "Event that triggers the benefit or option."),
    ("policyholder_age_at_death_max", "integer", True, True, "Policyholder's maximum age at death for the waiver."),
    ("person_role", "enum", True, True, "Whose condition this is (insured, policyholder). Replaces applies_to."),
    ("benefit_scope", "labelled_code_list", True, True,
     "Sub-benefit or rule the value is limited to. Replaces applies_to; brochure labels kept until coded."),
    ("cause", "enum", True, True, "Cause of the event (accident)."),
    ("benefit_item", "text_zh", True, True, "VHIS benefit schedule item (brochure wording)."),
    ("region_zh", "text_zh", True, True, "Treatment region in a ward-level table (brochure wording)."),
    ("treatment", "enum", True, True, "Treatment type (emergency, non_emergency)."),
    ("condition_type", "enum", True, True, "Pre-existing condition class."),
    ("discount_type", "enum", True, True, "Premium discount type (no_claim)."),
    ("change", "enum", True, True, "Direction of a nominal amount or death benefit option change."),
    # #34: a policy provisions document per plan and deductible; always used together.
    ("deductible_amount", "integer", True, True,
     "Only for this deductible amount, in deductible_currency (e.g. one VHIS policy provisions variant)."),
    ("deductible_currency", "enum", True, True, "Currency of deductible_amount (ISO 4217)."),
    ("aspect", "internal", False, False,
     "Not a condition: which part of a fact type the value describes (cap, eligibility, fee…). "
     "Stored in product_facts.fact_aspect."),
    ("source_table", "internal", False, False,
     "Not a condition: where on the page the value was read. Stored in evidence extraction_metadata."),
    ("applies_to", "internal", False, False,
     "Retired in #31: mixed codes and Chinese labels. Use person_role or benefit_scope."),
)
BUSINESS_KEYS = {key for key, _kind, business, active, _ in CONDITION_KEYS if business and active}
PERSON_ROLES = {"insured", "policyholder"}
_CJK = re.compile(r"[一-鿿]")
_CURRENCY_CODE = re.compile(r"^[A-Z]{3}$")  # ISO 4217 style: HKD, USD; never HK$ or 港元

# product_documents.document_type → source authority. A brochure summarises the contract; only the policy
# provisions are contractual. No document type maps to a "marketing" level because marketing claims are never
# extracted as facts. Mirrored by public.product_document_source_authority() in the migration (tested).
DOCUMENT_AUTHORITY = {
    "product_brochure": "product_summary",
    "supplementary_leaflet": "product_summary",
    "policy_provisions": "contractual",
    "premium_table": "pricing_reference",
    "hospital_list": "operational_reference",
    "service_terms": "operational_reference",
    "regulatory_document": "regulatory",
    "other": "unclassified",
}
# Strongest first: a fact's source_authority is the strongest authority among its evidence documents.
AUTHORITY_RANK = ("contractual", "regulatory", "product_summary", "pricing_reference", "operational_reference",
                  "unclassified")


def strongest_authority(document_types):
    """The one application-level authority rule: the strongest authority among the evidence document types.
    Mirrored by the database (product_document_source_authority / the commit check), which stays final."""
    levels = {DOCUMENT_AUTHORITY[document_type] for document_type in document_types}
    return next(level for level in AUTHORITY_RANK if level in levels)


def authority_problem(claimed, document_types):
    """None when `claimed` is exactly what the evidence documents support, otherwise why not (#34.3)."""
    unknown = sorted(set(document_types) - set(DOCUMENT_AUTHORITY))
    if unknown or not document_types:
        return f"source_authority cannot be derived: evidence document types {unknown or 'missing'}"
    supported = strongest_authority(document_types)
    if claimed == supported:
        return None
    if claimed in AUTHORITY_RANK and AUTHORITY_RANK.index(claimed) < AUTHORITY_RANK.index(supported):
        return f"source_authority {claimed!r} exceeds what its evidence supports ({supported!r})"
    return f"source_authority {claimed!r} does not match its evidence ({supported!r})"


class ConditionError(ValueError):
    pass


def _scope(value):
    values = value if isinstance(value, list) else [value]
    return [{"code": None, "label_zh_hk": item} if _CJK.search(item) else {"code": item, "label_zh_hk": None}
            for item in values]


def normalise_conditions(conditions):
    """Prototype conditions → (business conditions, fact_aspect, extraction metadata). Nothing is dropped:
    whatever leaves conditions is returned in the metadata (original_conditions) or as the aspect."""
    business, aspect, metadata = {}, None, {}
    for key, value in conditions.items():
        if key == "aspect":
            aspect = value
        elif key == "source_table":
            metadata["source_table"] = value
        elif key == "applies_to":
            if isinstance(value, str) and value in PERSON_ROLES:
                business["person_role"] = value
            else:
                business["benefit_scope"] = _scope(value)
        elif key in BUSINESS_KEYS:
            business[key] = value
        else:
            raise ConditionError(f"condition key {key!r} is not in the vocabulary")
    # Value contract for the deductible keys (#34.1). The database checks only that a key is in the vocabulary, not
    # its value type, so this application-owned check is the one that holds. Zero is a real deductible: write 0.
    if ("deductible_amount" in business) != ("deductible_currency" in business):
        raise ConditionError("deductible_amount and deductible_currency must be given together")
    if "deductible_amount" in business and (not isinstance(business["deductible_amount"], int)
                                            or isinstance(business["deductible_amount"], bool)
                                            or business["deductible_amount"] < 0):
        raise ConditionError("deductible_amount must be an integer >= 0")
    if "deductible_currency" in business and not (isinstance(business["deductible_currency"], str)
                                                  and _CURRENCY_CODE.match(business["deductible_currency"])):
        raise ConditionError("deductible_currency must be an upper-case three-letter currency code such as HKD")
    if business != conditions or aspect is not None:
        metadata["original_conditions"] = conditions
    return business, aspect, metadata


def build_vocabulary():
    fact_types = []
    for category, fields in CATEGORIES.items():
        for field in fields:
            shape, use = FIELD_PROFILE[field]
            fact_types.append({
                "fact_type": field,
                "category": category,
                "display_name_en": field.replace("_", " ").capitalize(),
                # Traditional Chinese names need a human writer; left empty rather than machine-made.
                "display_name_zh_hk": None,
                "classification": classification(field),
                "default_value_shape": VALUE_SHAPES[shape],
                "recommendation_use": RECOMMENDATION_USES[use],
                "requires_human_review": use == "HUMAN_REVIEW_REQUIRED",
                "requires_policy_confirmation": use == "POLICY_CONFIRMATION_REQUIRED",
                "active": True,
            })
    condition_keys = [{"condition_key": key, "value_kind": kind, "business_condition": business, "active": active,
                       "description": description} for key, kind, business, active, description in CONDITION_KEYS]
    return {"schema_version": SEED_SCHEMA_VERSION,
            "notice": "Generated by python -m scripts.product_ingestion.facts.vocabulary --write. Review changes in Git.",
            "fact_types": fact_types, "condition_keys": condition_keys,
            # Not a table: documents how product_documents.document_type maps to source authority (strongest first).
            "document_authority": DOCUMENT_AUTHORITY, "authority_rank": list(AUTHORITY_RANK)}


def render():
    return json.dumps(build_vocabulary(), ensure_ascii=False, indent=2) + "\n"


assert CORE | SHARED | PRODUCT_SPECIFIC | PRESENTATION_ONLY <= set(FIELD_CATEGORY)
assert not (CORE & SHARED) and not (PRODUCT_SPECIFIC & PRESENTATION_ONLY)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--write", action="store_true", help="regenerate the seed file")
    parser.add_argument("--path", type=Path, default=SEED_PATH)
    args = parser.parse_args(argv)
    if args.write:
        args.path.parent.mkdir(parents=True, exist_ok=True)
        args.path.write_text(render(), encoding="utf-8", newline="\n")
        print(f"wrote {args.path}")
        return 0
    if not args.path.exists() or args.path.read_text(encoding="utf-8") != render():
        print(f"{args.path} is out of date: run with --write and review the diff", file=sys.stderr)
        return 1
    print(f"{args.path} is current")
    return 0


if __name__ == "__main__":
    sys.exit(main())
