# 庫存（食材）

## 目的

讓家庭成員記下冰箱裡有什麼、什麼時候到期，並把最需要先處理的食材排在前面，降低忘記與浪費。本文件涵蓋「今天」頁的「需要優先處理」區、「庫存」頁、加入／編輯食材面板、「用掉」與刪除，以及保存期限與儲存區建議。料理推薦見 [recipes.md](recipes.md)，採買轉庫存見 [shopping.md](shopping.md)，清單同步與離線見 [app-shell.md](app-shell.md)。

## 使用者看到的行為

### 「今天」頁（`/today`）

- 標題下顯示台北時間的日期與星期，摘要列顯示「N 項需要優先處理」與「N 項庫存」（只算尚未用完、且不是正在等待刪除的食材）。
- 「需要優先處理」區列出已過期、今天到期與 3 天內到期的食材，最多 5 筆；超過時顯示「還有 N 項，到庫存查看」。沒有時顯示「今天沒有快到期的食材。」。
- 每筆食材只有一個「用掉」按鈕（說明見下方「用掉」）。
- 冰箱是空的時顯示「冰箱還是空的」與「加入食材」按鈕。

### 「庫存」頁（`/inventory`）

- 頁首顯示目前庫存筆數。上方有搜尋列（「搜尋食材名稱」），在前端依名稱過濾（去前後空白、不分大小寫），網址的 `?q=` 會帶入搜尋字；搜尋時顯示「找到 N 項」。旁邊有「全部／冷藏／冷凍／常溫」篩選，每個選項顯示符合搜尋的筆數。
- 每筆食材顯示名稱、到期狀態標籤、數量與單位、儲存區、分類、到期日（沒有時顯示「未設定到期日」）。
- 每筆只有一個主要按鈕「用掉」；「更多操作」選單裡有「編輯」與「刪除」。
- 找不到搜尋結果時顯示「找不到「關鍵字」」，可以「清除搜尋」或直接「加入「關鍵字」」；在某個儲存區找不到但其他位置有時，提示其他位置的筆數並可「看全部位置」。

### 加入食材面板

- 「今天」與「庫存」頁右下角有浮動「＋」（「加入食材」），採買與家庭頁沒有。按下後從底部滑出面板；在「庫存」頁篩選某個儲存區時，預設儲存區就是該儲存區，否則為冷藏。
- 只有「食材名稱」必填（輸入框最多 60 個字元）。數量預設 1、以加減按鈕調整，不能小於或等於 0；單位、分類、儲存區收在「更多欄位」裡。單位可選 份、個、包、瓶、盒、公克；分類可選 其他、蔬菜、水果、肉蛋豆、乳製品、主食、調味料。
- 到期日快選：3 天、1 週、1 個月、自訂、不設定，以台北日期計算；1 個月遇到沒有同一天的月份時取該月最後一天（例如 1/31 → 2/28）。選定後顯示「M月D日（星期），N 天後」這類說明。
- 按「加入清單」後面板不關閉，可以連續新增；每筆各自送出一次，依加入順序排隊送出，已加入的食材會在面板內以小標籤顯示。網路中斷的項目可以「再試一次」或「放回表單修改」。
- 面板底部固定提醒「保存期限僅供建議，請依包裝與實際狀態確認。」。

### 保存期限與儲存區建議

- 第二階段輸入名稱停頓約 350 毫秒後，前端向後端詢問建議（逾時 5 秒）。有結果時顯示「依上次紀錄」（家庭自己的歷史紀錄）或「系統建議」（內建預設表），內容為儲存區、分類與到期日。只有表單裡有可以套用的不同欄位時才顯示「套用」按鈕；表單內容已與建議相同時，建議後方標示「（已帶入）」且沒有按鈕；不同的欄位都是使用者自己改過的時，也沒有按鈕，只說明「你已自己設定這些欄位，不會覆蓋。」。套用後顯示「已套用：…」與「復原」，按「復原」把套用的欄位改回原值。找不到、失敗或逾時都不顯示任何東西。輸入法組字中不送出查詢。
- 套用時不覆蓋使用者自己改過的欄位；使用者自選的儲存區和建議不同時，不套用建議的到期日（該到期日是依建議儲存區算的）。
- 前端另有 4 條本機規則，名稱包含關鍵字時帶入分類、儲存區與到期日：牛奶／鮮奶／優格 7 天（乳製品、冷藏）；雞蛋／蛋 21 天（肉蛋豆、冷藏）；青江菜／菠菜／青菜／高麗菜 3 天（蔬菜、冷藏）；雞肉／豬肉／魚／豆腐 2 天（肉蛋豆、冷藏）。帶入的值標示「建議」。

### 用掉、刪除與復原

