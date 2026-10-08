# Product Catalog 架構（Phase 1）

本文件說明正式產品目錄的資料庫基礎（#24）。目前只有 schema、開發用 seed、Manulife 發現工具及測試；**migration 未套用到任何遠端 Supabase project，未建立 Storage bucket，沒有寫入任何產品資料。**

## 原則

| 角色 | 用途 |
| --- | --- |
| 官方網站 | 只用於**發現**產品及文件連結；網頁宣傳文字不是保障事實 |
| 官方文件（產品冊子、保單條款等） | 產品資料的**權威來源**，須記錄版本、頁碼／章節 |
| Supabase（Postgres） | 應用程式的**正式資料庫**（canonical database） |
| AI | 日後協助抽取及解說；不決定資格、保費或推薦 |
| 人工覆核 | **發佈關卡**：`product_versions.status = 'published'` 必須有 `approved_by`／`approved_at`（資料庫 check constraint） |

## Product Catalog 與使用者資料分開

```text
使用者身份（Identity）            共用產品目錄（Product Catalog）
auth.users                        insurers
    ↓                                 ↓
profiles（尚未建立）              products
                                      ↓
                                  product_versions ─┐
                                      ↓             │
                                  product_documents ┘   product_sources ← products
```

- 產品不屬於任何使用者：表中沒有 `user_id`，亦沒有指向 `auth.*` 的 foreign key。
- 兩者可以放在同一個 Supabase project，但沒有擁有關係。
- 日後真正的關聯是：`使用者／經理 → 客戶 → 推薦 session → 推薦結果 → product_version`。推薦結果須指向當時的 `product_versions.id`，以保存當時依據的版本。本階段不建立這些表。
- `product_versions.created_by`／`approved_by` 暫為沒有 FK 的 nullable UUID。Agent 登入及 `agent_profiles`（#49、#52）已存在，但這兩欄仍未接上；之後再決定指向 `auth.users(id)` 還是 `agent_profiles(user_id)`。

## Schema（`supabase/migrations/20261002120000_product_catalog_foundation.sql`）

| Table | 用途 | 主要限制 |
| --- | --- | --- |
| `insurers` | 保險公司 | `slug` unique（例：`manulife-hk`） |
| `products` | 產品身份 | `(insurer_id, slug)` unique；`(insurer_id, external_product_code)` unique；status：draft／active／possibly_discontinued／discontinued |
| `product_versions` | 版本歷史 | 新版本加新行，不覆蓋；status：draft／needs_review／published／archived；published 必須有核准人 |
| `product_documents` | 官方文件 | `document_type` 限定 8 種（不確定用 `other`）；`source_url` 必須 https；`sha256` 必須 64 位小寫 hex；同一產品同一網址只可有一行 `active` |
| `product_sources` | 發現來源及檢查狀態 | source_type：official_webpage／official_pdf／manual／csv／api；status：active／changed／missing／error |

- 所有 FK 均為 `on delete restrict`：有子記錄時不能刪除上層記錄，避免連帶刪除歷史。
- `product_documents (product_version_id, product_id)` 是複合 FK，確保文件所屬版本與產品一致。
- 同一網址的文件內容改變時，新增一行（新 `sha256`），舊行設為 `active = false`，保留歷史。
- `updated_at` 由 trigger 自動更新；UUID 用 `gen_random_uuid()`。
- `slug` 是本系統的穩定 ID（小寫英數及連字號），不可只依網頁標題產生；官方產品代碼放 `external_product_code`。

## 存取控制（RLS）

- 五張表都啟用 RLS，**沒有任何 policy**，並撤銷 `anon`、`authenticated` 的所有權限。瀏覽器（anon key 或已登入使用者）目前不能讀寫產品目錄。
- 只有伺服器端使用 `service_role` key 才能讀寫（`service_role` 會略過 RLS）。這把 key **絕不能**放進前端、`VITE_*` 變數或任何瀏覽器 bundle；`tests/test_product_ingestion.py` 會檢查 `web/src` 及 `.env.example`。
- 登入及角色確定後，另以 migration 加入讀取權限，例如只讓已登入經理讀取 published 版本：

  ```sql
  -- 示意，未套用：
  grant select on public.product_versions to authenticated;
  create policy "agents read published versions" on public.product_versions
    for select to authenticated using (status = 'published');
  ```

  Supabase 預設允許任何人註冊；在關閉公開註冊或加入角色檢查之前，不應開放 `authenticated` 讀取。

