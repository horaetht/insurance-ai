# Product Facts 資料庫 schema（#31，設計）

狀態：#31 設計已批准；#31.5 已完成加固。本文件涉及的 migration（`20261006120000` 至 `20261009120000`）已經逐個授權套用到 Development `insurance-ai-dev`，**從未套用到 Production**。Development 現有 418 項事實（證據 801 段），數目及校驗碼見 `docs/PHASE_34_REPORT.md`。

- Migration：`supabase/migrations/20261006120000_product_facts_schema.sql`
- 詞彙種子：`data/catalog/product-fact-vocabulary.json`
- 轉換原型：`scripts/product_ingestion/facts/db_records.py`
- 測試：`web/db/productFactsSchema.test.ts`、`web/db/productFactsStaging.test.ts`、`tests/test_product_facts_db.py`

背景請參閱 [PRODUCT_FACTS_ANALYSIS.md](PRODUCT_FACTS_ANALYSIS.md)（#28／#30）及 [PRODUCT_FACT_CONDITIONS.md](PRODUCT_FACT_CONDITIONS.md)。

## 1. 表格關係

```text
insurers ─ products ─┬─ product_versions ──────────────┐
                     └─ product_documents ──┐           │
                                            │           │ product_version_id (RESTRICT)
product_fact_types ──(fact_type, category)──┼──> product_facts ──┐ supersedes_fact_id（同版本、同類型）
product_condition_keys ··(觸發器檢查鍵)······┘        ▲   └──────┘
                                            │        │ product_fact_id (RESTRICT)
                                            └──> product_fact_evidence
                                     product_document_id (RESTRICT)
```

| 表 | 用途 | 正本擁有者 |
| --- | --- | --- |
| `product_fact_types` | 事實類型詞彙：類別、分類、預設形態、推薦用途、是否須人工覆核或條款確認 | 版本控制的種子檔，由伺服器端以 service_role 載入 |
| `product_condition_keys` | `conditions_jsonb` 可用的鍵；非業務鍵亦有記錄，用來說明為何拒絕 | 同上 |
| `product_facts` | 每項事實一行：數值、條件、面向、形態、信心度、覆核狀態、來源權威 | 抽取管道寫入（只限 `needs_review`），由覆核者更新狀態 |
| `product_fact_evidence` | 每段證據一行：文件、頁碼、章節、原文、抽取資料 | 抽取管道寫入；不可修改，只可增刪 |

文件身份（URL、SHA-256、文件類型）只存在於 `product_documents`，證據表不重複保存。

## 2. `product_facts`

| 欄位 | 說明 |
| --- | --- |
| `id` | uuid。轉換原型以 uuid5 產生固定 id，重複載入時 id 相同 |
| `product_version_id` | → `product_versions`，ON DELETE RESTRICT |
| `fact_type`、`category` | 組合 FK → `product_fact_types (fact_type, category)`，確保類別與類型一致 |
| `fact_aspect` | 同一事實類型的哪個面向，例如 `cap`、`eligibility`、`fee`、`total`、`per_claim`。**屬事實身份，不是業務條件**（見第 5 節） |
| `value_jsonb` | 正規化數值；必須是非空 object 或 array |
| `conditions_jsonb` | 業務條件，必須是 object（預設 `{}`）；每個鍵都要是有效的業務條件鍵 |
| `value_shape` | `scalar`、`range`、`money`、`percentage`、`duration`、`enum`、`list`、`object`、`conditional_matrix`、`formula`、`textual_rule` |
| `confidence` | `high`、`medium`、`low` |
| `review_status` | `needs_review`、`approved`、`rejected`、`superseded` |
| `extraction_method` | `deterministic`、`ai`、`hybrid`、`manual` |
| `rule_scope` | `pilot_v1`、`generic`、`category`、`layout`、`product`；人手輸入時為 null |
| `notes` | 抽取備註 |
| `source_authority` | 證據中最強的權威（見第 7 節），在交易提交時檢查 |
| `supersedes_fact_id` | 被本事實取代的舊事實（見第 9 節） |
| `reviewed_by`、`reviewed_at`、`review_note` | 覆核紀錄。`reviewed_by` 暫不設 FK，與 `product_versions.approved_by` 一致：agent 登入（#52）尚未接上覆核者身份 |
| `created_at`、`updated_at` | 時間戳 |

## 3. `product_fact_evidence`

| 欄位 | 說明 |
| --- | --- |
| `product_fact_id` | → `product_facts`，RESTRICT |
| `product_document_id` | → `product_documents`，RESTRICT。文件必須屬於事實所屬的產品；若文件已掛在某個版本，必須是同一版本 |
| `page_number` | 大於 0 |
| `source_section` | 章節（如有） |
| `evidence_text` | 該頁原文（空白除外），1–2000 字 |
| `extraction_metadata` | 例如 `role`（`primary`／`duplicate`）、`source_filename`、`source_table`、`original_conditions` |

約束與檢查：

- 唯一鍵 `(product_fact_id, product_document_id, page_number, md5(evidence_text))`：同一頁可以有多段不同字眼的證據，只有完全相同的字眼才算重複並被拒絕。
  - 比較的是原文本身：只差空白的兩段文字在資料庫中算作不同片段。抽取器在產生證據前已經忽略空白差異去重，所以實際上不會出現。
  - 用 `md5()` 而不直接對原文建唯一索引，是因為 2000 個中文字約 6 KB，超過 btree 索引項目的上限。md5 在這裏只用來去重，不是保安用途：萬一碰撞，只會令插入失敗並報錯，不會把兩段證據合併。
- **每項事實最少要有一行證據**，由延遲約束觸發器在交易提交時檢查。因此事實及其證據必須在同一個交易內寫入。
- 這張表取代原型的 `also_on_pages`。抽取器現在會為每個重複出現的頁面保留該頁自己的原文（`also_found`），不會把第一頁的原文套用到其他頁。

## 4. 數值 JSON 例子（約定，v1 不由資料庫強制）

| 形態 | 例子 |
| --- | --- |
| range | `{"min": {"value": 15, "unit": "days"}, "max": {"value": 65, "unit": "years"}}` |
| money | `{"amount": 5000000, "currency": "HKD", "per": "policy_year"}` |
| percentage | `{"maximum": {"percent": 80, "of": "nominal_amount"}}` |
| duration | `{"value": 90, "unit": "days", "from": "latest_of_issue_effective_reinstatement"}` |
| enum | `{"value": "monthly"}` |
| list | `{"options": ["single", "3_years", "5_years"]}` |
| object | `{"from_policy_anniversary": 3, "max_locked": {"percent": 10, "per": "policy_year"}}` |
| conditional_matrix | 每格一項事實。格的位置寫在 conditions，例如 `{"plan_option": "優選"}` → `{"options": [{"amount": 0, "currency": "HKD"}, …]}` |
| formula | `{"higher_of": ["guaranteed_cash_value", {"percent": 105, "of": "single_premium_paid", "less": ["guaranteed_monthly_income_paid"]}], "plus": ["terminal_bonus"]}` |
| textual_rule | `{"items_zh": ["…", "…"], "count": 2}` |

「最多」語義保留為 `up_to`／`total_up_to`；同一數值不會同時當作下限。金額一定連同貨幣保存；多貨幣的值保存為清單。

## 5. `fact_aspect`（#31.5 確定保留）

`fact_aspect` 表示一項事實在**語義上的組成部分**。它既不是適用條件，也不是抽取資料。

| fact_type | fact_aspect | 意思 |
| --- | --- | --- |
| multiple_claims | `per_claim` | 每次賠償金額 |
| multiple_claims | `claim_counts` | 可索償次數 |
| multiple_claims | `claim_spacing` | 兩次索償相隔期 |
| multiple_claims | `total` | 總賠償上限（「高達」→ `total_up_to`） |
| accidental_death_benefit | `cap` | 跨保單最高總額 |
| premium_holiday | `fee` | 手續費 |

