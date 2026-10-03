# Product Facts 結構分析（原型，#28／#30）

本文件根據三份宏利香港產品冊子（ManuTerm／精選定期壽險 `MKTPP41C (02/2026)`、ManuPremier Protector／優越終身保 `MKTPP150C (02/2026)`、Universal Life／萬用壽險 `MKTPP63C (02/2026)`）的抽取結果，為日後設計 Product Facts schema 提供依據。**本文件不實作任何 schema。** 所有事實仍是 `needs_review`。

## 方法與限制

- 工具：`python -m scripts.product_ingestion.facts.extract [--cns1-cid-map <路徑>]`，輸出 `data/staging/product-facts/<slug>.json` 及 `summary.json`（已 gitignore）。
- 每項事實有欄位、正規化數值、條件（conditions）、來源（檔名、頁碼、章節）、證據、抽取方法、信心度。**證據必須與該頁 PDF 文字逐字相符（忽略空白），否則該事實會被拒絕**；AI 提議亦受同一檢查。
- 全部事實由確定性規則抽取；**沒有呼叫任何 AI**。AI 正規化只有介面、prompt 及離線 fixture（`facts/semantic.py`），實際呼叫需另行批准。
- ManuTerm 的計劃一覽表及部分標題使用沒有 ToUnicode 的 Adobe-CNS1 字型，pypdf 只得到 CID。原型可用本機的 cidToUnicode 表（不在 repo 內）逐字型解碼；解碼文字有字序錯亂（例：「產性品質」），相關事實信心度最高為 medium，表格數值為 low。
- **第 1–8 節是 #28 三款壽險產品的分析；#30 的跨類別分析（7 款產品）在文末。** 規則以這些冊子寫成，對其他文件的覆蓋率未經證實。 未抽取的欄位代表「未找到」，不代表產品沒有該特點。
- 只處理產品冊子。保單條款才是權威文件；冊子內容須以條款核對。
- **刻意不抽取說明例子**：例如 ManuPremier「Matt」個案（假設非吸煙者、保費 4,233 美元）及萬用壽險保單貸款例子（500,000 美元）。這些是假設性數字，不是產品條款；若當作事實，會錯誤地顯示 ManuPremier 與吸煙狀況有關。

| 產品 | 事實數 | high / medium / low | 涵蓋類別 |
| --- | --- | --- | --- |
| manuterm | 26 | 14 / 7 / 5 | identity, eligibility, coverage, premium, savings_value, risks_conditions |
| manupremier-protector | 47 | 43 / 3 / 1 | 以上 + special_features |
| universal-life | 54 | 50 / 4 / 0 | 以上 + fees, special_features |

## 1. 三款產品都有的欄位

`product_nature`、`savings_component`、`whole_life_or_term`、`coverage_term`、`entry_age`、`issue_region`、`minimum_nominal_amount`、`policy_currency`、`premium_payment_term`、`grace_period`、`suicide_clause_period`、`cooling_off_period`、`termination_conditions`、`key_exclusions`、`credit_risk`、`currency_risk`、`inflation_risk`。

欄位名稱相同，**數值形態卻不同**：

| 欄位 | ManuTerm | ManuPremier | Universal Life |
| --- | --- | --- | --- |
| coverage_term | 至 75 歲 | 終身 | 終身（年屆 100 歲後仍保障） |
| premium_payment_term | 至 75 歲（表）／10 或 20 年（內文，見歧義 1） | 整付、5、10、20、25 年 | 彈性保費 |
| entry_age | 依水平保費期 | 依投保地區 × 繳費期，最低 15 日 | 單一範圍 20–70 歲，最接近生日 |
| minimum_nominal_amount | 320,000 港元／40,000 美元（基本計劃）；附加保障取較低者 | 20,000 美元 | 現時 500,000 美元，可不時更改 |
| policy_currency | 港元或美元 | 美元 | 美元（可用港元／澳門幣付款） |
| grace_period | 31 天 | 31 天（不適用整付） | 61 天，由欠繳保費日起計 |
| suicide_clause_period | 1 年（簽發日） | 1 年（簽發日）；名義金額增加部分另計 1 年 | 2 年（簽發日或復效日） |

## 2. 兩款產品共有的欄位

| 欄位 | 產品 |
| --- | --- |
| `death_benefit`、`policy_loan`、`withdrawals`、`liquidity_risk`、`early_surrender_risk`、`target_asset_mix` | ManuPremier、Universal Life（有儲蓄成分） |
| `guaranteed_cash_value` | ManuTerm（明確寫「沒有現金價值」）、ManuPremier（有） |
| `premium_guarantee` | ManuTerm（首個水平保費期內不變）、ManuPremier（簽發時保費率獲保證） |

## 3. 個別產品獨有的欄位

- **ManuTerm（定期壽險）**：`level_premium_period`（10／20 年）、`premium_adjustment`（其後每 10 年調整）、`conversion_options`（65 歲前轉終身計劃，無須健康證明）、`minimum_annual_premium`。
- **ManuPremier（分紅終身壽險）**：`participating`、`non_guaranteed_bonus`（終期紅利）、`terminal_bonus_lock`（第 15 個保單周年日起，累計最多 50%）、`inflation_protection_option`（每年 +10%，最多 10 年，只限 10／20／25 年繳及 59 歲以下標準保單）、`automatic_premium_loan`、`death_benefit_payment_options`、`premium_frequency`、`policy_reverse_mortgage_eligibility`（只限香港簽發）。
- **Universal Life（萬用壽險）**：`product_type`／`universal_life_indicator`、`age_basis`、`risk_classes`（6 類）、`smoker_relevance`、`gender_relevance`、`guaranteed_crediting_rate`（每年 2.00%）、`crediting_rate_review`、`death_benefit_options`（固定／遞增及轉換規則）、`nominal_amount_changes`、`flexible_premium`、`payment_currencies`、`maximum_premium`，以及費用類 `premium_charge`（6.0%）、`insurance_charge`、`nominal_amount_charge`、`surrender_charge`（首 15 年）、`net_loan_cost`（≤1.25%），和 `early_lapse_protection`（首 5 年）、`change_of_insured`、`coverage_beyond_age_100`。

## 4. 需要條件（conditions）的欄位

