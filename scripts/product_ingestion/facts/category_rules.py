"""Cross-category fact rules (#30): health / VHIS, critical illness, savings and annuity wording.

Same contract as rules.py: labelled wording only, values built from the matched characters, evidence is the
match. Every rule declares a scope so the analysis can say how reusable it is:
  generic   any Hong Kong insurance brochure wording ("投保年齡", "保費繳付期", "緩接期")
  category  wording of one product category (VHIS schedules, CI claim tables, annuity income)
  layout    tied to how a table is laid out in Manulife plan summaries (row/column binding)
  product   a workaround for one brochure: only the VHIS non-emergency region rule, which names the plan
            options in its pattern (medium confidence; tested; replace with a plan-bullet rule when a second
            VHIS brochure shows the general shape)
Deliberately not extracted: illustrations (example customers), "market first / industry leading" claims,
services the brochure itself says are not part of the plan or not product features, and comparison columns
describing another product (e.g. the VHIS Standard Plan). Values the text cannot bind reliably are reported
as gaps instead of being guessed.
"""
import re

from scripts.product_ingestion.facts.model import CURRENCIES, compact
from scripts.product_ingestion.facts.rules import cn_number, money

GENERIC, CATEGORY, LAYOUT, PRODUCT = "generic", "category", "layout", "product"
_NUM = r"\d[\d,]*"
_CCY = "|".join(sorted(CURRENCIES, key=len, reverse=True))
# Amounts joined by ／; a group ends at an amount not followed by ／ (groups are printed back to back).
_MONEY_LIST = rf"(?:{_NUM}(?:{_CCY})[／/])*{_NUM}(?:{_CCY})"


def money_list(text):
    """'6,500美元／50,000港元／…' → [{"amount", "currency"}, …] in order."""
    return [money(amount, currency) for amount, currency in re.findall(rf"({_NUM})({_CCY})", text)]


def _pct(value):
    number = float(value)
    return int(number) if number.is_integer() else number


