# 家庭、成員與邀請

## 目的

一位使用者可以建立或加入多個家庭，每個家庭有自己的庫存與採買清單，資料互相隔離。家庭以「擁有者／成員」兩種角色管理，擁有者以指定 Email 邀請家人加入。本文件涵蓋「家庭」頁（`/household`）的家庭與成員區塊，以及邀請連結的接受流程。登入與帳號見 [auth.md](auth.md)，LINE 綁定見 [line.md](line.md)，MCP 見 [mcp.md](mcp.md)。

## 使用者看到的行為

### 目前家庭

- 「家庭」頁標題下顯示「成員、邀請與通知設定」。手機版頂部的家庭名稱晶片在任何頁面都可以點回家庭頁；桌機版（寬度 ≥960px）不顯示頂部列，側邊欄下方的家庭名稱是純文字、不能點，要從「家庭」導覽進入。
- 有多個家庭時，可以用家庭選單切換，選項顯示「家庭名稱（擁有者）」或「家庭名稱（成員）」。切換後庫存、採買與推薦都改成該家庭的內容。
- 擁有者看到「編輯家庭名稱」，成員看到「成員」標籤。
- 「建立新家庭」展開建立表單；還沒有任何家庭時顯示「建立一個家庭，或請家人傳邀請連結給你。」與建立表單。
- 未儲存的內容（編輯中的家庭名稱、角色標籤或個人資料、正在輸入的新家庭名稱、邀請 Email、MCP Token 名稱）在下一步會被丟掉時，先詢問「有尚未儲存的變更，要放棄嗎？」。會詢問的情況包括：切換家庭、離開家庭頁到其他分頁、建立新家庭、開啟另一個編輯器、重新讀取家庭清單或重新驗證權限，以及按版本更新、登出、刪除帳號、接受邀請或認領舊家庭。選擇取消時不執行該步驟、內容全部保留，焦點回到最後編輯、且會被丟掉的欄位；該欄位已停用時改到下一個，都不行時移到該區塊的標題。
- 前端無法確認自己在該家庭的權限時，顯示「無法確認你在這個家庭的權限，管理功能已暫停。」與「重新驗證權限」。

### 成員

- 所有成員都看得到成員清單：大頭貼、顯示名稱、Email，以及「你」「擁有者」與角色標籤（例如「爸爸」）。
- 每位成員可以設定自己在這個家庭的「我的角色標籤」（只顯示在這個家庭，不影響管理權限），可以清空。
- 擁有者在每位一般成員旁看到「移除成員」與「轉移擁有權」，都要再按一次確認：「要移除 Email 的家庭存取權嗎？」、「要將擁有權轉移給 Email 嗎？轉移後你將成為一般成員。」
- 擁有者看到「刪除家庭」，確認文字說明會移除線上家庭資料及所有成員的存取權，資料在受管資料庫的備份保留期內仍可能留在備份中。
- 成員看到「退出家庭」，確認文字說明退出後失去存取權，已新增的食材與採買項目會保留。擁有者沒有「退出家庭」，必須先轉移擁有權。

### 邀請家人（只有擁有者看得到）

- 先按「管理家庭邀請」載入待處理的邀請；載入成功後才出現建立邀請的表單與待處理清單，按鈕改為「重新載入待處理邀請」。
- 輸入「受邀者的 Google Email」後按「建立邀請」，畫面顯示邀請連結 `https://{網站}/#invite={邀請碼}`，可以「複製」（顯示「已複製」）；瀏覽器支援分享時另有「分享」。
- 下方列出待處理的邀請與到期時間，每筆可「撤銷邀請」。沒有時顯示「目前沒有待處理的邀請。」。
- 邀請碼只在建立當下顯示一次；之後的清單只顯示 Email 與到期時間。

### 接受邀請

- 受邀者開啟邀請連結時，未登入首頁改成邀請模式：標題「家人邀請你一起管理冰箱」，步驟為「用受邀的 Google 帳號登入 → 按「接受家庭邀請」→ 和家人共用冰箱庫存與採買清單」（見 [auth.md](auth.md)）。
- 登入後畫面出現「收到家庭邀請」卡片與「接受家庭邀請」按鈕。成功後切到該家庭並顯示「已加入{家庭名稱}。」；失敗時顯示「無法接受家庭邀請，請確認連結與登入的 Google 帳號。」。

