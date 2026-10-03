"""Deterministic fact rules for Hong Kong life-insurance brochures (#28 prototype).

Each rule matches labelled wording on the whitespace-free page text (or the layout text, for tables) and
builds a normalised value from the matched characters only; the matched characters become the evidence.
Rules never contain product names or expected values. They were written against three Manulife HK
brochures, so coverage of other documents is unproven: a missing fact means "not found", never "absent".
"""
import re

from scripts.product_ingestion.facts.model import CURRENCIES, MAX_EVIDENCE_CHARS, compact, fact

_CN_DIGITS = {"零": 0, "一": 1, "二": 2, "兩": 2, "三": 3, "四": 4, "五": 5, "六": 6, "七": 7, "八": 8, "九": 9}
_KNOWN_SECTIONS = ("計劃一覽", "計劃概覽", "重要事項", "其他產品說明", "保單收費", "詞彙", "保單的運作", "註")
# "4. 保費調整", "12.2 寬限期": a number followed by a dot. Running page headers such as "10萬用壽險" have no dot.
_NUMBERED_HEADING = re.compile(r"^\s*\d{1,2}(?:\.\d{1,2})*\.\s*[一-鿿]")
_BARE_NUMBER = re.compile(r"^\s*\d{1,2}(?:\.\d{1,2})*\.?\s*$")  # "10." on its own line, heading text on the next


def _headings(raw):
    """[(line index, heading)] for numbered or known headings, joining "10." + next line."""
    lines = raw.splitlines()
    found = []
    for index, line in enumerate(lines):
        stripped = compact(line)
        if stripped in _KNOWN_SECTIONS:
            found.append((index, stripped))
        elif _NUMBERED_HEADING.match(line) and len(stripped) <= 30 and not re.search(r"[，。；]", stripped):
            found.append((index, stripped))
        elif _BARE_NUMBER.match(line) and index + 1 < len(lines):
            following = compact(lines[index + 1])
            if 2 <= len(following) <= 24 and re.match(r"[一-鿿]", following) and not re.search(r"[，。；]", following):
                found.append((index, stripped + following))
    return found
_NUM = r"\d[\d,]*"
_SKIP = r"[?)\s]*"  # stray characters between decoded table cells (ManuTerm)
_RANK = {"high": 2, "medium": 1, "low": 0}


def cn_number(text):
    """Arabic or Chinese numerals 0-99 (一, 兩, 十五, 二十) → int; None if not a number."""
    text = (text or "").strip()
    if text.isdigit():
        return int(text)
    if not text or any(char not in _CN_DIGITS and char != "十" for char in text):
        return None
    if "十" not in text:
        return _CN_DIGITS[text] if len(text) == 1 else None
    tens, _, units = text.partition("十")
    return (_CN_DIGITS.get(tens, 1) if tens else 1) * 10 + (_CN_DIGITS.get(units, 0) if units else 0)


def money(amount, currency_zh):
    return {"amount": int(amount.replace(",", "")), "currency": CURRENCIES[currency_zh]}


class Document:
    """Pages of one PDF plus the helpers rules use."""

    def __init__(self, filename, pages):
        self.filename = filename
        self.pages = pages
        self._compact = {page.number: (compact(page.text), compact(page.layout)) for page in pages}

    def search(self, pattern, source="text"):
        """Yields (page, match, kind) over the compact text ("text", "layout" or "both")."""
        regex = re.compile(pattern)
        kinds = {"text": ("text",), "layout": ("layout",), "both": ("text", "layout")}[source]
        for page in self.pages:
            text, layout = self._compact[page.number]
            for kind in kinds:
                for match in regex.finditer(text if kind == "text" else layout):
                    yield page, match, kind

    def section(self, page, match, kind):
        """Nearest numbered or known heading above the match, if one can be identified."""
        raw = page.text if kind == "text" else page.layout
        target, consumed, line_index = match.start(), 0, 0
        for index, line in enumerate(raw.splitlines()):
            consumed += len(compact(line))
            if consumed > target:
                line_index = index
                break
        above = [heading for index, heading in _headings(raw) if index <= line_index]
        return above[-1] if above else None

    def make(self, field, value, page, match, kind, confidence, conditions=None, notes=None, evidence=None):
        evidence = evidence or match.group(0)
        if len(evidence) > MAX_EVIDENCE_CHARS:
            evidence = evidence[:MAX_EVIDENCE_CHARS]
        if page.cid_decoded and (kind == "layout" or any(page.decoded_mask[match.start():match.end()])):
            # The matched characters were rebuilt from CIDs; they can be out of order.
            confidence = min(confidence, "medium", key=_RANK.get)
            notes = "; ".join(filter(None, [notes, "evidence decoded from Adobe-CNS1 CIDs (no ToUnicode map)"]))
        return fact(field, value, page=page.number, evidence=evidence, filename=self.filename,
                    confidence=confidence, conditions=conditions, section=self.section(page, match, kind), notes=notes)


