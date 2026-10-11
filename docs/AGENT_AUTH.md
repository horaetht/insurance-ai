# Agent 帳戶與登入設計（Login / Agent Account phase）

此文件記錄內部 agent 登入的設計及已作出的決定。資料庫基礎（#49）、伺服器端驗證（#52）、前端登入（#54）、環境隔離（#56）、即時清除 session（#57）及共用 Supabase（#60）**都已 merge 到 `main`**（`7cc0d54`），並已部署到 Production（[DEPLOYMENT.md](DEPLOYMENT.md)「現況」）。Production 上登入後的驗證記錄在 #11；code 已部署不等於 Production 已驗證。

## 現況（2026-10-08）

- **決定（#60）：正式上線沿用現有 Supabase 專案 `insurance-ai-dev`（`pnpqygovifkiblnlxcnd`）**，與 Development／Preview **共用**；這不是獨立的 Production project。不建立新專案、不升級付費方案。這個資料庫今後按正式環境管理（見 [SUPABASE.md](SUPABASE.md)「共用專案」）。
- 資料庫基礎（migration `20261011120000_agent_profiles.sql`）已套用到 `insurance-ai-dev`，套用後驗證通過，詳見 [SUPABASE.md](SUPABASE.md)。
- 一次性 bootstrap **已在 Preview 端到端驗證時使用**（2026-10-07，經授權）：兩個合成測試帳戶（`@example.com`，名稱標示「（測試）」），一個 bootstrap admin、一個已停用的 agent，共 3 筆稽核事件；保留不刪。這是 2026-10-07 的快照：當時沒有任何真實 agent 帳戶；之後是否已建立正式帳戶不在 repo 記錄（UNKNOWN）。
- **環境隔離（#56、#60）**：agent auth 依部署環境只接受一個 committed project。`supabase/production-project.json` 是 `insurance-ai-dev` 的 ref，並明確聲明 `"shared_with_development": true`；所以 Production 與 Preview 都只接受這個共用專案。見下文「環境隔離」。
- **伺服器端驗證（#52，PR #53）**：JWT（JWKS）驗證、`requireAgent()`、`GET /api/me`、`/api/needs-analysis` 需要 active agent。見下文「伺服器端驗證」。
- **前端登入（#54，PR #55）**：email + password 登入頁、瀏覽器 supabase-js、sessionStorage session、AuthGate、登出、API 帶 Bearer token。見下文「前端登入」。
- **Preview 端到端已驗證（2026-10-07，共用 project，合成帳戶）**：真實登入、ES256 JWKS、`/api/me`、停用帳戶即時失效、第二次 bootstrap 被拒、瀏覽器 sessionStorage 及登出。AI 分析 200 未測（該分支沒有 AI 變數）。PR #59 的立即清除 session（攔住登出請求、複製分頁、立即重新整理、refresh／逾時／重新登入 race）亦於同日在 Preview 驗證；iPad／Safari 未測。本機測試仍只用合成 session 及 stub。
- **Production（2026-10-08 唯讀查核）**：六個 agent 登入變數已設定（只核對名稱）；當時（PR #62 合併前）的 Production deployment 由 `7cc0d54` 建置，preflight ok；未登入的 `/api/me` 及 `POST /api/needs-analysis` 回應 401。登入後的檢查（admin 登入、AI 200、登出、iPad）由 #11 追蹤，結果未記錄在這裏。
- **未實作**：admin CLI、review role gate、`reviewer_mismatch`、reviewer 身份遷移、重設密碼、MFA。
- 遠端 Auth 設定（包括 sign-up）沒有經 repo 工具改動。Vercel 環境變數見 [DEPLOYMENT.md](DEPLOYMENT.md)「Agent 登入變數」。

## 原則

- 使用 Supabase Auth；每位 agent 一個帳戶；**不開放 public sign-up**，由 admin 建立帳戶。
- 角色只有三種：`agent`、`manager`、`admin`。不建立 multi-tenant 或組織層級。
- `public.agent_profiles` 是 role 及 status **唯一的授權來源**。`auth.users.user_metadata`（用戶自己可改）、`app_metadata` 及 JWT role claim（要等 token refresh 才更新）都不作授權判斷。
- 離職用 `disabled`，**永不硬刪** `auth.users`，以保留歷史歸屬。
- 不儲存真實客戶資料；profile 不複製 email（email 只在 `auth.users`）。

## 資料庫基礎（#49，migration `20261011120000_agent_profiles.sql`）

### `public.agent_profiles`

| 欄位 | 說明 |
| --- | --- |
| `user_id` | PK，`references auth.users(id) ON DELETE RESTRICT` |
| `display_name` | 已去頭尾空白，1–100 字，不含控制字元 |
| `role` | `agent`／`manager`／`admin` |
| `status` | `active`／`disabled` |
| `created_at`、`updated_at` | 由 trigger 設定 |
| `created_by` | 建立者（active admin）；只有 bootstrap admin 為 NULL |
| `disabled_at`、`disabled_by` | 停用時間及執行停用的 admin；`status = 'disabled'` 時兩者必須有值，`active` 時必須為 NULL |

