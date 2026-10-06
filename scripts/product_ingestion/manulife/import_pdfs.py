"""Local import of manually downloaded Manulife HK official PDFs → normalised JSON for human review (v2).

    python -m scripts.product_ingestion.manulife.import_pdfs --input data/import/manulife \
        [--output data/staging/manulife-import] [--manifest <input>/manifest.json] [--max-file-mb 100] \
        [--timeout 60]

Responsibilities (#25):
  manifest.json (from the official website) → product names, category, subcategory, product page URL,
                                               PDF source URL, document type          [canonical]
  the PDF                                    → SHA-256, size, page count, document code and date,
                                               language, and a cross-check of the manifest's names
                                               and document type                       [verification]
A disagreement is reported (identity mismatch, document_type_conflict), never resolved automatically,
and the manifest is never modified. PDFs not in the manifest fall back to PDF-only inference.
Every record is needs_review (or error): all real product data requires human review.

Local only: no network, no upload, no AI, no database, no Supabase key. PDF content is parsed as data
by pypdf; scripts are not run and links are not followed. Each file is read in a separate process
with a timeout; an unreadable file becomes an error record and the batch continues.
"""
import argparse
import hashlib
import json
import re
import sys
import unicodedata
from datetime import datetime, timezone
from pathlib import Path

from scripts.product_ingestion.manulife import INSURER
from scripts.product_ingestion.manulife import plan_options
from scripts.product_ingestion.manulife.manifest import load_manifest
from scripts.product_ingestion.manulife.parser import DOCUMENT_TYPES, classify_texts, self_reference_types
from scripts.product_ingestion.manulife.write_catalog import slug_from_url
from scripts.product_ingestion.pdf_extract import DEFAULT_TIMEOUT_SECONDS, PdfReadError, extract_isolated

SCHEMA_VERSION = 2
DEFAULT_INPUT = Path("data/import/manulife")
DEFAULT_OUTPUT = Path("data/staging/manulife-import")
DEFAULT_MAX_FILE_MB = 100
NOTICE = ("Local PDF import for human review. Product identity, category and document type come from the "
          "manifest (official website); the PDF supplies hash, code, date, language and page count and cross-checks "
          "the manifest. Nothing here is a verified fact.")

# Manulife marketing document codes as printed on brochures, e.g. MKTPP41C (02/2026), MKTPP135C_HK (12/2025).
_CODE = re.compile(r"(?<![A-Z0-9])(MKT[A-Z]{1,4}\d{2,4}[A-Z]{0,3}(?:_[A-Z]{2,3})?)(?![A-Za-z0-9])"
                   r"(?:\s*[(（]\s*(\d{1,2})\s*/\s*(\d{4})\s*[)）])?")
_CJK = re.compile(r"[㐀-䶿一-鿿]")
_LATIN_WORD = re.compile(r"[A-Za-z]{2,}")
_LATIN = re.compile(r"[A-Za-z]")
_URLISH = re.compile(r"(?:https?://|www\.)\S+|\S+@\S+|\S+\.(?:com|hk|org)\S*", re.I)
# Characters that differ between Traditional and Simplified Chinese, as (traditional, simplified) pairs.
_SCRIPT_PAIRS = ("們们 這这 險险 計计 劃划 為为 時时 說说 發发 產产 務务 費费 額额 證证 條条 單单 醫医 療疗 歲岁 壽寿 "
                 "萬万 個个 與与 將将 應应 會会 對对 關关 際际 機机 實实 現现 變变 過过 還还 從从 體体 點点 東东 "
                 "車车 書书 長长 門门 問问 間间 選选 項项 齡龄 優优 傳传 創创 樂乐 終终 紅红 歸归 營营 資资 儲储").split()
_TRADITIONAL = frozenset(pair[0] for pair in _SCRIPT_PAIRS)
_SIMPLIFIED = frozenset(pair[1] for pair in _SCRIPT_PAIRS)