## Storage（建議，未建立）

建議建立 **private** bucket `product-documents`，只限伺服器寫入：

```text
product-documents/
  manulife-hk/
    {product-slug}/
      {sha256}/
        document.pdf
```

以 `sha256` 作資料夾，同一檔案只存一次，內容改變自然成為新路徑；`product_documents.storage_path` 記錄此路徑。建立 bucket 會改動遠端 project，須另行授權；亦須先確認官方文件的使用權（見 CONTRIBUTING.md）。

## Manulife 發現工具（`scripts/product_ingestion/`）

```sh
# 由人手在瀏覽器保存網頁，並在 pages.json 列明 {"網址": "檔名"}
python -m scripts.product_ingestion.manulife.discover --offline-dir <資料夾> --output data/raw/manulife-discovery.json
# 直接讀取官網（目前會被拒絕，見下文）
python -m scripts.product_ingestion.manulife.discover --live --output data/raw/manulife-discovery.json --max-products 20
```

流程：產品目錄頁 → 產品頁 → 名稱、分類（取自網址路徑）、hreflang 其他語言網址 → PDF 連結及類型。輸出 JSON 只供人工覆核（`review_status: unreviewed`），不寫資料庫、不下載 PDF、不抽取保障內容，亦不保存網頁宣傳文字。

- **只限官方網域** `www.manulife.com.hk`／`manulife.com.hk`；外部網址（包括轉址）只記錄在 diagnostics，不會請求。
- 遵守 robots.txt；robots.txt 無法取得時（例如 403）停止，不作猜測。
- 固定 User-Agent（不偽裝成瀏覽器）、20 秒 timeout、每個請求最少相隔 3 秒、5xx／429／網絡錯誤最多重試 2 次（指數退避）、403／404 不重試、每個網址每次只取一次、HTML 上限 5 MB、預設最多 20 款產品。
- URL canonicalization：https、主機小寫、移除 fragment／追蹤參數／預設 port、query 排序、統一 percent-encoding。
- 文件分類依次參考連結文字、檔名、同一段落內該連結前的文字；保留 `classification_basis`。無法判斷時為 `other`。宣傳活動的「條款及細則」不會當成保單條款。

**已知限制**：2026-10-02 檢查時，官網（包括 robots.txt）對自動請求回應 Akamai HTTP 403（PR #14 亦有相同記錄），因此 live 模式目前只會得到 `robots_unavailable:403`。工具不會嘗試繞過。解析規則依 PR #14 記錄的網址格式及合成 fixtures 建立，尚未以真實網頁驗證；若產品清單由 JavaScript 載入，目錄頁會沒有產品連結，輸出會提示 `index_has_no_product_links`。

## 本地官方 PDF 匯入（#25，importer v2）

因官網拒絕自動存取，官方 PDF 由人手下載到 `data/import/manulife/`，並在同一資料夾的 `manifest.json` 記錄官網上的資料（該資料夾除 README 及 manifest 外全部被 Git 忽略）：

```sh
pip install -r requirements.txt   # pypdf
python -m scripts.product_ingestion.manulife.manifest data/import/manulife/manifest.json --import-dir data/import/manulife
python -m scripts.product_ingestion.manulife.import_pdfs --input data/import/manulife
# 輸出 data/staging/manulife-import/import-results.json 及 import-summary.json
```

### 責任分工

| 來源 | 負責 | 地位 |
| --- | --- | --- |
| 官網 → `manifest.json` | 產品中英文名稱、category、subcategory、產品頁網址、PDF 下載網址、文件類型 | **canonical** |
| 官方 PDF | SHA-256、大小、頁數、文件編號及年月、語言；核對 manifest 的名稱及文件類型 | 驗證及補充 metadata |

優先次序：manifest 明確提供的資料 → PDF 只作核對或（未列入 manifest 時）後備推斷 → 無法確認即 `needs_review`。兩者不一致時不會自動選擇或修改 manifest：