### `public.agent_profile_events`（append-only）

`id`、`seq`、`user_id`、`action`、`actor_id`、`old_value`、`new_value`、`initial_display_name`（只限 `created`）、`reason`、`created_at`。

`seq` 只由資料庫指定：events guard 先取 advisory lock，再從 `agent_profile_events_seq_seq` 取號，lock 持有至 commit，所以 **seq 次序等於 commit 次序**。INSERT 自行提供 `seq`（包括 `OVERRIDING SYSTEM VALUE`）一律拒絕。

| action | old → new | actor |
| --- | --- | --- |
| `created` | NULL → role；`initial_display_name` 記錄建立時的名稱；status 一律由 `active` 開始 | 建立者；bootstrap 為 NULL |
| `role_changed` | 舊 role → 新 role | active admin，不可是本人 |
| `disabled` | `active` → `disabled` | active admin，不可是本人；**必須有 reason** |
| `enabled` | `disabled` → `active` | active admin，不可是本人 |
| `display_name_changed` | 舊名 → 新名 | active admin（可以改自己的名稱） |

UPDATE、DELETE 及 TRUNCATE 均被拒絕：service_role 沒有這些權限，table owner 亦會被 trigger 拒絕。

### 管理函式（service_role only）

全部為 SECURITY INVOKER、`search_path = ''`，接受一個 jsonb request，回傳 `{profile, event_seq}`：

| 函式 | request |
| --- | --- |
| `agent_profile_bootstrap_admin` | `{user_id, display_name, reason?}` |
| `agent_profile_create` | `{actor_id, user_id, display_name, role, reason?}` |
| `agent_profile_set_role` | `{actor_id, user_id, role, reason?}` |
| `agent_profile_set_status` | `{actor_id, user_id, status, reason?}`（停用必須有 reason） |
| `agent_profile_set_display_name` | `{actor_id, user_id, display_name, reason?}` |

拒絕時回應 P0001 `agent_profile:<code>`：`invalid_request`、`actor_not_authorized`、`already_bootstrapped`、`profile_exists`、`not_found`、`invalid_state`、`no_change`、`self_change`、`last_admin`、`reason_required`。`user_id` 不存在於 `auth.users` 時是 FK 錯誤（23503）。`actor_id` 由日後的伺服器層從已驗證的 session 取得，**不從瀏覽器 request 讀取**。

### 規則（資料庫強制，不只靠函式）

- 每次改動的 actor 必須是 active admin：寫入事件時檢查，**commit 時再檢查一次**（以 `FOR SHARE` 鎖住 actor）。同一 transaction 內 actor 被停用或降級，改動會被拒絕。
- 不可停用或降級最後一個 active admin。檢查前以 `FOR UPDATE` 鎖住其他 active admin（按 `user_id` 次序）：READ COMMITTED 下會等候並重新檢查；REPEATABLE READ／SERIALIZABLE 下，並發改動會引發 serialization failure（40001），不會兩邊都通過。
- admin 不可改自己的 role 或 status（不可自我停用）；display name 可以。
- disabled profile 的 role 不可改，要先 enable。display name 可以改。
- 停用時記錄 `disabled_at`（交易時間）及 `disabled_by`；**重新啟用時兩者清為 NULL**，誰在何時停用仍保留在 events。
- `user_id`、`created_at`、`created_by` 不可改；profile 不可刪除或 TRUNCATE。
- 所有 user／profile FK 均為 `ON DELETE RESTRICT`：有 profile 的 `auth.users` 不能硬刪。Dashboard／Admin API 的「Delete user」**預期因 FK RESTRICT 失敗，需在 Development 真實驗證**。

### 第一個 admin（bootstrap）

一般改動需要一個 active admin，但最初沒有任何 admin。`agent_profile_bootstrap_admin` 是唯一的例外路徑，由資料庫保證：

1. 只在 `agent_profiles` **完全沒有資料**時可行（trigger 檢查，並以 advisory lock 防止並發）。
2. 新 profile 的 `created_by` 為 NULL，必須是 `admin` 及 `active`。
3. `created` 事件的 `actor_id` 為 NULL，在同一 transaction 寫入；只有 bootstrap profile 的 `created` 事件可以沒有 actor。
4. Unique index `agent_profiles_single_bootstrap` 保證整個資料表**永遠最多一行** `created_by IS NULL`。
5. profile 永不刪除或 TRUNCATE，所以第一個 profile 出現後，bootstrap 永遠失敗（`already_bootstrapped`），即使所有 admin 之後都被停用。

日後的 admin CLI 只是呼叫這個函式，不可繞過資料庫檢查。

### 審計一致性（與 #46 同一做法）

每個 profile 的事件，從建立起每個欄位都是一條完整的鏈：

| 欄位 | 起點（`created` 事件） | 之後 |
| --- | --- | --- |
| role | `new_value` | 每筆 `role_changed` 的 old → new |
| status | `active`（新 profile 一律 active） | 每筆 `disabled`／`enabled` 的 old → new |
| display_name | `initial_display_name` | 每筆 `display_name_changed` 的 old → new |

由 deferred constraint trigger 在 commit 時雙向檢查：

