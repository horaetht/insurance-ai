"""Validate product source bundles: the staging area for unreviewed extractions and the formal catalog.

Each bundle file holds one product with its sources and facts. Staging rules are stricter about
provenance (PDF page, section, file hash) but accept sources without an official URL; staging data
is never used for matching. The catalog reuses validate_catalog unchanged, so a staging bundle
cannot pass as catalog data until its source has a verified HTTPS URL.
"""
import json
import re
from pathlib import Path

if __package__:
    from .validate_data import ROOT, filled, index, require, review, validate_catalog
else:  # run as a script
    from validate_data import ROOT, filled, index, require, review, validate_catalog

STAGING_DIR = ROOT / "data/staging/products"
CATALOG_DIR = ROOT / "data/catalog/products"
MANIFEST_PATH = ROOT / "data/staging/source-manifest.json"
REVIEWERS_PATH = ROOT / "data/staging/reviewers.json"

PLAN_ROLES = {"base", "rider", "unknown"}
LANGUAGES = {"zh-Hant", "zh-Hans", "en"}
EXTRACTION_METHODS = {"text", "page_image"}
URL_STATUSES = {"pending_search", "candidate_unverified", "not_found", "matched"}
# Only confirmed_complete (a person compared the page set with the official file) allows verification.
PAGE_INTEGRITY = {"unchecked", "no_gap_evidence", "suspected_gap", "confirmed_complete"}
INVENTORY_ID = re.compile(r"^S\d{2}$")
FACT_FIELDS = {
    "plan_role", "plan_nature", "plan_option", "issue_age", "age_basis", "eligibility_condition",
    "premium_payment_term", "premium_payment_mode", "premium_structure", "benefit_term",
    "policy_currency", "minimum_amount", "sum_insured_range", "deductible_options", "benefit_limit",
    "coverage_area", "coverage_condition", "covered_conditions", "core_benefit", "non_guaranteed_benefit",
    "death_benefit", "accidental_death_benefit", "maturity_benefit", "surrender_value",
    "liquidity_restriction", "policy_loan", "policy_option", "policy_condition", "policy_note",
    "waiting_period", "renewal", "termination_conditions", "cooling_off", "key_exclusions", "key_risks",
    "tax_note", "underwriting_note", "service", "related_rider", "distribution_restriction",
    "document_precedence", "premium_table_reference", "illustration_reference",
    "benefit_schedule_reference",
}
# Prices, projected returns and underwriting or suitability outcomes are never extracted as facts.
FORBIDDEN_FIELDS = {
    "premium", "premium_amount", "premium_rate", "premium_quote", "return_rate", "irr",
    "projected_return", "dividend_scale", "underwriting_decision", "underwriting_result",
    "suitability", "suitability_score", "recommendation",
}
SHA256 = re.compile(r"^[0-9a-f]{64}$")


def load_bundles(directory):
    directory = Path(directory)
    if not directory.exists():
        return []
    return [json.loads(path.read_text(encoding="utf-8")) for path in sorted(directory.glob("*.json"))]


def validate_staging_source(source, product_id):
    require(source, ["inventory_id", "source_id", "product_id", "document_type", "language", "original_filename",
                     "official_url", "official_url_status", "document_version", "retrieved_at",
                     "page_count", "page_or_section", "storage_reference", "sha256", "page_integrity"])
    if not INVENTORY_ID.match(str(source["inventory_id"])):
        raise ValueError("Source requires an inventory_id such as S01")
    integrity = source["page_integrity"]
    if not isinstance(integrity, dict) or integrity.get("status") not in PAGE_INTEGRITY or not integrity.get("evidence"):
        raise ValueError("Source requires page_integrity with a status and evidence")
    if source["product_id"] != product_id:
        raise ValueError("Source references another product")
    if source["language"] not in LANGUAGES:
        raise ValueError("Invalid source language")
    if not isinstance(source["sha256"], str) or not SHA256.match(source["sha256"]):
        raise ValueError("Source requires a SHA-256 hash of the original file")
    if type(source["page_count"]) is not int or source["page_count"] < 1:
        raise ValueError("Source requires a page count")
    if not filled(source["document_version"]):
        raise ValueError("Source requires a document version")
    if str(source["storage_reference"]).startswith(("http://", "https://")):
        raise ValueError("storage_reference is a file location, not a URL")
    status = source["official_url_status"]
    if status not in URL_STATUSES:
        raise ValueError("Invalid official_url_status")
    # A local copy is not an official source; an URL is recorded only after a person matched it.
    if status == "matched":
        if not str(source["official_url"]).startswith("https://"):
            raise ValueError("Matched official URL must use HTTPS")
        if not filled(source.get("url_verified_by")) or not filled(source.get("url_verified_at")):
            raise ValueError("Matched official URL requires who verified it and when")
    elif source["official_url"] is not None:
        raise ValueError("official_url stays null until the URL is matched to this document version")
    for candidate in source.get("candidate_official_urls", []):
        if not str(candidate.get("url", "")).startswith("https://") or candidate.get("verified") is not False:
            raise ValueError("Candidate URLs must be HTTPS and marked verified=false")


