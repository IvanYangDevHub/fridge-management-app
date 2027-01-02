# 導覽、同步、離線與 PWA

## 目的

讓家人在手機上把鮮日子當成日常工具：四個分頁的導覽、家人之間的清單同步與衝突提示、訊號不好時仍能開啟並瀏覽上次的清單，以及加到主畫面後以獨立視窗開啟。本文件記錄跨功能共用的外殼行為；各頁內容見 [inventory.md](inventory.md)、[shopping.md](shopping.md)、[recipes.md](recipes.md)、[household.md](household.md)。

## 使用者看到的行為

### 導覽

- 四個分頁：今天（`/today`）、庫存（`/inventory`）、採買（`/shopping`）、家庭（`/household`）。手機版是底部分頁列，桌機版是側邊欄（側邊欄下方顯示家庭名稱與登入 Email）。目前頁面在導覽上標示。
- 根網址與不存在的路徑都導向「今天」，並保留查詢字串與 hash。在任何子路徑重新整理或直接開啟連結都能顯示正確頁面；手機的返回鍵回到上一頁。
- 手機版頂部的家庭名稱晶片可以回到「家庭」頁。桌機版（寬度 ≥960px）隱藏頂部列，側邊欄的家庭名稱是純文字、不能點，要從「家庭」導覽進入。

### 提示與衝突

- 操作結果以底部提示條顯示，預設約 3 秒後消失；滑鼠移入或鍵盤焦點在提示條上時暫停倒數，移開後提示條重新計算完整的顯示時間。需要「復原」的提示（刪除、用掉）顯示 5 秒；刪除的提示暫停時，送出刪除的倒數也一起暫停，移開後依剩餘時間繼續，不重新計算（見 [inventory.md](inventory.md)）。
- 焦點與朗讀：關閉加入／編輯、用掉或轉入庫存面板後，焦點回到打開它的按鈕；按鈕已不在畫面上時，轉入庫存面板改把焦點移到頁面標題。以鍵盤刪除食材後焦點移到提示條的「復原」。倒數結束、刪除成功後，焦點移到下一筆食材的「用掉」：下一筆依庫存資料原本的順序（未用完的食材）決定，不是畫面上依到期排序、搜尋或篩選後的順序；沒有下一筆時取前一筆；兩者都沒有，或該筆不在目前畫面上（例如被搜尋或篩選排除）時，移到「庫存」頁的搜尋框；搜尋框也不存在時不移動焦點，例如已不在「庫存」頁，或刪掉最後一筆食材且沒有搜尋字，庫存頁改為「冰箱還是空的」空白畫面。提前送出的刪除（例如接著刪除下一筆）不移動焦點。按「復原」後焦點移到復原的那筆食材的「用掉」；該筆被目前的搜尋或篩選排除時改移到搜尋框，搜尋框也不存在時不移動焦點。提示條是 `role="status"`；加入食材面板的建議出現、套用與復原會透過 `aria-live="polite"` 區域朗讀。
- 一般儲存衝突時顯示「儲存衝突」橫幅與「清單已被其他成員更新，正在重新載入…」，重新載入後改為「清單已被其他成員更新，已重新載入。請確認後再操作。」；重新載入失敗時改為「清單已被其他成員更新。暫時無法載入，請稍後再試。」。橫幅可以「關閉」。個別食材的衝突提示見 [inventory.md](inventory.md)。

### 同步

- 第二階段：開著的畫面每 15 秒觸發一次庫存與採買清單的重新讀取，不是即時推送。該清單正在讀取或寫入時，這次讀取會延到讀寫結束後才送出，所以實際間隔可能超過 15 秒。
- 第一階段（配對碼模式）只在開啟或重新連線時讀取，不會定時重新讀取。

### 離線

- 斷網時，清單上方顯示狀態列「離線模式・最後更新 {時間}・目前僅供瀏覽，連線後可編輯」（沒有讀過清單時不顯示「最後更新」；「家庭」頁與沒有快取可顯示的清單頁不顯示這個狀態列）。寫入動作停用並說明原因。已開啟的面板保留輸入的內容，只是不能送出：加入食材面板顯示「目前離線，內容已保留，連線後可加入」，編輯食材面板「目前離線，內容已保留，連線後可儲存」，轉入庫存面板「目前離線，內容已保留，連線後可轉入庫存。」，「用掉」對話框「目前離線，可以先填寫，連線後可儲存」。
- 恢復連線後顯示「已恢復連線，正在更新資料…」（有讀過清單時加上「畫面仍是 {時間} 的資料」），成功時顯示「已更新至最新資料」；失敗時顯示「已恢復連線，但無法更新資料」、「目前仍顯示上次的清單，暫時只能瀏覽」與「重試」，期間仍只能瀏覽。
- 「家庭」頁需要網路：離線時顯示「家庭設定需要網路連線」，說明「家庭設定與邀請需連線使用，為保護帳號安全不提供離線瀏覽。」，並提示可以先到「今天」「庫存」「採買」瀏覽上次的清單。
- 從主畫面開啟而網路很差時，若這台裝置記得上次登入的帳號，啟動請求超過 10 秒沒回應就先以離線模式進入 App；之後回應到了仍會接手。進入後庫存與採買清單仍會發出讀取請求，首次讀取發生網路錯誤時才顯示上次的清單快取；清單請求也一直沒有回應時，不會立即顯示快取。
- 沒有網路也沒有快取時，顯示離線提示與重試入口。

### 加到主畫面與版本更新

