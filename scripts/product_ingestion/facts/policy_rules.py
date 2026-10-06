"""Policy provisions extraction rules (#34): VHIS terms and benefits wording → contractual fact candidates.

Only clauses that confirm or challenge brochure facts are read: eligibility for cover (pre-existing conditions,
waiting periods, congenital conditions), premium and renewal, deductible, benefit limits, geography, claims,
termination and exclusions. Definitions and the surgical schedule are not extracted.

VHIS policies follow the government's Standard Plan terms, so the wording these rules expect is shared by the
category (rule_scope "category"); a rule that does not find its wording produces nothing, never a guess.

Each rule declares the scope its value varies over:
  product  the same in every variant of the product (general conditions, premium, renewal, claims, exclusions)
  plan     printed on a plan's benefit schedule (limits, ward, geography); may still be identical for every plan
  variant  printed per plan and deductible (only the deductible itself)
policy_provisions.py checks those declarations against the documents actually loaded.

Matching runs on whitespace-free text (PDF extraction breaks lines and pads CJK); evidence is the matched
whitespace-free span, which model.validate_fact accepts as verbatim.
"""
import re
import unicodedata

from scripts.product_ingestion.facts.model import compact, fold_ideographs

RULE_SCOPE = "category"
SCHEDULE_CURRENCY = {"（港元）": "HKD", "(港元)": "HKD"}

PRODUCT, PLAN, VARIANT = "product", "plan", "variant"


def _int(text):
    return int(text.replace(",", ""))


class Candidate(dict):
    """A fact candidate plus the scope it was declared at and extra evidence fragments on other pages."""


def candidate(field, value, *, scope, page, evidence, conditions=None, confidence="high", notes=None,
              fragments=(), section=None, generalise_over_plans=False):
    item = Candidate(field=field, value=value, conditions=conditions or {}, page=page, evidence=evidence,
                     confidence=confidence, notes=notes, section=section, scope=scope,
                     fragments=[{"page": p, "evidence": e} for p, e in fragments],
                     generalise_over_plans=generalise_over_plans)
    return item


class VerbatimMatch:
    """A match found on folded text whose group(0) is the original (verbatim) span; other groups are folded."""

    def __init__(self, match, original):
        self._match, self._original = match, original

    def group(self, index=0):
        if index == 0:
            return self._original[self._match.start():self._match.end()]
        return self._match.group(index)


class PolicyText:
    """Whitespace-free page texts of one policy provisions document.

    `pages` is the original text (evidence is cut from it); `folded` the same text with compatibility ideographs
    folded (model.fold_ideographs, one character for one), which the rules match against.
    """

    def __init__(self, pages):
        # Each page opens with an optional 範本 (specimen) mark, a running header and its own number; without them
        # the number would run into the first clause (…。20 + 8.下列… reads as 208.). What remains is still a
        # verbatim (whitespace-free) part of the page.
        self.pages, self.folded = {}, {}
        for page in pages:
            body = compact(page.text)
            header = re.match(r"(?:範本)?(?:本頁內容屬於[^。]{0,60}的條款及保障。)?", fold_ideographs(body))
            body = body[header.end():]
            if body.startswith(str(page.number)):
                body = body[len(str(page.number)):]
            self.pages[page.number] = body
            self.folded[page.number] = fold_ideographs(body)

    def search(self, pattern, flags=0):
        """First (page, match) for a regex over folded whitespace-free text, in page order."""
        regex = re.compile(pattern, flags)
        for number in sorted(self.folded):
            match = regex.search(self.folded[number])
            if match:
                return number, VerbatimMatch(match, self.pages[number])
        return None, None

    def finditer(self, pattern, number, start=0, end=None):
        text = self.folded[number][:end] if end is not None else self.folded[number]
        for match in re.finditer(pattern, text[start:]):
            yield VerbatimMatch(match, self.pages[number][start:])

    def schedule_page(self, product_name_zh, plan_label):
        """Page of the benefit schedule headed '<product name>(<plan label>)', or None."""
        heading = compact(product_name_zh) + r"[（(]" + re.escape(plan_label) + r"[）)]"
        page, _ = self.search(r"保障表" + heading)
        return page


# ---------------------------------------------------------------------------------------------------
# Product-wide clauses

def grace_period(text):
    page, m = text.search(r"給予保單持有人[^。]{0,10}（(\d+)）日繳交保費的寬限期，由每期保費到期日起計")
    if not page:
        return []
    return [candidate("grace_period", {"value": int(m.group(1)), "unit": "days", "from": "premium_due_date"},
                      scope=PRODUCT, page=page, evidence=m.group(0), section="第三部分 保費條文 3. 寬限期")]


