"""Manulife import manifest (#25): the official website's classification of each manually downloaded PDF.

    python -m scripts.product_ingestion.manulife.manifest data/import/manulife/manifest.json \
        [--import-dir data/import/manulife]

The manifest is canonical for product identity, category and document type; the PDF importer only
cross-checks it. Validation is offline: URLs are checked for an official host but never requested.
Structural problems are errors (the import stops); missing files and incomplete URLs are reported.
"""
import argparse
import json
import re
import sys
from pathlib import Path

from scripts.product_ingestion.manulife import INSURER
from scripts.product_ingestion.manulife import taxonomy
from scripts.product_ingestion.manulife.parser import DOCUMENT_TYPES, is_promotional_url, product_path_info
from scripts.product_ingestion.urls import canonicalize, is_allowed

SCHEMA_VERSION = 1
PRODUCT_KEYS = {"product_name_zh_hk", "product_name_en_hk", "category", "subcategory", "product_page_url", "documents"}
# language and scope are optional (#34): documents listed before them stay valid unchanged.
DOCUMENT_KEYS = {"filename", "document_type", "source_url", "language", "scope"}
LANGUAGES = ("zh-HK", "en-HK")
# Which variant of the product a document covers, as the official page lists it (e.g. one policy provisions PDF
# per plan level and deductible). Document metadata only: not a product category, not a product version.
SCOPE_KEYS = {"plan_option", "deductible", "certified_plan_number"}
DEDUCTIBLE_KEYS = {"amount", "currency"}
CURRENCIES = ("HKD", "USD", "MOP", "CNY")
_PLAN_OPTION = re.compile(r"^[a-z][a-z0-9_]*$")
_CERTIFIED_PLAN = re.compile(r"^[A-Z0-9]+(?:-[A-Z0-9]+)*$")


def _check_scope(scope, label, result):
    if not isinstance(scope, dict) or not scope:
        result.errors.append(f"{label}.scope: must be a non-empty object")
        return
    unknown = set(scope) - SCOPE_KEYS
    if unknown:
        result.errors.append(f"{label}.scope: unknown keys {sorted(unknown)}")
    if "plan_option" in scope and not (isinstance(scope["plan_option"], str) and _PLAN_OPTION.match(scope["plan_option"])):
        result.errors.append(f"{label}.scope.plan_option: must be a lower-case code, got {scope['plan_option']!r}")
    if "deductible" in scope:
        deductible = scope["deductible"]
        if not isinstance(deductible, dict) or set(deductible) != DEDUCTIBLE_KEYS:
            result.errors.append(f"{label}.scope.deductible: must be {{\"amount\", \"currency\"}}, got {deductible!r}")
        else:
            amount = deductible["amount"]
            if not isinstance(amount, int) or isinstance(amount, bool) or amount < 0:
                result.errors.append(f"{label}.scope.deductible.amount: must be an integer >= 0, got {amount!r}")
            if deductible["currency"] not in CURRENCIES:
                result.errors.append(f"{label}.scope.deductible.currency: must be one of {list(CURRENCIES)}")
    if "certified_plan_number" in scope and not (
            isinstance(scope["certified_plan_number"], str) and _CERTIFIED_PLAN.match(scope["certified_plan_number"])):
        result.errors.append(f"{label}.scope.certified_plan_number: must be an upper-case code such as F00041-06-000-03, "
                             f"got {scope['certified_plan_number']!r}")


class ManifestResult:
    def __init__(self, manifest):
        self.manifest = manifest
        self.errors = []  # structural: the manifest cannot be used
        self.missing_files = []  # listed but not in the import folder
        self.unlisted_files = []  # in the import folder but not listed
        self.warnings = []  # incomplete but usable (e.g. source_url still null)

    @property
    def ok(self):
        return not self.errors

    def documents(self):
        """filename (lower-case) → (product, document) for a valid manifest."""
        return {document["filename"].lower(): (product, document)
                for product in self.manifest.get("products", []) for document in product.get("documents", [])}

    def report(self):
        return {"errors": self.errors, "missing_files": self.missing_files,
                "unlisted_files": self.unlisted_files, "warnings": self.warnings}


def _official_url(value, label, result, required_pattern=None):
    if value is None:
        return
    # Checked as written: canonicalize() would silently upgrade http:// to https://.
    if (not isinstance(value, str) or not value.startswith("https://") or canonicalize(value) is None
            or not is_allowed(canonicalize(value))):
        result.errors.append(f"{label}: must be an https URL on www.manulife.com.hk, got {value!r}")
    elif required_pattern and not required_pattern(canonicalize(value)):
        result.errors.append(f"{label}: not a product page URL ({value})")


