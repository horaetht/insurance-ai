# Vercel 部署（Issue #11）

App 仍然只使用虛構資料，不接受真實客戶資料。Production 已部署，並有 agent 登入（#52、#54）；登入後的驗證記錄在 #11，經理試用與實機 Safari 結果記錄在 #10。

## 正式入口

**正式分享的網址只有 <https://insurance-ai-web-alpha.vercel.app>。**

| 網址 | 性質 | 是否跟隨 Production |
|---|---|---|
| `insurance-ai-web-alpha.vercel.app` | 專案唯一的 Production domain（專案 domain 清單只有它） | 是：`autoAssignCustomDomains` 開啟，每次 Production 部署自動指派 |
| `insurance-ai-web-online-garage.vercel.app` | 專案建立時產生的 alias，**不是**專案 domain | **不保證**：2026-10-06 之前每次都跟隨，但 2026-10-08 07:57 的 Production 部署（`8210f14`）沒有指派它，2026-10-08 查核時它仍指向 `7cc0d54` 的部署；原因 UNKNOWN（見下文「歷史紀錄」） |

不要分享 `online-garage` 網址，也不要以它作驗證依據。它仍可開啟，而且同樣有 app 登入及 API 驗證；是否移除、或加為 Production domain，尚未決定。

**存取保護設定**：Vercel Authentication 為 **Standard Protection (Legacy)**（專案設定 `ssoProtection.deploymentType = prod_deployment_urls_and_all_previews`；2026-10-08 01:31 UTC 由 All Deployments 經 CLI 改為 Standard Protection，再改為 Standard Protection (Legacy)，見 Vercel activity）。效果：Production domain 不經 Vercel 登入；個別 deployment URL 及所有 Preview 需要 Vercel 登入。

## 部署查核快照（2026-10-08，PR #62 合併前）

以下是當時的唯讀查核結果，不代表即時狀態。

| 項目 | 當時狀態 |
|---|---|
| Vercel 專案 | `insurance-ai-web`（team `online-garage`），連接 `horaetht/insurance-ai`；Online Garage 其他專案沒有改動 |
| Production 網址 | `insurance-ai-web-alpha.vercel.app`、`insurance-ai-web-online-garage.vercel.app` |
| 當時的 Production deployment | `insurance-ai-kzugys1ku-online-garage.vercel.app`，Ready，由 `main` `7cc0d54` 建置；build log 顯示 auth preflight ok、bundle check ok |
| 存取保護（實測） | 兩個 Production 網址不經 Vercel Authentication，直接顯示 app 登入頁；個別 deployment URL 及 Preview URL 仍轉到 Vercel 登入。設定名稱當時未讀取，其後確認為 Standard Protection (Legacy)（見上文） |
| 未登入的 API | `/api/me`（沒有 token 或 token 無效）、`POST /api/needs-analysis` 及 `GET /api/product-catalog`（#64）都回應 401 `unauthenticated`；覆核 API 沒有部署（404） |
| 登入後的驗證 | 見 #11；本文件不記錄結果 |

查核只用未登入的 HTTP 請求及 `vercel ls`／`vercel inspect`／`vercel env ls`（只看名稱）。

## 建置設定

Vercel 專案 `insurance-ai-web`，使用 horaetht/insurance-ai，不修改 Online Garage 其他專案。

| 設定 | 值 |
|---|---|
| Root Directory | repo 根目錄（./），不要選 web |
| Framework | Vite |
| Install Command | npm --prefix web ci |
| Build Command | npm --prefix web run build |
| Output Directory | web/dist |
| Node.js | 24.x |
| Environment Variables | Production build 需要六個 agent 登入變數（見下文「Agent 登入變數」），否則 preflight 令 build 失敗。AI 變數可選，見下文「AI 分析需求供應商設定」 |

根目錄的 vercel.json 固定建置命令；整個 repo 必須可供建置使用（Functions 讀取 `supabase/*.json`）。公開輸出僅為 web/dist。自 #64 起虛構案例不再打包到瀏覽器 JS，bundle check 會令含有虛構案例內容的 build 失敗；仍然不能把真實客戶資料放進 fixtures。

## 發布與存取

