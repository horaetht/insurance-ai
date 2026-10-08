# Vercel 團隊試用版部署（Issue #11）

目前是虛構資料原型。此文件與 vercel.json 只準備部署；不能證明網站已上線或存取保護已啟用。試用與實機 Safari 結果記錄於 #10。

## 建置設定

建立獨立的 insurance-ai-pilot 專案，使用 horaetht/insurance-ai，不修改 Online Garage。

| 設定 | 值 |
|---|---|
| Root Directory | repo 根目錄（./），不要選 web |
| Framework | Vite |
| Install Command | npm --prefix web ci |
| Build Command | npm --prefix web run build |
| Output Directory | web/dist |
| Node.js | 24.x |
| Environment Variables | 預設不需要（AI 分析需求保持關閉）。啟用方法見下文「AI 分析需求供應商設定」 |

根目錄的 vercel.json 固定建置命令。web/src 會讀取 data/examples，因此整個 repo 必須可供建置使用。公開輸出僅為 web/dist。10 個虛構案例會打包到瀏覽器 JS；未來不能把真實客戶資料放進 fixtures。

## 發布與存取

1. 確認此設定 PR 的最新 CI 通過並完成 review。不要在不清楚保護狀態時分享網址。
2. 在自己的 Vercel 帳戶匯入此 repo，建立獨立專案，確認上述設定。初次試用可以選此 PR 分支；長期生產分支應明確設定為 main。
3. 在專案 Settings → Deployment Protection 啟用 Vercel Authentication，scope 選 All Deployments（包括正式域名）。以帳戶實際選項為準；若無法保護試用 URL，停止分享，不自行升級付費方案。
4. 預設 Standard Protection 不保護正式域名，不足以代表此內部試用版已受保護。GitHub private、noindex 及前端密碼都不是伺服器端存取控制。
5. 測試未登入的實際試用 URL 必須先要求授權；確認靜態資源也受保護。正式域名與 generated deployment URL 均需測試。
6. 經理如何取得試用存取權取決於帳戶提供的授權／分享方式。先確認可用方式，再由使用者授權具體對象與權限；不要在 repo 保存或公開分享繞過保護的 token/link。不要把 Vercel token、密碼或 API key 寫入前端。
7. 保護啟用且驗證通過後，才把 URL 提供給獲授權的團隊試用。後續 Git push 可能觸發 Vercel 自動部署；需要維持同一套 review 流程。

目前尚未實作應用程式登入或客戶權限。Vercel 保護僅是網站入口，不代替後續 #6 的資料控制。X-Robots-Tag 和 robots meta 只向搜尋引擎表示不要索引，不阻止存取。

## AI 分析需求供應商設定

`/api/needs-analysis` 先要求 active agent（#52，見 [AGENT_AUTH.md](AGENT_AUTH.md)）：沒有這個部署可用的 Supabase 伺服器變數時回應 JSON 503 `auth_not_configured`；沒有有效 access token 時回應 401 `unauthenticated`。瀏覽器登入（#54）在 build 時需要 `VITE_SUPABASE_URL` 及 `VITE_SUPABASE_PUBLISHABLE_KEY`（只可以是 publishable key；見下文「Agent 登入變數」）；沒有這兩個變數時 app 只顯示「此環境未設定登入」。Production 還沒有 auth 變數或正式帳戶：#53／#54 合併後，Production 在完成「正式上線（共用 Supabase）」所列步驟前無法登入或使用 AI 分析（#56 的 build preflight 令沒有 auth 變數的 Production build 失敗，先前的 Production 版本保持上線）。通過驗證後，未設 AI 變數時回應 JSON 503 `not_configured`，表單提示改用手動選擇目標。只有在團隊批准供應商資料政策（#6）後才可啟用；先在 Preview 驗證，Production 需另行授權。所有變數只在伺服器讀取：在 Vercel 設為 Sensitive，不可加 `VITE_` 前綴，不可放入 repo。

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

**Production（尚未設定，需另行授權）**：環境只選 **Production**，不限分支：

| 變數 | 位置 | Production 的值 | 類型 |
|---|---|---|---|
| `VITE_SUPABASE_URL` | 瀏覽器（build 時放入 bundle） | `https://pnpqygovifkiblnlxcnd.supabase.co` | 一般（非 secret） |
| `VITE_SUPABASE_PUBLISHABLE_KEY` | 瀏覽器（build 時放入 bundle） | 該專案的 **publishable** key（`sb_publishable_…`；公開設計，但不可是 secret key） | 一般 |
| `SUPABASE_URL` | 伺服器 | 同上 URL | 一般 |
| `SUPABASE_PROJECT_REF` | 伺服器 | `pnpqygovifkiblnlxcnd` | 一般 |
| `EXPECTED_SUPABASE_PROJECT_REF` | 伺服器 | `pnpqygovifkiblnlxcnd` | 一般 |
| `SUPABASE_SECRET_KEY` | 伺服器 | 該專案的 secret key（`sb_secret_…`）；建議在 Supabase 另建一個只給 Vercel Production 用的 secret key，以便日後可獨立撤銷 | **Sensitive** |

保留現有五個 Production AI 變數，不改動：`AI_PROVIDER`、`AZURE_OPENAI_ENDPOINT`、`AZURE_OPENAI_DEPLOYMENT`、`AZURE_OPENAI_REASONING_EFFORT`、`AZURE_OPENAI_API_KEY`（Sensitive）。