def cooling_off_period(text):
    page, m = text.search(r"冷靜期為緊接下列文件交付予保單持有人或保單持有人的指定代表之日起計的[^（]{0,8}（(\d+)）日的期間")
    if not page:
        return []
    value = {"value": int(m.group(1)), "unit": "calendar_days", "from": "delivery_of_policy_or_cooling_off_notice"}
    fragments = []
    extend_page, extend = text.search(r"若第[^（]{0,8}（\d+）日當天並非工作天，則冷靜期將包括隨後的工作天的一天在內")
    if extend_page:
        value["extends_to_next_working_day"] = True
        fragments.append((extend_page, extend.group(0)))
    return [candidate("cooling_off_period", value, scope=PRODUCT, page=page, evidence=m.group(0), fragments=fragments,
                      confidence="medium", section="第二部分 一般條件 2. 冷靜期",
                      notes="calendar_days: the period runs on non-working days and only its last day moves to "
                            "the next working day")]


def renewal(text):
    page, m = text.search(r"本條款及保障會在繳交保費後於保單生效日起生效，並按本第四部分條款在每個保單年度續保，受保人獲保證終生續保。")
    if not page:
        return []
    section = "第四部分 續保條文"
    return [candidate("guaranteed_renewal", {"guaranteed": True, "renewal_period_years": 1, "until": "insured_lifetime",
                                             "condition": "premium_paid"},
                      scope=PRODUCT, page=page, evidence=m.group(0), section=section),
            candidate("coverage_term", {"type": "one_year_renewable"}, scope=PRODUCT, page=page, evidence=m.group(0),
                      section=section)]


def premium_adjustment(text):
    page, m = text.search(r"本公司將有權按當時採用的標準保費表向所有同一類別保單調整標準保費")
    if not page:
        return []
    value = {"adjustable_at_renewal": True, "basis": "standard_premium_table", "applies_to": "same_class_of_policies"}
    fragments = []
    health_page, health = text.search(r"本公司不得因受保人的健康狀況變化而增加附加保費率")
    if health_page:
        value["no_loading_increase_for_individual_health_change"] = True
        fragments.append((health_page, health.group(0)))
    return [candidate("premium_adjustment", value, scope=PRODUCT, page=page, evidence=m.group(0), fragments=fragments,
                      section="第四部分 續保條文 2. 調整保費")]


def pre_existing_conditions(text):
    found = []
    section = "第六部分 保障條文 4. 投保前已有病症"
    page, m = text.search(r"首個保單年度首[^（]{0,6}（(\d+)）日沒有保障")
    page_2, m_2 = text.search(r"首個保單年度第[^（]{0,8}（(\d+)）日起按保障限額全數賠償")
    if page and page_2:
        value = {"covered_percent_by_period": [{"days": f"1-{m.group(1)}", "percent": 0},
                                               {"from_day": int(m_2.group(1)), "percent": 100}],
                 "full_cover_subject_to_benefit_limits": True}
        found.append(candidate("pre_existing_condition_cover", value, scope=PRODUCT, page=page, evidence=m.group(0),
                               fragments=[(page_2, m_2.group(0))], conditions={"condition_type": "unknown_pre_existing"},
                               section=section))
    page, m = text.search(r"向本公司披露的投保前已有病症，除非受個別不保項目（如有）所規限，本公司將按本條款及保障賠償該病症的合資格費用")
    if page:
        found.append(candidate("pre_existing_condition_cover", {"covered": True, "subject_to_individual_exclusions": True},
                               scope=PRODUCT, page=page, evidence=m.group(0),
                               conditions={"condition_type": "disclosed_pre_existing"}, section=section))
    return found


def pregnancy_waiting_period(text):
    page, m = text.search(r"受保妊娠期併發症必須於本保單生效日起計最少[^（]{0,6}（(\d+)）個月後首次")
    if not page:
        return []
    return [candidate("waiting_period", {"value": int(m.group(1)), "unit": "months", "from": "policy_effective_date"},
                      scope=PRODUCT, page=page, evidence=m.group(0), conditions={"applies_to": "pregnancy_complications"},
                      section="額外保障之補充文件 12. 妊娠併發症")]


