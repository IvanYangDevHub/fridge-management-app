# 鮮日子 Fresh Days

鮮日子是家庭冰箱管理工具。家庭成員可以記錄食材、查看到期狀態、取得簡單料理建議，並讓已綁定的 LINE 使用者收到到期摘要。

正式環境目前運行第二階段：使用者以 Google 登入，一位使用者可以建立或加入多個家庭，家庭以擁有者／成員角色管理成員，食材與採買清單透過逐筆、帶版本號的 API 讀寫。第一階段的共用家庭配對碼只在第一階段（`Product__PhaseTwo=false`）有效，第二階段會停用舊的整份清單端點。

## 功能

- 新增食材，記錄數量、單位、分類、保存位置與到期日；部分食材名稱可自動帶入保存期限建議。
- 查看冷藏、冷凍與常溫庫存，依到期風險排序；標記食材用完或刪除。
- 根據庫存產生規則式料理建議，並將缺少的材料加入採買清單。
- Google 登入：以 Google 帳號登入，工作階段以 HttpOnly Cookie 保存，七天後失效。
- 多家庭：登入後可建立家庭、列出自己所屬的家庭並切換；家庭之間的資料互相隔離，非成員存取會被拒絕。
- 指定 Email 邀請：擁有者可以邀請指定 Email 的 Google 帳號加入家庭，邀請有效期七天，也可撤銷尚未使用的邀請；受邀的 Google 帳號登入後以邀請碼加入，邀請碼只能由 Email 相符的帳號使用。
- 成員角色：每個家庭有一位擁有者與若干成員（例外：第一階段的舊家庭在認領前沒有擁有者，見 [docs/specs/household.md](docs/specs/household.md)）。成員可以自行退出；擁有者可以移除成員、將擁有權轉移給其他成員，或刪除整個家庭。擁有者不能直接退出，須先轉移擁有權。
- 舊家庭認領：第一階段的家庭可由指定的 Google 帳號在第二階段認領一次。
- LINE：已登入的家庭成員可以取得一次性綁定指令，在 LINE 私訊完成綁定後查詢該家庭的到期食材或接收每日提醒；刪除個人帳號也在第二階段提供。

保存期限與料理內容都是簡單規則產生的建議。料理卡目前可能列出已過期食材；請依食材實際狀態與包裝標示判斷，勿食用不安全的食物。

## 技術架構

```text
React + TypeScript + Vite
          │ /api
          ▼
ASP.NET Core 10 後端 ── PostgreSQL
          │
          ├── Google 登入驗證
          ├── LINE Webhook：接收與驗證事件
          └── 背景工作：檢查到期食材並呼叫 LINE API
```

開發時前後端分別運行；Vite 將 `/api` 請求代理到 `http://localhost:3000`。LINE 直接呼叫後端的 Webhook，不經由 React 前端。

```text
frontend/                        React 前端、Vite 設定與 package-lock.json
backend/src/FreshDays/           ASP.NET Core API、PostgreSQL、登入與 LINE 服務
backend/src/FreshDays.Migration/ 第一階段 SQLite 資料搬遷到 PostgreSQL 的工具
backend/tests/FreshDays.Tests/   後端單元與整合測試
LINE_WEBHOOK.md                  LINE Channel 與 Webhook 設定指南
SPEC.md                          產品總覽，連到各功能文件
docs/specs/                      各功能目前的實際行為
.env.example                     環境變數名稱範本
```

## 開發環境需求

- PostgreSQL 16 以上。以下本機範例使用 Docker 的 PostgreSQL 17。
- .NET 10 SDK。使用 `dotnet --version` 檢查。
- Node.js 與 npm。依目前的前端 lockfile，Vite 需要 Node.js `^20.19.0` 或 `>=22.12.0`；可使用 `node --version` 和 `npm --version` 檢查。
- PowerShell、可用的終端機，以及現代瀏覽器。以下指令以 Windows PowerShell 為例。
- 若要實際收發 LINE 訊息，需要 LINE Official Account、Messaging API Channel 與可公開存取的 HTTPS Webhook 網址。

## 環境變數

後端啟動時必須提供資料庫連線字串與 LINE 憑證；第一階段另外需要家庭配對碼，第二階段另外需要 Google 用戶端 ID。LINE 憑證、配對碼及資料庫密碼都應由後端或部署平台管理，不要放進前端、提交至 Git，或貼到公開對話。