# (field, pattern, source, confidence, build, scope)
RULES = (
    # ---------------------------------------------------------------- generic
    ("plan_class", r"產品類別(獨立基本計劃|基本計劃)", "text", "high", lambda m: {"value": "standalone_basic_plan" if
     m.group(1) == "獨立基本計劃" else "basic_plan", "label_zh": m.group(1)}, GENERIC),
    ("age_basis", r"(?:備註：)?年齡是指最接近一個生日所達之歲數", "text", "high",
     lambda m: {"value": "age_nearest_birthday", "label_zh": "最接近一個生日所達之歲數"}, GENERIC),
    ("age_basis", r"\d+(?:日|歲)至\d+歲\((實際年齡|最接近生日之年齡)\)投保年齡", "text", "high",
     lambda m: {"value": {"實際年齡": "actual_age", "最接近生日之年齡": "age_nearest_birthday"}[m.group(1)],
                "label_zh": m.group(1)}, GENERIC),
    # value printed before its label (VHIS plan summary)
    ("entry_age", r"(\d+)(日|歲)至(\d+)歲\((?:實際年齡|最接近生日之年齡)\)投保年齡", "text", "high",
     lambda m: {"min": {"value": int(m.group(1)), "unit": "days" if m.group(2) == "日" else "years"},
                "max": {"value": int(m.group(3)), "unit": "years"}}, GENERIC),
    ("policy_currency", r"(港元|美元)保單貨幣(?=請瀏覽|$)", "text", "medium",
     lambda m: ({"currency": CURRENCIES[m.group(1)]}, {}, "value printed before its label"), GENERIC),
    ("policy_currency", r"保單貨幣(港元|美元)或(港元|美元)", "text", "high",
     lambda m: {"options": [CURRENCIES[m.group(1)], CURRENCIES[m.group(2)]]}, GENERIC),
    ("policy_currency", rf"保單貨幣((?:{_CCY})(?:／(?:{_CCY}))+)", "text", "high",
     lambda m: {"options": [CURRENCIES[c] for c in m.group(1).split("／")]}, GENERIC),
    ("premium_frequency", r"((?:每年|每半年|每季|每月)(?:／(?:每年|每半年|每季|每月))+)保費繳付形式", "text", "high",
     lambda m: ({"options": [{"每年": "annual", "每半年": "semi_annual", "每季": "quarterly", "每月": "monthly"}[p]
                             for p in m.group(1).split("／")]}, {}, "value printed before its label"), GENERIC),
    ("premium_payment_term", r"一次過繳付保費，或以((?:\d{1,2}年、)*\d{1,2}年或\d{1,2}年)繳付保費", "text", "high",
     lambda m: {"options": ["single"] + [f"{n}_years" for n in re.findall(r"\d{1,2}", m.group(1))]}, GENERIC),
    ("premium_payment_term", r"保費繳付期整付保費(?=投保年齡)", "text", "high", lambda m: {"options": ["single"]}, GENERIC),
    ("minimum_nominal_amount", r"最低名義金額([\d,]+)(港元|美元)／([\d,]+)(港元|美元)", "text", "high",
     lambda m: {"options": [money(m.group(1), m.group(2)), money(m.group(3), m.group(4))]}, GENERIC),
    ("premium_guarantee", r"保費結構固定及保費率獲保證", "text", "high", lambda m: {"structure": "level",
                                                                                   "rate_guaranteed": True}, GENERIC),
    ("premium_guarantee", r"保費結構固定投保時的保費率獲保證", "text", "high",
     lambda m: {"structure": "level", "rate_guaranteed_from_issue": True}, GENERIC),
    ("premium_guarantee", r"須於每個保單年度繳交保費。保費並非保證", "text", "high",
     lambda m: {"guaranteed": False}, GENERIC),
    ("premium_payment_term", r"在受保人在世期間，須於每個保單年度繳交保費", "text", "high",
     lambda m: {"type": "every_policy_year_while_insured_alive"}, GENERIC),
    ("accidental_death_benefit",
     r"如受保人於首(\d+)個保單年度內因意外身故，我們將支付(?:額外的)?意外身故賠償，(?:即|最高可達)"
     r"(到期及已繳整付保費的|應付並已繳保費總額的)(\d+)%(，扣除到期及已支付的保證每月入息總額)?", "text", "high",
     lambda m: {"within_first_policy_years": int(m.group(1)),
                "up_to": {"percent": int(m.group(3)),
                          "of": "single_premium_paid" if "整付" in m.group(2) else "total_premiums_paid"},
                "less": ["guaranteed_monthly_income_paid"] if m.group(4) else []}, GENERIC),
    ("accidental_death_benefit", rf"意外身故賠償之應付賠償的最高總額為({_MONEY_LIST})", "text", "high",
     lambda m: ({"maximum_total": {"options": money_list(m.group(1))}, "less": ["same_benefit_paid_under_other_policies"]},
                {"aspect": "cap"}), GENERIC),
    ("death_benefit",
     r"並加上以下之較高者：•保證現金價值；或•(到期及已繳整付保費之(\d+)%，扣除到期並已支付的保證每月入息總額|應付並已繳的保費總額)",
     "text", "high",
     lambda m: {"higher_of": ["guaranteed_cash_value",
                              {"percent": int(m.group(2)), "of": "single_premium_paid",
                               "less": ["guaranteed_monthly_income_paid"]} if m.group(2) else "total_premiums_paid"],
                "plus": ["terminal_bonus", "accumulated_amounts_with_interest"]}, GENERIC),
    ("death_benefit", r"我們將支付相等於名義金額的(\d+)[％%]作身故賠償（須扣除任何已支付的危疾賠償）", "text", "high",
     lambda m: {"percent": int(m.group(1)), "of": "nominal_amount", "less": ["critical_illness_benefits_paid"]}, CATEGORY),
    ("maturity_benefit", r"本計劃同時為您提供保證現金價值及期滿利益", "text", "high", lambda m: {"available": True}, GENERIC),
    ("guaranteed_cash_value", r"本計劃同時為您提供保證現金價值及期滿利益", "text", "high", lambda m: {"available": True}, GENERIC),
    ("terminal_bonus_lock",
     r"於第(\d+)個保單周年日或其後的任何保單周年日.{0,60}?惟任何(保單年度|連續(\d+)個保單年度)的終期紅利鎖定總百分比不超過(\d+)%",
     "text", "high",
     lambda m: {"from_policy_anniversary": int(m.group(1)),
                "max_locked": {"percent": int(m.group(4)),
                               "per": "policy_year" if m.group(2) == "保單年度" else
                               f"any_{m.group(3)}_consecutive_policy_years"}}, GENERIC),
    ("terminal_bonus_lock",
     r"受保人可於第(\d+)個保單周年日或其後每(\d+)年的保單周年日.{0,30}?直至受保人(\d+)歲，選擇行使「終期紅利鎖定權益」.{0,20}?"
     r"於每張保單內行使此權益最多(兩|二|\d)次以鎖定高達(\d+)%的終期紅利", "text", "high",
     lambda m: {"from_policy_anniversary": int(m.group(1)), "every_years": int(m.group(2)),
                "until_insured_age": int(m.group(3)), "max_exercises": cn_number(m.group(4)),
                "max_locked": {"percent": int(m.group(5))}}, GENERIC),
    ("inflation_protection_option", r"最多連續(\d+)年每年自動按投保時名義金額遞增(\d+)%", "text", "high",
     lambda m: {"increase_per_year": {"percent": int(m.group(2)), "of": "initial_nominal_amount"},
                "max_years": int(m.group(1)), "extra_premium": True}, GENERIC),
    ("rider_availability", r"如選擇(港元|美元)或(港元|美元)為保單貨幣並以(\d)年或(\d)年繳付保費，您可增添其他附加保障", "text",
     "high", lambda m: ({"available": True},
                        {"policy_currency": [CURRENCIES[m.group(1)], CURRENCIES[m.group(2)]],
                         "premium_payment_term": [f"{m.group(3)}_years", f"{m.group(4)}_years"]}), GENERIC),
    ("underwriting", r"若名義金額不超過我們當時的行政程序所指定的限額，受保人無須進行任何驗身", "text", "medium",
     lambda m: {"medical_exam_not_required_up_to": "administrative_limit_not_stated"}, GENERIC),
    ("change_of_insured", r"更改受保人適用於第(\d+)個保單周年日起或保單簽發(\d+)年後（以較後者為準）", "text", "high",
     lambda m: {"available_from": {"later_of": [f"policy_anniversary_{m.group(1)}", f"{m.group(2)}_year_after_issue"]}},
     GENERIC),
    ("change_of_insured", r"新受保人的年齡為(\d+)歲或以下；或ii\.新受保人的年齡不大於現受保人的年齡，並不大於(\d+)歲", "text",
     "high", lambda m: ({"new_insured_max_age": int(m.group(1)),
                         "or": {"not_older_than_current_insured": True, "new_insured_max_age": int(m.group(2))}},
                        {"aspect": "eligibility"}), GENERIC),
    ("waiting_period", r"受保人之緩接期是指於下列日期（以較後者為準）起計(\d+)(天|日)內", "text", "high",
     lambda m: ({"value": int(m.group(1)), "unit": "days", "from": "latest_of_issue_effective_reinstatement"},
                {"applies_to": "insured"}), GENERIC),
    ("waiting_period", r"保單持有人之緩接期是指於下列日期（以較後者為準）起計(\d+)年內", "text", "high",
     lambda m: ({"value": int(m.group(1)), "unit": "years"}, {"applies_to": "policyholder"}), GENERIC),
    ("waiting_period", r"「緩接期」是指於基本計劃的保單簽發日、保單生效日、保單復效生效日或更改受保人生效日（以較後者為準）起計(\d+)天內",
     "text", "high", lambda m: ({"value": int(m.group(1)), "unit": "days"}, {"applies_to": "specified_illness_benefit"}),
     GENERIC),
    ("waiting_period", r"起計(\d+)(天|年)限期內或以前，就(指定疾病|嚴重認知障礙或柏金遜病)有任何健康狀況", "text", "high",
     lambda m: ({"value": int(m.group(1)), "unit": "days" if m.group(2) == "天" else "years"},
                {"applies_to": "specified_illness_benefit" if m.group(3) == "指定疾病" else "cognitive_or_parkinsons_benefit"}),
     GENERIC),
    ("waiting_period", r"若受保人患上之(危疾|指定疾病)乃是直接及完全因意外而導致，受保人之緩接期(將不適用|仍然適用)", "text", "high",
     lambda m: ({"applies": m.group(2) == "仍然適用"}, {"applies_to": "insured", "cause": "accident"}), GENERIC),
    ("suitability_note", r"本計劃或不適合(.{4,40}?)的客戶", "text", "high", lambda m: {"not_suitable_for_zh": m.group(1)},
     GENERIC),
    ("administrative_services", r"此為行政安排，並不屬於產品特點", "text", "high",
     lambda m: ({"present": True, "product_feature": False}, {},
                "services marked this way are not extracted as product facts"), GENERIC),
    ("target_asset_mix", r"非固定收入資產預期資產組合(\d+)%-(\d+)%(\d+)%-(\d+)%", "text", "medium",
     lambda m: ({"fixed_income": {"min": {"percent": int(m.group(1))}, "max": {"percent": int(m.group(2))}},
                 "non_fixed_income": {"min": {"percent": int(m.group(3))}, "max": {"percent": int(m.group(4))}}}, {},
                "rows bound in label order (fixed income first)"), LAYOUT),
    ("premium_holiday", r"如選擇以(\d+)年繳付保費，在踏入第(\d+)個保單周年日後，您可隨時選擇實施最多(\d+)年的保費假期", "text",
     "high", lambda m: ({"after_policy_anniversary": int(m.group(2)), "max_years": int(m.group(3))},
                        {"premium_payment_term": f"{m.group(1)}_years"}), GENERIC),
    ("premium_holiday", r"首次申請實施保費假期為免費，其後每次申請保費假期須支付([\d,]+)(港元|美元)的手續費", "text", "high",
     lambda m: ({"first_application_free": True, "subsequent_fee": money(m.group(1), m.group(2))}, {"aspect": "fee"}),
     GENERIC),
    # ---------------------------------------------------------------- savings
    ("currency_conversion_option", r"由第(\d+)個保單周年日起，您可於每個保單年度在無須另外進行驗身的情況下.{0,80}?以轉換保單貨幣一次",
     "text", "high", lambda m: {"from_policy_anniversary": int(m.group(1)), "max_per_policy_year": 1,
                                "evidence_of_insurability_required": False}, CATEGORY),
    ("non_guaranteed_income_option", r"最早可於繳清此計劃之保費後的保單周年日開始提取.{0,60}?非保證入息按月或按年派發", "text",
     "high", lambda m: {"earliest_start": "policy_anniversary_after_premiums_fully_paid",
                        "frequency_options": ["monthly", "annual"], "guaranteed": False, "paid_from": "terminal_bonus"},
     CATEGORY),
    ("terminal_bonus_lock", r"一年後，可一次性選擇鎖定高達(\d+)%的終期紅利", "text", "high",
     lambda m: ({"max_locked": {"percent": int(m.group(1))}, "max_exercises": 1,
                 "available_after_years_from_issue": 1}, {"trigger": "specified_illness"}), CATEGORY),
    # ---------------------------------------------------------------- annuity
    ("annuity_type", r"(即期|延期)年金保險計劃", "text", "medium",
     lambda m: ({"value": "immediate" if m.group(1) == "即期" else "deferred"}, {}, "from the plan name wording"), CATEGORY),
    ("income_start", r"開始派發保證每月入息於第(\d+)個保單月結日起", "text", "high",
     lambda m: {"from_policy_monthiversary": int(m.group(1))}, CATEGORY),
    ("income_frequency", r"開始派發保證每月入息", "text", "high", lambda m: {"value": "monthly"}, CATEGORY),
    ("income_duration", r"入息期終身", "text", "high", lambda m: {"value": "lifetime"}, CATEGORY),
    ("income_guarantee", r"於受保人在世時終身支付保證每月入息。這份入息將保證不變", "text", "high",
     lambda m: {"guaranteed": True, "level": "fixed", "while": "insured_alive"}, CATEGORY),
    ("income_payout_options", r"您可選擇以現金方式提取，或將其積存在本公司賺取利息", "text", "high",
     lambda m: {"options": ["cash", "accumulate_with_interest"], "accumulation_rate_guaranteed": False}, CATEGORY),
    ("minimum_premium", r"保費要求最低：([\d,]+)(美元|港元)", "text", "high",
     lambda m: money(m.group(1), m.group(2)), GENERIC),
    ("maximum_premium", r"最高：本產品下按每名受保人計算([\d,]+)(美元|港元)", "text", "high",
     lambda m: ({**money(m.group(1), m.group(2)), "per": "insured"}, {}), GENERIC),
    ("terminal_bonus_lock",
     r"由第(\d+)個保單周年日起，您可在受保人確診以下任何指定疾病時，鎖定當時可用之終期紅利的最多(\d+)%.{0,40}?每份保單最多可行使(\d+)次",
     "text", "high", lambda m: ({"from_policy_anniversary": int(m.group(1)), "max_locked_per_diagnosis": {"percent": int(m.group(2))},
                                 "max_exercises": int(m.group(3))}, {"trigger": "specified_illness"}), CATEGORY),
    ("covered_condition_count", r"就(\d+)種指定危疾及精神疾病", "text", "high",
     lambda m: ({"count": int(m.group(1))}, {"applies_to": "specified_illness_bonus_lock"}), CATEGORY),
    ("long_term_care_annual_benefit",
     r"由第(\d+)個保單周年日起，如受保人於(\d+)歲前確診嚴重認知障礙（見註8）或柏金遜病（見註9），與您相伴保障將於最長連續(\d+)個保單年度支付額外年度賠償",
     "text", "high", lambda m: ({"from_policy_anniversary": int(m.group(1)), "diagnosed_before_age": int(m.group(2)),
                                 "max_policy_years": int(m.group(3)), "conditions": ["severe_cognitive_impairment", "parkinsons"]},
                                {"aspect": "eligibility"}), CATEGORY),
    ("long_term_care_annual_benefit", r"每位受保人於每個保單年度的所有保單下之相同或相似保障之最高限額為([\d,]+)(美元|港元)", "text",
     "high", lambda m: ({"maximum_per_policy_year": money(m.group(1), m.group(2)), "per": "insured_all_policies"},
                        {"aspect": "cap"}), CATEGORY),
    ("additional_death_benefit", r"每位受保人於所有保單下之相同或相似保障之最高限額為([\d,]+)(美元|港元)", "text", "high",
     lambda m: ({"maximum": money(m.group(1), m.group(2)), "per": "insured_all_policies"}, {"aspect": "cap"}), CATEGORY),
    # ---------------------------------------------------------------- VHIS / medical
    ("product_type", r"產品目的及性質償款住院保險產品", "text", "high",
     lambda m: {"value": "indemnity_hospital_insurance", "label_zh": "償款住院保險產品"}, CATEGORY),
    ("vhis_certification", r"由香港特別行政區醫務衞生局認可的自願醫保(靈活|標準)計劃", "text", "high",
     lambda m: {"certified": True, "plan_type": "flexi" if m.group(1) == "靈活" else "standard"}, CATEGORY),
    ("guaranteed_renewal", r"保障期為一年。於繳付保費後，在受保人在世期間保證每年續保", "text", "high",
     lambda m: {"guaranteed": True, "renewal_period_years": 1, "until": "insured_lifetime", "condition": "premium_paid"},
     CATEGORY),
    ("coverage_term", r"保障期為一年。於繳付保費後", "text", "high", lambda m: {"type": "one_year_renewable"}, CATEGORY),
    ("pre_existing_condition_cover", r"保單生效後的首(\d+)日：0%第(\d+)日起：100%", "text", "high",
     lambda m: ({"covered_percent_by_period": [{"days": f"1-{m.group(1)}", "percent": 0},
                                               {"from_day": int(m.group(2)), "percent": 100}]},
                {"condition_type": "unknown_pre_existing"}), CATEGORY),
    ("congenital_condition_cover", r"受保人年屆(\d+)歲後出現及確診的先天性疾病", "text", "high",
     lambda m: {"covered_if_manifested_after_age": int(m.group(1))}, CATEGORY),
    ("congenital_condition_cover", r"只要於保單發出前及於保單發出後首(\d+)日內，該病徵和症狀未獲發現，我們將為該先天性情況所引起的危疾提供保障",
     "text", "high", lambda m: {"covered_if_undetected_within_days_after_issue": int(m.group(1))}, CATEGORY),
    ("benefit_limit_reset", r"每張保單最多重置一次。重置後，您的年度保障限額及指定保障限額將於同一保單年度內加倍", "text", "high",
     lambda m: {"max_per_policy": 1, "effect": "annual_and_specified_limits_doubled_for_that_policy_year"}, CATEGORY),
    ("deductible_reduction_option", r"於((?:\d{2}、)+\d{2}或\d{2})歲時，一次性下調每年自付費而無需提供額外健康狀況證明", "text", "high",
     lambda m: {"at_insured_ages": [int(n) for n in re.findall(r"\d{2}", m.group(1))], "max_times": 1,
                "evidence_of_insurability_required": False}, CATEGORY),
    ("tax_deductible_premium", r"每年可作稅務扣減的保費上限為每名受保人([\d,]+)港元", "text", "high",
     lambda m: {"maximum_per_insured_per_year": money(m.group(1), "港元")}, CATEGORY),
    ("geographical_coverage", r"•智選和精選計劃：(亞洲，包括澳洲及新西蘭)（見註5）\*•優選計劃：(全球（美國除外）)\*", "text", "medium",
     lambda m: ({"by_plan": [{"plan_option": ["智選", "精選"], "region_zh": m.group(1)},
                             {"plan_option": ["優選"], "region_zh": m.group(2)}]},
                {"treatment": "non_emergency"}), PRODUCT),
    ("geographical_coverage", r"急症治療：全球", "text", "high", lambda m: ({"region_zh": "全球"}, {"treatment": "emergency"}),
     CATEGORY),
    ("geographical_coverage", r"受保癌症非傳統治療：全球", "text", "high",
     lambda m: ({"region_zh": "全球"}, {"benefit_item": "受保癌症非傳統治療"}), CATEGORY),
    ("coinsurance", r"\(([a-z])\)([一-鿿／]+?)(?:\(\d+\))*全數賠償(?:\(\d+\))*共同保險[︰:](\d+)%", "text", "high",
     lambda m: ({"percent": int(m.group(3))}, {"benefit_item": m.group(2)}), CATEGORY),
    ("waiting_period", r"受保妊娠期併發症必須於本保單生效日起計最少(\d+)個月後首次被確診", "text", "high",
     lambda m: ({"value": int(m.group(1)), "unit": "months"}, {"applies_to": "pregnancy_complications"}), CATEGORY),
    ("premium_discount", r"無索償年期連續(\d)至(\d)個保單年度連續(\d)個保單年度或以上(\d+)%(\d+)%", "text", "medium",
     lambda m: ({"tiers": [{"claim_free_policy_years": {"min": int(m.group(1)), "max": int(m.group(2))},
                            "discount": {"percent": int(m.group(4))}},
                           {"claim_free_policy_years": {"min": int(m.group(3))}, "discount": {"percent": int(m.group(5))}}]},
                {"discount_type": "no_claim"}, "table columns bound in order"), CATEGORY),
    # ---------------------------------------------------------------- critical illness
    ("product_type", r"產品目的及性質針對合資格的危疾提供一筆過賠償的危疾保障產品", "text", "high",
     lambda m: {"value": "critical_illness_lump_sum", "label_zh": "危疾保障產品"}, CATEGORY),
    ("covered_condition_count", r"涵蓋多達(\d+)種危疾(?:及|和)疾病", "text", "high",
     lambda m: ({"up_to": int(m.group(1))}, {}, "brochure says 多達 (up to); the count is not a guarantee of any one claim"),
     CATEGORY),
    ("covered_condition_count", r"•(\d+)種(嚴重危疾|早期危疾|兒童疾病)–", "text", "high",
     lambda m: ({"count": int(m.group(1))}, {"illness_stage": {"嚴重危疾": "major", "早期危疾": "early",
                                                               "兒童疾病": "juvenile"}[m.group(2)]}), CATEGORY),
    ("claim_benefit", r"嚴重危疾•基本計劃名義金額的(\d+)%（扣除任何已支付的危疾賠償–見註7）\(見註13\)•於首(\d+)個保單年度內，可獲相等於基本計劃名義金額的(\d+)%之額外賠償•只限一次賠償至(\d+)歲",
     "text", "high", lambda m: ({"percent_of_nominal": int(m.group(1)), "less": ["critical_illness_benefits_paid"],
                                 "additional": {"percent_of_nominal": int(m.group(3)), "within_first_policy_years": int(m.group(2))},
                                 "max_claims": 1, "cover_until_age": int(m.group(4))},
                                {"illness_stage": "major"}), CATEGORY),
    ("claim_benefit",
     r"(早期惡性腫瘤|早期甲狀腺癌|骨質疏鬆症連骨折|其他\d+種早期危疾|原位癌|因冠狀動脈疾病進行血管成形術及其他創傷性治療)•基本計劃名義金額的(\d+)%•"
     r"(只限一次賠償|只限兩次賠償（只適用於不同器官）|每項早期危疾只限一次賠償)(?:•[^•至]*?總賠償額終身上限\^為([\d,]+)港元／([\d,]+)美元)?至(\d+)歲",
     "text", "high", lambda m: ({"percent_of_nominal": int(m.group(2)),
                                 "max_claims": 2 if "兩次" in m.group(3) else 1,
                                 **({"different_organs_only": True} if "不同器官" in m.group(3) else {}),
                                 **({"lifetime_cap": {"options": [money(m.group(4), "港元"), money(m.group(5), "美元")]}}
                                    if m.group(4) else {}),
                                 "cover_until_age": int(m.group(6))},
                                {"illness_stage": "early", "condition_zh": m.group(1)}), CATEGORY),
    ("claim_benefit", r"•(ADHD|妥瑞症|自閉症)–基本計劃名義金額的(\d+)%\(終身上限\^為([\d,]+)港元／([\d,]+)美元\)", "text", "high",
     lambda m: ({"percent_of_nominal": int(m.group(2)),
                 "lifetime_cap": {"options": [money(m.group(3), "港元"), money(m.group(4), "美元")]}},
                {"illness_stage": "juvenile", "condition_zh": m.group(1)}), CATEGORY),
    ("claim_benefit", r"兒童疾病危疾賠償只適用於受保人達(\d+)歲前獲簽發之保單，並於(\d+)歲前證實患上兒童疾病", "text", "high",
     lambda m: ({"policy_issued_before_insured_age": int(m.group(1)), "diagnosed_before_age": int(m.group(2))},
                {"illness_stage": "juvenile", "aspect": "eligibility"}), CATEGORY),
    ("aggregate_claim_limit", r"(兒童疾病危疾賠償|早期危疾賠償)–總賠償額最高為基本計劃名義金額的(\d+)%", "text", "high",
     lambda m: ({"maximum": {"percent": int(m.group(2)), "of": "nominal_amount"}},
                {"illness_stage": "juvenile" if m.group(1).startswith("兒童") else "early"}), CATEGORY),
    ("aggregate_claim_limit", r"早期危疾、兒童疾病及級別一深切治療保障之總賠償額不可超過基本計劃名義金額的(\d+)%", "text", "high",
     lambda m: ({"maximum": {"percent": int(m.group(1)), "of": "nominal_amount"}},
                {"applies_to": ["early", "juvenile", "icu_level_1"]}), CATEGORY),
    ("icu_benefit", r"級別(一|二)深切治療保障–入住深切治療病房連續(\d+)天或以上(，連同侵入性維生支持及複雜手術)?", "text", "high",
     lambda m: ({"min_consecutive_icu_days": int(m.group(2)),
                 **({"also_requires": ["invasive_life_support", "complex_surgery"]} if m.group(3) else {})},
                {"icu_level": cn_number(m.group(1))}, "benefit percentage for each level is shown only in a graphic"),
     CATEGORY),
    ("premium_waiver", r"當我們已作嚴重危疾賠償或級別二深切治療保障賠償後，將會豁免基本計劃的所有未來保費", "text", "high",
     lambda m: ({"waives": "all_future_basic_plan_premiums"}, {"trigger": "major_ci_or_icu_level_2_claim"}), CATEGORY),
    ("premium_waiver", r"在(\d+)[歳歲]或以前不幸離世，而您的孩子是受保人，我們會一直豁免基本計劃的所有未來保費，直至您的孩子年屆(\d+)[歳歲]",
     "text", "high", lambda m: ({"waives": "all_future_basic_plan_premiums", "until_insured_age": int(m.group(2))},
                                {"trigger": "policyholder_death", "policyholder_age_at_death_max": int(m.group(1))}), CATEGORY),
    ("premium_waiver", r"您須在簽發保單時年屆(\d+)[歳歲]或以下", "text", "high",
     lambda m: ({"policyholder_max_age_at_issue": int(m.group(1))},
                {"trigger": "policyholder_death", "aspect": "eligibility"}), CATEGORY),
    ("multiple_claims", r"受保人可繼續享有以下持續守護保障，每次為名義金額的(\d+)%，直至受保人(\d+)歲", "text", "high",
     lambda m: ({"percent_of_nominal_each": int(m.group(1)), "until_insured_age": int(m.group(2)),
                 "after": "first_major_ci_or_icu_level_2_claim"}, {"aspect": "per_claim"}), CATEGORY),
    ("multiple_claims", r"•(\d)次癌症索償•(\d)次心臟病或中風索償", "text", "high",
     lambda m: ({"additional_claims": [{"claim_type": "cancer", "count": int(m.group(1))},
                                       {"claim_type": "heart_attack_or_stroke", "count": int(m.group(2))}]},
                {"aspect": "claim_counts"}), CATEGORY),
    ("multiple_claims", r"保障高達名義金額的(\d+)%癌症保障", "text", "medium",
     lambda m: ({"total_up_to": {"percent": int(m.group(1)), "of": "nominal_amount"}}, {"aspect": "total"},
                "summary graphic; 高達 (up to)"), CATEGORY),
    ("multiple_claims", r"相隔最少一年；及•若兩次同為癌症索償，則與前一次就癌症索償之診斷日期相隔最少三年", "text", "high",
     lambda m: ({"min_interval_years": {"default": 1, "cancer_after_cancer": 3}}, {"aspect": "claim_spacing"}), CATEGORY),
    ("survival_period", r"受保人必須由嚴重危疾之診斷日期起計存活最少(\d+)日", "text", "high",
     lambda m: ({"value": int(m.group(1)), "unit": "days"}, {"applies_to": "multiple_claims"}), CATEGORY),
    ("terminal_cancer_treatment_benefit", r"上限為名義金額的(\d+)%", "text", "high",
     lambda m: ({"maximum": {"percent": int(m.group(1)), "of": "nominal_amount"}}, {"aspect": "total"}), CATEGORY),
    ("terminal_cancer_treatment_benefit", r"就同一天接受的任何境外非手術癌症治療支付名義金額之(\d+)%；ii\.就接受以下任何一項支付名義金額之(\d+)%", "text",
     "high", lambda m: ({"overseas_non_surgical_per_day": {"percent": int(m.group(1)), "of": "nominal_amount"},
                         "surgery_off_label_or_clinical_trial": {"percent": int(m.group(2)), "of": "nominal_amount",
                                                                  "less": ["overseas_non_surgical_benefit_paid"]}},
                        {"aspect": "per_treatment"}), CATEGORY),
    ("claim_conditions", r"對於在中國內地確診的嚴重危疾、早期危疾及兒童疾病，我們只會接納由我們發佈之中國內地指定醫院名單內的醫院之專科醫生所作的診斷",
     "text", "high", lambda m: ({"mainland_china_diagnosis": "designated_hospital_list_only"},
                                {"aspect": "diagnosis_location"}), CATEGORY),
)


