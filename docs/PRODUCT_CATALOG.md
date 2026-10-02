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
- `product_versions.created_by`／`approved_by` 暫為沒有 FK 的 nullable UUID。repo 目前沒有登入、`profiles` 或角色設計；待登入設計確定後，再決定指向 `auth.users(id)` 還是 `profiles(id)`。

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

## 本地官方 PDF 匯入（#25）

因官網拒絕自動存取，官方 PDF 由人手下載到 `data/import/manulife/`（該資料夾除 README 外全部被 Git 忽略），再執行：

```sh
python -m scripts.product_ingestion.manulife.import_pdfs --input data/import/manulife
# 預設輸出 data/staging/manulife-import/import-results.json 及 import-summary.json；--max-file-mb 預設 100
```

只用 Python 標準庫（`scripts/product_ingestion/pdf.py` 為唯讀的精簡 PDF 解析器），完全本機執行：不連網、不上傳、不呼叫 AI、不寫資料庫；PDF 內的 JavaScript／launch action／連結只會被計數及提示，不會執行或開啟。壞檔、超大檔或超出解壓上限的檔案只會成為 `status: error` 的記錄，不影響其他檔案。

| 欄位 | 判斷方法（全部附 `*_basis`） | 無法可靠判斷時 |
| --- | --- | --- |
| `sha256`／重複 | 整個檔案的 SHA-256；相同 hash 只輸出一筆，其他檔名列於 `duplicate_filenames` 及 summary `duplicate_files` | — |
| 產品名稱 | 候選來源：PDF metadata Title／XMP title、第一頁像名稱的短行（以「計劃／保障／年金／醫保／危疾保／壽險」等結尾、非句子）、檔名。第一頁與 metadata 或檔名一致 → `high`；只有一個 metadata 或第一頁候選 → `medium`；只有檔名、或多個不同候選 → `unknown`（候選仍列於 `candidates`） | `zh_hk`／`en_hk` 為 null，`confidence: unknown` |
| 文件類型 | 依次檢查 metadata Title／Subject、檔名、第一頁頭 6 行的關鍵字（與網頁發現工具共用規則；中文關鍵字忽略空格）。不看第一頁正文，避免產品冊子內「請參閱保單條款」被誤判 | `other` |
| 文件編號 | `MKT…` 格式（例：`MKTPP136C`、`MKTPP135C_HK`）及隨後的 `(MM/YYYY)`；查 metadata、第一頁、最後一頁（封底）、檔名，亦檢查倒序文字（PR #14 記錄 Safari 列印檔的文字倒序）。出現多個不同編號 → null 並警告 | null |
| 語言 | 第一頁及最後一頁文字的中英字元比例；中文再以繁簡差異字判斷。繁體 → `zh-HK`，英文 → `en-HK`；簡體、中英混合或文字不足 → null（不使用 `zh-Hant`） | null |

每筆記錄 `status` 都是 `needs_review`（讀不到的檔案為 `error`）；summary 的 `needs_review` 是可讀取的記錄數，`unrecognized_products` 是未能辨認產品名稱的數目。

對應 #24 的表：`sha256`、`document.type`、`document.language` → `product_documents`；`document.document_version` → `product_versions.version_label`；產品名稱 → `products.name_zh_hk`／`name_en`（人工確認後）。`product_documents.source_url` 必須填寫，但 PDF 本身不含下載網址，所以 `document.source_url` 一律為 null，需由下載的人補上。`document_date` 只有年月，不會自行補日子寫入 `published_date`。

**限制**：加密 PDF（只限制列印／複製也算）不會解密，只用檔名判斷；掃描檔沒有文字層，不做 OCR；字型沒有 Unicode 對照時無法取得文字；尚未以真實宏利 PDF 驗證。

## 與 S01–S10（PR #14 待整理區）的對接路徑

PR #14 的 `data/staging/source-manifest.json` 及 `data/staging/products/*.json` 未修改，亦未合併到 main；本階段只提出對接方法：

| 待整理區 | Catalog | 注意 |
| --- | --- | --- |
| `product_id`（例：`manulife-hk-la-vie-2`） | `products.slug` = 去掉 `manulife-hk-` 前綴（`la-vie-2`） | 須與官方產品頁網址最後一段核對 |
| `candidate_official_urls`（product_page，`verified: false`） | `products.official_product_url`、`product_sources`（official_webpage） | 人手核對後才可填 |
| `document_version`（例：`MKTPP136C (02/2026)`） | `product_versions.version_label`；文件的配對鍵 | 只有年月，`published_date` 不可自行補日子，暫留 null |
| `sha256`、`original_filename` | 本地檔案記錄為 `product_sources`（source_type `manual`） | 這批 PDF 是 iOS Safari 列印成 PDF，與官方下載檔的 SHA-256 **不會相同**，不能用 hash 配對 |
| `document_type`（product_brochure） | `product_documents.document_type` | 名稱一致 |
| `language`（`zh-Hant`） | `product_documents.language` | 待決定統一用 `zh-Hant` 或 `zh-HK` |
| `facts` | 暫不入庫 | 待 benefit／eligibility schema 設計 |

建議次序：取得官方文件下載檔 → 以文件編號（MKTPP…）及產品配對 S01–S10 → 人手確認 → 以官方檔案的 SHA-256 建立 `product_documents`。

## 套用 migration（未執行）

repo 未有 `supabase/config.toml`（尚未執行 `supabase init`）。本地測試：`cd web && npm test` 會在 PGlite（WASM Postgres）中執行所有 migration 及 seed，並模擬 Supabase 的 `anon`／`authenticated`／`service_role`。套用到任何遠端 project 前：

1. 確認遠端已有的 schema（尤其是否已有同名 `insurers`／`products` 等表或 `product_catalog_set_updated_at` 函數；若有，migration 會失敗而不會覆蓋）。
2. 先在非 production project 執行，經用戶授權後才處理 production。
3. `supabase/seed.sql` 只供本地開發，不要在 production 執行。
