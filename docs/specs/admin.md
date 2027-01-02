# 系統管理後台

## 目的

給營運者使用的輕量後台：查看全站彙總指標、查詢使用者與家庭的中繼資料，並執行少數低風險的支援操作（強制登出、撤銷 Token／授權／邀請）。隱私原則：只看數量與中繼資料，不提供任何家庭的食材或採買品項明細。

## 使用者看到的行為

### 入口與存取

- 管理員在「家庭」頁帳號區看到「你擁有系統管理權限」與「系統管理」連結；一般使用者看不到，也不會下載後台程式（後台程式另外打包、動態載入，且不放進 Service Worker 預快取）。
- 進入 `/admin` 時先顯示「正在確認管理員身分…」，再依情況顯示：
  - 未登入：「需要管理員登入」，按鈕「前往登入」與「重新檢查登入狀態」。
  - 登入過期：「登入已過期」與「重新登入」。
  - 不是管理員：「沒有系統管理權限」，說明「目前登入的帳號 {Email} 不在管理員名單中」，按鈕「返回鮮日子」。
  - 第一階段：「此環境未啟用帳號登入」。
  - 離線：「系統管理需要網路連線」，恢復連線後自動重新檢查。
  - 連線錯誤：「無法確認管理員身分」與「重試」。
  - 另一個分頁已切換帳號：「登入帳號已變更」，要求重新載入。
  - 後台程式下載失敗：「無法載入系統管理」與「重新載入」。
- 進入後台後才斷線：已載入的資料保留在畫面上，頁面上方顯示「目前離線」與「畫面顯示離線前載入的資料，可能不是最新；撤銷等支援動作已暫停，恢復連線後會自動重新整理。」（還沒載入資料時改為「目前無法載入資料（離線）」）；「重新整理」與趨勢的天數切換停用，詳情裡的支援動作暫停（「離線中，支援動作暫停。」，確認視窗顯示「目前離線：恢復連線後才能執行。」）。恢復連線後自動重新整理：沒有開啟詳情時重新讀取目前頁面，並提示「已恢復連線，資料已重新整理」或「已恢復連線，但資料未能重新整理」；開啟詳情時重新讀取詳情。例外：目前頁面的查詢被伺服器以 `400` 拒絕時（見下一條），恢復連線後不重新讀取也不提示。
- 讀取頁面失敗時，頁面標題下方顯示錯誤橫幅：
  - 伺服器回 `400`（搜尋字詞或頁碼不合法，例如手動改網址）：「查詢條件無法使用」與「搜尋字詞或頁碼不符合伺服器接受的格式。請重設搜尋與分頁後再查詢，系統不會自動重送相同條件。」。同一個網址不會再送出：「重新整理」停用，恢復連線也不重試；只能按「重設搜尋與分頁」（離線時停用），清除搜尋字並回到第 1 頁（數據總覽則是把趨勢天數改回 14 天；條件已是預設值時重新讀取一次），焦點移到搜尋框（沒有搜尋框時移到頁面標題）。換到其他網址（例如改搜尋字或換頁）也會正常讀取。
  - 其他錯誤：「無法載入{頁面名稱}」與「伺服器暫時沒有回應，請稍後再試。已載入的資料尚未更新。」，可以「重試」（離線時停用）。
- 後台是桌機優先的中性工作台，側欄有四個區：數據總覽（`/admin`）、使用者（`/admin/users`）、家庭（`/admin/households`）、稽核紀錄（`/admin/audit-logs`），並有返回鮮日子的連結。

### 數據總覽

- KPI 卡：總使用者（近 7 日、近 30 日新增）、總家庭（近 7 日、近 30 日新增）、近 7 日活躍家庭（近 30 日與佔全部比例）、有效庫存（即期 3 天內、過期的數量與比例）、待買採買、LINE 綁定家庭、MCP 啟用家庭、MCP 近 7 日活躍。
- 說明文字：統計區間依台北時間日曆日計算且含今天；活躍家庭＝區間內有新增或更新庫存、採買項目；即期＝到期日在今天至 3 天後，過期＝到期日早於今天。
- 「每日趨勢」圖：新增使用者、新增家庭、活躍家庭，可切換 14 天或 30 天（離線時停用），可用左右方向鍵逐日檢視或切換成表格。資料不足時顯示「趨勢資料累積中」或「資料仍在累積」的說明。
- 「近期稽核紀錄」最近 10 筆。

### 使用者、家庭與稽核紀錄