1. **profile → event**：插入 profile 需要剛好一筆 `created` 事件，其 role、`initial_display_name` 及 actor 與新 profile 相同；role、status 或 display_name 的每項改動，需要剛好一筆 old／new 相同的事件（`disabled` 亦須 actor 相同），而且在同一 transaction 寫入。
2. **event → profile**：事件必須延續該欄位的鏈：`old_value` 等於同一欄位上一筆事件記錄的值；profile 在本 transaction 被寫入；profile 現時的值等於 `new_value`；actor 在 commit 時仍是 active admin。上一筆事件若不是本 transaction 寫入的，就是已 commit 的歷史，所以事件只能記錄本 transaction 真正作出的改動。捏造、重複或 old 值錯誤的事件都會被拒絕，即使同一 transaction 有其他真實改動。

因此只看事件就可以重建每個 profile 的 role、status 及 display_name（有測試驗證）。

「同一 transaction」以 row 的 `xmin` 與目前 transaction id 比較。Data API 一個 request 就是一個 transaction，所以單獨的 UPDATE 或單獨插入事件都會在 commit 時被拒絕。在 savepoint 或 PL/pgSQL exception block 內作出的改動亦會被拒絕（fail closed），函式不使用這些機制。

## 已作出、留待之後 issue 實作的決定

1. **Review role gate**：queue／detail 給 manager 及 admin 讀取；approve／reject／correct 需要 manager 或 admin，**並且**已驗證的 session `user_id` 等於 `PRODUCT_FACT_REVIEWER_ID`，否則回應 `reviewer_mismatch`。`PRODUCT_FACT_REVIEWER_ID` 本身在這個 phase 不變，亦不為 `reviewer_id` 加 FK；reviewer 身份遷移不屬 #49。
2. **共用 iPad**：Phase 1 瀏覽器 Auth session 使用 `sessionStorage`，不是 `localStorage`（一般情況下 session 不會跨分頁保留，生命週期見下文「前端登入」）。已由 #54 實作。

## 伺服器端驗證（#52）

`web/server/auth.ts`。所有受保護的路由先呼叫 `requireAgent(request, { roles? })`，成功時回傳 `{ user_id, display_name, role, status: "active" }`，失敗時以固定錯誤碼拒絕。

1. **Access token**：只接受 `Authorization: Bearer <Supabase access token>`（scheme 不分大小寫，最長 8192 字元）。以 `jose` 對 `<SUPABASE_URL>/auth/v1/.well-known/jwks.json` 驗證：
   - 只接受非對稱簽名（ES256、RS256）；HS256（legacy 共用 secret）及未簽名的 token 一律拒絕，不讀取 `SUPABASE_JWT_SECRET`。
   - 驗證簽名、`exp`、`iss = <SUPABASE_URL>/auth/v1`、`aud = authenticated`；`sub` 必須是小寫 UUID。
   - 金鑰集快取 10 分鐘；遇到未知 `kid`（金鑰輪換）會重新取得，但最多每 30 秒一次，避免被用作放大攻擊。
2. **每個 request 都查 `agent_profiles`**：以已驗證的 `sub`，經 Data API 以 `SUPABASE_SECRET_KEY` 讀取 `user_id, display_name, role, status`。不跨 request 快取授權狀態，所以停用在下一個 request 即時生效。用戶的 token 不會轉發到 Data API。
3. **授權只來自 `agent_profiles`**：profile 必須存在、`status = active`、role 是 agent／manager／admin 之一，並在 `roles` 允許之內。request body、header、query、`user_metadata`、`app_metadata` 及 JWT 的 `role` claim 都不影響身份或權限。

| 狀態 | 錯誤碼 | 情況 |
| --- | --- | --- |
| 401 | `unauthenticated` | 沒有或無效的 token（格式、簽名、過期、iss、aud、sub、演算法、未知 kid）；附 `WWW-Authenticate: Bearer` |
| 403 | `no_profile` | token 有效，但沒有 profile |
| 403 | `account_disabled` | profile 已停用 |
| 403 | `forbidden` | role 不在允許之內，或 profile 的 role／status 不合法 |
| 503 | `auth_not_configured` | 伺服器沒有這個部署可用的完整 Supabase 設定（見「環境隔離」） |
| 503 | `auth_unavailable` | 無法取得金鑰集或 profile（網絡、Supabase 錯誤、非預期回應） |

`auth_unavailable` 是在指定的錯誤碼之外新增的：它與 `auth_not_configured` 一樣拒絕 request，但能分開「設定缺失」及「暫時無法查核」。回應只有固定錯誤碼，不含 token 內容、JOSE 或 Supabase 的錯誤訊息、email 或帳戶資料。Log 只記錄 `auth error=<code>`，token 驗證成功後再加 `user=<uuid>`；不記錄 token、Authorization header、email 或 secret。

**路由**

