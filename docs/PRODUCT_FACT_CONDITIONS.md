# Product Fact 條件鍵詞彙（原型，#30）

本文件列出 Product Facts 原型在 7 份宏利香港產品冊子中實際用到的 `conditions` 鍵。這份清單是日後受控詞彙的**草稿，並不是 schema**。所有事實仍是 `needs_review`。

資料來源是 `python -m scripts.product_ingestion.facts.extract` 產生的 `data/staging/product-facts/summary.json`，其中的 `condition_keys` 部分（輸出已 gitignore）。

> **#31 更新：** 資料庫 schema 不再接受 `aspect`、`source_table` 及 `applies_to` 作為條件，處理方法如下。以下一覽表仍記錄原型的原始鍵，作為來源紀錄。
>
> - `aspect` 改為 `product_facts.fact_aspect`。
> - `source_table` 改為放在證據的 `extraction_metadata`。
> - `applies_to` 拆成 `person_role` 及 `benefit_scope`：
>   - `benefit_scope` 的格式是 `[{"code", "label_zh_hk"}]`。
>   - 原本的中文名稱只保存原文，`code` 為 null。
>
> 受控詞彙的正本是 `data/catalog/product-fact-vocabulary.json`，詳情見 [PRODUCT_FACTS_SCHEMA.md](PRODUCT_FACTS_SCHEMA.md) 第 5 節。

## 規則

- **條件代表「此數值只在該情況下成立」**。同一欄位而條件不同的事實並存，不算衝突。條件相同而數值不同才算衝突，並標示出來交人手核對。
- **條件不可壓平。** 例如投保年齡不可以合併成一個最寬的範圍（見 [PRODUCT_FACTS_ANALYSIS.md](PRODUCT_FACTS_ANALYSIS.md) 第 4 節）。
- `aspect` 用來區分同一欄位的不同面向，例如上限、資格、費用。它不是業務條件，但可以避免假衝突。
- 數值類型的寫法：
  - `enum`：受控英文代碼。
  - `int`：整數。
  - `list[enum]`：代碼清單；條件代表「適用於清單內任何一項」。
  - `text_zh`：冊子原文，未正規化，日後需要建立代碼表。

## 鍵一覽