- 這幾項事實的業務條件可以完全相同，但描述的是同一保障的不同部分。如果把 aspect 放進 `conditions_jsonb`，它會被誤當成適用情況，日後實體化時會變成一個錯誤的篩選欄位。如果放進證據資料，這些事實會看似互相衝突，而且要跨表才能分辨。
- 衝突的定義因此是：`(product_version_id, fact_type, fact_aspect, conditions_jsonb)` 相同而數值不同。
- 現有 362 項事實中有 27 項帶有 aspect；已見的值見 PRODUCT_FACT_CONDITIONS.md 的 `aspect` 一行。

## 5a. 條件

條件例子：

```json
{"issue_region": "MO", "premium_payment_term": "25_years"}
{"plan_option": "智選", "benefit_item": "病房及膳食"}
{"premium_payment_term": "3_years", "payment_frequency": "monthly"}
{"benefit_scope": [{"code": null, "label_zh_hk": "身心守護預支保障"}]}
{"person_role": "policyholder"}
```

#30 原型的條件鍵整理如下：

| 原型鍵 | 處理 | 原因 |
| --- | --- | --- |
| `aspect` | 移到 `product_facts.fact_aspect` | 它說明事實的哪個面向，不是適用情況。原本建議放在證據資料中，但這樣做會令同一類型的不同面向（例如危疾多次賠償的每次、總額、次數）看似互相衝突，所以改為事實欄位 |
| `source_table` | 移到證據的 `extraction_metadata.source_table` | 這是來源資料。移走後，ManuPremier 計劃概覽的身故賠償與內文描述落在同一位置，成為衝突組，交人手處理（第 8 節） |
| `applies_to` | 已停用，拆成兩個鍵 | 原值混合了英文代碼和中文子保障名稱 |
| ↳ `insured`、`policyholder` | 改為 `person_role` | |
| ↳ 其餘英文代碼 | 改為 `benefit_scope: [{"code": "<原代碼>", "label_zh_hk": null}]` | |
| ↳ 中文名稱 | 改為 `benefit_scope: [{"code": null, "label_zh_hk": "<原文>"}]` | **不會發明代碼**；由人手指定代碼後才填入 |

- 所有被移走或改寫的條件，原值都保存在證據的 `extraction_metadata.original_conditions`，沒有資料遺失。
- 資料庫觸發器只接受 `product_condition_keys` 中 `business_condition = true` 而且 `active = true` 的鍵。
- 已見的值見 [PRODUCT_FACT_CONDITIONS.md](PRODUCT_FACT_CONDITIONS.md)。

## 6. 覆核流程

```text
                 ┌──> approved ──> superseded
needs_review ────┼──> rejected
                 └──> superseded
```

- **新增的事實只可以是 `needs_review`，而且沒有覆核者。** 觸發器拒絕直接插入 approved、rejected 或 superseded 的事實，所以抽取器或寫入程式無法建立已核准的事實。
- `approved`、`rejected`、`superseded` 必須有 `reviewed_by` 及 `reviewed_at`（CHECK 約束）。`needs_review` 不可以有覆核者。
- 狀態不能倒退：approved 不能回到 needs_review，rejected 是終點。
- 一旦作出決定，覆核者及時間不能再改。approved 改為 superseded 後，仍然顯示原本是誰核准的；新事實的覆核紀錄則記錄是誰作出取代。
- `superseded` 必須有取代它的事實，或者有 `review_note` 說明原因（在交易提交時檢查）。
- **事實的意思不能改。** 數值、條件、類型、面向、形態、信心度、抽取方法、規則範圍、備註及取代關係一經寫入就不可更新。證據行亦不可修改。
- `product_versions.status` 不代表事實的覆核狀態：同一版本內可以同時有已覆核及未覆核的事實。

## 7. 來源權威

`product_documents.document_type` 是來源身份。權威等級由文件類型推導（`product_document_source_authority()`），與 `vocabulary.py` 的 `DOCUMENT_AUTHORITY` 一致，並有測試核對兩者：

| document_type | source_authority |
| --- | --- |
| policy_provisions | contractual |
| regulatory_document | regulatory |
| product_brochure、supplementary_leaflet | product_summary |
| premium_table | pricing_reference |
| hospital_list、service_terms | operational_reference |
| other | unclassified |

- 事實的 `source_authority` 等於其證據中最強的一級，強弱次序依上表由上至下。這個值在交易提交時檢查。
- 為一項由冊子抽取的事實加入保單條款證據時，要在同一交易內把 `source_authority` 改為 `contractual`。這就是「以條款確認」的資料表示方式。
- **冊子永遠不是 contractual。** 7 份冊子都聲明「並不構成保單的一部分」。
- 沒有 `marketing_summary` 一級，因為推廣內容本身就不會被抽取成事實。

## 8. 衝突

- 刻意**沒有**在 `(product_version_id, fact_type, fact_aspect, conditions_jsonb)` 上設唯一約束。這幾欄相同而數值不同的事實會並存，直至覆核者決定。
- 現有資料有 2 個衝突組：
  - ManuTerm 的保費繳付期（10／20 年 vs 至 75 歲）
  - ManuPremier 的身故賠償（計劃概覽 vs 內文）
- 查找衝突的寫法：

  ```sql
  group by product_version_id, fact_type, fact_aspect, conditions_jsonb
  having count(distinct value_jsonb) > 1
  ```

  實際使用的索引是 `(product_version_id, fact_type)`。

## 9. 取代（supersession）

- v1 只用 `supersedes_fact_id`（新事實指向舊事實）。不另設關係表，因為現有資料沒有多對多的需要。
- 組合 FK `(supersedes_fact_id, product_version_id, fact_type)`：取代關係只限同一版本、同一事實類型。
- 部分唯一索引：每項事實最多被取代一次，所以歷史是一條直線。
- 不強制取代者與舊事實有相同條件。最常見的更正正是條件綁錯了，例如計劃欄位綁錯。
- 新文件版本是新的 `product_versions` 行及一套新的事實。版本之間的歷史由 product_versions 表達，不使用 supersedes。
- 舊事實永遠不刪除（FK RESTRICT）。

## 10. 推薦使用閘門

`product_fact_recommendation_gate(review_status, recommendation_use, requires_human_review, requires_policy_confirmation, source_authority)` 是一個純函式，**只回答事實可以作甚麼用途，並不是推薦引擎**。規則由上至下，第一條符合的生效：

1. 未核准（`review_status` 不是 approved）→ `blocked`
2. 須條款確認，但 `source_authority` 不是 contractual → `blocked`
3. 須人工覆核（例如價格類）→ `adviser_review_only`：只供顧問參考，不可用於篩選或排序
4. `explanation_only` → `explanation`
5. `comparison`，或已有條款確認的 `policy_confirmation_required` → `comparison`
6. `hard_filter`，而且權威是 contractual、regulatory 或 product_summary → `hard_filter_candidate`
7. 其他情況 → `blocked`

旗標缺失（null）時當作最嚴格處理。現時 362 項事實全部是 needs_review，所以全部 `blocked`，staging 測試已經驗證這一點。

## 11. 日後：型別化硬性篩選規則（本任務不實作）

```text
approved fact + 閘門 = hard_filter_candidate
        ↓ materializer（伺服器端、可重跑、只讀已核准事實）
typed rules，例如 eligibility_age_rules(product_version_id, issue_region, premium_payment_term,
                                          min_age_value, min_age_unit, max_age_years, age_basis,
                                          source_fact_id NOT NULL → product_facts)
```

- 每條型別化規則都必須有 `source_fact_id`；沒有來源的規則不可存在。
- 事實被取代或駁回時，materializer 要撤回相關規則。
- 條件鍵展開成欄位。只有受控的 enum 鍵可以展開；`text_zh` 鍵要先有人手建立的代碼表。
- 現有 16 種 HARD_FILTER 類型，本任務一種都沒有實體化。

## 12. 索引

| 索引 | 原因 |
| --- | --- |
| `product_facts (product_version_id, fact_type)` | 主要查詢：「某版本的某類事實」及衝突分組；亦涵蓋只按版本的查詢 |
| `product_facts (fact_type, review_status)` | 跨產品查詢，例如 materializer 讀取「所有已核准的 entry_age」 |
| `product_facts (product_version_id) where review_status = 'needs_review'` | 覆核待辦清單 |
| `product_facts (supersedes_fact_id)` unique partial | 每項事實只可被取代一次；同時支援 FK 檢查 |
| `product_fact_evidence (product_fact_id, product_document_id, page_number, md5(evidence_text))` unique | 防止完全重複的證據片段；亦是按事實查證據的索引 |
| `product_fact_evidence (product_document_id)` | 文件 RESTRICT 檢查；查詢「這份文件支持哪些事實」 |

