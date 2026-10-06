# Phase 34 最終工程報告：保單條款試行（宏利晉悅自願醫保靈活計劃）

Issue #34，分支 `feature/34-policy-provisions-prototype`。只涉及 Development `pnpqygovifkiblnlxcnd`；**沒有改動 Production，也沒有呼叫 AI**。設計細節見 `docs/PRODUCT_FACTS_SCHEMA.md` 第 18–22 節。

## 1–2. 匯入的保單條款文件

ManuPremier 官網沒有公開保單條款，所以不納入。VHIS 從官方產品頁的「下載保單條款」表格選了 4 份現行版本。

| 檔案 | 計劃／自付費 | 認可計劃編號 | 頁數 | SHA-256 |
| --- | --- | --- | --- | --- |
| `smart-0-ded-policy-provision-current.pdf` | 智選／0 港元 | F00041-06-000-03 | 71 | `e46b27ddfac413fe73888f19f4287706f985caaa47f55358943ba717df334ff4` |
| `advance-0-ded-policy-provision-current.pdf` | 精選／0 港元 | F00041-01-000-06 | 71 | `9873f616f7cc4684c3b0bf24db3709759a8d27ceea3cbf9b8247499caeb64cfc` |
| `advance-22800-ded-policy-provision-current.pdf` | 精選／22,800 港元 | F00041-03-000-06 | 71 | `c175e4f6f7866b269246c5e6f5ca2199eae13f52ee4cb84ca7e750c3e2d424bd` |
| `deluxe-0-ded-policy-provision-current.pdf` | 優選／0 港元 | F00041-10-000-01 | 73 | `a41d05c106e5c55062da115fbeb81e770126e16485323469c8e3940670388474` |

- 文件類型：policy_provisions，語言 zh-HK，全部 active。
- 4 份都掛在現有版本 `MKTPP135C_HK (12/2025)`；沒有建立新版本，產品冊子保留不變。
- 計劃及自付費由 PDF 保障表（第 52 頁）證實。認可計劃編號沒有印在 PDF 文字中，以官網表格為準。

## 3. 加入的 Schema 及流程

| Migration | 內容 |
| --- | --- |
| `20261009120000` | 條款確認 RPC `product_fact_confirm_contractual`、關係表 `product_fact_relations`（refines／conflicts）、權威審計表 `product_fact_authority_events`、衝突閘門、覆核詳情加入關係及權威紀錄 |

Product Catalog 的 schema 沒有改動；文件的計劃及自付費資料只記錄在 manifest 中。

## 4. 詞彙

新增兩個條件：`deductible_amount`（≥ 0 的整數）及 `deductible_currency`（三個大寫英文字母的貨幣代碼）。條件總數由 27 增至 29，原有 27 個不變。數值格式由 application 端的 `normalise_conditions` 檢查。

## 5. 寫入器擴充

- `write_facts --policy-facts … --select …`：明確指定輸入，只匯入選中的事實。
- 來源權威只有一條規則：`vocabulary.authority_problem`。
- CONFIRMS 及 UNMATCHED 不可經一般匯入。
- `db_records.semantic_fingerprint`：在本機計算與資料庫相同的指紋。

## 6–7. 受控測試及批量處理

1. **受控測試（34.3）：** 各 1 項 CONFIRMS、REFINES、NEW。
2. **批量（34.4）：** 固定的 manifest，共 11 個批次，由每次只執行一個批次的執行器處理。
3. **人工分類（34.5）：** 5 項 UNMATCHED 已批准為 REFINES，記錄在 `data/catalog/policy-classifications/manulife-supreme-vhis-flexi-plan.json`。

每個批次寫入前都檢查實際狀態，寫入後核對數目及批次範圍以外的資料。

## 8. 82 項條款事實的最終去向

每一項都剛好有一個去向，沒有重複，也沒有未處理的。

| 分類 | 數目 | Development 上的表示方式 |
| --- | --- | --- |
| CONFIRMS | 27 | 不新增事實。原有冊子事實加入條款證據，權威升為 contractual：證據 81 段、權威事件 81 個 |
| REFINES | 20 | 新的 contractual 及 needs_review 事實（證據 68 段），各有一個 refines 關係指向原冊子事實（共 20 個關係，15 個不同目標） |
| NEW_CONTRACTUAL_ONLY | 35 | 獨立的 contractual 及 needs_review 事實（證據 136 段），沒有關係 |
| UNMATCHED／CONFLICTS | 0／0 | — |

**刻意未加入的證據：** 本機 82 項事實共有 286 段證據，其中 285 段已在 Development。餘下 1 段是 `2bf42efd` 在 `advance-22800-ded` 第 54 頁的副本；按指示，受控案例不再重複處理，所以刻意沒有加入。

## 9. Development 最終數目

| 項目 | 數目 |
| --- | --- |
| Catalog（insurers／products／versions／documents／sources） | 1 / 7 / 7 / 11 / 18 |
| 事實類型／條件 | 103 / 29 |
| product_facts | 418 |
| product_fact_evidence | 801（冊子 516、條款 285） |
| product_fact_review_events | 4（Phase 33，未改動） |
| product_fact_authority_events | 81 |
| product_fact_relations | 20 |

