# 第一批產品文件盤點（Issue #2）

> **待核對資料，未經人手逐項核對。** 由 AI 從使用者提供的本地 PDF 抽取；文件於 2026-10-01 取得。所有產品及事實均為 `pending`（或文件沒有寫明的 `unknown`），在售狀態為 `unknown`，不可用於配對、推薦或客戶展示。

結構化資料放在待整理區 [`data/staging/products/`](../data/staging/products/)，每個產品一個檔案；來源對照表在 [`data/staging/source-manifest.json`](../data/staging/source-manifest.json)。正式 catalog（`data/catalog/products/`）目前為空。原始 PDF 未提交到 Git，保持原狀。

## 盤點結果

- 使用者共上傳 **11 份**檔案，其中 **Safari (8).pdf 與 Safari (9).pdf 是同一檔案**：兩者 SHA-256 均為 `c4a94269bbed2aee937379e4e794549541b0878ce7d90999149d64a659755c9b`，與本地 S03「宏健守護危疾入息保障.pdf」相同。
- 因此是 **11 份上傳、10 份獨立文件**；本地資料夾的 10 份 PDF 已齊全，**沒有缺少的產品，不需要補交**。其餘 9 份上傳的檔名未提供，以 hash 及內容對應。
- 10 份獨立文件的 SHA-256 全部不同。
- 按內容判斷為 **10 款獨立產品**：9 款基本計劃、1 款附加保障。
- 每款產品只有一個版本，**沒有版本衝突**。
- 10 份都是 iOS Safari「列印成 PDF」產生的檔案，原始文件 metadata 已遺失；版本只按頁面內容（文件編號及月份）判斷。

## 統一編號對照表

所有文件、清單及討論一律使用 **S01–S10**。編號已寫入每份來源的 `inventory_id` 及 manifest，驗證器會檢查兩者一致。

| 編號 | 原檔名 | 文件上的正式名稱 | product_id | SHA-256 |
|---|---|---|---|---|
| S01 | (萬無一失)個人意外附加保障 2.pdf | 「萬無一失」個人意外附加保障2 | manulife-hk-take-care-pa-benefit-2 | `0e56f4427d65d8abd354710c9038b26c979d81443cc59dd3c7c58751ccf1ed07` |
| S02 | 世紀傳承保障計劃.pdf | 世紀傳承保障計劃 | manulife-hk-manucentury | `175dbe0f2a7adcbfd72e2d0ed5ce2879a0826ec8a0a3a360c2127f343b238444` |
| S03 | 宏健守護危疾入息保障.pdf（另以 Safari (8).pdf、Safari (9).pdf 上傳） | 宏健守護危疾入息保障 | manulife-hk-incomeguard-ci-protector | `c4a94269bbed2aee937379e4e794549541b0878ce7d90999149d64a659755c9b` |
| S04 | 宏利晉悅自願醫保.pdf | 宏利晉悅自願醫保靈活計劃 | manulife-hk-supreme-vhis-flexi | `120f16ad28f140113043435070e856b21b4ffabdfd90d9dbba65b58ecbf28035` |
| S05 | 宏挚家传承保险计划.pdf | 宏挚家传承保险计划（香港版）＊ | manulife-hk-genesis-centurion-hk | `09dc070ddded7ee39dfcb1ada0ced0488b1677ca0178d0bbaba91d4113df1d4e` |
| S06 | 宏瑞終身即期年金保險計劃.pdf | 宏瑞終身即期年金保險計劃 | manulife-hk-goldenstart-immediate-annuity | `4eaf3f694645dec77e6da17288a7280d404a346a646e39d05f77d859013a788d` |
| S07 | 歲稅樂享延期年金.pdf | 歲稅樂享延期年金 | manulife-hk-manuleisure-deferred-annuity | `887f3fdf68a95930cc2bb462fcf77dcbd891fa0d063021c45d6eadc512ec8616` |
| S08 | 活耀人生危疾保 PRO.pdf | 活耀人生危疾保 PRO＊ | manulife-hk-bright-care-pro | `b22d052067400fe5b10f35bcdb406ff7e862263ef842b8ef2ecfc685381e273b` |
| S09 | 盈傳創富保障計劃3 - 優選版.pdf | 盈傳創富保障計劃3 - 優選版 | manulife-hk-whole-in-one-prime-3-essence | `7a5a6e0037b6edc973cac5275ccaa4ffdb7a816edc3373937c2b4a17fb11d1a4` |
| S10 | 赤霞珠終身壽險計劃2.pdf | 赤霞珠終身壽險計劃2 | manulife-hk-la-vie-2 | `e2957f46178c3cd081ccfe867df8a81ef384ae9b8d671f32196908ec6737e84a` |

