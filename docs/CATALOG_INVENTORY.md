# 產品目錄盤點（2026-10-08，#64，屬 #2）

**這是唯讀快照，不是即時狀態。** 資料來源：本機 `data/import/manulife/`（PDF 不進 Git）、本機 `data/staging/`（importer 及抽取輸出，不進 Git），以及以 `supabase db query --linked` 對共用 project `insurance-ai-dev` 執行的 SELECT（2026-10-08 約 09:00–09:40 UTC）。沒有寫入、匯入、刪除或更改任何覆核狀態。畫面上的數目由 `GET /api/product-catalog` 即時讀取，不以本文件為準。

## 0a. 2026-10-10 宏摯家傳承發佈及共用有效來源規則（#76）

7 款產品全部已發佈、可配對（以唯讀查詢及真實目錄載入核對）。宏摯家傳承補回漏抽的繳費模式，以核驗程式 mv-1.1（政策仍是 mv-1）完整重新核驗：12 項硬性條件及 9 項最低保費全部 verified，產品層面檢查通過，再依機器政策發佈。

| 寫入（2026-10-10） | 記錄 | 先行檢查 |
| --- | --- | --- |
| Migration `20261015120000` | `product_official_url`、`product_fact_has_usable_source`；`product_fact_usability` 加 `source_usable`／`gate_use`／`usable`；readiness 改用 `usable` | 遠端 `begin … rollback` 試行，然後 `db push --dry-run`（只列此檔）。套用前後 7 個版本的 readiness 相同；已有決定的事實沒有一項失去可用性 |
| 3 項事實（宏摯家傳承 `premium_frequency`） | `product_facts`，needs_review，p.21，SHA-256 `1a31be02…`：3年／5年 = 每年／每半年／每季／每月；整付 = single | `product_facts_plan_import`：create 3、exists 54，沒有 blocker；在 transaction 內 apply 再 rollback；然後 apply（重複事實由 fingerprint 唯一索引擋住） |
| 21 項機器核驗 | `product_fact_machine_verifications` seq 196–216：21 verified（mv-1.1） | 在 transaction 內執行再 rollback，22 個呼叫全部被接受；然後在一個 transaction 套用 |
| 1 項產品層面檢查 | `product_version_machine_checks` seq 16：passed（較早的 seq 8 failed 保留） | 同上 |
| 發佈 1 個版本 | MKTPP204C_HK (08/2026)：`publish_basis = machine_verification`；`product_catalog_review_events` seq 15（`machine_verification_policy`、`recorded_via = machine`、沒有覆核者） | readiness `eligible`，沒有 blocker；先以 transaction 試行（rollback，用掉 seq 14） |

序號有缺口是因為 rollback 的試行用掉了 sequence 值，並沒有寫入。其他產品的 mv-1.0 記錄不變：以 mv-1.1 重跑，87 項判定全部相同。GoldenStart 有一項 `minimum_premium`（「保費要求最低：30,000美元」），沒有核驗規則；它不是硬性條件，所以沒有記錄，也不影響配對。

撤回方法同下文；另外，人工核准的證據文件停用後，該事實會自動不再可用（§26 of [PRODUCT_FACTS_SCHEMA.md](PRODUCT_FACTS_SCHEMA.md)）。

## 0. 2026-10-09 機器核驗及發佈後的狀態（#73）

政策改為「證據充分的條款自動核驗，人工只處理例外」（Horace，2026-10-09；[VERIFICATION_POLICY.md](VERIFICATION_POLICY.md)）。以下是套用後以唯讀查詢核對的實際狀態；本文件其餘各節是較早的快照。

| 產品 | 在售 | 硬性條件（機器核驗） | 產品層面檢查 | 版本 | 可配對 |
| --- | --- | --- | --- | --- | --- |
| 精選定期壽險 | active（Horace 確認） | 10 verified、1 refuted | 通過 | MKTPP41C (02/2026) 已發佈（機器政策） | 是；投保年齡按水平保費期而定，結果多為「需確認」 |
| 優越終身保 | active | 18 verified | 通過 | MKTPP150C (02/2026) 已發佈（機器政策） | 是；投保年齡按地區及繳費年期而定 |
| 萬用壽險 | active | 11 verified | 通過 | MKTPP63C (02/2026) 已發佈（機器政策） | 是 |
| 宏利晉悅自願醫保靈活計劃 | active | 17 verified | 通過 | MKTPP135C_HK (12/2025) 已發佈（機器政策） | 是 |
| 活耀人生危疾保 PRO | active | 11 verified | 通過 | MKTPP170C (07/2026) 已發佈（機器政策） | 是；投保年齡按繳費年期而定 |
| 宏瑞終身即期年金保險計劃 | active | 10 verified（測試核准已撤回） | 通過 | MKTPP206C (04/2026) 已發佈（機器政策） | 是 |
| 宏摯家傳承保險計劃 | active | 9 verified | **失敗**：概覽表「保費繳付方式」行沒有事實 | 未發佈 | **否**（見 [REVIEW_QUEUE.md](REVIEW_QUEUE.md)） |

