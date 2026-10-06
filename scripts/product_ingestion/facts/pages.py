"""Page text for fact extraction (#28): plain text, layout text, and an optional Adobe-CNS1 decode.

Some brochures (ManuTerm) draw Chinese with CID fonts that have no ToUnicode map, so pypdf returns raw CIDs
as if they were characters. When those fonts declare Adobe-CNS1 and are CFF-based (CIDFontType0), each CID
has a standard Unicode value. Given a local cidToUnicode table (one hex code per line, line N = CID N, e.g.
poppler-data's cidToUnicode/Adobe-CNS1, not shipped in this repo), only text drawn in such fonts is decoded.
Decoded text can still have characters out of order (glyphs drawn out of sequence); pages that needed the
decode are flagged so their facts are reviewed with lower confidence.
"""
import logging
from dataclasses import dataclass, field


@dataclass
class Page:
    number: int
    text: str
    layout: str = ""
    cid_fonts_without_unicode: bool = False
    cid_decoded: bool = False
    # One flag per non-whitespace character of `text`: True where the character was decoded from a CID.
    decoded_mask: list = field(default_factory=list)
    warnings: list = field(default_factory=list)

    @property
    def sources(self):
        return [self.text, self.layout]


def load_cid_map(path):
    with open(path, encoding="ascii") as handle:
        return [int(line.strip() or "0", 16) for line in handle]


def _unmapped_cns1(font):
    try:
        if font is None or font.get("/Subtype") != "/Type0" or "/ToUnicode" in font:
            return False
        descendant = font["/DescendantFonts"][0].get_object()
        info = descendant.get("/CIDSystemInfo")
        info = info.get_object() if info is not None else {}
        return descendant.get("/Subtype") == "/CIDFontType0" and info.get("/Ordering") == "CNS1"
    except (KeyError, IndexError, AttributeError, TypeError):
        return False


def _page_fonts(page):
    resources = page.get("/Resources")
    resources = resources.get_object() if resources is not None else {}
    fonts = resources.get("/Font") or {}
    return [font.get_object() for font in fonts.values()]


def load_pages(path, cid_map=None):
    """Returns a list of Page. Raises ValueError for an unreadable PDF."""
    from pypdf import PdfReader
    from pypdf.errors import PdfReadError

    logging.getLogger("pypdf").setLevel(logging.ERROR)
    try:
        reader = PdfReader(path, strict=False)
        count = len(reader.pages)
    except (PdfReadError, ValueError, KeyError, TypeError, OSError) as error:
        raise ValueError(f"unreadable_pdf:{type(error).__name__}") from error

    pages = []
    for index in range(count):
        page = reader.pages[index]
        result = Page(number=index + 1, text="")
        try:
            result.cid_fonts_without_unicode = any(_unmapped_cns1(font) for font in _page_fonts(page))
            if result.cid_fonts_without_unicode and cid_map:
                parts = []

                def visit(text, _cm, _tm, font, _size):
                    decoded = _unmapped_cns1(font)
                    if decoded:
                        text = "".join(chr(cid_map[ord(char)]) if ord(char) < len(cid_map) and cid_map[ord(char)]
                                       else "□" for char in text)
                    parts.append((text, decoded))

                page.extract_text(visitor_text=visit)
                result.text = "".join(text for text, _ in parts)
                result.decoded_mask = [decoded for text, decoded in parts for char in text if not char.isspace()]
                result.cid_decoded = True
            else:
                result.text = page.extract_text() or ""
                if result.cid_fonts_without_unicode:
                    result.warnings.append(f"page {index + 1}: CID fonts without Unicode map; text partly garbled "
                                           "(pass --cns1-cid-map to decode)")
            result.layout = page.extract_text(extraction_mode="layout") or ""
        except Exception as error:  # noqa: BLE001 - one bad page must not stop the document
            result.warnings.append(f"page {index + 1}: text extraction failed ({type(error).__name__})")
        pages.append(result)
    return pages
