# MCP 與 AI 應用程式連線

## 目的

讓外部 AI Agent（例如 Claude、ChatGPT、Codex 等支援 MCP 的工具）查詢與操作一個家庭的庫存與採買清單。提供兩種認證方式，都只能存取「一位成員 × 一個家庭」：

- 個人 MCP Token：使用者在家庭頁產生，貼到 Agent 設定。
- OAuth 2.0：支援 MCP 授權的 App 會開啟鮮日子的授權頁，使用者選一個家庭後允許。

## 使用者看到的行為

### 家庭頁：「AI Agent 連線（MCP Token）」

- 輸入「Token 名稱」（最多 50 字，用來分辨是哪個 Agent）後按「產生 Token」。成功後顯示「「名稱」的 Token 已產生」與警告「完整 Token 只會顯示這一次」，可以複製 Token、MCP 端點網址（`https://{網站}/mcp`），以及帶入 Token 的「連線設定範例」。按「我已複製，隱藏 Token」清除明碼：這次產生後已成功複製過 Token 或連線設定範例時直接隱藏；還沒成功複製過時（只複製 MCP 端點不算），先顯示「請確認你已備份 Token。隱藏後就無法再查看，只能撤銷後重新產生。」與「確認隱藏」「取消」，按「確認隱藏」才清除。隱藏後朗讀「已隱藏 Token」，焦點回到「Token 名稱」。
- 「已建立的 Token」清單顯示「N／10 把」（達上限時接「・已達上限」）、名稱、前綴、建立時間與最後使用時間（或「尚未使用」）。每把可以「撤銷」，需再按「確認撤銷」；撤銷後 Agent 無法再用這把 Token 發出新請求，且無法復原。
- 已有 10 把時顯示「已達 10 把上限。撤銷不再使用的 Token 後，才能產生新的。」。
- 說明「Token 只屬於你，家人看不到，也無法替你撤銷。」。
- 網路中斷導致無法確認 Token 是否已產生時，提示使用者重新整理清單並核對建立時間與前綴。

### 家庭頁：「已授權的 AI 應用程式」

- 顯示可以複製的「MCP 連線網址」與說明：在 App 新增 MCP 伺服器時貼上這個網址，App 會開啟鮮日子授權頁；不支援授權的工具改用 MCP Token。
- 列出自己在這個家庭的授權：App 名稱、授權時間、最後使用時間（或「尚未使用」），以及失效時間：一般顯示「若 App 未再換發憑證，將於 {時間} 自動失效」（時間取自回應的 `expiresAt`）；已載入的授權在畫面重新渲染時判斷是否已超過這個時間（沒有到期計時器），已超過時名稱旁加上「已失效」標籤並改顯示「授權已失效，App 需要重新授權」，重新取得清單後過期的授權不再列出；回應缺少 `expiresAt` 時才顯示「授權有效，若 App 連續 30 天未換發憑證，授權將自動失效。」。同名的 App 有多筆授權時，另外顯示「用戶端 {client id 前 8 碼}…」，仍無法區分時再加上授權識別碼。每筆可以「撤銷」並「確認撤銷」。
- 說明「這裡只列出你本人的授權，家人看不到，也無法替你撤銷。」。

### 授權頁（`/oauth/authorize`）

- 標題「授權 AI 應用程式」，顯示「以下應用程式要求連線到你的鮮日子：」與 App 名稱，並提醒「名稱由應用程式自行提供，鮮日子無法驗證。請確認是你剛才操作的 App。」。
- 「它可以」：查看庫存、即將到期的食材與採買清單；新增、消耗與修改庫存食材；新增採買項目、勾選已買。「它不能」：永久刪除食材或採買項目；管理成員、邀請或家庭設定；存取你沒有選擇的其他家庭。
- 選擇家庭，一次授權只能存取一個家庭，依家庭數分成三種畫面：
  - 沒有家庭：標題改為「還沒有可以授權的家庭」，說明「「{App 名稱}」需要存取一個家庭的庫存與採買清單。請先建立家庭，或接受家人的邀請。」。可以「在新分頁開啟家庭頁」，回到這個分頁時自動重新檢查，也可以按「重新檢查」；不想授權時按「拒絕並回到 App」。沒有「允許授權」按鈕。
  - 一個家庭：自動選定，顯示「授權的家庭」與該家庭（名稱、「你是擁有者／成員」與「一次授權只能存取一個家庭」），沒有選項按鈕。
  - 多個家庭：顯示「要授權哪個家庭？」與「一次授權只能存取一個家庭。」，用單選按鈕選擇；同名的家庭另外顯示家庭 ID。沒有選擇就按「允許授權」時提示「請先選擇要授權的家庭。」。