- 使用者清單可以搜尋 Email 或顯示名稱；家庭清單可以搜尋家庭名稱；每頁 20 筆，搜尋字與頁碼會放在網址上。清單依建立時間新到舊，後台上線前建立（沒有時間紀錄）的資料排在最後，標示「上線前」；沒有活動紀錄時，桌機表格的「最後活躍」欄顯示「—」（畫面上的「—」對螢幕閱讀器隱藏，改朗讀「尚無活動紀錄」），手機卡片直接顯示「最後活躍 尚無活動紀錄」；表格下方的說明寫「—／尚無活動紀錄：上線後尚未偵測到登入或操作。」。
- 點一列打開右側詳情：
  - 使用者：基本資料、所屬家庭與角色、登入 Session 數量與到期時間、有效的 MCP Token 與 OAuth 授權。可以「強制登出全部 Session」，以及撤銷 Token 或授權。
  - 家庭：基本資料、庫存與採買彙總（有效、即期、已過期、已消耗；待買、已購）、LINE 綁定狀態、成員、待處理邀請、有效的 MCP Token 與 OAuth 授權。可以撤銷邀請、Token 或授權。畫面註明「僅顯示數量；系統管理不提供食材或採買品項明細。」。
- 每個操作都要確認，並提醒「實際執行異動時會寫入稽核紀錄。」。先前已撤銷時顯示「此…先前已撤銷」；目標沒有可登出的 Session 時說明「沒有需要登出的裝置，未寫入稽核紀錄。」。連線中斷或伺服器錯誤而無法確認撤銷結果時，顯示「連線中斷，無法確認撤銷結果」或「伺服器發生錯誤，無法確認撤銷結果」與「撤銷可能已完成，也可能沒有。請先重新整理狀態，再依最新清單決定是否需要再次撤銷。」，不會自動重送；按「重新整理狀態」後只描述重新讀到的目前狀態（例如「狀態已重新整理：此帳號目前仍有活躍 Session」），不斷定先前的撤銷是否成功。
- 稽核紀錄頁依時間新到舊列出所有管理員操作（時間、操作者、動作、目標、摘要），每頁 20 筆；操作者帳號已刪除時標示「帳號已刪除」。

## 規則與邊界情況

- 管理員名單來自環境變數 `ADMIN_EMAILS`：逗號分隔、忽略空白、不分大小寫，與使用者目前的 Email 比對；未設定或空值時沒有管理員。
- 所有 `/api/admin/*` 路徑（包括不存在的路徑與任何 HTTP 方法）先檢查登入（`401`）再檢查管理員（`403`），之後才檢查參數；因此格式錯誤只會回報給管理員。
- 日期以台北時間（UTC+8）切日。
- 活躍家庭＝期間內有庫存或採買項目被新增或更新的家庭；刪除也會更新家庭的最後活動時間，但趨勢只計新增與更新的項目。
- 使用者的最後活動時間取登入活動、有效 MCP Token 與有效 OAuth 授權最後使用時間中最晚的一個。
- MCP 啟用家庭＝有未撤銷的個人 Token 或仍可換發的 OAuth 授權；MCP 近 7 日活躍＝近 7 日有 Token 或授權使用紀錄。
- 支援操作與稽核紀錄在同一個交易內；只有實際改變資料時才寫入稽核紀錄，重複或同時送出的第二次不會多寫一筆。
- 稽核摘要會寫入：目標使用者的 Email、家庭名稱、撤銷的工作階段數量、MCP Token 的自訂名稱、OAuth 用戶端名稱、受邀者 Email。不寫食材、採買內容、Token 明碼或雜湊、LINE 使用者 ID。
- 查詢端點不回傳任何庫存或採買品項名稱、Token 明碼或雜湊、LINE 使用者 ID。
- 管理員刪除自己的帳號後，稽核紀錄保留其 Email，`actorUserId` 變成 `null`。

## API 與權限

都需要第二階段的登入工作階段，且登入者在管理員名單中。通過登入檢查後的回應（包括非管理員的 `403`）帶 `Cache-Control: no-store`；未登入在授權階段就被擋下的 `401` 不保證有這個標頭。

