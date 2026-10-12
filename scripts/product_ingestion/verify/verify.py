"""Machine verification engine (#73): verdicts for exported hard-condition facts against the local official PDFs.

    python -m scripts.product_ingestion.verify.verify --facts data/staging/machine-verify/hard-filter-facts.json \
        --manifest data/import/manulife/manifest.json --import-dir data/import/manulife \
        --output data/staging/machine-verify/mv-verdicts.json

Read-only and local: it writes a JSON file of verdicts. Recording them in the database is a separate, planned step
(scripts/product_ingestion/verify/record.py). See rules.py for what each verdict means.
"""
import argparse
import hashlib
import json
import re
import sys
from collections import defaultdict
from pathlib import Path
from urllib.parse import urlparse

from scripts.product_ingestion.verify import feature_rules, rules
from scripts.product_ingestion.verify.layout import PageLayout
from scripts.product_ingestion.verify.rules import Verdict, canonical, squash

OFFICIAL_HOST = "www.manulife.com.hk"
ROW_TYPES = ("entry_age", "coverage_term", "policy_currency", "minimum_nominal_amount", "premium_frequency", "payment_currencies")
MATRIX_TYPES = ("premium_frequency", "minimum_premium")  # from the minimum-premium matrix when the brochure has one (#76)


class Library:
    """Local official PDFs: file → product, hash, page layouts, full text. Loaded once each."""

    def __init__(self, manifest, import_dir):
        self.import_dir = Path(import_dir)
        self.documents = {}
        for product in manifest["products"]:
            for document in product["documents"]:
                self.documents[document["filename"]] = {"product": product, "document": document}
        self._pdfs, self._layouts, self._sha, self._text, self._raw, self._flow = {}, {}, {}, {}, {}, {}

    def filename(self, url):
        return Path(urlparse(url).path).name

    def sha(self, filename):
        if filename not in self._sha:
            path = self.import_dir / filename
            self._sha[filename] = hashlib.sha256(path.read_bytes()).hexdigest() if path.exists() else None
        return self._sha[filename]

    def pdf(self, filename):
        if filename not in self._pdfs:
            import pdfplumber
            path = self.import_dir / filename
            self._pdfs[filename] = pdfplumber.open(path) if path.exists() else None
        return self._pdfs[filename]

    def page(self, filename, number, max_x=None):
        key = (filename, number, max_x)
        if key not in self._layouts:
            pdf = self.pdf(filename)
            self._layouts[key] = PageLayout(pdf.pages[number - 1], max_x=max_x) if pdf and 1 <= number <= len(pdf.pages) else None
        return self._layouts[key]

    def page_count(self, filename):
        pdf = self.pdf(filename)
        return len(pdf.pages) if pdf else 0

    def text(self, filename):
        if filename not in self._text:
            self._text[filename] = [squash(self.page(filename, n).text) if self.page(filename, n) else "" for n in range(1, self.page_count(filename) + 1)]
        return self._text[filename]

    def flow_text(self, filename, number):
        """One page's text in content-stream order, only what is drawn inside the visible page box (mv-1.2, #85).

        Content order keeps a column's sentences together where line geometry would interleave two columns; the crop
        drops the facing page of a spread that some brochures carry outside the box. Squashed like every other text.
        """
        key = (filename, number)
        if key not in self._flow:
            pdf = self.pdf(filename)
            page = pdf.pages[number - 1] if pdf and 1 <= number <= len(pdf.pages) else None
            self._flow[key] = squash(page.within_bbox(page.bbox).extract_text(use_text_flow=True)) if page is not None else ""
        return self._flow[key]

    def raw_text(self, filename):
        """Whole-document text from pypdf: a second, independent reader (it also reads rotated footer text)."""
        if filename not in self._raw:
            from pypdf import PdfReader
            path = self.import_dir / filename
            self._raw[filename] = "".join((page.extract_text() or "") for page in PdfReader(path).pages) if path.exists() else ""
        return self._raw[filename]

    def brochure_of(self, filename):
        """The product brochure that belongs to the same manifest product as this file, or None."""
        entry = self.documents.get(filename)
        if entry is None:
            return None
        return next((d["filename"] for d in entry["product"]["documents"] if d["document_type"] == "product_brochure"), None)

    def close(self):
        for pdf in self._pdfs.values():
            if pdf:
                pdf.close()


