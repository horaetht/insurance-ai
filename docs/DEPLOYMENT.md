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

預設不設任何變數，`/api/needs-analysis` 回應 JSON 503 `not_configured`，表單提示改用手動選擇目標。只有在團隊批准供應商資料政策（#6）後才可啟用；先在 Preview 驗證，Production 需另行授權。

| 變數 | 值 | 說明 |
|---|---|---|
| `AI_PROVIDER` | `openai`（或 `anthropic`、`stub`） | 不設或其他值即關閉 |
| `OPENAI_API_KEY` | 團隊 OpenAI 帳戶的 project API key | 只供伺服器讀取，在 Vercel 設為 Sensitive；不可加 `VITE_` 前綴，不可放入 repo |
| `AI_MODEL` | 可選，預設 `gpt-6.1-sol` | 須為該帳戶可用、支援 Structured Outputs（`json_schema`）及 reasoning effort `low` 的模型，例如 `gpt-6-astra`、`gpt-6.1-sol`、`gpt-6-luna` |
| `ANTHROPIC_API_KEY` | 只在 `AI_PROVIDER=anthropic` 時需要 | 同上，伺服器端 |

OpenAI 調用方式：Responses API，`text.format` 為 strict `json_schema`，`reasoning.effort: "low"`，`max_output_tokens: 4000`，`store: false`（API 預設會保存回應至少 30 日；此設定要求不保存，實際保留仍受 OpenAI 帳戶的資料控制及其政策約束）。SDK timeout 20 秒、不重試，在 `vercel.json` 的函數上限 30 秒之內。refusal、`incomplete`（例如 `max_output_tokens`、`content_filter`）、`failed` 及 API 錯誤都回應 502 `provider_error`；格式不符或目標不在選項內會被拒絕。日誌只記錄固定錯誤代碼。

建議在 OpenAI 帳戶為此工具建立獨立 project 及 key，設定用量上限，並只授權需要的模型。

### 啟用步驟（Preview 先行）

1. 確認 #6 已批准資料政策，且使用者授權在哪個環境啟用。
2. Vercel → Settings → Environment Variables：新增 `AI_PROVIDER=openai`、`OPENAI_API_KEY`（Sensitive）及需要時 `AI_MODEL`，環境只選 Preview（可限定分支）。不要勾選 Production。
3. 重新部署該 Preview（環境變數只在新部署生效）。
4. 用 `vercel curl /api/needs-analysis --deployment <preview URL>` 以虛構文字測試：GET 應為 JSON 405；POST 應為 JSON 200 並通過格式驗證；17 KB 請求應為 JSON 413；`vercel logs` 不應有例外或請求內容。
5. 停用時刪除變數並重新部署；確認回應回到 JSON 503。

Production 啟用需另行確認，步驟相同但環境選 Production。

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
