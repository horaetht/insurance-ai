"""Page layout for machine verification (#73): table rows and cells rebuilt from word positions.

Two sources, both deterministic:

- Ruled tables (pdfplumber.extract_tables): used when a table on the page has the row label in its first column.
- Line geometry (pdfplumber.extract_words): Manulife summary tables are often unruled, and draw digits in a Latin font
  raised by about 0.8 x the font size above the Chinese text of the same visual line ("15  65" above "日至  歲").
  A line made only of ASCII tokens, sitting that far above a line with CJK text, is merged into it ("baseline repair").
  Cells are runs of tokens on a line separated by a horizontal gap.

Nothing here interprets values; rules.py does. Every cell keeps its page coordinates so a verdict can cite them.
"""
import re
from dataclasses import dataclass, field

CJK = re.compile(r"[㐀-鿿]")
ASCII_ONLY = re.compile(r"^[\x20-\x7e•]+$")  # ASCII, plus list bullets drawn on the raised-digit line
RAISE_RATIO = (0.65, 0.95)  # raised-digit offset as a fraction of the font size
CELL_GAP = 7.0  # points between tokens that start a new cell


@dataclass
class Token:
    text: str
    x0: float
    x1: float
    top: float
    size: float


@dataclass
class Cell:
    text: str
    x0: float
    x1: float
    top: float

    @property
    def center(self):
        return (self.x0 + self.x1) / 2


@dataclass
class Line:
    top: float
    tokens: list = field(default_factory=list)

    def cells(self, gap=CELL_GAP, min_x=None):
        tokens = [t for t in sorted(self.tokens, key=lambda t: t.x0) if min_x is None or t.x0 >= min_x]
        cells = []
        for token in tokens:
            if cells and token.x0 - cells[-1].x1 <= gap:
                last = cells[-1]
                last.text += token.text
                last.x1 = max(last.x1, token.x1)
            else:
                cells.append(Cell(token.text, token.x0, token.x1, self.top))
        return cells

    @property
    def text(self):
        return "".join(t.text for t in sorted(self.tokens, key=lambda t: t.x0))


def _group_lines(tokens, tolerance=2.0):
    lines = []
    for token in sorted(tokens, key=lambda t: (t.top, t.x0)):
        if lines and abs(token.top - lines[-1].top) <= tolerance:
            lines[-1].tokens.append(token)
        else:
            lines.append(Line(token.top, [token]))
    return lines


def _overlaps(token, others, tolerance=1.0):
    return any(min(token.x1, o.x1) - max(token.x0, o.x0) > tolerance for o in others)


def _repair_baselines(lines):
    """Merges lines of raised ASCII tokens (digits drawn above their CJK line) into the CJK line below."""
    result = []
    for index, line in enumerate(lines):
        if all(ASCII_ONLY.match(t.text) for t in line.tokens):
            size = max(t.size for t in line.tokens)
            target = next(
                (other for other in lines[index + 1:]
                 if RAISE_RATIO[0] * size <= other.top - line.top <= RAISE_RATIO[1] * size
                 and any(CJK.search(t.text) for t in other.tokens)
                 # Raised digits never overlap the text of their own line: they abut their units ("15" ends where "日至"
                 # starts) or sit in empty value columns next to the row label. Text they would overlap is another line.
                 and not any(_overlaps(t, other.tokens) for t in line.tokens)),
                None,
            )
            if target is not None:
                target.tokens.extend(line.tokens)
                continue
        result.append(line)
    return result


class PageLayout:
    def __init__(self, page, max_x=None):
        self.page = page
        x0, _, x1, _ = page.bbox
        right = x1 if max_x is None else min(x1, max_x)
        # Characters, not words: raised digits sit in the gaps between the characters of their own line, which a word
        # spanning those gaps would hide. Only the visible page: some brochures carry the facing page of a spread
        # outside the page box.
        tokens = [
            Token(c["text"], c["x0"], c["x1"], c["top"], c["size"])
            for c in page.chars
            if c["text"].strip() and c["x0"] >= x0 - 1 and c["x1"] <= right + 1
        ]
        self.lines = _repair_baselines(_group_lines(tokens))
        self._tables = None

    @property
    def text(self):
        return "\n".join(line.text for line in self.lines)

    def tables(self):
        if self._tables is None:
            try:
                self._tables = [t for t in self.page.extract_tables() if t]
            except Exception:  # noqa: BLE001 - a table that cannot be parsed is simply not used
                self._tables = []
        return self._tables

    def table_row(self, label_pattern):
        """(header_rows, row) from a ruled table whose first column matches the label, or None. Cells are strings."""
        pattern = re.compile(label_pattern)
        for table in self.tables():
            for index, row in enumerate(table):
                first = (row[0] or "").replace("\n", "").replace(" ", "")
                if first and pattern.search(first):
                    return table[:index], row
        return None

    def label_rows(self, labels, continuations=(), label_column_x=None, stacked=False):
        """Rows of an unruled table: {label: [lines]} from the line whose first token is a known label to the next row.

        labels: regex patterns of known first-column labels. The label column is where the leftmost known label starts.
        A line starting in the label column with an unknown text ends the current row, except the continuation
        patterns (sub-labels such as 香港／澳門, or a label split over two lines), which stay inside it.
        """
        compiled = [(label, re.compile(label)) for label in labels]
        extra = [re.compile(c) for c in continuations]
        starts = [line.cells()[0] for line in self.lines]
        if label_column_x is None:
            known = [t.x0 for t in starts if any(p.match(t.text.replace(" ", "")) for _, p in compiled)]
            if not known:
                return {}
            label_column_x = min(known)
        rows = {}
        current = None
        for line, first in zip(self.lines, starts):
            text = first.text.replace(" ", "")
            in_label_column = first.x0 <= label_column_x + 4
            match = next((label for label, pattern in compiled if pattern.match(text)), None) if in_label_column else None
            if match is not None:
                current = match
                rows.setdefault(current, []).append(line)
            elif in_label_column and not stacked and not any(p.match(text) for p in extra):
                current = None
            elif current is not None:
                rows[current].append(line)
        return rows