# ---------------------------------------------------------------------------------------------------
# Simple labelled rules: (field, pattern, source, confidence, build(match) → value | (value, conditions[, notes]))

def _flag(value=True):
    return lambda match: {"value": value}


def _stated(match):
    return {"stated": True}


SIMPLE_RULES = (
    # identity
    ("savings_component", r"(?:本產品|（「本產品」）)是一份(沒有|具有)儲蓄成[分份]", "text", "high",
     lambda m: {"value": m.group(1) == "具有"}),
    ("product_nature", r"(?:本產品|（「本產品」）)是一份((?:沒有|具有)儲蓄成[分份]的[一-鿿]{0,10}?(?:保障計劃|人壽保單|人壽保險計劃))",
     "text", "high", lambda m: {"description_zh": m.group(1), "participating": "分紅" in m.group(1),
                                "long_term": "長期" in m.group(1)}),
    ("participating", r"本計劃屬於分紅計劃", "text", "high", _flag()),
    ("universal_life_indicator", r"本計劃為萬用壽險計劃", "text", "high", _flag()),
    ("product_type", r"產品類型(萬用壽險)", "text", "high", lambda m: {"value": "universal_life", "label_zh": m.group(1)}),
    ("whole_life_or_term", r"計劃為受保人提供終身人壽保障", "text", "high", _flag("whole_life")),
    ("whole_life_or_term", r"保障年期" + _SKIP + r"終身", "both", "high", _flag("whole_life")),
    ("whole_life_or_term", r"於若干期間內獲得壽險保障", "text", "medium",
     lambda m: ({"value": "term"}, {}, "the brochure describes cover for a period; see coverage_term")),
    # eligibility
    ("entry_age", r"投保年齡(\d{1,2})[–-](\d{1,2})歲", "text", "high",
     lambda m: {"min": {"value": int(m.group(1)), "unit": "years"}, "max": {"value": int(m.group(2)), "unit": "years"}}),
    ("age_basis", r"投保年齡\d{1,2}[–-]\d{1,2}歲（(最接近生日之年齡|下次生日之年齡|實際年齡)）", "text", "high",
     lambda m: {"value": {"最接近生日之年齡": "age_nearest_birthday", "下次生日之年齡": "age_next_birthday",
                          "實際年齡": "actual_age"}[m.group(1)], "label_zh": m.group(1)}),
    ("issue_region", r"如保單於澳門簽發", "text", "medium",
     lambda m: ({"options": ["HK", "MO"]}, {}, "policies may be issued in Hong Kong or Macau (cooling-off section)")),
    ("gender_relevance", r"保險費用率按受保人的已達年齡、性別、風險類別、以及居住國家類別而定", "text", "high",
     lambda m: ({"value": True}, {"applies_to": "insurance_charge_rate"})),
    ("gender_relevance", r"名義金額費用按保單的名義金額、受保人的投保年齡、性別、風險類別及居住國家類別而定", "text", "high",
     lambda m: ({"value": True}, {"applies_to": "nominal_amount_charge"})),
    # coverage
    ("coverage_term", r"保障年期" + _SKIP + r"終身", "both", "high", lambda m: {"type": "whole_of_life"}),
    ("coverage_term", r"保證保障直至(\d{2,3})歲", "text", "high", lambda m: {"to_age": int(m.group(1))}),
    ("coverage_term", r"保障年期" + _SKIP + r"至(\d{2,3})" + _SKIP + r"歲", "text", "high",
     lambda m: {"to_age": int(m.group(1))}),
    ("minimum_nominal_amount", r"最低名義金額(" + _NUM + r")(美元|港元)(?![／/]\d)", "both", "high",
     lambda m: money(m.group(1), m.group(2))),
    ("minimum_nominal_amount", r"最低名義金額現時為(" + _NUM + r")(美元|港元)，並且將不時由我們釐定及更改", "text", "high",
     lambda m: ({**money(m.group(1), m.group(2)), "current_value_may_change": True}, {})),
    ("death_benefit", r"支付保證相等於名義金額(\d+)%及非保證利益作為身故賠償", "text", "high",
     lambda m: {"guaranteed": {"percent": int(m.group(1)), "of": "nominal_amount"}, "plus_non_guaranteed_benefits": True}),
    ("death_benefit", r"固定身故賠償選擇：身故賠償額1?相等於名義金額或戶口價值中的較高者，並扣除保單貸款", "text", "high",
     lambda m: ({"basis": "higher_of_nominal_amount_and_account_value", "less": ["policy_loan"]},
                {"death_benefit_option": "level"})),
    ("death_benefit", r"遞增身故賠償選擇：身故賠償額1?相等於名義金額加上戶口價值，並扣除保單貸款", "text", "high",
     lambda m: ({"basis": "nominal_amount_plus_account_value", "less": ["policy_loan"]},
                {"death_benefit_option": "increasing"})),
    ("death_benefit_options", r"選擇固定身故賠償或遞增身故賠償選擇", "text", "high",
     lambda m: {"options": ["level", "increasing"]}),
    ("death_benefit_options", r"首個保單周年日後，隨時由「固定身故賠償選擇」改為「遞增身故賠償選擇」，而無須提供受保人的健康證明",
     "text", "high", lambda m: ({"allowed_after": "first_policy_anniversary", "evidence_of_insurability_required": False},
                                {"change": "level_to_increasing"})),
    ("death_benefit_options", r"惟您不可從遞增身故賠償選擇改為固定身故賠償選擇", "text", "high",
     lambda m: ({"allowed": False}, {"change": "increasing_to_level"})),
    ("death_benefit_payment_options", r"一筆過支付身故賠償給受益人，或選擇更改以分期方式支付，或結合上述兩者", "text", "high",
     lambda m: {"options": ["lump_sum", "instalments", "combination"]}),
    ("conversion_options", r"選擇於受保人(\d{2})歲前，把「[^」]{2,20}」轉換為另一份終身壽險計劃，而無須提供健康證明", "text", "high",
     lambda m: {"convert_to": "whole_life_plan", "insured_age_below": int(m.group(1)),
                "evidence_of_insurability_required": False}),
    ("nominal_amount_changes", r"調減名義金額：可於首個保單年度後隨時調減名義金額", "text", "high",
     lambda m: ({"allowed_after": "first_policy_year"}, {"change": "decrease"})),
    ("nominal_amount_changes", r"增加名義金額：不予接受", "text", "high", lambda m: ({"allowed": False}, {"change": "increase"})),
    # premium
    ("premium_payment_term", r"保費繳付期" + _SKIP + r"彈性保費", "text", "high", lambda m: {"type": "flexible"}),
    ("premium_payment_term", r"保費繳付期" + _SKIP + r"至(\d{2})" + _SKIP + r"歲", "text", "high",
     lambda m: {"to_age": int(m.group(1))}),
    ("premium_payment_term", r"選擇一次過繳付保費，或以((?:\d{1,2}年、)*\d{1,2}年或\d{1,2}年)繳付保費", "text", "high",
     lambda m: {"options": ["single"] + [f"{n}_years" for n in re.findall(r"\d{1,2}", m.group(1))]}),
    ("premium_payment_term", r"選擇(\d{1,2})年或(\d{1,2})年的保費繳付期", "text", "medium",
     lambda m: ({"options": [f"{m.group(1)}_years", f"{m.group(2)}_years"]}, {},
                "wording on the feature page; compare the plan table's 保費繳付期 and level_premium_period")),
    ("flexible_premium", r"可隨時選擇增加\d?、減少、暫停及恢復繳付保費，惟戶口價值須足以支付保單月費及任何其他費用", "text", "high",
     lambda m: {"increase": True, "decrease": True, "suspend": True, "resume": True,
                "condition_zh": "戶口價值須足以支付保單月費及任何其他費用"}),
    ("level_premium_period", r"您的保費於首(\d{1,2})或(\d{1,2})個保單年度（「首個水平保費期」）內保證不變", "text", "high",
     lambda m: {"options_years": [int(m.group(1)), int(m.group(2))]}),
    ("premium_guarantee", r"您的保費於首\d{1,2}或\d{1,2}個保單年度（「首個水平保費期」）內保證不變", "text", "high",
     lambda m: {"guaranteed_during": "first_level_premium_period"}),
    ("premium_guarantee", r"保費結構" + _SKIP + r"固定及於保單簽發時的保費率獲保證", "both", "high",
     lambda m: {"structure": "level", "rate_guaranteed_from_issue": True}),
    ("premium_adjustment", r"保費將於首個水平保費期完結時及其後每(\d{1,2})年調整", "text", "high",
     lambda m: {"after": "first_level_premium_period", "every_years": int(m.group(1))}),
    ("premium_frequency", r"保費繳付方式((?:每年|每半年|每季|每月)(?:／(?:每年|每半年|每季|每月))*)", "both", "high",
     lambda m: {"options": [{"每年": "annual", "每半年": "semi_annual", "每季": "quarterly", "每月": "monthly"}[part]
                            for part in m.group(1).split("／")]}),
    ("policy_currency", r"保單貨幣(美元|港元)(?![／/或])", "both", "high", lambda m: {"currency": CURRENCIES[m.group(1)]}),
    ("policy_currency", r"本計劃以(美元|港元)作為貨幣單位", "text", "high", lambda m: {"currency": CURRENCIES[m.group(1)]}),
    ("policy_currency", r"付款/保單貨幣" + _SKIP + r"(港元)/(美元)", "text", "high",
     lambda m: ({"options": [CURRENCIES[m.group(1)], CURRENCIES[m.group(2)]]}, {}, "payment and policy currency")),
    ("payment_currencies", r"可選付款貨幣(美元)、(港元)及(澳門幣)（只有澳門客戶可以澳門幣付款）", "text", "high",
     lambda m: {"options": [CURRENCIES[m.group(i)] for i in (1, 2, 3)], "restrictions": {"MOP": "macau_customers_only"}}),
    ("maximum_premium", r"最高保費上限按投保年齡及名義金額而定，並且將不時由我們釐定", "text", "medium",
     lambda m: {"determined_by": ["issue_age", "nominal_amount"], "amount_stated": False}),
    # savings / value
    ("guaranteed_cash_value", r"本產品沒有現金價值", "text", "high", lambda m: {"available": False}),
    ("guaranteed_cash_value", r"您亦可透過保證現金價值累積財富", "text", "high", lambda m: {"available": True}),
    ("non_guaranteed_bonus", r"終期紅利並非保證", "text", "high", lambda m: {"type": "terminal_bonus", "guaranteed": False}),
    ("guaranteed_crediting_rate", r"保證派息率" + _SKIP + r"每年(\d+\.\d+)%", "text", "high",
     lambda m: {"percent": float(m.group(1)), "per": "year"}),
    ("guaranteed_crediting_rate", r"享有每年(\d+\.\d+)%的終身保證年利率", "text", "high",
     lambda m: {"percent": float(m.group(1)), "per": "year"}),
    ("guaranteed_crediting_rate", r"我們保證派息率不低於每年(\d+\.\d+)%", "text", "high",
     lambda m: {"percent": float(m.group(1)), "per": "year"}),
    ("crediting_rate_review", r"派息率為非保證。我們將最少每季作出一次有關派息率的檢討及決定", "text", "high",
     lambda m: {"current_rate_guaranteed": False, "review_at_least": "quarterly"}),
    ("withdrawals", r"由第(二|兩|\d)個保單年度起，您可從保單提取款項", "text", "high",
     lambda m: {"available_from_policy_year": cn_number(m.group(1))}),
    ("withdrawals", r"您可於首個保單周年日後隨時提取款項", "text", "high",
     lambda m: ({"available_from_policy_year": 2}, {}, "stated as 首個保單周年日後 (after the first policy anniversary)")),
    ("withdrawals", r"若您於第(七|\d)個保單年度以後提取款項，而各保單年度提取款項總額不多於保證利息帳戶（於上一個保單周年日的保證利息帳戶）之(\d+)%，將獲豁免退保費用",
     "text", "high", lambda m: ({"surrender_charge_waived_up_to": {"percent": int(m.group(2)), "of": "guaranteed_interest_account"}},
                                {"after_policy_year": cn_number(m.group(1)), "death_benefit_option": "level"})),
    ("withdrawals", r"提取款項及保單貸款適用直至受保人(\d{2,3})歲", "text", "high",
     lambda m: ({"available_until_insured_age": int(m.group(1))}, {"aspect": "age_limit"})),
    ("withdrawals", r"您可以提取部分保證現金價值及終期紅利，但這將減低名義金額", "text", "high",
     lambda m: {"partial_withdrawal_of": ["guaranteed_cash_value", "terminal_bonus"], "reduces_nominal_amount": True}),
    ("policy_loan", r"貸款價值為保證現金價值與任何累積已鎖定終期紅利的總和之(\d+)%", "text", "high",
     lambda m: {"loan_value": {"percent": int(m.group(1)), "of": "guaranteed_cash_value_plus_accumulated_locked_terminal_bonus"}}),
    ("policy_loan", r"保單貸款需要支付利息，金額以每年複利計算", "text", "high",
     lambda m: ({"interest": "compounded_annually", "rate_set_by_insurer": True}, {"aspect": "interest"})),
    ("policy_loan", r"可動用貸款額退保現金價值的(\d+)%，減以保單貸款", "text", "high",
     lambda m: {"available_loan": {"percent": int(m.group(1)), "of": "surrender_cash_value"}, "less": ["policy_loan"]}),
    ("policy_loan", r"提取款項及保單貸款適用直至受保人(\d{2,3})歲", "text", "high",
     lambda m: ({"available_until_insured_age": int(m.group(1))}, {"aspect": "age_limit"})),
    ("net_loan_cost", r"貸款淨成本不會多於每年(\d+\.\d+)%", "text", "high",
     lambda m: {"maximum": {"percent": float(m.group(1)), "per": "year"}}),
    ("target_asset_mix", r"債券及其他固定收入資產(\d+)%至(\d+)%非固定收入資產(\d+)%至(\d+)%", "text", "high",
     lambda m: {"fixed_income": {"min": {"percent": int(m.group(1))}, "max": {"percent": int(m.group(2))}},
                "non_fixed_income": {"min": {"percent": int(m.group(3))}, "max": {"percent": int(m.group(4))}}}),
    # fees
    ("premium_charge", r"按每筆保費於繳款時扣除(\d+\.\d+)%保費費用", "text", "high",
     lambda m: {"percent": float(m.group(1)), "of": "each_premium_payment"}),
    ("nominal_amount_charge", r"性別、風險類別及居住國家類別而定.{0,30}?並於首(十五|\d{1,2})個保單年度內，按月從保證利息帳戶中扣除", "text", "high",
     lambda m: {"charged": "monthly", "during_first_policy_years": cn_number(m.group(1)),
                "rate_factors": ["nominal_amount", "issue_age", "gender", "risk_class", "residence_country_class"]}),
    ("insurance_charge", r"保險費用\(保證保險費用率\)", "text", "high", lambda m: ({"rate_guaranteed": True}, {"aspect": "rate"})),
    ("insurance_charge", r"按月從保證利息帳戶中扣除，直至受保人年屆(\d{2,3})歲", "text", "high",
     lambda m: ({"charged": "monthly", "until_insured_age": int(m.group(1))}, {"aspect": "deduction"})),
    ("surrender_charge", r"退保費用將於首(十五|\d{1,2})個保單年期\(「退保費用生效期」\)內", "text", "high",
     lambda m: {"applies_during_first_policy_years": cn_number(m.group(1))}),
    # special features
    ("terminal_bonus_lock", r"您可於第(\d{1,2})個保單周年日或其後每個保單周年日，選擇行使「終期紅利鎖定權益」（見註\d及\d）以鎖定高達(\d+)%的終期紅利",
     "text", "high", lambda m: {"from_policy_anniversary": int(m.group(1)), "max_cumulative": {"percent": int(m.group(2))}}),
    ("inflation_protection_option",
     r"如您選擇繳付保費期為(\d{1,2})年、(\d{1,2})年或(\d{1,2})年的計劃，您可選擇支付額外保費附加通脹加保權益，讓計劃的人壽保障每年自動按投保時名義金額遞增(\d+)%，最多連續(\d{1,2})年",
     "text", "high", lambda m: ({"increase_per_year": {"percent": int(m.group(4)), "of": "initial_nominal_amount"},
                                 "max_years": int(m.group(5)), "extra_premium": True},
                                {"premium_payment_term": [f"{m.group(i)}_years" for i in (1, 2, 3)]})),
    ("inflation_protection_option", r"通脹加保權益只適用於在保單簽發時受保人為(\d{2})歲以下的標準保單", "text", "high",
     lambda m: ({"insured_age_at_issue_below": int(m.group(1)), "standard_policies_only": True}, {"aspect": "eligibility"})),
    ("early_lapse_protection", r"於首(五|\d)個保單年度內，若淨退保現金價值低至零或以下水平，只要保單通過早期保單失效保障累積保費測試\d?，保障即可維持生效",
     "text", "high", lambda m: {"during_first_policy_years": cn_number(m.group(1)), "requires": "cumulative_premium_test"}),
    ("change_of_insured", r"保單持有人可於保單簽發日一年後申請更改受保人", "text", "high",
     lambda m: {"available_after_years_from_issue": 1, "subject_to_insurer_approval": True}),
    ("change_of_insured", r"惟只適用於由公司持有的保單", "text", "high",
     lambda m: ({"company_owned_policies_only": True}, {"aspect": "eligibility"})),
    ("automatic_premium_loan", r"只要保單擁有足夠保證現金價值及累積已鎖定終期紅利，我們將提供「自動貸款代繳保費」", "text", "high",
     lambda m: ({"available": True}, {"premium_payment_term_not": "single"},
                "section heading: 不適用於整付保費的保單")),
    ("policy_reverse_mortgage_eligibility", r"保單逆按計劃—合資格壽險計劃（只適用於在香港發出的保單）", "text", "high",
     lambda m: ({"eligible_plan": True}, {"issue_region": "HK"})),
    ("coverage_beyond_age_100", r"保單於受保人年屆百歲時仍然生效，受保人將繼續享有保障及給付利息\d?，並無須繳付額外保費", "text", "high",
     lambda m: {"coverage_continues_after_age": 100, "no_further_premium_required": True}),
    # risks / conditions
    ("grace_period", r"由到期日起計您可獲(\d{1,3})天寬限期", "text", "high", lambda m: {"value": int(m.group(1)), "unit": "days"}),
    ("grace_period", r"我們會在欠繳保費日後提供為期(\d{1,3})天的[寬寛]限期", "text", "high",
     lambda m: {"value": int(m.group(1)), "unit": "days"}),
    ("suicide_clause_period", r"於保單簽發日(或復效生效日)?起計(一|兩|二|\d)年內，若受保人自殺身亡", "text", "high",
     lambda m: {"value": cn_number(m.group(2)), "unit": "years",
                "from": ["policy_issue_date", "reinstatement_date"] if m.group(1) else ["policy_issue_date"]}),
    ("suicide_clause_period", r"於相關名義金額增加的生效日期起計(一|兩|二|\d)年內，若受保人自殺身亡", "text", "high",
     lambda m: ({"value": cn_number(m.group(1)), "unit": "years", "from": ["increase_effective_date"]},
                {"applies_to": "nominal_amount_increase"})),
    ("cooling_off_period", r"之日起計(?:的)?(\d{1,2})個曆日", "text", "high", lambda m: {"value": int(m.group(1)), "unit": "calendar_days"}),
    ("key_exclusions", r"特別留意保單利益不獲支付之條款", "text", "medium",
     lambda m: ({"detail_in": "policy_provisions"}, {}, "the brochure refers to the policy provisions for exclusions")),
    ("credit_risk", r"您將承受本公司的信貸風險", "text", "high", lambda m: _stated(m)),
    ("currency_risk", r"您應考慮潛在的貨幣風險", "text", "high", lambda m: _stated(m)),
    ("inflation_risk", r"因通脹關係，未來生活成本可能更高", "text", "high", lambda m: _stated(m)),
    ("liquidity_risk", r"流動性及提取風險", "text", "high", lambda m: _stated(m)),
    ("early_surrender_risk", r"提早退保風險", "text", "high", lambda m: _stated(m)),
)


