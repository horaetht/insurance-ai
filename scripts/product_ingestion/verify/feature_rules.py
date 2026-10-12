"""Brochure feature rules (#85, verifier mv-1.2): exact sentences for explanation / comparison facts.

mv-1.0 / mv-1.1 verify hard conditions from summary-table rows. These rules cover the brochure features the client
screen may show (web/src/domain/productIntro.ts) and the facts they depend on. They are deliberately narrow:

  - Only the cited page counts, and only what is drawn inside its visible page box, read in content-stream order so a
    two-column page keeps its columns (Library.flow_text). The same sentence on another page, or on the facing page of
    a spread outside the box, is not evidence.
  - Each rule is one or more complete sentences with named groups. Every part must match exactly once on one of the
    fact's cited pages (a second, different match is ambiguous). The value, conditions and fact_aspect are built from
    the match alone and must equal the stored fact; anything else is an exception, never a repair.
  - The stored evidence text must be on the cited page too.
  - Footnotes the sentence refers to ("見註6") must be found, complete, on a visible page of the same document;
    the verdict cites them. A missing footnote is an exception.
  - A type whose gate requires policy confirmation (claim_benefit, death_benefit, termination_conditions, …) is never
    verified from a non-contractual document: that would make it usable only by reclassifying it.

Text rules never refute: a mismatch is an exception for a person (refuted is kept for summary-table rows).
"""
import json
import re
from dataclasses import dataclass, field

from scripts.product_ingestion.verify.rules import Verdict, squash


@dataclass
class Part:
    pattern: str  # regex over squashed text (no whitespace); named groups feed build()
    footnotes: tuple = ()  # patterns of footnote sentences that must exist in the document


@dataclass
class Spec:
    name: str
    aspect: object  # the fact_aspect this spec reads (None for a plain fact)
    condition_keys: tuple  # the exact condition keys the stored fact must have
    parts: list
    build: object  # groups(dict) -> (value, conditions)
    notes: list = field(default_factory=list)


def _int(groups, key):
    return int(groups[key])


# Footnote sentences (complete, as printed). Keyed by product brochure family; matched on squashed visible text.
NOTE_BCP_1 = r"1\.我們於保單簽發時所定之基本計劃名義金額所釐定的基本計劃保費在保費繳付期內將保證不變；惟因基本計劃名義金額增加（包括因行使通脹加保權益而增加基本計劃名義金額）而產生的保費及保證現金價值均並非保證不變。"
NOTE_BCP_6 = r"6\.保費豁免將由嚴重危疾賠償下獲賠償之危疾的診斷日期或級別二深切治療保障下獲賠償之合資格的深切治療部留醫的出院日期（視情況而定）起之到期保費開始。"
NOTE_BCP_13 = r"13\.當我們已支付計劃內的任何賠償，期滿利益及身故賠償將被調整為扣除已支付的危疾賠償總額後之餘額（見註7），並以零作為下限。"
NOTE_BCP_13_AFTER_CLAIM = r"當我們已作出嚴重危疾賠償或級別二深切治療保障賠償，我們將不會支付任何保證現金價值，期滿利益及身故賠償。"
NOTE_BCP_14 = r"14\.終期紅利並非保證。"
NOTE_BCP_17 = r"17\.如要附加通脹加保權益，您必須於申請此計劃時提出。"
NOTE_MT_2 = r"2\.我們保留權利於首個水平保費期完結時及其後每10年調整保費率。保費將按受保人當時已達年齡及當時適用之保費率調整。"
NOTE_MT_3 = r"3\.新保單之身故賠償額不會高於本計劃於保單轉換日之身故賠償額。我們會於保單轉換日釐定適用之新保單及其條款及細則。"

STAGES = {"嚴重危疾": "major", "早期危疾": "early", "兒童疾病": "juvenile"}

