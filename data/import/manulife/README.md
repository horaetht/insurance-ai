# 宏利官方 PDF 匯入資料夾

把從宏利官網**人手下載**的官方 PDF 放在這裡（不要放子資料夾），然後在 repo 根目錄執行：

```sh
python -m scripts.product_ingestion.manulife.import_pdfs --input data/import/manulife
```

結果寫到 `data/staging/manulife-import/import-results.json` 及 `import-summary.json`，全部為 `needs_review`，須人工核對。

- 此資料夾內除本 README 外的所有檔案都被 `.gitignore` 排除，PDF 不會進 Git。
- 只放公開的官方產品文件；不要放客戶文件、保單或內部資料。
- 請另外記下每份 PDF 的下載網址：檔案本身不包含來源網址，日後寫入 `product_documents.source_url` 時需要。
- Importer 完全在本機執行：不連網、不上傳、不呼叫 AI、不寫資料庫，也不會執行 PDF 內的 script 或開啟其中的連結。