def _unpack(built):
    """A rule returns value, (value, conditions) or (value, conditions, notes)."""
    if not isinstance(built, tuple):
        return built, {}, None
    value, conditions, *rest = built
    return value, conditions, (rest[0] if rest else None)


def apply_simple_rules(doc):
    facts = []
    for field, pattern, source, confidence, build in SIMPLE_RULES:
        for page, match, kind in doc.search(pattern, source):
            value, conditions, notes = _unpack(build(match))
            facts.append(doc.make(field, value, page, match, kind, confidence, conditions, notes))
    return facts


# ---------------------------------------------------------------------------------------------------
# Structured rules

_TERM_HEADER = re.compile(r"整付保費|\d{1,2}\s*年")
_AGE_CELL = re.compile(r"(\d{1,3})\s*(日|個月|歲)?\s*-\s*(\d{1,3})")
_REGIONS = {"香港": "HK", "澳門": "MO"}


def entry_age_region_table(doc):
    """Layout table: rows per issue region, columns per premium payment term (e.g. 15日 - 75 歲)."""
    facts = []
    for page in doc.pages:
        lines = page.layout.splitlines()
        for index, line in enumerate(lines):
            if "保費繳付" not in line:
                continue
            headers = [(m.start(), m.group(0)) for m in _TERM_HEADER.finditer(line)]
            if len(headers) < 2:
                continue
            terms = ["single" if h == "整付保費" else f"{int(re.sub('[^0-9]', '', h))}_years" for _, h in headers]
            regions, last_row = set(), None
            for row in lines[index + 1:index + 8]:
                region = next((code for name, code in _REGIONS.items() if name in row), None)
                cells = list(_AGE_CELL.finditer(row))
                row_match = re.search(re.escape(compact(row)), compact(page.layout)) if compact(row) else None
                if region is None or len(cells) != len(headers) or row_match is None:
                    continue
                regions.add(region)
                last_row = row_match
                # Bind by order: as many cells as headers, left to right. (Character offsets drift in layout
                # text because CJK characters are double width, so nearest-position binding is unreliable.)
                for column, cell in enumerate(cells):
                    min_unit = {"日": "days", "個月": "months", "歲": "years", None: "years"}[cell.group(2)]
                    value = {"min": {"value": int(cell.group(1)), "unit": min_unit},
                             "max": {"value": int(cell.group(3)), "unit": "years"}}
                    facts.append(doc.make("entry_age", value, page, row_match, "layout", "high",
                                          {"issue_region": region, "premium_payment_term": terms[column]},
                                          f"table row; cell {column + 1} of {len(cells)} under column {headers[column][1]!r}"))
            if len(regions) > 1:
                facts.append(doc.make("issue_region", {"options": sorted(regions)}, page, last_row, "layout", "high",
                                      notes="the entry age table has a row per issue region"))
    return facts


