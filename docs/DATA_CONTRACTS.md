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

`age_basis` 記錄 `age` 這個數字按哪種方式計算：actual_age（實際年齡，已滿周歲）、age_nearest_birthday（最接近生日年齡）、age_next_birthday（下次生日年齡）或 null（未確認）。面談表格只有一個「受保人投保年齡（最接近生日）」欄位：顧問在此欄手動輸入有效年齡時記錄為 age_nearest_birthday；清空時年齡及基準均為 null。AI 不輸出或推定基準；套用 AI 識別的年齡時基準為 null，須由顧問按「已確認此數字為最接近生日投保年齡」確認。系統不換算數字，不收集出生日期或評估日期。舊案例沒有此欄位時視為未確認，不默認任何基準。產品配對只在年齡已填（0 是有效年齡）而且已確認為最接近生日年齡後進行；年齡只在客戶與產品的計算方式相同時比較。

`existing_coverage_status` 明確記錄 unknown（未確認）、none（確認沒有保障）或 some（有保障）。unknown 必須配合 `existing_coverage=null`；none 必須配合 `[]`；some 必須配合清單，可暫為 `[]`，這時表示「有保障、詳情待補」，不可當成沒有保障。移除最後一項只清空明細，仍保留 some；需要經理另行選擇狀態。切換至 unknown 或 none 會清除明細。所有摘要及展示必須同時讀取狀態及明細。`health_summary=null` 表示未收集，不能當成健康或可承保。`existing_coverage` 每項需有 `coverage_type`、`source`（personal / employer）、`sum_assured` 及 `currency`；保額未知填 null。

`scenarios` 標記案例用來測試的情境，只可使用 `scripts/validate_data.py` 列出的標籤。`draft_analysis` 只可包含 status、label、reviewed_by、reviewed_at、follow_up_questions、needs_priority、candidate_directions、not_suitable_directions 及 open_items。status=draft 時 label 必須是「草稿，待經理覆核」且不可填核對人；manager_reviewed 必須填核對人與日期。候選方向只寫產品類別和理由，不可寫保費、回報或百分比。

`synthetic=true` 是目前檢查器要求，但不能證明資料真的虛構；提交前仍須人工 review。正式應用的 schema、權限、留存與敏感資料檢查另見後續 issue。

## Recommendation（部分實作，#81）

目前由 `POST /api/recommendation` 即時產生，不儲存（`web/src/domain/recommendation.ts`，規則版本 `rec-1`）：需求分析項目、每個候選的理由（客戶輸入依據、規則識別、產品事實及引用、取捨、待確認事項）、可解釋的組別及並列，以及綁定客戶資料、整份目錄快照（產品版本、事實、引用 SHA-256）及結果的 SHA-256 指紋。顧問可確認展示，但這不是經理覆核；確認前及開啟客戶展示前都會重新產生結果並比對指紋，兩次核對之間不偵測目錄變更。

仍未實作：保存 snapshot、經理覆核及其紀錄、保費（只可來自正式報價或有版本的獲授權計算器；無報價時寫明未經正式報價，不生成預估數字）。排序不使用分數；未經校準不顯示「92%適合」等數值。

## 目前驗證範圍

`scripts/validate_data.py` 檢查範本必要欄位、ID 唯一性、來源關係、頁碼定位、審核狀態、未知值與虛構個案標記，以及至少 10 個案例、情境覆蓋和草稿分析格式。尚不是正式 schema 驗證、完整適合性評估、PII 掃描或產品內容審核。

