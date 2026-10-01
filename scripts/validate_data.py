"""Validate foundation fixtures, not product accuracy or full production schemas."""
import json
from datetime import date
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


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


def validate_client(client):
    require(client, ["case_id", "synthetic", "age", "currency", "monthly_income",
                     "monthly_expenses", "annual_premium_budget", "existing_coverage", "goals",
                     "risk_tolerance", "loss_capacity", "years_until_funds_needed"])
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
    if client["existing_coverage"] is not None and not isinstance(client["existing_coverage"], list):
        raise ValueError("Existing coverage must be a list or null")
    if not isinstance(client["goals"], list):
        raise ValueError("Goals must be a list")


def load(relative):
    return json.loads((ROOT / relative).read_text(encoding="utf-8"))


def main():
    validate_catalog([load("data/templates/product.template.json")],
                     [load("data/templates/source.template.json")],
                     [load("data/templates/fact.template.json")])
    validate_client(load("data/templates/client.template.json"))
    examples = sorted((ROOT / "data/examples").glob("*.json"))
    if not examples:
        raise ValueError("At least one synthetic example is required")
    clients = [json.loads(path.read_text(encoding="utf-8")) for path in examples]
    index(clients, "case_id")
    for client in clients:
        validate_client(client)
    print(f"Validated 3 catalog templates, 1 client template and {len(examples)} synthetic client example(s).")


if __name__ == "__main__":
    main()
