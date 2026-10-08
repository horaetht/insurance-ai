"""Machine verification pack for hard-filter facts (#66). Read-only and local: it never writes the database and never
approves anything. A human reviewer still decides every fact; this only says which facts are mechanically consistent
with their official source and which need a closer look, so the reviewer can start with the right page.

Input: an export of hard-filter facts with their evidence (JSON: {"facts": [...]}, each fact with fact_id,
product_slug, fact_type, value, conditions, confidence, review_status, source_authority, requires_policy_confirmation,
conflicts_with and evidence [{page_number, evidence_text, source_url, sha256, document_type, active}]), the manifest,
and the folder of locally downloaded official PDFs.

Checks per fact:
  - document: the PDF named by the evidence URL is in the manifest and present locally; its SHA-256 equals the
    stored sha256; the URL is on the official https host; the document is active.
  - text: the stored evidence text is found on the stated page (whitespace-insensitive). A page drawn with CID fonts
    that have no Unicode map cannot be read mechanically: reported as needs_visual_check, never as found.
  - numbers: every number in the stored value appears in the evidence text.
  - gate: a type that requires policy confirmation, backed only by non-contractual evidence, stays blocked even if
    approved.
  - conflicts: any unresolved conflicts relation.

Verdicts: machine_consistent (every check passed) or needs_attention (reasons listed). Neither is a review decision.

    python -m scripts.product_ingestion.facts.machine_verify --facts data/staging/machine-verify/hard-filter-facts.json \
        --manifest data/import/manulife/manifest.json --import-dir data/import/manulife --output data/staging/machine-verify
"""
import argparse
import hashlib
import json
import re
import sys
from collections import Counter, defaultdict
from pathlib import Path
from urllib.parse import urlparse

from scripts.product_ingestion.facts.pages import load_pages

OFFICIAL_HOST = "www.manulife.com.hk"
_SPACE = re.compile(r"\s+")
_NUMBER = re.compile(r"\d+(?:\.\d+)?")


def normalise(text):
    """Whitespace-free text with full-width digits and thousands separators folded, for containment checks."""
    text = text.translate({ord("０") + i: ord("0") + i for i in range(10)})
    text = text.replace("，", ",").replace("–", "-").replace("—", "-").replace("～", "~")
    return _SPACE.sub("", text)


def numbers_in(value):
    """Every number in a JSON value, as text without trailing .0 (booleans are not numbers)."""
    found = []
    if isinstance(value, bool) or value is None:
        return found
    if isinstance(value, (int, float)):
        found.append(str(int(value)) if float(value).is_integer() else str(value))
    elif isinstance(value, dict):
        for item in value.values():
            found.extend(numbers_in(item))
    elif isinstance(value, list):
        for item in value:
            found.extend(numbers_in(item))
    elif isinstance(value, str):
        found.extend(_NUMBER.findall(value))
    return found


def sha256_of(path):
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


class Library:
    """Local official PDFs by file name, loaded once each."""

    def __init__(self, manifest, import_dir):
        self.import_dir = Path(import_dir)
        self.files = {document["filename"]: document for product in manifest["products"] for document in product["documents"]}
        self._pages = {}
        self._sha = {}

    def document(self, url):
        return self.files.get(Path(urlparse(url).path).name)

    def sha(self, filename):
        if filename not in self._sha:
            path = self.import_dir / filename
            self._sha[filename] = sha256_of(path) if path.exists() else None
        return self._sha[filename]

    def page(self, filename, number):
        if filename not in self._pages:
            path = self.import_dir / filename
            try:
                self._pages[filename] = load_pages(path) if path.exists() else None
            except ValueError:
                self._pages[filename] = None
        pages = self._pages[filename]
        if not pages or not 1 <= number <= len(pages):
            return None
        return pages[number - 1]


def verify_fact(fact, library):
    reasons = []
    evidence = fact.get("evidence") or []
    if not evidence:
        reasons.append("no_evidence")
    texts = []
    contractual = False
    for item in evidence:
        url = item.get("source_url") or ""
        parsed = urlparse(url)
        if parsed.scheme != "https" or parsed.hostname != OFFICIAL_HOST:
            reasons.append("source_not_official")
        if item.get("active") is False:
            reasons.append("document_inactive")
        if item.get("document_type") == "policy_provisions":
            contractual = True
        document = library.document(url)
        if document is None:
            reasons.append("document_not_in_manifest")
            continue
        filename = document["filename"]
        local_sha = library.sha(filename)
        if local_sha is None:
            reasons.append("pdf_missing_locally")
            continue
        if local_sha != item.get("sha256"):
            reasons.append("sha256_mismatch")
        page = library.page(filename, int(item.get("page_number") or 0))
        if page is None:
            reasons.append("page_not_found")
            continue
        text = item.get("evidence_text") or ""
        texts.append(text)
        if page.cid_fonts_without_unicode:
            reasons.append("needs_visual_check")  # page text cannot be read mechanically
            continue
        if normalise(text) not in normalise(page.text) and normalise(text) not in normalise(page.layout or ""):
            reasons.append("evidence_text_not_on_page")
    joined = normalise(" ".join(texts)).replace(",", "")
    missing = [number for number in numbers_in(fact.get("value")) if number not in joined]
    if missing:
        reasons.append("value_numbers_not_in_evidence")
    if fact.get("requires_policy_confirmation") and fact.get("source_authority") != "contractual" and not contractual:
        reasons.append("policy_confirmation_pending")
    if fact.get("conflicts_with"):
        reasons.append("unresolved_conflict")
    if fact.get("conditions"):
        reasons.append("conditional")  # a condition must be read by the reviewer; matching never confirms it
    unique = sorted(set(reasons))
    blocking = [reason for reason in unique if reason != "conditional"]
    return {
        "fact_id": fact.get("fact_id"),
        "product_slug": fact.get("product_slug"),
        "fact_type": fact.get("fact_type"),
        "review_status": fact.get("review_status"),
        "confidence": fact.get("confidence"),
        "pages": sorted({item.get("page_number") for item in evidence}),
        "missing_numbers": missing,
        "verdict": "needs_attention" if blocking else "machine_consistent",
        "reasons": unique,
    }


def verify(export, manifest, import_dir):
    library = Library(manifest, import_dir)
    results = [verify_fact(fact, library) for fact in export.get("facts", [])]
    by_product = defaultdict(Counter)
    for result in results:
        by_product[result["product_slug"]][result["verdict"]] += 1
        for reason in result["reasons"]:
            by_product[result["product_slug"]][f"reason:{reason}"] += 1
    return {
        "notice": "Machine verification only. Not a review decision: no fact is approved by this report.",
        "facts": results,
        "products": {slug: dict(sorted(counter.items())) for slug, counter in sorted(by_product.items())},
        "totals": dict(Counter(result["verdict"] for result in results)),
    }


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--facts", type=Path, required=True)
    parser.add_argument("--manifest", type=Path, required=True)
    parser.add_argument("--import-dir", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args(argv)
    export = json.loads(args.facts.read_text(encoding="utf-8"))
    manifest = json.loads(args.manifest.read_text(encoding="utf-8"))
    report = verify(export, manifest, args.import_dir)
    args.output.mkdir(parents=True, exist_ok=True)
    (args.output / "machine-verify-report.json").write_text(json.dumps(report, ensure_ascii=False, indent=1), encoding="utf-8")
    for slug, counts in report["products"].items():
        print(slug, json.dumps(counts, ensure_ascii=False))
    print("totals", json.dumps(report["totals"]))
    return 0


if __name__ == "__main__":
    sys.exit(main())