不建的索引：

- `category` 及 `source_authority`：選擇性低。
- `conditions_jsonb`、`value_jsonb` 的 GIN 索引：預期資料量是每版本數十至數百行，查詢一定先按版本或類型縮窄。待 materializer 有實際 `@>` 查詢而且量大時才加。

## 13. 權限與 RLS

與 Product Catalog 相同：

- 4 張表都啟用 RLS，沒有 policy。
- anon 及 authenticated：撤銷全部權限，包括 TRUNCATE。
- service_role：明確授予 SELECT／INSERT／UPDATE／DELETE，並明確撤銷 TRUNCATE、REFERENCES 及 TRIGGER，避免 Supabase 預設權限加回。
- 函式：撤銷 PUBLIC、anon 及 authenticated 的執行權。閘門及權威函式只授予 service_role。

測試在有及沒有 Supabase 預設權限兩種情況下都驗證以上設定。

## 14. 詞彙種子策略

採用 **B：由程式擁有、確定性產生的種子檔**。

- `python -m scripts.product_ingestion.facts.vocabulary --write` 由 `model.CATEGORIES`、`profiles.FIELD_PROFILE` 及 `vocabulary.py` 的分類表產生 JSON，提交到 Git，經 diff 覆核。
- 測試檢查種子檔是否最新。
- 不放在 migration 內：詞彙是資料，經常會改；每次改動都寫 migration 會令 schema 歷史混雜資料變更。
- 不使用 PostgreSQL enum：值要經常增加。enum 不能在交易中隨意加值，亦不能移除或停用；文字鍵加參考表可以標示 `active = false`，舊事實仍然有效。
- 載入方式見第 14a 節。到目前為止只在 PGlite 測試中載入，**沒有寫入任何遠端資料庫**。
- `display_name_zh_hk` 暫時留空，由人手撰寫，不由程式產生。

## 14a. 詞彙載入器（#31.5）

```text
python -m scripts.product_ingestion.facts.load_vocabulary --preflight-only | --dry-run | --apply
        → public.product_fact_vocabulary_plan(jsonb)   STABLE，只讀
        → public.product_fact_vocabulary_apply(jsonb)  同一交易內重新規劃，有阻擋就拒絕，否則寫入
```

- 必須指定一個模式；不加 `--apply` 就不會寫入。
- `--preflight-only`：只在本機檢查種子檔是否等同程式產生的版本，不需要憑證，不連網。
- 遠端模式沿用 catalog writer 的 Development 防護：`SUPABASE_PROJECT_REF`、`EXPECTED_SUPABASE_PROJECT_REF` 必須等於 `supabase/development-project.json` 的 ref；如 CLI 已 link，亦須相同；`SUPABASE_SECRET_KEY` 只從環境讀取。程式沒有任何 Production 設定。
- 計劃結果逐行列出 `create`、`update`（並列出更改的欄位）或 `unchanged`，另列出 `unlisted` 及 `blockers`。
- 規則：
  - **不會刪除任何詞彙行**。種子檔中沒有的行列為 unlisted，並保留。
  - **不會重新啟用已停用的行**，這是阻擋項；在種子檔中把行停用則屬一般更新。
  - 事實類型的 `category` 及條件鍵的 `business_condition` 屬身份，不是 metadata，更改它們是阻擋項。
  - 種子檔中的顯示名稱為 null 時，不會清除資料庫中已有的名稱，所以中文名稱可以日後另行加入，而不用改動 `fact_type` 鍵。
  - 任何無效值都會令整個載入回滾。
  - 重複載入是冪等的：沒有改動的行不會更新 `updated_at`。
- 兩個函式只授予 service_role。測試在 PGlite 中執行；**到目前為止沒有在 Development 執行**。

## 15. v1 刻意不正規化的部分

- 數值 JSON 的內部結構：只在本文件及測試中約定，資料庫只檢查是否為非空的 object 或 array。
- `text_zh` 條件值，例如 `plan_option`、`benefit_item`、`condition_zh`、`region_zh`：要先有人手建立代碼表。
- `benefit_scope` 的中文名稱：只保存原文，`code` 為 null。
- 公式運算元的計算語義：只保存結構，不執行計算。
- 覆核者身份：暫不設 FK。
- 證據的檔案雜湊：屬於 `product_documents.sha256`，不在證據表重複。

## 16. Development 事實寫入器（#32）

```text
staging 事實 JSON ─→ db_records.transform（唯一的轉換路徑）─→ write_facts 本地 preflight
        ─→ public.product_facts_plan_import(batch)   STABLE，只讀
        ─→ public.product_facts_apply_import(batch)  同一交易：鎖、重新解析、有阻擋就拒絕、寫入、即時執行延遲檢查
```

- Migration：`20261007120000_product_facts_import_functions.sql`。不修改 20261006120000。
- CLI 指令：`python -m scripts.product_ingestion.facts.write_facts --preflight-only | --dry-run | --apply`。
  - 必須指定一個模式。
  - preflight 不需要 key，也不連網；本地檢查有任何問題，就不會連線。
  - 遠端模式沿用 catalog writer 的 Development 防護，key 只從環境讀取，不會輸出。
- `--batch-output` 可以把 RPC 批次寫成檔案，以便檢查。

### 事實身份：`semantic_fingerprint`

- 新增欄位 `semantic_fingerprint`，計算方式是對下列內容的 JSONB 標準文字取 sha256：

  ```text
  [fact_type, category, fact_aspect, value_jsonb, conditions_jsonb]
  ```

- **由觸發器在每次插入及更新時計算**，不接受呼叫者提供的值。
- 唯一約束是 `(product_version_id, semantic_fingerprint)`：同一版本內，同一句陳述只會有一行。
- 數值、條件或面向不同，就是不同的事實。所以真正的衝突（同類型、同條件、不同數值）仍然可以並存。
- 刻意不納入指紋的欄位：覆核欄位、信心度、備註、規則範圍、抽取方法。用另一條規則重新抽到同一句陳述，仍然是同一項事實。
- 標準化規則（即 PostgreSQL jsonb 的文字輸出）：
  - object 的鍵會去重，並按長度、再按位元組排序，所以 `{"a":1,"b":2}` 與 `{"b":2,"a":1}` 是同一項事實；
  - **array 保留次序**（例如選項清單、公式運算元），不會被排序；
  - 數字不會改寫：`1` 與 `1.0` 不同。抽取器對整數只輸出整數。
- 碰撞處理：指紋相同但內容不同時，列為阻擋項 `fingerprint_collision`，不會合併。批次的 id 已被另一項不同的事實使用時，列為 `fact_id_conflict`。

### 寫入規則

- 新事實一律是 `needs_review`，沒有覆核者、備註或 supersedes 連結。批次若要求其他狀態或帶有這些欄位，就是阻擋項。
- **已存在的事實（同一版本、同一指紋）會被重用，而且完全不會更新。** 已核准、駁回或被取代的事實，重新匯入後狀態不變，覆核紀錄亦不變。
- 語義改變（新指紋）會成為一項新的 needs_review 事實，舊事實不受影響。**寫入器不會自動取代任何事實**，取代由人手決定。
- 證據只補上缺少的片段（文件、頁碼、原文完全相同才算已存在）：同頁的多個片段都會保留，已有的原文不會被覆寫。
- 來源權威：批次的 `source_authority` 必須等於證據文件支持的等級；已有事實的權威不會因匯入而改變。不一致就是阻擋項 `authority_mismatch`。冊子事實永遠是 `product_summary`。
- 只寫入 `product_facts` 及 `product_fact_evidence`。

### 阻擋項

只要有任何一項，整批都不會寫入，即全有或全無：