| 變數 | 必填 | 說明 |
| --- | --- | --- |
| `LINE_CHANNEL_SECRET` | 是 | Messaging API Channel 的 secret，用來驗證 Webhook 簽章。直接設定後端時也可改設 `Line__ChannelSecret`，兩者都設定時優先使用 `Line__ChannelSecret`；以附帶的 `compose.yaml` 部署時只能用 `LINE_CHANNEL_SECRET`（見表格下方說明）。 |
| `LINE_CHANNEL_ACCESS_TOKEN` | 是 | 後端呼叫 LINE Reply／Push API 的 token。直接設定後端時也可改設 `Line__AccessToken`，兩者都設定時優先使用 `Line__AccessToken`；以 `compose.yaml` 部署時只能用 `LINE_CHANNEL_ACCESS_TOKEN`。 |
| `ConnectionStrings__FreshDays` | 是 | Npgsql 連線字串，指向已建立的 PostgreSQL 資料庫。首次啟動所用的資料庫角色須能建立資料表。 |
| `Product__PhaseTwo` | 否 | `true` 啟用第二階段（Google 登入、多家庭、逐筆 API）；未設定或 `false` 為第一階段配對碼模式。正式環境使用 `true`。 |
| `HOUSEHOLD_CODE` | 第一階段必填 | 第一階段的家庭配對碼，用於網站連線與 LINE 訂閱；建議使用長且隨機的值。第二階段不使用。直接設定後端時也可改設 `HouseholdCode`，兩者都設定時優先使用 `HouseholdCode`；以 `compose.yaml` 部署時只能用 `HOUSEHOLD_CODE`。 |
| `Auth__GoogleClientId` | 第二階段必填 | Google OAuth Web application 用戶端 ID。 |
| `Auth__LegacyOwnerEmail` | 否 | 第二階段有權認領舊家庭的 Google Email。 |
| `ADMIN_EMAILS` | 否 | 第二階段系統管理後台（`/api/admin/*`）的管理員 Google Email，以逗號分隔、不分大小寫並忽略空白；未設定或空值時沒有任何管理員。 |
| `CredentialCleanup__Enabled` | 否 | 第二階段每天清理一次已結束滿 30 天的 MCP OAuth 授權、已撤銷滿 30 天的個人 MCP Token 與閒置的 OAuth client（啟動 5 分鐘後先跑一次）；預設啟用，設為 `false` 停用。以 Docker Compose 部署時，在 `.env` 設定 `CredentialCleanup__Enabled=false`，再執行 `docker compose up -d` 重建後端容器；`compose.yaml` 會把它轉給後端，未設定或空值時轉為 `true`。不受 LINE 提醒的 `DisableWorker` 影響。 |
| `PORT` | 否 | 指定時後端監聽 `0.0.0.0` 的該埠；未指定時預設為 `http://localhost:3000`。 |
| `ASPNETCORE_URLS` | 否 | 指定 ASP.NET Core 監聽網址；設定後優先於上述預設及 `PORT`。 |

替代鍵 `Line__ChannelSecret`、`Line__AccessToken`、`HouseholdCode` 只適用於直接設定後端的環境變數（例如本機 `dotnet run` 或自行設定的部署平台）。附帶的 `compose.yaml` 在展開變數時要求 `.env`（或執行 `docker compose` 的 shell 環境）提供非空的 `LINE_CHANNEL_SECRET` 與 `LINE_CHANNEL_ACCESS_TOKEN`（缺少時 `docker compose` 直接報錯），並且只把 `HOUSEHOLD_CODE` 轉給後端；在 `.env` 改寫替代鍵不會傳進容器，所以 Compose 部署請使用原本的變數名稱。

`.env.example` 是欄位範本，後端**不會自動載入 `.env`**。PowerShell 的 `$env:` 設定只存在於目前終端機工作階段。LINE token、secret 的取得與輪替方式見 [LINE_WEBHOOK.md](LINE_WEBHOOK.md)。

## 本機啟動

在專案根目錄開啟 PowerShell。若本機沒有 PostgreSQL，可建立下列開發容器。

```powershell
docker run --name freshdays-dev-postgres -e POSTGRES_USER=freshdays_dev -e POSTGRES_PASSWORD=local-dev -e POSTGRES_DB=freshdays_dev -p 127.0.0.1:55432:5432 -d postgres:17-alpine
docker exec freshdays-dev-postgres pg_isready -U freshdays_dev -d freshdays_dev
```

