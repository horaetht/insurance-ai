"""Validate foundation fixtures, not product accuracy or full production schemas."""
import json
from datetime import date
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MIN_EXAMPLES = 10
SCENARIOS = {
    "low_budget": "低預算",
    "existing_coverage": "已有保障",
    "unstable_contributions": "供款不穩",
    "short_term_liquidity": "短期用錢",
    "family_responsibility": "家庭責任",
    "retirement": "退休",
    "low_risk": "低風險",
    "non_guaranteed_sensitive": "對非保證回報敏感",
    "insufficient_data": "資料不足",
    "no_suitable_candidate": "無合適候選",
}
DRAFT_LABEL = "草稿，待經理覆核"
ANALYSIS_FIELDS = {"status", "label", "reviewed_by", "reviewed_at", "follow_up_questions",
                   "needs_priority", "candidate_directions", "not_suitable_directions", "open_items"}
LEVELS = {None, "low", "medium", "high"}


def require(record, fields):
    missing = set(fields) - record.keys()
    if missing:
        raise ValueError(f"Missing fields: {sorted(missing)}")


def filled(value):
    return value is not None and value != "" and value != []


def review(record):
    if not filled(record.get("reviewed_by")) or not filled(record.get("reviewed_at")):
        raise ValueError("Verified records require reviewer and review date")
    date.fromisoformat(record["reviewed_at"])


def index(records, key):
    result = {}
    for record in records:
        if not isinstance(record.get(key), str) or not record[key].strip():
            raise ValueError(f"Missing identifier: {key}")
        if record[key] in result:
            raise ValueError(f"Duplicate identifier: {record[key]}")
        result[record[key]] = record
    return result


def validate_catalog(products, sources, facts):
    product_index = index(products, "product_id")
    source_index = index(sources, "source_id")
    index(facts, "fact_id")
    for product in products:
        require(product, ["name_zh_hk", "insurer", "market", "category", "version",
                          "sales_status", "source_ids", "review_status", "reviewed_by", "reviewed_at"])
        if product["sales_status"] not in {"unknown", "active", "withdrawn"}:
            raise ValueError("Invalid sales status")
        if product["review_status"] not in {"pending", "verified"}:
            raise ValueError("Invalid product review status")
        if not isinstance(product["source_ids"], list):
            raise ValueError("source_ids must be a list")
        for source_id in product["source_ids"]:
            if source_id not in source_index or source_index[source_id]["product_id"] != product["product_id"]:
                raise ValueError("Product source reference does not match")
        if product["review_status"] == "verified":
            review(product)
            if not all(filled(product[k]) for k in ["name_zh_hk", "insurer", "market", "category", "version", "source_ids"]):
                raise ValueError("Verified product identity is incomplete")
            if product["sales_status"] == "unknown":
                raise ValueError("Verified product has unknown sales status")
    for source in sources:
        require(source, ["product_id", "document_type", "official_url", "document_version", "retrieved_at", "page_or_section"])
        if source["product_id"] not in product_index:
            raise ValueError("Source references missing product")
    for fact in facts:
        require(fact, ["product_id", "field", "value", "unit", "status", "source_id", "page_or_section", "reviewed_by", "reviewed_at"])
        if fact["status"] not in {"unknown", "pending", "verified"}:
            raise ValueError("Invalid fact status")
        if fact["product_id"] not in product_index:
            raise ValueError("Fact references missing product")
        source = source_index.get(fact["source_id"])
        if source is None or source["product_id"] != fact["product_id"]:
            raise ValueError("Fact source reference does not match")
        if fact["source_id"] not in product_index[fact["product_id"]]["source_ids"]:
            raise ValueError("Fact source missing from product source_ids")
        if fact["status"] == "unknown":
            if fact["value"] is not None:
                raise ValueError("Unknown fact must have null value")
        else:
            if not filled(fact["field"]) or fact["value"] is None or not filled(fact["page_or_section"]):
                raise ValueError("Known fact requires field, value and source location")
            for key in ["document_type", "official_url", "document_version", "retrieved_at"]:
                if not filled(source[key]):
                    raise ValueError(f"Known fact requires source {key}")
            if not source["official_url"].startswith("https://"):
                raise ValueError("Source URL must use HTTPS")
            date.fromisoformat(source["retrieved_at"])
        if fact["status"] == "verified":
            review(fact)


def text_list(values, field):
    if not isinstance(values, list) or not all(isinstance(v, str) and v.strip() for v in values):
        raise ValueError(f"{field} must be a list of non-empty strings")


def validate_analysis(analysis):
    if not isinstance(analysis, dict) or set(analysis) != ANALYSIS_FIELDS:
        raise ValueError("draft_analysis must contain exactly the documented fields")
    if analysis["status"] == "draft":
        if analysis["label"] != DRAFT_LABEL:
            raise ValueError(f"Draft analysis must be labelled {DRAFT_LABEL}")
        if analysis["reviewed_by"] is not None or analysis["reviewed_at"] is not None:
            raise ValueError("Draft analysis cannot carry a manager review")
    elif analysis["status"] == "manager_reviewed":
        review(analysis)
    else:
        raise ValueError("Invalid analysis status")
    for key in ["follow_up_questions", "needs_priority", "open_items"]:
        text_list(analysis[key], key)
    texts = analysis["follow_up_questions"] + analysis["needs_priority"] + analysis["open_items"]
    for key in ["candidate_directions", "not_suitable_directions"]:
        if not isinstance(analysis[key], list):
            raise ValueError(f"{key} must be a list")
        for item in analysis[key]:
            if not isinstance(item, dict) or set(item) != {"direction", "reason"}:
                raise ValueError(f"{key} items require only direction and reason")
            text_list([item["direction"], item["reason"]], key)
            texts += [item["direction"], item["reason"]]
    # Rates and fit scores need verified sources; drafts may not state them.
    if any("%" in text or "％" in text for text in texts):
        raise ValueError("Draft analysis cannot state percentages")