- 伺服器只接受這個部署的 **committed** ref：Production 是 `supabase/production-project.json`（共用專案，明確聲明 `shared_with_development`），其他是 `supabase/development-project.json`（[AGENT_AUTH.md](AGENT_AUTH.md)「環境隔離」）。其他 project、URL／ref 不一致都被拒絕。
- **Build preflight**（#56）：`npm run build` 在打包前核對六個變數、URL／ref、前後端同一 project、key 類型及 `VITE_*` 不含 secret；失敗時只列出代碼及變數名稱。**Production 沒有上表變數時，Production build 一律失敗**，Vercel 繼續提供上一個 Production 版本。
- `VITE_*` 變數在 build 時固定，改動後需要重新部署。
- Vercel 的 System Environment Variables（`VERCEL_ENV`）必須保持自動提供：Function 沒有 `VERCEL_ENV` 時 agent auth 一律拒絕（`unknown_environment`）。2026-10-07 唯讀查核：已開啟。

## 正式上線（共用 Supabase，#60；每一步需另行授權）

**避免中間版本上線的次序**。官方文件沒有說明「Auto-assign Custom Production Domains」是否也涵蓋 `insurance-ai-web-alpha.vercel.app`（這個專案唯一的正式網址，屬 `*.vercel.app`），所以第一個 `main` build 刻意在**未設定 Production auth 變數**時進行，令它在 preflight 失敗，無論域名設定如何都不會上線：

1. Settings → Environments → Production → Branch Tracking：關閉 **Auto-assign Custom Production Domains**。
2. 依次 merge（全部用 merge commit）：本 PR（#60）→ #59 的分支 → #58 的分支 → #55 的分支 → #53 → `main`。最後只有一次推到 `main`。前四步是合併到分支而非 default branch，相關 issue 需手動關閉。
3. 確認該 `main` Production build 因 `missing_variable` 失敗，`vercel inspect insurance-ai-web-alpha.vercel.app` 仍指向 `5799bf5`。
4. 設定上表六個 Production 變數。
5. 重新部署該 `main` commit（Deployments → 該 deployment → Redeploy，或 `vercel redeploy <deployment url>`）。auto-assign 已關閉時它應是 **Staged**；再次以 `vercel inspect` 確認正式網址仍是 `5799bf5`。（如果它仍被自動指派，至少是一個設定完整、通過 preflight 的版本；立即依下文驗證，失敗則 rollback。）
6. 建立正式帳戶（[AGENT_AUTH.md](AGENT_AUTH.md)「正式帳戶」；資料庫寫入，需授權）。
7. 在 staged deployment 的網址驗證（見下文）。
8. `vercel promote <staged url>`（或 Dashboard 的 Promote）；再在正式網址重做第 7 步的主要檢查。之後重新開啟 auto-assign，或保留手動 promote。
9. 回退：Instant Rollback 到 `5799bf5`（Pro 方案可回退到任何曾上線的 Production deployment；不重建、保留該版本原本的環境變數；回退後 Vercel 自動關閉 auto-assign，以 Undo Rollback／`vercel promote` 恢復）。

**正式切換前必須通過（在 staged 網址）**：

- 未登入只見登入頁；未登入及偽造 token 呼叫 `/api/me` → 401。
- 你的 admin 登入成功，`GET /api/me` → 200，名稱及 role 正確；token 為 ES256。
- 以虛構案例（`data/examples` 之一）執行 AI 分析需求 → **200**（`not_configured` 不算通過）。
- 登出後立即清除登入、重新整理回到登入頁。
- **iPad／Safari**：媽媽的 agent 帳戶基本登入、使用、登出；關閉分頁後需重新登入。
- Function log 不含 token、key、email 或密碼。

**Vercel Authentication 暫時維持現況（All Deployments）**。媽媽在 iPad 使用時：

1. 開啟正式網址 → 先看到 **Vercel 登入頁**：需要一個已加入 `online-garage` team（或獲批存取）的 Vercel 帳戶；以 email 驗證碼或其他 Vercel 登入方式登入。成員費用以帳戶實際方案為準。Vercel 登入會保留一段時間（確實時長未核實），到期需再登入。
2. 回到 app → **app 登入頁**：輸入 email 及密碼（Safari／iCloud 鑰匙圈可自動填入）。
3. 使用期間重新整理會保持登入；**關閉分頁、另開新分頁或從主畫面圖示重新開啟**都需要再次 app 登入（sessionStorage 設計）。
4. 離開前按「登出」。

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
- 未登入訪客遇到授權頁；獲授權者能開啟全部 10 個虛構案例。
- 電腦與 iPad Safari 的橫直屏、鍵盤、觸控和返回正常；資料不足案例亦可展示。
- 無效數字不能進入展示；未知與 0 不混淆；修改草稿有過時標示。
- 原型與勿輸入真實資料提示可見；沒有正式產品／報價／推薦。
- 重新整理還原，沒有客戶資料保存。瀏覽器沒有應用錯誤或失敗資源請求。
- 將經理意見與實機型號／系統版本記錄在 #10。只有真正部署並驗證後才完成 #11。

## 回退

若上線失敗或保護未驗證，停止分享；保持保護開啟。使用 Vercel 的 deployment history 選回已驗證版本，或經 review 後回退程式並重新部署。沒有先前版本時，將試用保持不可供外部使用，先修正再驗證。

## 官方參考

- https://vercel.com/docs/frameworks/frontend/vite
- https://vercel.com/docs/project-configuration
- https://vercel.com/docs/deployment-protection

文件查核日期：2026-10-01。費用、UI 與授權選項仍以實際帳戶為準。