class Layouts:
    """Adapter for rules.find_row: pages, with a right-hand clip for two-column pages (stacked layout)."""

    def __init__(self, library, max_x=None):
        self.library, self.max_x = library, max_x

    def page(self, document, number):
        return self.library.page(document, number, self.max_x)


# ---------------------------------------------------------------------------------------------------------------

def document_checks(fact, library):
    """Reasons a fact's evidence documents fail the source rules (empty when they pass)."""
    reasons = []
    if not fact.get("evidence"):
        return ["no_evidence"]
    for item in fact["evidence"]:
        url = item.get("source_url") or ""
        parsed = urlparse(url)
        filename = library.filename(url)
        entry = library.documents.get(filename)
        if parsed.scheme != "https" or parsed.hostname != OFFICIAL_HOST:
            reasons.append("source_not_official")
        if item.get("active") is False:
            reasons.append("document_inactive")
        if entry is None:
            reasons.append("document_not_in_manifest")
            continue
        if entry["product"]["product_name_zh_hk"] != fact.get("product_name"):
            reasons.append("document_of_another_product")
        local = library.sha(filename)
        if local is None:
            reasons.append("pdf_missing_locally")
        elif local != item.get("sha256"):
            reasons.append("sha256_mismatch")
        scope = entry["document"].get("scope") or {}
        if not local:
            continue
        if entry["document"]["document_type"] == "product_brochure":
            # The version label (document code and month) is printed in the brochure itself.
            label = fact.get("version_label") or ""
            if not label or label not in library.raw_text(filename):
                reasons.append("version_label_not_in_document")
        elif scope.get("certified_plan_number"):
            # Provisions print the product's certification root; the brochure lists the full plan number.
            number = scope["certified_plan_number"]
            brochure = library.brochure_of(filename)
            if number.split("-")[0] not in "".join(library.text(filename)) or not brochure or number not in "".join(library.text(brochure)):
                reasons.append("certified_plan_number_not_confirmed")
    return sorted(set(reasons))


def evidence_locations(fact):
    return [(Path(urlparse(e["source_url"]).path).name, int(e["page_number"])) for e in fact.get("evidence", [])]


def find_row_for(fact_type, facts, library):
    """The first summary-table row of this type on the facts' evidence pages, else anywhere in the same documents."""
    candidates = []
    for fact in facts:
        for location in evidence_locations(fact):
            if location not in candidates:
                candidates.append(location)
    documents = []
    for filename, _ in candidates:
        if filename not in documents:
            documents.append(filename)
    for filename in documents:
        for number in range(1, library.page_count(filename) + 1):
            if (filename, number) not in candidates:
                candidates.append((filename, number))
    first = None
    for filename, number in candidates:
        for max_x in (None, 300.0):  # full width, then the left column of a two-column page (stacked layout)
            row = rules.find_row(Layouts(library, max_x), fact_type, filename, number)
            if row is None:
                continue
            parsed = rules.payment_term_entries(row) if fact_type == "premium_payment_term" else rules.expected_entries(row)
            if parsed is not None:
                return row
            first = first or row
    return first


def entry_key(conditions, value):
    return repr((sorted((conditions or {}).items()), canonical(value)))


def verify_row_type(fact_type, facts, library):
    """Verdicts for all facts of one row type in one product, judged together (completeness)."""
    row = find_row_for(fact_type, facts, library)
    if row is None:
        return {f["fact_id"]: Verdict("exception", ["summary_row_not_found"], method=f"row:{fact_type}") for f in facts}
    expected = rules.payment_term_entries(row) if fact_type == "premium_payment_term" else rules.expected_entries(row)
    location = dict(row.location, cells=[c[0] for c in row.cells])
    if expected is None:
        return {f["fact_id"]: Verdict("exception", ["summary_row_not_parsed"], [location], f"row:{fact_type}") for f in facts}
    return judge(fact_type, facts, expected, location, f"row:{fact_type}", row.location["source"] in ("ruled_table", "line_geometry"))