- 可以加到手機主畫面，以獨立視窗（standalone）開啟，名稱「鮮日子」，主題與背景色 `#f4f7f1`，圖示 192×192、512×512 與 180×180 的 apple-touch-icon。頂部、底部分頁列與面板避開安全區。
- 有新版本時，底部分頁列上方顯示「有新版本可用」，可以「稍後」或「更新」；不會自己重新整理頁面。按「更新」時顯示「更新中…」；離線，或新版本 10 秒內沒有接手時，顯示「目前沒有網路，連線後再更新。」。「稍後」只在這次開啟期間隱藏提示。家庭頁有未儲存的編輯時，更新前會先詢問是否放棄。

## 規則與邊界情況

- 離線資料存在瀏覽器 `localStorage`，只在第二階段寫入：
  - 離線提示：上次登入的使用者 id 與開啟的家庭 id、名稱（不含 Token、Email、成員、邀請或代碼）。
  - 上次讀到的庫存、採買清單與料理推薦，依「帳號 × 家庭」分開存放。
- 登出、工作階段過期（App 或系統管理後台的目前請求回 `401`，例外見 [auth.md](auth.md)）、刪除帳號、另一個帳號登入時清除全部離線資料；切換家庭時清除其他家庭的清單快取。儲存空間無法使用時（私密瀏覽等）就不保留離線副本，其他功能照常。
- 離線判斷：瀏覽器的 `offline` 事件、啟動時 `navigator.onLine` 為 false，或請求到不了伺服器。離線中沒有寫入佇列，不會在恢復連線後自動補送（見 [#55](https://github.com/IvanYangDevHub/fridge-management-app/issues/55)）。
- Service Worker 只預快取 App Shell（建置後的 HTML、JS、CSS、manifest 與 PNG 圖示），不快取任何 API；`/api/`、`/webhook/`、`/health`、`/mcp`、`/.well-known/`、`/oauth/register|token|revoke` 不走 SPA 的離線回退。系統管理後台的程式不預快取。
- 新版 Service Worker 不會在開啟中的頁面自動接手（`registerType: 'prompt'`）：按「更新」時立刻接手並重新載入；沒有按（包括按了「稍後」）時，等所有使用舊版的視窗或分頁都關閉後，下一次開啟就會使用新版。
- 正式環境由 Caddy 提供前端：`/api/*`、`/webhook/line`、`/health`、`/mcp`、`/mcp/*`、OAuth 探索（`/.well-known/oauth-protected-resource`、`/.well-known/oauth-protected-resource/*`、`/.well-known/oauth-authorization-server`）與 `/oauth/register|token|revoke` 轉給後端，其中 `/mcp`、`/mcp/*` 不壓縮並立即串流，其他回應以 zstd／gzip 壓縮；其他 `/.well-known/*`（包括未列出的 OAuth 探索路徑）回 `404`；其餘路徑找不到對應檔案時回傳 `index.html`。前端回應加上 `Content-Security-Policy: frame-ancestors 'none'`、`X-Frame-Options: DENY`、`Referrer-Policy: no-referrer`；`/sw.js` 與 `/manifest.webmanifest` 為 `Cache-Control: no-cache`。部署步驟見 [DEPLOY_DIGITALOCEAN.md](../../DEPLOY_DIGITALOCEAN.md)。

## API 與權限

本功能沒有專屬 API。同步與衝突使用各清單的 API（見 [inventory.md](inventory.md)、[shopping.md](shopping.md)），修改與刪除帶 `version`，版本不符回 `409`。`GET /health` 回傳 `ok`，供部署健康檢查。

## 已知限制

- 同步是每 15 秒輪詢，不是即時推送；未登入首頁「全家即時共用」的文案與實際行為有落差，是否調整文案尚待產品決定。
- 版本檢查只防止覆蓋，不會自動合併兩人的修改。
- 離線只能瀏覽，不能新增、勾選或用掉（離線寫入佇列尚在規劃，[#55](https://github.com/IvanYangDevHub/fridge-management-app/issues/55)）。
- 庫存新增成功的提示條出現時，右下角「＋」可能蓋住清單最後一列（[#89](https://github.com/IvanYangDevHub/fridge-management-app/issues/89)）。
- 只執行單一後端實例。

## 相關 Issue 和 PR

- Issue：[#6](https://github.com/IvanYangDevHub/fridge-management-app/issues/6)、[#14](https://github.com/IvanYangDevHub/fridge-management-app/issues/14)、[#15](https://github.com/IvanYangDevHub/fridge-management-app/issues/15)、[#18](https://github.com/IvanYangDevHub/fridge-management-app/issues/18)、[#22](https://github.com/IvanYangDevHub/fridge-management-app/issues/22)、[#37](https://github.com/IvanYangDevHub/fridge-management-app/issues/37)、[#41](https://github.com/IvanYangDevHub/fridge-management-app/issues/41)、[#48](https://github.com/IvanYangDevHub/fridge-management-app/issues/48)、[#55](https://github.com/IvanYangDevHub/fridge-management-app/issues/55)、[#57](https://github.com/IvanYangDevHub/fridge-management-app/issues/57)、[#89](https://github.com/IvanYangDevHub/fridge-management-app/issues/89)
- PR：[#4](https://github.com/IvanYangDevHub/fridge-management-app/pull/4)、[#5](https://github.com/IvanYangDevHub/fridge-management-app/pull/5)、[#20](https://github.com/IvanYangDevHub/fridge-management-app/pull/20)、[#28](https://github.com/IvanYangDevHub/fridge-management-app/pull/28)、[#38](https://github.com/IvanYangDevHub/fridge-management-app/pull/38)、[#42](https://github.com/IvanYangDevHub/fridge-management-app/pull/42)、[#47](https://github.com/IvanYangDevHub/fridge-management-app/pull/47)、[#52](https://github.com/IvanYangDevHub/fridge-management-app/pull/52)、[#75](https://github.com/IvanYangDevHub/fridge-management-app/pull/75)

## 最後更新日期

2027-01-02
