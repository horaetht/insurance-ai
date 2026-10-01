# 開發流程

1. 先建立 issue：問題、範圍、驗收標準、依賴及不包含事項。
2. 從最新 main 建立 `feature/<issue>-<topic>`、`fix/<issue>-<topic>` 或 `chore/<issue>-<topic>`。
3. 一個 PR 聚焦一個可 review 的交付；完整記錄改動與驗證。
4. 執行 README 的驗證命令。開 PR 至 main，內文使用 `Closes #<issue>`，跨階段工作使用 `Part of #<issue>`。
5. 等待人工 review；自動化代理不得自行 merge、部署或導入真實客戶。

初始化 main 的 GitHub README 是唯一 bootstrap 例外。其餘變更走分支與 PR。此流程是開發約定；尚未配置 GitHub branch protection/ruleset。

Git 只保存程式、公開來源連結、空白範本和虛構案例。正式產品文件先確認使用權與敏感程度；真實客戶與內部文件放進獲批准且有存取控制的系統，不進 Git。