| 阻擋項 | 意思 |
| --- | --- |
| `unresolved_insurer`、`unresolved_product`、`unresolved_version`、`unresolved_document` | 找不到保險公司、產品、版本或文件（文件以產品、URL、SHA-256 及 active 識別） |
| `document_product_mismatch`、`document_version_mismatch` | 證據文件屬於另一產品或另一版本 |
| `unknown_fact_type`、`invalid_condition_key` | 事實類型不在 active 詞彙中；條件鍵不是 active 的業務鍵 |
| `invalid_fact` | 欄位形態或允許值不符 |
| `invalid_review_state` | 要求非 needs_review 狀態，或帶有覆核欄位 |
| `no_evidence`、`invalid_evidence` | 沒有證據；頁碼、原文、metadata 不符，或片段重複 |
| `duplicate_fact_in_batch`、`fingerprint_collision`、`fact_id_conflict` | 身份衝突（見上一節） |
| `authority_mismatch` | 權威等級與證據不符 |

### 原子性

- apply 先取得 advisory lock，然後在同一交易內重新解析；有阻擋就拒絕；寫入後執行 `set constraints all immediate`，令延遲的證據及權威檢查在函式內完成。
- 任何錯誤，包括最後一行才失敗，都會令整批回滾。

## 17. 人工覆核流程（#33）

Migration：`20261008120000_product_fact_review_functions.sql`。已授權套用到 Development，從未套用到 Production。

### 動作

| 動作 | 函式 | 條件 | 結果 |
| --- | --- | --- | --- |
| 核准 | `product_fact_review_approve({fact_id, reviewer_id, note?})` | 事實是 needs_review | approved；記錄覆核者、時間及備註（可選） |
| 駁回 | `product_fact_review_reject({fact_id, reviewer_id, note})` | 事實是 needs_review；**備註必填** | rejected；記錄覆核者、時間及備註 |
| 更正 | `product_fact_review_correct({fact_id, reviewer_id, note, value_jsonb, conditions_jsonb, fact_aspect?, approve?})` | 事實是 needs_review 或 approved；**備註必填** | 見下文 |

更正是**一個原子的人手動作**：

1. 建立一項新的 manual 事實（`supersedes_fact_id` 指向原事實），並複製原事實的全部證據。
2. 原事實改為 superseded，其內容完全不變。
3. 只有 `approve = true` 時，新事實才同時核准；否則新事實是 needs_review。

其他規則：

- 已核准的原事實被取代後，仍保留原本的核准者（觸發器禁止更改）；執行取代的人記錄在審計表。
- 更正內容與原事實相同，回傳 `no_change`；與同版本另一項事實相同，回傳 `duplicate_fact`。
- 狀態不能倒退：駁回及被取代是終點，已核准只可以被取代。
- 每個函式都會以 `FOR UPDATE` 鎖定事實，所以兩位覆核者不能同時對同一事實作決定。任何一步失敗，整個動作回滾。

### 審計：`product_fact_review_events`

- 每個決定寫入一行：approve、reject、create_replacement、supersede，連同覆核者、備註、相關事實及時間。
- 同一動作的多行事件以 `seq`（identity）排序：它們的 `created_at` 相同，不可以用 id 排序。
- 只可追加：service_role 只有 SELECT 及 INSERT；觸發器禁止 UPDATE 及 DELETE（包括表擁有者）。
- 被駁回或被取代的事實永遠不會被刪除。

### 讀取

- `product_fact_review_queue`：預設只列 needs_review。
  - 可篩選：產品、類別、事實類型、信心度、狀態（或 all）、推薦用途、是否須條款確認。
  - 排序：hard_filter 先，然後信心度由低至高，再按產品、事實類型、id，結果穩定。
  - `mode = "hard_filter"` 即 **Hard Filter Review**：needs_review，而且 `product_fact_types.recommendation_use = 'hard_filter'`。名單由詞彙表決定，不是寫死在程式中。
- `product_fact_review_detail`：事實、產品、版本、詞彙 metadata、閘門結果、`policy_confirmation_pending`、證據及覆核歷史。
  - 證據包括文件名、類型、頁碼、章節、原文及官方網址。
  - 不包括 Storage 路徑或本機路徑。

### 覆核者身份

- Agent 登入（#52、#54）已存在，但覆核 API 仍只限本機，沒有接上登入身份（review role gate 及 reviewer 身份遷移屬之後的 issue，見 [AGENT_AUTH.md](AGENT_AUTH.md)）。
- `reviewer_id` 是 UUID，由伺服器設定 `PRODUCT_FACT_REVIEWER_ID` 提供，**不接受瀏覽器傳入的值**：請求帶有 `reviewer_id` 會被拒絕（400）。
- 暫不設指向 `auth.users` 的 FK；接入 Auth 後改為由登入身份提供。
- 測試使用固定的合成 UUID。

### 伺服器 API（只限本機）

- 檔案：`web/server/productFactReview.ts`，由 `web/server/vitePlugin.ts` 掛載到 Vite dev／preview 伺服器。
  - **只接受 loopback 連線**。
  - **不是 Vercel function**，`api/` 及 `vercel.json` 都沒有登記它。
  - 在接入登入之前不可部署。
- 路由：

  | 方法 | 路徑 | 請求內容 |
  | --- | --- | --- |
  | GET | `/api/product-facts/review/queue` | 只接受固定參數，全部經過驗證 |
  | GET | `/api/product-facts/review/facts/<uuid>` | — |
  | POST | `…/facts/<uuid>/approve` | `{note?}` |
  | POST | `…/facts/<uuid>/reject` | `{note}` |
  | POST | `…/facts/<uuid>/correct` | `{note, value_jsonb, conditions_jsonb, fact_aspect?, approve?}` |

- 沒有通用 SQL 路由，也沒有更新事實內容的路由。其他方法回覆 405，其他路徑回覆 404。伺服器只會呼叫 5 個固定的資料庫函式。
- 連線沿用 Development 防護：`SUPABASE_PROJECT_REF`、`EXPECTED_SUPABASE_PROJECT_REF` 必須等於 `supabase/development-project.json`，並需要 `SUPABASE_SECRET_KEY`。這些變數只由 `vite.config.ts` 交給伺服器 plugin；瀏覽器 bundle 只會看到 `VITE_*`。缺少設定時，所有路由回覆 503 `not_configured`。
- 錯誤回應只有固定代碼；日誌只記錄代碼及函式名稱，不記錄事實內容、備註或 key。

### 內部覆核頁

- 在本機 dev／preview 伺服器開啟 `#/review`。這是內部工具，不是客戶介面。
- 預設顯示 Hard Filter Review 隊列。
- 每項事實顯示：產品、版本、事實類型、面向、數值、條件、信心度、來源權威、推薦用途、狀態標示（待覆核 NEEDS REVIEW／已核准 APPROVED／已駁回 REJECTED／已被取代 SUPERSEDED）及證據（文件名、頁碼、章節、原文、官方 PDF 連結）。
- 須條款確認而又沒有 contractual 證據時，顯示警示：「此資料來自產品冊子，尚未與保單條款核對；不可視為合約條款。」以及 *Product brochure information has not yet been confirmed against policy provisions.*
- 動作：
  - 核准；
  - 駁回（備註必填）；
  - 更正：結構化編輯 value、conditions 及 aspect，備註必填，可選擇同時核准。
- 原事實永遠不能直接修改。

### 本機使用方法

在 `web/.env.local`（已被 `.env.*` 規則 gitignore）或終端機設定以下變數，然後執行 `npm --prefix web run dev`，再開啟 `http://localhost:5173/#/review`：

- `SUPABASE_PROJECT_REF`
- `EXPECTED_SUPABASE_PROJECT_REF`
- `SUPABASE_SECRET_KEY`
- `PRODUCT_FACT_REVIEWER_ID`（覆核者的 UUID）

**套用這個 migration 及在 Development 實際覆核任何事實，都需要另行批准。**

## 18. 保單條款試行（#34）

只試行一個產品：宏利晉悅自願醫保靈活計劃。用 4 份現行保單條款：智選 0、精選 0、精選 22,800、優選 0 港元自付費。ManuPremier 沒有公開保單條款，所以不納入。

