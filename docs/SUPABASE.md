# Supabase 開發流程（#26）

## 現況（Phase 34 結束，2026-10-05）

- **Development**：project `insurance-ai-dev`（ref `pnpqygovifkiblnlxcnd`，記錄在 `supabase/development-project.json`；ref 不是 secret）。
  - 9 個 migration（`20261002120000` 至 `20261010120000`）已經逐個授權，以 `supabase db push` 套用；本機與遠端的 migration 清單一致。
  - 沒有執行 `seed.sql`。
  - 第 10 個 migration `20261011120000_agent_profiles`（#49）在 repo 內，**只在本機及 PGlite 測試，尚未套用到 Development**；套用需另行授權，先 `db push --dry-run`（dry-run 只列出待套用的檔案，不執行 SQL）。
  - Development 的 Auth 設定沒有因 #49 改變。
- **Production**：從未套用任何 migration，也沒有寫入任何資料。repo 不含 Production 的 project ref、URL 或 key。
- repo 不含任何 key 或資料庫密碼。寫入工具及本機覆核 API 只從伺服器端的環境變數讀取 `SUPABASE_SECRET_KEY`。
- Development 已有 Product Catalog 及 Product Facts 資料。事實全部經寫入工具建立，除了 Phase 33 的 3 項覆核決定外，全部仍是 needs_review。Phase 34 結束時的基準如下（重算方法見 `supabase/checks/phase34_baseline.sql` 及 `docs/PHASE_34_REPORT.md`）：

| 項目 | 數目 |
| --- | --- |
| Catalog（insurers／products／versions／documents／sources） | 1 / 7 / 7 / 11 / 18 |
| 事實類型／條件 | 103 / 29 |
| product_facts | 418 |
| product_fact_evidence | 801 |
| product_fact_review_events | 4 |
| product_fact_authority_events | 81 |
| product_fact_relations | 20 |

## 環境分工

| 環境 | 用途 | 資料 | 誰可以改 |
| --- | --- | --- | --- |
| **Local** | 日常開發及 CI：`web/db/catalogSchema.test.ts` 在 PGlite 執行全部 migration 及 seed；有 Docker 時可另跑完整的本地 Supabase | 只有 seed 及合成測試資料 | 任何開發者 |
| **Development**（獨立的 Supabase project） | 在真正的 Supabase 上測試 migration、RLS 及日後的 draft writer | seed 及測試產品資料（可以是公開官方資料，但不是正式發佈資料） | 開發者，經 `supabase db push` |
| **Production**（另一個 Supabase project） | 日後正式使用 | 正式資料 | 只在用戶明確授權後；不作任何 migration 實驗 |

原則：

- Development 與 Production 是**兩個不同的 Supabase project**，不共用資料庫，不共用 key。
- 每個 migration 先在 Local（PGlite 測試）通過，再推到 Development，人手檢查後才可考慮 Production。
- Production 不執行 `seed.sql`，不用來測試 migration。

## 需要用戶人手完成的步驟（Development 已完成）

`insurance-ai-dev` 已按以下步驟建立及連結；Production 仍未進行任何步驟。本 repo 的自動化工具不會建立或修改任何遠端資源。日後如要另建 Development project：

1. 在 Supabase Dashboard 建立**新的** project，名稱清楚標示，例如 `insurance-ai-dev`；region 按團隊資料政策選擇（香港用戶可考慮 Singapore／Tokyo，須團隊確認）。
2. 建立時保留預設的 Data API 設定即可。migration 已明確設定權限，所以無論「automatically expose new tables」是否開啟，結果都相同。
3. 不要在 Development project 加入真實客戶資料。
4. 把 project ref 告訴開發者（project ref 不是 secret）。資料庫密碼及 secret key 不要貼在 issue、PR 或聊天記錄。
5. 授權開發者對**該 Development project** 執行 `supabase link` 及 `supabase db push`。
6. Production project 如已存在，保持不變；日後套用 migration 需另一次授權。

## Supabase CLI

不加入 web 的 npm 依賴（CLI 會下載約 50 MB 的執行檔，並會拖慢 Vercel 建置）。使用固定版本的 npx：

