"""Manulife HK catalog discovery → normalised JSON for human review.

    python -m scripts.product_ingestion.manulife.discover --offline-dir <saved pages> --output <file>
    python -m scripts.product_ingestion.manulife.discover --live --output <file> [--max-products 20]

Reads the product index and each product page and lists the official document links found there.
It does not write to any database, publish anything, download PDFs, or extract coverage facts.
Write the output outside Git (e.g. data/raw/, which is ignored).
"""
import argparse
import json
import sys
from datetime import datetime, timezone
from pathlib import Path

from scripts.product_ingestion.fetch import HttpFetcher, OfflineFetcher
from scripts.product_ingestion.manulife.parser import DOCUMENT_TYPES, INDEX_URL, parse_index, parse_product_page
from scripts.product_ingestion.urls import is_allowed

SCHEMA_VERSION = 1
INSURER = {"slug": "manulife-hk", "name_en": "Manulife Hong Kong", "name_zh_hk": "宏利香港"}
NOTICE = ("Discovery output only: names, URLs and document links for human review. Not verified product "
          "facts; marketing copy is not captured. Document types are keyword guesses (see classification_basis).")


def discover(fetcher, *, mode, index_url=INDEX_URL, max_products=20, now=None):
    now = now or datetime.now(timezone.utc)
    diagnostics = {"errors": [], "warnings": [], "skipped_external_links": set()}
    output = {
        "schema_version": SCHEMA_VERSION,
        "generated_at": now.isoformat(timespec="seconds"),
        "mode": mode,
        "index_url": index_url,
        "review_status": "unreviewed",
        "notice": NOTICE,
        "insurer": INSURER,
        "products": [],
        "diagnostics": diagnostics,
    }

    index = fetcher.get(index_url)
    if not index.ok:
        diagnostics["errors"].append({"url": index.url, "error": index.error})
        return _finish(output, fetcher)
    found = parse_index(index.text, index.url)
    diagnostics["skipped_external_links"].update(found["skipped_external"])
    product_urls = found["product_urls"]
    if not product_urls:
        diagnostics["warnings"].append(
            "index_has_no_product_links: the list may be rendered by JavaScript or the layout changed")
    if len(product_urls) > max_products:
        diagnostics["warnings"].append(f"truncated: {len(product_urls)} product links, read {max_products}")
    diagnostics["product_links_found"] = len(product_urls)

    for url in product_urls[:max_products]:
        page = fetcher.get(url)
        if not page.ok:
            diagnostics["errors"].append({"url": page.url, "error": page.error})
            output["products"].append(_unavailable(url, page.error))
            continue
        try:
            product = parse_product_page(page.text, url)
        except Exception as error:  # a malformed page must not stop the run
            diagnostics["errors"].append({"url": url, "error": f"parse_error:{type(error).__name__}"})
            output["products"].append(_unavailable(url, "parse_error"))
            continue
        diagnostics["skipped_external_links"].update(product.pop("skipped_external"))
        product["fetch_status"] = "ok"
        output["products"].append(product)
    return _finish(output, fetcher)


def _unavailable(url, error):
    return {
        "slug": None, "name_zh_hk": None, "name_en": None, "name_source": None, "category": None,
        "subcategory": None, "official_product_url": url, "page_language": None, "alternate_urls": {},
        "documents": [], "warnings": [f"page_unavailable:{error}"], "fetch_status": "error",
    }


def _finish(output, fetcher):
    diagnostics = output["diagnostics"]
    diagnostics["skipped_external_links"] = sorted(diagnostics["skipped_external_links"])
    diagnostics["requests_made"] = fetcher.requests_made  # includes robots.txt and retries
    return output


def check_output(output):
    """Structural checks on discovery output. Raises ValueError on the first problem."""
    for key in ("schema_version", "insurer", "products", "diagnostics", "review_status"):
        if key not in output:
            raise ValueError(f"missing {key}")
    if output["review_status"] != "unreviewed":
        raise ValueError("discovery output is never reviewed")
    for product in output["products"]:
        if not is_allowed(product["official_product_url"]):
            raise ValueError(f"off-domain product {product['official_product_url']}")
        urls = [document["source_url"] for document in product["documents"]]
        if len(urls) != len(set(urls)):
            raise ValueError(f"duplicate document in {product['official_product_url']}")
        for document in product["documents"]:
            if document["document_type"] not in DOCUMENT_TYPES:
                raise ValueError(f"unknown document_type {document['document_type']}")
            if not is_allowed(document["source_url"]):
                raise ValueError(f"off-domain document {document['source_url']}")
            if document["document_type"] != "other" and not document["classification_basis"]:
                raise ValueError(f"classified without a basis: {document['source_url']}")


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--live", action="store_true", help="fetch from www.manulife.com.hk (polite, rate limited)")
    source.add_argument("--offline-dir", type=Path, help="folder with pages.json and pages saved from a browser")
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--max-products", type=int, default=20)
    args = parser.parse_args(argv)

    fetcher = HttpFetcher() if args.live else OfflineFetcher(args.offline_dir)
    output = discover(fetcher, mode="live" if args.live else "offline", max_products=args.max_products)
    check_output(output)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(output, ensure_ascii=False, indent=2) + "\n", encoding="utf-8", newline="\n")

    documents = sum(len(product["documents"]) for product in output["products"])
    print(f"{len(output['products'])} products, {documents} documents, "
          f"{len(output['diagnostics']['errors'])} errors → {args.output}")
    return 1 if output["diagnostics"]["errors"] and not output["products"] else 0


if __name__ == "__main__":
    sys.exit(main())
