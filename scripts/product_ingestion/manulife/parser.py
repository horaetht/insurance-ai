"""Deterministic parsing of saved or fetched Manulife HK pages. No network access.

Only structure is read: links, the page heading, canonical / hreflang links and the URL path. Body
copy is never captured; marketing text is not a coverage fact. Page layout assumptions are based on
URL patterns recorded in PR #14, not on live HTML (automated access returned HTTP 403), so every
result is a discovery candidate for human review.
"""
import re
from html.parser import HTMLParser
from pathlib import PurePosixPath
from urllib.parse import unquote, urlsplit

from scripts.product_ingestion.urls import canonicalize, is_allowed

INDEX_URL = "https://www.manulife.com.hk/zh-hk/individual/products.html"

# Must match the product_documents.document_type check constraint in supabase/migrations.
DOCUMENT_TYPES = (
    "product_brochure", "policy_provisions", "premium_table", "supplementary_leaflet",
    "hospital_list", "service_terms", "regulatory_document", "other",
)

# /{lang}/individual/products/{category}/[{subcategory}/]{slug}.html. One segment after products/ is a
# category landing page, not a product.
# /{lang}/individual/products/{category}/[{subcategory}/][{more}/…]{slug}.html. Depth varies on the official site
# (VHIS pages sit under health/vhis/voluntary-health-insurance-scheme/), so up to three directories may follow the
# subcategory. One segment after products/ is a category landing page, not a product.
_PRODUCT_PATH = re.compile(
    r"^/(?P<lang>zh-hk|en)/individual/products/(?P<category>[a-z0-9-]+)/"
    r"(?:(?P<subcategory>[a-z0-9-]+)/)?(?:[a-z0-9-]+/){0,3}(?P<slug>[a-z0-9]+(?:-[a-z0-9]+)*)\.html$"
)
# Documents under these path segments are marketing material (offers, campaigns), never the product brochure.
PROMOTIONAL_PATH_SEGMENTS = frozenset({"promotions"})


def is_promotional_url(url):
    return any(segment.lower() in PROMOTIONAL_PATH_SEGMENTS for segment in urlsplit(url or "").path.split("/"))
_PATH_LANGUAGES = {"zh-hk": "zh-HK", "en": "en", "zh-cn": "zh-CN", "sc": "zh-CN", "tc": "zh-HK"}

# Ordered: the first rule whose keyword appears wins. Specific labels come before generic ones
# ("補充單張" before "單張", promotional 條款及細則 is not a policy provision), and nothing matches the
# bare word 條款. Keywords are compared case-insensitively.
_RULES = (
    ("hospital_list", ("醫院名單", "醫院列表", "網絡醫院", "hospital list", "hospital-list", "network hospital")),
    ("premium_table", ("保費表", "保費率", "premium table", "premium-table", "premium rate", "premium_table")),
    ("policy_provisions", ("保單條款", "保單契約", "policy provision", "policy-provision", "policy_provision")),
    ("service_terms", ("服務條款", "service terms", "service-terms", "terms of service")),
    ("supplementary_leaflet", ("補充單張", "補充文件", "補充資料", "supplementary", "supplement")),
    ("regulatory_document", ("重要資料聲明書", "重要事實說明書", "重要事實陳述", "important facts statement", "key facts statement")),
    ("product_brochure", ("產品小冊子", "產品冊", "產品手冊", "產品單張", "產品概覽", "小冊子", "單張", "brochure", "leaflet")),
)

# A document naming itself ("本產品單張內…", "this brochure") identifies its own type wherever it appears.
# References to other documents ("請參閱保單條款") are deliberately not rules.
_SELF_REFERENCES = (
    ("product_brochure", ("本產品單張", "本產品手冊", "本產品冊子", "本產品小冊子", "this product brochure",
                          "this brochure", "this product leaflet", "this leaflet")),
    # Not 本保單條款: brochures write 「根據本保單條款給予…賠償」 ("under this policy's provisions"), which refers to
    # the policy, not to the document itself.
    ("policy_provisions", ("these policy provisions",)),
)