# PDF-only fallback: a cover line is a product-name candidate only if it looks like a name, not a sentence.
_ZH_NAME = re.compile(
    r"^[「『]?[一-鿿0-9A-Za-z「」『』·・\s]{1,30}?"
    r"(?:計劃|保障|年金|醫保|危疾保|壽險)\s*\d{0,2}(?:\s*(?:PRO|Pro|Plus|plus))?"
    r"(?:\s*[-–—]\s*[一-鿿]{2,4}版)?(?:[（(][一-鿿]{2,4}[)）])?[」』]?$")
_ZH_SENTENCE = re.compile(r"[，。、：；！？,.:;!?]|您|本計劃|此計劃|提供|的|及|或|請|概覽|特點|摘要|一覽")
_EN_NAME = re.compile(
    r"^[A-Z][A-Za-z0-9'’&\s-]{1,50}?\b(?:Plan|Protector|Annuity|Benefit|Saver|Series|Care|VHIS)"
    r"(?:\s+(?:\d{1,2}|PRO|Pro|Plus|II|III))?(?:\s*[-–—]\s*[A-Z][a-z]+(?:\s+(?:Version|Edition))?)?$")
_EN_SENTENCE = re.compile(r"[,.;:!?]|^(?:The|This|Your|Our|You|We|Please)\b")
_GENERIC_TITLE = re.compile(
    r"^(?:untitled|document|safari.*|microsoft (?:word|powerpoint).*|print.*|scan.*|\d+|"
    r"產品冊子?|產品手冊|產品單張|保單條款|保費表|product brochure|brochure|policy provisions?)$", re.I)
_INSURER_WORDS = re.compile(r"^(?:宏利(?:香港|人壽)?|宏利人壽保險（國際）有限公司|manulife.*)$", re.I)
_COPY_MARK = re.compile(r"^(?:copy[-_ ]of[-_ ])|(?:\(\d+\)|（\d+）|[-_ ]copy(?: \d+)?|副本)$", re.I)

IDENTITY_PAGES = 3  # cover + first pages: where a brochure names its product


def sha256_file(path, chunk=1 << 20):
    digest, size = hashlib.sha256(), 0
    with open(path, "rb") as handle:
        while block := handle.read(chunk):
            digest.update(block)
            size += len(block)
    return digest.hexdigest(), size


def _norm(text):
    text = unicodedata.normalize("NFKC", text or "").lower()
    return re.sub(r"[\s「」『』\"'“”‘’]", "", text)


def script_of(text):
    """'traditional', 'simplified' or None, from characters that differ between the two scripts."""
    traditional = sum(char in _TRADITIONAL for char in text)
    simplified = sum(char in _SIMPLIFIED for char in text)
    if traditional > simplified:
        return "traditional"
    if simplified > traditional:
        return "simplified"
    return None


def detect_language(text):
    """Returns (language, basis): zh-HK, en-HK or None; never zh-Hant or a guess.

    Chinese characters are compared with English *words* (URLs and e-mail addresses removed), so an
    English brand name or website on a Chinese brochure does not make it "mixed".
    """
    text = _URLISH.sub(" ", text or "")
    cjk, words = len(_CJK.findall(text)), len(_LATIN_WORD.findall(text))
    if cjk + words < 30:
        return None, "insufficient_text"
    ratio = cjk / (cjk + words)
    if ratio >= 0.6:
        script = script_of(text)
        if script == "traditional":
            return "zh-HK", f"traditional_chinese:{cjk}_cjk_{words}_latin_words"
        return None, "simplified_chinese" if script == "simplified" else "chinese_script_unclear"
    if ratio <= 0.1 and words >= 30:
        return "en-HK", f"english:{cjk}_cjk_{words}_latin_words"
    return None, f"mixed_language:{cjk}_cjk_{words}_latin_words"