_LEVEL_TERM_AGE = re.compile(r"(\d{2})：(\d{1,2})[–-](\d{1,2})（適用.{0,8}?水平保費期為(\d{2})")


def entry_age_level_premium(doc):
    """Decoded plan table (ManuTerm style): '<plan>10：16 – 65（適用於首個水平保費期為10年的保單）'."""
    facts = []
    for page, match, kind in doc.search(_LEVEL_TERM_AGE.pattern, "text"):
        if match.group(1) != match.group(4):
            continue
        facts.append(doc.make(
            "entry_age", {"min": {"value": int(match.group(2)), "unit": "years"},
                          "max": {"value": int(match.group(3)), "unit": "years"}},
            page, match, kind, "low", {"level_premium_period_years": int(match.group(4))},
            "plan table has base-plan and rider columns; this row appears in both with the same values"))
    return facts


def minimum_amounts_decoded(doc):
    """Decoded plan table: base-plan minimum nominal amount / premium; rider uses a 'lower of' rule."""
    facts = []
    base = r"最低名義金額/保障額(" + _NUM + r")" + _SKIP + r"港元/(" + _NUM + r")" + _SKIP + r"美元" + _SKIP + r"\(1\)"
    for page, match, kind in doc.search(base, "text"):
        facts.append(doc.make("minimum_nominal_amount",
                              {"options": [money(match.group(1), "港元"), money(match.group(2), "美元")]},
                              page, match, kind, "low", {"plan_role": "base_plan"},
                              "column assigned by order: the next cell, (1)/(2), is the rider's rule"))
    rider = r"\(1\)基本計劃的名義金額;或\(2\)(" + _NUM + r")" + _SKIP + r"港元/(" + _NUM + r")" + _SKIP + r"美元\)?以較低者為準"
    for page, match, kind in doc.search(rider, "text"):
        facts.append(doc.make("minimum_nominal_amount",
                              {"lower_of": ["base_plan_nominal_amount",
                                            {"options": [money(match.group(1), "港元"), money(match.group(2), "美元")]}]},
                              page, match, kind, "low", {"plan_role": "rider"}))
    premium = r"最低年(?:保度費|度保費)(" + _NUM + r")" + _SKIP + r"港元/(" + _NUM + r")" + _SKIP + r"美元" + _SKIP + r"不適用"
    for page, match, kind in doc.search(premium, "text"):
        facts.append(doc.make("minimum_annual_premium",
                              {"options": [money(match.group(1), "港元"), money(match.group(2), "美元")]},
                              page, match, kind, "low", {"plan_role": "base_plan"},
                              "rider column reads 不適用 (not applicable)"))
    return facts


