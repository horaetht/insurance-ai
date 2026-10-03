"""Analysis metadata for each fact field (#30): value shape and intended downstream use.

This is an input to schema design, not runtime logic. Shapes:
  SCALAR, ENUM, RANGE, MONEY, PERCENTAGE, DURATION, LIST, STRUCTURED, CONDITIONAL_MATRIX, FORMULA, TEXTUAL_RULE
Uses (what a future recommendation engine may do with a *reviewed* fact):
  HARD_FILTER                  deterministic eligibility filter (age, region, currency, term, deductible)
  COMPARISON                   compare products, never decides eligibility on its own
  EXPLANATION_ONLY             wording for advisers / AI explanations
  HUMAN_REVIEW_REQUIRED        too ambiguous or formula-like to act on without a person
  POLICY_CONFIRMATION_REQUIRED the brochure summarises a contract term; confirm against policy provisions
"""
from scripts.product_ingestion.facts.model import FIELD_CATEGORY

H, C, E, R, P = "HARD_FILTER", "COMPARISON", "EXPLANATION_ONLY", "HUMAN_REVIEW_REQUIRED", "POLICY_CONFIRMATION_REQUIRED"

FIELD_PROFILE = {
    # identity
    "product_type": ("ENUM", H), "product_nature": ("STRUCTURED", E), "whole_life_or_term": ("ENUM", H),
    "savings_component": ("SCALAR", H), "participating": ("SCALAR", C), "universal_life_indicator": ("SCALAR", C),
    "plan_class": ("ENUM", C), "plan_options": ("LIST", H),
    # eligibility
    "entry_age": ("RANGE", H), "age_basis": ("ENUM", H), "issue_region": ("LIST", H), "smoker_relevance": ("SCALAR", C),
    "gender_relevance": ("SCALAR", C), "risk_classes": ("LIST", C),
    # coverage
    "coverage_term": ("DURATION", H), "death_benefit": ("FORMULA", P), "death_benefit_options": ("STRUCTURED", C),
    "death_benefit_payment_options": ("LIST", E), "minimum_nominal_amount": ("MONEY", H),
    "conversion_options": ("STRUCTURED", C), "nominal_amount_changes": ("TEXTUAL_RULE", E), "maturity_benefit": ("STRUCTURED", C),
    "accidental_death_benefit": ("FORMULA", P), "additional_death_benefit": ("PERCENTAGE", C),
    "congenital_condition_cover": ("TEXTUAL_RULE", P),
    # premium
    "premium_payment_term": ("LIST", H), "level_premium_period": ("LIST", C), "premium_frequency": ("LIST", H),
    "policy_currency": ("LIST", H), "payment_currencies": ("LIST", H), "premium_guarantee": ("STRUCTURED", C),
    "flexible_premium": ("STRUCTURED", C), "premium_adjustment": ("TEXTUAL_RULE", C), "minimum_annual_premium": ("MONEY", R),
    "maximum_premium": ("MONEY", R), "minimum_premium": ("CONDITIONAL_MATRIX", R), "premium_discount": ("PERCENTAGE", E),
    "premium_holiday": ("STRUCTURED", C), "premium_waiver": ("TEXTUAL_RULE", C), "rider_availability": ("STRUCTURED", C),
    "underwriting": ("TEXTUAL_RULE", R),
    # savings / value
    "guaranteed_cash_value": ("SCALAR", C), "non_guaranteed_bonus": ("STRUCTURED", E),
    "guaranteed_crediting_rate": ("PERCENTAGE", C), "crediting_rate_review": ("TEXTUAL_RULE", E),
    "withdrawals": ("STRUCTURED", C), "policy_loan": ("STRUCTURED", C), "target_asset_mix": ("STRUCTURED", E),
    # fees
    "premium_charge": ("PERCENTAGE", C), "insurance_charge": ("TEXTUAL_RULE", P), "nominal_amount_charge": ("TEXTUAL_RULE", P),
    "surrender_charge": ("DURATION", P), "net_loan_cost": ("PERCENTAGE", C),
    # special features
    "terminal_bonus_lock": ("STRUCTURED", C), "inflation_protection_option": ("STRUCTURED", C),
    "early_lapse_protection": ("STRUCTURED", P), "change_of_insured": ("STRUCTURED", C),
    "automatic_premium_loan": ("SCALAR", E), "policy_reverse_mortgage_eligibility": ("SCALAR", E),
    "coverage_beyond_age_100": ("STRUCTURED", C), "currency_conversion_option": ("STRUCTURED", C),
    "administrative_services": ("SCALAR", E),
    # risks / conditions
    "grace_period": ("DURATION", E), "suicide_clause_period": ("DURATION", P), "cooling_off_period": ("DURATION", E),
    "termination_conditions": ("LIST", P), "key_exclusions": ("LIST", P), "liquidity_risk": ("SCALAR", E),
    "currency_risk": ("SCALAR", E), "credit_risk": ("SCALAR", E), "inflation_risk": ("SCALAR", E),
    "early_surrender_risk": ("SCALAR", E), "waiting_period": ("DURATION", P), "claim_conditions": ("TEXTUAL_RULE", P),
    "suitability_note": ("TEXTUAL_RULE", E),
    # health benefits
    "vhis_certification": ("STRUCTURED", H), "annual_benefit_limit": ("CONDITIONAL_MATRIX", C),
    "lifetime_benefit_limit": ("CONDITIONAL_MATRIX", C), "deductible_options": ("CONDITIONAL_MATRIX", H),
    "deductible_reduction_option": ("STRUCTURED", C), "ward_level": ("CONDITIONAL_MATRIX", C),
    "geographical_coverage": ("CONDITIONAL_MATRIX", C), "benefit_item_limit": ("CONDITIONAL_MATRIX", P),
    "coinsurance": ("PERCENTAGE", C), "guaranteed_renewal": ("STRUCTURED", C), "benefit_limit_reset": ("STRUCTURED", C),
    "pre_existing_condition_cover": ("STRUCTURED", P), "tax_deductible_premium": ("MONEY", E),
    # illness claims
    "covered_condition_count": ("STRUCTURED", C), "claim_benefit": ("CONDITIONAL_MATRIX", P),
    "aggregate_claim_limit": ("PERCENTAGE", P), "multiple_claims": ("TEXTUAL_RULE", P), "survival_period": ("DURATION", P),
    "icu_benefit": ("STRUCTURED", P), "terminal_cancer_treatment_benefit": ("FORMULA", P),
    # income
    "annuity_type": ("ENUM", H), "income_start": ("DURATION", C), "income_frequency": ("ENUM", C),
    "income_duration": ("ENUM", C), "income_guarantee": ("SCALAR", C), "income_payout_options": ("LIST", E),
    "non_guaranteed_income_option": ("STRUCTURED", E), "long_term_care_annual_benefit": ("CONDITIONAL_MATRIX", P),
}

assert set(FIELD_PROFILE) == set(FIELD_CATEGORY), sorted(set(FIELD_PROFILE) ^ set(FIELD_CATEGORY))