| 欄位 | 條件維度 | 例子 |
| --- | --- | --- |
| entry_age | `issue_region` × `premium_payment_term` | ManuPremier：香港 25 年繳 15 日–65 歲；澳門 25 年繳 15 日–50 歲（10 個組合） |
| entry_age | `level_premium_period_years` | ManuTerm：10 年 16–65 歲；20 年 16–55 歲 |
| minimum_nominal_amount／minimum_annual_premium | `plan_role`（基本計劃／附加保障） | ManuTerm 附加保障取「基本計劃名義金額或 320,000 港元／40,000 美元的較低者」；最低年度保費附加保障「不適用」 |
| death_benefit | `death_benefit_option` | 萬用壽險：固定＝名義金額與戶口價值較高者；遞增＝名義金額加戶口價值；兩者均扣保單貸款 |
| withdrawals | `after_policy_year`、`death_benefit_option` | 萬用壽險：第七個保單年度後，固定身故賠償選擇下，每年不多於保證利息帳戶 5% 豁免退保費用 |
| inflation_protection_option | `premium_payment_term`；另有資格條件 | 只限 10／20／25 年繳；受保人 59 歲以下標準保單 |
| suicide_clause_period | `applies_to` | ManuPremier 名義金額增加部分另由生效日起計 1 年 |
| policy_reverse_mortgage_eligibility | `issue_region` | 只限香港簽發 |
| automatic_premium_loan | `premium_payment_term_not` | 不適用於整付保費 |

**不可把條件化的數值壓成一個範圍。** 例如 ManuPremier 的投保年齡若壓成「15 日–75 歲」，澳門 25 年繳的客人（上限 50 歲）便會被錯誤判為合資格。最低年齡亦有不同單位（15 日 vs 16 歲），需要「數值＋單位」。

條件維度目前只有少數幾個：`issue_region`、`premium_payment_term`、`level_premium_period_years`、`plan_role`、`death_benefit_option`、`applies_to`、`aspect`。日後應把它們定為受控詞彙。

## 5. 難以正規化的欄位

- **death_benefit 組成**（ManuPremier 計劃概覽）：「100%名義金額／任何終期紅利／任何已鎖定終期紅利連利息／任何欠款」之間的加減符號不在 PDF 文字層，無法得知哪項是扣減，只能存組成文字，交人手核對。
- **termination_conditions**：每款產品有 3–10 項自由文字條件，只能存原文清單。
- **費用公式**：萬用壽險的按比例退保費用公式在冊子中以圖片呈現，名義金額費用及保險費用率只列出決定因素，沒有數值。
- **非保證或「現時」數值**：現時派息率、貸款息率「以我們不時公佈為準」；最低名義金額「現時為」500,000 美元並可更改。
- **保費繳付至 90 歲的警示**（ManuPremier 註腳）、早期保單失效保障的累積保費測試等規則性描述。
- **語義相同、寫法不同**：萬用壽險提取款項寫作「由第二個保單年度起」及「首個保單周年日後」；原型把兩者正規化為 `available_from_policy_year: 2`，並在 notes 保留原文寫法。

## 6. 建議的未來關聯模型（只作建議，未實作）

```text
product_versions ─┬─ product_documents
                  └─ product_facts                  每項已抽取事實一行（原始、可追溯）
                       id, product_version_id, product_document_id,
                       field, category, value jsonb, conditions jsonb,
                       source_page, source_section, evidence,
                       extraction_method, confidence,
                       review_status, reviewed_by, reviewed_at, supersedes_fact_id
                          │（人工核准後才衍生）
                          ├─ product_eligibility_rules   issue_region, premium_payment_term,
                          │                               min_age_value, min_age_unit, max_age_years,
                          │                               age_basis, source_fact_id
                          ├─ product_premium_options     premium_payment_term, frequency, currency, source_fact_id
                          └─ product_coverage_terms      coverage_type (term/whole_of_life), to_age, source_fact_id
```

- `product_facts` 是單一真相來源：保留原文證據、頁碼及核對狀態，任何衍生表都必須以 `source_fact_id` 指回它。
- 只有推薦引擎需要做硬性篩選的欄位才需要型別化的表（投保年齡、地區、繳費期、貨幣、保障期）。這些表只可由 `review_status = verified` 的事實產生。
- `conditions` 的鍵應成為受控詞彙，以便衍生表把它們變成欄位。
- 版本：新文件版本產生新的事實集；舊事實以 `supersedes_fact_id` 保留，不覆寫。

## 7. 適合以 JSONB 存放的欄位

`death_benefit`（組成、選擇及公式）、`termination_conditions`（文字清單）、`withdrawals` 及 `policy_loan` 細則、`flexible_premium`、`inflation_protection_option`、`terminal_bonus_lock`、`early_lapse_protection`、`target_asset_mix`、`risk_classes`、`nominal_amount_changes`、`death_benefit_options`、萬用壽險各項費用。這些欄位結構因產品而異，現階段不宜拆成固定欄位。

## 8. 未經人工覆核不可供推薦引擎使用的欄位

- **全部欄位**在 `review_status` 成為 verified 前都不可使用（現時全部為 `needs_review`）。
- 特別高風險的欄位如下：
  - **投保年齡、投保地區、繳費期**：屬硬性資格條件，任何一格錯配都會導致錯誤的合資格判斷。
  - **ManuTerm 計劃一覽表的所有數值**：由 CID 解碼而來，有字序錯亂；欄位歸屬（基本計劃或附加保障）是按次序推斷的。
  - **所有 low／medium 信心度的事實**，以及任何 `extraction_method = ai` 的事實。
  - **非保證或可變數值**：終期紅利、現時派息率、可更改的最低名義金額、目標資產組合。這些都不是回報承諾，不可用作回報比較或排序。
  - **最低年度保費、最高保費**：屬價格類資料。按專案規則，保費只可來自正式報價，不可用作估算。
  - **death_benefit 組成**：運算符號不明。
  - **說明例子中的任何數字**：原型已刻意不抽取。

## 發現的歧義

1. **ManuTerm「保費繳付期」**：第 2 頁寫「選擇 10 年或 20 年的保費繳付期」，第 3 頁計劃表的保費繳付期卻是「至 75 歲」，10／20 年實為「首個水平保費期」。原型保留兩個值並標示衝突。
2. **ManuTerm 計劃表**：同一行數值出現兩次（基本計劃及附加保障兩欄），欄位歸屬按次序推斷。
3. **年齡基準**：只有萬用壽險寫明「最接近生日之年齡」；ManuTerm 及 ManuPremier 沒有寫明，原型不作假設。
4. **ManuPremier 身故賠償**：加減符號遺失（見第 5 節）。
5. **萬用壽險英文名稱**只在圖片封面，PDF 文字無法核對（#25 已記錄）。
6. 三款產品的寬限期（31／61 天）及自殺條款（1／2 年，萬用壽險包括復效日）計算起點不同，不能共用一個沒有條件的數值。

---

# 跨類別分析（#30）

在 #29 加入 4 份不同類別的冊子後，用同一個原型抽取全部 7 款產品，以檢驗事實模型能否表達醫保、危疾、儲蓄及年金產品。**仍然不設計 schema，不寫入 Supabase，不呼叫 AI。**

新增產品：