### 資料寫入（2026-10-09，全部經稽核）

| 寫入 | 記錄 | 先行檢查 |
| --- | --- | --- |
| Migration `20261014120000` | 新表、view、函式；`product_versions` 加兩欄（值全為空） | `db push --dry-run` 只列此檔；Phase 34 digest 只有 `product_versions` 因新欄而改變 |
| 機器核驗 87 項 | `product_fact_machine_verifications`：86 verified、1 refuted（政策 mv-1，核驗程式 mv-1.0） | 每個產品先在 transaction 內執行再 rollback（dry-run），全部被資料庫函式接受後才逐產品套用 |
| 產品層面檢查 7 項 | `product_version_machine_checks`：6 passed、1 failed（宏摯家傳承） | 同上 |
| 撤回 1 項測試核准 | `product_fact_approval_withdrawals` seq 1（宏瑞 `policy_currency`；Horace 授權，`operator_on_reviewer_instruction`） | 先讀取狀態；原核准及事件保留 |
| 發佈 6 個版本 | `product_versions.publish_basis = machine_verification`、`machine_policy_version = mv-1`；`product_catalog_review_events` seq 8–13（`machine_verification_policy`、`recorded_via = machine`、沒有覆核者） | 只發佈 `product_version_readiness` 全部通過的版本 |

沒有改動任何事實內容、人工覆核狀態、帳戶或 Auth 設定。

### 撤回方法

- **撤回一個發佈**：active admin 以 `product_version_archive_apply` 把版本改為 archived（有稽核紀錄）；目錄即不再使用該產品。
- **令機器核驗失效**：以新的 migration 提升 `product_fact_machine_policy()` 版本，所有 mv-1 記錄即時失效；或為個別事實再記錄一筆 `exception`（最新記錄生效）。文件改版（SHA-256 改變）會自動令相關記錄失效，已發佈版本會被目錄排除為 `not_ready`。
- **撤回的測試核准**：撤回是 append-only，不能刪除；如要恢復，需要新的人工核准決定。

## 1. 總覽

| 階段 | 數目 | 依據 |
| --- | --- | --- |
| Manifest 產品／文件 | 7／11 | `data/import/manulife/manifest.json`（驗證通過） |
| 本機 PDF | 11 份，全部在 manifest 內 | `import-summary.json`：11 個檔案、0 重複、0 錯誤 |
| 已匯入資料庫（`product_documents`） | 11 份，7 個產品各 1 個版本 | DB SELECT |
| 已抽取事實（`product_facts`） | 418 項（needs_review 415、approved 1、rejected 1、superseded 1） | DB SELECT |
| 已核准事實 | 1 項，**來自 Phase 33 流程測試**，不是業務覆核（見第 4 節） | `product_fact_review_events` 4 筆 |
| 已發佈版本（`product_versions.status = published`） | 0 | 全部 `needs_review` |
| 確認在售（`products.status = active`） | 0 | 全部 `draft` |
| **可供推薦** | **0** | 沒有產品符合 `docs/ARCHITECTURE.md`「產品配對」的使用條件 |

歷史基準「10 份獨立 PDF、三款壽險產品共 127 項事實（ManuTerm 26、ManuPremier Protector 47、Universal Life 54）」與現況比較：PDF 實際是 11 份（VHIS 有 1 份單張加 4 份保單條款）；三款壽險在冊子抽取（`data/staging/product-facts/summary.json`）仍是 26／47／54 = 127 項，資料庫則是 26／48／54，ManuPremier Protector 多出的 1 項是 Phase 33 測試建立的取代事實（needs_review；被取代的原事實為 superseded）。全部 7 款產品在資料庫共 418 項。

## 2. 每款產品