```sh
npx supabase@2.117.0 --version
```

### 沒有 Docker：推到 Development project

```sh
npx supabase@2.117.0 login                                   # 只在本機登入，token 不進 repo
npx supabase@2.117.0 link --project-ref <DEVELOPMENT_PROJECT_REF>
npx supabase@2.117.0 db push --dry-run                       # 先看會套用哪些 migration
npx supabase@2.117.0 db push                                 # 不會執行 seed.sql（除非加 --include-seed）
npx supabase@2.117.0 migration list                          # 對照 local／remote migration
```

`link` 的對象記錄在 `supabase/.temp/`（已被 `.gitignore`）。每次 `db push` 前先用 `migration list` 或 Dashboard 確認連結的是 Development project。這個 repo 不應 link 到 Production。

### 有 Docker（可選）：完整本地 Supabase

```sh
npx supabase@2.117.0 start        # 本地 Supabase stack（PostgreSQL 17、API、Auth、Studio）
npx supabase@2.117.0 db reset     # 重建本地資料庫：執行全部 migration，然後 seed.sql
npx supabase@2.117.0 migration up # 只套用未執行的 migration
```

本機目前沒有安裝 Docker，因此沒有強制要求；CI 及日常測試使用 PGlite。

## PGlite 測試能證明甚麼

`cd web && npm test` 會在 PGlite 中執行 `supabase/migrations/*.sql`（按時間戳順序）及 `seed.sql`，並模擬 Supabase 的 `anon`／`authenticated`／`service_role` 角色。測試分兩種 project 情況：有及沒有 Supabase 預設 table 權限。

PGlite 沒有 Supabase Auth，所以 `web/db/testDatabase.ts` 只建立最少的 `auth.users (id uuid primary key)`，讓 `agent_profiles` 的 FK 及 RESTRICT 刪除限制可以測試。它不模擬 Supabase Auth 的其他部分（登入、session、JWT、ban、帳戶設定），這些只能在 Development 驗證。

能證明：SQL 可以在 PostgreSQL 17 解析及執行；FK、unique、check、NOT NULL、trigger 及刪除限制；瀏覽器角色無法讀寫或 TRUNCATE；`service_role` 只有 SELECT／INSERT／UPDATE／DELETE（TRUNCATE 被明確撤銷，因為 Supabase project 預設權限可能會自動授予）。

**不能證明**：遠端 project 已有的物件是否衝突、Supabase 平台的實際預設權限、PostgREST／Data API 行為、Supabase advisors 結果、網絡及連線設定。這些只能在 Development project 驗證。

## Agent 帳戶資料庫基礎（#49）

設計及規則詳見 [AGENT_AUTH.md](AGENT_AUTH.md)。重點：

- `public.agent_profiles` 是 role（agent／manager／admin）及 status（active／disabled）**唯一的授權來源**。不使用 `auth.users` 的 `user_metadata`／`app_metadata` 或 JWT role claim 作授權判斷。
- 沒有瀏覽器存取：RLS 開啟、沒有 policy，`anon`／`authenticated` 沒有任何 table 或 function 權限。所有改動經 service_role 專用的 `agent_profile_*` 函式，每次改動與 `agent_profile_events` 審計事件在同一 transaction 內，由資料庫雙向強制。
- `auth.users` 永不硬刪：`agent_profiles.user_id` 是 `ON DELETE RESTRICT`；離職用 disabled。
- 不開放 public sign-up；帳戶由 admin 建立（admin CLI 及 Auth Admin API 屬之後的 issue）。
- 不儲存真實客戶資料，也不複製 email。
- `supabase/config.toml` 的 Auth 設定**只影響本機 Supabase stack**：`[auth] enable_signup = false`（關閉 public sign-up）、`minimum_password_length = 12`、`[auth.email] enable_signup = true`。後者在 Supabase CLI 控制的其實是 email provider 本身（本機 `GOTRUE_EXTERNAL_EMAIL_ENABLED`、遠端 `external_email_enabled`），設為 false 會連 email/password 登入也關閉，所以保持 true。它不會改變遠端 `insurance-ai-dev` 的 Auth 設定；遠端設定由用戶在 Dashboard 手動處理。
- **不要執行 `supabase config push`**：它會把 `config.toml` 的設定推到遠端 project。除非另行審核及授權，這個 phase 不使用。
- `auth.users` 的 FK、RESTRICT 刪除行為、平台預設權限及 PostgREST 隔離等級需要在真實 Supabase 驗證，見 [AGENT_AUTH.md](AGENT_AUTH.md)。
- Reviewer 身份（`PRODUCT_FACT_REVIEWER_ID`、`reviewer_id`）不在 #49 範圍，沒有改動，也沒有加 FK。