- `GET /api/me`（`web/server/me.ts`，Vercel `api/me.ts`）：任何 active agent；回傳 `{ user_id, display_name, role, status }`，不含 email、auth metadata 或時間戳；`cache-control: no-store`。錯誤回應為 `{ "error": "<code>" }`。
- `POST /api/needs-analysis`：任何 active agent／manager／admin。驗證在讀取 body **之前**、在呼叫 AI provider 之前進行；未登入、無 profile、停用或未設定時，provider 呼叫次數為 0（有測試證明）。錯誤沿用該 API 的格式 `{ "status": "error", "error": "<code>" }`。
- `GET /api/product-catalog`（#64，`web/server/productCatalog.ts`，Vercel `api/product-catalog.ts`）：任何 active agent；先驗證身份，才以伺服器 secret key 唯讀查詢產品目錄（同一個由部署環境決定的 project）。請求不帶任何客戶資料。自 #81 起 app 不再直接呼叫此路由（「候選比較」改用下一項），路由保留作唯讀目錄查詢。錯誤格式 `{ "status": "error", "error": "<code>" }`。
- `POST /api/recommendation`（#81，`web/server/recommendation.ts`，Vercel `api/recommendation.ts`）：任何 active agent／manager／admin；身份在讀取 body 及讀取目錄**之前**驗證（未登入、無 profile、停用或其他角色時目錄讀取次數為 0，有測試證明）。Body 只可以是 `{ "client": ClientProfile }`；伺服器自行讀取目錄並配對，不儲存客戶資料，log 只記錄錯誤代碼。錯誤格式同上。
- 本機覆核 API（#33）**不變**：仍然只限本機 loopback、不部署到 Vercel，reviewer 仍來自 `PRODUCT_FACT_REVIEWER_ID`。`requireAgent(request, { roles: ["manager", "admin"] })` 可供日後的 review role gate 使用，但這次沒有接上。

**環境變數**（全部只在伺服器讀取，不可加 `VITE_` 前綴）：`SUPABASE_URL`（必須正是 `https://<ref>.supabase.co`）、`SUPABASE_SECRET_KEY`、`SUPABASE_PROJECT_REF`、`EXPECTED_SUPABASE_PROJECT_REF`。三個 ref（兩個變數及 URL 的 host）都必須是這個部署的 committed ref，見下文「環境隔離」。任何一項缺少或不符，受保護的路由都回應 503 `auth_not_configured`，Function log 只記錄 `agent auth config_error=<代碼>`。

### 環境隔離（#56）

Agent auth 依部署環境只接受一個 Supabase project；期望的 ref 一律來自 Git 內的 committed 檔案，**不是**只比較兩個可能同時填錯的環境變數（`web/server/supabaseEnv.ts`）。

| 執行位置 | 判斷 | 只接受 |
| --- | --- | --- |
| Vercel Function，`VERCEL_ENV=production` | Production | `supabase/production-project.json` 的 ref（#60：共用的 `insurance-ai-dev`） |
| Vercel Function，`VERCEL_ENV=preview` 或 `development`（`vercel dev`） | Development | `supabase/development-project.json` 的 ref |
| Vercel Function，`VERCEL_ENV` 缺少、空白或其他值 | 未知 | 不接受任何 project（`unknown_environment`） |
| 本機（Vite dev／preview server、測試） | Development，**不理會** `VERCEL_ENV` | `supabase/development-project.json` 的 ref |

- 執行位置由程式入口決定（`api/*.ts` 傳入 `platform: "vercel"`，`vite.config.ts` 傳入 `"local"`），沒有預設值。
- **共用專案（#60）**：`production-project.json` 的 `project_ref` 是 `pnpqygovifkiblnlxcnd`，與 `development-project.json` 相同，並有 `"shared_with_development": true`。共用必須明確聲明：ref 相同但沒有聲明（例如複製檔案）、或聲明了但 ref 不同，都當作未設定（`project_not_set`，fail closed）。檔案缺少、ref 為 `null` 或格式不符時同樣如此。
- 其餘檢查不變：URL 及兩個 ref 變數必須一致並等於 committed ref、前後端同一 project、key 類型、build preflight；未知 `VERCEL_ENV` 仍然拒絕。
- **本機覆核 API 只限本機（#60）**：兩個環境共用 ref 後，ref 不能再分辨 Production，所以覆核 API 另外檢查部署環境：環境內有 `VERCEL` 或 `VERCEL_ENV`（包括 Production）即拒絕（`not_local`），不論 ref；它亦沒有 Vercel Function（測試確認 `api/` 只有 `me.ts`、`needs-analysis.ts`），Vite middleware 只接受 loopback。用 `vercel env pull` 把 `VERCEL*` 寫進 `web/.env*` 時，本機覆核 API 也會拒絕（fail closed）。
- 拒絕代碼：`unknown_environment`、`project_not_set`、`wrong_project`（refs 或 URL 不是該 committed ref，包括 Preview 指向 Production、Production 指向 Development）、`missing_url`、`invalid_url`、`missing_secret`。
- 本機覆核 API（#33）及 Python writers **不變**，在任何環境都只接受 Development。

**Build preflight**（`web/server/authPreflight.ts`，在 `vite build` 開始時執行，見 `vite.config.ts`）。它讀取 Vite 及伺服器會看到的全部變數（`.env` 檔及環境變數；Vercel 上即該環境的 project 變數），有問題時 build 失敗，訊息只有代碼及變數名稱，**從不輸出值**：

