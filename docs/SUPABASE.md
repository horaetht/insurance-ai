# Supabase 開發流程（#26）

## 現況

只有**一個** Supabase project：`insurance-ai-dev`（ref `pnpqygovifkiblnlxcnd`；ref 不是 secret）。Development、Preview 及 Production 共用它（#60），沒有獨立的 Production project。`supabase/development-project.json` 及 `supabase/production-project.json` 都記錄這個 ref；後者另有 `"shared_with_development": true`，Production agent auth 只在這個聲明有效時接受它（[AGENT_AUTH.md](AGENT_AUTH.md)「環境隔離」）。所以這個資料庫的每一次寫入，都是正式資料庫的寫入。

以下數字是**當時的快照**，不是即時查詢結果：

- **Migration（2026-10-06 快照，#49 套用後）**：10 個（`20261002120000` 至 `20261011120000`），逐個以 `supabase db push` 套用，本機與遠端清單一致（10／10）。最新一個是 `20261011120000_agent_profiles.sql`（#49），詳見下文「Agent 帳戶資料庫基礎（#49）」。沒有執行 `seed.sql`。
- **Agent 帳戶（2026-10-07 快照）**：#49 套用時 `agent_profiles`、`agent_profile_events` 都是空的；其後 Preview 端到端驗證使用了一次性 bootstrap，建立兩個合成測試帳戶及 3 筆稽核事件（[AGENT_AUTH.md](AGENT_AUTH.md)）。之後的帳戶及事件數目不在 repo 記錄；這個快照不代表目前的數目。
- repo 不含任何 key 或資料庫密碼。寫入工具、本機覆核 API 及 Vercel Functions 只從伺服器端的環境變數讀取 `SUPABASE_SECRET_KEY`。
- Product Catalog 及 Product Facts 資料：事實全部經寫入工具建立，除了 Phase 33 的 3 項覆核決定外，全部仍是 needs_review。Phase 34 結束時的基準如下（2026-10-06 快照；重算方法見 `supabase/checks/phase34_baseline.sql` 及 `docs/PHASE_34_REPORT.md`）：

| 項目 | 數目 |
| --- | --- |
| Catalog（insurers／products／versions／documents／sources） | 1 / 7 / 7 / 11 / 18 |
| 事實類型／條件 | 103 / 29 |
| product_facts | 418 |
| product_fact_evidence | 801 |
| product_fact_review_events | 4 |
| product_fact_authority_events | 81 |
| product_fact_relations | 20 |

## 共用專案：`insurance-ai-dev` 同時是正式環境（#60）

決定：正式上線沿用 `insurance-ai-dev`（`pnpqygovifkiblnlxcnd`），與 Development／Preview **共用**；沒有獨立的 Production project，也不升級付費方案。所以這個資料庫**今後按正式環境管理**：

- **不自動** seed、reset、清空或搬移資料。不對遠端執行 `supabase db reset --linked`、`seed.sql` 或 `--include-seed`；新 migration 先在 PGlite／本地驗證，再經授權以 `supabase db push --linked` 套用。
- 現有的合成測試帳戶（`agent-dev-bootstrap-admin@example.com`、`agent-dev-e2e-agent@example.com`）及其稽核紀錄（3 筆事件）**保留**；一次性 bootstrap 已經使用，不重跑。正式帳戶的建立方式見 [AGENT_AUTH.md](AGENT_AUTH.md)「正式帳戶」。
- Python writers（`write_catalog`、`write_facts`、`load_vocabulary`）及本機覆核 API 的限制不變（只接受 committed Development ref），但這個 ref 現在就是正式資料庫：`--apply` 及覆核 API 的寫入都是**正式資料的寫入**，每次需要授權。覆核 API 另外在任何 Vercel 環境都拒絕執行（#60）。
- Preview 與 Production 共用同一個 Auth：同一組帳戶可以登入兩者；Preview 只應分享給已獲授權的人。
- Free plan 的專案若長時間沒有活動可能被暫停（以 Supabase 現行條款為準）；暫停期間登入及 `/api/me` 會失敗（503）。

## 環境分工

| 環境 | 用途 | 資料 | 誰可以改 |
| --- | --- | --- | --- |
| **Local** | 日常開發及 CI：`web/db/catalogSchema.test.ts` 在 PGlite 執行全部 migration 及 seed；有 Docker 時可另跑完整的本地 Supabase | 只有 seed 及合成測試資料 | 任何開發者 |
| **`insurance-ai-dev`**（唯一的遠端 project；Development、Preview 及 Production 共用，見上文「共用專案」） | Vercel Preview 及 Production 的 agent auth、產品資料 writers；按正式環境管理 | 公開官方產品資料、合成測試帳戶、正式 agent 帳戶（如已建立）；沒有客戶資料 | 經 `supabase db push --linked` 或寫入工具；每次都是正式資料庫的改動 |

原則：

