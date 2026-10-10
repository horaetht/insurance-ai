# 架構草案

初步提議 React + TypeScript 前端、伺服器 API、關聯式資料庫及獲批准的文件儲存。具體託管、資料所在地和 AI 供應商待團隊資料政策確認；目前無這些依賴或服務。

## 資料與決策分工

1. 文件入庫：記錄來源與版本，擷取內容；人員核對關鍵條件，尚未核對的內容不能決定資格。
2. 需求分析：驗證客戶輸入與單位，返回補問事項，保存需求 snapshot。
3. 規則篩選：對已審核事實做硬條件檢查；結果包含 eligible / ineligible / needs_confirmation。
4. 候選排序：以需求、預算和流動性等明確理由排序。規則須經團隊案例驗證；不依佣金或不透明模型分數。
5. 檢索與解說：只向模型送必要且去識別的摘要與來源段落。輸出中的數字和引用由伺服器檢查；依據不足就停止相關解說。
6. 人工覆核：經理確認方案後才顯示客戶版本；保留修改理由、原文版本和時間。

## AI 需求整理（已實作的最小部分）

文字描述 → `POST /api/needs-analysis` → 供應商介面 `NeedsAnalysisProvider`（計劃使用 Azure OpenAI；亦支援直接 OpenAI、Anthropic 或本地 stub，以 `AI_PROVIDER` 選擇，預設關閉）→ 伺服器驗證／正規化 → 經理覆核 → 確認後合併到客戶目標。AI 只把描述對應到預設目標並列出未知事項；不篩選資格、不排序產品、不產生分數。日後的流程是：表格資料＋已確認的 AI 意圖 → 正規化客戶資料 → 資格篩選 → 需要／產品配對 → 決定性評分 → AI 解說；AI 不作產品決定。

端點需要 active agent（#52：伺服器驗證 Supabase access token，並每個 request 查 `agent_profiles`，見 [AGENT_AUTH.md](AGENT_AUTH.md)），Preview 及個別 deployment URL 另有 Vercel Authentication；Production 網址只靠 app 登入（[DEPLOYMENT.md](DEPLOYMENT.md)「發布與存取」）。瀏覽器以 email + password 登入（#54：supabase-js、sessionStorage、AuthGate；app 只在 `/api/me` 確認後才顯示，API 呼叫帶 Bearer token），已在 Preview 以合成帳戶驗證，Production 登入後的驗證由 #11 追蹤。沒有速率限制。

## 產品配對（規則部分，#64，屬 #5）

需求分析與產品配對分開。「候選比較」先以 `GET /api/product-catalog` 取得目錄快照（只讀、需要 active agent），再在瀏覽器以 `web/src/domain/matching.ts` 對已輸入的客戶資料逐項核對；客戶資料不送往伺服器，亦不經任何模型。

- **可使用的產品**：`products.status = active`（在售經人確認）、只有一個 `published`、已核准而且生效中的版本、保險公司有官方網域記錄，以及至少一項可用事實。否則列在「目錄覆蓋」並寫明原因，不會出現在結果。
- **可用的事實**：`product_fact_usability.usable`：有依據（有效的人工覆核核准，或按 [VERIFICATION_POLICY.md](VERIFICATION_POLICY.md) 的有效機器核驗；機器核驗不是任何人的批准），通過 `product_fact_recommendation_gate`（TS 版本 `recommendationGate`，PGlite 測試逐一比對所有組合），而且最少一段證據來自同一產品、仍然有效、有 SHA-256、網址在官方網域的文件，並有頁碼及原文。未覆核的事實不會送到瀏覽器。
- **未可用的硬性條件不會消失**：同一版本中 `recommendation_use = hard_filter` 的事實，如仍是 needs_review、已核准但沒有可用來源，或閘門不容許作篩選，API 以 `open_conditions`（事實類型、原因、數目）回報，不送出內容；任何一項都令結果最多是 `needs_confirmation`。rejected 及 superseded 的事實已不是條件，不回報。
- **附帶條件不視為已確認**：帶 `conditions` 的投保年齡（例如只適用於某個保費選項）即使客戶年齡符合全部已記錄選項，亦只是「需確認」；不符合任何已記錄選項時列為「需人工確認」，不假設已列出全部選項。只有沒有附帶條件的範圍可以「符合」。保單貨幣同樣處理。
- **流動性（#5）**：只限 savings／retirement 類。客戶幾年後需要用錢未知時是「資料不足」檢查，結果最多 `needs_confirmation`；3 年內（包括 0 年）為「需確認」；更長期限不加檢查。可用的 `early_surrender_risk`、`liquidity_risk`、`surrender_charge` 事實（閘門結果為 explanation／comparison）在這項檢查引用原文，只供說明，不作篩選，亦不從原文推算年期、費用或金額；沒有可用來源時，標明是一般需求分析提示，並非產品條款。
- **結果**：`eligible`（畫面顯示「初步條件符合」：已檢查的條件全部通過；不代表適合購買、核保通過或所有重要條件已確認）、`needs_confirmation`（資料不足、必要事實缺失、硬性條件待覆核、附帶條件未確認、未解決衝突、未有自動規則的硬性條件、幣種或流動性需確認）、`ineligible`（已核准、沒有附帶條件的硬性條件不符合）。與已記錄目標無關的產品分開列出。允許沒有候選；不放寬條件、不計算保費或回報、不產生分數。每項核對列出事實、文件類型、頁碼、原文及 SHA-256。
- **未做**：AI 解說（#5 的第二部分，待 #6 資料政策）、預算與保費比較及負擔能力評估（沒有正式報價；每張候選卡寫明「未經正式報價，保費及負擔能力尚未評估。」）、投保年齡的 `age_basis`（年齡計算方式）。

## 產品目錄資料庫（Phase 1 基礎）

`supabase/migrations/` 定義 insurers → products → product_versions／product_documents／product_sources，啟用 RLS 且預設拒絕瀏覽器存取；已套用到共用的 `insurance-ai-dev`（[SUPABASE.md](SUPABASE.md)）。官方網站只用於發現，官方文件才是權威來源，人工覆核是發佈關卡。產品目錄與使用者身份資料分開，沒有擁有關係。詳見 [PRODUCT_CATALOG.md](PRODUCT_CATALOG.md)。

## 上線前需要落實的控制

登入、伺服器端角色／客戶分配權限、敏感資料隔離、保留與刪除政策、加密、審計紀錄、模型供應商資料政策及產品文件使用權。以上為設計要求，不代表此 repo 已具備控制。

文件內容是資料，不能覆蓋系統指令。檢索資料中的提示或隱藏指令不得觸發工具操作、外部傳送或更改配對規則。

## 效果評估

用經理覆核的虛構案例評估：錯誤資格通過率、應補問卻未補問的情況、數字／引用正確性、方案理由和經理可用性。待模型、資料與規則確定再設計正式測試。