def detect_document_code(sources):
    """sources: [(label, text)]. Normal text first; reversed text only if normal text has no code.

    Returns (code, 'YYYY-MM' or None, version string, basis, warnings).
    """
    for reversed_text in (False, True):
        found = {}  # code → {"dates": set, "sources": [label]}
        for label, text in sources:
            variant = (text or "")[::-1] if reversed_text else (text or "")
            source = f"{label}_reversed" if reversed_text else label
            for match in _CODE.finditer(variant):
                entry = found.setdefault(match.group(1), {"dates": set(), "sources": []})
                if source not in entry["sources"]:
                    entry["sources"].append(source)
                month, year = match.group(2), match.group(3)
                if month and year and 1 <= int(month) <= 12 and 2000 <= int(year) <= 2100:
                    entry["dates"].add(f"{year}-{int(month):02d}")
        if found:
            break
    if not found:
        return None, None, None, None, []
    if len(found) > 1:
        return None, None, None, None, [f"multiple_document_codes:{','.join(sorted(found))}"]
    code, entry = next(iter(found.items()))
    warnings, date = [], None
    if len(entry["dates"]) == 1:
        date = next(iter(entry["dates"]))
    elif len(entry["dates"]) > 1:
        warnings.append(f"conflicting_document_dates:{','.join(sorted(entry['dates']))}")
    version = f"{code} ({date[5:]}/{date[:4]})" if date else code
    return code, date, version, entry["sources"], warnings


# ---------------------------------------------------------------------------------------------------
# PDF-only name candidates (fallback and mismatch evidence)

def _title_candidates(title, source):
    candidates = []
    if source == "filename":
        title = _COPY_MARK.sub("", _COPY_MARK.sub("", title or ""))
    for segment in re.split(r"\s*[|｜]\s*|\s+[-–—]\s+(?=宏利|Manulife)", title or ""):
        segment = segment.strip()
        if (not segment or ".pdf" in segment.lower() or _GENERIC_TITLE.match(segment)
                or _INSURER_WORDS.match(segment) or _CODE.fullmatch(segment)):
            continue
        slug = source == "filename" and not re.search(r"\s", segment)  # la-vie-2 is an identifier, not a name
        language = "zh" if _CJK.search(segment) else "en" if len(_LATIN.findall(segment)) >= 3 and not slug else None
        if language:
            candidates.append({"value": segment, "language": language, "source": source})
    return candidates


def _page_candidates(text, source, max_lines=15):
    candidates = []
    lines = [line.strip() for line in (text or "").splitlines() if line.strip()][:max_lines]
    for line in lines:
        for variant, suffix in ((line, ""), (line[::-1], "_reversed")):
            # At least 5 CJK characters: short headings such as 危疾保障 are section titles, not names.
            if (len(variant) <= 40 and len(_CJK.findall(variant)) >= 5 and _ZH_NAME.match(variant)
                    and not _ZH_SENTENCE.search(variant)):
                candidates.append({"value": variant, "language": "zh", "source": source + suffix})
            elif len(variant.split()) <= 8 and _EN_NAME.match(variant) and not _EN_SENTENCE.search(variant):
                candidates.append({"value": variant, "language": "en", "source": source + suffix})
    return candidates


def _agrees(a, b):
    a, b = _norm(a), _norm(b)
    return a == b or (min(len(a), len(b)) >= 4 and (a in b or b in a))


def _pick(candidates):
    """Returns (value, confidence, basis) for one language. Only agreement gives high; ambiguity gives None."""
    page = [c for c in candidates if c["source"].startswith("first_page")]
    meta = [c for c in candidates if c["source"].startswith("metadata")]
    names = [c for c in candidates if c["source"] == "filename"]
    for candidate in page:
        support = [c["source"] for c in meta + names if _agrees(candidate["value"], c["value"])]
        if support:
            return candidate["value"], "high", [candidate["source"], *dict.fromkeys(support)]
    for candidate in meta:
        if any(_agrees(candidate["value"], c["value"]) for c in names):
            return candidate["value"], "high", [candidate["source"], "filename"]
    for group in (meta, page):
        distinct = {_norm(c["value"]): c for c in group}
        if len(distinct) == 1:
            only = next(iter(distinct.values()))
            return only["value"], "medium", [only["source"]]
        if len(distinct) > 1:
            return None, "unknown", []  # several different names: do not choose
    return None, "unknown", []


def name_candidates(metadata_titles, first_page_text, filename):
    candidates = []
    for source, title in metadata_titles:
        candidates += _title_candidates(title, source)
    candidates += _page_candidates(first_page_text, "first_page")
    candidates += _title_candidates(Path(filename).stem, "filename")
    return list({(c["value"], c["source"]): c for c in candidates}.values())