### 文件模型

- **manifest：** 每份文件可加兩個可選欄位：
  - `language`：`zh-HK` 或 `en-HK`；
  - `scope`：`plan_option`、`deductible {amount, currency}`、`certified_plan_number`。
  - 驗證是嚴格的：未知欄位、非整數金額、未列出的貨幣都會被拒絕。同一產品內不可有兩份類型、語言及 scope 都相同的文件。
  - 舊文件不用改。
  - scope 只是文件資料，不是產品分類，也不是產品版本。
- **importer：**
  - 文件類型以 manifest 為準。
  - 會用 PDF 文字核對：
    - 語言；
    - 計劃：保障表標題「產品名稱(計劃)」；
    - 自付費：「自付費 金額 貨幣」。
  - 不符或無法確認時，阻止寫入資料庫（`scope_conflict`、`scope_unverified`、`language_conflict`）。
  - PDF 文字沒有印出認可計劃編號，這是容許的，因為編號來自官方產品頁。
  - 計劃代碼與印刷名稱的對照記在 `scripts/product_ingestion/manulife/plan_options.py`，按產品分開。
- **Catalog writer：**
  - 只有產品冊子（`VERSION_DOCUMENT_TYPES`）決定版本名稱，也只有它需要 MKT 編號。
  - 保單條款掛在同一版本。它自己的編號或認可計劃編號不會變成 product_version。
  - 文件身份是 `source_url` + SHA-256 + manifest 資料。
- **資料庫：** 不用改 schema。一個版本本來就可以有多份文件，scope 不另設欄位。

### 抽取（`python -m scripts.product_ingestion.facts.policy_provisions --product <slug>`）

- 只抽取能確認或挑戰冊子事實的條文：
  - 寬限期、冷靜期、續保、保費調整；
  - 投保前已有病症、等候期、先天性疾病；
  - 自付費、每年及終身限額、病房、地域；
  - 保障項目限額、索償期限、終止、自殺條款、一般不保事項、健康折扣、限額重置。
- 每條規則聲明自己的範圍，並以載入的文件核對：
  - **product：** 所有文件相同，不加條件；
  - **plan：** 同一計劃的文件相同，加 `plan_option`（印刷名稱）。所有計劃都相同時，連計劃條件也不加；
  - **variant：** 每份文件不同，加 `plan_option` + `deductible_amount` + `deductible_currency`。
  - 文件與聲明不符時，退回 variant 範圍並在報告列出，不會自行取捨。
- `source_authority` 只由證據文件的類型決定，所以這裡全部是 contractual，從不按字眼判斷。所有事實都是 `needs_review`。
- PDF 用相容漢字（例如 U+F9D1 六）時，比對前會先轉成標準字。證據仍保留原文。
- 輸出到 `data/staging/policy-facts/`（已 gitignore）。不寫資料庫，不連網，不用 AI。

### 比對（`policy_compare.py`）

**分類：**

| 分類 | 意思 |
| --- | --- |
| CONFIRMS | 同一事實、同一範圍、數值相同 |
| REFINES | 條款數值包含冊子數值並補充細節；或該文件的自付費是冊子所列選項之一 |
| CONFLICTS | 同一事實、同一範圍，但數值實質不同 |
| NEW_CONTRACTUAL_ONLY | 冊子沒有同類事實 |
| UNMATCHED | 冊子有同類事實，但計劃或地區範圍不能自動對應 |

**對應規則：**

- 事實身份 = 類型 + 面向 + 識別條件。
- 範圍條件：
  - `plan_option`、`region_zh`。冊子事實沒有計劃條件，即代表所有計劃都適用。
  - 自付費條件比對時不理會，因為冊子從不按自付費列事實。

**建議動作（只是建議，從不套用）：**

- CONFIRMS：把條款證據加到原有的冊子事實。冊子證據保留，來源權威要在同一 transaction 升為 contractual。不可新增一項重複事實，因為語義指紋是唯一的。
- 其他分類：建議另立一項 needs_review 事實。
- 任何建議都不核准，也不取代原有事實（`supersedes_fact_id` 永遠是 null）。

### 詞彙

- 本機詞彙新增兩個條件：`deductible_amount`（integer）及 `deductible_currency`（enum），共 29 個條件。
- `normalise_conditions` 要求兩者同時出現（#34.1）：
  - `deductible_amount` 必須是 ≥ 0 的整數。0 也要寫出，不可省略；不接受字串或 boolean。
  - `deductible_currency` 必須是三個大寫英文字母的貨幣代碼，例如 `HKD`；不接受 `HK$` 或 `港元`。
  - 語義指紋會隨金額及貨幣不同而不同，但 key 的次序不影響指紋。
- 資料庫只檢查條件 key 是否在詞彙內，不檢查數值類型。這是已知缺口：數值類型只由 application 端（`normalise_conditions`）把關。
- Development 詞彙仍然是 27 個。要寫入條款事實前，須另行批准詞彙的 dry-run 及 apply。

### 覆核頁

- 證據分組顯示：產品冊子在前，保單條款在後。
- 另顯示條款核對狀態：

| 中文 | 英文 |
| --- | --- |
| 未經保單條款核對 | BROCHURE ONLY |
| 保單條款已確認 | CONTRACTUAL CONFIRMED |
| 保單條款補充細節 | CONTRACTUAL REFINEMENT |
| 保單條款與冊子不符 | CONTRACTUAL CONFLICT |
| 只見於保單條款 | CONTRACTUAL ONLY |
| 須人工核對 | NEEDS ALIGNMENT |

- 這些狀態不等於核准。
- REFINES 及 CONFLICTS 是兩項事實之間的關係。資料庫暫時沒有地方記錄這種關係，所以目前只來自本機比對結果。

## 19. 條款確認、事實關係及來源權威審計（#34.2）

Migration：`20261009120000_product_fact_contractual_workflow.sql`。所有函式都只供 service_role 使用（SECURITY INVOKER，search_path 為空）。錯誤沿用 `product_fact_review:<code>` 格式。

### CONFIRMS：同一事實加入條款證據

使用 `product_fact_confirm_contractual`，**不會新增事實**。

**請求欄位：**

- `fact_id`、`product_document_id`；
- `evidence`：1–20 段，每段有頁碼及原文；
- `expected`：呼叫者讀到的 `fact_type`、`category`、`fact_aspect`、`value_jsonb`、`conditions_jsonb`；
- 可選：`actor_id`、`reason`、`correlation_id`。

**步驟：**

1. 鎖定事實。
2. 狀態只可以是 `needs_review` 或 `approved`。
3. `expected` 的語義指紋必須等於資料庫中的指紋，否則 `semantic_mismatch`。
4. 文件必須是同一產品、同一版本的有效 policy_provisions 文件。不符時分別回覆 `not_contractual`、`wrong_product`、`wrong_version`、`document_inactive`。
5. 加入證據；完全相同的片段會略過。
6. 先寫一個 `contractual_evidence_attached` 事件，再把來源權威升為 contractual。
7. 整個過程在一個 transaction 內完成。

**不變的部分：** 內容、指紋、`review_status`、覆核者、覆核時間及備註都不變。已核准的仍是已核准，待覆核的仍是待覆核，也不會產生覆核事件。

**重複執行：** 同一請求再做一次，回覆 `already_confirmed`。不會新增證據或事件，`updated_at` 也不變。若已是 contractual 的事實再加入不同證據，回覆 `evidence_added`，並記錄一個舊權威與新權威相同的事件。

### REFINES／CONFLICTS：`product_fact_relations`

使用 `product_fact_relate`。

| 關係 | 方向 | 條件 |
| --- | --- | --- |
| refines | source = 補充細節的條款事實，target = 原有事實 | source 必須是 contractual |
| conflicts | 不分方向，按 id 排序存成一行 | 至少一方是 contractual |

**規則：**

- 同一對事實不論方向只可有一個關係（`least`／`greatest` 唯一索引）。
- 不可關聯自己，不可跨版本（觸發器也會檢查）。
- 只可關聯 `needs_review` 或 `approved` 的事實。
- 不會改變任何一方的狀態、權威或內容，也不會取代任何事實。
- 關係只可新增，不可修改或刪除。要解決衝突，就駁回或取代其中一項事實。

