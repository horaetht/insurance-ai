"""Development-only Product Catalog draft writer (#27): manifest + importer JSON → Supabase draft records.

    python -m scripts.product_ingestion.manulife.write_catalog --preflight-only   # local checks, no network
    python -m scripts.product_ingestion.manulife.write_catalog --dry-run          # plan on Development, no writes
    python -m scripts.product_ingestion.manulife.write_catalog --apply            # write drafts to Development
        [--input data/staging/manulife-import/import-results.json] [--manifest data/import/manulife/manifest.json]
        [--batch-output <file>]

One mode is required; nothing is written without --apply. Before any network request:
  1. preflight (all-or-nothing): every record must be importable, or nothing is sent;
  2. Development guard: SUPABASE_PROJECT_REF and EXPECTED_SUPABASE_PROJECT_REF must both equal the committed
     supabase/development-project.json ref (and the Supabase CLI linked ref, if any); SUPABASE_SECRET_KEY must
     be set. The URL is built from that ref only. The key is read from the environment and never printed.
The database side (supabase/migrations/20261005120000_product_catalog_import_functions.sql) plans or applies
the batch in a single transaction. Records are created as draft / needs_review; nothing is published.
"""
import argparse
import json
import os
import re
import sys
import unicodedata
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import Request, urlopen

from scripts.product_ingestion.manulife import INSURER
from scripts.product_ingestion.manulife import taxonomy
from scripts.product_ingestion.manulife.manifest import load_manifest
from scripts.product_ingestion.urls import canonicalize, is_allowed

DEFAULT_INPUT = Path("data/staging/manulife-import/import-results.json")
DEFAULT_MANIFEST = Path("data/import/manulife/manifest.json")
DEVELOPMENT_CONFIG = Path("supabase/development-project.json")
LINKED_REF = Path("supabase/.temp/project-ref")
IMPORT_RESULTS_SCHEMA = 2
BATCH_SCHEMA_VERSION = 1
OFFICIAL_WEBSITE = "https://www.manulife.com.hk"
PLAN_FUNCTION = "product_catalog_plan_import"
APPLY_FUNCTION = "product_catalog_apply_import"
HTTP_TIMEOUT_SECONDS = 60

# Document types whose own document code labels the product version (#34). A product version is the product as
# marketed (the brochure's MKT code and date); policy provisions, premium tables and the like attach to that
# version, and their own codes (e.g. a VHIS certified plan number) are document identity, never a version label.
VERSION_DOCUMENT_TYPES = ("product_brochure",)

_SLUG = re.compile(r"^[a-z0-9]+(-[a-z0-9]+)*$")
_SHA256 = re.compile(r"^[0-9a-f]{64}$")
_REF = re.compile(r"^[a-z0-9]{20}$")


class GuardError(Exception):
    """The target is not the configured Development project, or credentials are missing."""


# ---------------------------------------------------------------------------------------------------
# Slugs

def slug_from_url(url):
    """Final path segment of an official product page URL: lower-case, no .html, no query/fragment/slash."""
    if not isinstance(url, str) or not url.strip():
        return None
    segment = urlsplit(url.strip()).path.rstrip("/").rsplit("/", 1)[-1].lower()
    segment = segment[:-5] if segment.endswith(".html") else segment
    return segment if _SLUG.match(segment) else None


def slug_from_name(name_en):
    """Fallback only: the English product name, normalised to ASCII words joined by hyphens."""
    if not isinstance(name_en, str):
        return None
    ascii_name = unicodedata.normalize("NFKD", name_en).encode("ascii", "ignore").decode().lower()
    slug = re.sub(r"[^a-z0-9]+", "-", ascii_name).strip("-")
    return slug if _SLUG.match(slug) else None


def derive_slug(product):
    """(slug, source). Never from the Chinese name; None when no usable source exists."""
    if product.get("product_page_url"):
        return slug_from_url(product["product_page_url"]), "product_page_url"
    if product.get("product_name_en_hk"):
        return slug_from_name(product["product_name_en_hk"]), "product_name_en_hk"
    return None, None


# ---------------------------------------------------------------------------------------------------
# Preflight

