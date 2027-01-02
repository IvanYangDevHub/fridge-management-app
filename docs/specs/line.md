# LINE 到期提醒

## 目的

讓家人不用打開網站也知道哪些食材快過期：在 LINE 私訊鮮日子官方帳號查詢到期食材，並每天收到一則到期摘要。LINE Channel 與 Webhook 的設定步驟見 [LINE_WEBHOOK.md](../../LINE_WEBHOOK.md)。

## 使用者看到的行為

### 綁定（第二階段）

- 「家庭」頁的「LINE 到期提醒」區塊按「產生 LINE 綁定指令」，畫面顯示一段 `綁定 …` 指令、「複製」按鈕，以及「請在 10 分鐘內將這段指令私訊給鮮日子 LINE 官方帳號。」。產生失敗時顯示「無法產生 LINE 綁定指令，請再試一次。」。
- 在 LINE 私訊指令後收到「LINE 綁定完成。傳送「到期」可查詢，傳送「取消訂閱」可停止提醒。」；指令錯誤或過期時收到「綁定指令無效或已失效。請回鮮日子產生新的指令。」。
- 家庭頁不顯示目前是否已綁定。

### LINE 指令（第二階段）

| 傳送 | 回覆 |
| --- | --- |
| `綁定 {指令}` | 綁定完成或指令無效（見上）。 |
| `到期` | 已綁定：該家庭的到期摘要；沒有需處理的食材時「目前沒有三天內到期的食材。」。未綁定或已失去家庭存取：請重新綁定的說明。 |
| `取消訂閱` | 解除綁定，「已取消訂閱到期提醒。」。 |
| `訂閱` 或 `訂閱 …` | 請重新綁定的說明（舊指令不再使用）。 |
| `ping` | 「pong 🥬 鮮日子 LINE Webhook 已連線。」 |

- 加入好友（follow）時收到重新綁定的說明；封鎖（unfollow）時自動解除綁定。
- 重新綁定的說明文字為「請登入鮮日子，選擇家庭並重新綁定 LINE，才能查詢到期食材與接收提醒。」。

### 到期摘要

```text
【鮮日子｜2027-01-02 到期提醒】
需處理 N 項食材：
・品名：已過期
・品名：今天到期
・品名：2027-01-04 到期
請確認實際保存狀態。
```

- 列出未用完、到期日在台北今天＋3 天以內（含已過期）的食材，依到期日排序，最多列 15 項；更多時加一行「・其餘請查看冰箱清單」。
- 當天第一次檢查時若沒有需處理的食材，就不建立摘要、不發送。
- 第二階段：已建立但還沒確認送達的摘要（例如推送時連線失敗或逾時）會在之後的檢查以當初保存的內容、同一個重試鍵重送，即使食材已經處理完也一樣；重送不會依最新庫存改寫內容。
- 第一階段：不保存摘要內容，每次檢查都依當下庫存重新產生摘要；該訂閱者當天還沒標記為已送出時，用當天固定的重試鍵推送。所以重試時內容可能已經改變，當下沒有需處理的食材時就不再推送。

### 第一階段（配對碼模式）

- `訂閱 {配對碼}`：配對碼正確時訂閱每日提醒；錯誤時回覆「配對碼不正確，請向家庭管理者確認。」。`取消訂閱`、`到期`（未訂閱時要求先訂閱）、`ping` 同上。加入好友時回覆「歡迎使用鮮日子！傳送「訂閱 配對碼」開啟每日到期提醒。」。

## 規則與邊界情況