- 宏利晉悅自願醫保靈活計劃：`MKTPP135C_HK (12/2025)`，vhis
- 活耀人生危疾保 PRO：`MKTPP170C (07/2026)`，critical_illness
- 宏摯家傳承保險計劃：`MKTPP204C_HK (08/2026)`，savings
- 宏瑞終身即期年金保險計劃：`MKTPP206C (04/2026)`，retirement

產品分組來自 manifest 的 `subcategory`。

## A. 結果

| 產品 | 分組 | 事實數 | high / medium / low | 警告（衝突／缺口） | 權威文件聲明 |
| --- | --- | --- | --- | --- | --- |
| manuterm | life_protection | 26 | 14 / 7 / 5 | 1（1 衝突，#28 已知） | 未能確認（CID 解碼字序錯亂） |
| manupremier-protector | life_protection | 47 | 43 / 3 / 1 | 0 | 保單條款 |
| universal-life | life_protection | 54 | 50 / 4 / 0 | 0 | 保單條款 |
| manulife-supreme-vhis-flexi-plan | vhis | 59 | 35 / 24 / 0 | 7（7 缺口） | 保單條款 |
| manulife-bright-care-pro | critical_illness | 70 | 66 / 4 / 0 | 0 | 保單條款 |
| genesis-centurion | savings | 54 | 37 / 17 / 0 | 0 | 保單條款 |
| goldenstart | retirement | 52 | 40 / 12 / 0 | 0 | 保單條款 |
| **合計** | | **362** | | | |

- 共 103 種事實類型（`model.CATEGORIES`），7 款產品之間全部至少出現一次；另有 25 個條件鍵（見 [PRODUCT_FACT_CONDITIONS.md](PRODUCT_FACT_CONDITIONS.md)）。
- 事實類型由 58 增至 103（新增 45 種），另新增 3 個類別：`health_benefits`、`illness_claims`、`income`。現有類別的新欄位附加在原有欄位之後，不改動原有次序。
- **原有 3 款產品沒有回歸**：事實清單、警告與 #28 基線逐項相同。唯一分別是每項事實多了 `rule_scope: pilot_v1`。

### 規則範圍（`rule_scope`）

| 範圍 | 事實數 | 意思 |
| --- | --- | --- |
| `pilot_v1` | 191 | #28 的壽險規則（`rules.py`），沒有改動，只加了兩個前瞻，避免多貨幣寫法被讀成單一貨幣 |
| `generic` | 60 | 任何香港保險冊子都會用的標籤式寫法（投保年齡、繳費期、緩接期、保費假期、更改受保人） |
| `category` | 94 | 某類產品的寫法（醫保保障表、危疾賠償表、年金入息） |
| `layout` | 16 | 依賴宏利計劃概覽的表格排版（按欄次序綁定） |
| `product` | 1 | 只適用於一份冊子：醫保非急症地域範圍規則寫明了計劃名稱；信心度 medium，有測試，待第二份醫保冊子出現時改寫 |

不抽取的內容：

- 說明例子（例如醫保「李先生」個案）
- 「市場首創」及「行業領先」聲明
- 冊子自己標明「此為行政安排，並不屬於產品特點」的服務：只記錄 `administrative_services.product_feature = false`，不抽取服務內容
- 自願醫保標準計劃的比較欄
- MOVE 等推廣折扣

## B. 跨類別矩陣

✓ = 該分組至少一款產品抽取到此事實。**空格只代表未找到，不代表產品沒有。**

- 形態：見 C 節。
- 用途：見 D 節。
- 分類（A–F）：見 E 節。