- 按鈕：「允許授權」與「拒絕」；說明「若 App 連續 30 天未換發憑證，授權會自動失效。可隨時到「家庭」頁的「已授權的 AI 應用程式」撤銷。」；顯示「目前登入：…」與「切換帳號」。未登入時在同一頁顯示「登入以授權 AI 應用程式」與 Google 登入按鈕，登入後繼續同一個授權要求。
- 參數無效、App 未註冊或返回網址不符時，顯示「無法處理這個授權要求」，不提供允許按鈕也不跳轉。授權頁被嵌在其他網站的框架中時拒絕顯示。第一階段或離線時顯示對應的說明。
- 送出後登入帳號已變更時，要求重新確認帳號與家庭。

## 規則與邊界情況

### `/mcp` 與工具

- `/mcp`（Streamable HTTP，無狀態模式），只接受 `Authorization: Bearer`，不看工作階段 Cookie。請求本文上限 4 MiB。
- Token 無效、已撤銷、已過期、使用者已不是該家庭成員，或 OAuth Token 綁定的 resource 與本站 `/mcp` 不同時，回 `401` 與 `WWW-Authenticate: Bearer realm="FreshDays MCP", resource_metadata="{origin}/.well-known/oauth-protected-resource"`。
- 家庭一律取自認證結果，Agent 無法指定其他家庭。每次工具呼叫都在交易中重新確認成員資格。
- 工具（共 10 個）：

| 工具 | 說明 |
| --- | --- |
| `list_inventory` | 依 `storageLocation`、`category`（不分大小寫）、`query`（名稱關鍵字，不分大小寫）篩選；預設不含已用完，`includeConsumed` 可包含。回傳 `{ count, items }`。 |
| `list_expiring_items` | `days` 0–365，預設 3；回傳 `{ count, items, today, days }`，每項多 `expiryStatus`（`expired`／`today`／`upcoming`）與 `daysUntilExpiry`，以台北日期計算。 |
| `add_inventory_item` | 名稱必填，先去前後空白再套用庫存的欄位驗證（REST API 不會替名稱去空白）；省略時數量 1、單位「份」、`fridge`、`other`。 |
| `consume_inventory_item` | 省略 `quantity` 時整項標成已用完；有 `quantity` 時扣減，扣到 0 以下即標成已用完（以十進位精確計算）。`expectedVersion` 可選。已用完的食材不能再用掉。 |
| `update_inventory_item` | `version` 必填；只改有提供的欄位（有提供名稱時同樣先去前後空白再驗證）；`expiresAt` 傳空字串可清除。 |
| `list_shopping_items` | 回傳 `{ count, items }`。 |
| `add_shopping_item` | 新增未買的項目，名稱去前後空白後 1–100 個 UTF-16 字元，不可含 `\u0000`。 |
| `toggle_shopping_item` | `completed` 省略時切換；`expectedVersion` 可選。 |
| `suggest_inventory_defaults` | `names` 1–50 個、`baseDate` 可選；回傳 `{ count, suggestions }`，規則同 [inventory.md](inventory.md)。 |
| `convert_shopping_to_inventory` | 1–50 項；`shoppingItemVersion` 可選；省略 `location`、`category`、`expiresAt` 時套用建議（到期日只在最後儲存區等於建議儲存區時套用），`expiresAt` 明確傳 `null` 表示不設到期日；省略品名沿用採買項目名稱；有提供時先以原始字串檢查（不可全是空白、最多 100 個 UTF-16 字元，前後空白也計入長度），通過後才去前後空白。全部成功才寫入，並刪除對應的採買項目。 |