- 第二階段只處理一對一私訊（`source.type = "user"`）；群組或聊天室的訊息一律不回覆，避免其他參與者看到家庭內容。第一階段沒有這項限制。
- 綁定指令：只有家庭成員能產生，48 個十六進位字元，10 分鐘內有效、只能用一次，資料庫只存雜湊。同一位成員再產生指令時，會清掉自己已過期的舊指令；尚未過期的舊指令仍然可以使用。
- 一個 LINE 帳號一次只綁定一個家庭，重新綁定會改成新的家庭。綁定記錄的是「家庭 × 產生指令的成員」；該成員退出、被移除、刪除帳號或家庭被刪除時，綁定與待使用的指令立即失效。
- 每日推送：背景工作每分鐘檢查一次，台北時間 09:00 之後才推送；伺服器在 09:00 時沒運作的話，當天稍後啟動仍會補推。推送前再次確認綁定與成員資格。
- 去重：每位收件者每天一筆發送紀錄，使用 LINE 的 `X-Line-Retry-Key`，同一天重試沿用同一個 retry key，不會重複推送；第二階段重試時內容也不變，第一階段的內容則依當下庫存重新產生（見上方）。改綁新家庭時，如果 LINE 已接受當天的推送或結果不確定，新家庭從隔天開始；如果 LINE 明確拒絕了當天第一次推送，改綁後可以用新的 retry key 推新家庭的摘要。
- 第一階段升級到第二階段後，尚未重新綁定的舊訂閱者會收到一次重新綁定說明（24 小時內重試）。
- 呼叫 LINE API 的逾時是 5 秒；回覆失敗只記錄警告。
- Webhook 請求本文上限 1 MiB（超過 `413`），簽章以 Channel secret 做 HMAC-SHA256 驗證。

## API 與權限

| 方法與路徑 | 權限 | 說明 |
| --- | --- | --- |
| `POST /webhook/line` | LINE 平台（`x-line-signature` 簽章） | 簽章錯誤 `401`；JSON 無法解析，或根節點是物件但沒有 `events` 陣列（或 `events` 不是陣列）時 `400`；成功 `200`。根節點不是物件（例如 `[]`、`null`）的情況見「已知限制」。 |
| `POST /api/households/{householdId}/line-binding` | 家庭成員（第二階段登入） | 回傳 `{ "command": "綁定 {指令}" }`；非成員 `403`。 |

- 後端啟動時必須設定 `LINE_CHANNEL_SECRET` 與 `LINE_CHANNEL_ACCESS_TOKEN`，兩者只放在後端或部署平台。
- 設定 `DisableWorker=true` 會停用每日推送（不影響 MCP 憑證清理，見 [mcp.md](mcp.md)）。

## 已知限制

- 摘要只有「需處理 N 項」與逐項標籤，沒有分開列出已過期、今天到期、3 天內到期各幾項（與舊版 `SPEC.md` 的描述不同）。
- 只能查詢與提醒，不能用 LINE 新增或修改食材；以自然語言操作的規劃見 [#24](https://github.com/IvanYangDevHub/fridge-management-app/issues/24)。
- 家庭頁看不到綁定狀態，也不能從網站解除綁定（要在 LINE 傳「取消訂閱」）。
- 服務不會自動換發 LINE access token，須在到期前手動更新（見 [LINE_WEBHOOK.md](../../LINE_WEBHOOK.md)）。
- 簽章正確但 JSON 根節點不是物件（例如 `[]`、`null`、數字）時，程式沒有處理這種情況，會回 `500`，不是 `400`。
- 部署只執行單一後端實例。第二階段的每日推送與重新綁定說明，會依 LINE 使用者 ID 取得 PostgreSQL advisory lock（與綁定、取消訂閱使用同一把鎖），避免多個工作程序同時推送或與重新綁定交錯；第一階段的推送沒有這層鎖，只靠每天固定的 retry key 去重。多實例部署沒有經過完整驗證。

## 相關 Issue 和 PR

- Issue：[#6](https://github.com/IvanYangDevHub/fridge-management-app/issues/6)、[#16](https://github.com/IvanYangDevHub/fridge-management-app/issues/16)、[#24](https://github.com/IvanYangDevHub/fridge-management-app/issues/24)、[#35](https://github.com/IvanYangDevHub/fridge-management-app/issues/35)
- PR：[#2](https://github.com/IvanYangDevHub/fridge-management-app/pull/2)、[#3](https://github.com/IvanYangDevHub/fridge-management-app/pull/3)、[#5](https://github.com/IvanYangDevHub/fridge-management-app/pull/5)、[#20](https://github.com/IvanYangDevHub/fridge-management-app/pull/20)、[#36](https://github.com/IvanYangDevHub/fridge-management-app/pull/36)

## 最後更新日期

2027-01-02