SPECS = {
    "covered_condition_count": [
        Spec("total", None, (), [Part(r"涵蓋多達(?P<n>\d+)種危疾及疾病")], lambda g: ({"up_to": _int(g, "n")}, {})),
        Spec("stage", None, ("illness_stage",), [Part(r"•(?P<n>\d+)種(?P<stage>嚴重危疾|早期危疾|兒童疾病)")],
             lambda g: ({"count": _int(g, "n")}, {"illness_stage": STAGES[g["stage"]]})),
    ],
    "premium_waiver": [
        Spec("claim", None, ("trigger",),
             [Part(r"當我們已作嚴重危疾賠償或級別二深切治療保障賠償後，將會豁免基本計劃的所有未來保費，同時繼續為受保人提供保障。（見註6）",
                   footnotes=(NOTE_BCP_6, NOTE_BCP_13, NOTE_BCP_13_AFTER_CLAIM))],
             lambda g: ({"waives": "all_future_basic_plan_premiums"}, {"trigger": "major_ci_or_icu_level_2_claim"})),
    ],
    "premium_guarantee": [
        Spec("level", None, (), [Part(r"保費結構固定投保時的保費率獲保證（見註1）", footnotes=(NOTE_BCP_1,))],
             lambda g: ({"structure": "level", "rate_guaranteed_from_issue": True}, {})),
        Spec("exception", "exception", (),
             [Part(r"我們於保單簽發時所定之基本計劃名義金額所釐定的基本計劃保費在保費繳付期內將保證不變；惟因基本計劃名義金額增加（包括因行使通脹加保權益而增加基本計劃名義金額）而產生的保費及保證現金價值均並非保證不變")],
             lambda g: ({"premium_guaranteed_during": "premium_payment_term", "not_guaranteed_when": "nominal_amount_increase",
                         "not_guaranteed_items": ["premium", "guaranteed_cash_value"], "includes_inflation_protection_option": True}, {})),
        Spec("period", None, (), [Part(r"您的保費於首(?P<a>\d+)或(?P<b>\d+)個保單年度（「首個水平保費期」）內保證不變")],
             lambda g: ({"guaranteed_during": "first_level_premium_period"}, {})),
    ],
    "level_premium_period": [
        Spec("options", None, (), [Part(r"您的保費於首(?P<a>\d+)或(?P<b>\d+)個保單年度（「首個水平保費期」）內保證不變")],
             lambda g: ({"options_years": [_int(g, "a"), _int(g, "b")]}, {})),
    ],
    "premium_adjustment": [
        Spec("after", None, (), [Part(r"保費將於首個水平保費期完結時及其後每(?P<n>\d+)年調整2", footnotes=(NOTE_MT_2,))],
             lambda g: ({"after": "first_level_premium_period", "every_years": _int(g, "n")}, {})),
        Spec("basis", "basis", (),
             [Part(r"保費將按受保人當時已達年齡及當時適用之保費率調整"), Part(r"您的保費於每次調整後的(?P<n>\d+)個保單年度內維持不變")],
             lambda g: ({"basis": "attained_age_and_current_premium_rates", "level_years_after_each_adjustment": _int(g, "n")}, {})),
    ],
    "conversion_options": [
        Spec("main", None, (),
             [Part(r"您可以選擇於受保人(?P<a>\d+)歲前，把「精選定期壽險」轉換為另一份終身壽險計劃，而無須提供健康證明3", footnotes=(NOTE_MT_3,))],
             lambda g: ({"convert_to": "whole_life_plan", "insured_age_below": _int(g, "a"), "evidence_of_insurability_required": False}, {})),
        Spec("terms", "terms", (),
             [Part(r"新保單之身故賠償額不會高於本計劃於保單轉換日之身故賠償額。我們會於保單轉換日釐定適用之新保單及其條款及細則。")],
             lambda g: ({"new_policy_death_benefit_max": "converted_plan_death_benefit_on_conversion_date",
                         "new_policy_terms_set_on_conversion_date": True}, {})),
    ],
    "inflation_protection_option": [
        Spec("benefit", None, (),
             [Part(r"您可選擇支付額外保費以附加通脹加保權益，讓計劃的危疾保障及身故賠償最多連續(?P<y>\d+)年每年自動按投保時名義金額遞增(?P<p>\d+)%（見註1及17）",
                   footnotes=(NOTE_BCP_1, NOTE_BCP_17))],
             lambda g: ({"increase_per_year": {"percent": _int(g, "p"), "of": "initial_nominal_amount"}, "max_years": _int(g, "y"), "extra_premium": True}, {})),
        Spec("eligibility", "eligibility", (), [Part(r"通脹加保權益只適用於在保單簽發時受保人為(?P<a>\d+)歲以下的標準保單，即此保單沒有額外的附加保費及不受保項目")],
             lambda g: ({"insured_age_at_issue_below": _int(g, "a"), "standard_policies_only": True}, {})),
        Spec("terms", "terms", (),
             [Part(r"如要附加通脹加保權益，您必須於申請此計劃時提出。否則，您於其後不可重新加入此項權益。"),
              Part(r"於每次行使通脹加保權益後，均需要於保費繳付期內支付額外保費。該額外保費將根據受保人行使通脹加保權益時的年齡及保費率而定（保費率或會不時更改）。")],
             lambda g: ({"election": "at_application_only", "extra_premium_each_exercise": True,
                         "extra_premium_basis": "age_and_premium_rate_at_exercise", "premium_rates_may_change": True}, {})),
    ],
    "non_guaranteed_bonus": [
        Spec("terminal_bonus", None, (), [Part(r"14\.終期紅利並非保證。")], lambda g: ({"type": "terminal_bonus", "guaranteed": False}, {})),
    ],
    "guaranteed_cash_value": [
        Spec("none", None, (), [Part(r"本產品是一份沒有儲蓄成分的保障計劃。本產品沒有現金價值。")], lambda g: ({"available": False}, {})),
    ],
    "early_surrender_risk": [
        Spec("stated", None, (),
             [Part(r"8\.提早退保風險如您退保，您可收回的款項為於退保時計算的退保價值並扣除任何欠款。視乎您的退保時間而定，有關款項可能遠低於您所繳付的總保費。")],
             lambda g: ({"stated": True}, {})),
    ],
    "product_nature": [
        # Only what the sentence says: "分紅" and "長期" are read when printed; their absence is not a "false".
        Spec("nature", None, (), [Part(r"本產品是一份(?P<d>具有儲蓄成分的長期分紅人壽保單)")],
             lambda g: ({"description_zh": g["d"], "participating": True, "long_term": True}, {})),
        # A description that prints neither "分紅" nor "長期": nothing supports a stored true or false for them.
        Spec("nature_unstated", None, (), [Part(r"本產品是一份(?P<d>沒有儲蓄成分的保障計劃)")],
             lambda g: ({"description_zh": g["d"], "participating": "not_stated", "long_term": "not_stated"}, {})),
    ],
}