## 規則與邊界情況

- 角色只有 `owner`（擁有者）與 `member`（成員）。資料庫的唯一索引保證每個家庭最多一位擁有者；建立家庭的人成為擁有者，接受邀請的人成為成員，轉移擁有權時兩人角色互換。例外：資料庫初始化時建立的舊家庭（第一階段配對碼模式使用的家庭）在認領前沒有任何成員，也沒有擁有者，認領成功後認領者才成為擁有者（見 [auth.md](auth.md)）。
- 家庭名稱：去前後空白後 1–100 個 Unicode 碼點，不可含 `\u0000`（前端也不接受換行）。
- 角色標籤：去前後空白後最多 20 個碼點，不可含 `\u0000`（前端也不接受換行），空白或 `null` 視為清除。
- 家庭清單依家庭名稱排序；成員清單擁有者排第一，其餘依 Email 排序。
- 成員可以退出；擁有者退出會被拒絕（`409`），要先轉移擁有權或刪除家庭。擁有者不能移除或轉移給自己（`409`）。被移除、退出或家庭被刪除後，該成員立即失去存取權，其 LINE 綁定、待使用的 LINE 綁定指令、MCP Token 與 OAuth 授權一併刪除。
- 刪除家庭會刪除該家庭的庫存、採買、成員關係、邀請、LINE 綁定、MCP Token 與 OAuth 授權，需要 `confirm=true`。
- 邀請：
  - Email 去空白並轉小寫，最長 254 字元，必須是有效的 Email 格式。
  - 七天內有效、只能使用一次、可以撤銷。同一 Email 可以有多筆待處理邀請。
  - 只有登入帳號的 Google Email 與邀請相同，且該 Email 是 Gmail 或 Google Workspace 帳號（Google 權威的 Email）時才能使用。
  - 邀請碼是 43 個字元的隨機字串，資料庫只存雜湊。
  - 轉發給別人、已過期、已撤銷、已使用的邀請都會失敗，不會授予存取權。
- 家庭資料的每次讀寫都在交易中即時檢查成員資格，非成員（包括不存在的家庭）一律 `403`。

## API 與權限

全部只在第二階段提供，需要登入工作階段 Cookie（未登入 `401`）。通過登入檢查、進入端點處理的回應帶 `Cache-Control: no-store`；未登入在授權階段就被擋下的 `401` 不保證有這個標頭。

| 方法與路徑 | 權限 | 說明 |
| --- | --- | --- |
| `GET /api/households` | 登入者 | 列出自己所屬的家庭：`[{ id, name, role }]`。 |
| `POST /api/households` | 登入者 | 請求 `{ "name" }`（上限 4 KiB）；不合法 `400`；成功 `201` 與 `{ id, name, role: "owner" }`。 |
| `PUT /api/households/{householdId}` | 擁有者 | 改名，請求 `{ "name" }`（上限 4 KiB）；成員或非成員 `403`，不合法 `400`；成功 `200` 與 `{ id, name, role }`。 |
| `DELETE /api/households/{householdId}?confirm=true` | 擁有者 | 非擁有者 `403`；缺少 `confirm=true` `400`；成功 `204`。 |
| `GET /api/households/{householdId}/members` | 成員 | `[{ userId, email, role, displayName, avatarId, roleLabel }]`。 |
| `PUT /api/households/{householdId}/members/me` | 成員 | 請求 `{ "roleLabel": string \| null }`（上限 4 KiB）；不合法 `400`；成功 `200` 與自己的成員資料（同上欄位）。 |
| `DELETE /api/households/{householdId}/members/me` | 成員 | 退出家庭，`204`；擁有者 `409`。 |
| `DELETE /api/households/{householdId}/members/{userId}` | 擁有者 | 移除成員，`204`；非擁有者 `403`；移除自己 `409`；對象不是一般成員 `404`。 |
| `POST /api/households/{householdId}/members/{userId}/transfer` | 擁有者 | 轉移擁有權，`204`；非擁有者 `403`；轉給自己 `409`；對象不是成員 `404`。 |
| `GET /api/households/{householdId}/invitations` | 擁有者 | 待處理邀請：`[{ id, email, expiresAt }]`，依到期時間排序。 |
| `POST /api/households/{householdId}/invitations` | 擁有者 | 請求 `{ "email" }`（上限 4 KiB）；不合法 `400`；成功 `201` 與 `{ id, email, expiresAt, token }`。 |
| `DELETE /api/households/{householdId}/invitations/{invitationId}` | 擁有者 | 撤銷，`204`；找不到、已過期、已使用或已撤銷 `404`。 |
| `POST /api/households/invitations/redeem` | 登入者 | 請求 `{ "token" }`（上限 4 KiB）；缺少 `token` 或長度不是 43 個字元 `400`；無法使用 `404`；成功 `201` 與 `{ id, name, role: "member" }`。 |

