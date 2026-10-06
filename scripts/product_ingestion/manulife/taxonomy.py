"""Canonical Manulife HK product categories (#25), as shown on the official product pages.

Codes are machine-readable and stored as-is (products.category / products.subcategory). Chinese
labels are display text only; a label is None where no confirmed label has been agreed yet. Products
that do not fit clearly use "other" or null and are reported; new codes are not invented here.
"""

CATEGORY_LABELS = {
    "life": "人壽",
    "wealth": "累積財富",
    "health": "健康",
    "mpf_or_orso": None,
    "manulifemove": None,
    "investment": None,
    "investment_linked_life": None,
    "tax_deductible": None,
}

# subcategory → (parent category, label)
SUBCATEGORIES = {
    "life_protection": ("life", "人壽保障"),
    "savings": ("wealth", "儲蓄"),
    "retirement": ("wealth", "退休"),
    "vhis": ("health", "自願醫保計劃"),
    "critical_illness": ("health", "危疾保障"),
    "medical": ("health", "醫療保障"),
    "accident": ("health", "意外保障"),
    "disability": ("health", "傷殘保障"),
    "individual_mpf": ("mpf_or_orso", None),
    "occupational_retirement": ("mpf_or_orso", None),
}

OTHER = "other"
CATEGORIES = frozenset(CATEGORY_LABELS) | {OTHER}
SUBCATEGORY_CODES = frozenset(SUBCATEGORIES) | {OTHER}


def check(category, subcategory):
    """Returns a list of problems; empty when the pair is valid. None means not yet classified."""
    problems = []
    if category is not None and category not in CATEGORIES:
        problems.append(f"unknown category {category!r}")
    if subcategory is not None and subcategory not in SUBCATEGORY_CODES:
        problems.append(f"unknown subcategory {subcategory!r}")
    if not problems and subcategory in SUBCATEGORIES and category != SUBCATEGORIES[subcategory][0]:
        problems.append(f"subcategory {subcategory!r} belongs to {SUBCATEGORIES[subcategory][0]!r}, not {category!r}")
    return problems


def from_url_segment(segment):
    """Official URL path segment (e.g. life-protection) → code, or None if it is not a known code."""
    code = (segment or "").replace("-", "_")
    return code if code in CATEGORY_LABELS or code in SUBCATEGORIES else None