def validate_staging_fact(fact, product_id, sources, reviewers=frozenset()):
    require(fact, ["fact_id", "product_id", "field", "value", "unit", "conditions", "status", "source_id",
                   "pdf_page", "printed_page", "section", "page_or_section", "extraction",
                   "reviewed_by", "reviewed_at"])
    label = fact["fact_id"]
    if fact["product_id"] != product_id:
        raise ValueError(f"{label}: fact references another product")
    if fact["field"] in FORBIDDEN_FIELDS or fact["field"] not in FACT_FIELDS:
        raise ValueError(f"{label}: field {fact['field']!r} is not an allowed product fact")
    if fact["source_id"] not in sources:
        raise ValueError(f"{label}: fact source missing from product sources")
    # Extracted facts stay pending until a designated reviewer checks that fact against a complete document.
    if fact["status"] not in {"pending", "unknown", "verified"}:
        raise ValueError(f"{label}: staging facts must be pending, unknown or verified")
    if fact["status"] == "verified":
        review(fact)
        if fact["reviewed_by"] not in reviewers:
            raise ValueError(f"{label}: verified facts need a reviewer from the designated reviewer list")
        if sources[fact["source_id"]]["page_integrity"]["status"] != "confirmed_complete":
            raise ValueError(f"{label}: cannot verify a fact while the source's page integrity is unconfirmed")
    elif fact["reviewed_by"] is not None or fact["reviewed_at"] is not None:
        raise ValueError(f"{label}: unreviewed facts cannot carry a reviewer")
    if not isinstance(fact["conditions"], list) or not all(isinstance(c, str) and c.strip() for c in fact["conditions"]):
        raise ValueError(f"{label}: conditions must be a list of non-empty strings")
    if fact["status"] == "unknown":
        if fact["value"] is not None or fact["pdf_page"] is not None:
            raise ValueError(f"{label}: unknown fact must have null value and page")
        if not filled(fact.get("notes")):
            raise ValueError(f"{label}: unknown fact must say what is missing")
        return
    if not filled(fact["value"]) or not filled(fact["section"]) or not filled(fact["page_or_section"]):
        raise ValueError(f"{label}: known fact requires value, section and location")
    page_count = sources[fact["source_id"]]["page_count"]
    if type(fact["pdf_page"]) is not int or not 1 <= fact["pdf_page"] <= page_count:
        raise ValueError(f"{label}: pdf_page must be within the source's {page_count} pages")
    if fact["printed_page"] is not None and type(fact["printed_page"]) is not int:
        raise ValueError(f"{label}: printed_page must be an integer or null")
    if fact["extraction"] not in EXTRACTION_METHODS:
        raise ValueError(f"{label}: invalid extraction method")


def validate_staging_bundle(bundle, reviewers=frozenset()):
    require(bundle, ["product", "sources", "facts"])
    product = bundle["product"]
    require(product, ["product_id", "name_zh_hk", "name_en", "insurer", "market", "category", "plan_role",
                      "version", "sales_status", "review_status", "reviewed_by", "reviewed_at",
                      "source_ids", "version_conflicts"])
    product_id = product["product_id"]
    if not filled(product["name_zh_hk"]) and not filled(product.get("name_source")):
        raise ValueError(f"{product_id}: product needs name_zh_hk or the name as printed in the source")
    if product["plan_role"] not in PLAN_ROLES:
        raise ValueError(f"{product_id}: invalid plan_role")
    if product["review_status"] != "pending" or product["reviewed_by"] is not None or product["reviewed_at"] is not None:
        raise ValueError(f"{product_id}: staging products stay pending without a reviewer")
    # A document date does not prove a product is on sale.
    if product["sales_status"] != "unknown":
        raise ValueError(f"{product_id}: staging sales_status must stay unknown")
    sources = index(bundle["sources"], "source_id")
    if set(product["source_ids"]) != set(sources):
        raise ValueError(f"{product_id}: source_ids must list exactly the bundle's sources")
    for source in sources.values():
        validate_staging_source(source, product_id)
    index(bundle["facts"], "fact_id")
    for fact in bundle["facts"]:
        validate_staging_fact(fact, product_id, sources, reviewers)
    check_version_conflicts(product, sources, bundle["facts"])