def _official_https(url):
    return isinstance(url, str) and url.startswith("https://") and is_allowed(canonicalize(url) or "")


def preflight(results, manifest):
    """All-or-nothing checks. Returns (batch, blockers, warnings); batch is None when anything is blocked."""
    blockers, warnings = [], []

    def block(where, reason):
        blockers.append({"where": where, "blocker": reason})

    if not manifest.ok:
        for error in manifest.errors:
            block("manifest", f"invalid_manifest: {error}")
        return None, blockers, warnings
    if results.get("schema_version") != IMPORT_RESULTS_SCHEMA:
        block("import_results", f"schema_version must be {IMPORT_RESULTS_SCHEMA} (importer v2)")
        return None, blockers, warnings

    listed = manifest.documents()
    records = {record["filename"].lower(): record for record in results.get("records", [])}
    for name in sorted(set(listed) - set(records)):
        block(name, "manifest_document_not_imported: run the importer")

    products = {}  # id(manifest product) → batch product
    slugs = {}
    for filename, record in sorted(records.items()):
        where = record["filename"]
        entry = listed.get(filename)
        if entry is None:
            block(where, "not_in_manifest")
            continue
        manifest_product, manifest_document = entry
        product, document = record.get("product") or {}, record.get("document") or {}

        if record.get("status") == "error" or record.get("error"):
            block(where, f"importer_error: {record.get('error')}")
        for reason in record.get("db_import_blockers") or []:
            block(where, f"importer_blocker: {reason}")
        # The results must describe the manifest as it is now; edits after the import make them stale.
        expected = {
            "name_zh_hk": manifest_product.get("product_name_zh_hk"), "name_en_hk": manifest_product.get("product_name_en_hk"),
            "category": manifest_product.get("category"), "subcategory": manifest_product.get("subcategory"),
            "product_page_url": manifest_product.get("product_page_url"),
        }
        stale = [key for key, value in expected.items() if product.get(key) != value]
        if document.get("type") != manifest_document["document_type"]:
            stale.append("document_type")
        if document.get("source_url") != manifest_document.get("source_url"):
            stale.append("source_url")
        if document.get("manifest_language") != manifest_document.get("language"):
            stale.append("language")
        if document.get("scope") != manifest_document.get("scope"):
            stale.append("scope")
        if stale:
            block(where, f"import_results_stale: {','.join(stale)} differ from the manifest; re-run the importer")
        if product.get("identity_source") != "manifest":
            block(where, "identity_not_from_manifest")
        identity = (product.get("identity_check") or {}).get("status")
        if identity in ("mismatch", "unverified") or identity is None:
            block(where, f"identity_{identity}")
        elif identity == "partial_match":
            warnings.append(f"{where}: identity partial_match (one name not found in the PDF text)")
        if document.get("type_check") == "conflict":
            block(where, "document_type_conflict")
        if not _SHA256.match(record.get("sha256") or ""):
            block(where, "sha256_missing")
        if not _official_https(manifest_document.get("source_url")):
            block(where, "source_url_missing_or_not_official_https")
        page_url = manifest_product.get("product_page_url")
        if page_url is not None and not _official_https(page_url):
            block(where, "product_page_url_not_official_https")
        if manifest_product.get("category") is None or manifest_product.get("subcategory") is None:
            block(where, "category_or_subcategory_missing")
        for problem in taxonomy.check(manifest_product.get("category"), manifest_product.get("subcategory")):
            block(where, f"taxonomy: {problem}")
        # A version-defining document must carry its code (it labels the version). Other documents are identified
        # by source_url + SHA-256 + manifest metadata (type, language, scope) and need no marketing code.
        version_defining = manifest_document["document_type"] in VERSION_DOCUMENT_TYPES
        if version_defining and not document.get("document_code"):
            block(where, "document_code_missing")
        if document.get("language") not in ("zh-HK", "en-HK", None):
            block(where, f"language_not_canonical: {document.get('language')}")

        slug, slug_source = derive_slug(manifest_product)
        if slug is None:
            block(where, "slug_unresolved: needs product_page_url or an English name")
            continue
        if slug_source != "product_page_url":
            warnings.append(f"{where}: slug {slug!r} from the English name (no product_page_url)")
        if slugs.setdefault(slug, id(manifest_product)) != id(manifest_product):
            block(where, f"duplicate_slug: {slug}")
            continue
        batch_product = products.setdefault(id(manifest_product), {
            "slug": slug,
            "name_en": manifest_product.get("product_name_en_hk"),
            "name_zh_hk": manifest_product.get("product_name_zh_hk"),
            "category": manifest_product.get("category"),
            "subcategory": manifest_product.get("subcategory"),
            "official_product_url": page_url,
            "version_label": None,
            "documents": [],
            "_versions": set(),
        })
        if version_defining:
            batch_product["_versions"].add(document.get("document_version"))
        batch_product["documents"].append({
            "document_type": manifest_document["document_type"],
            "title": document.get("metadata_title"),
            "language": document.get("language"),
            "source_url": manifest_document.get("source_url"),
            "sha256": record.get("sha256"),
        })

    batch_products = []
    for product in products.values():
        versions = product.pop("_versions") - {None}
        # One version-defining document version per product → that label, shared by all its documents; otherwise
        # leave it for review (the database plan reports the version as unresolved).
        if len(versions) == 1:
            product["version_label"] = next(iter(versions))
        else:
            warnings.append(f"{product['slug']}: version unresolved "
                            f"({sorted(versions) or f'no {VERSION_DOCUMENT_TYPES[0]} document_version'})")
        product["documents"].sort(key=lambda document: document["source_url"])
        batch_products.append(product)
    batch_products.sort(key=lambda product: product["slug"])

    if blockers:
        return None, blockers, warnings
    batch = {"schema_version": BATCH_SCHEMA_VERSION,
             "insurer": {**INSURER, "official_website": OFFICIAL_WEBSITE},
             "products": batch_products}
    return batch, blockers, warnings