1. 確認 PR 的最新 CI 通過並完成 review。不要在不清楚保護狀態時分享網址。
2. 生產分支是 `main`；推到 `main` 會觸發 Production build。
3. **兩層存取控制（現況）**：
   - **Production 網址**：不經 Vercel Authentication，app 本身的 agent 登入（AuthGate，`/api/me`）是入口；受保護的 API 在伺服器端驗證 token 及 `agent_profiles`（[AGENT_AUTH.md](AGENT_AUTH.md)）。
   - **個別 deployment URL 及 Preview**：仍由 Vercel Authentication 保護，需要獲授權的 Vercel 帳戶。
4. Production 網址的靜態檔案（HTML、JS）不需登入即可下載；app 在 `/api/me` 確認前不顯示內容，但 bundle 本身不是秘密。所以 bundle 及 fixtures 絕不可含真實客戶資料、secret 或內部資料。GitHub private、noindex 都不是存取控制。
5. 改動 Deployment Protection 會改變誰可以存取 Production：改動前先確認 app 登入及 API 拒絕仍然有效，改動後以未登入的瀏覽器測試兩個 Production 網址、一個 deployment URL 及一個 Preview URL。
6. 不要把 Vercel token、密碼或 API key 寫入前端；不要在 repo 保存或公開分享繞過保護的 token／link。

App 登入只確認使用者是 active agent；客戶分配、留存及刪除等資料控制仍屬 #6，尚未實作。X-Robots-Tag 和 robots meta 只向搜尋引擎表示不要索引，不阻止存取。

## AI 分析需求供應商設定

`/api/needs-analysis` 先要求 active agent（#52，見 [AGENT_AUTH.md](AGENT_AUTH.md)）：沒有這個部署可用的 Supabase 伺服器變數時回應 JSON 503 `auth_not_configured`；沒有有效 access token 時回應 401 `unauthenticated`。瀏覽器登入（#54）在 build 時需要 `VITE_SUPABASE_URL` 及 `VITE_SUPABASE_PUBLISHABLE_KEY`（只可以是 publishable key；見下文「Agent 登入變數」）；沒有這兩個變數時 app 只顯示「此環境未設定登入」。#56 的 build preflight 令沒有完整 auth 變數的 Production build 失敗，先前的 Production 版本保持上線。通過驗證後，未設 AI 變數時回應 JSON 503 `not_configured`，表單提示改用手動選擇目標。只有在團隊批准供應商資料政策（#6）後才可啟用；先在 Preview 驗證，Production 需另行授權。2026-10-08 查核：Production 已設定下表的 Azure OpenAI 變數名稱（2026-10-02 前後加入）；#6 的資料政策批准紀錄不在 repo（UNKNOWN），Production 上登入後的 AI 200 結果記錄在 #11。所有變數只在伺服器讀取：在 Vercel 設為 Sensitive，不可加 `VITE_` 前綴，不可放入 repo。

計劃供應商為 **Azure OpenAI**（`AI_PROVIDER=azure_openai`）。直接 OpenAI（`openai`）、Anthropic（`anthropic`）及本地示範（`stub`）保留，但只在明確選擇時啟用。

### Azure OpenAI 變數

| 變數 | 必需 | 值 |
|---|---|---|
| `AI_PROVIDER` | 是 | `azure_openai` |
| `AZURE_OPENAI_API_KEY` | 是 | Azure portal → 資源 → Keys and Endpoint 的 key |
| `AZURE_OPENAI_ENDPOINT` | 是 | 資源端點，例如 `https://<resource>.openai.azure.com/`（亦接受 `.services.ai.azure.com`）。程式自動加上 `/openai/v1/`；其他主機、`http`、查詢字串或其他路徑一律拒絕 |
| `AZURE_OPENAI_DEPLOYMENT` | 是 | 部署模型時自訂的 deployment name（不是模型名稱）；只可用英文字母、數字、`-`、`_`、`.` |
| `AZURE_OPENAI_REASONING_EFFORT` | 否 | `none`／`minimal`／`low`／`medium`／`high`／`omit`，預設 `low`。部署的是非推理模型（如 `gpt-4.1`）時設為 `omit` |

`AI_MODEL` 與 `OPENAI_API_KEY` 不用於 Azure。任何一項缺少或無效時功能保持關閉，日誌只記錄 `needs-analysis config_error=azure_openai`，不會記錄設定值。