- 規則錯誤（版本衝突、找不到、欄位不合法、成員資格失效）以 MCP 工具錯誤回報中文說明。
- MCP 寫入後的單筆食材 JSON 超過 1,000,000 位元組時拒絕並回滾，讓網站之後仍能把整筆送回 REST API。
- 沒有永久刪除食材或採買項目、成員管理、邀請、刪除家庭、LINE 綁定等工具。

### 個人 MCP Token

- 格式以 `fd_mcp_` 開頭，畫面保留前 11 個字元作為前綴；資料庫只存 SHA-256 雜湊，明碼只出現在建立的回應中。
- 綁定「建立者 × 目前家庭」，每位成員在每個家庭最多 10 把未撤銷的 Token。名稱去空白後 1–50 個 UTF-16 字元、不可含 `\u0000`。
- 每次使用更新最後使用時間。成員退出、被移除、刪除帳號或家庭被刪除時，Token 一併刪除。

### OAuth 2.0

- 授權碼 5 分鐘、只能用一次；Access Token 1 小時；Refresh Token 30 天，每次換發都輪替。唯一的 scope 是 `mcp`，可以做的事即授權頁「它可以」列出的三項。只支援 PKCE `S256`，`code_challenge` 與 `code_verifier` 為 43–128 個字元，且只能用英數字與 `-`、`.`、`_`、`~`。
- 換取 Token 時，授權碼一經取出就標記為已使用：用戶端、`redirect_uri` 或 `code_verifier` 與授權時不符而回 `invalid_grant` 時，這個授權碼也不能再用，要重新授權。
- 重放已用過的授權碼，或使用已輪替或已撤銷的 Refresh Token，會撤銷整個授權（grant）的所有 Token。
- `resource` 可省略；提供時必須是本站的 `/mcp`（可有結尾斜線）。授權時記錄的 resource 與本次請求不同時拒絕（`invalid_target`），不簽發也不輪替。
- 動態註冊：全站每小時最多 200 個新用戶端（超過 `429`）；`redirect_uris` 1–10 個，每個是 1–2,000 個可列印 ASCII 字元（不可有空白、控制字元或 `#`，所以不能有 fragment），必須是絕對網址：https，或 loopback（`127.0.0.1`、`localhost`、`[::1]`）的 http，不可有帳密或 `code`／`error`／`state` 參數。埠號只受網址格式限制（超過 65535 無法解析），所以 http loopback 網址帶埠號 `0`（例如 `http://localhost:0/cb`）也能註冊成功，但授權時一律被拒絕（見下一條）。`client_name` 先去前後空白，再要求 1–100 個 UTF-16 字元且不含控制字元（前後空白不計入長度，全是空白時拒絕）；省略或傳 `null` 時才使用預設名稱「MCP Client」。`token_endpoint_auth_method` 為 `none`（預設）或 `client_secret_post`；`grant_types` 只能包含 `authorization_code`、`refresh_token`；`response_types` 可省略或傳 `null`，非 `null` 時必須是 `["code"]`。
- 授權時的 `redirect_uri` 比對：原則上必須與註冊的網址完全相同；唯一例外是註冊的網址寫成 `http://127.0.0.1`、`http://localhost` 或 `http://[::1]`（小寫、可帶埠號，其後只能接 `/` 或 `?` 開頭的路徑）時，請求可以改用任何 1–65535 的埠號，主機與其後的路徑、查詢必須相同。https 網址一律完全比對（例如註冊 `https://localhost:0/cb` 時，請求同一字串可以通過）。http loopback 網址的埠號 0 一律拒絕：不論大小寫或主機寫法（例如 `HTTP://LOCALHOST:0/cb`、`http://127.1:0/cb`），即使與註冊的網址完全相同也不行。
- 所有代碼、Token 與 client secret 只存雜湊。
- 每日清理：啟動 5 分鐘後先跑一次，之後每天一次。整個授權已無可用憑證且結束滿 30 天時整組刪除；個人 Token 撤銷滿 30 天刪除；註冊滿 30 天且沒有任何憑證的用戶端刪除。分批執行（每批 50、單次最多 1,000；用戶端每批 5、單次最多 200，批次間隔 1 秒）。只在第二階段執行，設定 `CredentialCleanup__Enabled=false` 可停用，不受 `DisableWorker` 影響。