`supersedes_fact_id` 不用於這些關係，它仍然只代表覆核更正後的取代。

### 衝突閘門

- `product_fact_contractual_gate(fact_id)`：當事實參與一個雙方都仍是 `needs_review` 或 `approved` 的 conflicts 關係時，回覆 `contractual_conflict`，否則回覆 `clear`。
- `product_fact_contractual_conflicts({product_slug?})`：列出所有未解決的衝突。

這只是閘門的定義，未有推薦邏輯。

### 來源權威審計：`product_fact_authority_events`

- **記錄內容：** 事件類型、舊權威、新權威、條款文件、加入的證據 id、執行者（`reviewer` 或 `system`）、原因、`correlation_id`、`transaction_id`、`seq`。
- **安全網：** 不經 RPC 而直接改動來源權威時，觸發器也會記錄一個系統事件 `authority_changed`。來源權威仍然不能高於證據所支持的級別（#31 的提交檢查）。

### 權限

- 兩個新表都只可追加：service_role 只有 SELECT 及 INSERT；連表擁有者也不能 UPDATE、DELETE 或 TRUNCATE，觸發器會拒絕。
- RLS 已啟用，沒有政策；anon 及 authenticated 沒有任何權限。
- 觸發器函式不授予任何角色。

### 覆核頁

覆核詳情（`product_fact_review_detail`）新增三項，原有欄位全部不變：

- `relations`：這項事實的所有關係；
- `history.authority_events`：來源權威紀錄；
- `metadata.contractual_gate`：衝突閘門狀態。

覆核頁按以下次序決定顯示的狀態：先看衝突閘門，再看 refines 關係，最後看證據類型。有衝突時顯示阻擋警示。覆核頁仍然沒有寫入條款資料的功能。

## 20. 寫入器支援保單條款事實（#34.3）

### 兩種輸入

`write_facts` 有兩種輸入，要明確指定，不會合併：

- **產品冊子（預設，行為不變）：** `--facts data/staging/product-facts`，處理全部冊子事實。
- **保單條款：** `--policy-facts data/staging/policy-facts/<slug>.json`，可加 `--comparison`（預設為同目錄的 `<slug>-comparison.json`），以及可重複的 `--select <fact_id>`。
  - 檔案不存在或格式錯誤，都會被阻止。
  - `--select` 只可配合 `--policy-facts` 使用；`--facts` 與 `--policy-facts` 不可同時使用。

### 挑選事實

- 只有被選中的事實及其證據會進入批次；不寫 `--select` 就是檔案內的全部事實。
- 選中的 id 必須在檔案中剛好出現一次。重複、找不到或結果為空都會被阻止。
- 事實 id 是確定的：`db_records.policy_fact_id` 即 `fact_id`，是以 slug、版本、類型、條件及數值計算的 uuid5。重新抽取會得到相同的 id。

### 證據文件的對應

`db_records.transform_policy` 把每段證據按 `source_url` 對應到 catalog 批次中該產品剛好一份文件，並要求 SHA-256 及文件類型都相同。不會只按檔名對應。

### 來源權威：只有一條規則

- `vocabulary.strongest_authority` 是唯一的對照表，由文件類型決定權威。
- `vocabulary.authority_problem` 檢查權威是否等於證據所支持的級別；高於或不符都會被阻止。
- 冊子模式、條款模式及抽取都用同一條規則；資料庫仍會最後把關。

### 按比對分類處理

| 分類 | 處理 |
| --- | --- |
| REFINES、NEW_CONTRACTUAL_ONLY、CONFLICTS | 匯入為新事實：contractual、needs_review |
| CONFIRMS | 阻止（`confirm_requires_confirmation_rpc`），要改用 `product_fact_confirm_contractual` |
| UNMATCHED | 阻止（`unmatched_requires_human_classification`），先由人分類 |
| 不在比對結果中 | 阻止 |

### 寫入器不做的事

寫入器只呼叫 `product_facts_plan_import` 或 `product_facts_apply_import`。它不會建立關係（關係用 `product_fact_relate`），不會核准，也不會取代任何事實。

### 測試

`tests/fixtures/product-facts/policy-writer-batch.json` 由 `python -m tests.product_facts_synthetic --write` 產生。Python 測試（`tests/test_write_facts_policy.py`）及 PGlite 測試（`web/db/productFactsPolicyImport.test.ts`）共用這份資料。

## 21. 批量匯入條款事實（#34.4）

工具：`python -m scripts.product_ingestion.facts.policy_bulk`。

### `manifest`（只在本機執行）

- 把未處理的比對結果固定成一份 manifest：`data/staging/policy-facts/<slug>-bulk-manifest.json`。這份檔案已被 gitignore，因為內含 PDF 原文。
- 已完成的案例要用 `--completed` 逐一列明，並記錄在 manifest 中。
- 內容：
  - **CONFIRMS：** 目標事實的內容及語義指紋，每份條款文件各一次呼叫（保留所有不同的片段）。
  - **REFINES／CONFLICTS：** 新事實 id、指紋、證據數目，以及唯一一個目標事實。
  - **NEW_CONTRACTUAL_ONLY：** 新事實 id、指紋、證據數目。
  - **UNMATCHED：** 原因、條款原文及冊子候選事實，狀態為 awaiting_human_classification。UNMATCHED 不會進入任何批次。
  - 各輸入檔案的 SHA-256，以及每個批次的預期改動。
- 同樣的輸入一定得到同樣的 manifest。
- `db_records.semantic_fingerprint` 用與資料庫相同的方法計算指紋（jsonb 文字格式加 sha256）。已用 Development 全部事實核對。

### 批次

- **CONFIRMS：** 同一事實類型放在一起，每批最多 8 項。
- **REFINES：** 每批最多 7 項，先匯入事實，再建立關係。
- **NEW：** 每批最多 10 項，而且證據不超過 80 段。

### `run --manifest … --batch <id> [--apply]`（Development）

- 每次只執行一個批次，沒有「全部執行」。
- 不加 `--apply` 時只讀取及做 dry-run。
- 寫入前，逐項讀取實際狀態：
  - 未處理或已完成都屬正常；只做了一部分的 CONFIRMS 會從缺少的片段繼續。
  - 內容或權威不同、有不在 manifest 的條款證據、同一 id 已有內容不同的事實、目標事實狀態不符，都會在寫入前停止。
- 寫入後檢查：
  - 數目等於寫入前加上預期改動；
  - 覆核事件、文件及 source 數目不變；
  - 批次以外的事實及證據完全不變；
  - 每項都已完成。
- 只使用 `product_fact_confirm_contractual`、`write_facts` 及 `product_fact_relate`，不會直接用 SQL 寫入。
- 開始前會檢查 manifest 記錄的輸入檔案 SHA-256。檔案若有改動，就會停止。

## 22. 人工分類 UNMATCHED（#34.5）

### 決定紀錄

- 人工分類記錄在 `data/catalog/policy-classifications/<slug>.json`，會 commit，方便審閱。
- 每項記錄包括：條款事實 id、原本的分類（`from_class`）、新分類（REFINES、CONFLICTS 或 NEW_CONTRACTUAL_ONLY）、目標冊子事實、狀態（`proposed` 或 `approved`）、信心度、理由及出處頁碼。

### 運作

- `policy_compare.compare(…, classifications)`：
  - 只有 `approved` 的記錄才會改變分類。
  - `proposed` 的記錄只會在比對結果旁顯示（`proposed_classification`），不影響任何結果。
- 以下情況都會被拒絕：
  - 規則現時給出的分類與 `from_class` 不同（記錄已過時）；
  - 目標不是該產品的冊子事實；
  - 欄位格式不符；
  - 記錄所指的事實不在條款檔案中。
- `policy_provisions` 預設讀取上述檔案；也可以用 `--classifications` 指定其他檔案。

### 批量工具

`policy_bulk manifest --completed-from-manifest <較早的 manifest>`：把一份已全部套用的 manifest 中所有事實視為已完成，新的 manifest 就只包含新增的工作。

