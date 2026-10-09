"""Machine verification rules (#73). Deterministic: every verdict comes from parsing the official PDF, never from a model.

A fact is `verified` only when the source supports its complete value (units, currencies, bounds) and its complete
conditions, read from the right table row, column and sub-row, AND the stored facts of that row cover every variant the
row shows. It is `refuted` only when the authoritative summary-table row, parsed without ambiguity, gives a different
value under the same conditions. Anything else is an `exception` with the reasons, for a person.
"""
import re
from dataclasses import dataclass, field

POLICY_VERSION = "mv-1"
VERIFIER_VERSION = "mv-1.0"

# Summary-table row labels (first column) and the hard fact type each row carries.
ROW_LABELS = {
    "entry_age": r"投保年齡",
    "coverage_term": r"保障(年)?期$|保障年期",
    "premium_payment_term": r"保費繳付期",
    "policy_currency": r"(付款/)?保單貨幣",
    "minimum_nominal_amount": r"最低名義金額",
    "premium_frequency": r"保費繳付(方式|形式)",
    "payment_currencies": r"可選付款貨幣",
}
OTHER_LABELS = [r"產品(類別|類型|目的及性質)", r"保費結構", r"計劃選項", r"身故賠償", r"最高保費", r"每年自付費選項", r"最低年度保費", r"保費資料"]
CONTINUATIONS = [r"投保$", r"地區$", r"香港", r"澳門"]

CURRENCIES = {"港元": "HKD", "美元": "USD", "人民幣": "CNY", "加元": "CAD", "澳元": "AUD", "英鎊": "GBP", "新加坡元": "SGD", "澳門幣": "MOP"}
FREQUENCIES = {"每年": "annual", "每半年": "semi_annual", "每季": "quarterly", "每月": "monthly"}
REGIONS = {"香港": "HK", "澳門": "MO"}
PRODUCT_TYPES = {"危疾保障產品": "critical_illness_lump_sum", "償款住院保險產品": "indemnity_hospital_insurance", "萬用壽險": "universal_life"}
AGE_BASES = {"最接近一個生日所達之歲數": "age_nearest_birthday", "最接近生日之年齡": "age_nearest_birthday", "實際年齡": "actual_age"}


@dataclass
class Verdict:
    result: str  # verified | refuted | exception
    reasons: list = field(default_factory=list)
    locations: list = field(default_factory=list)
    method: str = ""


def squash(text):
    return re.sub(r"\s+", "", text or "").replace("╱", "／").replace("/", "／").replace("–", "-").replace("—", "-")


# ---------------------------------------------------------------------------------------------------------------
# Value parsers. Each returns a canonical value, or None when the text is not understood (never a guess).

def parse_age_ranges(text):
    """[(conditions, value)] for every age range in a cell. ManuTerm-style plan variants carry their own condition."""
    text = squash(text)
    variants = re.findall(r"(\d+)：(\d+)-(\d+)（適用於首個水平保費期為(\d+)年的保單）", text)
    if variants:
        return [({"level_premium_period_years": int(period)}, _age(lo, None, hi)) for _plan, lo, hi, period in variants]
    found = re.findall(r"(\d+)(日|天)?(?:至|-|~)(\d+)(歲)?", text)
    return [({}, _age(lo, unit, hi)) for lo, unit, hi, _ in found]


def _age(lo, unit, hi):
    return {"min": {"value": int(lo), "unit": "days" if unit in ("日", "天") else "years"}, "max": {"value": int(hi), "unit": "years"}}


def parse_payment_term(text):
    text = squash(text)
    if re.fullmatch(r"(整付保費|一次過繳付保費|整付)", text):
        return "single"
    match = re.fullmatch(r"(\d+)年", text)
    if match:
        return f"{match.group(1)}_years"
    match = re.fullmatch(r"至(\d+)歲", text)
    if match:
        return {"to_age": int(match.group(1))}
    if text.startswith("彈性保費"):
        return {"type": "flexible"}
    if "在受保人在世期間，須於每個保單年度繳交保費" in text:
        return {"type": "every_policy_year_while_insured_alive"}
    return None


def parse_coverage(text):
    text = squash(text)
    if re.match(r"^終身(（|$)", text):
        return {"type": "whole_of_life"}
    match = re.fullmatch(r"至(\d+)歲", text)
    if match:
        return {"to_age": int(match.group(1))}
    if text.startswith("保障期為一年") and "保證每年續保" in text:
        return {"type": "one_year_renewable"}
    return None