- `product.identity_check.status`：`match`（manifest 提供的名稱全部在 PDF 封面／首 3 頁找到）、`partial_match`（只找到其中一種語言）、`mismatch`（找不到 manifest 名稱，而封面有另一個產品名稱）、`unverified`（沒有可讀文字作證據，例如封面是圖片）。名稱後緊接數字（如「萬用壽險 2」）而沒有其他不帶數字的出現位置時，不算找到，因為可能是另一代產品。
- `document.type` 直接採用 manifest；`document.inferred_type` 是 PDF 推斷，只看 metadata、檔名、**真正封面（第 1 頁）的短標題行**，以及文件自稱（「本產品單張」「本產品手冊」「this brochure」等）。正文提及其他文件（「請參閱保單條款」「與保單條款所定義的詞彙具有相同涵義」）不會影響類型。兩者不同 → `type_check: conflict` 及 `document_type_conflict` 警告。
- 文件編號：在所有已讀取頁面找 `MKT…` 編號及 `(MM/YYYY)`，正常文字優先，找不到才檢查倒序文字（舊 Safari 列印檔）。
- 語言：以中文字數對英文**詞數**比較（先移除網址），所以中文產品冊子上的英文品牌名稱不會令結果變成 unknown。繁體 → `zh-HK`，英文 → `en-HK`；簡體或真正中英混合 → null。

即使全部 match，每筆記錄仍是 `needs_review`：所有真實產品資料都須人工覆核。**官方文件必須有官方來源**：`product_documents.source_url` 維持 `NOT NULL`，不會為了 importer 缺資料而改為 nullable。缺少 `source_url` 的記錄可以留在 staging 作 `needs_review`，但必須先在 manifest 補上下載網址，日後的 DB writer 才可寫入。每筆記錄的 `db_import_blockers` 列出自動檢查發現的阻礙（`source_url_missing`、`not_in_manifest`、`identity_mismatch`／`identity_unverified`、`document_type_conflict`、`unreadable_file`）；清單為空亦仍須人工覆核。

### 分類 taxonomy（`scripts/product_ingestion/manulife/taxonomy.py`）

資料庫存英文 code，中文只是顯示標籤：

| category | 標籤 | subcategory |
| --- | --- | --- |
| `life` | 人壽 | `life_protection`（人壽保障） |
| `wealth` | 累積財富 | `savings`（儲蓄）、`retirement`（退休） |
| `health` | 健康 | `vhis`（自願醫保計劃）、`critical_illness`（危疾保障）、`medical`（醫療保障）、`accident`（意外保障）、`disability`（傷殘保障） |
| `mpf_or_orso` | 未定 | `individual_mpf`、`occupational_retirement`（標籤未定） |
| `manulifemove`、`investment`、`investment_linked_life`、`tax_deductible` | 未定 | — |

不能清楚對應時用 `other` 或 null，validator 會發出警告；不會自行新增 code。manifest 的分類亦會與產品頁網址路徑核對（例：`/life/life-protection/` → `life`／`life_protection`）。

**日後設計 taxonomy 時要考慮（#29）：** 宏瑞終身即期年金保險計劃（GoldenStart）同時出現在官網「儲蓄」及「退休」兩個分類頁，產品頁網址卻在 `/save/savings/` 之下。現行 manifest 每款產品只有一個分類，因此按決定記為 `wealth／retirement`；分類不可單憑網址路徑推斷。官網容許一款產品屬於多個分類，日後若要支援，需要另行設計（例如產品對分類的多對多關係）。

**官方網址規則（#29）：**
- 產品頁網址的目錄層數不固定（VHIS 產品在 `health/vhis/voluntary-health-insurance-scheme/` 之下）。validator 接受 `/{語言}/individual/products/{分類}/…/{slug}.html`，中間最多再有 3 層目錄；只限 https 及官方網域。
- `/promotions/` 之下的文件屬推廣資料。分類器一律把它們歸為 `other`（`classification_basis: promotional_path`），manifest 亦不容許以推廣文件作為 `product_brochure`，以免取代正式產品冊子。

### PDF 讀取（`scripts/product_ingestion/pdf_extract.py`）

使用 pypdf（`requirements.txt` 固定版本，純 Python、無其他依賴）。真實檔案證明 v1 的標準庫解析器不足（`universal-life.pdf` 完全取不到文字），故不再擴充自製解析器。安全限制：檔案大小上限（預設 100 MB）、pypdf 內建解壓上限（每個 stream 75 MB）、最多讀 60 頁文字、物件走訪上限、**每份 PDF 在獨立 process 執行並有 timeout（預設 60 秒）**；JavaScript／launch action／連結只計數，不執行亦不開啟；不連網、不上傳、不呼叫 AI、不寫資料庫。加密 PDF 只會以空白使用者密碼開啟（與一般閱讀器相同），AES 加密需要額外套件，會回報而不會另行安裝。

