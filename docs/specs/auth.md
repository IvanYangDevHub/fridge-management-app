# 登入、帳號與未登入首頁

## 目的

讓每位家人用自己的 Google 帳號登入，不必共用家庭密碼；管理個人顯示名稱與大頭貼、登出與刪除帳號；讓第一階段的舊家庭能由指定帳號認領一次。本文件也記錄未登入首頁（Landing Page）與第一階段配對碼模式。

## 使用者看到的行為

### 未登入首頁

- 一般模式：品牌「鮮日子 Fresh Days」、主標「今天先吃哪一樣，打開就知道。」、一句產品說明、Google 登入按鈕與「用 Google 帳號登入，不必另外記密碼。」。旁邊是標示「示意畫面」的「今天」便條，使用固定的示意資料。下方三張情境卡：「效期紅綠燈提醒」「採買清單一鍵轉庫存」「全家即時共用」。頁尾「鮮日子 Fresh Days · 支援加入手機主畫面 · 資料僅家庭成員可見」。
- 邀請模式（網址 hash 帶有非空的 `invite` 值，例如 `#invite={邀請碼}`；`#invite=` 空值仍是一般模式）：保留品牌頁首與頁尾，主內容換成邀請卡「家人邀請你一起管理冰箱」、「收到家庭邀請，請使用受邀的 Google 帳號登入。」、三個步驟、Google 登入按鈕與「登入後若顯示無法接受，請確認邀請連結，或換成受邀的 Google 帳號再試一次。」；不顯示主標、示意畫面與情境卡。
- 沒有網路時顯示「目前沒有網路。連上網路後，就能用 Google 登入。」。登入中顯示「正在登入，請稍候…」；失敗顯示「Google 登入失敗，請再試一次。」；Google 按鈕載入失敗顯示「無法載入 Google 登入，請再試一次。」與「重試」。
- 示意畫面與情境卡的微縮介面不可互動，對輔助科技隱藏。

### 帳號區（「家庭」頁最下方）

- 顯示自己的大頭貼、顯示名稱與 Google Email。「編輯個人資料」可以修改顯示名稱與 5 款大頭貼（飯糰、鮮奶、雞蛋、番茄、高麗菜），並說明「名稱和大頭貼會套用到所有家庭。」。儲存後顯示「個人資料已儲存，已套用到所有家庭。」。
- 「登出」；「刪除個人帳號」需要再按「確認刪除個人帳號」，確認文字為「刪除後會登出所有裝置、退出家庭並解除 LINE 綁定。家庭的共用清單會保留，你的署名將移除。」。仍是任何家庭的擁有者時，顯示「請先轉移擁有權或刪除你擁有的所有家庭。」。
- 管理員（見 [admin.md](admin.md)）另外看到「你擁有系統管理權限」與「系統管理」連結。
- 可以認領舊家庭的帳號看到「以前用配對碼建立的家庭，可以認領到這個 Google 帳號。」與「認領舊家庭」。結果訊息：「已認領舊家庭。」、「這個 Google 帳號無法認領舊家庭。」、「舊家庭已被認領。」。
- 工作階段過期或被撤銷時，App 的 API 請求回 `401` 會登出、回到首頁並顯示「登入已過期，請重新登入。」，同時清除這台裝置上的離線資料。只有仍屬於目前畫面的請求才算：已登出、換了帳號或已被取消的請求，晚到的 `401` 不處理。以下 `401` 不走這個流程：Google 登入失敗顯示「Google 登入失敗，請再試一次。」；OAuth 授權頁的預檢回 `401` 時改顯示授權頁自己的登入介面（見 [mcp.md](mcp.md)）；開啟 App 時讀取登入狀態（`GET /api/auth/session`）得到的 `401` 表示目前沒有登入：清除這台裝置上的離線資料、顯示未登入首頁，不顯示過期提示；以離線模式開啟上次的清單（見 [app-shell.md](app-shell.md)）後恢復連線，重新確認登入狀態時得到 `401` 也一樣，直接回到未登入首頁，不顯示「登入已過期，請重新登入。」。按「登出」時 `POST /api/auth/logout` 回 `401`，視同登出成功：一樣清除工作階段與離線資料、回到首頁，但不顯示「登入已過期，請重新登入。」。系統管理後台的請求回 `401` 同樣會登出並清除離線資料，但顯示後台自己的「登入已過期」畫面（見 [admin.md](admin.md)）。