# ---------------------------------------------------------------------------------------------------
# Development guard and transport

def resolve_target(env, config_path=DEVELOPMENT_CONFIG, linked_path=LINKED_REF):
    """Returns (project_ref, secret_key) or raises GuardError. Never includes the key in a message."""
    try:
        development_ref = json.loads(Path(config_path).read_text(encoding="utf-8"))["project_ref"]
    except (OSError, ValueError, KeyError) as error:
        raise GuardError(f"cannot read the Development project config {config_path}: {type(error).__name__}") from error
    if not _REF.match(development_ref or ""):
        raise GuardError("the Development project config has no valid project_ref")
    expected = env.get("EXPECTED_SUPABASE_PROJECT_REF")
    target = env.get("SUPABASE_PROJECT_REF")
    if not expected or not target:
        raise GuardError("set SUPABASE_PROJECT_REF and EXPECTED_SUPABASE_PROJECT_REF to the Development project ref")
    if expected != development_ref:
        raise GuardError(f"EXPECTED_SUPABASE_PROJECT_REF {expected!r} is not the Development project {development_ref!r}")
    if target != expected:
        raise GuardError(f"SUPABASE_PROJECT_REF {target!r} does not match EXPECTED_SUPABASE_PROJECT_REF {expected!r}")
    linked = Path(linked_path)
    if linked.is_file() and linked.read_text(encoding="utf-8").strip() != target:
        raise GuardError("the Supabase CLI is linked to a different project than SUPABASE_PROJECT_REF")
    secret = env.get("SUPABASE_SECRET_KEY")
    if not secret:
        raise GuardError("SUPABASE_SECRET_KEY is not set (server/local environment only; never VITE_*, never committed)")
    return target, secret


def http_rpc(project_ref, secret, function, payload, timeout=HTTP_TIMEOUT_SECONDS):
    """POST /rest/v1/rpc/<function> on https://<ref>.supabase.co. Returns (status, parsed JSON body)."""
    headers = {"apikey": secret, "Content-Type": "application/json", "Accept": "application/json"}
    if secret.startswith("eyJ"):  # legacy JWT service_role key
        headers["Authorization"] = f"Bearer {secret}"
    request = Request(f"https://{project_ref}.supabase.co/rest/v1/rpc/{function}", method="POST", headers=headers,
                      data=json.dumps(payload, ensure_ascii=False).encode("utf-8"))
    try:
        with urlopen(request, timeout=timeout) as response:  # noqa: S310 - host is built from the guarded ref
            return response.status, json.loads(response.read() or b"null")
    except HTTPError as error:
        try:
            body = json.loads(error.read() or b"null")
        except ValueError:
            body = None
        return error.code, body
    except (URLError, TimeoutError, OSError) as error:
        return None, {"message": f"network error: {type(error).__name__}"}


