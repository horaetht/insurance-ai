"""Local import of manually downloaded Manulife HK official PDFs → normalised JSON for human review.

    python -m scripts.product_ingestion.manulife.import_pdfs --input data/import/manulife \
        [--output data/staging/manulife-import] [--max-file-mb 100]

For each PDF in the input folder (not recursive): SHA-256, size, page count, metadata, and a
best-effort product name, document type, document code and language, each with the evidence used.
Files with the same SHA-256 become one record. Every record is needs_review (or error); nothing is
verified, published or written to a database.

Local only: no network, no upload, no AI, no Supabase key. PDF content is parsed as data; scripts are
not run and links are not followed. A file that cannot be read becomes an error record and the batch
continues.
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
from scripts.product_ingestion.manulife.parser import DOCUMENT_TYPES, classify_texts
from scripts.product_ingestion.pdf import PdfDocument, PdfError

SCHEMA_VERSION = 1
DEFAULT_INPUT = Path("data/import/manulife")
DEFAULT_OUTPUT = Path("data/staging/manulife-import")
DEFAULT_MAX_FILE_MB = 100
NOTICE = ("Local PDF import for human review. Names, types, codes and languages are detected from the file's "
          "metadata, first/last page text and filename; see each *_basis field. Nothing here is a verified fact.")

# Manulife marketing document codes as printed on brochures, e.g. MKTPP136C (02/2026), MKTPP135C_HK (12/2025).
_CODE = re.compile(r"(?<![A-Z0-9])(MKT[A-Z]{1,4}\d{2,4}[A-Z]{0,3}(?:_[A-Z]{2,3})?)(?![A-Za-z0-9])"
                   r"(?:\s*[(（]\s*(\d{1,2})\s*/\s*(\d{4})\s*[)）])?")
_CJK = re.compile(r"[㐀-䶿一-鿿]")
_LATIN = re.compile(r"[A-Za-z]")
# Characters that differ between Traditional and Simplified Chinese, as (traditional, simplified) pairs.
_SCRIPT_PAIRS = ("們们 這这 險险 計计 劃划 為为 時时 說说 發发 產产 務务 費费 額额 證证 條条 單单 醫医 療疗 歲岁 壽寿 "
                 "萬万 個个 與与 將将 應应 會会 對对 關关 際际 機机 實实 現现 變变 過过 還还 從从 體体 點点 東东 "
                 "車车 書书 長长 門门 問问 間间 選选 項项 齡龄 優优 傳传 創创 樂乐 終终 紅红 歸归 營营 資资 儲储").split()
_TRADITIONAL = frozenset(pair[0] for pair in _SCRIPT_PAIRS)
_SIMPLIFIED = frozenset(pair[1] for pair in _SCRIPT_PAIRS)

# A first-page line is a product-name candidate only if it looks like a name, not a sentence.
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
    r"產品冊子?|產品單張|保單條款|保費表|product brochure|brochure|policy provisions?)$", re.I)
_INSURER_WORDS = re.compile(r"^(?:宏利(?:香港|人壽)?|宏利人壽保險（國際）有限公司|manulife.*)$", re.I)
_COPY_SUFFIX = re.compile(r"\s*(?:\(\d+\)|（\d+）|[-_ ]copy(?: \d+)?|副本)$", re.I)
_COPY_MARK = re.compile(r"^(?:copy[-_ ]of[-_ ])|(?:\(\d+\)|（\d+）|[-_ ]copy(?: \d+)?|副本)$", re.I)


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
    """Returns (language, basis). Only zh-HK, en-HK or None; never zh-Hant or a guess."""
    text = text or ""
    cjk, latin = len(_CJK.findall(text)), len(_LATIN.findall(text))
    if cjk + latin < 40:
        return None, "insufficient_text"
    ratio = cjk / (cjk + latin)
    if ratio >= 0.4:
        script = script_of(text)
        if script == "traditional":
            return "zh-HK", f"traditional_chinese:{cjk}_cjk_{latin}_latin"
        return None, "simplified_chinese" if script == "simplified" else "chinese_script_unclear"
    if ratio <= 0.05 and latin >= 100:
        return "en-HK", f"english:{cjk}_cjk_{latin}_latin"
    return None, f"mixed_language:{cjk}_cjk_{latin}_latin"


def detect_document_code(sources):
    """sources: [(label, text)]. Returns (code, 'YYYY-MM' or None, version string, basis, warnings)."""
    found = {}  # code → {"dates": set, "sources": [label]}
    for label, text in sources:
        for variant, suffix in ((text or "", ""), ((text or "")[::-1], "_reversed")):
            for match in _CODE.finditer(variant):
                entry = found.setdefault(match.group(1), {"dates": set(), "sources": []})
                if f"{label}{suffix}" not in entry["sources"]:
                    entry["sources"].append(f"{label}{suffix}")
                month, year = match.group(2), match.group(3)
                if month and year and 1 <= int(month) <= 12 and 2000 <= int(year) <= 2100:
                    entry["dates"].add(f"{year}-{int(month):02d}")
    if not found:
        return None, None, None, None, []
    if len(found) > 1:
        return None, None, None, None, [f"multiple_document_codes:{','.join(sorted(found))}"]
    code, entry = next(iter(found.items()))
    warnings = []
    date = None
    if len(entry["dates"]) == 1:
        date = next(iter(entry["dates"]))
    elif len(entry["dates"]) > 1:
        warnings.append(f"conflicting_document_dates:{','.join(sorted(entry['dates']))}")
    version = f"{code} ({date[5:]}/{date[:4]})" if date else code
    return code, date, version, entry["sources"], warnings


def _title_candidates(title, source):
    candidates = []
    if source == "filename":
        title = _COPY_MARK.sub("", _COPY_MARK.sub("", title or ""))
    for segment in re.split(r"\s*[|｜]\s*|\s+[-–—]\s+(?=宏利|Manulife)", title or ""):
        segment = _COPY_SUFFIX.sub("", segment.strip())
        if (not segment or ".pdf" in segment.lower() or _GENERIC_TITLE.match(segment)
                or _INSURER_WORDS.match(segment) or _CODE.fullmatch(segment)):
            continue
        # A slug such as la-vie-2 is an identifier, not an English product name.
        slug = source == "filename" and not re.search(r"\s", segment)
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


def detect_product_name(metadata_titles, first_page_text, filename):
    candidates = []
    for source, title in metadata_titles:
        candidates += _title_candidates(title, source)
    candidates += _page_candidates(first_page_text, "first_page")
    candidates += _title_candidates(Path(filename).stem, "filename")
    warnings = []
    zh, zh_confidence, zh_basis = _pick([c for c in candidates if c["language"] == "zh"])
    if zh and script_of(zh) == "simplified":
        warnings.append(f"product_name_simplified_chinese:{zh}")
        zh, zh_confidence, zh_basis = None, "unknown", []
    en, en_confidence, en_basis = _pick([c for c in candidates if c["language"] == "en"])
    rank = {"high": 2, "medium": 1, "unknown": 0}
    confidence = max((zh_confidence, en_confidence), key=rank.get)
    unique = list({(c["value"], c["source"]): c for c in candidates}.values())
    return {
        "zh_hk": zh,
        "en_hk": en,
        "confidence": confidence,
        "basis": {"zh_hk": zh_basis, "en_hk": en_basis},
        "candidates": unique,
    }, warnings


def _empty_record(filename, sha256, size):
    return {
        "filename": filename,
        "sha256": sha256,
        "file_size_bytes": size,
        "duplicate_filenames": [],
        "insurer": INSURER,
        "product_name": {"zh_hk": None, "en_hk": None, "confidence": "unknown",
                         "basis": {"zh_hk": [], "en_hk": []}, "candidates": []},
        "document": {
            "type": "other", "type_basis": None, "document_code": None, "document_code_basis": None,
            "document_date": None, "document_version": None, "language": None, "language_basis": None,
            "page_count": None, "pdf_version": None, "metadata_title": None,
            # Not knowable from the file; product_documents.source_url must be filled in by the reviewer.
            "source_url": None,
        },
        "safety": {"encrypted": None, "contains_javascript": None, "contains_launch_action": None, "link_count": None},
        "warnings": [],
        "error": None,
        "status": "needs_review",
    }


def analyse_pdf(path, sha256, size, max_bytes):
    record = _empty_record(path.name, sha256, size)
    if size > max_bytes:
        record.update(status="error", error=f"file_too_large:{size}_bytes_over_{max_bytes}")
        return record
    try:
        doc = PdfDocument(path.read_bytes())
    except (PdfError, ValueError, RecursionError, MemoryError) as error:
        record.update(status="error", error=f"unreadable_pdf:{error}")
        return record

    document, warnings = record["document"], record["warnings"]
    document.update(page_count=doc.page_count, pdf_version=doc.version,
                    metadata_title=doc.info.get("Title") or doc.xmp_title)
    record["safety"] = {"encrypted": doc.encrypted, "contains_javascript": doc.has_javascript,
                        "contains_launch_action": doc.has_launch_action, "link_count": doc.uri_count}
    if doc.encrypted:
        warnings.append("encrypted_pdf: metadata and text not read; detection uses the filename only")
    if doc.has_javascript or doc.has_launch_action:
        warnings.append("pdf_contains_active_content: not executed; check the file's origin")
    if doc.page_count is None:
        warnings.append("page_count_unknown")

    first = last = None
    try:
        first = doc.page_text(0)
        last = doc.page_text(-1) if (doc.page_count or 0) > 1 else None
    except (PdfError, ValueError, RecursionError) as error:
        warnings.append(f"text_extraction_failed:{error}")
    if not doc.encrypted and not first and not last:
        warnings.append("no_text_extracted: scanned or unsupported fonts; detection uses metadata and filename")
    warnings.extend(dict.fromkeys(doc.warnings))

    titles = [("metadata_title", doc.info.get("Title")), ("metadata_xmp_title", doc.xmp_title)]
    record["product_name"], name_warnings = detect_product_name(titles, first, path.name)
    warnings += name_warnings

    heading = "\n".join([line for line in (first or "").splitlines() if line.strip()][:6])
    document["type"], document["type_basis"] = classify_texts((
        ("metadata_title", document["metadata_title"]), ("metadata_subject", doc.info.get("Subject")),
        ("filename", path.stem), ("first_page_heading", heading), ("first_page_heading_reversed", heading[::-1]),
    ))

    code_sources = [("metadata", " ".join(doc.info.get(k, "") for k in ("Title", "Subject", "Keywords"))),
                    ("first_page", first), ("last_page", last), ("filename", path.stem)]
    code, date, version, code_basis, code_warnings = detect_document_code(code_sources)
    document.update(document_code=code, document_date=date, document_version=version, document_code_basis=code_basis)
    warnings += code_warnings

    document["language"], document["language_basis"] = detect_language("\n".join(filter(None, (first, last))))
    if record["product_name"]["confidence"] == "unknown":
        warnings.append("product_name_not_recognised")
    return record


def run_import(input_dir, *, max_file_bytes=DEFAULT_MAX_FILE_MB * 1_000_000, now=None):
    """Returns (results, summary). Raises FileNotFoundError if input_dir is missing."""
    input_dir = Path(input_dir)
    if not input_dir.is_dir():
        raise FileNotFoundError(f"input folder not found: {input_dir}")
    now = now or datetime.now(timezone.utc)
    files = sorted((p for p in input_dir.iterdir() if p.suffix.lower() == ".pdf" and p.is_file() and not p.is_symlink()),
                   key=lambda p: p.name)

    by_hash = {}
    for path in files:
        sha256, size = sha256_file(path)
        by_hash.setdefault(sha256, []).append((path, size))

    records, duplicate_files = [], []
    for sha256, entries in by_hash.items():
        # Report the file that does not look like a copy ("a (1).pdf", "copy-of-a.pdf") as the record.
        entries.sort(key=lambda entry: (bool(_COPY_MARK.search(entry[0].stem)), entry[0].name))
        path, size = entries[0]
        record = analyse_pdf(path, sha256, size, max_file_bytes)
        record["duplicate_filenames"] = [p.name for p, _ in entries[1:]]
        if len(entries) > 1:
            duplicate_files.append({"sha256": sha256, "files": [p.name for p, _ in entries]})
        records.append(record)
    records.sort(key=lambda r: r["filename"])

    readable = [r for r in records if r["status"] != "error"]
    types = {t: n for t in DOCUMENT_TYPES if (n := sum(r["document"]["type"] == t for r in readable))}
    languages = {}
    for record in readable:
        key = record["document"]["language"] or "unknown"
        languages[key] = languages.get(key, 0) + 1
    recognised = sum(r["product_name"]["confidence"] in ("high", "medium") for r in readable)
    stamp = now.isoformat(timespec="seconds")
    summary = {
        "schema_version": SCHEMA_VERSION,
        "generated_at": stamp,
        "input_dir": input_dir.as_posix(),
        "total_files": len(files),
        "unique_documents": len(records),
        "duplicates": len(files) - len(records),
        "duplicate_files": duplicate_files,
        "errors": len(records) - len(readable),
        "recognized_products": recognised,
        "unrecognized_products": len(readable) - recognised,
        "needs_review": len(readable),
        "document_types": types,
        "languages": languages,
        "document_codes_found": sum(r["document"]["document_code"] is not None for r in readable),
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
    parser.add_argument("--max-file-mb", type=int, default=DEFAULT_MAX_FILE_MB)
    args = parser.parse_args(argv)
    try:
        results, summary = run_import(args.input, max_file_bytes=args.max_file_mb * 1_000_000)
    except FileNotFoundError as error:
        print(error, file=sys.stderr)
        return 2
    args.output.mkdir(parents=True, exist_ok=True)
    _write_json(args.output / "import-results.json", results)
    _write_json(args.output / "import-summary.json", summary)
    print(f"{summary['total_files']} PDF files, {summary['unique_documents']} unique, {summary['duplicates']} duplicates, "
          f"{summary['errors']} errors, {summary['recognized_products']} with a product name → {args.output}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