| 方法與路徑 | 說明 |
| --- | --- |
| `GET /api/admin/overview?days=14\|30` | `days` 預設 14，其他值 `400`。回 `{ days, kpis, series, recentAuditLogs }`；`kpis` 含 `totalUsers`、`newUsers7d`、`newUsers30d`、`totalHouseholds`、`newHouseholds7d`、`newHouseholds30d`、`activeHouseholds7d`、`activeHouseholds30d`、`activeInventoryCount`、`expiringSoonInventoryCount`、`expiredInventoryCount`、`pendingShoppingCount`、`lineBoundHouseholdsCount`、`mcpEnabledHouseholdsCount`、`mcpActiveHouseholds7d`；`series` 每天一筆 `{ date, newUsers, newHouseholds, activeHouseholds }`。 |
| `GET /api/admin/users?q=&page=&pageSize=` | `page` 1–2,147,483,647（預設 1），`pageSize` 1–50（預設 20），兩者都只接受不帶正負號、前後不含空白的十進位整數，且只能出現一次，超出範圍 `400`；頁碼超過總頁數時回傳空的 `items`；`q` 去前後空白後搜尋（空字串等於不搜尋），只能出現一次、不可含 `\u0000`；不合法 `400`。回 `{ items, total, page, pageSize }`，每筆含 `id`、`email`、`displayName`、`avatarId`、`createdAt`、`lastActiveAt`、`householdCount`、`activeSessionCount`、`activeMcpTokenCount`、`activeOAuthGrantCount`。 |
| `GET /api/admin/users/{userId}` | 不存在或格式錯誤 `404`。含 `sessions`（`activeCount`、`nextExpiresAt`、`latestExpiresAt`）、`households`、`mcpTokens`、`oauthGrants`。 |
| `GET /api/admin/households?q=&page=&pageSize=` | 同上 `q`、`page`、`pageSize` 規則（不合法 `400`）。每筆含 `id`、`name`、`createdAt`、`lastActiveAt`、`memberCount`、`activeInventoryCount`、`expiringSoonCount`、`expiredCount`、`pendingShoppingCount`、`lineBound`、`pendingInvitationCount`。 |
| `GET /api/admin/households/{householdId}` | 含 `inventory`（`activeCount`、`expiringSoonCount`、`expiredCount`、`consumedCount`）、`shopping`（`pendingCount`、`completedCount`）、`line`（`isBound`、`boundAt`、`bindingCount`）、`members`、`pendingInvitations`、`mcpTokens`、`oauthGrants`。 |
| `GET /api/admin/audit-logs?page=&pageSize=` | 同上 `page`／`pageSize` 規則（不合法 `400`），沒有搜尋。依時間新到舊，每筆 `{ id, actorUserId, actorEmail, action, targetType, targetId, summary, createdAt }`。 |
| `POST /api/admin/users/{userId}/revoke-sessions` | 刪除該使用者所有工作階段，回 `{ revokedCount }`（只算仍有效的）；使用者不存在 `404`。 |
| `POST /api/admin/mcp-tokens/{tokenId}/revoke` | 回 `{ revoked: true, alreadyRevoked }`；不存在 `404`。 |
| `POST /api/admin/oauth-grants/{grantId}/revoke` | 撤銷該授權的所有 Access Token、Refresh Token 與未使用的授權碼；回 `{ revoked: true, alreadyRevoked }`；不存在 `404`。 |
| `POST /api/admin/invitations/{invitationId}/revoke` | 回 `{ revoked: true, alreadyRevoked }`；不存在 `404`；已被接受 `409`。 |

- `GET /api/auth/session` 的 `isAdmin` 告訴前端是否顯示入口；真正的授權一律由後端判斷。
- 稽核動作：`revoke_user_sessions`、`revoke_mcp_token`、`revoke_oauth_grant`、`revoke_invitation`。
- 詳情與支援操作路徑裡的 id 不是 GUID 時回 `404`（不是 `400`）。

## 已知限制

- 後台上線前建立的使用者、家庭與清單項目沒有回填時間紀錄：這些使用者與家庭不列入近期新增與「新增」趨勢；清單項目在上線前的新增與修改也不列入活躍家庭。上線後這些舊清單項目再被修改時，會記錄修改時間，計入修改當日的活躍家庭（建立時間仍是空的）。
- 活躍家庭的統計只看目前仍存在的庫存與採買項目的建立時間與最後更新時間，沒有完整的活動歷史：項目被刪除後，它過去的活動從趨勢消失；項目再次更新後，前一次更新的日期不再計入。因此過去日期的活躍家庭數可能事後變少。
- 只有四種支援操作；不能編輯或刪除使用者、家庭與清單內容。
- 管理員名單改變需要重新設定環境變數並重啟後端。
- 稽核紀錄不會被定期清理。

## 相關 Issue 和 PR

- Issue：[#69](https://github.com/IvanYangDevHub/fridge-management-app/issues/69)、[#70](https://github.com/IvanYangDevHub/fridge-management-app/issues/70)、[#71](https://github.com/IvanYangDevHub/fridge-management-app/issues/71)
- PR：[#72](https://github.com/IvanYangDevHub/fridge-management-app/pull/72)、[#73](https://github.com/IvanYangDevHub/fridge-management-app/pull/73)

## 最後更新日期

2027-01-02