| 產品 | 版本（文件編號） | PDF | 已匯入 | 事實 | 已核准 | 硬性篩選事實（未覆核） | 在售狀態 | 可推薦 | 不可推薦原因 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 精選定期壽險 ManuTerm | MKTPP41C (02/2026) | 1 | 1 | 26 | 0 | 11 | draft | 否 | 在售未確認；版本未發佈；沒有已核准事實 |
| 優越終身保 ManuPremier Protector | MKTPP150C (02/2026) | 1 | 1 | 48（含 1 superseded） | 0 | 18 | draft | 否 | 同上 |
| 萬用壽險 Universal Life | MKTPP63C (02/2026) | 1 | 1 | 54 | 0 | 11 | draft | 否 | 同上 |
| 宏利晉悅自願醫保靈活計劃 | MKTPP135C_HK (12/2025) | 5（單張 1、條款 4） | 5 | 114 | 0 | 17 | draft | 否 | 同上 |
| 活耀人生危疾保 PRO | MKTPP170C (07/2026) | 1 | 1 | 70 | 0 | 11 | draft | 否 | 同上 |
| 宏摯家傳承保險計劃 | MKTPP204C_HK (08/2026) | 1 | 1 | 54（含 1 rejected） | 0 | 9 | draft | 否 | 同上 |
| 宏瑞終身即期年金保險計劃 | MKTPP206C (04/2026) | 1 | 1 | 52 | 1（測試） | 10 | draft | 否 | 同上 |

「硬性篩選事實」指 `recommendation_use = hard_filter` 而且仍是 needs_review／approved 的事實（共 87 項，已核准 1 項）。

## 3. 來源核對

| 項目 | 結果 |
| --- | --- |
| 官方網域 | `insurers.official_website = https://www.manulife.com.hk`；11 份文件及 801 段證據的來源網址全部在 `https://www.manulife.com.hk/` 之下 |
| 文件 hash | 11 份 DB `sha256` 全部與本機 PDF 的 SHA-256 一致；沒有缺 hash 的文件 |
| 產品名稱 | 與 manifest 一致；importer 身份核對 6 份 match、5 份 partial_match（`import-summary.json`），未逐份再人工核對 |
| 版本／日期 | 每款有 `version_label`（文件編號及月份）；11 份文件的 `published_date` **全部為空**；`effective_from`／`effective_to` 全部為空 |
| 頁碼及原文 | 418 項事實全部最少有一段證據（0 項缺證據）；證據的頁碼及原文來自 importer 抽取，未經人工逐段核對 |
| 衝突關係 | `product_fact_relations`：conflicts 0、refines 20 |
| 官網在售狀態 | **未確認**。2026-10-08T09:22Z 以 curl 及 WebFetch 存取 7 個產品頁及 11 個 PDF 網址，全部 HTTP 403；未能取得任何頁面內容。不據此判斷在售或停售 |
| 頁面再下載比對 hash | 未能執行（同上 403） |

## 4. 已有的覆核決定（全部是 Phase 33 流程測試）

| 事件 | 動作 | 產品／事實 | 說明（摘自 note） | 現況 |
| --- | --- | --- | --- | --- |
| 1 | approve | 宏瑞終身即期年金／`policy_currency`（USD，p.15） | Phase 33 controlled review validation | approved |
| 2 | reject | 宏摯家傳承／`credit_risk`（p.25） | intentionally rejected for workflow validation | rejected |
| 3–4 | create_replacement、supersede | 優越終身保／`grace_period`（31 天，p.9） | controlled correction workflow validation | 取代事實 needs_review、原事實 superseded |

這些決定的目的是測試覆核流程，不是業務覆核。其中 approved 的 1 項仍會通過閘門，但所屬產品不符合其他使用條件，所以不會影響配對。是否保留、撤回或重新覆核，由產品覆核者決定（第 7 節）；本次沒有改動。

## 5. ManuTerm「10／20 年」與「至 75 歲」

資料庫中的相關事實（全部 needs_review）：

| 事實 | 值 | 證據 |
| --- | --- | --- |
| `premium_payment_term` | `{"options": ["10_years", "20_years"]}` | p.2「選擇10年或20年的保費繳付期」 |
| `premium_payment_term` | `{"to_age": 75}` | p.3「保費繳付期 至75 歲」（表格，抽取文字有缺字） |
| `coverage_term` | `{"to_age": 75}` | p.2「保證保障直至75歲」、p.3「保障年期 至75 歲」 |
| `entry_age` | 16–65，條件 `level_premium_period_years = 10` | p.3（抽取文字有缺字） |
| `entry_age` | 16–55，條件 `level_premium_period_years = 20` | p.3（同上） |