def validate_client(client):
    require(client, ["case_id", "synthetic", "scenarios", "age", "currency", "monthly_income",
                     "monthly_expenses", "annual_premium_budget", "existing_coverage", "goals",
                     "risk_tolerance", "loss_capacity", "years_until_funds_needed", "draft_analysis"])
    if client["synthetic"] is not True:
        raise ValueError("Only synthetic clients may be committed")
    # This denylist is a guard for accidental direct identifiers, not a PII scanner.
    forbidden = {"name", "email", "phone", "hkid", "address", "bank_account", "policy_number"}
    def check_keys(value):
        if isinstance(value, dict):
            if forbidden.intersection(value):
                raise ValueError("Client contains a prohibited identifier field")
            for nested in value.values():
                check_keys(nested)
        elif isinstance(value, list):
            for nested in value:
                check_keys(nested)
    check_keys(client)
    if not isinstance(client["case_id"], str) or not client["case_id"].startswith("synthetic-"):
        raise ValueError("Synthetic case ID required")
    if client["currency"] not in {"HKD", "USD", "CNY", "MOP"}:
        raise ValueError("Unsupported fixture currency")
    for key in ["age", "monthly_income", "monthly_expenses", "annual_premium_budget",
                "total_debt", "liquid_assets", "years_until_funds_needed", "dependents"]:
        value = client.get(key)
        if value is not None and (type(value) not in {int, float} or value < 0):
            raise ValueError(f"{key} must be a nonnegative number or null")
    if client["existing_coverage"] is not None:
        if not isinstance(client["existing_coverage"], list):
            raise ValueError("Existing coverage must be a list or null")
        for item in client["existing_coverage"]:
            if not isinstance(item, dict):
                raise ValueError("Existing coverage items must be objects")
            require(item, ["coverage_type", "source", "sum_assured", "currency"])
            if item["source"] not in {"personal", "employer"}:
                raise ValueError("Coverage source must be personal or employer")
            amount = item["sum_assured"]
            if amount is not None and (type(amount) not in {int, float} or amount < 0):
                raise ValueError("sum_assured must be a nonnegative number or null")
    if not isinstance(client["goals"], list):
        raise ValueError("Goals must be a list")
    if client["risk_tolerance"] not in LEVELS or client["loss_capacity"] not in LEVELS:
        raise ValueError("risk_tolerance and loss_capacity must be low, medium, high or null")
    if not isinstance(client["scenarios"], list) or not set(client["scenarios"]) <= SCENARIOS.keys():
        raise ValueError("Unknown scenario tag")
    validate_analysis(client["draft_analysis"])


def validate_examples(clients):
    if len(clients) < MIN_EXAMPLES:
        raise ValueError(f"At least {MIN_EXAMPLES} synthetic examples are required")
    index(clients, "case_id")
    for client in clients:
        validate_client(client)
        if not client["scenarios"]:
            raise ValueError("Each example needs at least one scenario tag")
    missing = SCENARIOS.keys() - {tag for client in clients for tag in client["scenarios"]}
    if missing:
        raise ValueError(f"Scenarios not covered: {sorted(missing)}")


REVIEW_DOCS = ["docs/NEEDS_ANALYSIS_FORM.md", "docs/INTERVIEW_FOLLOW_UP.md", "docs/PROTOTYPE_FAQ.md"]
# Fields the blank form must cover; draft_analysis is written by the reviewer, not collected.
FORM_EXEMPT_FIELDS = {"draft_analysis"}
# Required or list-valued in the Client contract, so the form must not offer 未知 (null) for them.
FORM_NO_UNKNOWN_FIELDS = ["case_id", "synthetic", "currency", "scenarios", "goals"]


def validate_review_doc(text, name):
    if DRAFT_LABEL not in "\n".join(text.splitlines()[:5]):
        raise ValueError(f"{name} must state {DRAFT_LABEL} at the top")
    if "%" in text or "％" in text:
        raise ValueError(f"{name} cannot state percentages")


def validate_form_fields(text, client_template):
    missing = [key for key in client_template if key not in FORM_EXEMPT_FIELDS and f"`{key}`" not in text]
    if missing:
        raise ValueError(f"Needs analysis form missing client fields: {missing}")
    for line in text.splitlines():
        for key in FORM_NO_UNKNOWN_FIELDS:
            if f"`{key}`" in line and ("☐ 未知" in line or line.rstrip().endswith("| ☐ |")):
                raise ValueError(f"Needs analysis form offers 未知 for non-nullable field {key}")


def load(relative):
    return json.loads((ROOT / relative).read_text(encoding="utf-8"))


def main():
    validate_catalog([load("data/templates/product.template.json")],
                     [load("data/templates/source.template.json")],
                     [load("data/templates/fact.template.json")])
    validate_client(load("data/templates/client.template.json"))
    examples = sorted((ROOT / "data/examples").glob("*.json"))
    validate_examples([json.loads(path.read_text(encoding="utf-8")) for path in examples])
    for doc in REVIEW_DOCS:
        validate_review_doc((ROOT / doc).read_text(encoding="utf-8"), doc)
    validate_form_fields((ROOT / REVIEW_DOCS[0]).read_text(encoding="utf-8"),
                         load("data/templates/client.template.json"))
    print(f"Validated 3 catalog templates, 1 client template, {len(examples)} synthetic client example(s) "
          f"and {len(REVIEW_DOCS)} draft review document(s).")


if __name__ == "__main__":
    main()
