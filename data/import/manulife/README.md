# 宏利官方 PDF 匯入資料夾

1. 把從宏利官網**人手下載**的官方 PDF 放在這裡（不要放子資料夾）。
2. 在 `manifest.json` 為每份 PDF 加一項：產品中英文名稱、分類（見 `scripts/product_ingestion/manulife/taxonomy.py`）、產品頁網址、文件類型及 PDF 下載網址。這些資料以官網為準；未知的網址填 `null`，不要猜。
3. 在 repo 根目錄執行（需要 `pip install -r requirements.txt`）：

```sh
python -m scripts.product_ingestion.manulife.manifest data/import/manulife/manifest.json --import-dir data/import/manulife
python -m scripts.product_ingestion.manulife.import_pdfs --input data/import/manulife
```

結果寫到 `data/staging/manulife-import/import-results.json` 及 `import-summary.json`，全部為 `needs_review`，須人工核對。該資料夾是本機產生的輸出，已被 `.gitignore`，不要 commit。

**寫入資料庫前，每份文件的 `source_url`（官方 PDF 下載網址）必須已填在 manifest。** 資料庫要求官方來源（`product_documents.source_url` 不可為 null）；缺少網址的記錄只可留在 staging，`db_import_blockers` 會列出 `source_url_missing`。

- 一個產品可以有多份文件，例如產品單張加保單條款（#34）。每份文件可加兩個可選欄位：`language`（`zh-HK`／`en-HK`）及 `scope`（`plan_option`、`deductible {"amount", "currency"}`、`certified_plan_number`）。importer 會以 PDF 文字核對計劃及自付費，不符就阻止寫入。scope 只是文件資料，不是產品分類，也不是產品版本。
- `manifest.json` 決定產品身份、分類及文件類型；PDF 只用來核對名稱及類型，並補上 SHA-256、文件編號、日期、語言及頁數。兩者不一致時會標示 `mismatch`／`document_type_conflict`，不會自動選擇或修改 manifest。
- PDF 不會進 Git：此資料夾除本 README 及 `manifest.json` 外，所有檔案都被 `.gitignore` 排除。`manifest.json` 只含公開的官方網址及分類，會 commit。
- 只放公開的官方產品文件；不要放客戶文件、保單或內部資料。
- Importer 完全在本機執行：不連網、不上傳、不呼叫 AI、不寫資料庫，也不會執行 PDF 內的 script 或開啟其中的連結。