確認 PostgreSQL 開始接受連線後，填入自己的 LINE 憑證和 PostgreSQL 連線字串。以第二階段啟動時設定 Google 用戶端 ID；若只要以第一階段配對碼模式啟動，改設 `HOUSEHOLD_CODE` 並維持 `Product__PhaseTwo=false`。

```powershell
$env:LINE_CHANNEL_SECRET = '你的 Channel secret'
$env:LINE_CHANNEL_ACCESS_TOKEN = '你的 Channel access token'
$env:ConnectionStrings__FreshDays = 'Host=127.0.0.1;Port=55432;Database=freshdays_dev;Username=freshdays_dev;Password=local-dev'
$env:Product__PhaseTwo = 'true'
$env:Auth__GoogleClientId = '你的 Google 用戶端 ID'

dotnet run --project backend/src/FreshDays
```

後端正常啟動後會顯示監聽網址。另開視窗，在專案根目錄檢查健康狀態：

```powershell
Invoke-RestMethod http://localhost:3000/health
```

預期回應是 `ok`。若你設定了不同的 `PORT` 或 `ASPNETCORE_URLS`，也要調整 [Vite 代理設定](frontend/vite.config.ts) 或提供對應的反向代理。

再開啟另一個 PowerShell 視窗，在專案根目錄啟動前端：

```powershell
cd frontend
npm ci
npm run dev
```

開啟 Vite 顯示的網址，預設是 `http://localhost:5173`。第二階段以 Google 登入後選擇或建立家庭，即可操作食材與採買清單；第一階段則輸入與後端相同的家庭配對碼。首次啟動會在已建立的 PostgreSQL 資料庫執行資料表遷移。停止任一服務可在該終端機按 `Ctrl+C`。

本機若尚未完成 LINE 設定，可暫時以測試用非空字串啟動後端並測試網站；但 LINE 回覆與推送必須使用有效憑證及公開 Webhook 才能驗證。Google 登入需要有效的用戶端 ID，並將開發站台來源加入該用戶端的允許清單。

## 操作與驗證

1. 登入並進入家庭冰箱後，新增四筆食材，將到期日分別設為昨天、今天、明天及四天後。
2. 確認狀態依序為「已過期」、「今天到期」、「3 天內到期」、「正常」，以及「需優先處理」的數量為 3。
3. 刷新頁面並重新登入，確認食材仍保留；使用冷藏／冷凍／常溫篩選，再測試「已用完」與刪除。
4. 查看料理建議，將缺少材料加入採買清單，勾選或移除後刷新確認保存結果。
5. 以另一個家庭成員的瀏覽器修改同一筆食材，確認兩個畫面在約 15 秒內同步；同時修改同一筆時，後送出的一方會看到衝突提示並重新載入。
6. 完成 LINE 設定後，由家庭成員在網站取得綁定指令並在 LINE 私訊傳送，再傳送 `到期`；不想接收時傳送 `取消訂閱`。第一階段則改用 `訂閱 你的家庭配對碼`。

後端在台灣時間 09:00 之後檢查已過期或三天內到期的食材。伺服器需持續運行；如果當時關閉，當天稍後啟動會再次檢查。每位訂閱者的當日發送狀態與 retry key 儲存在 PostgreSQL。

## API 概覽

### 第二階段（正式環境）

除健康檢查、登入設定、Google 登入與 LINE Webhook 外，第二階段的 API 都需要已登入的工作階段 Cookie。家庭資料只開放給該家庭的成員，非成員會收到 `403`。

食材與採買清單採逐筆操作，每個項目帶有 `version`。修改時在 JSON 內附上讀到的 `version`，刪除時以查詢參數 `id` 與 `version` 指定項目；版本與資料庫目前的版本不符（例如已被其他成員修改或刪除）時回傳 `409`，用戶端應重新讀取後再操作。成功的修改會讓該項目的版本加一。