本機 PDF 第 2 頁的完整句子是：「您可依照個人需要，選擇 10 年或 20 年的保費繳付期……您的保費於首 10 或 20 個保單年度（「首個水平保費期」）內保證不變……保費將於首個水平保費期完結時及其後每 10 年調整」。

觀察：文字顯示「10／20 年」是**首個水平保費期**（保費保證不變的年期），「至 75 歲」是保障年期及表格中的保費繳付期，看來是兩個不同概念；但冊子第 2 頁本身用了「保費繳付期」一詞描述 10／20 年，而第 3 頁表格的文字以特殊字型編碼，抽取結果有缺字，本機亦沒有工具把該頁渲染成圖像人工核對。**證據不足以定案，保留待覆核**；建議覆核者以 PDF 原頁及保單條款確認後，以「更正」把 10／20 年記錄為水平保費期（例如另一個事實類型或 `fact_aspect`），而不是由本次自行裁定。資料庫目前沒有這兩項的 conflicts 關係，冊子抽取時只留下 warning（`premium_payment_term has 2 different values (pages [2, 3])`）。

**2026-10-08 補充（#66，第 3 頁原圖）**：以本機工具把第 3 頁渲染成圖像後，表格「計劃一覽」寫明：

- 投保年齡：「精選定期壽險10：16 – 65（適用於首個水平保費期為10年的保單）」、「精選定期壽險20：16 – 55（適用於首個水平保費期為20年的保單）」；
- 保障年期：至75歲；**保費繳付期：至75歲**；付款／保單貨幣：港元／美元。

所以原文支持：10／20 年是**首個水平保費期**（兩個計劃變體「精選定期壽險10／20」），保費繳付期是至 75 歲；資料庫中 `premium_payment_term {"options": ["10_years", "20_years"]}` 的標籤與表格不符。這是機器核對的發現，**不是覆核決定**：資料庫沒有改動，由覆核者處理。

**2026-10-09 準備的處理建議**（`docs/REVIEW_QUEUE.md`）：同一版本已另有 `level_premium_period {"options_years": [10, 20]}`（p.2「您的保費於首10或20個保單年度（「首個水平保費期」）內保證不變」）。覆核頁的「更正」只能改數值、條件及面向，不能改事實類型，所以建議**駁回** `premium_payment_term {"options": ["10_years", "20_years"]}`（備註：屬首個水平保費期，見 level_premium_period），並核准 `premium_payment_term {"to_age": 75}` 及 `level_premium_period`。第 3、4 頁其餘 9 項硬性條件與原頁圖像一致。

## 6. 遠端資料中的測試／示範資料（候選清單，未刪除）

| 項目 | 識別依據 | 建議 |
| --- | --- | --- |
| Phase 33 的 4 筆覆核事件及其結果（第 4 節） | note 明確寫明流程測試 | 由產品覆核者決定；審計紀錄是 append-only，不能刪除，只能以新的覆核決定處理 |
| 合成測試帳戶 `agent-dev-bootstrap-admin@example.com`、`agent-dev-e2e-agent@example.com` | `docs/SUPABASE.md`、`docs/AGENT_AUTH.md` 記錄為合成帳戶，#60 決定保留 | 保留（已有決定）。2026-10-08 只以計數核對：`agent_profiles` 有 admin／active 2、agent／disabled 1，`agent_profile_events` 4 筆；為免讀取個人資料，沒有讀取 email 或名稱，所以未能確認哪個帳戶對應哪一行 |
| 客戶資料 | 資料庫沒有客戶相關 table | 沒有需要清理的項目 |

瀏覽器儲存：app 從未把客戶或示範資料寫入 localStorage／sessionStorage（sessionStorage 只存登入 session，#54），所以沒有需要清理的舊 demo key，沒有加入清理程式。

## 5a. Horace 的人工確認及在售記錄（2026-10-09，#70）

**Horace 的人工確認（2026-10-09）**：(1) 目錄中的產品文件均為最新版本；(2) 目錄中全部 7 個產品仍在售。這是 Horace 的確認，**不是** Claude 獨立核實官網（官網對自動化環境回應 403），亦**不代表**任何產品條款或事實已獲批准。