Migration：8 個，本機與遠端一致（`20261002120000` 至 `20261009120000`）。

## 10. 審計模型

- 81 個事件都是 `contractual_evidence_attached`，執行者都是 reviewer，都有 `correlation_id` 及 `transaction_id`：
  - 27 個由 product_summary 升為 contractual，即每項 CONFIRMS 一個；
  - 54 個是加入其他文件的證據（權威不變，仍是 contractual）。
- 一次 RPC 呼叫只加入一份文件的證據，所以事件數目等於「事實 × 文件」的數目。
- 沒有 `authority_changed` 事件，即沒有不經 RPC 的權威改動。
- 所有事件所指的事實、文件及證據都存在，而且互相吻合。

## 11. 關係模型

- 20 個關係全部是 refines，沒有 conflicts。
- 沒有關聯自己的、沒有跨版本的、沒有反向重複的；source 都是 contractual 事實。
- 418 項事實的衝突閘門全部是 `clear`。
- `supersedes_fact_id` 不用於關係，仍然只代表覆核更正後的取代。

## 12. 權限模型

| 表 | RLS | 政策 | anon／authenticated | service_role |
| --- | --- | --- | --- | --- |
| product_facts、product_fact_evidence | 啟用 | 0 | 無 | SELECT、INSERT、UPDATE、DELETE |
| product_fact_review_events、product_fact_authority_events、product_fact_relations | 啟用 | 0 | 無 | SELECT、INSERT（只可追加） |

- 只可追加的表，連表擁有者也不能 UPDATE、DELETE 或 TRUNCATE，觸發器會拒絕；Phase 33 及 34.2 已實際測試。
- 寫入用的 RPC 只有 service_role 可以執行；沒有 SECURITY DEFINER 函式；public schema 沒有任何政策。

## 13. 最終校驗碼

計算方法：每個表的全部資料行轉成 jsonb 文字，按固定次序以換行連接，再計算 sha256。重算指令：

```
supabase db query --linked -f supabase/checks/phase34_baseline.sql
```

| 表 | 行數 | sha256 |
| --- | --- | --- |
| insurers | 1 | `05f03ebd59104f010ad65370e3d7feb73d0243e23d895ec2074f9181c0d4d9cb` |
| products | 7 | `d361a822b6883e851ec1f1092e536e4903e9413329a866513306b2c93f353947` |
| product_versions | 7 | `0724e3cbf4d40180de3c8876c7ec091dd86374b3f31d55b53266aff5f06f7549` |
| product_documents | 11 | `2f0863d2f719afd2d2bf5c35a6c2df988c969e4c27553ff8b98e32cd6d245013` |
| product_sources | 18 | `bf48917182b936e7998ebf030bb121fc195c15403fc99e77defc7625533e41f7` |
| product_fact_types | 103 | `47b135c04e81a40ba4f9d5e8acdaccf494ba1a1eb60df5973ce458d264ac96d7` |
| product_condition_keys | 29 | `318fa28cbb31eeed12eb2e2477791f8563f2bc0feb9bcf76fded5b10fbc2c90d` |
| product_facts | 418 | `c742ca8d12a7f96979ccf6a5b7ef012001122f36fe658fbece8b96a65704f3c7` |
| product_fact_evidence | 801 | `6c3355f0a9ab5773cac73913de73ac738cb4bbafa6090b581fdadeff70a4df6d` |
| product_fact_review_events | 4 | `dd795922a30f5394797bde77185dddf7a44e411213144192e3463c2c7e5b5af2` |
| product_fact_authority_events | 81 | `49ce63dd8f68b91756e8441d8a44a9cf212cd79c56af2f28b9ce7d923dd8a8a0` |
| product_fact_relations | 20 | `b8e5ae28265af73a63329dde123fd5e517c19be470c7f3045c55f53ad63c935e` |

## 14. 已知但延後處理的事項（Phase 34 不修正）

1. **冊子抽取遺漏了 3 行急症病房：**
   - 冊子病房表格中，智選及精選的「亞洲以外（只適用於急症治療）」各一行，以及優選的「美國（只適用於急症治療）」一行，冊子事實都沒有抓取到。
   - 已匯入的冊子病房事實內容正確，只是範圍較窄。條款的 REFINES 事實已載有完整規則。
   - 這是將來改善冊子抽取完整度的工作；Phase 34 不需要修補 Development。
2. **觸發器函式的權限：** `product_catalog_set_updated_at`（Phase 26 的 catalog migration）沒有撤銷 PUBLIC 的 EXECUTE。觸發器函式不能被直接呼叫，所以沒有實際風險。建議在之後的權限加固 migration 一併撤銷。

## 15–16. Production 及 AI

- 整個 Phase 34 沒有改動 Production。
- 沒有呼叫 AI。所有抽取都是確定性規則，人工分類由產品負責人批准。
