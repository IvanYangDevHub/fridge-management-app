# 鮮日子（Fresh Days）產品總覽

> 鮮日子幫家庭看見冰箱裡有什麼、什麼該先吃，以及今天能煮什麼。

| 項目 | 內容 |
| --- | --- |
| 狀態 | 第二階段（Google 登入、多家庭）已在正式環境運行 |
| 目標使用者 | 共用一台冰箱的家庭成員，平常主要用手機 |
| 產品目標 | 降低食材浪費：讓家庭快速知道庫存、優先消耗快到期的食材，並開始規劃一餐。 |

本文件是一頁總覽。各功能「目前的實際行為」寫在 [`docs/specs/`](docs/specs/) 的功能文件，內容以程式現況為準；單一需求的討論與驗收條件在 GitHub Issue，實作取捨在 PR 說明。

## 要解決的問題

家庭冰箱的庫存資訊分散在記憶、包裝與不同家人之間，結果是忘記已有食材、食材過期、重複購買，以及不知道現有食材能煮什麼。一般清單工具只能記錄品項，沒有把「快要浪費的食材」轉成「今天能做的料理與採買決定」。

使用者價值訊號：

- 10 秒內回答「冰箱有哪些需要先吃？」
- 30 秒內完成一筆食材新增。
- 願意把料理缺料加入採買清單，而不是從零規劃採買。

## 功能

| 功能 | 摘要 | 文件 |
| --- | --- | --- |
| 庫存 | 新增、編輯、用掉、刪除（可復原）食材；到期風險標示與排序；「今天」頁的需要優先處理；保存期限與儲存區建議。 | [docs/specs/inventory.md](docs/specs/inventory.md) |
| 採買清單 | 手動新增、勾選已買、移除；已買項目一次轉入庫存並預填建議。 | [docs/specs/shopping.md](docs/specs/shopping.md) |
| 料理推薦 | 「今晚吃什麼」依庫存推薦內建家常菜，缺料可加入採買清單。 | [docs/specs/recipes.md](docs/specs/recipes.md) |
| 家庭、成員與邀請 | 多家庭、擁有者／成員角色、角色標籤、指定 Email 邀請、退出、移除、轉移擁有權、刪除家庭。 | [docs/specs/household.md](docs/specs/household.md) |
| 登入與帳號 | Google 登入、工作階段、顯示名稱與大頭貼、登出、刪除帳號、舊家庭認領、未登入首頁、第一階段配對碼模式。 | [docs/specs/auth.md](docs/specs/auth.md) |
| LINE 到期提醒 | 一次性指令綁定家庭，私訊查詢到期食材並接收每日摘要。 | [docs/specs/line.md](docs/specs/line.md) |
| MCP 與 AI 應用程式 | 個人 MCP Token 與 OAuth 2.0 授權，讓外部 AI Agent 操作一個家庭的庫存與採買清單。 | [docs/specs/mcp.md](docs/specs/mcp.md) |
| 系統管理後台 | 管理員查看全站彙總指標、使用者與家庭中繼資料，並執行撤銷類支援操作。 | [docs/specs/admin.md](docs/specs/admin.md) |
| 導覽、同步、離線與 PWA | 四個分頁、15 秒輪詢同步與衝突提示、離線唯讀瀏覽、加到主畫面與版本更新提示。 | [docs/specs/app-shell.md](docs/specs/app-shell.md) |

## 架構

- React + TypeScript 前端（Vite 建置、PWA）與 ASP.NET Core 10 後端，資料存在 PostgreSQL。後端同時處理 Google 登入、家庭權限、LINE Webhook、每日到期提醒、MCP 與 OAuth。
- 正式環境設定 `Product__PhaseTwo=true`：以 Google 登入與家庭成員角色授權，食材與採買清單逐筆、帶版本號寫入，版本不符回 `409`。第一階段的單一家庭配對碼與整份清單端點只在 `Product__PhaseTwo=false` 時有效。
- API 金鑰與憑證由後端或部署平台管理，不寫在程式或文件裡。環境變數、本機啟動與 API 概覽見 [README.md](README.md)；部署見 [DEPLOY_DIGITALOCEAN.md](DEPLOY_DIGITALOCEAN.md)；LINE 設定見 [LINE_WEBHOOK.md](LINE_WEBHOOK.md)；資料庫搬遷與第二階段切換見 [docs/phase-one-cutover.md](docs/phase-one-cutover.md)、[docs/phase-one-sqlite-transfer.md](docs/phase-one-sqlite-transfer.md)、[docs/phase-two-release.md](docs/phase-two-release.md)。

## 產品原則

- 保存期限是規則產生的建議，不宣稱保證正確；建議值可修改，也不會覆蓋使用者自己填的日期。
- 拍照、條碼與語音等辨識結果只作為預填值，由使用者確認或修改後才寫入庫存，避免誤判破壞信任。
- 高風險狀態一律用文字標示，顏色只作輔助。
- 家庭資料只給該家庭的成員；系統管理後台只看數量與中繼資料，不看食材或採買明細。

## 規劃中與尚未實作

| 項目 | 狀態 |
| --- | --- |
| App 內拍照／發票辨識與語音批次入庫 | 規劃與實作中（[#54](https://github.com/IvanYangDevHub/fridge-management-app/issues/54)、[#87](https://github.com/IvanYangDevHub/fridge-management-app/issues/87)、[#88](https://github.com/IvanYangDevHub/fridge-management-app/issues/88)；PR [#91](https://github.com/IvanYangDevHub/fridge-management-app/pull/91)、[#93](https://github.com/IvanYangDevHub/fridge-management-app/pull/93) 尚未合併）。合併後補上功能文件。 |
| LINE 官方帳號串接 LLM（自然語言查詢與新增） | 待設計（[#24](https://github.com/IvanYangDevHub/fridge-management-app/issues/24)） |
| PWA 離線寫入佇列與自動同步 | 待設計（[#55](https://github.com/IvanYangDevHub/fridge-management-app/issues/55)） |
| 條碼掃描預填商品名稱 | 尚無 Issue |
| 成員活動紀錄（例如「媽媽新增牛奶」） | 尚無 Issue |

## 不在範圍

- 完整營養分析、卡路里追蹤與預算報表。
- 自動扣庫存、完整食材辨識資料庫與高準確度條碼商品庫。
- 原生手機 App（目前以 PWA 加到主畫面）。
- 支付、配送或實際下單購物。
- 每個家庭多座冰箱的權限管理。