| fact_type | life_protection | vhis | critical_illness | savings | retirement | 形態 | 用途 | 分類 | 備註 |
| --- | :-: | :-: | :-: | :-: | :-: | --- | --- | --- | --- |
| `product_type` | ✓ | ✓ | ✓ |  |  | ENUM | HARD_FILTER | A CORE | 壽險冊子多數沒有標籤式產品類別；缺失≠沒有 |
| `product_nature` | ✓ |  | ✓ | ✓ | ✓ | STRUCTURED | EXPLANATION_ONLY | A CORE |  |
| `whole_life_or_term` | ✓ |  |  | ✓ | ✓ | ENUM | HARD_FILTER | B SHARED | 醫保、危疾冊子沒有用此寫法；危疾保障至100歲，見 coverage_term |
| `savings_component` | ✓ | ✓ | ✓ | ✓ | ✓ | SCALAR | HARD_FILTER | A CORE | 醫保明確寫「沒有儲蓄成分」= false，不是缺失 |
| `participating` | ✓ |  | ✓ | ✓ | ✓ | SCALAR | COMPARISON | B SHARED |  |
| `universal_life_indicator` | ✓ |  |  |  |  | SCALAR | COMPARISON | C CATEGORY_SPECIFIC |  |
| `plan_class` |  | ✓ | ✓ | ✓ | ✓ | ENUM | COMPARISON | B SHARED |  |
| `plan_options` |  | ✓ |  |  | ✓ | LIST | HARD_FILTER | B SHARED | 醫保三級計劃、年金兩個選項；值是產品自訂名稱 |
| `entry_age` | ✓ | ✓ | ✓ | ✓ | ✓ | RANGE | HARD_FILTER | A CORE | 單位不一（日／歲）；Genesis 表格沒印單位→medium |
| `age_basis` | ✓ | ✓ |  | ✓ | ✓ | ENUM | HARD_FILTER | A CORE |  |
| `issue_region` | ✓ |  | ✓ |  | ✓ | LIST | HARD_FILTER | A CORE | 多數只由「如保單於澳門簽發」推斷→medium |
| `smoker_relevance` | ✓ |  |  |  |  | SCALAR | COMPARISON | C CATEGORY_SPECIFIC |  |
| `gender_relevance` | ✓ |  |  |  |  | SCALAR | COMPARISON | C CATEGORY_SPECIFIC |  |
| `risk_classes` | ✓ |  |  |  |  | LIST | COMPARISON | C CATEGORY_SPECIFIC |  |
| `coverage_term` | ✓ | ✓ | ✓ | ✓ | ✓ | DURATION | HARD_FILTER | A CORE | one_year_renewable／to_age／whole_of_life 三種形態 |
| `death_benefit` | ✓ |  | ✓ | ✓ | ✓ | FORMULA | POLICY_CONFIRMATION_REQUIRED | B SHARED | 公式；ManuPremier、GoldenStart 表格的加減號不在文字層 |
| `death_benefit_options` | ✓ |  |  |  |  | STRUCTURED | COMPARISON | C CATEGORY_SPECIFIC |  |
| `death_benefit_payment_options` | ✓ |  |  |  |  | LIST | EXPLANATION_ONLY | C CATEGORY_SPECIFIC |  |
| `minimum_nominal_amount` | ✓ |  | ✓ |  |  | MONEY | HARD_FILTER | B SHARED | 儲蓄／年金用保費而非名義金額 |
| `conversion_options` | ✓ |  |  |  |  | STRUCTURED | COMPARISON | C CATEGORY_SPECIFIC |  |
| `nominal_amount_changes` | ✓ |  |  |  |  | TEXTUAL_RULE | EXPLANATION_ONLY | C CATEGORY_SPECIFIC |  |
| `maturity_benefit` |  |  | ✓ |  |  | STRUCTURED | COMPARISON | C CATEGORY_SPECIFIC |  |
| `accidental_death_benefit` |  |  |  | ✓ | ✓ | FORMULA | POLICY_CONFIRMATION_REQUIRED | B SHARED | 「最高可達」→ up_to；另有跨保單上限 |
| `additional_death_benefit` |  |  |  |  | ✓ | PERCENTAGE | COMPARISON | D PRODUCT_SPECIFIC |  |
| `congenital_condition_cover` |  | ✓ | ✓ |  |  | TEXTUAL_RULE | POLICY_CONFIRMATION_REQUIRED | B SHARED |  |
| `premium_payment_term` | ✓ | ✓ | ✓ | ✓ | ✓ | LIST | HARD_FILTER | A CORE |  |
| `level_premium_period` | ✓ |  |  |  |  | LIST | COMPARISON | C CATEGORY_SPECIFIC |  |
| `premium_frequency` | ✓ | ✓ | ✓ |  |  | LIST | HARD_FILTER | A CORE | Genesis 只在最低保費矩陣出現（條件），未有獨立事實 |
| `policy_currency` | ✓ | ✓ | ✓ | ✓ | ✓ | LIST | HARD_FILTER | A CORE | 單一或多選（Genesis 7 種貨幣） |
| `payment_currencies` | ✓ |  |  |  |  | LIST | HARD_FILTER | C CATEGORY_SPECIFIC |  |
| `premium_guarantee` | ✓ | ✓ | ✓ | ✓ |  | STRUCTURED | COMPARISON | B SHARED | 醫保保費「並非保證」= false |
| `flexible_premium` | ✓ |  |  |  |  | STRUCTURED | COMPARISON | C CATEGORY_SPECIFIC |  |
| `premium_adjustment` | ✓ |  |  |  |  | TEXTUAL_RULE | COMPARISON | C CATEGORY_SPECIFIC |  |
| `minimum_annual_premium` | ✓ |  |  |  |  | MONEY | HUMAN_REVIEW_REQUIRED | C CATEGORY_SPECIFIC |  |
| `maximum_premium` | ✓ |  |  |  | ✓ | MONEY | HUMAN_REVIEW_REQUIRED | B SHARED |  |
| `minimum_premium` |  |  |  | ✓ | ✓ | CONDITIONAL_MATRIX | HUMAN_REVIEW_REQUIRED | B SHARED | 頻率 × 年期 × 貨幣矩陣；價格類 |
| `premium_discount` |  | ✓ |  |  |  | PERCENTAGE | EXPLANATION_ONLY | D PRODUCT_SPECIFIC |  |
| `premium_holiday` |  |  |  | ✓ |  | STRUCTURED | COMPARISON | C CATEGORY_SPECIFIC |  |
| `premium_waiver` |  |  | ✓ |  |  | TEXTUAL_RULE | COMPARISON | C CATEGORY_SPECIFIC |  |
| `rider_availability` |  |  |  | ✓ |  | STRUCTURED | COMPARISON | C CATEGORY_SPECIFIC |  |
| `underwriting` |  |  |  | ✓ |  | TEXTUAL_RULE | HUMAN_REVIEW_REQUIRED | C CATEGORY_SPECIFIC |  |
| `guaranteed_cash_value` | ✓ | ✓ | ✓ |  |  | SCALAR | COMPARISON | B SHARED | 醫保明確 false |
| `non_guaranteed_bonus` | ✓ |  | ✓ | ✓ | ✓ | STRUCTURED | EXPLANATION_ONLY | B SHARED |  |
| `guaranteed_crediting_rate` | ✓ |  |  |  |  | PERCENTAGE | COMPARISON | C CATEGORY_SPECIFIC |  |
| `crediting_rate_review` | ✓ |  |  |  |  | TEXTUAL_RULE | EXPLANATION_ONLY | C CATEGORY_SPECIFIC |  |
| `withdrawals` | ✓ |  |  | ✓ | ✓ | STRUCTURED | COMPARISON | B SHARED |  |
| `policy_loan` | ✓ |  | ✓ | ✓ | ✓ | STRUCTURED | COMPARISON | B SHARED |  |
| `target_asset_mix` | ✓ |  | ✓ | ✓ | ✓ | STRUCTURED | EXPLANATION_ONLY | E PRESENTATION_ONLY |  |
| `premium_charge` | ✓ |  |  |  |  | PERCENTAGE | COMPARISON | C CATEGORY_SPECIFIC |  |
| `insurance_charge` | ✓ |  |  |  |  | TEXTUAL_RULE | POLICY_CONFIRMATION_REQUIRED | C CATEGORY_SPECIFIC |  |
| `nominal_amount_charge` | ✓ |  |  |  |  | TEXTUAL_RULE | POLICY_CONFIRMATION_REQUIRED | C CATEGORY_SPECIFIC |  |
| `surrender_charge` | ✓ |  |  |  |  | DURATION | POLICY_CONFIRMATION_REQUIRED | C CATEGORY_SPECIFIC |  |
| `net_loan_cost` | ✓ |  |  |  |  | PERCENTAGE | COMPARISON | C CATEGORY_SPECIFIC |  |
| `terminal_bonus_lock` | ✓ |  | ✓ | ✓ | ✓ | STRUCTURED | COMPARISON | B SHARED | 一般 vs 確診指定疾病（trigger） |
| `inflation_protection_option` | ✓ |  | ✓ |  |  | STRUCTURED | COMPARISON | B SHARED |  |
| `early_lapse_protection` | ✓ |  |  |  |  | STRUCTURED | POLICY_CONFIRMATION_REQUIRED | D PRODUCT_SPECIFIC |  |
| `change_of_insured` | ✓ |  |  | ✓ |  | STRUCTURED | COMPARISON | B SHARED |  |
| `automatic_premium_loan` | ✓ |  | ✓ |  |  | SCALAR | EXPLANATION_ONLY | B SHARED |  |
| `policy_reverse_mortgage_eligibility` | ✓ |  |  |  |  | SCALAR | EXPLANATION_ONLY | D PRODUCT_SPECIFIC |  |
| `coverage_beyond_age_100` | ✓ |  |  |  |  | STRUCTURED | COMPARISON | D PRODUCT_SPECIFIC |  |
| `currency_conversion_option` |  |  |  | ✓ |  | STRUCTURED | COMPARISON | C CATEGORY_SPECIFIC |  |
| `administrative_services` |  |  |  | ✓ | ✓ | SCALAR | EXPLANATION_ONLY | E PRESENTATION_ONLY |  |
| `grace_period` | ✓ | ✓ | ✓ | ✓ |  | DURATION | EXPLANATION_ONLY | A CORE |  |
| `suicide_clause_period` | ✓ |  | ✓ | ✓ | ✓ | DURATION | POLICY_CONFIRMATION_REQUIRED | B SHARED |  |
| `cooling_off_period` | ✓ | ✓ | ✓ | ✓ | ✓ | DURATION | EXPLANATION_ONLY | A CORE |  |
| `termination_conditions` | ✓ |  | ✓ | ✓ | ✓ | LIST | POLICY_CONFIRMATION_REQUIRED | A CORE |  |
| `key_exclusions` | ✓ |  |  | ✓ | ✓ | LIST | POLICY_CONFIRMATION_REQUIRED | A CORE |  |
| `liquidity_risk` | ✓ |  | ✓ | ✓ | ✓ | SCALAR | EXPLANATION_ONLY | E PRESENTATION_ONLY |  |
| `currency_risk` | ✓ |  | ✓ | ✓ | ✓ | SCALAR | EXPLANATION_ONLY | E PRESENTATION_ONLY |  |
| `credit_risk` | ✓ | ✓ | ✓ | ✓ | ✓ | SCALAR | EXPLANATION_ONLY | E PRESENTATION_ONLY |  |
| `inflation_risk` | ✓ |  | ✓ | ✓ | ✓ | SCALAR | EXPLANATION_ONLY | E PRESENTATION_ONLY |  |
| `early_surrender_risk` | ✓ |  | ✓ | ✓ | ✓ | SCALAR | EXPLANATION_ONLY | E PRESENTATION_ONLY |  |
| `waiting_period` |  | ✓ | ✓ | ✓ | ✓ | DURATION | POLICY_CONFIRMATION_REQUIRED | B SHARED | applies_to 區分受保人／保單持有人／子保障；意外是否適用 |
| `claim_conditions` |  |  | ✓ |  |  | TEXTUAL_RULE | POLICY_CONFIRMATION_REQUIRED | C CATEGORY_SPECIFIC |  |
| `suitability_note` |  |  |  | ✓ | ✓ | TEXTUAL_RULE | EXPLANATION_ONLY | E PRESENTATION_ONLY |  |
| `vhis_certification` |  | ✓ |  |  |  | STRUCTURED | HARD_FILTER | C CATEGORY_SPECIFIC |  |
| `annual_benefit_limit` |  | ✓ |  |  |  | CONDITIONAL_MATRIX | COMPARISON | C CATEGORY_SPECIFIC | 每計劃一值，per=policy_year |
| `lifetime_benefit_limit` |  | ✓ |  |  |  | CONDITIONAL_MATRIX | COMPARISON | C CATEGORY_SPECIFIC | 每計劃一值，per=lifetime |
| `deductible_options` |  | ✓ |  |  |  | CONDITIONAL_MATRIX | HARD_FILTER | C CATEGORY_SPECIFIC | 每計劃多個自付費選項 |
| `deductible_reduction_option` |  | ✓ |  |  |  | STRUCTURED | COMPARISON | D PRODUCT_SPECIFIC |  |
| `ward_level` |  | ✓ |  |  |  | CONDITIONAL_MATRIX | COMPARISON | C CATEGORY_SPECIFIC | 計劃 × 地區 |
| `geographical_coverage` |  | ✓ |  |  |  | CONDITIONAL_MATRIX | COMPARISON | C CATEGORY_SPECIFIC | 非急症規則屬 product scope |
| `benefit_item_limit` |  | ✓ |  |  |  | CONDITIONAL_MATRIX | POLICY_CONFIRMATION_REQUIRED | C CATEGORY_SPECIFIC | 7 項合併儲存格未綁定（gap） |
| `coinsurance` |  | ✓ |  |  |  | PERCENTAGE | COMPARISON | C CATEGORY_SPECIFIC |  |
| `guaranteed_renewal` |  | ✓ |  |  |  | STRUCTURED | COMPARISON | C CATEGORY_SPECIFIC |  |
| `benefit_limit_reset` |  | ✓ |  |  |  | STRUCTURED | COMPARISON | D PRODUCT_SPECIFIC |  |
| `pre_existing_condition_cover` |  | ✓ |  |  |  | STRUCTURED | POLICY_CONFIRMATION_REQUIRED | C CATEGORY_SPECIFIC |  |
| `tax_deductible_premium` |  | ✓ |  |  |  | MONEY | EXPLANATION_ONLY | E PRESENTATION_ONLY |  |
| `covered_condition_count` |  |  | ✓ |  | ✓ | STRUCTURED | COMPARISON | B SHARED | 「多達」→ up_to；GoldenStart 是紅利鎖定用的14種 |
| `claim_benefit` |  |  | ✓ |  |  | CONDITIONAL_MATRIX | POLICY_CONFIRMATION_REQUIRED | C CATEGORY_SPECIFIC | 嚴重／早期／兒童 × 指定疾病；百分比皆以名義金額為基準 |
| `aggregate_claim_limit` |  |  | ✓ |  |  | PERCENTAGE | POLICY_CONFIRMATION_REQUIRED | C CATEGORY_SPECIFIC |  |
| `multiple_claims` |  |  | ✓ |  |  | TEXTUAL_RULE | POLICY_CONFIRMATION_REQUIRED | C CATEGORY_SPECIFIC | aspect 區分每次、次數、相隔期、總額 |
| `survival_period` |  |  | ✓ |  |  | DURATION | POLICY_CONFIRMATION_REQUIRED | C CATEGORY_SPECIFIC |  |
| `icu_benefit` |  |  | ✓ |  |  | STRUCTURED | POLICY_CONFIRMATION_REQUIRED | C CATEGORY_SPECIFIC | 賠償百分比只在圖像 |
| `terminal_cancer_treatment_benefit` |  |  | ✓ |  |  | FORMULA | POLICY_CONFIRMATION_REQUIRED | D PRODUCT_SPECIFIC |  |
| `annuity_type` |  |  |  |  | ✓ | ENUM | HARD_FILTER | C CATEGORY_SPECIFIC | 由計劃名稱推斷→medium |
| `income_start` |  |  |  |  | ✓ | DURATION | COMPARISON | C CATEGORY_SPECIFIC |  |
| `income_frequency` |  |  |  |  | ✓ | ENUM | COMPARISON | C CATEGORY_SPECIFIC | 保證入息按月；Genesis 非保證入息按月或按年（另一欄位） |
| `income_duration` |  |  |  |  | ✓ | ENUM | COMPARISON | C CATEGORY_SPECIFIC |  |
| `income_guarantee` |  |  |  |  | ✓ | SCALAR | COMPARISON | C CATEGORY_SPECIFIC |  |
| `income_payout_options` |  |  |  |  | ✓ | LIST | EXPLANATION_ONLY | C CATEGORY_SPECIFIC |  |
| `non_guaranteed_income_option` |  |  |  | ✓ |  | STRUCTURED | EXPLANATION_ONLY | C CATEGORY_SPECIFIC | 非保證，從終期紅利支付 |
| `long_term_care_annual_benefit` |  |  |  |  | ✓ | CONDITIONAL_MATRIX | POLICY_CONFIRMATION_REQUIRED | D PRODUCT_SPECIFIC | 計劃選項 × 百分比；跨保單上限 |