def parse_currencies(text):
    text = squash(text)
    text = re.sub(r"[（(][^）)]*[）)]", "", text)  # remarks in brackets are restrictions, read separately
    parts = [p for p in re.split(r"[／、或及和]", text) if p]
    codes = [CURRENCIES.get(p) for p in parts]
    return None if not codes or None in codes else codes


def parse_amounts(text):
    return [{"amount": int(n.replace(",", "")), "currency": CURRENCIES[c]}
            for n, c in re.findall(r"([\d,]+)(港元|美元|人民幣|加元|澳元|英鎊|新加坡元)", squash(text))]


def parse_frequencies(text):
    parts = [p for p in squash(text).split("／") if p]
    codes = [FREQUENCIES.get(p) for p in parts]
    return None if not codes or None in codes else codes


def same_set(a, b):
    return sorted(map(repr, a)) == sorted(map(repr, b))


# ---------------------------------------------------------------------------------------------------------------
# Table rows.

@dataclass
class Row:
    fact_type: str
    page: int
    document: str
    cells: list  # [(text, column_header_text or None, sublabel or None, x0)]
    location: dict
    columns_differ: bool = False


def _value_cells(lines, label_pattern, value_min_x):
    cells = []
    for line in lines:
        sublabel = None
        for cell in line.cells():
            text = squash(cell.text)
            if re.match(label_pattern, text) or any(re.match(c, text) for c in CONTINUATIONS[:2]):
                continue
            if text in REGIONS:
                sublabel = text
                continue
            if cell.x0 < value_min_x:
                continue
            cells.append((cell.text, sublabel, cell.x0, cell.x1))
    return cells


def find_row(layouts, fact_type, document, page):
    """The summary-table row of a fact type on a page, as Row, or None. Ruled tables first, then line geometry."""
    layout = layouts.page(document, page)
    if layout is None:
        return None
    label = ROW_LABELS[fact_type]
    ruled = layout.table_row(label)
    if ruled is not None:
        headers, row = ruled
        # The column header is the last row above with an empty first cell (data rows above have a label).
        header = next((h for h in reversed(headers) if not (h[0] or "").strip() and any(c for c in h[1:])), None)
        cells = []
        for index, cell in enumerate(row[1:], start=1):
            if cell is None:  # spanned from the previous column
                continue
            column = (header[index] if header and index < len(header) else None) or None
            cells.append((cell, column, None, float(index)))
        result = Row(fact_type, page, document, cells, {"document": document, "page": page, "row": squash(row[0]), "source": "ruled_table"})
        result.columns_differ = len({squash(c[0]) for c in cells}) > 1
        return result
    for stacked in (False, True):
        rows = layout.label_rows([label, *[ROW_LABELS[t] for t in ROW_LABELS if t != fact_type], *OTHER_LABELS],
                                 continuations=CONTINUATIONS, stacked=stacked)
        lines = rows.get(label)
        if not lines:
            continue
        label_cell = lines[0].cells()[0]
        if stacked:
            body = [squash(c.text) for line in lines[1:] for c in line.cells()]
            if not body:
                return None
            return Row(fact_type, page, document, [("".join(body), None, None, label_cell.x0)],
                       {"document": document, "page": page, "row": squash(label_cell.text), "source": "stacked_lines"})
        values = _value_cells(lines, label, label_cell.x1 + 1)
        if not values:
            continue
        headers = header_columns(layouts, document, page) if len(values) > 1 else []
        cells = []
        for text, sublabel, x0, x1 in values:
            column = _column_for(headers, x0, x1)
            cells.append((text, column, sublabel, x0))
        result = Row(fact_type, page, document, cells, {"document": document, "page": page, "row": squash(label_cell.text), "source": "line_geometry"})
        by_sublabel = {}
        for text, column, sublabel, _ in cells:
            by_sublabel.setdefault(sublabel, []).append(squash(text))
        result.columns_differ = any(len(set(v)) > 1 for v in by_sublabel.values())
        return result
    return None


def header_columns(layouts, document, page):
    """[(header text, x0, x1)] of the payment-term row on the page: the column headers of conditional rows."""
    layout = layouts.page(document, page)
    label = ROW_LABELS["premium_payment_term"]
    rows = layout.label_rows([label, *[ROW_LABELS[t] for t in ROW_LABELS if t != "premium_payment_term"], *OTHER_LABELS], continuations=CONTINUATIONS)
    lines = rows.get(label)
    if not lines:
        return []
    label_cell = lines[0].cells()[0]
    return [(text, x0, x1) for text, _sub, x0, x1 in _value_cells(lines[:1], label, label_cell.x1 + 1)]


