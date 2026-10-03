"""Builds small synthetic PDFs for tests, so no real insurer document is ever committed.

Latin lines use a standard Type1 font; any line with non-ASCII text uses a Type0 (Identity-H) font
with a ToUnicode CMap, the way CJK text appears in real brochures.
"""
import zlib


def _literal(text):
    return "(" + text.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)") + ")"


def _utf16(text):
    return "".join(f"{b:02X}" for b in text.encode("utf-16-be"))


CID_BASE = 200  # first CID used for non-ASCII characters (keeps clear of control-character code points)


def cid_assignments(pages):
    """char → CID for every character of every non-ASCII line, in order of first use."""
    cids = {}
    for page in pages:
        for line in page:
            if not line.isascii():
                for char in line:
                    cids.setdefault(char, CID_BASE + len(cids))
    return cids


def build_pdf(pages, *, title=None, subject=None, xmp_title=None, compress=True, object_stream=False,
              encrypted=False, javascript=False, reversed_text=False, info_title_bytes=None,
              cns1_without_unicode=False):
    """pages: list of pages, each a list of text lines. Returns PDF bytes.

    cns1_without_unicode: draw non-ASCII lines with an Adobe-CNS1 CIDFontType0 font that has no ToUnicode map
    (like the ManuTerm brochure), so text extraction returns raw CIDs (see cid_assignments).
    """
    cids = cid_assignments(pages)

    objects = {}  # num → bytes body (without "N 0 obj")
    streams = {}  # num → (dict text, data)

    def stream(num, data, extra=""):
        if compress:
            data = zlib.compress(data)
            extra += " /Filter /FlateDecode"
        streams[num] = (f"<< /Length {len(data)}{extra} >>", data)

    page_nums, next_num = [], 10
    for page in pages:
        ops = ["BT", "72 760 Td"]
        for index, line in enumerate(page):
            line = line[::-1] if reversed_text else line
            if index:
                ops.append("0 -18 Td")
            if line.isascii():
                ops.append(f"/F1 12 Tf {_literal(line)} Tj")
            else:
                ops.append("/F2 12 Tf <" + "".join(f"{cids[c]:04X}" for c in line) + "> Tj")
        ops.append("ET")
        content_num, page_num = next_num, next_num + 1
        next_num += 2
        stream(content_num, "\n".join(ops).encode("latin-1"))
        objects[page_num] = (f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents {content_num} 0 R "
                             f"/Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> >>")
        page_nums.append(page_num)

    catalog = "<< /Type /Catalog /Pages 2 0 R"
    if xmp_title:
        catalog += " /Metadata 8 0 R"
        xmp = ('<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF><rdf:Description><dc:title><rdf:Alt>'
               f'<rdf:li xml:lang="x-default">{xmp_title}</rdf:li></rdf:Alt></dc:title></rdf:Description>'
               '</rdf:RDF></x:xmpmeta>').encode("utf-8")
        streams[8] = (f"<< /Type /Metadata /Subtype /XML /Length {len(xmp)} >>", xmp)
    if javascript:
        catalog += " /OpenAction << /S /JavaScript /JS (app.alert\\(1\\)) >> /URI << /S /URI /URI (https://example.com/) >>"
    objects[1] = catalog + " >>"
    objects[2] = f"<< /Type /Pages /Kids [{' '.join(f'{n} 0 R' for n in page_nums)}] /Count {len(page_nums)} >>"
    objects[4] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>"
    if cns1_without_unicode:
        objects[5] = ("<< /Type /Font /Subtype /Type0 /BaseFont /SyntheticCNS /Encoding /Identity-H "
                      "/DescendantFonts [<< /Type /Font /Subtype /CIDFontType0 /BaseFont /SyntheticCNS /DW 1000 "
                      "/CIDSystemInfo << /Registry (Adobe) /Ordering (CNS1) /Supplement 7 >> >>] >>")
    else:
        objects[5] = ("<< /Type /Font /Subtype /Type0 /BaseFont /Synthetic /Encoding /Identity-H /ToUnicode 6 0 R "
                      "/DescendantFonts [<< /Type /Font /Subtype /CIDFontType2 /BaseFont /Synthetic /DW 1000 "
                      "/CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> >>] >>")
    cmap = ["/CIDInit /ProcSet findresource begin 12 dict begin begincmap",
            "1 begincodespacerange <0000> <FFFF> endcodespacerange",
            f"{len(cids)} beginbfchar"] + [f"<{cid:04X}> <{_utf16(char)}>" for char, cid in cids.items()] + \
           ["endbfchar endcmap CMapName currentdict /CMap defineresource pop end end"]
    stream(6, "\n".join(cmap).encode("latin-1"))

    info = []
    if info_title_bytes is not None:
        info.append("/Title <" + info_title_bytes.hex() + ">")
    elif title is not None:
        info.append(f"/Title <FEFF{_utf16(title)}>")
    if subject is not None:
        info.append(f"/Subject <FEFF{_utf16(subject)}>")
    objects[3] = "<< " + " ".join(info) + " >>"

    out = bytearray(b"%PDF-1.7\n%\xe2\xe3\xcf\xd3\n")
    offsets = {}
    compressible = [n for n in sorted(objects) if n not in (3,)] if object_stream else []
    if compressible:
        header, body = [], b""
        for num in compressible:
            header.append(f"{num} {len(body)}")
            body += objects.pop(num).encode("latin-1") + b"\n"
        head = " ".join(header).encode() + b"\n"
        stream(7, head + body, f" /Type /ObjStm /N {len(compressible)} /First {len(head)}")

    for num in sorted(set(objects) | set(streams)):
        offsets[num] = len(out)
        out += f"{num} 0 obj\n".encode()
        if num in streams:
            dictionary, data = streams[num]
            out += dictionary.encode("latin-1") + b"\nstream\n" + data + b"\nendstream"
        else:
            out += objects[num].encode("latin-1")
        out += b"\nendobj\n"

    trailer = "/Root 1 0 R /Info 3 0 R"
    if encrypted:
        trailer += " /Encrypt << /Filter /Standard /V 1 /R 2 /O <00> /U <00> /P -4 >>"
    size = max(offsets) + 2
    if object_stream:  # cross-reference stream instead of a classic trailer (PDF 1.5+)
        xref_num = max([*offsets, *compressible]) + 1
        size = xref_num + 1
        start = len(out)
        offsets[xref_num] = start
        rows = bytearray()
        for num in range(size):  # type 1: byte offset; type 2: (object stream 7, index); type 0: free
            if num in offsets:
                rows += bytes([1]) + offsets[num].to_bytes(4, "big") + (0).to_bytes(2, "big")
            elif num in compressible:
                rows += bytes([2]) + (7).to_bytes(4, "big") + compressible.index(num).to_bytes(2, "big")
            else:
                rows += bytes([0]) + (0).to_bytes(4, "big") + (65535 if num == 0 else 0).to_bytes(2, "big")
        out += (f"{xref_num} 0 obj\n<< /Type /XRef /Size {size} {trailer} /W [1 4 2] /Length {len(rows)} >>\n"
                "stream\n").encode() + bytes(rows) + b"\nendstream\nendobj\n"
        out += f"startxref\n{start}\n%%EOF\n".encode()
    else:
        start = len(out)
        out += f"xref\n0 {size}\n0000000000 65535 f \n".encode()
        for num in range(1, size):
            out += (f"{offsets[num]:010d} 00000 n \n" if num in offsets else "0000000000 65535 f \n").encode()
        out += f"trailer\n<< /Size {size} {trailer} >>\nstartxref\n{start}\n%%EOF\n".encode()
    return bytes(out)