| Build | 規則 |
| --- | --- |
| Vercel Production | 六個變數全部必須存在；兩個 URL 及兩個 ref 變數都必須是 committed Production ref（共用的 `insurance-ai-dev`）；committed ref 未設定或共用未有效聲明時一律失敗 |
| Vercel Preview／`vercel dev` | 六個都沒有設定可以（app 顯示「此環境未設定登入」）；有任何一個就必須六個齊全並指向 committed Development ref |
| Vercel，`VERCEL_ENV` 未知或缺少 | 失敗（`VERCEL_ENV` 單獨存在時亦按該環境判斷，不當作本機） |
| 本機（CI、ui:check、開發者電腦） | 瀏覽器設定可以是合成值（ui:check），但不可以是**獨立的** Production project（共用專案即 Development，可以）；伺服器 ref 變數如有設定，必須是 Development |
| 任何環境 | `VITE_*` 不可含 secret（`sb_secret_…`、非 anon 的 JWT、或任何伺服器 secret 的值） |

另外：`VITE_SUPABASE_URL` 與 `SUPABASE_URL` 必須是同一個 project（`frontend_backend_mismatch`）；部署時 `VITE_SUPABASE_PUBLISHABLE_KEY` 必須是 `sb_publishable_…`、`SUPABASE_SECRET_KEY` 必須是 `sb_secret_…`（legacy JWT key 不接受）。Build 之後的 `scripts/bundle-check.mjs` 不變，繼續檢查 bundle 不含 secret。

Preflight 不能離線證明 `sb_publishable_`／`sb_secret_` key 屬於哪一個 project（新格式的 key 不含 ref）。key 填錯 project 時 runtime 仍然 fail closed（查 profile 失敗 → 503 `auth_unavailable`），須在 staged Production 驗證中確認。

**超時**：取得金鑰集及查 profile 各最多 2 秒（金鑰集通常已快取）。`/api/needs-analysis` 的 30 秒預算已計入這 4 秒（有測試）。

**測試**（不連網，不用真實 Supabase）：`web/server/testAuth.ts` 以本機產生的 ES256／RS256 金鑰簽發 token，並以假的 JWKS 及 `agent_profiles` 回應；`auth.test.ts`、`me.test.ts` 及 `needsAnalysis.test.ts` 涵蓋上述各項。

## 前端登入（#54）

`web/src/auth/`。已在本機測試，並於 2026-10-07 在 Preview 以合成帳戶端到端驗證（見「現況」）。

- **Client**：`@supabase/supabase-js`，只用 `VITE_SUPABASE_URL`（必須是 `https://<20 字元 ref>.supabase.co`）及 `VITE_SUPABASE_PUBLISHABLE_KEY`（`sb_publishable_…` 或 legacy anon JWT）。`sb_secret_…`、service-role JWT 或無法辨認的 key 一律拒絕，app 停在「此環境未設定登入」。沒有設定時同樣如此，不會發出任何 request。
- **Session 儲存**：一律傳入自訂 storage（不傳的話 supabase-js 會改用 localStorage）。可用時是 **sessionStorage**（同一分頁重新整理會保留；一般情況下新開的分頁沒有 session，分頁關閉後 session 隨之清除，但恢復已關閉的分頁、複製分頁或恢復上次的瀏覽時，瀏覽器可能連同 sessionStorage 一併恢復）；sessionStorage 不能用時只存於記憶體（重新整理需再登入），**不會改用 localStorage**。Storage key 是 `insurance-ai-agent-auth`，加上 supabase-js 由它衍生的 `insurance-ai-agent-auth-…` key。Token 自動 refresh。
- **sessionStorage 不是 XSS 防護**：它的目的只是縮短 session 在瀏覽器保留的時間（共用 iPad），**不能代替登出**。如果 app 發生 XSS，同源的 JavaScript 仍然可以讀取 sessionStorage 內的 session 及 token；防止 XSS 靠的是 React 的轉義（app 沒有使用 `dangerouslySetInnerHTML` 或動態 script）及不把不受信任的內容當 HTML。
- **登入**：email + password（`signInWithPassword`），沒有 sign-up、重設密碼、magic link、OAuth。錯誤只分兩種通用訊息：「登入失敗，請檢查電郵地址及密碼。」或「服務暫時無法使用，請稍後再試。」，不透露 email 是否存在，不顯示 Supabase 的錯誤；失敗後清空密碼欄。
- **身份**：登入成功後以 `Authorization: Bearer <access token>` 呼叫 `GET /api/me`，UI 的 `user_id`、`display_name`、`role`、`status` 只來自它的回應（並檢查格式）。`user_metadata`、`app_metadata`、JWT role claim 及 email 都不用作授權。Token refresh 後不另外呼叫 `/api/me`（伺服器每個 request 都查 `agent_profiles`）；只在載入、登入及重試時呼叫。
- **AuthGate**：四種狀態。loading 只顯示「正在確認登入狀態…」；anonymous 只顯示登入頁；blocked 顯示原因；authenticated 才 render app。`/api/me` 確認之前，app 的任何部分都不在 DOM 內。
- **`/api/me` 結果**：

  | 回應 | 結果 |
  | --- | --- |
  | 200 | 進入 app |
  | 401 `unauthenticated` | 登出本 session，回到登入頁（「登入已過期」） |
  | 403 `no_profile` | 登出，顯示「帳戶尚未啟用」 |
  | 403 `account_disabled` | 登出，顯示「帳戶已停用」 |
  | 403 `forbidden` 或其他 403 | 登出，顯示「帳戶目前無法使用」 |
  | 503 `auth_not_configured`／`auth_unavailable`、網絡錯誤 | **保留 session**，顯示「服務暫時無法使用」及「重試」、「登出」 |

