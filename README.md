# Insurance AI｜團隊內部保險顧問助手

協助香港宏利保險團隊整理客戶需要、比較候選產品，並產生可追溯至官方文件的繁體中文解說。這是團隊自行開發的內部工具，並非宏利官方產品。

## 現況

目前是專案準備階段：提供資料收集規格、JSON 範本、虛構客戶案例、驗證工具和 issue／PR 工作流程，以及面談原型（`web/`）。原型由空白表格開始，不再載入虛構案例（#64）；尚未實作客戶儲存或正式報價。「候選比較」把客戶資料送往伺服器端 `POST /api/recommendation`（需要 active agent，不儲存），由伺服器讀取產品目錄，只用已核驗而且附官方文件頁碼及原文的事實，以固定規則逐項核對（#64），再整理需求、可解釋的候選次序、理由、取捨及待確認事項（#81）；顧問確認後，客戶展示才以淺白文字顯示產品方向（顧問確認不是經理覆核）；產品要確認在售、版本已核准發佈才可使用。2026-10-09：核驗政策改為「證據充分的條款由機器核驗，人工只處理例外」（[docs/VERIFICATION_POLICY.md](docs/VERIFICATION_POLICY.md)）；7 款產品中 6 款已依機器核驗政策發佈並可配對，宏摯家傳承保險計劃因漏抽一項硬性條件仍未發佈（[docs/CATALOG_INVENTORY.md](docs/CATALOG_INVENTORY.md)、[docs/REVIEW_QUEUE.md](docs/REVIEW_QUEUE.md)）。每項引用都標明是人工覆核還是機器核驗。唯一的 AI 功能是可選的「AI 分析需求」：把文字描述整理成預設目標，經理確認後才套用，沒有設定供應商時關閉，不推薦產品。Agent 登入已 merge 並部署到 Production：資料庫基礎（#49）、伺服器端驗證（`/api/me`；`/api/needs-analysis` 需要 active agent，#52）、前端登入（email + password、sessionStorage、AuthGate，#54）；2026-10-07 已在 Preview 以合成帳戶端到端驗證，Production 登入後的驗證由 #11 追蹤（[docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)）。Development、Preview 及 Production 共用同一個 Supabase project `insurance-ai-dev`（#60），10 個 migration 已套用（2026-10-06 快照）。Product Facts 的硬性條件已由機器核驗（mv-1）；人工覆核紀錄另外保存。Phase 34 結束時的數目見 [docs/SUPABASE.md](docs/SUPABASE.md)。

## 預計工作流程

1. 經理輸入客戶資料與現有保障。
2. 系統提示缺少的資料，分析保障、預算及流動性需要。
3. 以已審核且有效的產品規則篩選候選方案；未知資格需人工確認。
4. AI 只根據檢索到的產品資料生成有來源的比較和解說。
5. 經理覆核後切換至客戶展示畫面；保存當時資料與產品版本。

## 從這裡開始

- [第一批資料收集清單](docs/DATA_COLLECTION.md)
- [資料格式與來源規則](docs/DATA_CONTRACTS.md)
- [MVP 範圍與驗收](docs/PRODUCT_REQUIREMENTS.md)
- [架構與決策](docs/ARCHITECTURE.md)
- [開發路線圖](docs/ROADMAP.md)
- [貢獻流程](CONTRIBUTING.md)
- [Vercel 部署](docs/DEPLOYMENT.md)
- [Product Catalog 資料庫架構](docs/PRODUCT_CATALOG.md)
- [Supabase 開發流程（共用 project）](docs/SUPABASE.md)
- [Product Facts 結構分析（原型）](docs/PRODUCT_FACTS_ANALYSIS.md)

先整理 5–10 款團隊常用產品，每款收集官方產品冊、可取得的條款、風險資料及版本資訊。不要把真實客戶、保單、身份證、病歷或內部機密檔案放進 Git。

## 本地驗證

需要 Python 3.12 或以上。資料驗證不需第三方套件；宏利 PDF importer 及其測試需要 `requirements.txt` 的 pypdf（未安裝時這些測試會略過）：

```sh
python3 -m pip install -r requirements.txt
python3 scripts/validate_data.py
python3 -m scripts.product_ingestion.manulife.manifest data/import/manulife/manifest.json
python3 -m unittest discover -s tests -v
```

此驗證只檢查目前的資料骨架與來源關係，不能證明產品內容正確、適合銷售或符合所有合規要求。

## 面談原型

需要 Node.js 24 或以上。原型每次由空白表格開始，輸入只存在記憶體，重新載入即清除；`data/examples/` 的虛構案例只供驗證工具及測試使用，不會打包進 app（`npm run build` 的 bundle check 會檢查）。

```sh
cd web
npm ci
npm run dev        # 本地開發
npm test           # 單元測試
npm run build      # 型別檢查及建置
npm run api:check  # 以 Vercel 用的根目錄 tsconfig 編譯 api/，並以 Node ESM 載入每個 Function（不需任何 secret）
npm run ui:check   # 自行以合成登入設定建置一份：檢查電腦／iPad 版面、44×44px 點擊區、登入及回歸流程，並更新 docs/screenshots/
```

`npm run ui:check` 需要 Playwright 的 Chromium（`npx playwright install chromium`），CI 亦會執行。金額及人數只接受非負整數；小數、負數及其他字串會顯示錯誤並保留原有記錄。PWA 安裝功能留待後續 issue。

### AI 分析需求（可選，預設關閉）

目標區可輸入文字描述，由伺服器端 `POST /api/needs-analysis`（`api/needs-analysis.ts`，邏輯在 `web/server/`）整理成預設目標、識別資料及需補問事項。瀏覽器不會直接連接 AI 供應商；模型輸出在伺服器及瀏覽器都會按 `web/src/domain/needsAnalysis.ts` 的格式驗證，不符合即拒絕。結果須經理在覆核畫面確認才會寫入目標；年齡等表格欄位只在逐項剔選「更新」後才會更改，有衝突時只會提示。

設定見 `web/.env.example`：`AI_PROVIDER` 留空即關閉（API 回應 503，表單提示改用手動選擇）。計劃使用 **Azure OpenAI**（`azure_openai`），需要伺服器端 `AZURE_OPENAI_API_KEY`、`AZURE_OPENAI_ENDPOINT`（資源端點，自動使用 v1 API）及 `AZURE_OPENAI_DEPLOYMENT`（deployment name），可選 `AZURE_OPENAI_REASONING_EFFORT`；Responses API，`store: false`。直接 OpenAI（`openai`）、Anthropic（`anthropic`）保留但預設關閉；`stub` 為本地關鍵字示範，並非 AI。這些變數只在伺服器讀取，不可加 `VITE_` 前綴。啟用任何真實供應商前須先經團隊確認資料政策（見 #6）；測試及 `ui:check` 只使用 stub／mock，不會呼叫模型。部署步驟、地區及部署類型的考慮見 [DEPLOYMENT.md](docs/DEPLOYMENT.md#ai-分析需求供應商設定)。

## 開發原則

- Issue → 專用分支 → 驗證 → PR → 人工 review。
- 正式保費、利益說明與核保結果以獲授權的官方資料為準。
- 不推測未知條件，不把非保證收益當作承諾，不依佣金排序。
- 推薦只是候選方案；經理覆核與正式需要分析流程仍須完成。

## 官方資料起點

- [宏利香港產品目錄](https://www.manulife.com.hk/zh-hk/individual/products.html)
- [保監局消費者教育](https://education.ia.org.hk/en/faq.html)

連結只是收集起點；目前沒有任何已審核的真實產品紀錄。