- 路徑中的 `householdId`、`userId`、`invitationId` 不是 GUID 時不符合路由，回 `404`。
- 成員管理端點的非成員與不存在的家庭都回 `403`。三個邀請管理端點（`GET`／`POST`／`DELETE …/invitations`）只有擁有者能用，一般成員、非成員與不存在的家庭都回 `403`。
- 管理員可以從後台撤銷邀請，見 [admin.md](admin.md)。

## 已知限制

- 已經是該家庭成員的人接受邀請時一律得到 `404`，前端只顯示一般的失敗訊息（「無法接受家庭邀請，請確認連結與登入的 Google 帳號。」），不會說明原因：
  - 再用自己已經兌換過的邀請碼：這張邀請已標成已使用，查詢階段就被排除。
  - 用另一張仍有效、尚未使用的邀請（建立邀請時不檢查對方是否已是成員）：因為已經是成員而放棄加入，整筆交易回滾，這張邀請維持未使用，仍留在待處理清單，直到過期或被撤銷。
- 擁有者帳號失聯時沒有自助轉移，須依 [docs/phase-two-release.md](../phase-two-release.md) 的人工程序處理。
- 刪除的家庭資料在受管資料庫的備份保留期內仍可能留在備份中。
- 邀請不會寄信；擁有者要自己把連結傳給家人。
- 每個家庭只有一座冰箱（一份庫存）。
- 成員清單回應沒有 Issue #64 提到的 `isCurrentUser`；前端用工作階段的 `userId` 比對出「你」。

## 相關 Issue 和 PR

- Issue：[#6](https://github.com/IvanYangDevHub/fridge-management-app/issues/6)、[#11](https://github.com/IvanYangDevHub/fridge-management-app/issues/11)、[#12](https://github.com/IvanYangDevHub/fridge-management-app/issues/12)、[#13](https://github.com/IvanYangDevHub/fridge-management-app/issues/13)、[#17](https://github.com/IvanYangDevHub/fridge-management-app/issues/17)、[#35](https://github.com/IvanYangDevHub/fridge-management-app/issues/35)、[#39](https://github.com/IvanYangDevHub/fridge-management-app/issues/39)、[#57](https://github.com/IvanYangDevHub/fridge-management-app/issues/57)、[#64](https://github.com/IvanYangDevHub/fridge-management-app/issues/64)、[#65](https://github.com/IvanYangDevHub/fridge-management-app/issues/65)
- PR：[#20](https://github.com/IvanYangDevHub/fridge-management-app/pull/20)、[#36](https://github.com/IvanYangDevHub/fridge-management-app/pull/36)、[#40](https://github.com/IvanYangDevHub/fridge-management-app/pull/40)、[#66](https://github.com/IvanYangDevHub/fridge-management-app/pull/66)、[#67](https://github.com/IvanYangDevHub/fridge-management-app/pull/67)、[#68](https://github.com/IvanYangDevHub/fridge-management-app/pull/68)、[#75](https://github.com/IvanYangDevHub/fridge-management-app/pull/75)

## 最後更新日期

2027-01-02