- **受保護 API**：`authorizedFetch(path, init)` 是唯一加上 token 的地方：路徑必須以 `/` 開頭，以本 app 的 origin 解析並正規化後仍在同一 origin 的 `/api/` 之下（`//host`、`/\host`、`/api/../x`、編碼的 `..`、絕對 URL、`javascript:`、`data:` 一律拒絕）；token 從 Supabase session 即時取得，放在 `Authorization` header，**覆寫**呼叫者自帶的 Authorization（不放 URL、body 或 log，也不另存於 React state）。沒有 session 時不發出 request。回應 401／403 時同樣更新上表的狀態，但只限請求發出後沒有登出或重新登入；舊 session 的回應不會影響新 session。503 只交給呼叫者顯示暫時錯誤。`/api/needs-analysis` 經它發出；成功（200）的行為不變。
- **登出及拒絕（#57）**：次序固定為「先移除儲存的 session → 再顯示畫面 → 最後通知伺服器」。按下「登出」、`/api/me` 或受保護 API 回應 401／403 時，先**同步**把 sessionStorage 內的 auth key（`insurance-ai-agent-auth` 及 `insurance-ai-agent-auth-…`；`insurance-ai-agent-authority` 之類的其他 key 不動）移走，然後才顯示登入頁或封鎖畫面；所以畫面一出現，重新整理只會看到登入頁，不會呼叫 `/api/me`。之後在背景執行 `signOut({ scope: "local" })`（伺服器只撤銷這個 session，不影響同一用戶其他裝置），最多等 3 秒，不論成功、失敗或逾時都不顯示結果。
- **每個 session 一個 client（#57）**：supabase-js 的登出請求先等伺服器回應才清除 storage，而且 `dispose()` 不會中止進行中的 refresh；所以只清 storage 不足以防止舊 client 之後寫回或刪除。每個 Supabase client 有自己的 storage 視圖（`SessionSlot`，內部 storageKey 為 `insurance-ai-agent-auth~<n>`，對應到同一個 sessionStorage key）。Session 結束時，舊 client 的視圖改為只有它自己看到的記憶體副本（用來向伺服器撤銷 session），並由新 client 接手；舊 client 之後完成的登出或 refresh 只會改動那份副本，不會令舊 session 回到 sessionStorage，也不會刪除新登入的 session。下一次登入用新 client，不必等舊的登出請求。
- **多分頁**：supabase-js 會以 BroadcastChannel 把其他分頁的 `SIGNED_OUT` 傳到這個分頁，但不會清除這個分頁自己的 sessionStorage。所以收到 `SIGNED_OUT` 時，先檢查這個分頁是否真的已沒有 session，才回到登入頁；避免顯示「已登出」而重新整理後又恢復登入。
- **`#/review`**：不在 AuthGate 之內，保持現有行為（API 只限本機 loopback、不部署）；role gate 屬之後的 issue。
- **Bundle**：supabase-js 在獨立的 `supabase` chunk。`npm run build` 之後執行 `scripts/bundle-check.mjs`：bundle 內出現伺服器變數名稱、伺服器模組標記、`sb_secret_` key 值、非 anon 的 JWT，或建置環境內任何 secret 的值，build 即失敗。
- **已知行為**：supabase-js 載入時會以一個隨機 key 測試 localStorage（寫入後立即刪除），並讀取它自己的 debug 設定 key；session 及 token **從不**寫入 localStorage（ui:check 在登入、token refresh 及登出後都確認 localStorage 是空的）。

**測試**（不連網）：`src/auth/*.test.ts` 以假的 Supabase client 及 `/api` 測試狀態轉換、錯誤處理、登出、token refresh、`authorizedFetch`；`supabase.test.ts` 以**真實的 supabase-js** 配合假的 Auth API 證明 session 只存在 sessionStorage、重新整理可還原、過期會 refresh、登出只撤銷本 session，而且 localStorage 從未被讀寫（Node 環境）。`ui:check`（Chromium）以合成 session 及 stub 測試登入頁、錯誤、loading、blocked、重試、登出、重新整理、Bearer header，以及 token 不出現在 DOM、URL、console。