調用方式（根據 Microsoft Learn「Azure OpenAI v1 API」及「Structured outputs」文件，查核日期 2026-10-01）：官方 `openai` npm 套件的 `OpenAI` client，`baseURL` 為 `https://<resource>.openai.azure.com/openai/v1/`，以 API key 驗證，不需 `api-version`；Responses API，`model` 為 deployment name，`text.format` 為 strict `json_schema`，`max_output_tokens: 4000`，`store: false`（Azure 預設保存回應 30 日）。SDK timeout 20 秒、不重試，在 `vercel.json` 的函數上限 30 秒之內。refusal、`incomplete`（包括 `content_filter`、`max_output_tokens`）、`failed` 及 API 錯誤都回應 502 `provider_error`；格式不符或目標不在選項內會被拒絕。日誌只記錄固定錯誤代碼。

### Azure 資源與部署（香港使用）

- 地區：Microsoft 文件列出的 Responses API 支援地區**不包括 East Asia（香港）**；亞洲可選例如 `southeastasia`、`japaneast`、`koreacentral`。各模型在各地區的供應以 Microsoft「Foundry Models sold by Azure」頁為準。
- 部署類型決定推理資料在哪裏處理：Global 可在任何 Azure 地區處理；Data Zone（APAC）限於亞太資料區；Standard（地區）限於所選 Azure geography。靜態儲存的資料留在資源所在 geography。按 #6 的資料政策選擇，並記錄所選地區及類型。
- 模型須支援 Responses API 及 structured outputs（見 Microsoft「Structured outputs」頁的支援模型清單）。推理模型（如 gpt-5 系列）可用預設 `low`；非推理模型（如 gpt-4.1）設 `AZURE_OPENAI_REASONING_EFFORT=omit`。
- 建議為此工具使用獨立資源或部署、設定配額，並定期輪換 key。Entra ID（managed identity）驗證在 Vercel 上不適用，因此使用 API key。

### 啟用步驟（Preview 先行）

1. 確認 #6 已批准資料政策，且使用者授權在哪個環境啟用。
2. Vercel → Settings → Environment Variables：新增上表變數，環境只選 Preview（可限定分支），key 設為 Sensitive。不要勾選 Production。
3. 重新部署該 Preview（環境變數只在新部署生效）。
4. 用 `vercel curl /api/needs-analysis --deployment <preview URL>` 以虛構文字測試：GET 應為 JSON 405；沒有 token 的 POST 應為 JSON 401（或未設 Supabase 變數時 503 `auth_not_configured`），而且不會呼叫 AI；帶合成 Development agent 的 access token 時，POST 應為 JSON 200 並通過格式驗證，17 KB 請求應為 JSON 413（需要先有登入流程或合成帳戶，另行授權）；`vercel logs` 不應有例外、token、設定值或請求內容。
5. 停用時刪除變數並重新部署；確認回應回到 JSON 503。

Production 啟用需另行確認，步驟相同但環境選 Production。

### 其他供應商（預設關閉）

| `AI_PROVIDER` | 需要的變數 | 備註 |
|---|---|---|
| `openai` | `OPENAI_API_KEY`；可選 `AI_MODEL`（預設 `gpt-6.1-sol`） | 直接 OpenAI API，base URL 固定為 `https://api.openai.com/v1`（不讀 `OPENAI_BASE_URL`），`store: false` |
| `anthropic` | `ANTHROPIC_API_KEY`；可選 `AI_MODEL`（預設 `claude-opus-5-5`） | |
| `stub` | 無 | 本地關鍵字示範，並非 AI，不可用於試用 |

## Agent 登入變數（#52、#54、#56、#60）

Production 與 Preview 都使用**共用的** Supabase 專案 `insurance-ai-dev`（`pnpqygovifkiblnlxcnd`，#60 決定）；這不是獨立的 Production project。登入需要以下六個變數。

**Preview（目前已設定）**：2026-10-07 經授權只為分支 `feature/frontend-agent-login` 及 `fix/auth-session-immediate-clear` 設定。

**Production（已設定；2026-10-08 以 `vercel env ls production` 只核對名稱及範圍）**：六個變數都只在 **Production** 環境，不限分支；`SUPABASE_SECRET_KEY` 為 Secret 類型。下表的值是預期的格式，不是查核輸出：