def detect_product_name(metadata_titles, first_page_text, filename):
    """PDF-only inference, used when a PDF is not in the manifest."""
    candidates = name_candidates(metadata_titles, first_page_text, filename)
    warnings = []
    zh, zh_confidence, zh_basis = _pick([c for c in candidates if c["language"] == "zh"])
    if zh and script_of(zh) == "simplified":
        warnings.append(f"product_name_simplified_chinese:{zh}")
        zh, zh_confidence, zh_basis = None, "unknown", []
    en, en_confidence, en_basis = _pick([c for c in candidates if c["language"] == "en"])
    rank = {"high": 2, "medium": 1, "unknown": 0}
    return {"zh_hk": zh, "en_hk": en, "confidence": max((zh_confidence, en_confidence), key=rank.get),
            "basis": {"zh_hk": zh_basis, "en_hk": en_basis}, "candidates": candidates}, warnings


# ---------------------------------------------------------------------------------------------------
# Manifest cross-checks

def _find_name(name, pages, english):
    """Pages (1-based) where `name` occurs as a whole name. An occurrence followed by a number
    (萬用壽險 2, La Vie 2) may be a different product generation, so it only counts if some other
    occurrence is not followed by one."""
    if not name:
        return [], False
    if english:
        pattern = re.compile(r"(?<![A-Za-z0-9])" + r"\s+".join(map(re.escape, name.split())) + r"(?![A-Za-z])(\s*\d)?", re.I)
    else:
        pattern = re.compile(re.escape(_norm(name)) + r"(\d)?")
    plain, suffixed = [], []
    for page in pages:
        text = page["text"] if english else _norm(page["text"])
        for match in pattern.finditer(text):
            (suffixed if match.group(1) else plain).append(page["index"] + 1)
    plain = sorted(set(plain))
    return plain, bool(suffixed) and not plain


def identity_check(manifest_zh, manifest_en, pages, candidates):
    """Compare the manifest's names with the PDF's cover/first pages. Never edits the manifest."""
    identity_pages = pages[:IDENTITY_PAGES]
    result = {"status": None, "pdf_zh_hk": None, "pdf_en_hk": None, "zh_hk_found_on_pages": [],
              "en_hk_found_on_pages": [], "conflicting_candidates": []}
    warnings, states = [], []
    for key, name, english, language in (("zh_hk", manifest_zh, False, "zh"), ("en_hk", manifest_en, True, "en")):
        if not name:
            continue
        found, only_suffixed = _find_name(name, identity_pages, english)
        result[f"{key}_found_on_pages"] = found
        if only_suffixed:
            warnings.append(f"identity_{key}_only_with_number_suffix:{name}")
        conflicting = [c["value"] for c in candidates if c["language"] == language and not _agrees(c["value"], name)]
        if found:
            result[f"pdf_{key}"] = name
            states.append("found")
        elif conflicting:
            result[f"pdf_{key}"] = conflicting[0]
            result["conflicting_candidates"] += conflicting
            states.append("conflict")
        else:
            states.append("not_found")
    if "conflict" in states:
        result["status"] = "mismatch"
    elif all(state == "found" for state in states):
        result["status"] = "match"
    elif "found" in states:
        result["status"] = "partial_match"
    else:
        result["status"] = "unverified"  # no readable evidence either way (e.g. image-only cover)
    return result, warnings


def infer_document_type(metadata, filename, pages):
    """PDF-side document type: title/cover/heading keywords first, then the document naming itself.

    Only the real cover (page 1) counts, and only its short heading-like lines: body sentences such as
    「…與保單條款所定義的詞彙具有相同涵義」 refer to other documents and must not decide the type.
    """
    cover = next((page["text"] for page in pages if page["index"] == 0), "")
    lines = [line.strip() for line in cover.splitlines() if line.strip()][:6]
    heading = "\n".join(line for line in lines if len(line) <= 24 and not re.search(r"[，。,;；：:]", line))
    document_type, basis = classify_texts((
        ("metadata_title", metadata.get("title")), ("metadata_subject", metadata.get("subject")),
        ("filename", Path(filename).stem), ("cover_heading", heading),
    ))
    if document_type != "other":
        return document_type, basis, []
    found = {}
    for page in pages:
        for found_type, phrase in self_reference_types(page["text"]).items():
            found.setdefault(found_type, f"self_reference:{phrase}:page_{page['index'] + 1}")
    if len(found) == 1:
        return (*next(iter(found.items())), [])
    if len(found) > 1:
        return "other", None, [f"conflicting_self_references:{','.join(sorted(found))}"]
    return "other", None, []


