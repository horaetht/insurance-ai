# Product Facts 結構分析（原型，#28）

本文件根據三份宏利香港產品冊子（ManuTerm／精選定期壽險 `MKTPP41C (02/2026)`、ManuPremier Protector／優越終身保 `MKTPP150C (02/2026)`、Universal Life／萬用壽險 `MKTPP63C (02/2026)`）的抽取結果，為日後設計 Product Facts schema 提供依據。**本文件不實作任何 schema。** 所有事實仍是 `needs_review`。

## 方法與限制

- 工具：`python -m scripts.product_ingestion.facts.extract [--cns1-cid-map <路徑>]`，輸出 `data/staging/product-facts/<slug>.json` 及 `summary.json`（已 gitignore）。
- 每項事實有欄位、正規化數值、條件（conditions）、來源（檔名、頁碼、章節）、證據、抽取方法、信心度。**證據必須與該頁 PDF 文字逐字相符（忽略空白），否則該事實會被拒絕**；AI 提議亦受同一檢查。
- 全部事實由確定性規則抽取；**沒有呼叫任何 AI**。AI 正規化只有介面、prompt 及離線 fixture（`facts/semantic.py`），實際呼叫需另行批准。
- ManuTerm 的計劃一覽表及部分標題使用沒有 ToUnicode 的 Adobe-CNS1 字型，pypdf 只得到 CID。原型可用本機的 cidToUnicode 表（不在 repo 內）逐字型解碼；解碼文字有字序錯亂（例：「產性品質」），相關事實信心度最高為 medium，表格數值為 low。
- **規則以這三份冊子寫成，對其他文件的覆蓋率未經證實。** 未抽取的欄位代表「未找到」，不代表產品沒有該特點。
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