**限制**：不做 OCR，封面／封底為圖片的頁面沒有文字（例：`universal-life.pdf` 第 1、16 頁，故其英文名稱 "Universal Life" 無法從 PDF 核對）；文件編號只支援 `MKT…` 格式；manifest 目前由人手填寫，官網仍未自動抓取。

對應 #24 的表：manifest 的名稱、分類及產品頁網址 → `products`；`sha256`、`document.type`、`document.language`、`document.source_url` → `product_documents`；`document.document_version` → `product_versions.version_label`。`document_date` 只有年月，不會自行補日子寫入 `published_date`。

## 與 S01–S10（PR #14 待整理區）的對接路徑

PR #14 的 `data/staging/source-manifest.json` 及 `data/staging/products/*.json` 未修改，亦未合併到 main；本階段只提出對接方法：

| 待整理區 | Catalog | 注意 |
| --- | --- | --- |
| `product_id`（例：`manulife-hk-la-vie-2`） | `products.slug` = 去掉 `manulife-hk-` 前綴（`la-vie-2`） | 須與官方產品頁網址最後一段核對 |
| `candidate_official_urls`（product_page，`verified: false`） | `products.official_product_url`、`product_sources`（official_webpage） | 人手核對後才可填 |
| `document_version`（例：`MKTPP136C (02/2026)`） | `product_versions.version_label`；文件的配對鍵 | 只有年月，`published_date` 不可自行補日子，暫留 null |
| `sha256`、`original_filename` | 本地檔案記錄為 `product_sources`（source_type `manual`） | 這批 PDF 是 iOS Safari 列印成 PDF，與官方下載檔的 SHA-256 **不會相同**，不能用 hash 配對 |
| `document_type`（product_brochure） | `product_documents.document_type` | 名稱一致 |
| `language`（`zh-Hant`） | `product_documents.language` | 統一用 `zh-HK`／`en-HK`；匯入時把 `zh-Hant` 轉為 `zh-HK` |
| `facts` | 暫不入庫 | 待 benefit／eligibility schema 設計 |

建議次序：取得官方文件下載檔 → 以文件編號（MKTPP…）及產品配對 S01–S10 → 人手確認 → 以官方檔案的 SHA-256 建立 `product_documents`。

## 套用 migration（未執行）

環境分工、CLI 指令及需要人手完成的步驟見 [SUPABASE.md](SUPABASE.md)。目前 migration 未套用到任何遠端 project。

| Migration | 內容 |
| --- | --- |
| `20261002120000_product_catalog_foundation.sql` | 五張表、FK、index、check、trigger、RLS；撤銷 `anon`／`authenticated` 權限 |
| `20261003120000_product_catalog_service_role_grants.sql` | 明確授予 `service_role` select／insert／update／delete。之前依賴 Supabase project 的預設權限；沒有預設權限的 project 中，伺服器會被拒絕存取（#26 以 PGlite 重現） |
| `20261004120000_revoke_product_catalog_service_role_truncate.sql` | 明確撤銷 `service_role` 的 TRUNCATE：Supabase project 預設權限可能會自動授予（`insurance-ai-dev` 上確實出現） |
| `20261005120000_product_catalog_import_functions.sql` | Draft writer 用的 `product_catalog_plan_import`（STABLE，只讀）及 `product_catalog_apply_import`（單一交易）；只有 `service_role` 可執行。見 [SUPABASE.md](SUPABASE.md#product-catalog-draft-writer) |

`cd web && npm test` 會在 PGlite 中執行所有 migration 及 seed，分別模擬有及沒有 Supabase 預設權限的 project。套用到任何遠端 project 前：

1. 確認遠端已有的 schema（尤其是否已有同名 `insurers`／`products` 等表或 `product_catalog_set_updated_at` 函數；若有，migration 會失敗而不會覆蓋）。
2. 先推到 Development project（`db push --dry-run`，再 `db push`），經用戶授權後才處理 production。
3. `supabase/seed.sql` 只供本地開發（`db reset`），`db push` 不會執行它；不要在 production 執行。