def termination(text):
    page, m = text.search(r"本保單將在以下情況時自動終止，以最先者為準–\(a\)[^。]{0,60}寬限期屆滿時仍未繳交保費；或"
                          r"\(b\)受保人身故翌日；或\(c\)本公司不再獲《保險業條例》授權承保或繼續承保本保單。")
    if not page:
        return []
    return [candidate("termination_conditions",
                      {"automatic_termination_events": ["premium_unpaid_after_grace_period", "day_after_insured_death",
                                                        "insurer_no_longer_authorised"]},
                      scope=PRODUCT, page=page, evidence=m.group(0), section="第二部分 一般條件 15. 終止保單")]


def claim_deadline(text):
    page, m = text.search(r"所有就本條款及保障作出的索償申請必須於受保人出院或進行及完成相關醫療服務（當沒有住院時）"
                          r"當日起[^（]{0,6}（(\d+)）日內提交予本公司")
    if not page:
        return []
    return [candidate("claim_conditions", {"value": int(m.group(1)), "unit": "days",
                                           "from": "discharge_or_completion_of_medical_service"},
                      scope=PRODUCT, page=page, evidence=m.group(0), conditions={"aspect": "submission_deadline"},
                      section="第五部分 索償條文 1. 提交索償申請")]


def suicide_clause(text):
    page, m = text.search(r"若受保人於保單生效日起計[^（]{0,4}（(\d+)）年內自殺，不論事發時精神是否[健建]全，將不獲支付本保單應付的身故賠償")
    if not page:
        return []
    return [candidate("suicide_clause_period", {"value": int(m.group(1)), "unit": "years", "from": "policy_effective_date",
                                                "effect": "death_benefit_not_payable"},
                      scope=PRODUCT, page=page, evidence=m.group(0), section="其他保障之補充文件 第三部分 自殺條文")]


def deductible_reduction(text):
    page, m = text.search(r"就最接近受保人((?:[一二三四五六七八九十]+\(\d+\)、?)+)歲或([一二三四五六七八九十]+\(\d+\))歲生日的續保日，"
                          r"保單持有人可於該續保日前的[^（]{0,6}（(\d+)）日內以書面向本公司申請行使減少本保單自付費之權利"
                          r"而毋須額外提供受保人的可保證明")
    if not page:
        return []
    ages = [int(age) for age in re.findall(r"\((\d+)\)", m.group(1) + m.group(2))]
    value = {"at_insured_ages": ages, "max_times": None, "evidence_of_insurability_required": False,
             "apply_within_days_before_renewal_date": int(m.group(3))}
    once_page, once = text.search(r"此權利於受保人在生時只可行使一次")
    fragments = []
    if once_page:
        value["max_times"] = 1
        fragments.append((once_page, once.group(0)))
    else:
        del value["max_times"]
    return [candidate("deductible_reduction_option", value, scope=PRODUCT, page=page, evidence=m.group(0),
                      fragments=fragments, section="其他保障之補充文件 第二部分 指定年齡減低自付費")]


def no_claim_discount(text):
    page, m = text.search(r"連續兩（2）到四（4）個保單年度（「相關時期A」）(\d+)%緊接續保日之前的連續五（5）個或以上保單年度"
                          r"（「相關時期B」）(\d+)%")
    if not page:
        return []
    value = {"tiers": [{"claim_free_policy_years": {"min": 2, "max": 4}, "discount": {"percent": int(m.group(1))}},
                       {"claim_free_policy_years": {"min": 5}, "discount": {"percent": int(m.group(2))}}]}
    return [candidate("premium_discount", value, scope=PRODUCT, page=page, evidence=m.group(0),
                      conditions={"discount_type": "no_claim"}, section="健康折扣之補充文件")]


def benefit_limit_reset(text):
    page, m = text.search(r"此保障就每份保單於受保人在生時只可應用一次")
    double_page, double = text.search(r"上述保障限額\(a\)、\(b\)及\(c\)將在該保單年度加倍")
    if not (page and double_page):
        return []
    value = {"max_per_policy": 1, "effect": "annual_and_specified_limits_doubled_for_that_policy_year"}
    fragments = [(double_page, double.group(0))]
    notice_page, notice = text.search(r"賠償結算通知書發出日期起(\d+)日內以書面通知本公司")
    if notice_page:
        value["notify_within_days_of_settlement_notice"] = int(notice.group(1))
        fragments.append((notice_page, notice.group(0)))
    reset_page, reset = text.search(r"自付費不會於該保單年度重新計算")
    if reset_page:
        value["deductible_not_recalculated"] = True
        fragments.append((reset_page, reset.group(0)))
    return [candidate("benefit_limit_reset", value, scope=PRODUCT, page=page, evidence=m.group(0), fragments=fragments,
                      section="保障限額重置之補充文件")]