def apply_category_rules(doc):
    facts = []
    for field, pattern, source, confidence, build, scope in RULES:
        for page, match, kind in doc.search(pattern, source):
            built = build(match)
            value, conditions, notes = (built, {}, None) if not isinstance(built, tuple) else (
                built[0], built[1], built[2] if len(built) > 2 else None)
            item = doc.make(field, value, page, match, kind, confidence, conditions, notes)
            item["rule_scope"] = scope
            facts.append(item)
    return facts


# ---------------------------------------------------------------------------------------------------
# Structured rules


def _tag(items, scope):
    for item in items:
        item["rule_scope"] = scope
    return items


_TERM_TOKEN = re.compile(r"整付保費|\d{1,2}年")
_AGE_TOKEN = re.compile(r"(\d{1,3})(日|歲)?(?:至|-|–)(\d{1,3})歲?")


def term_age_rows(doc):
    """Two adjacent labelled rows: '保費繳付期 10年 20年 25年' / '投保年齡 15日至65歲 15日至65歲 15日至60歲'.

    Uses the line text (not the compact form, which would merge '0-80 0-80' into '0-800-80'). Ages are bound
    to terms by order only when the counts match. A single column produces an unconditional entry age.
    """
    facts = []
    for page in doc.pages:
        lines = page.text.splitlines()
        for index, line in enumerate(lines):
            stripped = line.strip()
            if not stripped.startswith("保費繳付期"):
                continue
            terms = _TERM_TOKEN.findall(stripped)
            if not terms or len(terms) != len(stripped.replace("保費繳付期", "").replace("vv", "").split()):
                continue
            for age_line in lines[index + 1:index + 3]:
                if not age_line.strip().startswith("投保年齡"):
                    continue
                cells = list(_AGE_TOKEN.finditer(age_line))
                evidence = compact(age_line)
                match = re.search(re.escape(evidence), compact(page.text))
                if len(cells) != len(terms) or match is None:
                    continue
                for term, cell in zip(terms, cells):
                    unit = {"日": "days", "歲": "years", None: "years"}[cell.group(2)]
                    value = {"min": {"value": int(cell.group(1)), "unit": unit},
                             "max": {"value": int(cell.group(3)), "unit": "years"}}
                    notes = None if "歲" in age_line else "age unit not printed in the table; read as years"
                    code = "single" if term == "整付保費" else f"{int(term[:-1])}_years"
                    conditions = {"premium_payment_term": code} if len(terms) > 1 else {}
                    facts.append(doc.make("entry_age", value, page, match, "text",
                                          "high" if notes is None else "medium", conditions, notes))
                header = re.search(re.escape(compact(stripped)), compact(page.text))
                if header and len(terms) > 1:
                    facts.append(doc.make("premium_payment_term",
                                          {"options": ["single" if t == "整付保費" else f"{int(t[:-1])}_years" for t in terms]},
                                          page, header, "text", "high"))
    return _tag(facts, GENERIC)


