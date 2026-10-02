"""Minimal read-only PDF reader (standard library only) for import metadata.

Reads the PDF structure as data: objects, the document info dictionary, XMP title, the page tree and
the text drawn on selected pages. Nothing in the file is executed or followed: JavaScript, launch
actions and links are only counted so a reviewer can see them. Every limit (decompressed bytes,
object count, nesting depth) fails closed with PdfError or a warning instead of exhausting memory.

Not supported (reported, never guessed): encrypted documents (text and metadata are not decrypted),
scanned pages without a text layer (no OCR), and fonts without a Unicode mapping.
"""
import re
import zlib

MAX_STREAM_BYTES = 20_000_000
MAX_TOTAL_DECODED_BYTES = 120_000_000
MAX_OBJECTS = 200_000
MAX_DEPTH = 64
MAX_PAGES = 5_000

_WS = b"\x00\t\n\x0c\r "
_DELIMS = b"()<>[]{}/%"
_OBJ = re.compile(rb"(?<![0-9])(\d{1,10})[ \t\r\n\x00\x0c]+(\d{1,5})[ \t\r\n\x00\x0c]+obj(?![A-Za-z])")
_NUMBER = re.compile(rb"[+-]?(?:\d+\.?\d*|\.\d+)")
_REF_TAIL = re.compile(rb"[ \t\r\n\x00\x0c]+(\d{1,5})[ \t\r\n\x00\x0c]+R(?![A-Za-z0-9])")
_HEADER = re.compile(rb"%PDF-(\d\.\d)")


class PdfError(Exception):
    """The file is not a readable PDF (or exceeds a safety limit)."""


class Name(str):
    """A PDF name object (/Type → Name('Type'))."""


class Keyword(str):
    """A bare token: true/false/null are converted; anything else (e.g. content operators) stays a Keyword."""


class Ref:
    __slots__ = ("num",)

    def __init__(self, num):
        self.num = num


class Stream:
    __slots__ = ("dict", "raw")

    def __init__(self, dictionary, raw):
        self.dict = dictionary
        self.raw = raw


def _skip_ws(data, i):
    n = len(data)
    while i < n:
        c = data[i]
        if c in _WS:
            i += 1
        elif c == 0x25:  # % comment
            while i < n and data[i] not in b"\r\n":
                i += 1
        else:
            break
    return i


def _regular_end(data, i):
    n = len(data)
    while i < n and data[i] not in _WS and data[i] not in _DELIMS:
        i += 1
    return i


def _literal_string(data, i):
    out, depth, n = bytearray(), 1, len(data)
    i += 1
    while i < n:
        c = data[i]
        if c == 0x5C:  # backslash
            i += 1
            if i >= n:
                break
            c = data[i]
            simple = {0x6E: 10, 0x72: 13, 0x74: 9, 0x62: 8, 0x66: 12, 0x28: 0x28, 0x29: 0x29, 0x5C: 0x5C}
            if c in simple:
                out.append(simple[c])
                i += 1
            elif 0x30 <= c <= 0x37:
                end = i
                while end < min(i + 3, n) and 0x30 <= data[end] <= 0x37:
                    end += 1
                out.append(int(data[i:end], 8) & 0xFF)
                i = end
            elif c in b"\r\n":  # line continuation
                i += 2 if data[i:i + 2] == b"\r\n" else 1
            else:
                out.append(c)
                i += 1
            continue
        if c == 0x28:
            depth += 1
        elif c == 0x29:
            depth -= 1
            if depth == 0:
                return bytes(out), i + 1
        out.append(c)
        i += 1
    raise PdfError("unterminated string")