依此確認，以 `product_status_plan` 先預覽、再以 `product_status_apply` 把 7 款產品由 `draft` 改為 `active`，同一 transaction 寫入稽核紀錄（`product_catalog_review_events` seq 1–7，2026-10-09 10:41:41 UTC）：

| 欄位 | 記錄值 |
| --- | --- |
| `reviewer_id` | Horace 的 admin 帳戶（`81dc4f1f-…`，active admin） |
| `decision_basis` | `reviewer_attestation`：覆核者的確認，不是頁面查核 |
| `recorded_via` | `operator_on_reviewer_instruction`：由 Claude Code 依 Horace 明確指示錄入 |
| `evidence_url` | 目錄記錄的官方產品頁（`products.official_product_url`），不代表當日曾瀏覽 |
| `evidence_checked_on` | 2026-10-09：Horace 作出確認的日期 |
| `note` | 寫明以上各點及「此確認不代表任何產品條款或事實已獲批准」 |

核對結果：只有 `products` 表改變（Phase 34 digest 其餘 11 項不變）；重新 plan 時 `would_change = false`（重跑不會再寫）；沒有版本被發佈，沒有事實或覆核狀態改變。

**版本沒有發佈**：「文件為最新版本」確認了版本身份，但發佈規則還要求必要條件（投保年齡）已核准；7 款的投保年齡全部仍是 needs_review。宏瑞終身即期年金唯一已核准的事實是 Phase 33 測試核准，不能作為發佈依據。所以 7 款的排除原因現在只剩 `no_published_version`，可配對產品仍是 0。

**撤回方法**（每項都會留下稽核紀錄；不刪除歷史）：

```sql
select public.product_status_apply(jsonb_build_object(
  'product_id', '<product id>', 'reviewer_id', '<active admin user_id>', 'status', 'draft',
  'note', '撤回在售記錄：<原因>'));
```

## 6a. 機器核驗（2026-10-08，#66）

`scripts/product_ingestion/facts/machine_verify.py` 對當時 87 項硬性條件事實（86 needs_review、1 approved 的 Phase 33 測試）逐項核對本機官方 PDF。這**不是覆核**：沒有核准任何事實，資料庫沒有改動。

| 產品 | machine_consistent | needs_attention | 附帶條件（覆核者須讀） |
| --- | --- | --- | --- |
| 宏摯家傳承保險計劃 | 9 | 0 | 3 |
| 宏瑞終身即期年金保險計劃 | 10 | 0 | 0 |
| 活耀人生危疾保 PRO | 11 | 0 | 3 |
| 宏利晉悅自願醫保靈活計劃 | 17 | 0 | 7 |
| 優越終身保 | 18 | 0 | 10 |
| 精選定期壽險 | 0 | 11（全部 `needs_visual_check`：該頁的字型沒有 Unicode 對照，無法機器讀取） | 4 |
| 萬用壽險 | 11 | 0 | 0 |

`machine_consistent` 只代表：文件 SHA-256 與資料庫相同、來源在官方網域、證據原文在所記錄的頁、數值中的數字出現在原文。它**不能**證明表格的欄位或條件對應正確（例如優越終身保按地區及繳費年期分列的投保年齡），所以每項仍須人手覆核。完整報告在本機 `data/staging/machine-verify/`（不進 Git）。

## 7. 尚未處理的工作（供決定，本次沒有執行）

1. ~~在售狀態~~：2026-10-09 已依 Horace 的人工確認記錄為 active（第 5a 節）。
2. **版本發佈**：文件版本已由 Horace 確認為最新；待投保年齡等必要條件核准後，以 `product_version_publish_apply` 發佈；文件沒有寫明生效日時不填 `effective_from`。
3. **硬性篩選事實覆核**：87 項 hard_filter 事實，逐項建議見 `docs/REVIEW_QUEUE.md`；最少每款的投保年齡（`entry_age`）需核准，其他已核准的硬性條件未有自動規則前一律顯示「需人工確認」。
4. **ManuTerm 10／20 年**：見第 5 節。
5. **Phase 33 測試決定**：決定保留、撤回或重新覆核（第 4 節）。
6. **附加保障建模**：#2 的待決策項目不變。
7. **其他產品**：manifest 以外的產品沒有 PDF、沒有匯入；是否擴展由團隊另行決定。
