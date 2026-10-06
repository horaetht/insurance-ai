# Agent 帳戶與登入設計（Login / Agent Account phase）

此文件記錄內部 agent 登入的設計及已作出的決定。**目前只實作了資料庫基礎（#49）**：沒有登入頁、沒有 session、沒有 JWT 驗證，API 亦未受登入保護。不要聲稱登入已經存在。

## 現況（2026-10-06）

- 資料庫基礎（migration `20261011120000_agent_profiles.sql`）已經**套用到 Development**（`insurance-ai-dev`），套用後驗證通過，詳見 [SUPABASE.md](SUPABASE.md)。Production 沒有套用。
- **沒有 bootstrap 任何 admin 或 profile**：`agent_profiles` 及 `agent_profile_events` 都是空的，Development 的**一次性 bootstrap 仍未使用**。
- 沒有任何真實 agent 帳戶，也沒有建立 auth user。
- 前端（登入頁、supabase-js、AuthGate）及伺服器端（JWT／JWKS 驗證、`/api/me`、API 保護、review role gate、`reviewer_mismatch`）都**未實作**。
- 遠端 Auth 設定（包括 sign-up）沒有改動。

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
2. **共用 iPad**：Phase 1 瀏覽器 Auth session 使用 `sessionStorage`，不是 `localStorage`（關閉分頁即需重新登入）。屬之後的前端 issue。

## 之後的 issue（未實作）

- 伺服器 auth：JWT（JWKS）驗證、每個請求查 `agent_profiles` 的 status 及 role、`/api/me`。
- Admin CLI：經 Auth Admin API 建立帳戶、停用時同步 ban；Development ref 關卡。
- 前端登入／登出、AuthGate；`/api/needs-analysis` 加登入保護。
- Review role gate 及 `reviewer_mismatch`。
- Development 及 Vercel Preview 推出。Production 需另行授權。

## 已知限制

- 停用只改資料庫的 status。在日後的伺服器層每個請求查 status 之前，已發出的 JWT 本身不會失效；同步 Auth ban 屬 admin CLI issue。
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
- **MAINTAIN 權限**：service_role 因 project 的預設 ACL，對兩個新 table 另有 PostgreSQL 17 的 MAINTAIN 權限（容許 VACUUM、ANALYZE、REINDEX、LOCK TABLE 等維護操作）。service_role 仍然不能 DELETE／TRUNCATE profile，亦不能 UPDATE／DELETE／TRUNCATE events，所以不是現時的資料完整性問題；應以另一個 follow-up migration 撤銷，不修改已套用的 migration。建議的 issue：「harden: revoke MAINTAIN from service_role on agent profile tables」（未建立）。

## 仍需在真實 Supabase 驗證

PGlite 不能證明以下各項；`db push --dry-run` 只列出待套用的檔案，亦不能證明。

- **已在 Development 證實**：migration runner 可以建立指向 `auth.users(id)` 的 FK（`postgres` 有 REFERENCES；`auth.users` 由 `supabase_auth_admin` 擁有）；平台對新物件的實際權限（見上文 MAINTAIN 一項）。
- **仍未驗證**：Dashboard／Admin API 刪除有 profile 的用戶時，是否因 RESTRICT 失敗並整體 rollback；PostgREST 實際使用的隔離等級及 advisory lock 行為（project 的預設隔離等級是 `read committed`）；真正的並發情況。