def parse_object(data, i, depth=0):
    """Parse one PDF object at data[i:]. Returns (value, next index)."""
    if depth > MAX_DEPTH:
        raise PdfError("nesting too deep")
    i = _skip_ws(data, i)
    if i >= len(data):
        raise PdfError("unexpected end of data")
    c = data[i]
    if data.startswith(b"<<", i):
        result, i = {}, i + 2
        while True:
            i = _skip_ws(data, i)
            if data.startswith(b">>", i):
                return result, i + 2
            key, i = parse_object(data, i, depth + 1)
            if not isinstance(key, Name):
                raise PdfError("dictionary key is not a name")
            value, i = parse_object(data, i, depth + 1)
            result[key] = value
    if c == 0x3C:  # <hex>
        end = data.find(b">", i)
        if end < 0:
            raise PdfError("unterminated hex string")
        digits = bytes(b for b in data[i + 1:end] if b not in _WS)
        if len(digits) % 2:
            digits += b"0"
        try:
            return bytes.fromhex(digits.decode("ascii")), end + 1
        except ValueError as error:
            raise PdfError("bad hex string") from error
    if c == 0x5B:  # [
        result, i = [], i + 1
        while True:
            i = _skip_ws(data, i)
            if i >= len(data):
                raise PdfError("unterminated array")
            if data[i] == 0x5D:
                return result, i + 1
            value, i = parse_object(data, i, depth + 1)
            result.append(value)
    if c == 0x28:
        return _literal_string(data, i)
    if c == 0x2F:  # /Name
        end = _regular_end(data, i + 1)
        raw = re.sub(rb"#([0-9A-Fa-f]{2})", lambda m: bytes([int(m.group(1), 16)]), data[i + 1:end])
        return Name(raw.decode("latin-1")), end
    number = _NUMBER.match(data, i)
    if number:
        text = number.group()
        if b"." not in text:
            ref = _REF_TAIL.match(data, number.end())
            if ref:
                return Ref(int(text)), ref.end()
            return int(text), number.end()
        return float(text), number.end()
    end = _regular_end(data, i)
    if end == i:
        raise PdfError(f"unexpected byte {c:#x}")
    token = data[i:end].decode("latin-1")
    return {"true": True, "false": False, "null": None}.get(token, Keyword(token)), end


def decode_text_string(value):
    """PDF text string → str. UTF-16 (BOM) and UTF-8 are decoded; other non-ASCII bytes return None."""
    if not isinstance(value, bytes):
        return None
    try:
        if value.startswith(b"\xfe\xff"):
            text = value[2:].decode("utf-16-be")
        elif value.startswith(b"\xff\xfe"):
            text = value[2:].decode("utf-16-le")
        elif value.startswith(b"\xef\xbb\xbf"):
            text = value[3:].decode("utf-8")
        else:
            text = value.decode("utf-8")  # ASCII is a subset; legacy 8-bit encodings are not guessed
    except UnicodeDecodeError:
        return None
    text = re.sub(r"\s+", " ", text.replace("\x00", "")).strip()
    return text or None