**#57 的測試刻意令登出請求一直不回應**，不以等待後的結果判定：controller（假 client）及 `supabase.test.ts`（真實 supabase-js）在每次狀態改變的當下記錄 storage，證明 account_disabled、401、一般登出的畫面出現時 auth key 已是 0、伺服器仍收到以舊 token 發出的 `scope=local` 登出、立即重新整理顯示登入頁且沒有 `/api/me` 或 token 請求；另有逾時後舊 client 的 refresh／登出遲到、及登出未完成時重新登入的測試。`ui:check` 以 Playwright 攔住 `/auth/v1/logout` 不回應，用 MutationObserver 在訊息第一次出現的同一個 DOM 變動中讀取 sessionStorage；然後以 `window.open` 複製分頁（新分頁得到當下 sessionStorage 的副本，原頁面不會卸載），確認副本只顯示登入頁、沒有 `/api/me`；最後再實際重新整理。只靠實際重新整理不足夠：它會中止被攔住的登出請求，令舊做法也可能在頁面卸載時剛好清除 storage（已在 Chromium 觀察到）。把次序改回舊做法（先顯示畫面、或登出完成後才清除、或清除時不隔離舊 client）會令這些測試失敗（已驗證）。

## 正式帳戶（#60；需另行授權）

共用專案的一次性 bootstrap **已經使用**（Preview 端到端驗證的合成 admin「Dev Bootstrap Admin（測試）」），不能、也不會重跑。正式帳戶經既有的管理流程建立；**不要把測試 admin 當作正式帳戶**。測試帳戶及其稽核紀錄保留，不刪除。

1. **你的 admin**
   1. Supabase Dashboard → Authentication → Users → Add user → Create new user：你的 email、你自己設定的密碼、勾選 Auto Confirm User（不寄信）。記下新 user 的 UUID。
   2. 查出目前 active 的 admin（現時只有測試 admin）：`select user_id, display_name from public.agent_profiles where role = 'admin' and status = 'active';`
   3. 在 SQL Editor 以 RPC 建立 profile（不直接寫表）：
      `select public.agent_profile_create(jsonb_build_object('actor_id', '<active admin 的 user_id>', 'user_id', '<你的 UUID>', 'display_name', '<你的名稱>', 'role', 'admin', 'reason', 'Production owner admin'));`
      稽核紀錄會記錄建立者是測試 admin，這是 bootstrap 已用掉後唯一的既有路徑。
2. **媽媽的 agent**：同樣先在 Dashboard 建立 auth user（Auto Confirm，密碼由你們當面設定），再以**你的** admin UUID 作 `actor_id` 呼叫 `agent_profile_create`，`role` 為 `agent`。
3. **（建議，待你決定）** 確認你的 admin 可登入後，以你的 admin 為 actor 呼叫 `agent_profile_set_status` 停用測試 admin（`reason` 必填）；profile 及稽核紀錄保留，最後一位 admin 的保護不受影響。
4. 驗證：`select role, status, count(*) from public.agent_profiles group by 1, 2;` 及事件數目與預期相符。

如 SQL Editor 拒絕執行（權限），改由伺服器端以 secret key 呼叫 `/rest/v1/rpc/agent_profile_create`；不要把 secret key 或密碼貼到聊天、issue 或 log。

## 之後的 issue（未實作）

- Production 上線驗證（#11）：Production 變數及部署已完成（[DEPLOYMENT.md](DEPLOYMENT.md)「現況」）；正式帳戶（見上文「正式帳戶」）及登入後的驗證由 #11 追蹤。
- Admin CLI：經 Auth Admin API 建立帳戶、停用時同步 ban；Development ref 關卡。
- Review role gate 及 `reviewer_mismatch`。
- #51：撤銷 service_role 的 MAINTAIN 權限。

## 已知限制

- 停用只改資料庫的 status。受保護的 API 每個 request 都查 status（#52），所以停用即時生效；但已發出的 JWT 本身在到期前仍然有效（可用於直接呼叫 Supabase Auth），同步 Auth ban 屬 admin CLI issue。
- 部署時必須同時有瀏覽器變數（`VITE_SUPABASE_*`，build 時）及伺服器變數（#52）。沒有瀏覽器變數時 app 只顯示「此環境未設定登入」；只有瀏覽器變數而沒有伺服器變數時，登入後 `/api/me` 回應 503，顯示「服務暫時無法使用」。
- 每次載入都會呼叫一次 `/api/me`；登入狀態在前端的副本可能落後，但伺服器每個受保護的 request 都重新檢查，所以停用仍即時生效（下一個 API 呼叫即會被拒絕並回到封鎖畫面）。
- sessionStorage 以分頁為單位：關閉分頁**不等於**登出，分頁恢復或複製時 session 可能仍在。在共用 iPad 上離開前**必須**按「登出」。Safari（iPad）關閉、恢復、複製分頁及從主畫面重開的實際行為由 #10 實機記錄，目前未驗證。
- Development 已使用非對稱 ES256 signing key，Vercel 打包後的 function 能讀取 `supabase/development-project.json`（2026-10-07 Preview 驗證）。`supabase/production-project.json` 以同一方式讀取；讀取失敗時是 503 `auth_not_configured`（fail closed）。2026-10-08 Production 未登入的 `/api/me` 回應 401 而不是 503，即 Production Function 已讀到有效設定；有效 token 的路徑由 #11 驗證。共用專案使用同一個 ES256 key，Production 與 Preview 的 token 互通（同一個 Auth）。
- 沒有速率限制；登入嘗試的限制由 Supabase Auth 負責，API 的速率限制屬之後的工作。
- Supabase Auth Admin API 的 soft delete 不會刪除 `auth.users` 的 row，所以不受 RESTRICT 阻擋；帳戶的停用必須經 `agent_profile_set_status`。
- 同一 transaction 內對同一 profile 的同一欄位作兩次改動（例如 agent → manager → admin）會被拒絕（fail closed）；函式每次只作一項改動。同一 transaction 內建立後再改名可以。
- 並發的正確性以 advisory lock 及 row lock 保證（見上文），但 PGlite 只有一條連線，**不能證明並發情況**；測試只證明 REPEATABLE READ／SERIALIZABLE 下規則仍然成立。
- 直接修改的鎖次序是「profile row → advisory lock」，函式是「advisory lock → row」；兩者並發時 PostgreSQL 可能偵測到 deadlock 並中止其中一個（fail-safe）。
- `agent_profile_events_seq_seq` 只授予 service_role `USAGE`（取號用）；`anon`／`authenticated`／`PUBLIC` 沒有任何權限，即使 project 的預設權限會授予新 sequence。