# The subject is matched as a whole word; anything before it (a section number or the previous sentence) is
# outside the match.
_TERMINATION = re.compile(r"(本計劃|保單|通脹加保權益)將會於下列情況終止[:：](.{10,900}?)並以較早出現者為準")
_ROMAN_ITEM = re.compile(r"(?:^|(?<=[；;。，:：或]))(?:i{1,3}|iv|vi{0,3}|ix|x)\.")  # "…；或vii.…" too


def termination_conditions(doc):
    facts = []
    subjects = {"本計劃": None, "保單": None, "通脹加保權益": "inflation_protection_option"}
    for page, match, kind in doc.search(_TERMINATION.pattern, "text"):
        subject = match.group(1)
        items = [item.strip("；;，,。 ") for item in _ROMAN_ITEM.split(match.group(2)) if item.strip("；;，,。 ")]
        items = [re.sub(r"(；|;)?或$", "", item).strip("；;。") for item in items]
        if len(items) < 2:
            continue
        heading = f"{subject}將會於下列情況終止"
        evidence_match = re.search(re.escape(heading), match.group(0))
        conditions = {"applies_to": subjects[subject]} if subjects[subject] else {}
        facts.append(doc.make("termination_conditions", {"items_zh": items, "count": len(items)}, page, match, kind,
                              "medium", conditions, "list items are the PDF wording, split on i./ii./… markers",
                              evidence=evidence_match.group(0)))
    return facts