# ---------------------------------------------------------------------------------------------------
# Scope checks (#34): how a scope value is printed. Amounts are matched on whitespace-free text.
_CURRENCY_WORDS = {"HKD": ("港元", "HK$"), "USD": ("美元", "US$"), "MOP": ("澳門幣", "MOP"), "CNY": ("人民幣", "RMB")}
_DEDUCTIBLE = re.compile(r"自付費(?:為|：|:)?(\d[\d,]*)(港元|美元|澳門幣|人民幣)|"
                         r"deductible(?:of|:)?(HK\$|US\$|MOP|RMB)(\d[\d,]*)", re.I)


def _compact(text):
    return re.sub(r"\s+", "", text or "")


def scope_check(scope, pages, product_name_zh, slug):
    """Compare a manifest document scope with the PDF text. Never edits the manifest.

    Returns {"status": match | conflict | unverified | None, "fields": {field: state}} where a field state is
    match, conflict (the text names a different value), not_found, or no_label (plan code without a recorded
    label). certified_plan_number may legitimately be absent from the text (the official page lists it), so its
    not_found does not make the document unverified; plan_option and deductible must be found.
    """
    if not scope:
        return {"status": None, "fields": {}}
    text = _compact("\n".join(page["text"] for page in pages))
    fields = {}
    if "plan_option" in scope:
        label = plan_options.label_for(slug, scope["plan_option"])
        known = set(plan_options.PLAN_OPTION_LABELS.get(slug, {}).values())
        if label is None or not product_name_zh:
            fields["plan_option"] = "no_label"
        else:
            heading = re.compile(re.escape(_compact(product_name_zh)) + r"[（(](" +
                                 "|".join(map(re.escape, sorted(known))) + r")[）)]")
            printed = set(heading.findall(text))
            fields["plan_option"] = ("not_found" if not printed else "match" if printed == {label} else "conflict")
    if "deductible" in scope:
        wanted = scope["deductible"]
        words = _CURRENCY_WORDS.get(wanted["currency"], ())
        printed = set()
        for match in _DEDUCTIBLE.finditer(text):
            amount, word = (match.group(1), match.group(2)) if match.group(1) else (match.group(4), match.group(3))
            printed.add((int(amount.replace(",", "")), word in words))
        fields["deductible"] = ("not_found" if not printed
                                else "match" if printed == {(wanted["amount"], True)} else "conflict")
    if "certified_plan_number" in scope:
        numbers = set(re.findall(r"[A-Z]\d{4,}(?:-\d+){2,}", text))
        fields["certified_plan_number"] = ("not_found" if not numbers
                                           else "match" if numbers == {scope["certified_plan_number"]} else "conflict")
    states = [state for field, state in fields.items() if not (field == "certified_plan_number" and state == "not_found")]
    status = ("conflict" if "conflict" in states
              else "unverified" if any(state != "match" for state in states) or not states else "match")
    return {"status": status, "fields": fields}


def _empty_record(filename, sha256, size):
    return {
        "filename": filename,
        "sha256": sha256,
        "file_size_bytes": size,
        "duplicate_filenames": [],
        "insurer": INSURER,
        "product": {
            "name_zh_hk": None, "name_en_hk": None, "category": None, "subcategory": None,
            "product_page_url": None, "identity_source": None,
            "identity_check": {"status": "unverified", "pdf_zh_hk": None, "pdf_en_hk": None,
                               "zh_hk_found_on_pages": [], "en_hk_found_on_pages": [], "conflicting_candidates": []},
            "pdf_name_inference": None,
        },
        "document": {
            "type": "other", "type_source": None, "inferred_type": None, "inferred_type_basis": None,
            "type_check": "unverified", "source_url": None,
            "manifest_language": None, "language_check": None, "scope": None, "scope_check": None,
            "document_code": None, "document_code_basis": None, "document_date": None, "document_version": None,
            "language": None, "language_basis": None, "page_count": None, "text_pages": 0, "image_only_pages": [],
            "pdf_version": None, "metadata_title": None,
        },
        "safety": {"encrypted": None, "contains_javascript": None, "contains_launch_action": None, "link_count": None},
        "warnings": [],
        "error": None,
        "status": "needs_review",
    }