## Development 實測結果（2026-10-06）

套用後在 `insurance-ai-dev` 以 rollback-only transaction 測試：每個 transaction 以 ROLLBACK 結束、沒有 COMMIT，只用合成 id（沒有 email），在同一 transaction 內插入合成 `auth.users` 行。所以 bootstrap 沒有被消耗，測試後沒有遺留任何資料行。為了在 rollback 之前觸發 deferred 檢查，測試使用 `SET CONSTRAINTS ALL IMMEDIATE`，之後再改回 `DEFERRED`。

| 測試 | 結果 |
| --- | --- |
| bootstrap（rollback-only） | 成功：1 個 active admin、1 筆 `created` 事件（actor NULL，記錄初始名稱） |
| 第二次 bootstrap | 拒絕：`agent_profile:already_bootstrapped` |
| 直接 DELETE 被引用的 `auth.users` 行 | 拒絕：23503，`agent_profiles_user_id_fkey`（見下文錯誤碼） |
| create、改 role、停用、改名（RPC） | 通過：事件鏈 old／new 正確，seq 連續 |
| 改 profile 但沒有事件 | 拒絕（23514） |
| 只有事件、沒有改動 | 拒絕（23514，chain） |
| old_value 錯誤 | 拒絕（23514） |
| 一次改動兩筆事件 | 拒絕（23514） |
| 真實改名加捏造的 `enabled` 事件 | 拒絕（23514，chain） |
| 自行提供 `seq` | 拒絕：`seq is assigned by the database` |
| 最後一個 active admin 自我停用 | 拒絕：`agent_profile:last_admin` |
| anon／authenticated 讀表、呼叫 RPC、使用 sequence | 拒絕（42501） |

觀察：

- **錯誤碼**：真實 PostgreSQL 17.11 對 RESTRICT FK 違反回應 **23503**，PGlite 曾回應 23001。日後伺服器層應把兩者都當作「被引用的用戶不能刪除」。
- **Auth Admin API／Dashboard 刪除路徑：尚未驗證。** 資料庫層 DELETE 已證實被拒絕；但要經 Admin API 測試，需要一個已 commit 的 profile，在表仍為空時會消耗一次性 bootstrap，所以留待有可棄用的 profile 時再驗證。
- **Sequence**：`agent_profile_events_seq_seq` 現時 `last_value = 39`。PostgreSQL 的 sequence 不受 rollback 影響，rollback-only 測試取過的號碼不會退回。這是預期而且無害：第一筆真正的事件可能由 40 開始；`seq` 只用於排序（事件鏈依賴次序，不依賴數值），不要求連續編號。**不要 reset 這個 sequence。**
- **MAINTAIN 權限**：service_role 因 project 的預設 ACL，對兩個新 table 另有 PostgreSQL 17 的 MAINTAIN 權限（容許 VACUUM、ANALYZE、REINDEX、LOCK TABLE 等維護操作）。service_role 仍然不能 DELETE／TRUNCATE profile，亦不能 UPDATE／DELETE／TRUNCATE events，所以不是現時的資料完整性問題；應以另一個 follow-up migration 撤銷，不修改已套用的 migration；由 #51 追蹤，尚未實作。

## 仍需在真實 Supabase 驗證

PGlite 不能證明以下各項；`db push --dry-run` 只列出待套用的檔案，亦不能證明。

- **已在 Development 證實**：migration runner 可以建立指向 `auth.users(id)` 的 FK（`postgres` 有 REFERENCES；`auth.users` 由 `supabase_auth_admin` 擁有）；平台對新物件的實際權限（見上文 MAINTAIN 一項）。
- **仍未驗證**：Dashboard／Admin API 刪除有 profile 的用戶時，是否因 RESTRICT 失敗並整體 rollback；PostgREST 實際使用的隔離等級及 advisory lock 行為（project 的預設隔離等級是 `read committed`）；真正的並發情況。