| 變數 | 位置 | Production 的值 | 類型 |
|---|---|---|---|
| `VITE_SUPABASE_URL` | 瀏覽器（build 時放入 bundle） | `https://pnpqygovifkiblnlxcnd.supabase.co` | 一般（非 secret） |
| `VITE_SUPABASE_PUBLISHABLE_KEY` | 瀏覽器（build 時放入 bundle） | 該專案的 **publishable** key（`sb_publishable_…`；公開設計，但不可是 secret key） | 一般 |
| `SUPABASE_URL` | 伺服器 | 同上 URL | 一般 |
| `SUPABASE_PROJECT_REF` | 伺服器 | `pnpqygovifkiblnlxcnd` | 一般 |
| `EXPECTED_SUPABASE_PROJECT_REF` | 伺服器 | `pnpqygovifkiblnlxcnd` | 一般 |
| `SUPABASE_SECRET_KEY` | 伺服器 | 該專案的 secret key（`sb_secret_…`）；建議在 Supabase 另建一個只給 Vercel Production 用的 secret key，以便日後可獨立撤銷 | **Sensitive** |

Production 另有五個 AI 變數（2026-10-08 只核對名稱）：`AI_PROVIDER`、`AZURE_OPENAI_ENDPOINT`、`AZURE_OPENAI_DEPLOYMENT`、`AZURE_OPENAI_REASONING_EFFORT`、`AZURE_OPENAI_API_KEY`（Secret 類型）。

- 伺服器只接受這個部署的 **committed** ref：Production 是 `supabase/production-project.json`（共用專案，明確聲明 `shared_with_development`），其他是 `supabase/development-project.json`（[AGENT_AUTH.md](AGENT_AUTH.md)「環境隔離」）。其他 project、URL／ref 不一致都被拒絕。
- **Build preflight**（#56）：`npm run build` 在打包前核對六個變數、URL／ref、前後端同一 project、key 類型及 `VITE_*` 不含 secret；失敗時只列出代碼及變數名稱。**Production 沒有上表變數時，Production build 一律失敗**，Vercel 繼續提供上一個 Production 版本。
- `VITE_*` 變數在 build 時固定，改動後需要重新部署。
- Vercel 的 System Environment Variables（`VERCEL_ENV`）必須保持自動提供：Function 沒有 `VERCEL_ENV` 時 agent auth 一律拒絕（`unknown_environment`）。2026-10-07 唯讀查核：已開啟。

## 正式上線（共用 Supabase，#60）

Agent 登入的 Production 上線已經進行，驗收記錄在 #11。

### 歷史紀錄（2026-10-08，Vercel deployment 紀錄及 build log）

| 時間（UTC） | Deployment | 結果 |
|---|---|---|
| 2026-10-06 12:47 | `main` `5799bf5` | Production Ready（登入之前的版本） |
| 2026-10-08 01:10 | `main` `7cc0d54`（`insurance-ai-46tyi5dfg-…`） | Error：auth preflight `missing_variable: SUPABASE_SECRET_KEY`（只有這一項） |
| 2026-10-08 01:16 | `main` `7cc0d54`（`insurance-ai-kzugys1ku-…`），經 Vercel CLI redeploy | Ready：auth preflight ok、bundle check ok；部署時 `autoAssignCustomDomains = false`，即 staged，沒有自動上線 |
| 2026-10-08 01:26:57 | 經 Vercel CLI promote `kzugys1ku` | 01:26:58 指派 2 個 alias；當時兩個 Production 網址都指向它 |
| 2026-10-08 01:31 | 經 Vercel CLI 改動 Vercel Authentication | All Deployments → Standard Protection → Standard Protection (Legacy) |
| 2026-10-08 07:57 | `main` `8210f14`（`insurance-ai-72j60c15q-…`，PR #62） | Ready：auth preflight ok、bundle check ok；只自動指派了 `alpha`，`online-garage` 仍指向 `kzugys1ku` |

證據：`vercel ls`、`vercel inspect`、各 deployment 的 `autoAssignCustomDomains` 及 `alias` 欄位、alias 紀錄的 `updatedAt`、Vercel activity（`manual-deployment-promotion-created`、`aliases-assigned`、`project-sso-protection`）。之後專案的 `autoAssignCustomDomains` 已回到 `true`（由 `system` 更新）。