def find_matrix_for(facts, library):
    """The minimum-premium matrix on the facts' evidence pages, else anywhere in the same documents (#76)."""
    candidates = list(dict.fromkeys(loc for fact in facts for loc in evidence_locations(fact)))
    for filename in list(dict.fromkeys(f for f, _ in candidates)):
        candidates += [(filename, n) for n in range(1, library.page_count(filename) + 1) if (filename, n) not in candidates]
    for filename, number in candidates:
        matrix = rules.find_matrix(Layouts(library), filename, number)
        if matrix is not None:
            return matrix
    return None


def verify_matrix_type(fact_type, facts, library, matrix, policy_currencies):
    """The matrix must list exactly the product's policy currencies (each policy_currency fact), else nothing passes."""
    listed = {a["currency"] for _t, _f, amounts in matrix.cells for a in amounts}
    if not policy_currencies or any(set(c) != listed for c in policy_currencies):
        return {f["fact_id"]: Verdict("exception", ["matrix_currencies_differ_from_policy_currency"], [matrix.location], f"matrix:{fact_type}")
                for f in facts}
    return judge(fact_type, facts, rules.matrix_entries(matrix, fact_type), matrix.location, f"matrix:{fact_type}", True)


def judge(fact_type, facts, expected, location, method, refutable):
    """Verdicts for all facts of one type against what the source supports, judged together (completeness)."""
    expected_keys = {entry_key(c, v): (c, v) for c, v in expected}
    stored = {f["fact_id"]: entry_key(f.get("conditions"), f["value"]) for f in facts}
    supported = {fid for fid, key in stored.items() if key in expected_keys}
    missing = [expected_keys[k] for k in expected_keys if k not in set(stored.values())]
    verdicts = {}
    for fact in facts:
        fid = fact["fact_id"]
        if fid in supported:
            if missing:
                verdicts[fid] = Verdict("exception", ["row_has_variants_not_stored:" + json.dumps(missing, ensure_ascii=False)], [location], method)
            else:
                verdicts[fid] = Verdict("verified", [], [location], method)
            continue
        same_conditions = [v for c, v in expected if (c or {}) == (fact.get("conditions") or {})]
        if same_conditions and refutable:
            verdicts[fid] = Verdict("refuted", ["summary_row_gives:" + json.dumps(same_conditions, ensure_ascii=False)], [location], method)
        else:
            verdicts[fid] = Verdict("exception", ["not_supported_by_row"], [location], method)
    return verdicts


# ---------------------------------------------------------------------------------------------------------------
# Text rules (no table row): each returns a Verdict for one fact.

def _pages_text(fact, library):
    return [(f, n, library.text(f)[n - 1]) for f, n in evidence_locations(fact) if library.sha(f) and 1 <= n <= library.page_count(f)]


def _doc_text(fact, library):
    out = []
    for filename in dict.fromkeys(f for f, _ in evidence_locations(fact)):
        if library.sha(filename):
            out.extend((filename, n, t) for n, t in enumerate(library.text(filename), start=1))
    return out


def verify_savings_component(fact, library):
    found = {}
    for filename, number, text in _doc_text(fact, library):
        for match in re.finditer(r"(本產品|本計劃)[」）]*(是一份)?(具有|沒有)儲蓄成[分份]", text):
            found.setdefault(match.group(3) == "具有", []).append({"document": filename, "page": number, "text": match.group(0)})
    if len(found) != 1:
        return Verdict("exception", ["savings_statement_" + ("missing" if not found else "contradictory")], method="text:savings_component")
    value, locations = next(iter(found.items()))
    ok = fact["value"] == {"value": value}
    return Verdict("verified" if ok else "refuted", [] if ok else [f"document_states:{value}"], locations[:3], "text:savings_component")


def verify_age_basis(fact, library):
    hits = []
    for filename, number, text in _doc_text(fact, library):
        for phrase, code in rules.AGE_BASES.items():
            if phrase in text:
                hits.append((code, phrase, {"document": filename, "page": number, "text": phrase}))
    codes = {h[0] for h in hits}
    if len(codes) != 1:
        return Verdict("exception", ["age_basis_" + ("missing" if not codes else "contradictory")], method="text:age_basis")
    code = codes.pop()
    ok = fact["value"].get("value") == code and any(h[1] == fact["value"].get("label_zh") for h in hits)
    return Verdict("verified" if ok else "exception", [] if ok else ["label_or_value_differs"], [h[2] for h in hits][:3], "text:age_basis")