_PLAN_BULLET = re.compile(r"•([一-鿿]{2,4})計劃：")


def plan_labelled_limits(doc):
    """'每年保障限額•智選計劃：每保單年度5,000,000港元•精選計劃：…' → one fact per plan option."""
    facts = []
    specs = (
        ("annual_benefit_limit", r"每年保障限額((?:•[一-鿿]{2,4}計劃：每保單年度[\d,]+(?:港元|美元))+)",
         r"•([一-鿿]{2,4})計劃：每保單年度([\d,]+)(港元|美元)", lambda g: {**money(g[1], g[2]), "per": "policy_year"}),
        ("lifetime_benefit_limit", r"終身保障限額((?:•[一-鿿]{2,4}計劃：[\d,]+(?:港元|美元))+)",
         r"•([一-鿿]{2,4})計劃：([\d,]+)(港元|美元)", lambda g: {**money(g[1], g[2]), "per": "lifetime"}),
        ("deductible_options", r"((?:•[一-鿿]{2,4}計劃：(?:[\d,]+港元[／╱]?)+)+)每年自付費選項\(每保單年度\)",
         r"•([一-鿿]{2,4})計劃：((?:[\d,]+港元[／╱]?)+)",
         lambda g: {"options": [money(a, "港元") for a in re.findall(r"([\d,]+)港元", g[1])], "per": "policy_year"}),
    )
    for field, block, item, build in specs:
        for page, match, kind in doc.search(block, "text"):
            for plan in re.finditer(item, match.group(1)):
                evidence = plan.group(0)[:160]
                facts.append(doc.make(field, build(plan.groups()), page, match, kind, "high",
                                      {"plan_option": plan.group(1)}, evidence=evidence))
            options = [p.group(1) for p in _PLAN_BULLET.finditer(match.group(1))]
            if field == "annual_benefit_limit" and options:
                facts.append(doc.make("plan_options", {"options_zh": options}, page, match, kind, "high"))
    return _tag(facts, CATEGORY)