- 「用掉」開啟對話框：「全部用完」把食材標成已用完（保留紀錄，不再出現在庫存與料理推薦）；「用掉一部分」輸入「剩下多少」，剩 0 等於全部用完，剩下的數量必須比目前少。
- 用掉後出現提示「X 已用完」或「X 剩 N 單位」，5 秒內可按「復原」。
- 刪除後食材立刻從畫面隱藏，提示「已刪除 X」並提供「復原」（以鍵盤操作刪除時，焦點移到「復原」）；5 秒內按復原不會送出刪除。滑鼠移入或鍵盤焦點在提示條上時暫停倒數，移開後繼續。
- 以下情況不等 5 秒：刪除下一筆、按「用掉」，或在線上切換家庭時，前一筆待刪除的食材立刻送出；離開或關閉頁面（`pagehide`）時取消尚未送出的刪除，食材不會被刪除。倒數結束或切換家庭時若處於離線，刪除不會送出，食材回到清單，提示「目前離線，「X」沒有刪除」。
- 版本衝突時（家人剛改過或刪除）：「用掉」顯示「家人剛更新了這筆，請重新確認」；家人已刪除時顯示「「X」已經被家人刪除了」。編輯時發生衝突會列出「家人的版本」與「你的修改」對照，可「改用家人的版本」或「用我的修改再存一次」；編輯的食材已被刪除時，可「用我的內容重新加入」。

## 規則與邊界情況

### 到期狀態（台北時間）

| 條件 | 標籤 | 排序 |
| --- | --- | --- |
| 到期日早於今天 | 已過期 | 1 |
| 到期日是今天 | 今天到期 | 2 |
| 到期日在明天到 3 天後 | 3 天內到期 | 3 |
| 到期日在 3 天後之後 | 正常 | 4 |
| 沒有到期日 | 正常 | 5 |

- 同一狀態內依到期日先後排序。「需要優先處理」＝前三種。
- 高風險狀態一律用文字標籤呈現，顏色只作輔助。
- 已用完（`status: "consumed"`）的食材不顯示在「今天」與「庫存」，但仍保留在資料裡，後端的歷史建議會參考它。

### 食材欄位

| 欄位 | 規則 |
| --- | --- |
| `id` | 後端產生（新增時請求裡的 `id` 會被忽略）。 |
| `name` | 必填、不可全空白，最長 100 個 UTF-16 字元（前端輸入框限 60）。 |
| `quantity` | 數字且大於 0。 |
| `unit`、`category`、`createdAt` | 有提供時必須是字串。 |
| `location` | `fridge`、`freezer` 或 `pantry`。 |
| `status` | `active` 或 `consumed`。 |
| `expiresAt` | `null` 或 `yyyy-MM-dd` 的有效日期。 |
| `version` | 後端維護，每次成功修改加 1。 |

- 任何欄位含 `\u0000` 等 PostgreSQL 無法儲存的字元時回 `400`。其他未知欄位會原樣保存。
- 修改（`PUT`）時請求仍要通過與新增相同的驗證，所以一定要帶 `name`（例如只送 `{"version":1,"quantity":2}` 會回 `400`）；其他沒提供的欄位保留原值；`expiresAt` 省略則保留，傳 `null` 則清除。
- 前端顯示時會把不合法的值換成預設值：數量 1、單位「份」、分類 `other`、儲存區冷藏、無效日期視為沒有到期日。

### 建議服務（後端）

- 依序採用：
  1. `history`：本家庭同名食材（名稱去前後空白、不分大小寫，包含已用完的）中 `createdAt` 最新的一筆，帶入它的儲存區與分類；它的 `createdAt`（換成台北日期）到 `expiresAt` 相差 1–730 天時才推算保存天數，否則不給日期。
  2. `preset`：內建的台灣常見食材預設表，以關鍵字比對（最靠後、再比最長的關鍵字優先），另有冷凍、生鮮麵、熟食等修正規則。
  3. `none`：回傳冷藏、`other`，不猜日期。
- 到期日＝基準日＋保存天數；基準日預設為台北今天。

## API 與權限

所有端點只在第二階段提供，需要登入工作階段 Cookie；非該家庭成員回 `403`，未登入回 `401`。非 GET 請求若帶 `Sec-Fetch-Site` 且不是 `same-origin`，工作階段視為無效。通過登入檢查、進入端點處理的回應（包括 `403`、`400`、`409`）帶 `Cache-Control: no-store`；未登入在授權階段就被擋下的 `401` 不保證有這個標頭。