＊ 只取得簡體版，保留文件上的名稱；`name_zh_hk` 留空，待取得官方繁體文件後核對。

| 編號 | 英文名稱 | 類別 | 文件類型 | 語言 | 頁數 | 文件編號（日期） |
|---|---|---|---|---|---|---|
| S01 | Take Care Personal Accident Benefit 2 | 附加保障 | 產品單張 | 繁體中文 | 8 | MKTPP112C (02/2026) |
| S02 | ManuCentury | 基本計劃 | 產品單張 | 繁體中文 | 16 | MKTPP137C (02/2026) |
| S03 | IncomeGuard Critical Illness Protector | 基本計劃 | 產品單張 | 繁體中文 | 24 | MKTPP190C (02/2026) |
| S04 | Manulife Supreme VHIS Flexi Plan | 基本計劃（獨立） | 產品單張 | 繁體中文 | 28 | MKTPP135C_HK (12/2025) |
| S05 | Genesis Centurion Insurance Plan (Hong Kong Edition) | 基本計劃 | 產品小冊子 | **簡體中文** | 28 | MKTPP204SC_HK (08/2026) |
| S06 | GoldenStart Whole Life Immediate Annuity Insurance Plan | 基本計劃 | 產品小冊子 | 繁體中文 | 21 | MKTPP206C (04/2026) |
| S07 | ManuLeisure Deferred Annuity | 基本計劃 | 產品單張 | 繁體中文 | 16 | MKTPP130C_HK (11/2025) |
| S08 | Manulife Bright Care PRO | 基本計劃 | 產品宣傳單（**簡體參考本**） | **簡體中文** | 24 | MKTPP170S (07/2026) |
| S09 | Whole-in-One Prime 3 - Essence | 基本計劃 | 產品手冊 | 繁體中文 | 20 | MKTPP202C (02/2026) |
| S10 | La Vie 2 | 基本計劃 | 產品單張 | 繁體中文 | 16 | MKTPP136C (02/2026) |

### 名稱與內容的注意事項

- **S04**：原檔名「宏利晉悅自願醫保」，文件正式名稱是「宏利晉悅自願醫保靈活計劃」，分智選、精選、優選三個級別，各有多個認可編號。
- **S05 及 S08 為簡體中文版。** S08 頁底聲明：「此简体中文本仅供参考用途。如本文与提供的繁体本或英文本有差异，概以该繁体本或英文本为准。」S08 的所有事實須以繁體或英文正本重新核對。
- **S03 與 S08 不是同一產品。** 兩者計劃選項（10／20／25）、投保年齡及最低名義金額相同，但產品性質、賠償表及保障項目不同，分開記錄，沒有合併。
- **S02 與 S10** 的保證現金儲備、終期紅利鎖定、保單貸款等結構相似，但屬不同產品（S02 有百歲版／百年版及更改受保人；S10 有加強人壽保障選項），分開記錄。
- **S03** 名稱有「入息」，但計劃概覽描述為「多次一筆過賠償」，待核對名稱與賠償方式的關係。

## 文字抽取情況

| 文件 | 抽取方法 | 說明 |
|---|---|---|
| S01、S02、S07、S10 | 文字抽取＋影像核對 | 文字可讀，但 S02、S07、S10 數字與文字錯位；計劃概覽、投保年齡等表格已逐頁看影像核對。S02 的抽取文字把 5 年繳百歲版／百年版的投保年齡次序倒轉，已按影像更正。 |
| S03、S04、S05、S06、S08、S09 | 頁面影像 | 大部分頁面字型缺少字元對照，抽取結果為 `(cid:…)` 亂碼。所有事實均直接閱讀頁面影像；OCR 只用於定位頁面，未直接採用。 |

各文件封底的文件編號抽取為倒序文字（例如 `C731PPTKM`），已按影像讀取為 `MKTPP137C`。

## 頁面完整性

每份來源有 `page_integrity`：

| 狀態 | 意思 |
|---|---|
| `unchecked` | 未逐頁核對頁碼連續性 |
| `no_gap_evidence` | 已核對可見頁碼，沒有發現缺頁，但有頁面沒有頁碼，未能完全確認 |
| `suspected_gap` | 有缺頁或次序錯誤的證據 |
| `confirmed_complete` | 經人手與官方 PDF 比對，確認頁數及次序完整 |

只有 `confirmed_complete` 的來源，其事實才可改為 verified。目前**沒有任何來源達到 `confirmed_complete`**，所以全部事實維持 pending 或 unknown。

先前疑似缺頁的三份，已逐頁核對頁碼影像：