def _column_for(headers, x0, x1):
    best, best_overlap = None, 0.0
    for text, h0, h1 in headers:
        overlap = min(x1, h1 + 40) - max(x0, h0 - 4)
        if overlap > best_overlap:
            best, best_overlap = text, overlap
    return best


def column_condition(column_text):
    """Condition implied by a column header: a payment term, or the plan role of a ManuTerm-style rider column."""
    if column_text is None:
        return None
    term = parse_payment_term(column_text)
    if isinstance(term, str):
        return {"premium_payment_term": term}
    text = squash(column_text)
    if text.endswith("附加保障"):
        return {"plan_role": "rider"}
    if text:
        return {"plan_role": "base_plan"}
    return None


# ---------------------------------------------------------------------------------------------------------------
# Per-type expectations from a row: [(conditions, value)] the row supports.

def expected_entries(row):
    entries = []
    for text, column, sublabel, _x in row.cells:
        conditions = {}
        if row.columns_differ:
            condition = column_condition(column)
            if condition is None:
                return None  # the row varies by column but the column cannot be named: not verifiable
            conditions.update(condition)
        if sublabel:
            conditions["issue_region"] = REGIONS[sublabel]
        parsed = _parse_for(row.fact_type, text, row)
        if parsed is None:
            return None
        for extra, value in parsed:
            entries.append(({**conditions, **extra}, value))
    return _dedupe(entries)


def _dedupe(entries):
    seen, out = set(), []
    for conditions, value in entries:
        key = repr((sorted(conditions.items()), value))
        if key not in seen:
            seen.add(key)
            out.append((conditions, value))
    return out


def _parse_for(fact_type, text, row):
    if fact_type == "entry_age":
        ranges = parse_age_ranges(text)
        return ranges or None
    if fact_type == "coverage_term":
        value = parse_coverage(text)
        return None if value is None else [({}, value)]
    if fact_type == "premium_payment_term":
        value = parse_payment_term(text)
        return None if value is None else [({}, value)]
    if fact_type == "policy_currency":
        codes = parse_currencies(text)
        if codes is None:
            return None
        return [({}, {"currency": codes[0]} if len(codes) == 1 else {"options": codes})]
    if fact_type == "minimum_nominal_amount":
        squashed = squash(text)
        amounts = parse_amounts(text)
        if not amounts:
            return None
        if "以較低者為準" in squashed and "基本計劃的名義金額" in squashed:
            return [({}, {"lower_of": ["base_plan_nominal_amount", {"options": amounts}]})]
        if len(amounts) == 1:
            value = dict(amounts[0])
            if "不時" in squashed and "更改" in squashed:
                value["current_value_may_change"] = True
            return [({}, value)]
        return [({}, {"options": amounts})]
    if fact_type == "premium_frequency":
        codes = parse_frequencies(text)
        return None if codes is None else [({}, {"options": codes})]
    if fact_type == "payment_currencies":
        squashed = squash(text)
        codes = parse_currencies(squashed.split("（")[0])
        if codes is None:
            return None
        value = {"options": codes}
        if "只有澳門客戶可以澳門幣付款" in squashed.replace("9", ""):
            value["restrictions"] = {"MOP": "macau_customers_only"}
        return [({}, value)]
    return None


def payment_term_entries(row):
    """The payment-term row as one fact: the options across columns, or the single value of a one-cell row."""
    values = [parse_payment_term(text) for text, *_ in row.cells]
    if None in values:
        return None
    if all(isinstance(v, str) for v in values) and len(values) > 1:
        return [({}, {"options": values})]
    if len(values) == 1 or len({repr(v) for v in values}) == 1:
        v = values[0]
        return [({}, {"options": [v]} if isinstance(v, str) else v)]
    return None


def canonical(value):
    """Comparison form: key order never matters; option lists are compared as sets."""
    import json

    def norm(v, key=None):
        if isinstance(v, dict):
            return {k: norm(x, k) for k, x in v.items()}
        if isinstance(v, list):
            items = [norm(x) for x in v]
            return sorted(items, key=lambda x: json.dumps(x, sort_keys=True, ensure_ascii=False)) if key == "options" else items
        return v

    return json.dumps(norm(value), sort_keys=True, ensure_ascii=False)