## C. 出現範圍

- **全部 5 組（7）**：`savings_component`, `entry_age`, `coverage_term`, `premium_payment_term`, `policy_currency`, `cooling_off_period`, `credit_risk`
- **3–4 組（25）**：`product_nature`, `participating`, `plan_class`, `age_basis`, `death_benefit`, `premium_guarantee`, `non_guaranteed_bonus`, `policy_loan`, `target_asset_mix`, `terminal_bonus_lock`, `grace_period`, `suicide_clause_period`, `termination_conditions`, `liquidity_risk`, `currency_risk`, `inflation_risk`, `early_surrender_risk`, `waiting_period`, `product_type`, `whole_life_or_term`, `issue_region`, `premium_frequency`, `guaranteed_cash_value`, `withdrawals`, `key_exclusions`
- **2 組（12）**：`plan_options`, `minimum_nominal_amount`, `accidental_death_benefit`, `congenital_condition_cover`, `maximum_premium`, `minimum_premium`, `inflation_protection_option`, `change_of_insured`, `automatic_premium_loan`, `administrative_services`, `suitability_note`, `covered_condition_count`
- **1 組（59）**：其餘欄位。大部分是類別專屬，例如醫保 13 項、危疾 7 項、年金入息 8 項，以及萬用壽險的費用欄位。