def verify_product_type(fact, library):
    label = fact["value"].get("label_zh")
    expected = rules.PRODUCT_TYPES.get(label)
    if expected is None or fact["value"].get("value") != expected:
        return Verdict("exception", ["product_type_label_unknown"], method="text:product_type")
    for filename, number, text in _pages_text(fact, library):
        if label in text and (expected != "critical_illness_lump_sum" or "一筆過" in text):
            return Verdict("verified", [], [{"document": filename, "page": number, "text": label}], "text:product_type")
    return Verdict("exception", ["label_not_on_evidence_page"], method="text:product_type")


def verify_issue_region(fact, library):
    regions, locations = set(), []
    for filename, number, text in _doc_text(fact, library):
        for name in re.findall(r"如保單於(香港|澳門)簽發", text):
            regions.add(rules.REGIONS[name])
            locations.append({"document": filename, "page": number, "text": f"如保單於{name}簽發"})
    if not regions:
        return Verdict("exception", ["issue_region_statements_missing"], method="text:issue_region")
    ok = sorted(fact["value"].get("options", [])) == sorted(regions)
    return Verdict("verified" if ok else "exception", [] if ok else ["regions_in_document:" + ",".join(sorted(regions))], locations[:4], "text:issue_region")


def verify_annuity_type(fact, library):
    name = fact.get("product_name") or ""
    ok = fact["value"] == {"value": "immediate"} and "即期年金" in name
    return Verdict("verified" if ok else "exception", [] if ok else ["not_an_immediate_annuity_name"], [{"document": "manifest", "text": name}], "text:annuity_type")


def verify_plan_options(fact, library):
    base = re.escape(fact.get("product_name") or "")
    names, locations = [], []
    for filename, number, text in _pages_text(fact, library):
        for name in re.findall(base + r"[（(](\S{2})[)）]", text):
            if name not in names:
                names.append(name)
                locations.append({"document": filename, "page": number, "text": f"（{name}）"})
    if not names:
        return Verdict("exception", ["plan_names_not_found"], method="text:plan_options")
    ok = sorted(fact["value"].get("options_zh", [])) == sorted(names)
    return Verdict("verified" if ok else "exception", [] if ok else ["plans_in_document:" + "、".join(names)], locations, "text:plan_options")


def verify_vhis_certification(fact, library):
    for filename, number, text in _doc_text(fact, library):
        if "認可的自願醫保靈活計劃" in text and re.search(r"F\d{5}-\d{2}-\d{3}-\d{2}", "".join(library.text(filename))):
            ok = fact["value"] == {"certified": True, "plan_type": "flexi"}
            return Verdict("verified" if ok else "exception", [] if ok else ["value_differs"],
                           [{"document": filename, "page": number, "text": "認可的自願醫保靈活計劃"}], "text:vhis_certification")
    return Verdict("exception", ["certification_statement_missing"], method="text:vhis_certification")


PLAN_CODES = {"smart": "智選", "advance": "精選", "deluxe": "優選"}


def verify_deductible(fact, library):
    value, conditions = fact["value"], fact.get("conditions") or {}
    if "options" in value:  # leaflet bullet: "精選計劃：0港元／8,000港元／…"
        plan = conditions.get("plan_option")
        for filename, number, text in _pages_text(fact, library):
            match = re.search(re.escape(plan or "") + r"計劃：((?:[\d,]+港元／?)+)", text)
            if plan and match:
                amounts = rules.parse_amounts(match.group(1))
                ok = rules.same_set(amounts, value["options"]) and len(amounts) == len(value["options"])
                return Verdict("verified" if ok else "refuted" if amounts else "exception", [] if ok else ["leaflet_gives:" + json.dumps(amounts)],
                               [{"document": filename, "page": number, "text": match.group(0)}], "text:deductible_options")
        return Verdict("exception", ["plan_deductible_line_not_found"], method="text:deductible_options")
    # Policy provisions: one document per plan and deductible; its manifest scope names both.
    for item in fact.get("evidence", []):
        filename = library.filename(item["source_url"])
        entry = library.documents.get(filename) or {}
        scope = (entry.get("document") or {}).get("scope") or {}
        plan_zh = PLAN_CODES.get(scope.get("plan_option"))
        deductible = scope.get("deductible") or {}
        doc_text = "".join(library.text(filename)) if library.sha(filename) else ""
        amount_text = f"{value.get('amount'):,}港元"
        checks = [
            plan_zh is not None and plan_zh == conditions.get("plan_option") and (f"（{plan_zh}）" in doc_text or f"({plan_zh})" in doc_text),
            deductible.get("amount") == value.get("amount") == conditions.get("deductible_amount"),
            deductible.get("currency") == value.get("currency") == conditions.get("deductible_currency") == "HKD",
            # The provision table puts the amount in its own cell: either order around "的自付費" is the same statement.
            any(squash(value.get("applies_to_benefits_zh", "")) + tail in doc_text for tail in ("的自付費" + amount_text, amount_text + "的自付費")),
        ]
        if all(checks):
            return Verdict("verified", [], [{"document": filename, "page": item["page_number"], "text": item["evidence_text"][:120]}], "text:deductible_options")
        return Verdict("exception", ["provision_scope_or_text_differs:" + "".join("1" if c else "0" for c in checks)], method="text:deductible_options")
    return Verdict("exception", ["no_evidence"], method="text:deductible_options")