## API 與權限

| 方法與路徑 | 權限 | 說明 |
| --- | --- | --- |
| `/mcp` | Bearer（個人 Token 或 OAuth Access Token） | MCP Streamable HTTP。 |
| `GET /api/households/{householdId}/mcp-tokens` | 成員（登入） | 自己在此家庭的未撤銷 Token：`[{ id, name, tokenPrefix, createdAt, lastUsedAt }]`。 |
| `POST /api/households/{householdId}/mcp-tokens` | 成員（登入） | 請求 `{ "name" }`（上限 4 KiB）；名稱不合法 `400 { "error": "invalid_name" }`；已達上限 `409 { "error": "token_limit_reached" }`；成功 `201` 與 `{ id, name, tokenPrefix, createdAt, lastUsedAt, token, mcpEndpoint: "/mcp" }`。 |
| `DELETE /api/households/{householdId}/mcp-tokens/{tokenId}` | 成員（登入） | 撤銷自己的 Token，`204`；找不到或已撤銷 `404`。 |
| `GET /.well-known/oauth-protected-resource`（也接受 `/mcp` 結尾） | 公開 | `{ resource, authorization_servers, scopes_supported: ["mcp"], bearer_methods_supported: ["header"] }`。 |
| `GET /.well-known/oauth-authorization-server` | 公開 | 授權伺服器 metadata（authorize、token、register、revoke 端點等）。 |
| `POST /oauth/register` | 公開 | JSON，上限 16 KiB；成功 `201` 與 `{ client_id, client_id_issued_at, client_name, redirect_uris, token_endpoint_auth_method, grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }`，`client_secret_post` 另有 `client_secret` 與 `client_secret_expires_at: 0`（不會過期；secret 只在這次回應出現）。錯誤以 `{ error, error_description }` 回應：返回網址不合法 `invalid_redirect_uri`，其他欄位不合法 `invalid_client_metadata`（`400`），超過註冊頻率 `429 temporarily_unavailable`。 |
| `POST /oauth/token` | 用戶端 | `application/x-www-form-urlencoded`，上限 16 KiB；`grant_type` 為 `authorization_code` 或 `refresh_token`；成功回 `{ access_token, token_type: "Bearer", expires_in: 3600, refresh_token, scope }`。會讀取的參數（`grant_type`、`client_id`、`client_secret`、`scope`、`resource`，以及授權碼流程的 `code`、`code_verifier`、`redirect_uri` 或換發流程的 `refresh_token`）重複出現時回 `invalid_request`；流程不會讀取的參數（例如換發流程裡的 `code`）重複不檢查。 |
| `POST /oauth/revoke` | 用戶端 | `application/x-www-form-urlencoded`，上限 16 KiB，`token` 必填。只有 Token 所屬的用戶端才能撤銷：機密用戶端（`client_secret_post`）的 Token 要帶該用戶端的 `client_id` 與正確的 `client_secret`；公開用戶端的 Token 可以帶自己的 `client_id` 或完全不帶用戶端資訊。撤銷成功時撤銷 Token 所屬的整個授權。提供的用戶端憑證錯誤（不存在的 `client_id`、secret 不符、公開用戶端卻帶了 secret、只帶 secret 沒帶 `client_id`）回 `401 invalid_client`；不認得的 Token、別的用戶端的 Token，或沒帶用戶端憑證的機密用戶端 Token，都回 `200` 但不撤銷任何東西。 |
| `GET /api/oauth/authorize/context` | 授權頁 | 先驗證 OAuth 參數（錯誤 `400`，可跳轉時附 `redirectTo`），再檢查登入（`401`）；回 `{ userId, clientId, clientName, redirectUri, scopes, households, state }`。 |
| `POST /api/oauth/authorize/decision` | 登入者 | JSON 物件，上限 16 KiB：`{ expectedUserId, approved, householdId, clientId, redirectUri, state, codeChallenge, codeChallengeMethod, scope, resource }`，其中 OAuth 參數與授權頁相同，會重新驗證（錯誤 `400`）；鍵不分大小寫也不可重複；`expectedUserId` 必須是 GUID；`approved` 只有為 `true` 才是允許，省略視為拒絕；登入帳號與 `expectedUserId` 不同 `409 account_changed`；拒絕回 `{ redirectTo }`（`error=access_denied`）；允許時缺少 `householdId` 回 `400 invalid_request`，提供的家庭不是自己所屬的家庭回 `403`；允許成功回 `{ redirectTo }`（含 `code` 與 `state`）。 |
| `GET /api/households/{householdId}/oauth-grants` | 成員（登入） | 自己在此家庭仍可換發的授權：`[{ grantId, clientId, clientName, scopes, createdAt, lastUsedAt, expiresAt }]`。 |
| `DELETE /api/households/{householdId}/oauth-grants/{grantId}` | 成員（登入） | 撤銷，`204`；找不到 `404`。 |