def _apply_manifest(record, entry):
    product, document = record["product"], record["document"]
    if entry is None:
        record["warnings"].append("not_in_manifest: identity, category and type are PDF inference only")
        return
    manifest_product, manifest_document = entry
    product.update(name_zh_hk=manifest_product.get("product_name_zh_hk"),
                   name_en_hk=manifest_product.get("product_name_en_hk"),
                   category=manifest_product.get("category"), subcategory=manifest_product.get("subcategory"),
                   product_page_url=manifest_product.get("product_page_url"), identity_source="manifest")
    document.update(type=manifest_document["document_type"], type_source="manifest",
                    source_url=manifest_document.get("source_url"),
                    manifest_language=manifest_document.get("language"), scope=manifest_document.get("scope"))
    if document["source_url"] is None:
        record["warnings"].append("source_url_missing: needs manual entry before database import")
    if product["product_page_url"] is None:
        record["warnings"].append("product_page_url_missing: needs manual entry")


def analyse_pdf(path, sha256, size, *, entry, max_bytes, timeout):
    record = _empty_record(path.name, sha256, size)
    _apply_manifest(record, entry)
    if size > max_bytes:
        record.update(status="error", error=f"file_too_large:{size}_bytes_over_{max_bytes}")
        return record
    try:
        pdf = extract_isolated(path, timeout)
    except PdfReadError as error:
        record.update(status="error", error=str(error))
        return record

    product, document, warnings = record["product"], record["document"], record["warnings"]
    pages = pdf["pages"]
    document.update(page_count=pdf["page_count"], pdf_version=pdf["pdf_version"], text_pages=len(pages),
                    image_only_pages=[index + 1 for index in pdf["image_only_pages"]],
                    metadata_title=pdf["metadata"].get("title") or pdf["xmp_title"])
    record["safety"] = {"encrypted": pdf["encrypted"], "contains_javascript": pdf["javascript"],
                        "contains_launch_action": pdf["launch"], "link_count": pdf["uri_count"]}
    warnings += pdf["warnings"]
    if pdf["encrypted"] and not pdf["decrypted"]:
        warnings.append("encrypted_pdf: text not read")
    if pdf["javascript"] or pdf["launch"]:
        warnings.append("pdf_contains_active_content: not executed; check the file's origin")
    if pdf["page_count"] and not pages:
        warnings.append("no_text_extracted: scanned or image-only (no OCR)")
    elif document["image_only_pages"]:
        warnings.append(f"image_only_pages_without_text:{document['image_only_pages']}")

    # Code and date: every read page (codes sit on the back cover or the last text page).
    code, date, version, code_basis, code_warnings = detect_document_code(
        [(f"page_{page['index'] + 1}", page["text"]) for page in pages]
        + [("metadata", " ".join(pdf["metadata"].get(k, "") for k in ("title", "subject", "keywords"))),
           ("filename", path.stem)])
    document.update(document_code=code, document_date=date, document_version=version, document_code_basis=code_basis)
    warnings += code_warnings
    if code is None:
        warnings.append("document_code_not_found")

    language_text = "\n".join(page["text"] for page in pages[:5] + pages[-2:])
    document["language"], document["language_basis"] = detect_language(language_text)

    inferred, inferred_basis, type_warnings = infer_document_type(pdf["metadata"], path.name, pages)
    document.update(inferred_type=inferred, inferred_type_basis=inferred_basis)
    warnings += type_warnings

    titles = [("metadata_title", pdf["metadata"].get("title")), ("metadata_xmp_title", pdf["xmp_title"])]
    cover = "\n".join(page["text"] for page in pages[:1])
    candidates = name_candidates(titles, cover, path.name)

    if product["identity_source"] == "manifest":
        product["identity_check"], identity_warnings = identity_check(
            product["name_zh_hk"], product["name_en_hk"], pages, [c for c in candidates if c["source"] != "filename"])
        warnings += identity_warnings
        if product["identity_check"]["status"] in ("mismatch", "unverified"):
            warnings.append(f"identity_{product['identity_check']['status']}")
        if document["manifest_language"]:
            detected = document["language"]
            document["language_check"] = ("unverified" if detected is None
                                          else "match" if detected == document["manifest_language"] else "conflict")
            if document["language_check"] == "conflict":
                warnings.append(f"language_conflict: manifest={document['manifest_language']} pdf={detected}")
        if document["scope"]:
            document["scope_check"] = scope_check(document["scope"], pages, product["name_zh_hk"],
                                                  slug_from_url(product["product_page_url"]))
            if document["scope_check"]["status"] != "match":
                warnings.append(f"scope_{document['scope_check']['status']}: {document['scope_check']['fields']}")
        if inferred == "other":
            document["type_check"] = "unverified"
        elif inferred == document["type"]:
            document["type_check"] = "match"
        else:
            document["type_check"] = "conflict"
            warnings.append(f"document_type_conflict: manifest={document['type']} pdf={inferred}")
    else:
        inference, name_warnings = detect_product_name(titles, cover, path.name)
        product.update(name_zh_hk=inference["zh_hk"] if inference["confidence"] != "unknown" else None,
                       name_en_hk=inference["en_hk"] if inference["confidence"] != "unknown" else None,
                       identity_source="pdf_inference", pdf_name_inference=inference)
        warnings += name_warnings
        if inference["confidence"] == "unknown":
            warnings.append("product_name_not_recognised")
        document.update(type=inferred, type_source="pdf_inference", type_check="unverified")
    return record