仍是 UNKNOWN：01:17:03 及 01:20:08 兩次 alias 指派的對象；在 staged 網址做過哪些驗證；正式帳戶是否已建立；`online-garage` 為何不再自動跟隨。

上線時原定的次序（保留作參考）：關閉 auto-assign → 以 merge commit 依次合併疊加的 PR，最後只推一次到 `main` → 該 build 因缺少變數在 preflight 失敗 → 設定六個 Production 變數 → redeploy 為 staged → 建立正式帳戶 → 在 staged 網址驗證 → promote。疊加的 PR 合併到分支而非 default branch，相關 issue 需手動關閉。

### 會影響正式環境的操作

| 操作 | 影響 | 執行前確認 |
|---|---|---|
| 推到 `main`、redeploy、promote | 改變正式入口 `alpha` 的版本（`online-garage` 不保證跟隨） | CI 通過；Production 六個變數齊全；了解 auto-assign 的設定 |
| 改動 Production 環境變數 | `VITE_*` 只在下次 build 生效；伺服器變數在下次部署生效 | 不在 `VITE_*` 放 secret；改動後重新部署並驗證 |
| 改動 Deployment Protection | 改變誰可以開啟 Production、deployment 及 Preview 網址 | 見上文「發布與存取」第 5 點 |
| 建立或停用帳戶、Supabase migration、writers `--apply` | 寫入正式資料庫（共用專案，見 [SUPABASE.md](SUPABASE.md)） | 見 [AGENT_AUTH.md](AGENT_AUTH.md)「正式帳戶」及 SUPABASE.md |
| Rollback | 改變兩個 Production 網址的版本，見下文「回退」 | 目標版本同時有 app 登入及受保護 API 的伺服器身份驗證，而且有該版本的驗證紀錄；回退後在兩個 Production 網址重做未登入／偽造 token 檢查 |

### 產品目錄 API：merge 前的 Preview 驗證（#64）

`GET /api/product-catalog` 的 PostgREST 關聯查詢只能在接上真實 Data API 的部署驗證，所以**在 merge 前**於該 PR 的 Preview 完成；Production 只作上線後複核。需要：該分支的 Preview 有六個 agent 登入變數（現時只設定給兩個舊分支，加入需另行授權），以及一個可登入的 active agent。

1. 未登入及偽造 token → 401 `unauthenticated`（未設變數時是 503 `auth_not_configured`，代表尚未可驗證，不算通過）；POST → 405。
2. Active agent 登入後 → 200，回應通過格式驗證；7 款產品及排除原因與資料庫唯讀查詢一致（`docs/CATALOG_INVENTORY.md`）。
3. 不以核准事實或發佈產品製造正向結果；正向配對以本機合成 fixtures 驗證（`npm test`、`npm run ui:check`）。
4. `vercel logs` 沒有例外、token、key 或資料庫錯誤內容。
5. #81：`POST /api/recommendation` 以合成客戶資料（年齡已確認）→ 200，回應通過瀏覽器的重算核對；未登入 → 401；多出欄位的 body → 400。同樣只讀，不以核准或發佈製造結果。

### 上線驗證項目（結果記錄在 #11）

- 未登入只見登入頁；未登入及偽造 token 呼叫 `/api/me` → 401；未登入 `POST /api/needs-analysis` → 401。
- admin 登入成功，`GET /api/me` → 200，名稱及 role 正確；token 為 ES256。
- 以虛構文字執行 AI 分析需求 → **200**（`not_configured` 不算通過）。
- 登入後開啟「候選比較」：`POST /api/recommendation` → 200，目錄覆蓋表的數目與資料庫一致；未登入的 `GET /api/product-catalog` 及 `POST /api/recommendation` → 401（#64、#81；merge 前須已在 Preview 通過上文的驗證，這裡只是上線後複核）。
- 登出後立即清除登入、重新整理回到登入頁。
- **iPad／Safari**：agent 帳戶基本登入、使用、登出；session 行為與下文一致。
- Function log 不含 token、key、email 或密碼。

### 在 iPad 使用