def congenital_exclusion(text):
    page, m = text.search(r"受保人年屆[^（]{0,4}（(\d+)）歲前發病或確診的先天性疾病所招致的醫療服務費用")
    if not page:
        return []
    return [candidate("congenital_condition_cover", {"covered_if_manifested_after_age": int(m.group(1))},
                      scope=PRODUCT, page=page, evidence=m.group(0), confidence="medium",
                      section="第七部分 一般不保事項",
                      notes="Read from the general exclusion: conditions that begin or are diagnosed before this age "
                            "are excluded.")]


def general_exclusions(text):
    """Part 7 list: the item numbers and their opening words, each fragment verbatim on its page."""
    page, heading = text.search(r"第七部分一般不保事項按本條款及保障，本公司不會賠償與下列項目相關或由其引致的費用–")
    end_page, _ = text.search(r"第八部分釋義")
    if not page or not end_page:
        return []
    items, fragments = [], []
    for number in range(page, end_page + 1):
        folded = text.folded[number]
        start = folded.index(fold_ideographs(heading.group(0))) + len(heading.group(0)) if number == page else 0
        end = folded.index("第八部分釋義") if number == end_page else None
        # An item starts with "<n>." right after a sentence end (or at the start of the list).
        for match in text.finditer(r"(?:^|(?<=[。；]))(\d{1,2})\.([^，。–；]{2,40})", number, start, end):
            index = int(match.group(1))
            if index != len(items) + 1:
                continue  # a cross-reference such as 第3節, or numbering not in sequence
            items.append({"number": index, "label_zh": match.group(2)})
            fragments.append((number, match.group(0)))
    if not items:
        return []
    return [candidate("key_exclusions", {"general_exclusions": items}, scope=PRODUCT, page=page,
                      evidence=heading.group(0), fragments=fragments, section="第七部分 一般不保事項",
                      notes="Opening words of each general exclusion; read the full clause before relying on it.")]


PRODUCT_RULES = (grace_period, cooling_off_period, renewal, premium_adjustment, pre_existing_conditions,
                 pregnancy_waiting_period, termination, claim_deadline, suicide_clause, deductible_reduction,
                 no_claim_discount, benefit_limit_reset, congenital_exclusion, general_exclusions)


# ---------------------------------------------------------------------------------------------------
# Benefit schedule (one per plan and deductible)

_ROW_START = re.compile(r"^\((?:[a-l]|i{1,3}|iv|v|vi{1,3}|ix|x|xi{1,3}|xiv|xv)\)\s")
_GROUP = re.compile(r"^(?:I|II|III)\.\s")
_FOOTNOTE = re.compile(r"\(\d{1,2}\)")
_MONEY_ROW = re.compile(r"^\(([ivx]+|[a-l])\)(.+?)(每保單年度|每次指定癌症手術|每次在生器官捐贈者手術|每連續24小時|每次|每日)?"
                        r"\$([\d,]+)$")
_FULL_ROW = re.compile(r"^\(([ivx]+|[a-l])\)(.+?)(不論手術的分類)?全數賠償\(5\)(.*)$")


def label_key(label):
    """Comparison key for a benefit item label: NFKC, no whitespace, no footnote marks, no 之."""
    text = unicodedata.normalize("NFKC", compact(label))
    return _FOOTNOTE.sub("", text).replace("之", "")


def _schedule_rows(page_text):
    """Benefit rows of one schedule page: '(x) label … limit', wrapped lines joined, per page only."""
    rows, current = [], None
    for raw in page_text.splitlines():
        line = raw.strip()
        if not line:
            continue
        if line.startswith("註解") or _GROUP.match(line):
            if current:
                rows.append(current)
            current = None
            if line.startswith("註解"):
                break
            continue
        if _ROW_START.match(line):
            if current:
                rows.append(current)
            current = line
        elif current is not None:
            current += line
    if current:
        rows.append(current)
    return [compact(row) for row in rows]