| 方法與路徑 | 用途 |
| --- | --- |
| `GET /health` | 回傳 `ok`。 |
| `POST /webhook/line` | 驗證 `x-line-signature` 後處理 LINE 事件。 |
| `GET /api/auth/config` | 公開回傳目前階段及 Google 用戶端 ID。 |
| `POST /api/auth/google` | 驗證 JSON 內的 `credential` 並建立登入工作階段。 |
| `GET /api/auth/session` | 回傳目前使用者及舊家庭認領資格。 |
| `POST /api/auth/logout` | 登出並撤銷目前的工作階段。 |
| `DELETE /api/auth/account?confirm=true` | 刪除目前的個人帳號。 |
| `POST /api/households/legacy/claim` | 若符合資格且尚未認領，取得舊家庭擁有權。 |
| `GET /api/households` | 列出目前使用者所屬的家庭與角色。 |
| `POST /api/households` | 建立家庭，建立者成為擁有者。 |
| `DELETE /api/households/{householdId}?confirm=true` | 擁有者刪除家庭。 |
| `POST /api/households/{householdId}/line-binding` | 家庭成員取得有效 10 分鐘的一次性私訊指令。 |
| `GET /api/households/{householdId}/members` | 列出家庭成員與角色。 |
| `DELETE /api/households/{householdId}/members/me` | 成員退出家庭；擁有者會收到 `409`。 |
| `DELETE /api/households/{householdId}/members/{userId}` | 擁有者移除成員。 |
| `POST /api/households/{householdId}/members/{userId}/transfer` | 擁有者將擁有權轉移給其他成員。 |
| `GET /api/households/{householdId}/invitations` | 擁有者列出尚未使用的邀請。 |
| `POST /api/households/{householdId}/invitations` | 擁有者邀請指定 Email，回傳一次性邀請碼。 |
| `DELETE /api/households/{householdId}/invitations/{invitationId}` | 擁有者撤銷邀請。 |
| `POST /api/households/invitations/redeem` | 受邀者以邀請碼加入家庭。 |
| `GET /api/households/{householdId}/inventory` | 讀取家庭食材清單（含每筆的 `version`）。 |
| `POST /api/households/{householdId}/inventory` | 新增一筆食材。 |
| `PUT /api/households/{householdId}/inventory/item?id={id}` | 依 JSON 內的 `version` 修改一筆食材；版本不符回 `409`。 |
| `DELETE /api/households/{householdId}/inventory/item?id={id}&version={version}` | 依版本刪除一筆食材；版本不符回 `409`。 |
| `GET /api/households/{householdId}/shopping` | 讀取家庭採買清單（含每筆的 `version`）。 |
| `POST /api/households/{householdId}/shopping` | 新增一筆採買項目。 |
| `PUT /api/households/{householdId}/shopping/item?id={id}` | 依 JSON 內的 `version` 修改一筆採買項目；版本不符回 `409`。 |
| `DELETE /api/households/{householdId}/shopping/item?id={id}&version={version}` | 依版本刪除一筆採買項目；版本不符回 `409`。 |

第二階段中，舊的 `/api/inventory`、`/api/shopping` 整份清單端點一律回傳 `404`。

### 第一階段（配對碼模式）

第一階段只在 `Product__PhaseTwo=false` 時有效。庫存與採買 API 需要 `x-household-code` 標頭，這是展示版的共享配對碼，不是個人帳號授權。

| 方法與路徑 | 用途 |
| --- | --- |
| `GET /api/inventory` | 讀取食材清單。 |
| `PUT /api/inventory` | 以 JSON 陣列取代整份食材清單。 |
| `GET /api/shopping` | 讀取採買清單。 |
| `PUT /api/shopping` | 以 JSON 陣列取代整份採買清單。 |

第一階段的清單端點也接受 `POST` 進行整份清單取代，沒有衝突偵測，後送出的整份清單可能覆蓋先前的變更。

## Google 登入與舊家庭認領

