# 產品事實核驗政策（mv-1，#73）

**決定（Horace，2026-10-09）**：證據充分的產品事實可以由機器自動核驗；人只處理例外。這取代了「所有必要條款都必須人工批准」的舊規則。

人工覆核與機器核驗**分開記錄**：

| | 人工覆核 | 機器核驗 |
| --- | --- | --- |
| 記錄 | `product_facts.review_status`＋`product_fact_review_events`（覆核者 UUID） | `product_fact_machine_verifications`（政策版本、核驗程式版本、方法、結果、原因、證據位置、事實指紋、文件 hash） |
| 身份 | 真人帳戶 | 沒有任何人的身份；不寫入 `reviewed_by`，不改 `review_status` |
| 結果 | approved／rejected／superseded | verified／refuted／exception |

一項事實可用於配對（`product_fact_usability.basis`）只有兩種依據：**有效的人工核准**（approved，而且沒有被撤回），或**有效的機器核驗**（verified）。其餘一律是待核驗的硬性條件，配對結果最多是「需確認」。

## 機器核驗 mv-1 的規則

核驗程式：`scripts/product_ingestion/verify/`（`layout.py`、`rules.py`、`verify.py`），只解析官方 PDF，**不使用模型或信心分數**。

1. **來源**：每份證據文件都在 manifest 內、屬同一產品、官方網域（https://www.manulife.com.hk）、仍然有效，本機 PDF 的 SHA-256 與資料庫相同。產品冊子印有該版本的完整版本標籤（文件編號及月份，以 pypdf 獨立讀取）；保單條款印有產品認可編號根，而產品冊子列出完整的計劃認可編號。
2. **表格**：產品冊子「計劃概覽／計劃一覽」的每一行以字元位置重建（有框線的表格用框線儲存格）。修正數字比中文高約 0.8 倍字級的排版；只取可見頁面；右欄內容不混入。
3. **完整數值**：投保年齡的上下限及單位（「日」是日數；只有在「投保年齡」行內而且沒有單位時才當作歲數）、保障年期、保費繳付期（整付、N 年、至 N 歲、彈性保費）、保單貨幣、最低名義金額（金額及幣種，「以較低者為準」、「不時更改」）、繳費模式、付款貨幣及限制。
4. **條件**：同一行各欄數值不同時，每個數值的條件來自欄標題（繳費年期、基本計劃／附加保障），區域子行（香港／澳門）成為 `issue_region`；條件不符、缺少或多出都不通過。各欄相同時不需要欄條件。
5. **完整性**：同一行所有儲存格都必須有對應事實；缺少任何一個變體，該行全部事實都是例外（不只核驗已抽出的項目）。概覽表有某一硬性條件行但沒有任何事實時，產品層面檢查失敗（`product_version_machine_checks`）。
6. **文字規則**：儲蓄成分（「本產品是一份具有／沒有儲蓄成分」，全份文件一致）、年齡計算方式、產品類型、簽發地區（「如保單於香港／澳門簽發」，全份文件）、計劃選項、年金類型、自願醫保認證、自付費（冊子按計劃列出的金額；保單條款以文件的計劃及自付費範圍核對）、終身／定期（由已核驗的保障年期推出）。
7. **否定（refuted）**：只有在概覽表那一行能完整、無歧義地解析，而且在**相同條件**下給出不同數值時才會否定。被否定的事實不可用，亦不算待核驗；它會列在覆核清單上。
8. **例外（exception）**：任何不能可靠核驗的情況：找不到行、解析不到、數值或條件與表格不符、有未解決的衝突、來源規則不通過、沒有規則的事實類型。例外留給人處理。

測試：`tests/test_verify_real_pdfs.py`（真實 PDF，只在本機有 PDF 時執行）證明錯欄、錯區域、遺漏條件、遺漏變體、單位／金額／幣種／上下限錯誤、來源衝突、文件或版本更改、其他產品的文件都不會通過；`tests/test_verify_layout.py`（合成頁面，CI 執行）覆蓋版面重建及解析規則。

## 失效

機器記錄只在以下全部成立時有效（`product_fact_machine_status.valid`，每次讀取時重新計算）：

- 是該事實最新的一筆記錄；
- 政策版本等於 `product_fact_machine_policy()`（現時 `mv-1`；規則改變時以 migration 提升版本，舊記錄全部失效）；
- 事實內容的指紋與記錄相同（更正會產生新事實，舊記錄不會轉移）；
- 每份記錄的文件仍然有效、SHA-256 相同；
- 事實仍是 needs_review 或 approved。

## 發佈

`product_version_readiness(version_id)` 是發佈與目錄載入共用的規則：產品在售、投保年齡可用、沒有待核驗的硬性條件、沒有未解決的衝突、最新的產品層面檢查通過。

- **機器發佈**（`product_version_machine_publish_apply`）：只在 readiness 全部通過時；版本記錄 `publish_basis = machine_verification`、`machine_policy_version`，沒有 `approved_by`；稽核事件 `decision_basis = machine_verification_policy`、`recorded_via = machine`、沒有覆核者。
- **人工發佈**（`product_version_publish_apply`）：仍需真人 admin／manager，並須符合最低要求（產品在售、投保年齡可用）。
- 已發佈版本之後不再符合 readiness（例如文件改變令核驗失效）時，目錄載入把它排除為 `not_ready`；待核驗的硬性條件則在配對結果顯示「需確認」。

## 人工撤回

`product_fact_approval_withdraw`：撤回一項人工核准（例如 Phase 33 的流程測試核准），只限 active admin 授權，備註必填；原核准及其稽核事件保留。撤回後該事實要靠有效的機器核驗或新的人工決定才可再用。
