"""Plan option codes used in manifest document scopes (#34) → the label the product's own documents print.

Per product (slug), because the same code can name different levels in different products. Each entry records
where the pairing comes from; codes are never translated by guesswork. Used to verify a document's scope against
its text and to write fact conditions in the documents' own wording (plan_option is a text_zh condition).
"""

PLAN_OPTION_LABELS = {
    # Official product page, 下載保單條款 table: rows 智選 / 精選 / 優選 link to smart-* / advance-* / deluxe-* PDFs;
    # each PDF's benefit schedule is headed 宏利晉悅自願醫保靈活計劃(智選|精選|優選).
    "manulife-supreme-vhis-flexi-plan": {"smart": "智選", "advance": "精選", "deluxe": "優選"},
}


def label_for(slug, code):
    """Printed (zh-HK) label for a plan option code, or None when the pairing has not been recorded."""
    return PLAN_OPTION_LABELS.get(slug, {}).get(code)