TEXT_RULES = {
    "savings_component": verify_savings_component,
    "age_basis": verify_age_basis,
    "product_type": verify_product_type,
    "issue_region": verify_issue_region,
    "annuity_type": verify_annuity_type,
    "plan_options": verify_plan_options,
    "vhis_certification": verify_vhis_certification,
    "deductible_options": verify_deductible,
}


# ---------------------------------------------------------------------------------------------------------------

def verify_product(facts, library):
    """{fact_id: Verdict} and the product-level checks for one product's hard-condition facts."""
    verdicts = {}
    by_type = defaultdict(list)
    for fact in facts:
        if fact.get("review_status") not in ("needs_review", "approved"):
            continue
        by_type[fact["fact_type"]].append(fact)
    matrix = find_matrix_for(by_type.get("premium_frequency", []) + by_type.get("minimum_premium", []), library) \
        if by_type.get("premium_frequency") or by_type.get("minimum_premium") else None
    for fact_type, group in by_type.items():
        if fact_type in MATRIX_TYPES and matrix is not None:
            currencies = [f["value"].get("options") or [f["value"].get("currency")] for f in by_type.get("policy_currency", [])]
            verdicts.update(verify_matrix_type(fact_type, group, library, matrix, currencies))
        elif fact_type in ROW_TYPES or fact_type == "premium_payment_term":
            verdicts.update(verify_row_type(fact_type, group, library))
        elif fact_type in TEXT_RULES:
            for fact in group:
                verdicts[fact["fact_id"]] = TEXT_RULES[fact_type](fact, library)
        elif fact_type in feature_rules.FEATURE_TYPES:  # mv-1.2 (#85): brochure features, one fact at a time
            for fact in group:
                verdicts[fact["fact_id"]] = feature_rules.verify_feature(fact, library)
        elif fact_type != "whole_life_or_term":
            for fact in group:
                # mv-1.2 (#85): say why a policy-confirmation type is not verified from a non-contractual document.
                policy = fact.get("requires_policy_confirmation") and fact.get("source_authority") != "contractual"
                verdicts[fact["fact_id"]] = Verdict("exception", ["requires_policy_confirmation_not_by_brochure" if policy else "no_rule_for_fact_type"], method="none")
    # whole_life_or_term follows the verified coverage term of the same product.
    coverage = [f for f in by_type.get("coverage_term", []) if verdicts.get(f["fact_id"]) and verdicts[f["fact_id"]].result == "verified"]
    for fact in by_type.get("whole_life_or_term", []):
        if len(coverage) != 1:
            verdicts[fact["fact_id"]] = Verdict("exception", ["needs_one_verified_coverage_term"], method="derived:coverage_term")
            continue
        term = coverage[0]["value"]
        derived = "whole_life" if term.get("type") == "whole_of_life" else "term" if "to_age" in term else None
        ok = derived is not None and fact["value"] == {"value": derived}
        verdicts[fact["fact_id"]] = Verdict("verified" if ok else "exception", [] if ok else ["coverage_term_gives:" + str(derived)],
                                            [{"derived_from_fact": coverage[0]["fact_id"]}], "derived:coverage_term")
    # Source rules and conflicts apply to every verdict: a failure turns verified into an exception.
    for fact in facts:
        verdict = verdicts.get(fact["fact_id"])
        if verdict is None:
            continue
        problems = document_checks(fact, library)
        if fact.get("conflicts_with"):
            problems.append("unresolved_conflict")
        if problems and verdict.result == "verified":
            verdicts[fact["fact_id"]] = Verdict("exception", problems, verdict.locations, verdict.method)
        elif problems:
            verdict.reasons.extend(problems)
    return verdicts, product_checks(facts, library)


