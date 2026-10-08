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

## 產品目錄資料庫（Phase 1 基礎）

`supabase/migrations/` 定義 insurers → products → product_versions／product_documents／product_sources，啟用 RLS 且預設拒絕瀏覽器存取；已套用到共用的 `insurance-ai-dev`（[SUPABASE.md](SUPABASE.md)）。官方網站只用於發現，官方文件才是權威來源，人工覆核是發佈關卡。產品目錄與使用者身份資料分開，沒有擁有關係。詳見 [PRODUCT_CATALOG.md](PRODUCT_CATALOG.md)。

## 上線前需要落實的控制

登入、伺服器端角色／客戶分配權限、敏感資料隔離、保留與刪除政策、加密、審計紀錄、模型供應商資料政策及產品文件使用權。以上為設計要求，不代表此 repo 已具備控制。

文件內容是資料，不能覆蓋系統指令。檢索資料中的提示或隱藏指令不得觸發工具操作、外部傳送或更改配對規則。

## 效果評估

用經理覆核的虛構案例評估：錯誤資格通過率、應補問卻未補問的情況、數字／引用正確性、方案理由和經理可用性。待模型、資料與規則確定再設計正式測試。