_BLOCKS = frozenset({"li", "p", "td", "th", "dd", "dt", "div", "section", "article", "tr"})
_LINK_END = "\x00"  # marks where a link ended inside a block's collected text
_VOID = frozenset({"area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"})


def _clean(text):
    return re.sub(r"\s+", " ", text or "").strip() or None


def path_language(url):
    for segment in urlsplit(url).path.lower().split("/"):
        if segment in _PATH_LANGUAGES:
            return _PATH_LANGUAGES[segment]
    return None


def classify_texts(sources):
    """sources: [(label, text)] in priority order. Returns (document_type, "label:keyword") or ("other", None).

    CJK keywords are matched with whitespace removed, since PDF text extraction often splits characters.
    """
    for source, text in sources:
        lowered = (text or "").lower()
        compact = re.sub(r"\s+", "", lowered)
        for document_type, keywords in _RULES:
            for keyword in keywords:
                if keyword in (lowered if keyword.isascii() else compact):
                    return document_type, f"{source}:{keyword}"
    return "other", None


def self_reference_types(text):
    """{document_type: phrase} for every self-referencing phrase found in text."""
    lowered = (text or "").lower()
    compact = re.sub(r"\s+", "", lowered)
    spaced = re.sub(r"\s+", " ", lowered)
    found = {}
    for document_type, phrases in _SELF_REFERENCES:
        for phrase in phrases:
            if phrase in (spaced if phrase.isascii() else compact):
                found.setdefault(document_type, phrase)
    return found


def classify_document(anchor_text, url, context=None):
    """Return (document_type, basis). Unrecognised documents are 'other' with basis None.

    The path is checked before the words: a promotional document stays 'other' even when its link says
    單張 / leaflet, so it can never be picked as the canonical product brochure.
    """
    if is_promotional_url(url):
        return "other", "promotional_path"
    filename = unquote(PurePosixPath(urlsplit(url).path).name)
    return classify_texts((("anchor_text", anchor_text), ("filename", filename), ("surrounding_text", context)))