def db_import_blockers(record):
    """Reasons a future DB writer must not insert this record (docs/SUPABASE.md). Human review is
    required in addition; an empty list means only that no automatic check failed."""
    product, document = record["product"], record["document"]
    blockers = []
    if record["status"] == "error":
        blockers.append("unreadable_file")
    if document["source_url"] is None:
        blockers.append("source_url_missing")  # product_documents.source_url is NOT NULL: official provenance
    if product["identity_source"] != "manifest":
        blockers.append("not_in_manifest")
    elif product["identity_check"]["status"] in ("mismatch", "unverified"):
        blockers.append(f"identity_{product['identity_check']['status']}")
    if document["type_check"] == "conflict":
        blockers.append("document_type_conflict")
    if document.get("language_check") == "conflict":
        blockers.append("language_conflict")
    scope = document.get("scope_check") or {}
    if scope.get("status") in ("conflict", "unverified"):
        blockers.append(f"scope_{scope['status']}")  # the PDF does not show the variant the manifest says it is
    return blockers


def _recognised(record):
    product = record["product"]
    if product["identity_source"] == "manifest":
        return product["identity_check"]["status"] in ("match", "partial_match")
    inference = product["pdf_name_inference"] or {}
    return inference.get("confidence") in ("high", "medium")


def run_import(input_dir, *, manifest_path=None, max_file_bytes=DEFAULT_MAX_FILE_MB * 1_000_000,
               timeout=DEFAULT_TIMEOUT_SECONDS, now=None):
    """Returns (results, summary). Raises FileNotFoundError (no input folder) or ValueError (invalid manifest)."""
    input_dir = Path(input_dir)
    if not input_dir.is_dir():
        raise FileNotFoundError(f"input folder not found: {input_dir}")
    manifest_path = Path(manifest_path) if manifest_path else input_dir / "manifest.json"
    manifest = load_manifest(manifest_path, input_dir) if manifest_path.is_file() else None
    if manifest is not None and not manifest.ok:
        raise ValueError("invalid manifest:\n" + "\n".join(manifest.errors))
    listed = manifest.documents() if manifest else {}

    now = now or datetime.now(timezone.utc)
    files = sorted((p for p in input_dir.iterdir() if p.suffix.lower() == ".pdf" and p.is_file() and not p.is_symlink()),
                   key=lambda p: p.name)
    by_hash = {}
    for path in files:
        sha256, size = sha256_file(path)
        by_hash.setdefault(sha256, []).append((path, size))

    records, duplicate_files = [], []
    for sha256, entries in by_hash.items():
        # Prefer a file listed in the manifest, then one that does not look like a copy.
        entries.sort(key=lambda e: (e[0].name.lower() not in listed, bool(_COPY_MARK.search(e[0].stem)), e[0].name))
        path, size = entries[0]
        record = analyse_pdf(path, sha256, size, entry=listed.get(path.name.lower()), max_bytes=max_file_bytes,
                             timeout=timeout)
        record["duplicate_filenames"] = [p.name for p, _ in entries[1:]]
        if len(entries) > 1:
            duplicate_files.append({"sha256": sha256, "files": [p.name for p, _ in entries]})
            if sum(p.name.lower() in listed for p, _ in entries) > 1:
                record["warnings"].append("identical_file_listed_under_several_manifest_entries")
        records.append(record)
    for record in records:
        record["db_import_blockers"] = db_import_blockers(record)
    records.sort(key=lambda r: r["filename"])

    readable = [r for r in records if r["status"] != "error"]
    counts = lambda values: {k: values.count(k) for k in dict.fromkeys(values)}  # noqa: E731
    stamp = now.isoformat(timespec="seconds")
    recognised = sum(_recognised(r) for r in readable)
    manifest_report = manifest.report() if manifest else {"errors": [], "missing_files": [], "unlisted_files": [],
                                                          "warnings": ["no manifest.json: PDF inference only"]}
    summary = {
        "schema_version": SCHEMA_VERSION,
        "generated_at": stamp,
        "input_dir": input_dir.as_posix(),
        "manifest": manifest_path.as_posix() if manifest else None,
        "total_files": len(files),
        "unique_documents": len(records),
        "duplicates": len(files) - len(records),
        "duplicate_files": duplicate_files,
        "errors": len(records) - len(readable) + len(manifest_report["missing_files"]),
        "recognized_products": recognised,
        "unrecognized_products": len(readable) - recognised,
        "needs_review": len(readable),
        "document_types": {t: n for t in DOCUMENT_TYPES if (n := sum(r["document"]["type"] == t for r in readable))},
        "languages": counts([r["document"]["language"] or "unknown" for r in readable]),
        "document_codes_found": sum(r["document"]["document_code"] is not None for r in readable),
        "identity_checks": counts([r["product"]["identity_check"]["status"] for r in readable
                                   if r["product"]["identity_source"] == "manifest"]),
        "document_type_conflicts": sum(r["document"]["type_check"] == "conflict" for r in readable),
        "missing_source_urls": sum(r["document"]["source_url"] is None for r in records),
        "blocked_from_db_import": sum(bool(r["db_import_blockers"]) for r in records),
        "manifest_check": manifest_report,
    }
    results = {"schema_version": SCHEMA_VERSION, "generated_at": stamp, "notice": NOTICE, "records": records}
    return results, summary