- `…/mcp-tokens` 與 `…/oauth-grants` 需要登入工作階段（未登入 `401`），非該家庭成員或不存在的家庭回 `403`；路徑中的 id 不是 GUID 時不符合路由，回 `404`。
- 以上端點只在第二階段提供。管理員可以從後台撤銷任何人的 Token 或授權，見 [admin.md](admin.md)。
- 正式環境的 Caddy 會把 `/mcp`、`/mcp/*`、`/.well-known/oauth-protected-resource`、`/.well-known/oauth-protected-resource/*`、`/.well-known/oauth-authorization-server` 與 `/oauth/register|token|revoke` 轉給後端（`/mcp`、`/mcp/*` 不壓縮、立即串流）；其他 `/.well-known/*`（包括未列出的 OAuth 探索路徑，例如 `/.well-known/oauth-authorization-server/mcp`）回 `404`。`/oauth/authorize` 由前端處理（見 [app-shell.md](app-shell.md)）。

## 已知限制

- 授權頁「它不能：永久刪除食材或採買項目」與 `convert_shopping_to_inventory` 轉入後會刪除採買項目的行為並存；要改文案還是改行為尚待產品決定。
- 權限只有一種（`mcp`），不能只授權唯讀。
- OAuth 子表的 `client_id` 沒有索引，清理用戶端時成本較高，是否加索引待評估（[#76](https://github.com/IvanYangDevHub/fridge-management-app/issues/76)）。
- 授權頁顯示的 App 名稱由 App 自己提供，無法驗證。

## 相關 Issue 和 PR

- Issue：[#24](https://github.com/IvanYangDevHub/fridge-management-app/issues/24)、[#43](https://github.com/IvanYangDevHub/fridge-management-app/issues/43)、[#44](https://github.com/IvanYangDevHub/fridge-management-app/issues/44)、[#45](https://github.com/IvanYangDevHub/fridge-management-app/issues/45)、[#48](https://github.com/IvanYangDevHub/fridge-management-app/issues/48)、[#49](https://github.com/IvanYangDevHub/fridge-management-app/issues/49)、[#50](https://github.com/IvanYangDevHub/fridge-management-app/issues/50)、[#56](https://github.com/IvanYangDevHub/fridge-management-app/issues/56)、[#57](https://github.com/IvanYangDevHub/fridge-management-app/issues/57)、[#58](https://github.com/IvanYangDevHub/fridge-management-app/issues/58)、[#76](https://github.com/IvanYangDevHub/fridge-management-app/issues/76)、[#80](https://github.com/IvanYangDevHub/fridge-management-app/issues/80)
- PR：[#46](https://github.com/IvanYangDevHub/fridge-management-app/pull/46)、[#47](https://github.com/IvanYangDevHub/fridge-management-app/pull/47)、[#51](https://github.com/IvanYangDevHub/fridge-management-app/pull/51)、[#52](https://github.com/IvanYangDevHub/fridge-management-app/pull/52)、[#60](https://github.com/IvanYangDevHub/fridge-management-app/pull/60)、[#74](https://github.com/IvanYangDevHub/fridge-management-app/pull/74)、[#75](https://github.com/IvanYangDevHub/fridge-management-app/pull/75)、[#82](https://github.com/IvanYangDevHub/fridge-management-app/pull/82)

## 最後更新日期

2027-01-02