| 方法與路徑 | 說明 |
| --- | --- |
| `GET /api/households/{householdId}/inventory` | 回傳 JSON 陣列，包含已用完的食材；每筆含 `version`。 |
| `POST /api/households/{householdId}/inventory` | 新增一筆。請求上限 1 MiB（超過回 `413`），格式不符回 `400`，成功回 `201` 與新項目。 |
| `PUT /api/households/{householdId}/inventory/item?id={id}` | 修改一筆。JSON 必須通過食材欄位驗證（含必填的 `name`），且有大於 0 的整數 `version`，否則 `400`；版本不符或項目不存在回 `409`；成功回 `200` 與新項目。請求上限 1 MiB。 |
| `DELETE /api/households/{householdId}/inventory/item?id={id}&version={version}` | 刪除一筆。`version` 必須大於 0；版本不符或項目不存在回 `409`；成功回 `204`。 |
| `POST /api/households/{householdId}/inventory/suggestions` | 請求 `{ "names": [...], "baseDate"?: "yyyy-MM-dd" }`，`names` 1–50 個非空白字串，不可含 `\u0000`；請求上限 64 KiB。回傳依輸入順序的陣列，每筆含 `name`、`location`、`category`、`shelfLifeDays`（整數或 `null`）、`expiresAt`（或 `null`）、`source`（`history`／`preset`／`none`）。省略 `baseDate` 或傳 `null` 時以台北今天計算。格式不符回 `400`。 |

- 家庭內任何成員（擁有者或成員）都可以讀寫庫存。
- 每次成功寫入會更新家庭的最後活動時間，供管理後台統計（見 [admin.md](admin.md)）。
- MCP 工具也可以讀寫庫存，規則相同，見 [mcp.md](mcp.md)。
- 第一階段（配對碼模式）的整份清單端點見 [auth.md](auth.md)。

## 已知限制

- 保存期限與儲存區建議都是固定規則產生的參考值，不保證正確。預設表已知的比對邊界：「牛奶（不加糖）」這類飲食標示尚未排除；「炒蛋」「全熟蛋」沿用生蛋的 21 天；「請勿 冷凍」在否定詞與「冷凍」之間有空白時仍視為冷凍。
- 名稱長度：後端以 UTF-16 字元數計算（上限 100），帳號與家庭名稱則以 Unicode 碼點計算；前端輸入框限 60 字元。
- 沒有「建立者」欄位的顯示。後端不會產生 `createdBy`，App 也不送；它通常來自第一階段搬遷過來的資料，但 API 請求若自己帶了 `createdBy`、`householdId` 等欄位，也會當成未知欄位保存並在回應中原樣回傳。刪除帳號時會移除與該帳號相符的 `createdBy`。
- 刪除的延遲只在前端：最多 5 秒（遇到上面列的情況會提前送出或取消），後端沒有軟刪除；送出後無法復原。
- 用掉一部分只修改數量，沒有用量紀錄或成員活動紀錄。
- 與舊版 `SPEC.md` 的差異：舊資料模型寫的 `householdId`、`createdBy` 不是後端維護的欄位（家庭由網址決定，後端也不記錄建立者），只有資料本身帶著這些欄位時才會原樣出現在回應中；「3 天後或未設定」在程式中分成兩個排序位置（有日期的正常排在沒有日期的前面）。

## 相關 Issue 和 PR

- Issue：[#6](https://github.com/IvanYangDevHub/fridge-management-app/issues/6)、[#14](https://github.com/IvanYangDevHub/fridge-management-app/issues/14)、[#22](https://github.com/IvanYangDevHub/fridge-management-app/issues/22)、[#23](https://github.com/IvanYangDevHub/fridge-management-app/issues/23)、[#30](https://github.com/IvanYangDevHub/fridge-management-app/issues/30)、[#33](https://github.com/IvanYangDevHub/fridge-management-app/issues/33)、[#39](https://github.com/IvanYangDevHub/fridge-management-app/issues/39)、[#57](https://github.com/IvanYangDevHub/fridge-management-app/issues/57)、[#58](https://github.com/IvanYangDevHub/fridge-management-app/issues/58)、[#59](https://github.com/IvanYangDevHub/fridge-management-app/issues/59)、[#89](https://github.com/IvanYangDevHub/fridge-management-app/issues/89)
- PR：[#1](https://github.com/IvanYangDevHub/fridge-management-app/pull/1)、[#2](https://github.com/IvanYangDevHub/fridge-management-app/pull/2)、[#20](https://github.com/IvanYangDevHub/fridge-management-app/pull/20)、[#28](https://github.com/IvanYangDevHub/fridge-management-app/pull/28)、[#29](https://github.com/IvanYangDevHub/fridge-management-app/pull/29)、[#31](https://github.com/IvanYangDevHub/fridge-management-app/pull/31)、[#32](https://github.com/IvanYangDevHub/fridge-management-app/pull/32)、[#34](https://github.com/IvanYangDevHub/fridge-management-app/pull/34)、[#40](https://github.com/IvanYangDevHub/fridge-management-app/pull/40)、[#60](https://github.com/IvanYangDevHub/fridge-management-app/pull/60)、[#61](https://github.com/IvanYangDevHub/fridge-management-app/pull/61)、[#75](https://github.com/IvanYangDevHub/fridge-management-app/pull/75)

## 最後更新日期

2027-01-02
