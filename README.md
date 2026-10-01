# Insurance AI｜團隊內部保險顧問助手

協助香港宏利保險團隊整理客戶需要、比較候選產品，並產生可追溯至官方文件的繁體中文解說。這是團隊自行開發的內部工具，並非宏利官方產品。

## 現況

目前是專案準備階段：提供資料收集規格、JSON 範本、虛構客戶案例、驗證工具和 issue／PR 工作流程，以及只讀取虛構案例的面談原型（`web/`）。尚未實作登入、客戶儲存、推薦引擎、AI 或正式報價；原型沒有任何產品資料，比較畫面只顯示空狀態。

## 預計工作流程

1. 經理輸入客戶資料與現有保障。
2. 系統提示缺少的資料，分析保障、預算及流動性需要。
3. 以已審核且有效的產品規則篩選候選方案；未知資格需人工確認。
4. AI 只根據檢索到的產品資料生成有來源的比較和解說。
5. 經理覆核後切換至客戶展示畫面；保存當時資料與產品版本。

## 從這裡開始

- [第一批資料收集清單](docs/DATA_COLLECTION.md)
- [資料格式與來源規則](docs/DATA_CONTRACTS.md)
- [第一批產品文件盤點（待核對）](docs/PRODUCT_SOURCES.md)
- [產品資料核對：第一輪精簡版](docs/PRODUCT_REVIEW_ROUND1.md)
- [產品資料核對清單](docs/PRODUCT_REVIEW_CHECKLIST.md)
- [MVP 範圍與驗收](docs/PRODUCT_REQUIREMENTS.md)
- [架構與決策](docs/ARCHITECTURE.md)
- [開發路線圖](docs/ROADMAP.md)
- [貢獻流程](CONTRIBUTING.md)
- [Vercel 團隊試用部署](docs/DEPLOYMENT.md)

先整理 5–10 款團隊常用產品，每款收集官方產品冊、可取得的條款、風險資料及版本資訊。不要把真實客戶、保單、身份證、病歷或內部機密檔案放進 Git。

## 本地驗證

需要 Python 3.12 或以上，無第三方依賴：

```sh
python3 scripts/validate_data.py
python3 scripts/validate_products.py
python3 -m unittest discover -s tests -v
```

此驗證只檢查目前的資料骨架與來源關係，不能證明產品內容正確、適合銷售或符合所有合規要求。

## 面談原型

需要 Node.js 24 或以上。原型直接讀取 `data/examples/` 的虛構案例；畫面上的修改只存在記憶體，重新載入即還原。

```sh
cd web
npm ci
npm run dev        # 本地開發
npm test           # 單元測試
npm run build      # 型別檢查及建置
npm run ui:check   # 建置後執行：檢查電腦／iPad 版面、44×44px 點擊區及回歸流程，並更新 docs/screenshots/
```

`npm run ui:check` 需要 Playwright 的 Chromium（`npx playwright install chromium`），CI 亦會執行。金額及人數只接受非負整數；小數、負數及其他字串會顯示錯誤並保留原有記錄。PWA 安裝功能留待後續 issue。

## 開發原則

- Issue → 專用分支 → 驗證 → PR → 人工 review。
- 正式保費、利益說明與核保結果以獲授權的官方資料為準。
- 不推測未知條件，不把非保證收益當作承諾，不依佣金排序。
- 推薦只是候選方案；經理覆核與正式需要分析流程仍須完成。

## 官方資料起點

- [宏利香港產品目錄](https://www.manulife.com.hk/zh-hk/individual/products.html)
- [保監局消費者教育](https://education.ia.org.hk/en/faq.html)

連結只是收集起點；目前沒有任何已審核的真實產品紀錄。第一批 10 款產品的抽取資料放在待整理區，全部待核對。