_WARD = r"(普通房|半私家房|標準私家房)"


def ward_level_table(doc):
    """'計劃級別地域範圍指定病房級別 智選計劃 於香港、澳洲及新西蘭 普通房 …' → ward level per plan and region."""
    facts = []
    for page, match, kind in doc.search(r"計劃級別地域範圍指定病房級別(.{20,400}?)(?:\*\d|$)", "text"):
        body = match.group(1)
        for plan in re.finditer(r"([一-鿿]{2})計劃(.+?)(?=[一-鿿]{2}計劃|$)", body):
            for pair in re.finditer(r"((?:於|全球)[^普半標*]{1,40}?)" + _WARD, plan.group(2)):
                # Contiguous slice from the plan name to this region/ward pair, so the reviewer sees both.
                evidence = plan.group(0)[:plan.start(2) - plan.start(0) + pair.end()]
                if len(evidence) > 160:
                    evidence = pair.group(0)
                facts.append(doc.make("ward_level", {"ward_zh": pair.group(2)}, page, match, kind, "medium",
                                      {"plan_option": plan.group(1), "region_zh": pair.group(1)},
                                      "table read in order: plan, then region and ward pairs", evidence=evidence))
    return _tag(facts, CATEGORY)


_CELL = r"(?:不適用|每(?:連續\d+小時|日|次|保單年度|次指定癌症手術|次在生器官捐贈者手術)?[\d,]+港元)"