- 遠端只有一個 project，**沒有**資料庫層面的 Development／Production 隔離。部署環境的檢查（committed ref、`VERCEL_ENV`、preflight）只防止部署指向錯誤的 project，不分開資料。
- 每個 migration 先在 Local（PGlite 測試）通過，再以 `db push --dry-run` 確認只有預期的檔案，才套用到遠端。
- 遠端不執行 `seed.sql`，不作 migration 實驗。

## 需要用戶人手完成的步驟（Development 已完成）

`insurance-ai-dev` 已按以下步驟建立及連結；#60 決定不另建 Production project。本 repo 的自動化工具不會建立或修改任何遠端資源。日後如要另建 project（例如把 Development 與 Production 分開）：

1. 在 Supabase Dashboard 建立**新的** project，名稱清楚標示，例如 `insurance-ai-dev`；region 按團隊資料政策選擇（香港用戶可考慮 Singapore／Tokyo，須團隊確認）。
2. 建立時保留預設的 Data API 設定即可。migration 已明確設定權限，所以無論「automatically expose new tables」是否開啟，結果都相同。
3. 不要在 Development project 加入真實客戶資料。
4. 把 project ref 告訴開發者（project ref 不是 secret）。資料庫密碼及 secret key 不要貼在 issue、PR 或聊天記錄。
5. 授權開發者對**該 Development project** 執行 `supabase link` 及 `supabase db push`。
6. 分開之後須更新 `supabase/development-project.json` 及 `supabase/production-project.json`（移除 `shared_with_development`），並重新檢查 Preview 及 Production 的變數。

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

`link` 的對象記錄在 `supabase/.temp/`（已被 `.gitignore`）。每次 `db push` 前先用 `migration list` 或 Dashboard 確認連結的是 `insurance-ai-dev`。這個 project 同時是正式資料庫，所以 `db push` 會直接改動正式環境。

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
- Reviewer 身份（`PRODUCT_FACT_REVIEWER_ID`、`reviewer_id`）不在 #49 範圍，沒有改動，也沒有加 FK。

### Development 套用及驗證（2026-10-06）

`20261011120000_agent_profiles.sql` 經授權以 `supabase db push --linked` 套用到 `insurance-ai-dev`（`seeds: []`、`roles: []`，沒有錯誤）。套用前的 dry-run 只列出這一個檔案；套用前 Phase 34 baseline 亦已核對一次。

套用後驗證：

- migration 清單本機／遠端 10／10；`db push --dry-run` 回應 `Remote database is up to date.`
- 既有 Product Catalog／Product Facts 資料不變：行數 1／7／7／11／18、103／29、418、801、4、81、20，`supabase/checks/phase34_baseline.sql` 的 **12 個 digest 全部與 Phase 34 相同**（套用前、套用後及測試後各核對一次）。

在真實 Supabase 確認：

- 指向 `auth.users(id)` 的 FK 可以建立（migration 成功）；`auth.users.id` 是 `uuid` PK（`users_pkey`），由 `supabase_auth_admin` 擁有，`postgres` 有 `auth` schema USAGE 及 `auth.users` REFERENCES。這是 project 內第一個從 public 指向 `auth.users` 的 FK；原有 10 個都在 `auth` schema 內（CASCADE／SET NULL）。
- 5 個新 FK 全部 `ON DELETE RESTRICT`；兩個 table RLS 開啟、0 個 policy；欄位、check、unique 及 index 與 migration 相同。
- 20 個 `agent_profile*` 函式全部 SECURITY INVOKER、`search_path=""`；RPC 只有 service_role 可執行；5 個 trigger 函式連 service_role 也不能執行。
- table 權限：anon／authenticated 沒有任何權限；service_role 對 `agent_profiles` 有 SELECT／INSERT／UPDATE，對 `agent_profile_events` 有 SELECT／INSERT，不能 DELETE／TRUNCATE，亦不能 UPDATE events。另見下文 MAINTAIN 一項。
- `agent_profile_events_seq_seq`：PUBLIC／anon／authenticated 沒有權限，service_role 只有 USAGE。
- rollback-only 測試全部通過（每個 transaction 以 ROLLBACK 結束，沒有 COMMIT；合成 id、沒有 email），結果見 [AGENT_AUTH.md](AGENT_AUTH.md)。測試後合成 auth user 0 個，兩個新 table 0 行。

需要注意：

- **FK 錯誤碼**：真實 PostgreSQL 17.11 刪除被引用的 `auth.users` 行時回應 **23503**（`foreign_key_violation`，constraint `agent_profiles_user_id_fkey`）；PGlite 曾回應 23001（`restrict_violation`）。日後伺服器層應把兩者視為同一個「被引用的用戶不能刪除」情況。
- **Auth Admin API／Dashboard 刪除路徑：尚未驗證。** 資料庫層直接 DELETE 被引用的 `auth.users` 行已實測被拒絕；但經 Admin API 或 Dashboard 刪除需要一個已 commit 的 profile，在 `agent_profiles` 為空時會消耗 Development 的一次性 bootstrap，所以未測試。
- **MAINTAIN 權限**：service_role 對兩個新 table 另有 PostgreSQL 17 的 MAINTAIN 權限，來自這個 project 為 `postgres` 擁有的 table 設定的預設 ACL（migration 的 revoke 清單沒有列出 MAINTAIN）。MAINTAIN 容許 VACUUM、ANALYZE、REINDEX、LOCK TABLE 等維護操作；service_role 仍然不能 DELETE／TRUNCATE profile，亦不能 UPDATE／DELETE／TRUNCATE events。這不是現時的資料完整性問題，但應以**另一個 follow-up migration** 撤銷（不修改已套用的 migration），由 #51 追蹤，尚未實作。
- 不要執行 `supabase config push`，除非另行審核及授權。