def schedule(text, pages, product_name_zh, plan_label):
    """Plan-scope facts from the benefit schedule, plus the deductible (variant scope)."""
    start = text.schedule_page(product_name_zh, plan_label)
    if start is None:
        return [], [f"schedule_not_found:{plan_label}"]
    found, warnings = [], []
    first = text.folded[start]

    def verbatim(match, number=start):
        return VerbatimMatch(match, text.pages[number])
    if not any(marker in first for marker in SCHEDULE_CURRENCY):
        # The limits column header names the currency; without it amounts are not read.
        return [], [f"schedule_currency_not_found:{plan_label}"]
    currency = next(code for marker, code in SCHEDULE_CURRENCY.items() if marker in first)
    section = f"保障表（{plan_label}）"

    m = re.search(r"((?:I\.基本保障之保障項目\(a\)–\([a-l]\))?及?(?:III\.額外保障之保障項目\(i\)–\([ivx]+\))?)的自付費"
                  r"([\d,]+)港元", first)
    if m:
        m = verbatim(m)
        found.append(candidate("deductible_options", {"amount": _int(m.group(2)), "currency": "HKD",
                                                      "applies_to_benefits_zh": m.group(1)},
                               scope=VARIANT, page=start, evidence=m.group(0), section=section))
    m = re.search(r"地域範圍限制地域範圍限制(.{2,12}?)以下項目除外：((?:•[^•]+?)+)延伸地域範圍限制", first)
    if m:
        m = verbatim(m)
        exceptions = [item for item in m.group(2).split("•") if item]
        found.append(candidate("geographical_coverage", {"region_zh": m.group(1), "exceptions_zh": exceptions},
                               scope=PLAN, page=start, evidence=m.group(0)[:160], section=section,
                               conditions={"treatment": "non_emergency"}, confidence="medium",
                               notes="Outside this region non-emergency treatment is paid on Standard Plan terms only "
                                     "(賠償限制之補充文件 1(c)); emergency treatment is paid in full (1(d))."))
    for m in map(verbatim, re.finditer(r"•於([^：•]{2,30}?)住院：(普通房|半私家房|標準私家房)", first)):
        found.append(candidate("ward_level", {"ward_zh": m.group(2)}, scope=PLAN, page=start, evidence=m.group(0),
                               conditions={"region_zh": "於" + m.group(1)}, section=section))
    m = re.search(r"指定病房級別(普通房|半私家房|標準私家房)\(", first)
    if m:
        m = verbatim(m)
        found.append(candidate("ward_level", {"ward_zh": m.group(1)}, scope=PLAN, page=start,
                               evidence=m.group(0)[:-1], section=section))

    for number in range(start, start + 3):
        page_text = next((page.text for page in pages if page.number == number), "")
        whole = text.folded.get(number, "")
        for row in _schedule_rows(page_text):
            full = _FULL_ROW.match(fold_ideographs(row))
            money = _MONEY_ROW.match(fold_ideographs(row))
            if full:
                label = _FOOTNOTE.sub("", full.group(2))
                value = {"full_cover": True, "item_sub_limit": None}
                if full.group(3):
                    value["regardless_of_surgical_class"] = True
                rest = _FOOTNOTE.sub("", full.group(4))  # a trailing footnote mark is not a limit
                coinsurance = re.match(r"共同保險[︰:：](\d+)%$", rest)
                if coinsurance:
                    found.append(candidate("coinsurance", {"percent": int(coinsurance.group(1))}, scope=PLAN,
                                           page=number, evidence=row, conditions={"benefit_item": label},
                                           section=section, generalise_over_plans=True))
                elif rest:
                    value["limits_zh"] = rest
                found.append(candidate("benefit_item_limit", value, scope=PLAN, page=number, evidence=row[:160],
                                       conditions={"benefit_item": label}, section=section, generalise_over_plans=True))
            elif money and "：" not in row:
                label = _FOOTNOTE.sub("", money.group(2))
                value = {"amount": _int(money.group(4)), "currency": currency}
                if money.group(3):
                    value["per_zh"] = money.group(3)
                found.append(candidate("benefit_item_limit", value, scope=PLAN, page=number, evidence=row,
                                       conditions={"benefit_item": label}, section=section, generalise_over_plans=True))
        m = re.search(r"的每年保障限額每保單年度\$([\d,]+)", whole)
        if m:
            m = verbatim(m, number)
            found.append(candidate("annual_benefit_limit", {"amount": _int(m.group(1)), "currency": currency,
                                                            "per": "policy_year"},
                                   scope=PLAN, page=number, evidence=m.group(0), section=section))
        m = re.search(r"的終身保障限額\$([\d,]+)", whole)
        if m:
            m = verbatim(m, number)
            found.append(candidate("lifetime_benefit_limit", {"amount": _int(m.group(1)), "currency": currency,
                                                              "per": "lifetime"},
                                   scope=PLAN, page=number, evidence=m.group(0), section=section))
        if "註解" in whole:
            break
    return found, warnings