def plan_column_rows(doc):
    """Benefit schedule rows under '計劃級別智選計劃精選計劃優選計劃'. Bound by order only when each plan column
    has its own cell; rows with fewer cells than plans (merged cells) are reported as gaps."""
    facts, gaps = [], []
    for page in doc.pages:
        text = compact(page.text)
        header = re.search(r"計劃級別((?:[一-鿿]{2}計劃){2,})", text)
        if not header:
            continue
        plans = re.findall(r"([一-鿿]{2})計劃", header.group(1))
        # '(i)–(xv)的每年保障限額' is a range heading, not schedule row (xv)
        row = rf"(?<![–\-~至])\(([ivx]+)\)(?!的)([一-鿿／]+?)(?:\(\d+\))*(?:\(只適用於[一-鿿和]+\))?((?:{_CELL}){{2,}})"
        for page_, match, kind in doc.search(row, "text"):
            if page_.number != page.number:
                continue
            cells = re.findall(_CELL, match.group(3))
            item = match.group(2)
            if len(cells) != len(plans):
                gaps.append((item, len(cells), len(plans), page.number))
                continue
            for plan, cell in zip(plans, cells):
                amount = re.search(r"([\d,]+)港元", cell)
                value = {"not_applicable": True} if cell == "不適用" else {
                    **money(amount.group(1), "港元"), "per_zh": cell[:cell.find(amount.group(1))]}
                facts.append(doc.make("benefit_item_limit", value, page, match, kind, "medium",
                                      {"plan_option": plan, "benefit_item": item},
                                      "schedule row bound to plan columns in order"))
    merged = {}
    for item, cells, plans, page_number in gaps:
        merged.setdefault((item, cells, plans), set()).add(page_number)
    messages = [f"benefit item {item!r} has {cells} values for {plans} plans (merged cells; pages {sorted(pages)}); "
                "plan binding not extracted" for (item, cells, plans), pages in sorted(merged.items())]
    return _tag(facts, CATEGORY), messages