### VHIS 的 5 項（現時狀態：approved，已匯入 Development）

5 項全部由產品負責人批准為 REFINES，已經匯入 Development，並各自建立 refines 關係。詳細理由見決定檔案。

- **地域範圍（智選、精選）：** 條款與冊子對「亞洲」的釋義相同（條款第 37 頁、冊子註 5），都包括澳洲及新西蘭。條款另外列出了個別保障項目的地域例外。
- **病房級別（智選、精選、優選）：** 條款把冊子表格中兩行合併成一條規則說明。冊子第 19 頁的保障表也列明「亞洲以外（只適用於急症治療）」及「美國（只適用於急症治療）」所適用的病房，與條款相同。

### 另一項發現：冊子抽取遺漏了兩行

冊子的病房表格有「亞洲以外／美國（只適用於急症治療）」兩行，冊子事實沒有抓取到。

- 已匯入的冊子病房事實內容仍然正確，只是範圍較窄。
- 如要補上，需要另行修正冊子抽取，會新增冊子事實。

## 23. 覆核決定必須留下審計事件（#46）

Migration：`20261010120000_product_fact_review_audit_enforcement.sql`。**只在本地，尚未套用到 Development；從未套用到 Production。**

### 問題

service_role 對 `product_facts` 有 UPDATE 權限（覆核函式是 SECURITY INVOKER，以呼叫者身分執行），而 `product_facts_guard`（#31）只檢查狀態轉換是否合法。所以經 Data API 直接 UPDATE，就可以核准、駁回或取代一項事實，而不寫入 `product_fact_review_events`。

### 資料庫層面的保證（commit 時檢查，雙向）

1. **事實 → 事件：** `review_status` 的每一次改變，以及插入取代事實（`supersedes_fact_id`），都必須在同一個 transaction 內有**一筆而且只有一筆**對應事件：

| 轉換 | 事件 | 對應條件 |
| --- | --- | --- |
| needs_review → approved | `approve` | `reviewer_id` = `reviewed_by` |
| needs_review → rejected | `reject` | `reviewer_id` = `reviewed_by` |
| needs_review → superseded | `supersede` | `reviewer_id` = `reviewed_by`；`related_fact_id` = 取代事實 |
| approved → superseded | `supersede` | `related_fact_id` = 取代事實（原核准者保留在事實上） |
| 插入取代事實 | `create_replacement` | `related_fact_id` = 原事實 |

2. **事件 → 事實：** 覆核事件只可以在作出對應改變的同一個 transaction 內寫入，即該事實在這個 transaction 內被寫過，而且現時處於事件所記錄的狀態。

「同一個 transaction」以資料行的 `xmin` 與目前的 transaction id 比較。Data API 每個請求就是一個 transaction，所以單獨的 UPDATE，或單獨插入一筆事件，都無法滿足另一邊的條件，會在 commit 時被拒絕（23514）。覆核函式在同一次呼叫內寫入兩者，行為不變。檢查延後到 commit，所以函式內寫入的先後次序不受影響。

### 結果及限制

- `product_fact_review_approve`、`_reject`、`_correct` 不變，每個決定仍然只寫一筆事件；更正仍然是「取代事實＋原事實 superseded」。
- 寫入工具及條款確認（只改 `source_authority`）都不改 `review_status`，也不寫覆核事件，所以不受影響。
- **#31 的「只有備註、沒有取代事實」的 superseded 不再可行。**這個做法沒有覆核函式，也沒有對應的事件類型。如日後需要，應另加函式及事件類型。
- **在 subtransaction 內作出的改變會被拒絕（fail closed）**，即 savepoint 或 PL/pgSQL exception block 內的改變，因為資料行帶的是 subtransaction id。覆核函式都沒有使用 subtransaction。
- 仍然可以做到的：持有 service_role 的人用直接 SQL 連線，在一個 transaction 內自行寫入**相符**的事件及改變。這時狀態與審計一致，正是這次要保證的事。Data API 無法做到，因為它一次只執行一個操作。
- 對一項較早已核准、而本 transaction 又寫過的事實（例如同時做了條款確認），在同一個直接 SQL transaction 內補一筆相同核准者的 `approve` 事件，不會被拒絕。這同樣不能經 Data API 做到。
- 沒有改動任何表、資料行、權限或現有函式。兩個新的觸發器函式對 public、anon、authenticated 及 service_role 都撤銷了 EXECUTE。

### 測試

- `web/db/productFactReviewAudit.test.ts` 覆蓋：
  - 直接 UPDATE 改為 approved／rejected／superseded 被拒絕；單獨插入取代事實或事件被拒絕；事件與改變不相符或重複被拒絕；subtransaction 被拒絕；
  - 覆核函式各只寫一筆事件；更正的兩種情況；rollback 不留下改變或事件；條款確認不受影響；權限。
- 原先以直接 UPDATE 測試 #31 guard 的測試，改用 `web/db/reviewPath.ts`，即「改變＋事件在同一 transaction」的受控路徑；檢查的轉換規則不變。

### 不在 #46 範圍內（維持延後）

推薦閘門合併衝突及 REFINES；指紋的數字格式（2 對 2.0）；本機覆核 API 的 CSRF 加固；catalog apply 會把 metadata 覆寫為 null；`product_fact_review_events` 沒有 TRUNCATE 觸發器；資料庫層面的條件值類型；冊子遺漏的 3 行急症病房；`product_catalog_set_updated_at` 的 PUBLIC EXECUTE。

## 24. 產品發佈關卡（#66）

Migration：`20261012120000_product_catalog_review_functions.sql`。產品可用於配對（`docs/ARCHITECTURE.md`「產品配對」）需要三項人手決定：事實覆核（第 17 節）、**產品在售狀態**及**版本發佈**。後兩項以前只能直接 UPDATE，沒有證據及覆核者核對；現在只經以下函式（只有 service_role 可執行）：

| 函式 | 請求 | 規則 |
| --- | --- | --- |
| `product_status_plan`／`product_status_apply` | `{product_id, reviewer_id, status, note, evidence_url?, evidence_checked_on?}` | status 為 draft 以外時，必須有 `evidence_url`（保險公司官方網域的 https 頁面）及 `evidence_checked_on`（人手查核的日期，不可是將來）；改回 draft（即「未確認」）可以沒有證據，用作撤回 |
| `product_version_publish_plan`／`product_version_publish_apply` | `{product_version_id, reviewer_id, note, effective_from?}` | 版本須為 draft／needs_review；同一產品不可已有另一個 published 版本；`approved_by` = 覆核者、`approved_at` = 現在；`effective_from` 只在有文件證據時提供，**不會自動補日期** |
| `product_version_archive_apply` | `{product_version_id, reviewer_id, note}` | 只限 published → archived；即撤回發佈 |

- **覆核者必須是真人帳戶**：`reviewer_id` 必須是 `agent_profiles` 中 active 的 admin 或 manager。沒有機器覆核者；自動化流程不可以自行作出決定，亦不可以任何人的身份作出對方沒有明確作出的決定。
- **決定依據及錄入方式（#70，migration `20261013120000_product_catalog_review_basis.sql`）**：每筆事件記錄 `decision_basis` 及 `recorded_via`。
  - `decision_basis = official_page_checked`（預設）：有人在 `evidence_checked_on` 查核了 `evidence_url`。
  - `decision_basis = reviewer_attestation`：覆核者在 `evidence_checked_on` 那天作出確認；`evidence_url` 是目錄記錄的官方頁面，**不表示**當天有人瀏覽該頁。
  - `recorded_via = reviewer`（預設）：覆核者自己錄入。`operator_on_reviewer_instruction`：由其他人（例如自動化流程）按覆核者明確的指示錄入覆核者本人的決定；備註必須寫明。本機覆核 API 不接受 `recorded_via`（一律為 reviewer）。