def check_version_conflicts(product, sources, facts):
    """Facts for the same field from different document versions must agree or be declared."""
    declared = set()
    for conflict in product["version_conflicts"]:
        require(conflict, ["field", "source_ids", "status"])
        if conflict["status"] != "needs_review" or not set(conflict["source_ids"]) <= set(sources):
            raise ValueError(f"{product['product_id']}: invalid version conflict declaration")
        declared.add((conflict["field"], frozenset(conflict["source_ids"])))
    by_field = {}
    for fact in facts:
        if fact["status"] in {"pending", "verified"}:
            by_field.setdefault(fact["field"], {}).setdefault(fact["source_id"], set()).add(json.dumps(fact["value"], ensure_ascii=False))
    for field, per_source in by_field.items():
        source_ids = sorted(per_source)
        for i, a in enumerate(source_ids):
            for b in source_ids[i + 1:]:
                if sources[a]["document_version"] == sources[b]["document_version"]:
                    continue
                if per_source[a] != per_source[b] and (field, frozenset({a, b})) not in declared:
                    raise ValueError(f"{product['product_id']}: undeclared version conflict on {field} between {a} and {b}")


def normalise_name(name):
    return re.sub(r"[\s\-–—_()（）「」]", "", str(name or "")).lower()


def validate_manifest(manifest, sources):
    """The shared S01–S10 numbering must match the staged sources exactly."""
    require(manifest, ["uploads_reported", "unique_files", "documents"])
    documents = index(manifest["documents"], "inventory_id")
    by_id = {s["inventory_id"]: s for s in sources}
    if set(documents) != set(by_id) or manifest["unique_files"] != len(documents):
        raise ValueError("Manifest documents must match staged sources one to one")
    if len({d["sha256"] for d in documents.values()}) != len(documents):
        raise ValueError("Manifest lists the same file twice; record repeat uploads under reported_uploads")
    repeats = 0
    for inventory_id, document in documents.items():
        source = by_id[inventory_id]
        for key in ["product_id", "original_filename", "sha256", "page_count", "document_version"]:
            if document.get(key) != source[key]:
                raise ValueError(f"Manifest {inventory_id} {key} does not match its source")
        uploads = document.get("reported_uploads", [])
        if any(upload.get("sha256") != document["sha256"] for upload in uploads):
            raise ValueError(f"Manifest {inventory_id} has a reported upload with a different hash")
        repeats += max(0, len(uploads) - 1)
    if manifest["uploads_reported"] != len(documents) + repeats:
        raise ValueError("uploads_reported must equal unique files plus repeated uploads")


def validate_staging(bundles, manifest=None, reviewers=frozenset()):
    for bundle in bundles:
        validate_staging_bundle(bundle, reviewers)
    index([b["product"] for b in bundles], "product_id")
    all_sources = [s for b in bundles for s in b["sources"]]
    index(all_sources, "source_id")
    index([f for b in bundles for f in b["facts"]], "fact_id")
    # Identical files must not be imported twice as if they were separate evidence.
    seen = {}
    for source in all_sources:
        other = seen.get(source["sha256"])
        if other and source.get("duplicate_of") != other["source_id"]:
            raise ValueError(f"Duplicate file: {source['source_id']} has the same SHA-256 as {other['source_id']}")
        seen.setdefault(source["sha256"], source)
    # The same product under two IDs would split its versions; keep them in one bundle instead.
    names = {}
    for bundle in bundles:
        product = bundle["product"]
        for key in ["name_en", "name_zh_hk", "name_source"]:
            name = normalise_name(product.get(key))
            if not name:
                continue
            if name in names and names[name] != product["product_id"]:
                raise ValueError(f"Possible duplicate product: {product['product_id']} and {names[name]} share {key}")
            names[name] = product["product_id"]
    if manifest is not None:
        validate_manifest(manifest, all_sources)


def validate_catalog_bundles(bundles):
    """Formal catalog: the existing catalog rules, applied across all files at once."""
    validate_catalog([b["product"] for b in bundles],
                     [s for b in bundles for s in b["sources"]],
                     [f for b in bundles for f in b["facts"]])
    for bundle in bundles:
        sources = index(bundle["sources"], "source_id")
        check_version_conflicts({**bundle["product"], "version_conflicts": bundle["product"].get("version_conflicts", [])},
                                sources, bundle["facts"])


def load_reviewers(path=REVIEWERS_PATH):
    return frozenset(json.loads(Path(path).read_text(encoding="utf-8"))["designated_reviewers"])


def main():
    staging = load_bundles(STAGING_DIR)
    catalog = load_bundles(CATALOG_DIR)
    manifest = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
    validate_staging(staging, manifest, load_reviewers())
    if catalog:
        validate_catalog_bundles(catalog)
    facts = [f for b in staging for f in b["facts"]]
    counts = {status: sum(f["status"] == status for f in facts) for status in ["pending", "unknown", "verified"]}
    print(f"Validated {manifest['uploads_reported']} reported upload(s) as {manifest['unique_files']} unique file(s); "
          f"{len(staging)} staging product(s) with {len(facts)} fact(s) "
          f"({counts['pending']} pending, {counts['unknown']} unknown, {counts['verified']} verified); "
          f"{len(catalog)} catalog product(s).")


if __name__ == "__main__":
    main()