def single_value_rows(doc):
    """'(iii)恩恤身故賠償80,000港元(iv)…' under a plan-column header: one amount for every plan."""
    facts = []
    for page, match, kind in doc.search(r"\(([ivx]+)\)([一-鿿]{2,12}?)(?:\(\d+\))*(\d[\d,]*)港元(?=\(|保障表|$)", "text"):
        if not re.search(r"計劃級別(?:[一-鿿]{2}計劃){2,}", compact(page.text)):
            continue
        facts.append(doc.make("benefit_item_limit", money(match.group(3), "港元"), page, match, kind, "medium",
                              {"benefit_item": match.group(2)}, "one value printed across all plan columns"))
    return _tag(facts, CATEGORY)


def full_cover_items(doc):
    """'(a)病房及膳食全數賠償(15)': no item sub-limit (subject to deductible and annual / lifetime limits)."""
    facts = []
    for page, match, kind in doc.search(r"\(([a-l])\)([一-鿿／]+?)(?:\(\d+\))*(?:不論手術類別)?全數賠償", "text"):
        facts.append(doc.make("benefit_item_limit", {"full_cover": True, "item_sub_limit": None}, page, match, kind,
                              "medium", {"benefit_item": match.group(2)},
                              "全數賠償 = no item sub-limit; still subject to deductible, annual and lifetime limits"))
    return _tag(facts, CATEGORY)


def plan_conditional_percentages(doc):
    """Annuity plan summary: two plan columns ('（盛享）', '（易選）') with one percentage each per benefit row."""
    facts = []
    for page in doc.pages:
        text = compact(page.text)
        header = re.search(r"計劃概覽((?:[一-鿿]+?計劃（[一-鿿]{2}）){2})產品目標及性質", text)
        if not header:
            continue
        plans = re.findall(r"計劃（([一-鿿]{2})）", header.group(1))
        specs = (
            ("long_term_care_annual_benefit",
             r"與您相伴保障我們將支付最長連續(\d+)個保單年度的年度賠償，金額相等於（見註10）：到期及已繳整付保費之([\d.]+)%（見註6）任何保單內之欠款（見註13）"
             r"我們將支付最長連續\d+個保單年度的年度賠償，金額相等於（見註10）：到期及已繳整付保費之([\d.]+)%",
             lambda m, i: {"annual": {"percent": _pct(m.group(2 + i)), "of": "single_premium_paid"},
                           "max_policy_years": int(m.group(1)), "less": ["indebtedness"]}),
            ("additional_death_benefit",
             r"愛及時保障我們將支付以下金額給指定受益人（見註11）：到期及已繳整付保費之(\d+)%（見註6）任何保單內之欠款（見註13）"
             r"我們將支付以下金額給指定受益人（見註11）：應付並已繳整付保費之(\d+)%",
             lambda m, i: {"lump_sum": {"percent": _pct(m.group(1 + i)), "of": "single_premium_paid"},
                           "less": ["indebtedness"]}),
        )
        for field, pattern, build in specs:
            for page_, match, kind in doc.search(pattern, "text"):
                if page_.number != page.number:
                    continue
                for index, plan in enumerate(plans):
                    facts.append(doc.make(field, build(match, index), page, match, kind, "medium", {"plan_option": plan},
                                          "plan columns bound in header order; '任何保單內之欠款' read as deducted "
                                          "(the minus sign is not in the text layer)"))
        facts.append(doc.make("plan_options", {"options_zh": plans}, page,
                              re.search(re.escape(header.group(0)[:60]), text), "text", "high"))
    return _tag(facts, LAYOUT)


