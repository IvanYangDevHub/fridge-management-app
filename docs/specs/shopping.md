# 採買清單

## 目的

讓家庭共用一份採買清單：手動記下要買的東西、在賣場勾選已買，回家後把已買項目一次轉進庫存，並預先帶好儲存區與到期日，減少打字。料理推薦的缺料加入採買清單見 [recipes.md](recipes.md)。

## 使用者看到的行為

### 「採買」頁（`/shopping`）

- 頁首顯示「採買清單」與「N 項待買」（沒有時顯示「沒有待買項目」）。
- 上方輸入框「要買什麼？」（最多 100 個字元）與「加入」按鈕。名稱去前後空白後為空時按鈕停用；待買項目中已有完全相同的名稱時，顯示「清單裡已經有「X」」並停用按鈕。
- 清單分成待買與「已買到 N」兩組。每一列有勾選框（切換已買／未買）與「移除 X」按鈕；移除會立刻送出，沒有復原提示。
- 清單是空的時顯示「採買清單是空的」與「在上方輸入想買的東西，或從「今天」的料理建議加入缺少的材料。」。
- 新增失敗時，剛輸入的名稱會放回輸入框。

### 已買項目轉入庫存（第二階段）

- 有已買項目時，顯示主按鈕「將已買項目轉入庫存（N 件）」與說明「會先帶入放哪裡、何時到期，確認後才入庫。」。勾選已買本身不會打開任何視窗。
- 一次最多轉 50 件。已買超過 50 件時，按鈕改為「轉入前 50 件已買項目」，並說明剩下的件數下一批再轉。
- 離線時按鈕停用，說明「目前離線，連線後才能轉入庫存。勾選的已買項目都會留著。」。上一次轉入的結果還無法確認時，說明改為「有 N 件上次轉入的結果還無法確認，轉入前請先到「庫存」查看是否已加入。」。
- 開啟確認清單後，前端先向後端取得每個品名的建議（見 [inventory.md](inventory.md) 的建議服務），每一列預填儲存區、分類與到期日，並標示來源：「依上次紀錄」、「系統建議」或「無法判斷，請補填或略過」。建議取得失敗時，先帶入「冷藏、不設到期日」。
- 每一列可以修改品名（輸入框最多 60 個字元）、儲存區、到期日（快選「+3天」「+7天」「+14天」「不設效期」或自訂日期；自訂日期限 `2000-01-01` 至 `2099-12-31`，超出範圍或日期不完整時不能送出，按「確認入庫」後該列顯示「日期無效，請重新選擇或按「不設效期」」）、數量與單位、分類；也可以取消勾選，讓該項目留在採買清單。有「全選／全部取消勾選」。
- 手動切換到與建議不同的儲存區時，如果到期日仍是自動預填的，會清空到期日；切回建議儲存區時恢復。使用者手改過的到期日會保留。
- 按「確認入庫（N 件）」後送出；至少要勾選 1 件。成功時提示「已將 N 件食材加入庫存」（有未轉的已買項目時一併說明），並提供「查看庫存」。
- 有項目已被家人修改或刪除（`409`）時，整批不寫入；確認清單會提示並提供「重新整理採買清單」，重新整理後，仍存在且仍是已買的項目保留在確認清單並保留你的修改（品名沒改過的會換成家人改的新名稱）；已被刪除或被家人改回待買的項目移出確認清單；這段期間新勾選為已買的項目不會自動補進來。確認後再按一次「確認入庫」。
- 網路中斷或伺服器沒有回應而無法確認結果時，提示「無法確認是否已入庫」，要求先「重新確認」目前狀態，避免重複加入。
- 有未入庫的修改時關閉，會詢問「放棄並關閉」或「留下」。

## 規則與邊界情況

- 後端維護的採買項目欄位只有 `id`、`name`、`completed`、`version`，App 與逐筆寫入的 API 都沒有數量、單位或分類。第一階段整份清單儲存時會把其他欄位原樣保存，第二階段讀取時也會一併回傳，所以舊資料的項目仍可能帶有 `quantity`、`unit` 等額外欄位；逐筆修改不會改動或移除這些欄位。
- 名稱必填、不可全空白、最多 100 個 UTF-16 字元、不可含 `\u0000`。REST API 不會替名稱去空白（前端送出前會去空白）；MCP 的新增工具會去空白。
- 排序：
  - 第二階段：逐筆新增的項目由後端配置在最後一個位置，後端依此順序回傳清單。前端剛新增時：在採買頁手動新增的項目先顯示在最前面；從料理推薦加入的缺料附加在清單尾端。下一次重新讀取清單後都改依後端順序。
  - 第一階段：整份清單一起送出，後端依送出陣列的順序保存與回傳；手動新增的項目放在陣列最前面，所以重新載入後仍在最前面。