## 環境變數命名（日後使用，目前未設定）

| 變數 | 用途 | 可以進瀏覽器？ |
| --- | --- | --- |
| `SUPABASE_URL` | project API URL | 可以（不是 secret） |
| `SUPABASE_PUBLISHABLE_KEY` | publishable key（舊稱 anon key）；受 RLS 限制 | 可以，但目前產品目錄對瀏覽器角色全部拒絕 |
| `SUPABASE_SECRET_KEY` | secret key（舊稱 service_role key）；**略過 RLS** | **絕不可以**：只放伺服器端，不可加 `VITE_` 前綴，不可放進 repo |

Vercel：Preview 環境指向 Development project，Production 環境指向 Production project；key 設為 Sensitive。目前 Vercel 部署出去的程式都沒有讀取這些變數。只有本機執行的工具會讀取：寫入工具及本機覆核 API（`web/server/productFactReview.ts`）讀取 `SUPABASE_PROJECT_REF`、`EXPECTED_SUPABASE_PROJECT_REF` 及 `SUPABASE_SECRET_KEY`，而且只接受 Development 的 ref。

## 寫入資料庫前的規則

- `product_documents.source_url` 必須是官方 https 網址（資料庫 `NOT NULL` 及 check constraint）。Importer 可以產生缺少 `source_url` 的 `needs_review` 記錄，但日後的 DB writer **不得**寫入缺少 `source_url` 的文件；應先在 `data/import/manulife/manifest.json` 補上。不會為了缺資料而把欄位改為 nullable。
- 每項記錄須經人工覆核；`identity_check` 為 `mismatch`／`unverified` 或有 `document_type_conflict` 的記錄不可寫入，直至覆核解決。
- 寫入只在伺服器端以 secret key 進行，目標是 Development project。

## Product Catalog draft writer

`scripts/product_ingestion/manulife/write_catalog.py` 把 manifest 及 importer 結果寫入 **Development** project，全部為 draft／needs_review：

```sh
python -m scripts.product_ingestion.manulife.import_pdfs --input data/import/manulife   # 先重新產生 import 結果
python -m scripts.product_ingestion.manulife.write_catalog --preflight-only           # 只在本機檢查，不需 key，不連網
python -m scripts.product_ingestion.manulife.write_catalog --dry-run                  # 在 Development 計劃，不寫入
python -m scripts.product_ingestion.manulife.write_catalog --apply                    # 寫入 Development
```

- **必須指定模式**；沒有 `--apply` 不會寫入。
- **全有或全無 preflight**：任何一筆記錄有問題（缺 `source_url`、identity mismatch／unverified、文件類型衝突、importer 錯誤、manifest 在 import 後改過等），整批不會送出。
- **Development 關卡**：`SUPABASE_PROJECT_REF` 及 `EXPECTED_SUPABASE_PROJECT_REF` 必須等於 `supabase/development-project.json` 的 ref（亦須與 CLI linked ref 一致）。網址只由該 ref 組成，不接受自訂 URL。repo 不含任何 Production 設定。
- **`SUPABASE_SECRET_KEY`**：只在本機 shell 環境設定（不要寫入檔案、不要加 `VITE_`、不要 commit）；程式不會輸出它。
- **資料庫端**：`product_catalog_plan_import` 宣告為 STABLE，PostgreSQL 會拒絕其中任何寫入，所以 dry-run 不會改動資料；`product_catalog_apply_import` 在同一交易內重新計劃，有 blocker 即拒絕，任何錯誤都會整批 rollback。同一 `source_url` 出現不同 SHA-256 時停止並交人工覆核，不會覆蓋或停用舊文件。