class _PageParser(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.stack = []  # (tag, text parts) for each open element
        self.links = []  # (href, anchor text, text before the anchor in its enclosing block)
        self.meta = {}
        self.alternates = {}
        self.canonical = None
        self.h1 = None
        self._anchor = None
        self._h1_parts = None
        self._title_parts = None

    def handle_starttag(self, tag, attrs):
        attrs = {key: value or "" for key, value in attrs}
        if tag == "meta" and attrs.get("property") == "og:title":
            self.meta["og:title"] = attrs.get("content")
        elif tag == "link":
            rel = attrs.get("rel", "").lower().split()
            if "canonical" in rel:
                self.canonical = attrs.get("href")
            elif "alternate" in rel and attrs.get("hreflang"):
                self.alternates[attrs["hreflang"].lower()] = attrs.get("href")
        elif tag == "a" and attrs.get("href"):
            self._end_anchor()  # browsers close an open <a> when the next one starts
            block = next((parts for name, parts in reversed(self.stack) if name in _BLOCKS), None)
            self._anchor = {
                "href": attrs["href"],
                "parts": [],
                "fallback": attrs.get("title") or attrs.get("aria-label"),
                # Only the text since the previous link in this block, so a neighbour's label is not reused.
                "context": _clean("".join(block).split(_LINK_END)[-1]) if block is not None else None,
            }
        elif tag == "h1" and self.h1 is None:
            self._h1_parts = []
        elif tag == "title":
            self._title_parts = []
        if tag not in _VOID:
            self.stack.append((tag, []))

    def _end_anchor(self):
        if self._anchor is None:
            return
        anchor, self._anchor = self._anchor, None
        self.links.append((anchor["href"], _clean("".join(anchor["parts"])) or _clean(anchor["fallback"]), anchor["context"]))
        for _, parts in self.stack:
            parts.append(_LINK_END)

    def close(self):
        super().close()
        self._end_anchor()  # truncated page: keep the last link

    def handle_endtag(self, tag):
        if tag == "a":
            self._end_anchor()
        elif tag == "h1" and self._h1_parts is not None:
            self.h1 = _clean("".join(self._h1_parts))
            self._h1_parts = None
        elif tag == "title" and self._title_parts is not None:
            self.meta["title"] = _clean("".join(self._title_parts))
            self._title_parts = None
        # Tolerate unclosed and stray tags: pop back to the matching open tag, ignore the rest.
        for index in range(len(self.stack) - 1, -1, -1):
            if self.stack[index][0] == tag:
                del self.stack[index:]
                break

    def handle_data(self, data):
        for _, parts in self.stack:
            parts.append(data)
        if self._anchor is not None:
            self._anchor["parts"].append(data)
        for parts in (self._h1_parts, self._title_parts):
            if parts is not None:
                parts.append(data)


def _parse(html):
    parser = _PageParser()
    parser.feed(html)
    parser.close()
    return parser


def product_path_info(url):
    match = _PRODUCT_PATH.match(urlsplit(url).path)
    return match.groupdict() if match else None


def parse_index(html, page_url, hosts=None):
    """Return {"product_urls": [...], "skipped_external": [...]} in document order, deduplicated."""
    kwargs = {"hosts": hosts} if hosts else {}
    index_lang = urlsplit(page_url).path.strip("/").split("/")[0]
    product_urls, external = [], set()
    for href, _, _ in _parse(html).links:
        url = canonicalize(href, page_url)
        if url is None:
            continue
        if not is_allowed(url, **kwargs):
            external.add(url)
            continue
        info = product_path_info(url)
        # Same language as the index only; other languages are reached through hreflang alternates.
        if info and info["lang"] == index_lang and url not in product_urls:
            product_urls.append(url)
    return {"product_urls": product_urls, "skipped_external": sorted(external)}


def parse_product_page(html, page_url, hosts=None):
    """Normalise one product page. Unknown values stay None; warnings explain what is missing."""
    kwargs = {"hosts": hosts} if hosts else {}
    page = _parse(html)
    info = product_path_info(page_url) or {}
    language = _PATH_LANGUAGES.get(info.get("lang"))
    warnings = []

    name, name_source = page.h1, "h1"
    if not name:
        name, name_source = page.meta.get("og:title"), "og:title"
    if not name:
        name, name_source = page.meta.get("title"), "title"
    if not name:
        name_source = None
        warnings.append("name_not_found")

    canonical = canonicalize(page.canonical, page_url) if page.canonical else None
    if canonical and canonical != page_url:
        warnings.append(f"canonical_differs:{canonical}" if is_allowed(canonical, **kwargs) else "canonical_off_domain")

    alternates = {}
    for hreflang, href in sorted(page.alternates.items()):
        url = canonicalize(href, page_url)
        if url and is_allowed(url, **kwargs) and url != page_url:
            alternates[hreflang] = url

    documents, seen, external = [], set(), set()
    for href, text, context in page.links:
        url = canonicalize(href, page_url)
        if url is None or not urlsplit(url).path.lower().endswith(".pdf"):
            continue
        if not is_allowed(url, **kwargs):
            external.add(url)
            continue
        if url in seen:
            continue
        seen.add(url)
        document_type, basis = classify_document(text, url, context)
        documents.append({
            "document_type": document_type,
            "classification_basis": basis,
            "title": text or unquote(PurePosixPath(urlsplit(url).path).name),
            "source_url": url,
            "language": path_language(url),
            "promotional": is_promotional_url(url),
        })
    if not documents:
        warnings.append("no_documents_found")

    return {
        "slug": info.get("slug"),
        "name_zh_hk": name if language == "zh-HK" else None,
        "name_en": name if language == "en" else None,
        "name_source": name_source,
        "category": info.get("category"),
        "subcategory": info.get("subcategory"),
        "official_product_url": page_url,
        "page_language": language,
        "alternate_urls": alternates,
        "documents": documents,
        "skipped_external": sorted(external),
        "warnings": warnings,
    }