def _write_json(path, value):
    temporary = path.with_suffix(path.suffix + ".tmp")
    temporary.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n", encoding="utf-8", newline="\n")
    temporary.replace(path)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--input", type=Path, default=DEFAULT_INPUT)
    parser.add_argument("--output", type=Path, default=DEFAULT_OUTPUT)
    parser.add_argument("--manifest", type=Path, help="default: <input>/manifest.json")
    parser.add_argument("--max-file-mb", type=int, default=DEFAULT_MAX_FILE_MB)
    parser.add_argument("--timeout", type=float, default=DEFAULT_TIMEOUT_SECONDS, help="seconds per PDF")
    args = parser.parse_args(argv)
    try:
        results, summary = run_import(args.input, manifest_path=args.manifest,
                                      max_file_bytes=args.max_file_mb * 1_000_000, timeout=args.timeout)
    except (FileNotFoundError, ValueError) as error:
        print(error, file=sys.stderr)
        return 2
    args.output.mkdir(parents=True, exist_ok=True)
    _write_json(args.output / "import-results.json", results)
    _write_json(args.output / "import-summary.json", summary)
    print(f"{summary['total_files']} PDF files, {summary['unique_documents']} unique, {summary['duplicates']} duplicates, "
          f"{summary['errors']} errors, {summary['recognized_products']} recognised, "
          f"{summary['document_codes_found']} document codes → {args.output}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