def risk_classes(doc):
    facts = []
    for page, match, kind in doc.search(r"風險類別((?:•[一-鿿]{2,8}吸煙者)+)", "text"):
        classes = [item for item in match.group(1).split("•") if item]
        facts.append(doc.make("risk_classes", {"options_zh": classes, "count": len(classes)}, page, match, kind, "high"))
        if any("非吸煙者" in item for item in classes) and any(not item.endswith("非吸煙者") for item in classes):
            facts.append(doc.make("smoker_relevance", {"value": True}, page, match, kind, "high",
                                  notes="risk classes distinguish smokers and non-smokers"))
    return facts


def death_benefit_components(doc):
    pattern = r"我們將支付給指定受益人的金額相等於(\d+)%名義金額(任何終期紅利)(任何積存於本公司之已鎖定終期紅利連利息)（見註\d）(任何欠款)"
    facts = []
    for page, match, kind in doc.search(pattern, "both"):
        facts.append(doc.make(
            "death_benefit",
            {"components_zh": [f"{match.group(1)}%名義金額", match.group(2), match.group(3), match.group(4)],
             "operators": None},
            page, match, kind, "low", {"source_table": "plan_summary"},
            "the +/− signs between the components are not in the PDF text layer; check visually which are deducted"))
    return facts


STRUCTURED_RULES = (entry_age_region_table, entry_age_level_premium, minimum_amounts_decoded, termination_conditions,
                    risk_classes, death_benefit_components)


def extract(doc):
    """All rule candidates (unvalidated) plus warnings from failing rules."""
    candidates, warnings = [], []
    try:
        candidates += apply_simple_rules(doc)
    except Exception as error:  # noqa: BLE001 - a broken rule must not stop the document
        warnings.append(f"simple rules failed: {type(error).__name__}: {error}")
    for rule in STRUCTURED_RULES:
        try:
            candidates += rule(doc)
        except Exception as error:  # noqa: BLE001
            warnings.append(f"{rule.__name__} failed: {type(error).__name__}: {error}")
    return candidates, warnings