# ---------------------------------------------------------------------------------------------------
def summarise_plan(plan, out):
    def count(items):
        tally = {}
        for item in items:
            tally[item["action"]] = tally.get(item["action"], 0) + 1
        return tally

    print(f"  insurer {plan['insurer']['slug']}: {plan['insurer']['action']}", file=out)
    for key in ("products", "versions", "documents", "sources"):
        print(f"  {key}: {count(plan[key])}", file=out)
        for item in plan[key]:
            label = item.get("slug") or item.get("product")
            detail = item.get("version_label") or item.get("source_type") or ""
            target = item.get("source_url") or ""
            print(f"    - {item['action']:<10} {label} {detail} {target}".rstrip(), file=out)
    for blocker in plan.get("blockers", []):
        print(f"  BLOCKER: {json.dumps(blocker, ensure_ascii=False)}", file=out)


def main(argv=None, env=None, transport=http_rpc, out=sys.stdout, err=sys.stderr):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--preflight-only", action="store_true", help="local checks only; no credentials, no network")
    mode.add_argument("--dry-run", action="store_true", help="plan against Development; zero writes")
    mode.add_argument("--apply", action="store_true", help="write draft records to Development")
    parser.add_argument("--input", type=Path, default=DEFAULT_INPUT)
    parser.add_argument("--manifest", type=Path, default=DEFAULT_MANIFEST)
    parser.add_argument("--batch-output", type=Path, help="also write the batch payload to this file")
    args = parser.parse_args(argv)
    env = os.environ if env is None else env

    try:
        results = json.loads(args.input.read_text(encoding="utf-8"))
    except (OSError, ValueError) as error:
        print(f"cannot read import results {args.input}: {type(error).__name__}", file=err)
        return 2
    batch, blockers, warnings = preflight(results, load_manifest(args.manifest))
    for warning in warnings:
        print(f"warning: {warning}", file=out)
    if blockers:
        print(f"Preflight blocked ({len(blockers)}); nothing sent to the database:", file=err)
        for blocker in blockers:
            print(f"  {blocker['where']}: {blocker['blocker']}", file=err)
        return 1
    print(f"Preflight passed: {len(batch['products'])} products, "
          f"{sum(len(p['documents']) for p in batch['products'])} documents.", file=out)
    for product in batch["products"]:
        print(f"  {product['slug']}: {product['name_zh_hk']} / {product['name_en']} "
              f"[{product['category']}/{product['subcategory']}] version={product['version_label']}", file=out)
    if args.batch_output:
        args.batch_output.parent.mkdir(parents=True, exist_ok=True)
        args.batch_output.write_text(json.dumps(batch, ensure_ascii=False, indent=2) + "\n", encoding="utf-8", newline="\n")
    if args.preflight_only:
        return 0

    try:
        project_ref, secret = resolve_target(env)
    except GuardError as error:
        print(f"Refused: {error}", file=err)
        return 2
    function = APPLY_FUNCTION if args.apply else PLAN_FUNCTION
    print(f"Target: Supabase Development project {project_ref} ({'APPLY' if args.apply else 'dry-run, no writes'})", file=out)
    status, body = transport(project_ref, secret, function, {"p_batch": batch})
    if status != 200 or not isinstance(body, dict):
        message = body if isinstance(body, dict) else {}
        print(f"Database call failed ({status}): {message.get('message')} {message.get('details') or ''}".rstrip(),
              file=err)
        return 1
    summarise_plan(body, out)
    if body.get("blockers"):
        print("Blocked by the database plan; nothing written.", file=err)
        return 1
    print("Applied." if args.apply else "Dry run only: nothing was written.", file=out)
    return 0


if __name__ == "__main__":
    sys.exit(main())