1. 開啟 <https://insurance-ai-web-alpha.vercel.app> → 直接看到 **app 登入頁**（Production 網址不經 Vercel 登入）：輸入 email 及密碼（Safari／iCloud 鑰匙圈可自動填入）。
2. 使用期間重新整理會保持登入。Session 存在 sessionStorage（[AGENT_AUTH.md](AGENT_AUTH.md)「前端登入」）：一般情況下，新開的分頁沒有 session，分頁關閉後 session 隨之清除；但瀏覽器恢復已關閉的分頁、複製分頁或恢復上次的瀏覽時，可能連同 sessionStorage 一併恢復，session 仍然有效。**關閉分頁不等於登出。**
3. **共用 iPad 離開前必須按「登出」**：登出會先移除儲存的 session，再通知伺服器撤銷它。
4. Safari 在 iPad 上關閉、恢復、複製分頁及從主畫面圖示重新開啟時的實際行為，由 #10 實機記錄；沒有實機結果前視為未驗證。

## 本地與 CI 驗證

在 repo 根目錄：

```sh
npm --prefix web ci
npm --prefix web test
npm --prefix web run build
```

完整 UI 檢查沿用 README 的 npm run ui:check，需要 Playwright Chromium。Vercel 上線是否成功仍須看該次 deployment logs 與 hosted URL，不以 GitHub CI 通過代替。

## 上線驗收

- 記錄分支、commit SHA、Vercel deployment URL、保護設定與測試日期。
- 未登入訪客在 Production 網址只見 app 登入頁，在 deployment／Preview 網址遇到 Vercel 授權頁；登入的 agent 看到空白的面談表格（沒有預填客戶）。
- 電腦與 iPad Safari 的橫直屏、鍵盤、觸控和返回正常；資料不足案例亦可展示。
- 無效數字不能進入展示；未知與 0 不混淆；「清除全部」回到空白表格。
- 原型與勿輸入真實資料提示可見；沒有報價；候選比較只顯示目錄的真實狀態，讀取失敗時顯示錯誤，不顯示示範結果。
- 重新整理清除輸入，沒有客戶資料保存。瀏覽器沒有應用錯誤或失敗資源請求。
- 將經理意見與實機型號／系統版本記錄在 #10。只有真正部署並驗證後才完成 #11。

## 回退

若上線失敗或保護未驗證，停止分享；保持保護開啟。使用 Vercel 的 deployment history 選回已驗證版本，或經 review 後回退程式並重新部署。沒有先前版本時，將試用保持不可供外部使用，先修正再驗證。

**回退目標的條件**：目標版本必須同時具備：

- app 登入（AuthGate）；
- 受保護 API（`/api/me`、`POST /api/needs-analysis`）的伺服器端身份驗證（#52）；
- 該版本的驗證紀錄（例如 #11 的檢查結果）。

**回退後**，在兩個 Production 網址（`insurance-ai-web-alpha.vercel.app`、`insurance-ai-web-online-garage.vercel.app`）重新確認：

- 沒有 token 及偽造 token 呼叫 `/api/me` → 401；
- 沒有 token 及偽造 token 的 `POST /api/needs-analysis` → 401，而且沒有呼叫 AI。

**不要直接回退到登入之前的 deployment**（例如 `5799bf5`）：那些版本沒有 app 登入，`/api/needs-analysis` 也不驗證身份；Production 網址現在不經 Vercel Authentication，所以回退會令 app 及 AI 端點對任何人開放（Instant Rollback 保留該版本原本的環境變數，當時已有 AI 變數）。如必須使用這類版本：

1. 先恢復涵蓋**兩個** Production 網址的 Vercel Authentication。
2. 以未登入的瀏覽器及 HTTP 請求確認兩個網址的頁面及 API（`/api/me`、`/api/needs-analysis`）都被阻擋。
3. 才回退。
4. 回退後再在兩個網址重做第 2 步。

Instant Rollback 後 Vercel 會關閉 auto-assign，以 Undo Rollback／`vercel promote` 恢復。本節只是程序說明；文件更新時沒有進行任何 rollback 或保護設定改動。

## 官方參考

- https://vercel.com/docs/frameworks/frontend/vite
- https://vercel.com/docs/project-configuration
- https://vercel.com/docs/deployment-protection

官方文件查核日期：2026-10-01；部署現況查核日期：2026-10-08。費用、UI 與授權選項仍以實際帳戶為準。