| 編號 | 狀態 | 具體依據（PDF 頁碼） |
|---|---|---|
| S05 | `no_gap_evidence` | PDF 第 10 頁印刷頁碼為 9（OCR 曾誤讀為 6，已按影像更正）。第 17 頁為 16。**第 18、19、20 頁是橫向跨頁，每頁包含兩個印刷頁**（17–18、19–20、21–22），已看第 18 頁影像核實。第 21 頁為 23，其後至第 27 頁（29）連續，第 28 頁為封底。PDF 頁碼比印刷頁碼少 2，是跨頁造成，不是缺頁。第 1–3 頁（封面、內頁、分隔頁）沒有頁碼，未能完全確認。 |
| S06 | `no_gap_evidence` | PDF 第 3 頁為印刷頁 2，第 4 頁為 3；第 10 頁為 9（OCR 曾誤讀為 6），第 11 頁為 10。**第 12、13、14 頁是橫向跨頁**（11–12、13–14、15–16），已看第 12 頁影像核實。第 15 頁為 17，其後至第 20 頁（22）連續，第 21 頁為封底。第 5、7、8、9 頁沒有頁碼，未能完全確認。 |
| S09 | `no_gap_evidence` | PDF 第 2 頁是**封面內頁**（產品聲明），第 20 頁是**純圖片封底**，屬正常冊子結構；先前「頁序異常」的判斷不成立，已更正。可見頁碼由 PDF 第 5 頁（4）至第 17 頁（16）連續；文件編號在第 19 頁右下直排文字。第 3、4、8、9、10、14、18、19 頁沒有頁碼，未能完全確認。 |

其餘 7 份為 `unchecked`。各頁的印刷頁碼已記錄在每項事實的 `printed_page`，看不到時為 null，不作推算。

## 來源核實

| 項目 | 結果 |
|---|---|
| 本地 PDF | 只作抽取來源；`storage_reference` 標為 `unapproved-local`，不是官方來源，亦不是批准的文件系統 |
| 官方網址 | 10 款產品均以網絡搜尋找到 manulife.com.hk 的**候選**產品頁，部分另有候選 PDF 連結（記錄在 `candidate_official_urls`，`verified: false`） |
| 版本核對 | **未完成**。manulife.com.hk 對自動存取回應 HTTP 403，未能下載官方文件比對文件編號或內容；沒有嘗試繞過網站限制 |
| `official_url` | 全部保持 null，`official_url_status` 為 `candidate_unverified` |

候選產品頁只是搜尋起點，**不能代替已核實的文件來源**。

## 需要人工下載的官方 PDF

請在瀏覽器從宏利官方網站下載以下文件，並提供：

- **檔案本身**；
- **下載來源 URL**（PDF 的直接連結，不是產品頁）；
- **下載日期**。

收到後，會比對文件編號、日期、頁數及內容與本地版本是否相符，並計算 SHA-256：

- 相符：填入 `official_url` 及取得日期，`official_url_status` 改為 `matched`，記錄核對人及日期。
- 不相符：記錄為該產品的另一個版本，並宣告版本衝突，不會覆蓋現有資料。

| 編號 | 需要的官方文件 | 必須相符的版本 | 搜尋起點（候選，未核實） |
|---|---|---|---|
| S01 | 「萬無一失」個人意外附加保障2 產品單張（繁體） | MKTPP112C (02/2026) | `…/zh-hk/individual/products/health/accident-protection/take-care-personal-accident-plan-benefit-2.html` |
| S02 | 世紀傳承保障計劃 產品單張 | MKTPP137C (02/2026) | `…/zh-hk/individual/products/save/savings/manucentury.html` |
| S03 | 宏健守護危疾入息保障 產品單張 | MKTPP190C (02/2026) | `…/zh-hk/individual/products/health/critical-illness-protection/incomeguard-critical-illness-protector.html` |
| S04 | 宏利晉悅自願醫保靈活計劃 產品單張 | MKTPP135C_HK (12/2025) | `…/zh-hk/individual/products/health/vhis/voluntary-health-insurance-scheme/manulife-supreme-vhis-flexi-plan.html` |
| S05 | 宏摯家傳承保險計劃（香港版）**繁體中文**產品小冊子；另請一併下載簡體版以比對 | 繁體版編號未知；簡體版為 MKTPP204SC_HK (08/2026) | `…/zh-hk/individual/products/save/savings/genesis-centurion.html` |
| S06 | 宏瑞終身即期年金保險計劃 產品小冊子 | MKTPP206C (04/2026) | `…/zh-hk/individual/products/save/savings/goldenstart.html` |
| S07 | 歲稅樂享延期年金 產品單張 | MKTPP130C_HK (11/2025) | `…/zh-hk/individual/products/save/savings/manuleisure-deferred-annuity.html` |
| S08 | 活耀人生危疾保 PRO **繁體中文或英文**正本 | 繁體／英文版編號未知；簡體版為 MKTPP170S (07/2026) | `…/zh-hk/individual/products/health/critical-illness-protection/manulife-bright-care-pro.html` |
| S09 | 盈傳創富保障計劃3 - 優選版 產品手冊（繁體） | MKTPP202C (02/2026) | `…/zh-cn/individual/products/life/life-protection/whole-in-one-prime-3-essence.html`（只找到簡體頁） |
| S10 | 赤霞珠終身壽險計劃2 產品單張 | MKTPP136C (02/2026) | `…/zh-hk/individual/products/save/savings/la-vie-2.html` |