全部 5 組都有的欄位只有 7 個，而且**同名不同形態**：

- `coverage_term`：醫保是「一年期、保證續保」，危疾是「至 100 歲」，其餘是「終身」。
- `entry_age`：最低年齡有時以日計，有時以歲計。條件可以是年期，或「年期 × 地區」。
- `premium_payment_term`：醫保是「在世期間每年繳交」，其餘是整付或 N 年的清單。
- `savings_component`：醫保明確寫 `false`。

**跨類別的共同核心很薄，大部分事實是類別專屬。** 因此不能設計成一張每個欄位一列的寬表。

## D. 數值形態（shape）

| 形態 | 數量 | 欄位 |
| --- | --- | --- |
| FORMULA | 3 | `accidental_death_benefit`, `death_benefit`, `terminal_cancer_treatment_benefit` |
| PERCENTAGE | 7 | `additional_death_benefit`, `aggregate_claim_limit`, `coinsurance`, `guaranteed_crediting_rate`, `net_loan_cost`, `premium_charge`, `premium_discount` |
| SCALAR | 15 | `administrative_services`, `automatic_premium_loan`, `credit_risk`, `currency_risk`, `early_surrender_risk`, `gender_relevance`, `guaranteed_cash_value`, `income_guarantee`, `inflation_risk`, `liquidity_risk`, `participating`, `policy_reverse_mortgage_eligibility`, `savings_component`, `smoker_relevance`, `universal_life_indicator` |
| ENUM | 7 | `age_basis`, `annuity_type`, `income_duration`, `income_frequency`, `plan_class`, `product_type`, `whole_life_or_term` |
| CONDITIONAL_MATRIX | 9 | `annual_benefit_limit`, `benefit_item_limit`, `claim_benefit`, `deductible_options`, `geographical_coverage`, `lifetime_benefit_limit`, `long_term_care_annual_benefit`, `minimum_premium`, `ward_level` |
| STRUCTURED | 26 | `benefit_limit_reset`, `change_of_insured`, `conversion_options`, `coverage_beyond_age_100`, `covered_condition_count`, `currency_conversion_option`, `death_benefit_options`, `deductible_reduction_option`, `early_lapse_protection`, `flexible_premium`, `guaranteed_renewal`, `icu_benefit`, `inflation_protection_option`, `maturity_benefit`, `non_guaranteed_bonus`, `non_guaranteed_income_option`, `policy_loan`, `pre_existing_condition_cover`, `premium_guarantee`, `premium_holiday`, `product_nature`, `rider_availability`, `target_asset_mix`, `terminal_bonus_lock`, `vhis_certification`, `withdrawals` |
| TEXTUAL_RULE | 11 | `claim_conditions`, `congenital_condition_cover`, `crediting_rate_review`, `insurance_charge`, `multiple_claims`, `nominal_amount_changes`, `nominal_amount_charge`, `premium_adjustment`, `premium_waiver`, `suitability_note`, `underwriting` |
| DURATION | 8 | `cooling_off_period`, `coverage_term`, `grace_period`, `income_start`, `suicide_clause_period`, `surrender_charge`, `survival_period`, `waiting_period` |
| LIST | 12 | `death_benefit_payment_options`, `income_payout_options`, `issue_region`, `key_exclusions`, `level_premium_period`, `payment_currencies`, `plan_options`, `policy_currency`, `premium_frequency`, `premium_payment_term`, `risk_classes`, `termination_conditions` |
| RANGE | 1 | `entry_age` |
| MONEY | 4 | `maximum_premium`, `minimum_annual_premium`, `minimum_nominal_amount`, `tax_deductible_premium` |

### 不能存成 SQL 純量的欄位

以下形態必須以 JSONB 存放（加條件 JSONB），或另建子表。單一 SQL 純量會失去資訊：

- **CONDITIONAL_MATRIX**：同一欄位按計劃、地區、年期、繳費頻率、貨幣而有多個值。
  - 例子：醫保每年保障限額（3 個計劃）、病房級別（計劃 × 地區）、Genesis 最低保費（年期 × 頻率 × 7 種貨幣）、危疾 `claim_benefit`（類別 × 指定疾病）。
- **FORMULA**：身故賠償＝「以下較高者：保證現金價值，或已繳保費 105% 減已付入息」加終期紅利。運算元與運算符要分開保存。
  - 有兩份冊子的運算符號不在文字層（ManuPremier、GoldenStart 計劃概覽表）。
- **TEXTUAL_RULE**：多次賠償規則、先天疾病、核保、保費豁免等。只可存原文及部分結構，供人手核對。
- **STRUCTURED**：例如終期紅利鎖定（起始周年日、每 N 年、上限百分比、次數）。可以拆成欄位，但每款產品的鍵都不同。
- **MONEY 與 LIST**：
  - 金額必須連同貨幣保存。
  - 多貨幣的值是貨幣清單（如 `minimum_nominal_amount` 有港元／美元兩個選項），不是一個數字。
- **RANGE**：最低和最高年齡要各自記錄數值和單位（15 日 vs 18 歲）。