| 鍵 | 意思 | 產品 | 冊子原文例子 | 已見數值 | 類型 |
| --- | --- | --- | --- | --- | --- |
| `premium_payment_term` | 數值只適用於該保費繳付期 | genesis-centurion、manulife-bright-care-pro、manupremier-protector | 「保費繳付期 10年 20年 25年」 | `single`、`3_years`、`5_years`、`10_years`、`20_years`、`25_years` | enum（或 list[enum]） |
| `premium_payment_term_not` | 不適用於該繳費期 | manulife-bright-care-pro、manupremier-protector | 「不適用於整付保費」 | `single` | enum |
| `payment_frequency` | 數值只適用於該繳費方式 | genesis-centurion | 「最低保費要求 每年／每半年／每季／每月」 | `annual`、`semi_annual`、`quarterly`、`monthly` | enum |
| `policy_currency` | 只適用於該保單貨幣 | genesis-centurion | 「如選擇港元或美元為保單貨幣…」 | `HKD`、`USD` | list[enum] |
| `issue_region` | 只適用於該簽發地區 | manupremier-protector | 「投保地區 香港／澳門」 | `HK`、`MO` | enum |
| `level_premium_period_years` | 只適用於該水平保費期 | manuterm | 「10年／20年 水平保費期」 | `10`、`20` | int |
| `plan_role` | 基本計劃或附加保障 | manuterm | 「基本計劃／附加保障」兩欄 | `base_plan`、`rider` | enum |
| `plan_option` | 只適用於該計劃級別／選項 | manulife-supreme-vhis-flexi-plan、goldenstart | 「智選計劃／精選計劃／優選計劃」、「（盛享）／（易選）」 | `智選`、`精選`、`優選`、`盛享`、`易選` | text_zh（產品自訂名稱，日後應指向 `plan_options` 事實） |
| `death_benefit_option` | 只適用於該身故賠償選擇 | universal-life | 「固定／遞增身故賠償」 | `level`、`increasing` | enum |
| `after_policy_year` | 由該保單年度之後才適用 | universal-life | 「第七個保單年度後」 | `7` | int |
| `illness_stage` | 危疾賠償類別 | manulife-bright-care-pro | 「嚴重危疾／早期危疾／兒童疾病」 | `major`、`early`、`juvenile` | enum |
| `condition_zh` | 指定疾病（同一類別下不同賠償） | manulife-bright-care-pro | 「原位癌」、「早期甲狀腺癌」、「ADHD」 | 9 項原文 | text_zh |
| `icu_level` | 深切治療級別 | manulife-bright-care-pro | 「級別一／級別二深切治療保障」 | `1`、`2` | int |
| `trigger` | 觸發該權益的事件 | manulife-bright-care-pro、genesis-centurion、goldenstart | 「當我們已作嚴重危疾賠償或級別二深切治療保障賠償後…」、「確診指定疾病時」 | `major_ci_or_icu_level_2_claim`、`policyholder_death`、`specified_illness` | enum |
| `policyholder_age_at_death_max` | 保單持有人身故時年齡上限 | manulife-bright-care-pro | 「在75歲或以前不幸離世」 | `75` | int |
| `applies_to` | 數值所屬的對象或子保障 | 6 款 | 「受保人之緩接期」、「保單持有人之緩接期」、「下列情況下將不符合身心守護預支保障資格」 | 代碼：`insured`、`policyholder`、`early`、`juvenile`、`icu_level_1`、`multiple_claims`、`specified_illness_benefit`、`cognitive_or_parkinsons_benefit`、`specified_illness_bonus_lock`、`pregnancy_complications`、`inflation_protection_option`、`nominal_amount_increase`、`insurance_charge_rate`、`nominal_amount_charge`；原文：`身心守護預支保障`、`與您相伴保障`、`身心全護保障` | enum 或 text_zh（**混合，日後須拆分**） |
| `cause` | 事故成因 | genesis-centurion、manulife-bright-care-pro | 「乃是直接及完全因意外而導致」 | `accident` | enum |
| `aspect` | 同一欄位的不同面向（非業務條件） | 5 款 | 「最高總額」、「資格」、「手續費」 | `cap`、`eligibility`、`fee`、`interest`、`rate`、`deduction`、`age_limit`、`total`、`per_claim`、`per_treatment`、`claim_counts`、`claim_spacing`、`diagnosis_location` | enum |
| `benefit_item` | 醫保保障項目 | manulife-supreme-vhis-flexi-plan | 「(a)病房及膳食」、「(iv)入住私家醫院較低病房級別之現金保障」 | 16 項原文 | text_zh（日後應對應自願醫保標準保障項目代碼） |
| `region_zh` | 治療地區（病房級別表） | manulife-supreme-vhis-flexi-plan | 「於香港、澳洲及新西蘭」 | 3 項原文 | text_zh |
| `treatment` | 治療類型 | manulife-supreme-vhis-flexi-plan | 「急症治療：全球」 | `emergency`、`non_emergency` | enum |
| `condition_type` | 投保前已存在狀況類別 | manulife-supreme-vhis-flexi-plan | 「未知的投保前已存在的狀況」 | `unknown_pre_existing` | enum |
| `discount_type` | 保費折扣種類 | manulife-supreme-vhis-flexi-plan | 「無索償年期」 | `no_claim` | enum |
| `change` | 名義金額／身故賠償選擇的變更方向 | universal-life | 「由固定轉為遞增」 | `level_to_increasing`、`increasing_to_level`、`increase`、`decrease` | enum |
| `source_table` | 數值來自哪個表（用來區分重複陳述） | manupremier-protector | 計劃概覽表 | `plan_summary` | enum（**屬來源資料，不是業務條件**） |

## 需要處理的問題

1. **`applies_to` 混合了代碼與中文原文。** 子保障名稱（如「身心守護預支保障」）是產品自訂名稱，應另建 `benefit_component` 鍵，並以 `plan_options` 那樣的產品內清單管理。
2. **`plan_option`、`benefit_item`、`condition_zh`、`region_zh` 都是 text_zh。** 要作硬性篩選，必須先由人手建立對應表，例如自願醫保標準保障項目代碼、香港危疾定義。這些對應**不可由 AI 推斷**。
3. **`source_table` 和 `aspect` 不是業務條件。** 建 schema 時應與真正的適用條件（年期、地區、計劃、貨幣、繳費方式）分開存放。
4. **`premium_payment_term` 有時是單一值，有時是清單**（`rider_availability`）。受控詞彙需要寫明「清單＝任何一項」的語義。
5. **單次整付保費不帶 `payment_frequency`。** 冊子把它印在「每年」一行，但一次過繳付沒有繳費頻率。原型已刪去這個條件，並在 notes 註明。