- 第一階段資料的 `completed` 可能是任何 JSON 值；讀取時 `null`、`false`、`0`、空字串視為未買，其他視為已買。
- 轉入庫存：
  - 全部成功才寫入；任一項目不存在（包括其他家庭的項目）或版本不符時整批回滾。
  - 每筆新增的庫存項目儲存後的 JSON 不可超過 1,000,000 位元組（UTF-8）；任一筆超過時，即使整份請求未超過 1 MiB，也整批回滾並回 `400`。
  - 每一項一律新增為獨立的新庫存批次，不會合併到既有的同名食材；轉入後刪除對應的採買項目，請求以外的採買項目不受影響。
  - 後端不檢查項目是否已勾選為已買；前端只送出已買項目。
  - REST API 省略的欄位套用庫存預設值：數量 1、單位「份」、冷藏、分類 `other`、沒有到期日；省略品名時沿用採買項目的名稱；有提供 `name` 時，先用原始字串套用庫存的名稱驗證（不可全是空白、最多 100 個 UTF-16 字元，前後空白也計入長度；例如 100 個字加一個結尾空白仍回 `400`），通過後才去前後空白並存入（和採買清單一般新增、修改的 API 不同，那些 API 不會替名稱去空白）。REST API 不會自動套用建議（前端已先把建議填進請求）。MCP 工具省略欄位時才會套用建議，見 [mcp.md](mcp.md)。
  - 欄位規則與庫存相同（見 [inventory.md](inventory.md)）；後端只要求 `expiresAt` 是有效的 `yyyy-MM-dd` 日期，沒有前端 2000–2099 年的限制。

## API 與權限

需要第二階段的登入工作階段（未登入 `401`）；家庭內任何成員都可操作，非成員與不存在的家庭回 `403`；路徑中的 `householdId` 不是 GUID 時不符合路由，回 `404`。通過登入檢查、進入端點處理的回應帶 `Cache-Control: no-store`；未登入在授權階段就被擋下的 `401` 不保證有這個標頭。

| 方法與路徑 | 說明 |
| --- | --- |
| `GET /api/households/{householdId}/shopping` | 回傳 JSON 陣列，每筆含 `id`、`name`、`completed`、`version`，以及資料本身帶有的其他欄位（見上方規則）。 |
| `POST /api/households/{householdId}/shopping` | 請求 `{ "name": string, "completed": boolean }`，兩者都必填，否則 `400`。請求上限 4 KiB。成功回 `201`、新項目，`Location` 標頭為 `{PathBase}/api/households/{householdId}/shopping/item?id={id}`。 |
| `PUT /api/households/{householdId}/shopping/item?id={id}` | `id` 不可全空白或含 `\u0000`；請求 `{ "name", "completed", "version" }`，三者都必填且 `version` 大於 0，否則 `400`；版本不符或項目不存在回 `409`；成功回 `200` 與新項目。請求上限 4 KiB。 |
| `DELETE /api/households/{householdId}/shopping/item?id={id}&version={version}` | `id` 不可全空白或含 `\u0000`，`version` 必須大於 0，否則 `400`；版本不符或項目不存在回 `409`；成功回 `204`。 |
| `POST /api/households/{householdId}/shopping/convert-to-inventory` | 請求 `{ "items": [ { "shoppingItemId", "shoppingItemVersion", "name"?, "quantity"?, "unit"?, "location"?, "category"?, "expiresAt"? } ] }`，1–50 項，`shoppingItemId` 不可重複，`shoppingItemVersion` 必填且大於 0。請求上限 1 MiB，每筆儲存後的庫存 JSON 另有 1,000,000 位元組上限（見上方規則）。成功回 `200` 與 `{ "createdInventoryItems": [...], "deletedShoppingItemIds": [...] }`（依輸入順序）；衝突回 `409` 與 `{ "shoppingItemIds": [...] }`；格式或欄位不符、或單筆儲存 JSON 超過上限回 `400`（整批回滾）。 |

## 已知限制

- 採買項目沒有數量、分類或「由哪道料理加入」的紀錄。
- 移除採買項目沒有復原。
- 轉入庫存的 `409` 只回傳衝突的 id，不回傳家人改過的內容；前端需要重新讀取清單。
- 與舊版 `SPEC.md` 的差異：舊資料模型中的 `quantity`、`unit`、`addedFromRecipeId`、`householdId` 不是目前程式維護的欄位，畫面與逐筆寫入 API 都不提供；只有舊資料本身帶著這些欄位時才會原樣出現在回應中。

## 相關 Issue 和 PR

- Issue：[#6](https://github.com/IvanYangDevHub/fridge-management-app/issues/6)、[#15](https://github.com/IvanYangDevHub/fridge-management-app/issues/15)、[#22](https://github.com/IvanYangDevHub/fridge-management-app/issues/22)、[#58](https://github.com/IvanYangDevHub/fridge-management-app/issues/58)、[#59](https://github.com/IvanYangDevHub/fridge-management-app/issues/59)
- PR：[#1](https://github.com/IvanYangDevHub/fridge-management-app/pull/1)、[#2](https://github.com/IvanYangDevHub/fridge-management-app/pull/2)、[#20](https://github.com/IvanYangDevHub/fridge-management-app/pull/20)、[#28](https://github.com/IvanYangDevHub/fridge-management-app/pull/28)、[#60](https://github.com/IvanYangDevHub/fridge-management-app/pull/60)、[#61](https://github.com/IvanYangDevHub/fridge-management-app/pull/61)

## 最後更新日期

2027-01-02