def minimum_premium_matrix(doc):
    """Minimum premium by payment frequency × premium term × currency (savings plan summary)."""
    facts = []
    for page in doc.pages:
        text = compact(page.text)
        header = re.search(r"保費繳付期(?:vv)?((?:整付保費|\d{1,2}年)+)投保年齡", text)
        block = re.search(r"最低保費要求(.+?)(?:身心|身故|貨幣轉換|$)", text)
        if not header or not block:
            continue
        labels = _TERM_TOKEN.findall(header.group(1))
        terms = ["single" if t == "整付保費" else f"{int(t[:-1])}_years" for t in labels]
        regular = [t for t in terms if t != "single"]
        modes = {term: [] for term in terms}  # payment modes each term column carries, in row order
        single_cell = None
        for frequency in re.finditer(rf"(每年|每半年|每季|每月)((?:{_MONEY_LIST}(?:（整付保費）)?)+)", block.group(1)):
            groups = re.findall(rf"({_MONEY_LIST})(（整付保費）)?", frequency.group(2))
            singles = [g for g in groups if g[1]]
            others = [g for g in groups if not g[1]]
            if len(others) != len(regular) or len(singles) > 1:
                continue
            code = {"每年": "annual", "每半年": "semi_annual", "每季": "quarterly", "每月": "monthly"}[frequency.group(1)]
            evidence = frequency.group(0)[:160]
            for term in regular:
                modes[term].append((code, frequency.group(1)))
            if singles:
                single_cell = singles[0][0] + singles[0][1]
            for term, group in [("single", g) for g in singles] + list(zip(regular, others)):
                # a single premium is paid once: the row it is printed in is not a payment frequency
                conditions = {"premium_payment_term": term} if term == "single" else {
                    "premium_payment_term": term, "payment_frequency": code}
                note = ("matrix bound in column order (single premium marked （整付保費）"
                        + (f"; printed in the {frequency.group(1)} row, frequency not applicable)" if term == "single"
                           else ")"))
                facts.append(doc.make("minimum_premium", {"options": money_list(group[0])}, page, frequency, "text",
                                      "medium", conditions, note, evidence=evidence))
        # The same row as payment modes per term column (#76): the sub-row labels a column has amounts for. The
        # single-premium column is one merged cell marked （整付保費）: paid once, not in any of the sub-rows.
        # Evidence must be verbatim page text: the row header with its first sub-row, or the merged cell itself.
        head = re.search(r"保費繳付方式最低保費要求(?:每年|每半年|每季|每月)", text)
        for term, label in zip(terms, labels):
            if term == "single":
                if single_cell is None:
                    continue
                value, evidence = {"options": ["single"]}, single_cell
            else:
                if not modes[term] or head is None:
                    continue
                value, evidence = {"options": [code for code, _ in modes[term]]}, head.group(0)
            facts.append(doc.make("premium_frequency", value, page, block, "text", "medium", {"premium_payment_term": term},
                                  f"計劃概覽 row 保費繳付方式 (header 最低保費要求), column {label}: sub-rows "
                                  + ("（整付保費） merged cell" if term == "single" else "／".join(w for _, w in modes[term])),
                                  evidence=evidence))
    return _tag(facts, LAYOUT)


_EXCLUSION = re.compile(r"下列情況下將不符合([一-鿿]{2,10})資格[:：](.{10,900}?)(?=下列情況下|若受保人直接或間接|以上只概括|$)")
_ROMAN = re.compile(r"(?:^|(?<=[；;。，:：或]))(?:i{1,3}|iv|vi{0,3}|ix|x)\.")


def benefit_exclusions(doc):
    facts = []
    for page, match, kind in doc.search(_EXCLUSION.pattern, "text"):
        items = [item.strip("；;，,。 ") for item in _ROMAN.split(match.group(2)) if item.strip("；;，,。 ")]
        items = [re.sub(r"(；|;)?或$", "", item).strip("；;。") for item in items]
        if len(items) < 2:
            continue
        heading = f"下列情況下將不符合{match.group(1)}資格"
        facts.append(doc.make("key_exclusions", {"items_zh": items, "count": len(items)}, page, match, kind, "medium",
                              {"applies_to": match.group(1)}, "list items are the PDF wording", evidence=heading))
    return _tag(facts, GENERIC)


_AUTHORITY = r"本產品(小冊子|單張|手冊)只提供(?:本|該)產品之一般資料，並不構成保單的一部分，及並未載有保單的所有條款"
_SUMMARY_ONLY = r"以上只概括有關(?:保單利益不獲支付|不獲支付或調整保單保障)的情況"


def document_authority(doc):
    """Document-level metadata, not a product fact: does the brochure say the policy provisions govern?

    The facts are brochure summaries; when this disclaimer is present every contract term (benefit formulas,
    exclusions, waiting periods) must be confirmed against the policy provisions before it is relied on."""
    found = next(iter(doc.search(_AUTHORITY, "text")), None)
    summaries = sorted({page.number for page, _match, _kind in doc.search(_SUMMARY_ONLY, "text")})
    references = sorted({page.number for page, _match, _kind in doc.search(r"參閱(?:有關[一-鿿]+的)?保單條款", "text")})
    if found is None:
        return {"brochure_is_contract": None, "governing_document": "unknown", "evidence": None, "page": None,
                "exclusions_summarised_on_pages": summaries, "policy_provision_references_on_pages": references}
    page, match, _kind = found
    return {"brochure_is_contract": False, "governing_document": "policy_provisions",
            "document_kind_zh": match.group(1), "evidence": match.group(0), "page": page.number,
            "exclusions_summarised_on_pages": summaries, "policy_provision_references_on_pages": references}


def extract_category(doc):
    """(candidates, warnings). Gaps the rules know they could not bind are returned as warnings."""
    candidates, warnings = [], []
    try:
        candidates += apply_category_rules(doc)
    except Exception as error:  # noqa: BLE001
        warnings.append(f"category rules failed: {type(error).__name__}: {error}")
    for rule in (term_age_rows, plan_labelled_limits, ward_level_table, single_value_rows, full_cover_items,
                 plan_conditional_percentages,
                 minimum_premium_matrix, benefit_exclusions):
        try:
            candidates += rule(doc)
        except Exception as error:  # noqa: BLE001
            warnings.append(f"{rule.__name__} failed: {type(error).__name__}: {error}")
    try:
        rows, gaps = plan_column_rows(doc)
        candidates += rows
        warnings += [f"gap: {gap}" for gap in gaps]
    except Exception as error:  # noqa: BLE001
        warnings.append(f"plan_column_rows failed: {type(error).__name__}: {error}")
    return candidates, warnings