# ---------------------------------------------------------------------------------------------------
class _CMap:
    """ToUnicode CMap: codespace ranges, bfchar and bfrange mappings."""

    def __init__(self, text):
        self.lengths = set()
        self.chars = {}
        self.ranges = []  # (lo, hi, nbytes, start str | list[str])
        for block in re.findall(r"begincodespacerange(.*?)endcodespacerange", text, re.S):
            for lo, _ in re.findall(r"<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>", block):
                self.lengths.add(len(lo) // 2)
        for block in re.findall(r"beginbfchar(.*?)endbfchar", text, re.S):
            for src, dst in re.findall(r"<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]*)>", block):
                self.chars[(int(src, 16), len(src) // 2)] = _utf16(dst)
                self.lengths.add(len(src) // 2)
        for block in re.findall(r"beginbfrange(.*?)endbfrange", text, re.S):
            for lo, hi, dst, array in re.findall(
                    r"<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*(?:<([0-9A-Fa-f]*)>|\[([^\]]*)\])", block):
                start = [_utf16(item) for item in re.findall(r"<([0-9A-Fa-f]*)>", array)] if array else _utf16(dst)
                self.ranges.append((int(lo, 16), int(hi, 16), len(lo) // 2, start))
                self.lengths.add(len(lo) // 2)

    def lookup(self, code, nbytes):
        if (code, nbytes) in self.chars:
            return self.chars[(code, nbytes)]
        for lo, hi, width, start in self.ranges:
            if width == nbytes and lo <= code <= hi:
                if isinstance(start, list):
                    return start[code - lo] if code - lo < len(start) else None
                if not start:
                    return None
                return start[:-1] + chr(min(ord(start[-1]) + code - lo, 0x10FFFF))
        return None


def _utf16(hex_digits):
    try:
        return bytes.fromhex(hex_digits).decode("utf-16-be")
    except (ValueError, UnicodeDecodeError):
        return ""


_GLYPHS = {"space": " ", "period": ".", "comma": ",", "hyphen": "-", "colon": ":", "slash": "/",
           "parenleft": "(", "parenright": ")", "underscore": "_", "ampersand": "&", "quoteright": "'",
           "zero": "0", "one": "1", "two": "2", "three": "3", "four": "4", "five": "5", "six": "6",
           "seven": "7", "eight": "8", "nine": "9"}


def _glyph_char(name):
    if len(name) == 1:
        return name
    if re.fullmatch(r"uni[0-9A-Fa-f]{4}", name):
        return chr(int(name[3:], 16))
    return _GLYPHS.get(name)


class _Font:
    def __init__(self, doc, font):
        font = doc.resolve(font) if font is not None else {}
        font = font if isinstance(font, dict) else {}
        self.composite = doc.resolve(font.get("Subtype")) == "Type0"
        self.cmap = None
        self.ucs2 = False
        self.differences = {}
        to_unicode = doc.resolve(font.get("ToUnicode"))
        if isinstance(to_unicode, Stream):
            decoded = doc.decode_stream(to_unicode)
            if decoded:
                self.cmap = _CMap(decoded.decode("latin-1"))
        encoding = doc.resolve(font.get("Encoding"))
        if self.composite and isinstance(encoding, Name) and "UCS2" in encoding:
            self.ucs2 = True  # predefined Unicode CMaps such as UniCNS-UCS2-H
        if isinstance(encoding, dict):
            code = 0
            for item in doc.resolve(encoding.get("Differences")) or []:
                if isinstance(item, int):
                    code = item
                elif isinstance(item, Name):
                    char = _glyph_char(item)
                    if char:
                        self.differences[code] = char
                    code += 1

    def decode(self, raw):
        """Returns (text, undecodable byte count)."""
        if self.cmap and (self.cmap.chars or self.cmap.ranges):
            widths = sorted(self.cmap.lengths) or [2 if self.composite else 1]
            out, missing, i = [], 0, 0
            while i < len(raw):
                for width in widths:
                    if i + width <= len(raw):
                        mapped = self.cmap.lookup(int.from_bytes(raw[i:i + width], "big"), width)
                        if mapped is not None:
                            out.append(mapped)
                            i += width
                            break
                else:
                    missing += 1
                    i += widths[0]
            return "".join(out), missing
        if self.ucs2:
            return raw.decode("utf-16-be", errors="ignore"), 0
        if self.composite:
            return "", len(raw)  # Identity-H without ToUnicode: glyph ids, not characters
        return "".join(self.differences.get(b) or bytes([b]).decode("cp1252", errors="ignore") for b in raw), 0


# ---------------------------------------------------------------------------------------------------
class PdfDocument:
    def __init__(self, data, *, max_stream_bytes=MAX_STREAM_BYTES, max_total_decoded=MAX_TOTAL_DECODED_BYTES):
        header = _HEADER.search(data[:1024])
        if not header:
            raise PdfError("not a PDF (no %PDF- header)")
        self.version = header.group(1).decode()
        self.data = data
        self.max_stream_bytes = max_stream_bytes
        self.decode_budget = max_total_decoded
        self.warnings = []
        self.objects = {}
        self._scan_objects()
        if not self.objects:
            raise PdfError("no PDF objects found")
        trailer = self._trailer()
        self.encrypted = trailer.get("Encrypt") is not None
        if not self.encrypted:
            self._expand_object_streams()
        self.root = self.resolve(trailer.get("Root"))
        if not isinstance(self.root, dict):
            self.root = next((o for o in self.objects.values() if isinstance(o, dict) and o.get("Type") == "Catalog"), None)
        self.info = {} if self.encrypted else self._info(trailer)
        self.xmp_title = None if self.encrypted else self._xmp_title()
        self.pages = self._pages()
        self.page_count = len(self.pages) or None
        self.has_javascript, self.has_launch_action, self.uri_count = self._active_content()

    # -- objects ------------------------------------------------------------------------------------
    def _scan_objects(self):
        data, position, count = self.data, 0, 0
        while True:
            match = _OBJ.search(data, position)
            if not match:
                return
            count += 1
            if count > MAX_OBJECTS:
                raise PdfError("too many objects")
            try:
                value, end = parse_object(data, match.end())
                after = _skip_ws(data, end)
                if isinstance(value, dict) and data.startswith(b"stream", after):
                    value, end = self._read_stream(value, after + 6)
                self.objects[int(match.group(1))] = value  # later definitions (incremental updates) win
                position = end
            except (PdfError, ValueError, RecursionError):
                position = match.end()

    def _read_stream(self, dictionary, start):
        data = self.data
        if data.startswith(b"\r\n", start):
            start += 2
        elif data.startswith(b"\n", start) or data.startswith(b"\r", start):
            start += 1
        length = dictionary.get("Length")
        if isinstance(length, int) and 0 <= length <= len(data) - start:
            if data.startswith(b"endstream", _skip_ws(data, start + length)):
                return Stream(dictionary, data[start:start + length]), _skip_ws(data, start + length) + 9
        end = data.find(b"endstream", start)
        if end < 0:
            raise PdfError("unterminated stream")
        raw = data[start:end]
        raw = raw[:-2] if raw.endswith(b"\r\n") else raw[:-1] if raw.endswith((b"\n", b"\r")) else raw
        return Stream(dictionary, raw), end + 9

    def _trailer(self):
        trailer = {}
        for match in re.finditer(rb"trailer[ \t\r\n\x00\x0c]*<<", self.data):
            try:
                value, _ = parse_object(self.data, match.end() - 2)
                trailer.update({k: v for k, v in value.items() if k in ("Root", "Info", "Encrypt")})
            except PdfError:
                continue
        for value in self.objects.values():  # cross-reference streams (PDF 1.5+)
            if isinstance(value, Stream) and value.dict.get("Type") == "XRef":
                trailer.update({k: v for k, v in value.dict.items() if k in ("Root", "Info", "Encrypt")})
        return trailer

    def _expand_object_streams(self):
        for value in list(self.objects.values()):
            if not (isinstance(value, Stream) and value.dict.get("Type") == "ObjStm"):
                continue
            decoded = self.decode_stream(value)
            first, count = value.dict.get("First"), value.dict.get("N")
            if not decoded or not isinstance(first, int) or not isinstance(count, int):
                continue
            header = re.findall(rb"\d+", decoded[:first])
            for index in range(min(count, len(header) // 2)):
                num, offset = int(header[2 * index]), int(header[2 * index + 1])
                try:
                    self.objects.setdefault(num, parse_object(decoded, first + offset)[0])
                except (PdfError, ValueError, RecursionError):
                    continue

    def resolve(self, value, depth=0):
        while isinstance(value, Ref) and depth < 32:
            value = self.objects.get(value.num)
            depth += 1
        return None if isinstance(value, Ref) else value

    def decode_stream(self, stream):
        filters = self.resolve(stream.dict.get("Filter"))
        filters = [filters] if isinstance(filters, Name) else [self.resolve(f) for f in filters or []]
        data = stream.raw
        for name in filters:
            if name not in ("FlateDecode", "Fl"):
                return None  # images and legacy filters are not needed for metadata
            limit = min(self.max_stream_bytes, self.decode_budget)
            decompressor = zlib.decompressobj()
            try:
                out = decompressor.decompress(data, limit + 1)
            except zlib.error:
                self.warnings.append("corrupt_stream")
                return None
            if len(out) > limit or decompressor.unconsumed_tail:
                raise PdfError("decompressed stream exceeds the size limit")
            self.decode_budget -= len(out)
            data = out
        return data

    # -- document-level metadata --------------------------------------------------------------------
    def _info(self, trailer):
        info = self.resolve(trailer.get("Info"))
        if not isinstance(info, dict):
            return {}
        fields = ("Title", "Author", "Subject", "Keywords", "Creator", "Producer", "CreationDate", "ModDate")
        return {key: text for key in fields if (text := decode_text_string(self.resolve(info.get(key))))}

    def _xmp_title(self):
        metadata = self.resolve(self.root.get("Metadata")) if isinstance(self.root, dict) else None
        if not isinstance(metadata, Stream):
            return None
        decoded = self.decode_stream(metadata) if metadata.dict.get("Filter") else metadata.raw
        if not decoded:
            return None
        match = re.search(rb"<dc:title>.*?<rdf:li[^>]*>(.*?)</rdf:li>", decoded, re.S)
        if not match:
            return None
        try:
            text = match.group(1).decode("utf-8")
        except UnicodeDecodeError:
            return None
        text = re.sub(r"&lt;", "<", re.sub(r"&gt;", ">", re.sub(r"&amp;", "&", text)))
        return re.sub(r"\s+", " ", text).strip() or None

    def _pages(self):
        pages = []
        root = self.resolve(self.root.get("Pages")) if isinstance(self.root, dict) else None

        def walk(node, resources, seen, depth):
            if not isinstance(node, dict) or id(node) in seen or depth > MAX_DEPTH or len(pages) >= MAX_PAGES:
                return
            seen.add(id(node))
            resources = self.resolve(node.get("Resources")) or resources
            kids = self.resolve(node.get("Kids"))
            if node.get("Type") == "Page" or not isinstance(kids, list):
                pages.append((node, resources))
                return
            for kid in kids:
                walk(self.resolve(kid), resources, seen, depth + 1)

        walk(root, None, set(), 0)
        return pages

    def _active_content(self):
        """Counts actions anywhere in the object graph (e.g. inside /OpenAction or annotations)."""
        found = {"javascript": False, "launch": False, "uris": 0}

        def visit(value, depth):
            if depth > MAX_DEPTH:
                return
            if isinstance(value, Stream):
                value = value.dict
            if isinstance(value, dict):
                action = value.get("S")
                found["javascript"] |= "JS" in value or action == "JavaScript"
                found["launch"] |= action == "Launch"
                found["uris"] += action == "URI"
                for item in value.values():
                    visit(item, depth + 1)
            elif isinstance(value, list):
                for item in value:
                    visit(item, depth + 1)

        for value in self.objects.values():
            visit(value, 0)
        return found["javascript"], found["launch"], found["uris"]

    # -- text ---------------------------------------------------------------------------------------
    def page_text(self, index):
        """Text drawn on page `index` (0-based), lines separated by newlines. None if unavailable."""
        if self.encrypted or not -len(self.pages) <= index < len(self.pages):
            return None
        page, resources = self.pages[index]
        state = {"lines": [[]], "missing": 0}
        self._run_content(self._contents(page.get("Contents")), resources, state, depth=0)
        text = "\n".join(re.sub(r"[ \t]+", " ", "".join(line)).strip() for line in state["lines"])
        text = re.sub(r"\n{2,}", "\n", text).strip()
        if state["missing"]:
            self.warnings.append("undecodable_text")
        return text or None

    def _contents(self, contents):
        contents = self.resolve(contents)
        streams = contents if isinstance(contents, list) else [contents]
        parts = []
        for item in streams:
            item = self.resolve(item)
            if isinstance(item, Stream):
                decoded = self.decode_stream(item)
                if decoded is not None:
                    parts.append(decoded)
        return b"\n".join(parts)

    def _run_content(self, content, resources, state, depth):
        resources = resources if isinstance(resources, dict) else {}
        fonts_dict = self.resolve(resources.get("Font")) or {}
        fonts, font, operands, i = {}, None, [], 0
        lines = state["lines"]

        def emit(raw):
            if isinstance(raw, bytes) and font is not None:
                text, missing = font.decode(raw)
                lines[-1].append(text)
                state["missing"] += missing

        while True:
            i = _skip_ws(content, i)
            if i >= len(content):
                return
            try:
                token, i = parse_object(content, i)
            except PdfError:
                i = _regular_end(content, i + 1)
                operands = []
                continue
            if not isinstance(token, Keyword):
                operands.append(token)
                continue
            if token == "BI":  # inline image: skip binary data up to EI
                match = re.compile(rb"[ \t\r\n]EI(?![A-Za-z0-9])").search(content, i)
                i = match.end() if match else len(content)
            elif token == "Tf" and operands and isinstance(operands[0], Name):
                key = operands[0]
                if key not in fonts:
                    fonts[key] = _Font(self, fonts_dict.get(key)) if isinstance(fonts_dict, dict) else _Font(self, None)
                font = fonts[key]
            elif token == "Tj" and operands:
                emit(operands[-1])
            elif token in ("'", '"') and operands:
                lines.append([])
                emit(operands[-1])
            elif token == "TJ" and operands and isinstance(operands[-1], list):
                for item in operands[-1]:
                    if isinstance(item, bytes):
                        emit(item)
                    elif isinstance(item, (int, float)) and item < -250:
                        lines[-1].append(" ")
            elif token in ("T*", "ET") or (token in ("Td", "TD") and len(operands) >= 2 and operands[1] != 0) \
                    or token == "Tm":
                lines.append([])
            elif token == "Do" and operands and isinstance(operands[0], Name) and depth < 3:
                xobjects = self.resolve(resources.get("XObject")) or {}
                form = self.resolve(xobjects.get(operands[0])) if isinstance(xobjects, dict) else None
                if isinstance(form, Stream) and form.dict.get("Subtype") == "Form":
                    decoded = self.decode_stream(form)
                    if decoded:
                        self._run_content(decoded, self.resolve(form.dict.get("Resources")) or resources, state, depth + 1)
            operands = []