結論：

- 只有 SCALAR、ENUM，以及經人工核對後的 RANGE、DURATION，可以「實體化」成型別欄位。
- 其餘一律保留 `value_jsonb` ＋ `conditions_jsonb`。

## E. 推薦可用度（use）

| 用途 | 數量 | 欄位 |
| --- | --- | --- |
| POLICY_CONFIRMATION_REQUIRED | 21 | `accidental_death_benefit`, `aggregate_claim_limit`, `benefit_item_limit`, `claim_benefit`, `claim_conditions`, `congenital_condition_cover`, `death_benefit`, `early_lapse_protection`, `icu_benefit`, `insurance_charge`, `key_exclusions`, `long_term_care_annual_benefit`, `multiple_claims`, `nominal_amount_charge`, `pre_existing_condition_cover`, `suicide_clause_period`, `surrender_charge`, `survival_period`, `terminal_cancer_treatment_benefit`, `termination_conditions`, `waiting_period` |
| COMPARISON | 41 | `additional_death_benefit`, `annual_benefit_limit`, `benefit_limit_reset`, `change_of_insured`, `coinsurance`, `conversion_options`, `coverage_beyond_age_100`, `covered_condition_count`, `currency_conversion_option`, `death_benefit_options`, `deductible_reduction_option`, `flexible_premium`, `gender_relevance`, `geographical_coverage`, `guaranteed_cash_value`, `guaranteed_crediting_rate`, `guaranteed_renewal`, `income_duration`, `income_frequency`, `income_guarantee`, `income_start`, `inflation_protection_option`, `level_premium_period`, `lifetime_benefit_limit`, `maturity_benefit`, `net_loan_cost`, `participating`, `plan_class`, `policy_loan`, `premium_adjustment`, `premium_charge`, `premium_guarantee`, `premium_holiday`, `premium_waiver`, `rider_availability`, `risk_classes`, `smoker_relevance`, `terminal_bonus_lock`, `universal_life_indicator`, `ward_level`, `withdrawals` |
| EXPLANATION_ONLY | 21 | `administrative_services`, `automatic_premium_loan`, `cooling_off_period`, `credit_risk`, `crediting_rate_review`, `currency_risk`, `death_benefit_payment_options`, `early_surrender_risk`, `grace_period`, `income_payout_options`, `inflation_risk`, `liquidity_risk`, `nominal_amount_changes`, `non_guaranteed_bonus`, `non_guaranteed_income_option`, `policy_reverse_mortgage_eligibility`, `premium_discount`, `product_nature`, `suitability_note`, `target_asset_mix`, `tax_deductible_premium` |
| HARD_FILTER | 16 | `age_basis`, `annuity_type`, `coverage_term`, `deductible_options`, `entry_age`, `issue_region`, `minimum_nominal_amount`, `payment_currencies`, `plan_options`, `policy_currency`, `premium_frequency`, `premium_payment_term`, `product_type`, `savings_component`, `vhis_certification`, `whole_life_or_term` |
| HUMAN_REVIEW_REQUIRED | 4 | `maximum_premium`, `minimum_annual_premium`, `minimum_premium`, `underwriting` |

- **HARD_FILTER 只有 16 個**。全部都需要人工核對，而且條件不可壓平，才可以由硬性篩選表使用。
- **POLICY_CONFIRMATION_REQUIRED**：冊子只概括合約條款，必須以保單條款核對。
- **HUMAN_REVIEW_REQUIRED**：價格類（最低／最高保費）及核保。按專案規則，保費只可來自正式報價。
- 現時**沒有任何欄位可以直接供推薦使用**，因為全部事實仍是 `needs_review`。

## F. 新欄位分類（A–F）

| 分類 | 數量 | 欄位 |
| --- | --- | --- |
| A CORE | 14 | `product_type`, `product_nature`, `savings_component`, `entry_age`, `age_basis`, `issue_region`, `coverage_term`, `premium_payment_term`, `premium_frequency`, `policy_currency`, `grace_period`, `cooling_off_period`, `termination_conditions`, `key_exclusions` |
| B SHARED | 22 | `whole_life_or_term`, `participating`, `plan_class`, `plan_options`, `death_benefit`, `minimum_nominal_amount`, `accidental_death_benefit`, `congenital_condition_cover`, `premium_guarantee`, `maximum_premium`, `minimum_premium`, `guaranteed_cash_value`, `non_guaranteed_bonus`, `withdrawals`, `policy_loan`, `terminal_bonus_lock`, `inflation_protection_option`, `change_of_insured`, `automatic_premium_loan`, `suicide_clause_period`, `waiting_period`, `covered_condition_count` |
| C CATEGORY_SPECIFIC | 49 | `universal_life_indicator`, `smoker_relevance`, `gender_relevance`, `risk_classes`, `death_benefit_options`, `death_benefit_payment_options`, `conversion_options`, `nominal_amount_changes`, `maturity_benefit`, `level_premium_period`, `payment_currencies`, `flexible_premium`, `premium_adjustment`, `minimum_annual_premium`, `premium_holiday`, `premium_waiver`, `rider_availability`, `underwriting`, `guaranteed_crediting_rate`, `crediting_rate_review`, `premium_charge`, `insurance_charge`, `nominal_amount_charge`, `surrender_charge`, `net_loan_cost`, `currency_conversion_option`, `claim_conditions`, `vhis_certification`, `annual_benefit_limit`, `lifetime_benefit_limit`, `deductible_options`, `ward_level`, `geographical_coverage`, `benefit_item_limit`, `coinsurance`, `guaranteed_renewal`, `pre_existing_condition_cover`, `claim_benefit`, `aggregate_claim_limit`, `multiple_claims`, `survival_period`, `icu_benefit`, `annuity_type`, `income_start`, `income_frequency`, `income_duration`, `income_guarantee`, `income_payout_options`, `non_guaranteed_income_option` |
| D PRODUCT_SPECIFIC | 9 | `additional_death_benefit`, `premium_discount`, `early_lapse_protection`, `policy_reverse_mortgage_eligibility`, `coverage_beyond_age_100`, `deductible_reduction_option`, `benefit_limit_reset`, `terminal_cancer_treatment_benefit`, `long_term_care_annual_benefit` |
| E PRESENTATION_ONLY | 9 | `target_asset_mix`, `administrative_services`, `liquidity_risk`, `currency_risk`, `credit_risk`, `inflation_risk`, `early_surrender_risk`, `suitability_note`, `tax_deductible_premium` |
| F MARKETING_ONLY | 0 | 刻意不抽取，見 A 節「不抽取的內容」 |

## G. 冊子與保單條款的權威關係