完成 PostgreSQL 搬遷後，第一階段使用預設設定 `Product__PhaseTwo=false` 與原有的 `HOUSEHOLD_CODE`。準備第二階段時，在 Google Auth Platform 建立 Web application OAuth 用戶端，並將鮮日子的 HTTPS 網站加入 Authorized JavaScript origins。[Google 用戶端設定](https://developers.google.com/identity/gsi/web/guides/get-google-api-clientid)

在後端或 Compose 的 `.env` 設定 `Auth__GoogleClientId` 為該用戶端 ID，並填寫 `Auth__LegacyOwnerEmail`。認領者需使用指定且已驗證的 Gmail 或 Google Workspace 帳號。第二階段切換時設為 `Product__PhaseTwo=true`，由原管理者登入並按「認領舊家庭」。認領只會成功一次，原清單會留在同一個家庭。既有 LINE 訂閱者需登入選擇家庭，再依 LINE 指令重新綁定。[LINE 家庭綁定步驟](LINE_WEBHOOK.md#第二階段家庭綁定)

第二階段使用 HTTPS 站台的 HttpOnly Cookie。伺服器驗證工作階段並在七天後使其失效。欲在本機測試 Google 登入，請將使用的開發站台來源也加入 Google 用戶端的允許清單。正式環境已完成第二階段切換，相關流程見 [docs/phase-two-release.md](docs/phase-two-release.md)。

## 測試與建置

將 `FRESHDAYS_TEST_POSTGRES` 指向可拋棄的 PostgreSQL 測試資料庫。整合測試為每個案例建立並清除獨立的 schema，測試角色須有建立 schema 的權限。以下範例使用前述本機容器。

```powershell
$env:FRESHDAYS_TEST_POSTGRES = 'Host=127.0.0.1;Port=55432;Database=freshdays_dev;Username=freshdays_dev;Password=local-dev'
dotnet test backend/tests/FreshDays.Tests --collect:"XPlat Code Coverage"
```

命令完成後會顯示 `coverage.cobertura.xml` 的路徑。測試包括到期狀態、PostgreSQL 持久化、登入、家庭與成員、邀請、逐筆清單 API、LINE 簽章與通知重試；測試中的 LINE API 會以替身模擬，不會發送真實訊息。查看報告時請同時檢查行與分支覆蓋率，並確認涵蓋範圍是整個後端產品程式。

前端型別檢查與正式建置：

```powershell
cd frontend
npm test
npm run build
```

產物在 `frontend/dist/`；此命令不會啟動或部署後端。

Python 工具測試：

```powershell
python -m unittest discover -s scripts -p "test_*.py"
```

## LINE 與部署

DigitalOcean Droplet 的 Docker Compose、Caddy、主機設定、LINE 驗收及更新備份步驟見 [DEPLOY_DIGITALOCEAN.md](DEPLOY_DIGITALOCEAN.md)。

詳細的 LINE Official Account、Channel secret、access token、Webhook URL、驗證與測試流程請見 [LINE_WEBHOOK.md](LINE_WEBHOOK.md)。注意 access token 的有效期及換發；目前服務不會自動換發 token。

部署時，後端需要持續運行、可供 LINE 存取的 HTTPS 網址及 DigitalOcean 受管 PostgreSQL。設定 `ConnectionStrings__FreshDays` 後只執行一個後端實例，並安排備份與通知失敗監控。React 可獨立部署為靜態網站，但生產環境仍需將同網域的 `/api` 反向代理至後端；Vite 的開發代理不會自動套用到生產環境。

## 常見問題

| 問題 | 檢查方式 |
| --- | --- |
| 後端啟動時顯示缺少設定 | 確認目前終端機已設定資料庫連線字串與 LINE 憑證；第一階段須設定 `HOUSEHOLD_CODE`，第二階段須設定 `Auth__GoogleClientId`。 |
| 無法登入 | 確認 `Product__PhaseTwo=true`、`Auth__GoogleClientId` 正確，且網站來源已加入 Google 用戶端的允許清單。 |
| 網頁顯示配對碼不正確 | 只適用第一階段：前端輸入的值須與後端 `HOUSEHOLD_CODE` 完全相同。 |
| 儲存時出現清單已被其他成員更新 | 該筆資料的版本已改變。畫面會重新載入，請確認最新內容後再操作。 |
| 網頁無法讀取資料 | 確認後端正在 `localhost:3000` 運行，且 Vite `/api` 代理指向正確埠號。 |
| 重啟後資料不見 | 確認重新啟動前後的 `ConnectionStrings__FreshDays` 都指向同一個 PostgreSQL 資料庫。 |
| LINE Verify 失敗或收不到訊息 | 檢查公開 HTTPS URL、`/webhook/line`、簽章 secret、token 與 Use webhook 設定；參見 LINE 設定指南。 |

## 目前限制

- 第二階段的畫面不會即時推送其他成員的變更，而是約每 15 秒重新讀取清單。
- 逐筆版本檢查可以防止同一筆被覆蓋，但不會自動合併兩人的修改；發生衝突時需要使用者確認後重新操作。
- 第一階段的家庭配對碼由家庭成員共用，且以整份陣列寫入清單，沒有衝突偵測。
- 料理與保存期限建議基於固定規則，並非食安保證；尚未串接拍照、條碼、語音或 AI 辨識。