FEATURE_TYPES = tuple(SPECS)


def _norm_aspect(fact):
    return fact.get("fact_aspect") or None


def _evaluate(spec, fact, pages, library):
    """(Verdict) for one spec: every part matched once on the cited pages, footnotes found, value equal."""
    groups, locations = {}, []
    for part in spec.parts:
        hits = []
        for filename, number, text in pages:
            for match in re.finditer(part.pattern, text):
                hits.append((filename, number, match))
        found = {json.dumps(m.groupdict(), sort_keys=True, ensure_ascii=False) for _f, _n, m in hits}
        if not hits:
            return Verdict("exception", [f"sentence_not_on_cited_page:{spec.name}"], method=f"feature:{spec.name}")
        if len(found) > 1:
            return Verdict("exception", [f"sentence_ambiguous_on_cited_pages:{spec.name}"], method=f"feature:{spec.name}")
        for key, value in hits[0][2].groupdict().items():
            if key in groups and groups[key] != value:
                return Verdict("exception", [f"parts_disagree:{key}"], method=f"feature:{spec.name}")
            groups[key] = value
        filename, number, match = hits[0]
        locations.append({"document": filename, "page": number, "text": match.group(0)})
        for note in part.footnotes:
            note_hits = [(n, m.group(0)) for _f, n, t in _document_pages(filename, library) for m in re.finditer(note, t)]
            if len(note_hits) != 1:
                return Verdict("exception", [("footnote_missing:" if not note_hits else "footnote_ambiguous:") + note[:16]], locations, f"feature:{spec.name}")
            locations.append({"document": filename, "page": note_hits[0][0], "text": note_hits[0][1], "role": "footnote"})
    try:
        value, conditions = spec.build(groups)
    except (KeyError, ValueError):
        return Verdict("exception", ["value_not_parsed"], locations, f"feature:{spec.name}")
    stored = (fact.get("value"), fact.get("conditions") or {})
    if stored != (value, conditions):
        return Verdict("exception", ["value_differs_from_source:" + json.dumps({"value": value, "conditions": conditions}, ensure_ascii=False)],
                       locations, f"feature:{spec.name}")
    return Verdict("verified", [], locations, f"feature:{spec.name}")


def _document_pages(filename, library):
    return [(filename, n, library.flow_text(filename, n)) for n in range(1, library.page_count(filename) + 1)]


def verify_feature(fact, library):
    """Verdict for one brochure feature fact (see module docstring)."""
    method = f"feature:{fact['fact_type']}"
    if fact.get("requires_policy_confirmation") and fact.get("source_authority") != "contractual":
        return Verdict("exception", ["requires_policy_confirmation_not_by_brochure"], method=method)
    if fact.get("requires_human_review"):
        return Verdict("exception", ["requires_human_review"], method=method)
    specs = [s for s in SPECS.get(fact["fact_type"], [])
             if s.aspect == _norm_aspect(fact) and tuple(sorted(fact.get("conditions") or {})) == tuple(sorted(s.condition_keys))]
    if not specs:
        return Verdict("exception", ["no_rule_for_fact_shape"], method=method)
    pages = []
    for item in fact.get("evidence", []):
        filename = library.filename(item["source_url"])
        number = int(item["page_number"])
        if not library.sha(filename) or not 1 <= number <= library.page_count(filename):
            return Verdict("exception", ["cited_page_not_readable"], method=method)
        text = library.flow_text(filename, number)
        if squash(item.get("evidence_text")) not in text:
            # e.g. a duplicate evidence row on the facing page of a spread: a client citation would name a wrong page.
            return Verdict("exception", [f"evidence_text_not_on_cited_page:p.{number}"], [{"document": filename, "page": number}], method)
        pages.append((filename, number, text))
    verdicts = [_evaluate(spec, fact, pages, library) for spec in specs]
    verified = [v for v in verdicts if v.result == "verified"]
    if len(verified) == 1:
        return verified[0]
    if len(verified) > 1:
        return Verdict("exception", ["more_than_one_rule_matches"], method=method)
    # Report the rule whose sentence was found (its value or footnote is the problem), else every rule's reason.
    found = [v for v in verdicts if not any(r.startswith("sentence_not_on_cited_page:") for r in v.reasons)]
    if len(found) == 1:
        return found[0]
    reasons = sorted({r for v in verdicts for r in v.reasons})
    return Verdict("exception", reasons, verdicts[0].locations, verdicts[0].method)