def validate_manifest(manifest, import_dir=None):
    result = ManifestResult(manifest if isinstance(manifest, dict) else {})
    if not isinstance(manifest, dict):
        result.errors.append("manifest must be a JSON object")
        return result
    if manifest.get("schema_version") != SCHEMA_VERSION:
        result.errors.append(f"schema_version must be {SCHEMA_VERSION}")
    insurer = manifest.get("insurer")
    if not isinstance(insurer, dict) or insurer.get("slug") != INSURER["slug"]:
        result.errors.append(f"insurer.slug must be {INSURER['slug']!r}")
    elif insurer != INSURER:
        result.errors.append(f"insurer must be {INSURER}")
    products = manifest.get("products")
    if not isinstance(products, list):
        result.errors.append("products must be a list")
        return result

    seen_files = {}
    for index, product in enumerate(products):
        label = f"products[{index}]"
        if not isinstance(product, dict):
            result.errors.append(f"{label}: must be an object")
            continue
        unknown = set(product) - PRODUCT_KEYS
        if unknown:
            result.errors.append(f"{label}: unknown keys {sorted(unknown)}")
        names = [product.get("product_name_zh_hk"), product.get("product_name_en_hk")]
        if not any(isinstance(name, str) and name.strip() for name in names):
            result.errors.append(f"{label}: needs product_name_zh_hk or product_name_en_hk")
        if any(name is not None and not (isinstance(name, str) and name.strip()) for name in names):
            result.errors.append(f"{label}: product names must be non-empty strings or null")
        label = f"{label} ({product.get('product_name_zh_hk') or product.get('product_name_en_hk')})"
        for problem in taxonomy.check(product.get("category"), product.get("subcategory")):
            result.errors.append(f"{label}: {problem}")
        if product.get("category") in (None, taxonomy.OTHER) or product.get("subcategory") in (None, taxonomy.OTHER):
            result.warnings.append(f"{label}: category/subcategory not classified")

        url = product.get("product_page_url")
        _official_url(url, f"{label}.product_page_url", result, product_path_info)
        if url is None:
            result.warnings.append(f"{label}: product_page_url missing (needs manual entry)")
        elif (info := product_path_info(canonicalize(url) or "")) and not result.errors:
            from_url = (taxonomy.from_url_segment(info["category"]), taxonomy.from_url_segment(info["subcategory"]))
            if all(from_url) and from_url != (product.get("category"), product.get("subcategory")):
                result.warnings.append(f"{label}: category differs from the product page URL ({'/'.join(from_url)})")

        documents = product.get("documents")
        if not isinstance(documents, list) or not documents:
            result.errors.append(f"{label}: documents must be a non-empty list")
            continue
        variants = {}
        for position, document in enumerate(documents):
            doc_label = f"{label}.documents[{position}]"
            if not isinstance(document, dict):
                result.errors.append(f"{doc_label}: must be an object")
                continue
            unknown = set(document) - DOCUMENT_KEYS
            if unknown:
                result.errors.append(f"{doc_label}: unknown keys {sorted(unknown)}")
            filename = document.get("filename")
            if (not isinstance(filename, str) or not filename.lower().endswith(".pdf")
                    or Path(filename).name != filename or filename.startswith(".")):
                result.errors.append(f"{doc_label}: filename must be a plain *.pdf name, got {filename!r}")
                continue
            key = filename.lower()  # Windows file names are case-insensitive
            if key in seen_files:
                where = "the same product" if seen_files[key] == index else f"products[{seen_files[key]}]"
                result.errors.append(f"{doc_label}: duplicate filename {filename!r} (already listed in {where})")
            seen_files[key] = index
            if document.get("document_type") not in DOCUMENT_TYPES:
                result.errors.append(f"{doc_label}: document_type must be one of {list(DOCUMENT_TYPES)}")
            _official_url(document.get("source_url"), f"{doc_label}.source_url", result)
            if document.get("document_type") == "product_brochure" and is_promotional_url(document.get("source_url")):
                result.errors.append(f"{doc_label}: a promotional document cannot be the product_brochure "
                                     f"({document.get('source_url')})")
            if document.get("source_url") is None:
                result.warnings.append(f"{doc_label}: source_url missing for {filename} (needs manual entry)")
            if "language" in document and document["language"] not in LANGUAGES:
                result.errors.append(f"{doc_label}: language must be one of {list(LANGUAGES)}, got {document['language']!r}")
            if "scope" in document:
                _check_scope(document["scope"], doc_label, result)
            # Two documents of one product with the same type, language and scope would be indistinguishable.
            variant = json.dumps([document.get("document_type"), document.get("language"), document.get("scope")],
                                 sort_keys=True)
            if variant in variants:
                result.errors.append(f"{doc_label}: same document_type, language and scope as {variants[variant]}")
            variants.setdefault(variant, filename)

    if import_dir is not None:
        present = {p.name.lower(): p.name for p in Path(import_dir).iterdir()
                   if p.is_file() and p.suffix.lower() == ".pdf"}
        result.missing_files = sorted(name for name in seen_files if name not in present)
        result.unlisted_files = sorted(original for name, original in present.items() if name not in seen_files)
    return result


def load_manifest(path, import_dir=None):
    try:
        manifest = json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, ValueError) as error:
        result = ManifestResult({})
        result.errors.append(f"cannot read manifest: {error}")
        return result
    return validate_manifest(manifest, import_dir)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("manifest", type=Path)
    parser.add_argument("--import-dir", type=Path, help="also check that listed PDFs exist (and report unlisted ones)")
    args = parser.parse_args(argv)
    result = load_manifest(args.manifest, args.import_dir)
    for kind in ("errors", "missing_files", "unlisted_files", "warnings"):
        for item in getattr(result, kind):
            print(f"{kind}: {item}")
    products = len(result.manifest.get("products", []))
    print(f"{'Valid' if result.ok else 'Invalid'} manifest: {products} products, {len(result.documents()) if result.ok else 0} documents.")
    return 0 if result.ok and not result.missing_files else 1


if __name__ == "__main__":
    sys.exit(main())
