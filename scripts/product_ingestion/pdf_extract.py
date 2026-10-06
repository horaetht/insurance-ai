"""Bounded, read-only PDF extraction with pypdf (#25, importer v2).

Returns plain data: version, page count, encryption, metadata, XMP title, per-page text for a bounded
set of pages, image-only pages, and counts of active content (JavaScript, launch actions, links).
Nothing in the PDF is executed or followed. pypdf caps decompression (75 MB per stream by default);
this module adds a page limit, an object-walk limit, and (in extract_isolated) a per-file timeout in a
separate process so a pathological file cannot hang or exhaust the batch. No OCR: scanned or
image-only pages yield no text.
"""
import logging
import multiprocessing
import queue

TEXT_PAGE_LIMIT = 60  # beyond this, read the first and last TEXT_PAGE_LIMIT // 2 pages
WALK_LIMIT = 50_000
DEFAULT_TIMEOUT_SECONDS = 60


class PdfReadError(Exception):
    """The file could not be read as a PDF; the message is a short machine-readable reason."""


def _text(value):
    text = " ".join(str(value).split()) if value is not None else ""
    return text or None


def _selected_pages(count):
    if count <= TEXT_PAGE_LIMIT:
        return list(range(count))
    half = TEXT_PAGE_LIMIT // 2
    return list(range(half)) + list(range(count - half, count))


def _active_content(reader):
    from pypdf.generic import ArrayObject, DictionaryObject, IndirectObject

    found = {"javascript": False, "launch": False, "uris": 0, "truncated": False}
    seen, stack, visits = set(), [reader.trailer], 0
    while stack:
        value = stack.pop()
        if isinstance(value, IndirectObject):
            if value.idnum in seen:
                continue
            seen.add(value.idnum)
            value = value.get_object()
        visits += 1
        if visits > WALK_LIMIT:
            found["truncated"] = True
            break
        if isinstance(value, DictionaryObject):
            action = value.get("/S")
            found["javascript"] |= "/JS" in value or action == "/JavaScript"
            found["launch"] |= action == "/Launch"
            found["uris"] += action == "/URI"
            stack.extend(item for key, item in value.items() if key not in ("/Parent", "/P"))
        elif isinstance(value, ArrayObject):
            stack.extend(value)
    return found


def extract(path):
    """Read one PDF in this process. Raises PdfReadError for unreadable files."""
    from pypdf import PdfReader
    from pypdf.errors import DependencyError, FileNotDecryptedError, PdfReadError as PypdfReadError

    logging.getLogger("pypdf").setLevel(logging.ERROR)  # malformed-file chatter is reported via warnings
    warnings = []
    try:
        reader = PdfReader(path, strict=False)
        encrypted = reader.is_encrypted
        decrypted = False
        if encrypted:
            try:
                # Permission-only encryption opens with the empty user password, as any viewer does.
                decrypted = bool(reader.decrypt(""))
            except (DependencyError, NotImplementedError) as error:
                warnings.append(f"encrypted_pdf_unsupported:{type(error).__name__}")
            if not decrypted:
                return {"pdf_version": reader.pdf_header.removeprefix("%PDF-"), "page_count": None, "encrypted": True,
                        "decrypted": False, "metadata": {}, "xmp_title": None, "pages": [], "image_only_pages": [],
                        "javascript": None, "launch": None, "uri_count": None, "warnings": warnings or ["encrypted_pdf"]}
        page_count = len(reader.pages)
    except (FileNotDecryptedError, PypdfReadError, ValueError, KeyError, TypeError, AttributeError,
            IndexError, RecursionError, OSError) as error:
        raise PdfReadError(f"unreadable_pdf:{type(error).__name__}:{str(error)[:120]}") from error

    metadata = {}
    try:
        info = reader.metadata or {}
        for key in ("/Title", "/Subject", "/Keywords", "/Creator", "/Producer"):
            if text := _text(info.get(key)):
                metadata[key[1:].lower()] = text
    except Exception as error:  # noqa: BLE001 - metadata is optional; a broken dictionary must not stop the file
        warnings.append(f"metadata_unreadable:{type(error).__name__}")
    xmp_title = None
    try:
        xmp = reader.xmp_metadata
        titles = (xmp.dc_title or {}) if xmp else {}
        xmp_title = _text(titles.get("x-default") or next(iter(titles.values()), None))
    except Exception as error:  # noqa: BLE001
        warnings.append(f"xmp_unreadable:{type(error).__name__}")

    pages, image_only = [], []
    selected = _selected_pages(page_count)
    if len(selected) < page_count:
        warnings.append(f"text_read_from_{len(selected)}_of_{page_count}_pages")
    for index in selected:
        try:
            page = reader.pages[index]
            text = page.extract_text() or ""
        except Exception as error:  # noqa: BLE001 - one bad page must not stop the file
            warnings.append(f"page_text_failed:{index + 1}:{type(error).__name__}")
            continue
        if text.strip():
            pages.append({"index": index, "text": text})
        else:
            try:
                resources = page.get("/Resources")
                resources = resources.get_object() if resources is not None else {}
                if resources.get("/XObject"):
                    image_only.append(index)
            except Exception:  # noqa: BLE001
                pass

    try:
        active = _active_content(reader)
    except Exception as error:  # noqa: BLE001
        active = {"javascript": None, "launch": None, "uris": None, "truncated": False}
        warnings.append(f"active_content_check_failed:{type(error).__name__}")
    if active["truncated"]:
        warnings.append("active_content_check_truncated")

    return {
        "pdf_version": reader.pdf_header.removeprefix("%PDF-"),
        "page_count": page_count,
        "encrypted": encrypted,
        "decrypted": decrypted,
        "metadata": metadata,
        "xmp_title": xmp_title,
        "pages": pages,
        "image_only_pages": image_only,
        "javascript": active["javascript"],
        "launch": active["launch"],
        "uri_count": active["uris"],
        "warnings": warnings,
    }


def _worker(path, results):
    try:
        results.put({"ok": extract(path)})
    except PdfReadError as error:
        results.put({"error": str(error)})
    except Exception as error:  # noqa: BLE001 - report, never crash the batch
        results.put({"error": f"unreadable_pdf:{type(error).__name__}"})


def extract_isolated(path, timeout=DEFAULT_TIMEOUT_SECONDS):
    """extract() in a separate process; a timeout or crash becomes PdfReadError. timeout=None runs in-process."""
    if timeout is None:
        return extract(path)
    context = multiprocessing.get_context("spawn")
    results = context.Queue()
    process = context.Process(target=_worker, args=(str(path), results), daemon=True)
    process.start()
    try:
        outcome = results.get(timeout=timeout)
    except queue.Empty:
        outcome = {"error": f"extraction_timeout:{timeout}s"}
    finally:
        process.join(1)
        if process.is_alive():
            process.terminate()
            process.join()
    if "error" in outcome:
        raise PdfReadError(outcome["error"])
    return outcome["ok"]