def product_checks(facts, library):
    """Rows the summary table has but no fact covers: hard conditions the extraction missed."""
    present = {f["fact_type"] for f in facts if f.get("review_status") in ("needs_review", "approved")}
    checks = []
    documents = list(dict.fromkeys(f for fact in facts for f, _ in evidence_locations(fact)))
    for fact_type in (*ROW_TYPES, "premium_payment_term"):
        row = None
        for filename in documents:
            if library.documents.get(filename, {}).get("document", {}).get("document_type") != "product_brochure":
                continue
            for number in range(1, library.page_count(filename) + 1):
                for max_x in (None, 300.0):
                    row = rules.find_row(Layouts(library, max_x), fact_type, filename, number)
                    if row:
                        break
                if row:
                    break
            if row:
                break
        if row is not None and fact_type not in present:
            checks.append({"check": f"row_without_fact:{fact_type}", "result": "failed", "location": row.location})
        elif row is not None:
            checks.append({"check": f"row_has_fact:{fact_type}", "result": "passed", "location": row.location})
    # A minimum-premium matrix in the brochure (#76) carries two fact types; both must have been extracted.
    brochures = [f for f in documents if library.documents.get(f, {}).get("document", {}).get("document_type") == "product_brochure"]
    matrix = next((m for f in brochures for n in range(1, library.page_count(f) + 1)
                   for m in [rules.find_matrix(Layouts(library), f, n)] if m is not None), None)
    if matrix is not None:
        for fact_type in MATRIX_TYPES:
            ok = fact_type in present
            checks.append({"check": f"matrix_{'has' if ok else 'without'}_fact:{fact_type}", "result": "passed" if ok else "failed",
                           "location": {k: matrix.location[k] for k in ("document", "page", "row", "header", "source")}})
    if not any(c["check"] == "row_has_fact:entry_age" for c in checks):
        checks.append({"check": "entry_age_row_found", "result": "failed"})
    return checks


def verify_all(export, manifest, import_dir):
    library = Library(manifest, import_dir)
    try:
        by_product = defaultdict(list)
        for fact in export["facts"]:
            by_product[fact["product_slug"]].append(fact)
        out = {"policy_version": rules.POLICY_VERSION, "verifier_version": rules.VERIFIER_VERSION, "products": {}}
        for slug, facts in sorted(by_product.items()):
            verdicts, checks = verify_product(facts, library)
            out["products"][slug] = {
                "product_version_id": None,
                "checks": checks,
                "facts": [
                    {"fact_id": f["fact_id"], "fact_type": f["fact_type"], "value": f["value"], "conditions": f.get("conditions") or {},
                     "fact_aspect": f.get("fact_aspect"), "result": verdicts[f["fact_id"]].result, "reasons": verdicts[f["fact_id"]].reasons,
                     "locations": verdicts[f["fact_id"]].locations, "method": verdicts[f["fact_id"]].method,
                     "documents": sorted({(library.filename(e["source_url"]), e["sha256"]) for e in f.get("evidence", [])})}
                    for f in facts if f["fact_id"] in verdicts
                ],
            }
        return out
    finally:
        library.close()


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--facts", type=Path, required=True)
    parser.add_argument("--manifest", type=Path, required=True)
    parser.add_argument("--import-dir", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args(argv)
    result = verify_all(json.loads(args.facts.read_text(encoding="utf-8")), json.loads(args.manifest.read_text(encoding="utf-8")), args.import_dir)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(result, ensure_ascii=False, indent=1), encoding="utf-8")
    for slug, product in result["products"].items():
        counts = defaultdict(int)
        for fact in product["facts"]:
            counts[fact["result"]] += 1
        failed = [c["check"] for c in product["checks"] if c["result"] == "failed"]
        print(slug, dict(counts), "product checks failed:", failed)
    return 0


if __name__ == "__main__":
    sys.exit(main())