- **備註必填**；每次 apply 在同一 transaction 寫入一筆 `product_catalog_review_events`（append-only，表擁有者亦不能 UPDATE／DELETE／TRUNCATE；service_role 只有 SELECT／INSERT，沒有 MAINTAIN）。
- **可重跑、不重複**：plan 只回傳差異，不寫入；已經是目標狀態時 apply 回傳 `no_change`，不再寫事件。
- **不改事實**：這些函式不碰 `product_facts` 及其覆核狀態。
- 拒絕代碼：P0001 `product_catalog_review:<code>`——`invalid_request`、`not_found`、`reviewer_not_authorized`、`note_required`、`evidence_required`、`evidence_not_official`、`invalid_state`、`another_version_published`、`no_change`。

### 本機覆核 API

與第 17 節相同的本機伺服器（只限 loopback、不部署），覆核者同樣來自 `PRODUCT_FACT_REVIEWER_ID`：該 UUID 必須是 active admin／manager 的 `agent_profiles.user_id`，否則資料庫回應 `reviewer_not_authorized`（403）。

| 方法 | 路徑 | 內容 |
| --- | --- | --- |
| POST | `/api/product-facts/review/products/<uuid>/status` | `{status, note, evidence_url?, evidence_checked_on?, plan?}` |
| POST | `/api/product-facts/review/versions/<uuid>/publish` | `{note, effective_from?, plan?}` |
| POST | `/api/product-facts/review/versions/<uuid>/archive` | `{note}` |

`plan: true` 只回傳差異。請求帶有 `reviewer_id` 會被拒絕（400）。

### 覆核者的順序（每款產品）

1. 以 `npm --prefix web run dev` 開 `#/review`，在 Hard Filter Review 逐項核准、駁回或更正該產品的硬性條件；先看 `scripts/product_ingestion/facts/machine_verify.py` 的報告（`needs_attention` 的項目先看原頁）。最少要核准投保年齡，否則配對結果最多是「需確認」。
2. 在官方產品頁確認在售，記下網址及查核日期，先以 `plan: true` 呼叫 status，再 apply `active`。
3. 確認適用的版本（文件編號），先 plan 再 publish；只在文件寫明生效日時提供 `effective_from`。
4. 開 Production「候選比較」核對結果；需要撤回時 archive 版本，或把 status 改回 draft。

### 機器核驗（`machine_verify.py`）

唯讀，不寫資料庫、不核准任何事實。對匯出的硬性條件事實逐項核對：本機官方 PDF 的 SHA-256 與資料庫相同、官方網域、證據原文在所記錄的頁、數值中的數字出現在證據原文、須條款確認的閘門、未解決衝突及附帶條件。結果只有 `machine_consistent` 及 `needs_attention`，兩者都**不是**覆核決定：前者只代表原文與數字對得上，不代表表格的欄位對應正確。

## 25. 機器核驗（#73）

Migration：`20261014120000_product_fact_machine_verification.sql`。政策、規則及失效條件見 [VERIFICATION_POLICY.md](VERIFICATION_POLICY.md)。

| 物件 | 作用 |
| --- | --- |
| `product_fact_machine_verifications` | append-only 機器判定：`result` verified／refuted／exception、原因、證據位置、事實指紋、文件 hash、政策及核驗程式版本 |
| `product_version_machine_checks` | append-only 產品層面檢查（例如概覽表有行而沒有事實） |
| `product_fact_approval_withdrawals` | append-only 人工核准撤回（只限 active admin 授權） |
| `product_fact_machine_status`（view） | 每項事實最新的機器記錄及其是否仍然有效 |
| `product_fact_usability`（view） | 每項現行事實的依據：`human_review`、`machine_verification` 或沒有 |
| `product_version_readiness(id)`／`product_version_readiness_status`（view） | 發佈與目錄載入共用的資格規則 |
| `product_fact_machine_verify_record`、`product_version_machine_check_record`、`product_fact_approval_withdraw`、`product_version_machine_publish_apply` | service_role 寫入；拒絕代碼 `product_fact_machine:<code>`（`policy_version_mismatch`、`content_mismatch`、`document_changed`、`document_not_found`、`not_ready`、`no_change`…） |

- `product_versions.publish_basis`（`human_review`／`machine_verification`）及 `machine_policy_version`；發佈關卡改為：有真人 `approved_by`，或依機器政策發佈而沒有 `approved_by`。
- `product_catalog_review_events`：機器決定的 `reviewer_id` 為 NULL，`decision_basis = machine_verification_policy`、`recorded_via = machine`；其他決定必須有覆核者（資料庫檢查）。
- 人工發佈現在亦須產品在售及投保年齡可用。
- 目錄載入（`web/server/productCatalog.ts`）讀 `product_fact_usability` 決定哪些事實可用，讀 `product_version_readiness_status` 決定已發佈版本是否仍可使用；每項事實在畫面標示「人工覆核」或「機器核驗（政策、核驗程式版本）」。

## 26. 最低保費矩陣及共用的可用來源規則（#76）

### 繳費模式與最低保費（現有 fact schema，不需擴充）

儲蓄計劃「計劃概覽」的「保費繳付方式 ‖ 最低保費要求」一行，按繳費年期分欄、按繳費模式分子行。整付保費欄是一個合併儲存格，以「（整付保費）」標示。這個關係用兩種現有事實表達：

| 事實 | 條件 | 值 | 意思 |
| --- | --- | --- | --- |
| `premium_frequency` | `premium_payment_term`（`3_years`…） | `{"options": ["annual", "semi_annual", "quarterly", "monthly"]}` | 該繳費年期可選的繳費模式（子行標籤，按原文次序） |
| `premium_frequency` | `premium_payment_term: single` | `{"options": ["single"]}` | 整付：一次過繳付，不屬任何子行 |
| `minimum_premium` | `premium_payment_term` ＋ `payment_frequency` | `{"options": [{"amount", "currency"}, …]}` | **每期**最低保費（例如每月一期），每個保單貨幣各一個金額，照印出的數字 |
| `minimum_premium` | `premium_payment_term: single` | 同上 | 整付保費的最低金額 |

- 金額**不換算**：各幣種是原文分別列出的門檻，不是匯率換算。每月的最低保費不是年保費，也不會乘以 12。
- 最低保費只供顧問參考（`recommendation_use = human_review_required`），不是硬性篩選，也不會與客戶預算比較。配對結果仍然寫明「未經正式報價，保費及負擔能力尚未評估。」畫面以 `web/src/domain/factText.ts` 重述（例如「3年繳費，每月繳付：每期最低保費（每月一期） 315美元／…」）。
- 匯入：`category_rules.minimum_premium_matrix` 由同一行產生兩種事實。證據原文必須是該頁的原文：3年／5年欄引「保費繳付方式最低保費要求每年」，整付欄引合併儲存格全文；欄及子行記在 notes 及機器核驗的位置內。重複匯入由 `(product_version_id, semantic_fingerprint)` 唯一索引擋住。

### 可用來源（migration `20261015120000_product_fact_usable_source.sql`）

`product_fact_usability` 新增三欄（原有欄位不變）：

| 欄 | 意思 |
| --- | --- |
| `source_usable` | `product_fact_has_usable_source(id)`：最少一項證據有頁碼及原文，而所屬文件屬同一產品、仍然有效（active）、有 SHA-256，網址是保險公司官方網域（`product_official_url`，與 `isOfficialUrl` 相同） |
| `gate_use` | `product_fact_recommendation_gate` 在有依據時的結果 |
| `usable` | 有依據（人工核准或有效機器核驗）**而且** `source_usable` **而且** `gate_use <> 'blocked'` |

`product_version_readiness` 改用 `usable` 計算：投保年齡須 `usable` 而且 `gate_use = hard_filter_candidate`；不可用的硬性條件都算待核驗；衝突只計可用的一方。結果多了 `decided_without_usable_source`（有決定但沒有可用來源的硬性條件數目）。兩個發佈函數及目錄載入都讀同一規則：

- 人工核准的證據文件停用後，決定本身保留（`review_status` 及稽核記錄不變），但不再可用。新發佈會被拒絕：人工發佈為 `invalid_state`，機器發佈為 `not_ready`。
- 已發佈的版本不會被改寫，但 readiness 會出現 `entry_age_not_usable`（若投保年齡失去來源）或 `open_hard_conditions`。目錄載入按既有規則處理：前者排除為 `not_ready`；後者在配對中顯示「需確認」（原因 `no_usable_source`）。