- 6 份冊子明文寫「本產品（小冊子／單張／手冊）只提供本產品之一般資料，並不構成保單的一部分，及並未載有保單的所有條款」。抽取器把這句連頁碼記錄在每份輸出的 `document_authority`。這是文件層的資料，不是產品事實。
- ManuTerm 也有這句，但 CID 解碼後字序錯亂（「保單所的有條款」），所以記錄為 `unknown`。原型不會模糊比對解碼文字。
- 各冊子在 3–5 頁內寫有「參閱保單條款」。不保事項只屬概括（「以上只概括有關保單利益不獲支付的情況」），同樣有記錄。
- 結論：
  - 由冊子抽取的事實**只可作為摘要**。
  - 所有 `POLICY_CONFIRMATION_REQUIRED` 欄位必須以保單條款覆核。
  - **本任務沒有下載任何保單條款。** 日後應把條款作為另一份 `product_documents` 處理，事實可同時指向冊子及條款頁碼。

## H. 各類別發現

**醫保（晉悅）**

- 三個計劃（智選／精選／優選）的以下項目都以 `plan_option` 為條件，數值未被壓平：
  - 每年保障限額
  - 終身保障限額
  - 自付費選項
  - 病房級別（另加地區條件）
- 數值印在標籤之前，例如「15日至80歲(實際年齡)投保年齡」。已用 generic 規則處理。
- 合併儲存格：7 項額外保障在三個計劃中只印兩個值，列為 `gap:` 警告，不猜測歸屬：
  - 指定日間手術現金保障
  - 額外門診輔助治療
  - 善終服務
  - 在生器官捐贈者手術費用
  - 復康治療
  - 中醫門診治療
  - 指定癌症重建手術
- 原型曾經把標題「額外保障之保障項目(i) – (xv) 的每年保障限額」誤讀成第 (xv) 項。現已加上通用的範圍防護，並有測試。
- 未抽取：
  - 額外保障 (xv) 受保癌症非傳統治療及末期癌症延伸限額（兩個值）
  - 醫療儀器分項
  - 認可計劃編號

**危疾（活耀人生 PRO）**

- 涵蓋「多達 123 種」危疾，保留為 `up_to`。分項是嚴重 60、早期 44、兒童 19 種。
- 賠償以名義金額百分比表示，連終身上限（港元／美元兩個選項）：
  - 早期危疾 20%（原位癌只限兩次，而且須是不同器官）
  - 兒童疾病 5%／20%
  - 嚴重危疾 100%，首 10 年額外 50%
- 早期、兒童及級別一深切治療合計上限 80%，記錄為 `applies_to` 清單。
- 多次賠償以 `aspect` 區分，避免假衝突：
  - 每次 100%
  - 癌症 2 次及心臟病／中風 1 次
  - 相隔 1 年，癌症之間相隔 3 年
  - 總額「高達」500%
- 深切治療兩個級別的賠償百分比**只在圖像中**，未抽取。
- 在中國內地確診的危疾只接受指定醫院名單上的醫院。

**儲蓄（宏摯家傳承）**

- 7 種保單貨幣。最低保費是「頻率 × 年期 × 貨幣」矩陣。
- 整付保費印在「每年」一行，原型記錄為只有年期條件，並在 notes 說明。
- 投保年齡表沒有印單位（「0-80」），讀作歲，信心度 medium。
- 非保證入息從終期紅利支付，按月或按年派發，與保證入息分開記錄。
- 「無須驗身」的限額只寫「行政程序所指定的限額」，記錄為未列明。

**年金（宏瑞）**

- 即期年金由計劃名稱推斷，信心度 medium。
- 入息由第 1 個保單月結日起，每月派發，終身，保證不變。積存利率並非保證。
- 盛享／易選兩個計劃選項的與您相伴保障（3.5%／0.5%）及愛及時保障（10%／1%），按欄次序綁定，信心度 medium。
- 「任何保單內之欠款」前的減號不在文字層，原型按文意讀作扣減，並在 notes 寫明。
- 紅利鎖定的「14 種指定危疾及精神疾病」與危疾產品的 `covered_condition_count` 同名，但以 `applies_to` 區分，兩者意思不同。

## I. 失敗、歧義與限制

1. 醫保 7 項合併儲存格（見 H 節）。只靠文字層無法知道是哪兩個計劃共用一格。
2. 危疾深切治療的賠償百分比只在圖像中。
3. 加減符號不在文字層：
   - ManuPremier、GoldenStart 計劃概覽的身故賠償
   - GoldenStart「欠款」的扣減
4. Genesis 投保年齡沒有印單位。
5. `applies_to` 混合了代碼與中文子保障名稱（見條件詞彙文件）。
6. `premium_frequency` 在 Genesis 只以條件形式出現，沒有獨立事實。在矩陣中，儲蓄組因此是空格。
7. 醫保非急症地域規則屬 `product` 範圍（寫明了計劃名稱）。
8. ManuTerm 權威文件聲明因 CID 解碼錯亂未能確認。
9. **規則仍只以 7 份宏利冊子驗證。** 其他保險公司、其他版本或英文冊子的覆蓋率未知。

## J. 是否可以開始設計 schema？

**可以，但有前提（YES, WITH CAVEATS）。** 以下對原提議的 `product_facts` 結構作出評估。

```text
product_facts
  id, product_version_id, fact_type, value_jsonb, conditions_jsonb,
  source_document_id, source_page, evidence, confidence,
  review_status, reviewed_by, reviewed_at, created_at
```

- **足以表達全部 362 項事實。** 形態差異（矩陣、公式、文字規則）都放在 `value_jsonb`，適用條件放在 `conditions_jsonb`。
- 建議補充：
  - `category`（或由 `fact_type` 查表）
  - `source_section`
  - `extraction_method`
  - `rule_scope`
  - `notes`
  - `also_on_pages`（或另建 evidence 子表，以支援同一事實出現在多頁）
  - `supersedes_fact_id`（版本取代）
  - `value_shape`
- `conditions_jsonb` 的鍵應受控（25 個鍵的草稿見條件詞彙文件）。`aspect`、`source_table` 應與業務條件分開，避免被硬性篩選誤用。
- 唯一性建議：`(product_version_id, fact_type, conditions_jsonb, value_jsonb)`。條件相同而數值不同的衝突要保留，並標示 `conflict`，不可由資料庫約束吞掉。
- **型別化的硬性篩選表**（例如投保年齡、繳費期、貨幣、地區、計劃選項、自付費、年金類型）：
  - 只可由 `review_status = verified` 的事實衍生。
  - 每行以 `source_fact_id` 指回事實。
  - 條件鍵展開成欄位，例如 `premium_payment_term`、`issue_region`、`plan_option`。
- **前提：**
  1. 先由人手核對 HARD_FILTER 欄位。
  2. 確定條件鍵詞彙。
  3. 處理文件層的權威關係：冊子摘要 vs 保單條款。
  4. 接受矩陣、公式類欄位長期留在 JSONB，不做 SQL 純量化。