### 第一階段（配對碼模式）

- 只在後端 `Product__PhaseTwo` 未啟用時出現。「家庭」頁的「舊版家庭（配對碼）」輸入家庭配對碼後連線，配對碼存在瀏覽器的 sessionStorage；配對碼錯誤時顯示「配對碼不正確」。
- 家人在 LINE 傳送「訂閱 配對碼」接收每日提醒（見 [line.md](line.md)）。

## 規則與邊界情況

- Google ID Token 由後端驗證：發行者必須是 Google、對象是設定的用戶端 ID、RS256 簽章、不允許時間誤差、`email_verified` 必須為真，並且要有 `sub` 與 `email`。Token 大小上限 10,000 位元組。
- 使用者以 Google `sub` 識別；Email 去空白轉小寫後保存，每次登入更新。Gmail 或 Google Workspace（有 `hd`）的 Email 視為權威 Email，邀請與舊家庭認領只接受權威 Email。
- 第一次登入時，顯示名稱取 Google 名稱（去空白、截到 40 個碼點），沒有或含 `\u0000` 時用 Email 的 `@` 前綴（去空白），前綴也是空的就用「User」；之後登入不會覆蓋已有的顯示名稱。大頭貼預設 `onigiri`。
- 顯示名稱：去前後空白後 1–40 個 Unicode 碼點，不可含 `\u0000`（前端也不接受換行）。大頭貼只能是 `onigiri`、`milk`、`egg`、`tomato`、`cabbage`。
- 工作階段：隨機權杖存在 `__Host-freshdays-session` Cookie（`HttpOnly`、`Secure`、`SameSite=Lax`、路徑 `/`），有效 7 天，資料庫只存雜湊。登入時順便刪除已過期的工作階段。
- 同源保護：帶工作階段 Cookie 的非 GET 請求，若 `Sec-Fetch-Site` 標頭存在且不是 `same-origin`，視為未登入。
- 使用者的最後活動時間供管理後台使用：每次成功登入都直接更新；之後以工作階段發出的請求，距離上次紀錄超過 5 分鐘才會再寫入。
- 刪除帳號：
  - 仍是任何家庭的擁有者時拒絕（`409`）。
  - 成功時刪除使用者、所有工作階段、成員關係、LINE 綁定、MCP Token 與 OAuth 授權；家庭清單保留，但移除項目上的 `createdBy` 署名（這些項目的 `version` 會加 1，其他成員手上的舊版本送出時會得到 `409`）；寄給該 Email 的邀請一併刪除。
- 舊家庭認領：登入帳號的 Email 必須等於設定的 `Auth__LegacyOwnerEmail` 且是權威 Email；只能成功一次，成功後成為舊家庭的擁有者。
- 第一階段整份清單：最多 500 筆，每筆要有不重複、不可全空白的字串 `id`，與不可全空白、最多 100 個 UTF-16 字元的字串 `name`；庫存的 `expiresAt` 可以省略，有提供時要是 `null` 或 `yyyy-MM-dd`；含 PostgreSQL 無法儲存的字元（例如 `\u0000`）時回 `400`。請求帶的 `Content-Length` 超過 1,048,576 位元組時回 `413`；這個檢查只看 `Content-Length`，沒有這個標頭的請求（例如分塊傳送）不受 1 MiB 限制，只受伺服器預設的本文上限（Kestrel 約 30 MB）約束。沒有衝突偵測，後送出的整份清單會覆蓋先前的內容。

## API 與權限

