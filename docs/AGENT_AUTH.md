# Agent 帳戶與登入設計（Login / Agent Account phase）

此文件記錄內部 agent 登入的設計及已作出的決定。**目前只實作了資料庫基礎（#49）**：沒有登入頁、沒有 session、沒有 JWT 驗證，API 亦未受登入保護。不要聲稱登入已經存在。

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

`id`、`seq`（identity，寫入順序）、`user_id`、`action`、`actor_id`、`old_value`、`new_value`、`reason`、`created_at`。

| action | old → new | actor |
| --- | --- | --- |
| `created` | NULL → role | 建立者；bootstrap 為 NULL |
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

- 每次改動的 actor 必須是 active admin。
- 不可停用或降級最後一個 active admin。
- admin 不可改自己的 role 或 status（不可自我停用）；display name 可以。
- disabled profile 的 role 不可改，要先 enable。display name 可以改。
- 停用時記錄 `disabled_at`（交易時間）及 `disabled_by`；**重新啟用時兩者清為 NULL**，誰在何時停用仍保留在 events。
- `user_id`、`created_at`、`created_by` 不可改；profile 不可刪除或 TRUNCATE。
- 所有 user／profile FK 均為 `ON DELETE RESTRICT`：有 profile 的 `auth.users` 不能硬刪（Dashboard「Delete user」會失敗）。

### 第一個 admin（bootstrap）

一般改動需要一個 active admin，但最初沒有任何 admin。`agent_profile_bootstrap_admin` 是唯一的例外路徑，由資料庫保證：

1. 只在 `agent_profiles` **完全沒有資料**時可行（trigger 檢查，並以 advisory lock 防止並發）。
2. 新 profile 的 `created_by` 為 NULL，必須是 `admin` 及 `active`。
3. `created` 事件的 `actor_id` 為 NULL，在同一 transaction 寫入；只有 bootstrap profile 的 `created` 事件可以沒有 actor。
4. Unique index `agent_profiles_single_bootstrap` 保證整個資料表**永遠最多一行** `created_by IS NULL`。
5. profile 永不刪除或 TRUNCATE，所以第一個 profile 出現後，bootstrap 永遠失敗（`already_bootstrapped`），即使所有 admin 之後都被停用。

日後的 admin CLI 只是呼叫這個函式，不可繞過資料庫檢查。

### 審計一致性（與 #46 同一做法）

由 deferred constraint trigger 在 commit 時雙向檢查：

1. **profile → event**：插入 profile 需要剛好一筆 `created` 事件；role、status 或 display_name 的每項改動，需要剛好一筆 old／new 相同的事件（`created` 及 `disabled` 亦須 actor 相同），而且在同一 transaction 寫入。
2. **event → profile**：事件只可以在作出對應改動的 transaction 內寫入，而且 profile 現時的狀態須與事件記錄的相同。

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
- 同一 transaction 內對同一 profile 作多次相同改動（例如 agent → manager → agent → manager）會被拒絕（fail closed）；函式每次只作一項改動。
- 並發檢查依賴 READ COMMITTED（Data API 預設）。
- 遠端 Supabase 的實際行為（Auth 擁有的 `auth.users`、平台預設權限、Data API）只能在 Development 套用後驗證；#49 沒有套用。