## 環境變數命名

| 變數 | 用途 | 可以進瀏覽器？ |
| --- | --- | --- |
| `SUPABASE_URL` | project API URL | 可以（不是 secret） |
| `SUPABASE_PUBLISHABLE_KEY` | publishable key（舊稱 anon key）；受 RLS 限制 | 可以，但目前產品目錄對瀏覽器角色全部拒絕 |
| `SUPABASE_SECRET_KEY` | secret key（舊稱 service_role key）；**略過 RLS** | **絕不可以**：只放伺服器端，不可加 `VITE_` 前綴，不可放進 repo |

Vercel：Preview 及 Production 都指向共用的 `insurance-ai-dev`；secret key 設為 Sensitive／Secret。2026-10-08 只核對名稱：Production 已設定 agent 登入的六個變數，Preview 只為兩個分支設定（[DEPLOYMENT.md](DEPLOYMENT.md)「Agent 登入變數」）。

讀取這些變數的程式：

- 寫入工具及本機覆核 API（`web/server/productFactReview.ts`）：`SUPABASE_PROJECT_REF`、`EXPECTED_SUPABASE_PROJECT_REF`、`SUPABASE_SECRET_KEY`，只接受 Development 的 ref。
- Agent 伺服器端驗證（#52，`web/server/auth.ts`；Vercel 的 `/api/me` 及 `/api/needs-analysis`）：`SUPABASE_URL`（必須正是 `https://<ref>.supabase.co`）、`SUPABASE_SECRET_KEY`、`SUPABASE_PROJECT_REF`、`EXPECTED_SUPABASE_PROJECT_REF`。ref 依部署環境而定（#56）：Production 只接受 `supabase/production-project.json`（共用的 `insurance-ai-dev`，並須有效聲明 `shared_with_development`），Preview 及本機只接受 `supabase/development-project.json`（同一個 ref），見 [AGENT_AUTH.md](AGENT_AUTH.md)「環境隔離」。全部只在伺服器讀取；未設定時受保護的路由回應 503 `auth_not_configured`。access token 以 `<SUPABASE_URL>/auth/v1/.well-known/jwks.json` 驗證，不使用任何 JWT secret。
- 瀏覽器登入（#54，`web/src/auth/`）：`VITE_SUPABASE_URL` 及 `VITE_SUPABASE_PUBLISHABLE_KEY`（即上表的 URL 及 publishable key，以 `VITE_` 前綴在 build 時放入瀏覽器 bundle）。只可以是 publishable key（或 legacy anon key）；secret／service-role key 會被 app 拒絕，`npm run build` 的 bundle check 亦會失敗。

## 寫入資料庫前的規則

- `product_documents.source_url` 必須是官方 https 網址（資料庫 `NOT NULL` 及 check constraint）。Importer 可以產生缺少 `source_url` 的 `needs_review` 記錄，但日後的 DB writer **不得**寫入缺少 `source_url` 的文件；應先在 `data/import/manulife/manifest.json` 補上。不會為了缺資料而把欄位改為 nullable。
- 每項記錄須經人工覆核；`identity_check` 為 `mismatch`／`unverified` 或有 `document_type_conflict` 的記錄不可寫入，直至覆核解決。
- 寫入只在伺服器端以 secret key 進行，目標是 committed Development ref，即共用的 `insurance-ai-dev`（正式資料庫）。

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
- **Development 關卡**：`SUPABASE_PROJECT_REF` 及 `EXPECTED_SUPABASE_PROJECT_REF` 必須等於 `supabase/development-project.json` 的 ref（亦須與 CLI linked ref 一致）。網址只由該 ref 組成，不接受自訂 URL。這個 ref 也是 Production 使用的共用 project，所以 `--apply` 寫入的是正式資料庫。
- **`SUPABASE_SECRET_KEY`**：只在本機 shell 環境設定（不要寫入檔案、不要加 `VITE_`、不要 commit）；程式不會輸出它。
- **資料庫端**：`product_catalog_plan_import` 宣告為 STABLE，PostgreSQL 會拒絕其中任何寫入，所以 dry-run 不會改動資料；`product_catalog_apply_import` 在同一交易內重新計劃，有 blocker 即拒絕，任何錯誤都會整批 rollback。同一 `source_url` 出現不同 SHA-256 時停止並交人工覆核，不會覆蓋或停用舊文件。