| 方法與路徑 | 權限 | 說明 |
| --- | --- | --- |
| `GET /api/auth/config` | 公開 | 第一階段 `{ "mode": "phase-one" }`；第二階段 `{ "mode": "phase-two", "googleClientId": "..." }`。 |
| `POST /api/auth/google` | 公開 | 請求 `{ "credential" }`（上限 16 KiB）；驗證失敗 `401`；成功 `200`、設定 Cookie，回應同 `session`。 |
| `GET /api/auth/session` | 登入者 | `{ userId, email, displayName, avatarId, canClaimLegacy, isAdmin }`；未登入 `401`。 |
| `PUT /api/auth/profile` | 登入者 | 請求 `{ "displayName", "avatarId" }`（上限 4 KiB）；不合法 `400`；成功 `200` 與 `{ id, email, displayName, avatarId }`。 |
| `POST /api/auth/logout` | 登入者 | 刪除目前工作階段並清除 Cookie，`204`。 |
| `DELETE /api/auth/account?confirm=true` | 登入者 | 缺少 `confirm=true` `400`；仍是擁有者 `409`；成功 `204` 並清除 Cookie。 |
| `POST /api/households/legacy/claim` | 登入者 | 不符資格 `403`；已被認領 `409`；成功 `201` 與 `{ householdId }`。 |
| `GET`／`PUT`／`POST /api/inventory`、`/api/shopping` | 第一階段配對碼 | 需要 `x-household-code` 標頭，不符 `401`。`GET` 回整份清單；`PUT` 與 `POST` 以 JSON 陣列取代整份清單，成功 `204`，格式不符 `400`，`Content-Length` 超過 1 MiB `413`。第二階段一律 `404`。 |

- `/api/auth/*` 進入端點處理的回應帶 `Cache-Control: no-store`；需要登入的端點在授權階段就被擋下的 `401` 不保證有這個標頭。第一階段只有 `GET /api/auth/config`。
- 第二階段啟動時必須設定 `Auth:GoogleClientId`（環境變數寫成 `Auth__GoogleClientId`），空白時無法啟動。第一階段必須設定配對碼：後端先讀 `HouseholdCode`，沒有才讀 `HOUSEHOLD_CODE`，取得的值是空白時無法啟動（`HouseholdCode` 已設定時，即使是空字串也不會再讀 `HOUSEHOLD_CODE`）。以附帶的 `compose.yaml` 部署時只會把 `HOUSEHOLD_CODE` 轉給後端，要用這個名稱設定配對碼。兩個階段都必須設定 LINE 憑證（見 [line.md](line.md)）與資料庫連線字串 `ConnectionStrings__FreshDays`。環境變數見 [README.md](../../README.md)。

## 已知限制

- 只支援 Google 登入。
- 首頁情境卡寫「全家即時共用」，實際同步是每 15 秒重新讀取一次（見 [app-shell.md](app-shell.md)）。
- 第一階段配對碼由全家共用，不是個人授權；整份清單寫入沒有衝突偵測。
- `GET /api/auth/session` 的回應是扁平欄位，不是 Issue #64 寫的 `user` 物件。

## 相關 Issue 和 PR

- Issue：[#6](https://github.com/IvanYangDevHub/fridge-management-app/issues/6)、[#7](https://github.com/IvanYangDevHub/fridge-management-app/issues/7)、[#10](https://github.com/IvanYangDevHub/fridge-management-app/issues/10)、[#17](https://github.com/IvanYangDevHub/fridge-management-app/issues/17)、[#18](https://github.com/IvanYangDevHub/fridge-management-app/issues/18)、[#62](https://github.com/IvanYangDevHub/fridge-management-app/issues/62)、[#64](https://github.com/IvanYangDevHub/fridge-management-app/issues/64)、[#65](https://github.com/IvanYangDevHub/fridge-management-app/issues/65)
- PR：[#2](https://github.com/IvanYangDevHub/fridge-management-app/pull/2)、[#3](https://github.com/IvanYangDevHub/fridge-management-app/pull/3)、[#20](https://github.com/IvanYangDevHub/fridge-management-app/pull/20)、[#63](https://github.com/IvanYangDevHub/fridge-management-app/pull/63)、[#66](https://github.com/IvanYangDevHub/fridge-management-app/pull/66)、[#67](https://github.com/IvanYangDevHub/fridge-management-app/pull/67)、[#68](https://github.com/IvanYangDevHub/fridge-management-app/pull/68)

## 最後更新日期

2027-01-02
