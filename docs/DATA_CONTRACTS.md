# 初步資料契約

這些 JSON 範本是收集格式，並非完整資料庫或已批准的正式需要分析表。所有金額需清楚標記幣種，月／年收入不可混用。空白範本使用 null 表示未知。

## Product

`product_id` 是本系統 ID；`insurer_product_code` 才是官方代碼，沒有官方資料就留空。產品身份包含 insurer、market、category、version 和 sales_status（unknown / active / withdrawn）。`source_ids` 列出版本對應的文件。`review_status` 是 pending / verified；verified 必須填核對人與日期。

資料齊全且獲審核之前，不可進入正式候選方案。系統需再確認在售狀態、新舊版本衝突與市場適用性；verified 不代表永遠有效。

## Source

每個來源有 `source_id`、產品 ID、文件類型、官方網址、文件版本、取得日期和 `page_or_section`。PDF 保存於批准的文件系統，用 `storage_reference` 記錄位置及 SHA-256 校驗值；不將內部或客戶文件放進 Git。取得日期不能代替文件版本日期。

## Fact

每項事實獨立保存 `field`、`value`、`unit`、`source_id`、`page_or_section`、verification metadata。例如最低保費的 value 是數字、unit 是「HKD/year」。年齡須同時記錄 actual age／age next birthday 等官方基準。範本未填的事實 status=unknown，value=null；已知的事實不能缺少來源定位。填入但未覆核使用 pending；正式匹配僅使用 verified。

解說引用應保留 source_id 與定位。對互相衝突的資料，停止受影響規則並請經理核對；不能讓 AI 自選看起來合理的數值。

## Client（目前只允許虛構案例）

使用 `case_id`，不收姓名、電話或身份證。區分可持續預算、風險意願（risk_tolerance）和財務損失承受能力（loss_capacity）。`sex` 為 male（男）、female（女）或 null（未知），只手動記錄，不推斷、不用於生成保費或核保結論。按正式投保文件所需資料確認，不能直接以稱謂或外觀代填。

`existing_coverage_status` 明確記錄 unknown（未確認）、none（確認沒有保障）或 some（有保障）。unknown 必須配合 `existing_coverage=null`；none 必須配合 `[]`；some 必須配合清單，可暫為 `[]`，這時表示「有保障、詳情待補」，不可當成沒有保障。移除最後一項只清空明細，仍保留 some；需要經理另行選擇狀態。切換至 unknown 或 none 會清除明細。所有摘要及展示必須同時讀取狀態及明細。`health_summary=null` 表示未收集，不能當成健康或可承保。`existing_coverage` 每項需有 `coverage_type`、`source`（personal / employer）、`sum_assured` 及 `currency`；保額未知填 null。

`scenarios` 標記案例用來測試的情境，只可使用 `scripts/validate_data.py` 列出的標籤。`draft_analysis` 只可包含 status、label、reviewed_by、reviewed_at、follow_up_questions、needs_priority、candidate_directions、not_suitable_directions 及 open_items。status=draft 時 label 必須是「草稿，待經理覆核」且不可填核對人；manager_reviewed 必須填核對人與日期。候選方向只寫產品類別和理由，不可寫保費、回報或百分比。

`synthetic=true` 是目前檢查器要求，但不能證明資料真的虛構；提交前仍須人工 review。正式應用的 schema、權限、留存與敏感資料檢查另見後續 issue。

## 產品資料待整理區（Staging）

`data/staging/products/` 每個檔案是一款產品：`product`、`sources`、`facts`。這裡是未經人手核對的抽取結果，**不是正式 catalog**，不可用於配對或展示。正式 catalog 放在 `data/catalog/products/`，沿用以上 Product／Source／Fact 規則，目前為空。

待整理區的規則比 catalog 更嚴格地要求可追溯性，但容許暫時沒有官方網址：

- **product**
  - 必須有 `plan_role`（base／rider／unknown）及 `version_conflicts`。
  - 沒有繁體正式名稱時填 `name_source`，即來源上印的名稱，`name_zh_hk` 留空。
  - `review_status` 必須是 pending，`sales_status` 必須是 unknown；文件日期不代表在售。
- **source**
  - 記錄原檔名、語言、頁數、文件版本、SHA-256 及 `storage_reference`（本地檔案標為 `unapproved-local`）。
  - `official_url` 在人手比對文件編號前必須為 null。候選網址放在 `candidate_official_urls`（`verified: false`）。
  - 比對後才可把 `official_url_status` 改為 matched，並填 `url_verified_by`／`url_verified_at`。
- **fact**
  - 每項記錄 `pdf_page`（PDF 頁碼，不可超出頁數）、`printed_page`（印刷頁碼，看不到時為 null）、`section`、`page_or_section`、`extraction`（text／page_image）及 `conditions`。
  - 有條件的保障必須把條件寫入 `conditions`，不能寫成無條件保障。
  - 狀態只可為 pending 或 unknown，不可填核對人。unknown 的 value 及 pdf_page 為 null，並在 notes 寫明缺少甚麼。
  - `field` 必須在 `scripts/validate_products.py` 的允許清單內。保費、保費率、回報、內部回報率、核保結果、適合度及推薦類欄位一律拒絕；文件中的保費表及說明例子只以 `premium_table_reference`／`illustration_reference` 記錄頁碼。
- **跨檔案**
  - product、source、fact 的 ID 不可重複；相同 SHA-256 的檔案不可當作兩份證據（除非以 `duplicate_of` 標明）；同一產品名稱不可出現在兩個 product_id。
  - 同一產品不同文件版本的同一欄位數值不同時，必須在 `version_conflicts` 宣告為 `needs_review`，不能自動合併或覆蓋。

待整理區資料移入 catalog 前，須完成人手核對及官方來源配對；`validate_products.py` 以原有 catalog 規則驗證 catalog，不會為待整理區放寬。

## Recommendation（後續實作）

應記錄客戶 snapshot、產品版本、觸發規則、待確認項目、引用及經理覆核。保費只來自正式報價或有版本的獲授權計算器。無報價時顯示「待正式報價」，不能生成預估數字。排序需可解釋，未經校準不顯示「92%適合」等數值。

## 目前驗證範圍

`scripts/validate_data.py` 檢查範本必要欄位、ID 唯一性、來源關係、頁碼定位、審核狀態、未知值與虛構個案標記，以及至少 10 個案例、情境覆蓋和草稿分析格式。尚不是正式 schema 驗證、完整適合性評估、PII 掃描或產品內容審核。