`…` 代表 `https://www.manulife.com.hk`。完整候選網址見各來源的 `candidate_official_urls`。

搜尋結果中值得核對的線索（未經核實）：

- S05 的繁體產品頁標題為「宏摯家傳承保險計劃」，未確認是否即「香港版」。
- S08 的繁體產品頁標題為「宏利活耀人生危疾保 PRO」。
- S09 只找到簡體「優選版」產品頁；繁體頁為「盈傳創富保障計劃3」（非優選版），兩者關係未確認。

## 核對與 verified

- **指定核對人名單**：[`data/staging/reviewers.json`](../data/staging/reviewers.json)。目前為空，由使用者授權後才加入，只用團隊內部代號（例如 `manager-01`），不寫真實姓名或聯絡資料。
- 一項事實只有同時符合以下條件，才可**逐項**改為 `verified`：
  - 由名單內的指定核對人核對該項；
  - 填寫 `reviewed_by` 及 `reviewed_at`（ISO 日期）；
  - 來源的 `page_integrity` 為 `confirmed_complete`。
- 產品層面維持 `pending`。
- 待整理區的資料，即使部分事實已 verified，也不會用於配對。移入正式 catalog 還須完成官方來源配對（`official_url_status: matched`）。

## 抽取範圍

每款產品整理了以下內容：

- 保障類型；
- 投保條件，包括年齡、年齡基準及資格；
- 保費繳付期及方式、保障期、保單貨幣、最低要求；
- 主要保障連同條件；
- 身故及意外身故賠償、退保價值；
- 流動性限制、保單貸款、緩接期；
- 主要不保事項、風險、冷靜期及傳閱限制。

抽取原則：

- 有條件的保障一律把條件、上限、次數、間隔期及保障期記錄在 `conditions`，沒有改寫成無條件保障。
- 文件沒有寫明的資料記為 `unknown`（例如多款產品的投保年齡計算基準）。
- **不抽取**以下內容，只以 `premium_table_reference`、`illustration_reference` 記錄頁碼：
  - 保費率表、保費折扣數值；
  - 內部回報率；
  - 個案中的非保證金額及稅款例子。
- 驗證器拒絕保費、回報、核保結果、適合度及推薦類欄位。
- 以下內容尚未逐項轉錄，已列為待核對：
  - S04 保障表的分項限額（PDF 第 18–21 頁）；
  - S05 的保單服務功能；
  - S08 的其他產品說明。

核對清單：

- 第一輪精簡版：[PRODUCT_REVIEW_ROUND1.md](PRODUCT_REVIEW_ROUND1.md)
- 完整版：[PRODUCT_REVIEW_CHECKLIST.md](PRODUCT_REVIEW_CHECKLIST.md)

## 驗證

```sh
python scripts/validate_products.py
python -m unittest discover -s tests -v
```

`validate_products.py` 的檢查項目：

**待整理區**

- 產品維持 pending，在售狀態為 unknown。
- 每份來源要有 `inventory_id`、SHA-256、頁數、版本及 `page_integrity`。
- `official_url` 在人手比對前必須是 null。
- 已知事實要有 PDF 頁碼（不可超出頁數）、章節及抽取方法；unknown 事實不可有數值。
- verified 事實須符合「核對與 verified」一節的全部條件。
- 欄位必須在允許清單內；保費、回報、核保結果、適合度及推薦類欄位一律拒絕。

**跨檔案**

- ID 不可重複。
- 同一檔案不可匯入兩次。
- 同一產品不可用兩個 ID。

**manifest**

- S01–S10 必須與來源的編號、hash、檔名、頁數及版本一一對應。
- 重複上傳只可記錄在對應文件的 `reported_uploads`，hash 必須相同。
- 上傳總數須等於獨立檔案數加重複上傳數。

**版本衝突**

- 同一產品不同版本的同一欄位數值不同時，必須宣告為 `needs_review`，不能自動合併或覆蓋。

**正式 catalog**

- 沿用原有的 `validate_catalog` 規則。
- 待整理區資料因沒有官方 HTTPS 來源，無法通過 catalog 驗證，這一點有測試確保。
