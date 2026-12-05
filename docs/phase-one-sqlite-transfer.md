# 將 SQLite 備份搬遷至 PostgreSQL

在單家庭服務切換期間，請在應用程式開始寫入 PostgreSQL 前執行搬遷。先停止所有寫入 SQLite 的程序與到期提醒工作程序，再建立一致的 SQLite 備份。請保留備份檔和校驗值，供重跑時使用。如果 SQLite 使用 WAL 模式，請用 SQLite 備份 API 或 `.backup` 指令建立備份。

執行指令前，將環境變數 `ConnectionStrings__FreshDays` 設為目標 PostgreSQL 的連線字串。請使用 PostgreSQL 16 以上版本，並確認連線指向要匯入的 schema。工具會以唯讀方式開啟 SQLite 備份，將資料匯入既有家庭 `00000000-0000-0000-0000-000000000001`。

使用已建置的後端映像時，請將備份檔以唯讀方式掛載到容器內的 `/backup/freshdays.db`，再執行搬遷工具：

```sh
dotnet /app/FreshDays.Migration.dll /backup/freshdays.db --dry-run
dotnet /app/FreshDays.Migration.dll /backup/freshdays.db
```

若直接從本機專案執行，請在專案根目錄執行以下指令，並把 `/path/to/freshdays.db` 換成備份檔在本機的路徑：

```sh
dotnet run --project backend/src/FreshDays.Migration -- /path/to/freshdays.db --dry-run
dotnet run --project backend/src/FreshDays.Migration -- /path/to/freshdays.db
```

## 查看核對報告

工具核對目標資料後，會將一份 JSON 報告寫到標準輸出。`groups` 包含庫存（`inventory`）、採買（`shopping`）、LINE 訂閱（`subscribers`）及通知紀錄（`notifications`）。每組會列出來源筆數（`source`）、目標筆數（`destination`），以及內容是否相符（`contentMatches`）。核對範圍包括清單項目順序與完整 JSON 值、訂閱者 ID，以及通知日期、訂閱者 ID、重試識別碼與發送狀態。報告也會列出目標家庭 ID。

試跑會在 PostgreSQL 交易中執行相同的搬遷與核對，最後回滾寫入的資料和新建的 schema。試跑報告中的目標筆數代表正式匯入時預計提交的筆數。正式匯入會等所有組別相符後才提交交易。成功時，指令結束代碼為 `0`。

如果 SQLite 資料無效，工具會在標準錯誤輸出指出舊資料表和 `rowid`。若錯誤發生在清單項目，也會列出清單名稱及項目位置，位置從 1 開始計算。請先在備份副本中排查這些紀錄，再重跑搬遷。結束代碼 `1` 代表搬遷或核對失敗。若目標資料不符，JSON 報告會列出不符的組別，以及回滾前的預計筆數。結束代碼 `2` 代表指令用法或設定有誤。確認正式匯入已提交並保存成功報告後，才恢復服務寫入。

## 搬遷中斷後重跑

維持應用程式停寫，使用同一份備份和同一個 PostgreSQL 目標重跑。若連線在提交前中斷，交易會回滾所有寫入。若交易已提交但尚未取得報告就中斷，重跑時工具會核對既有資料，確認相符後正常結束。工具會保留已相符的資料列。若既有家庭在目標資料庫中有衝突內容或多餘資料列，則會回滾。搬遷與核對範圍限於該家庭。

## 重跑搬遷整合測試

將 `FRESHDAYS_TEST_POSTGRES` 設為可拋棄的測試用 PostgreSQL 資料庫連線字串，再執行：

```sh
dotnet test backend/tests/FreshDays.Tests --filter FullyQualifiedName~SqliteMigrationTests
```

整合測試使用真實的 SQLite 備份與隔離的 PostgreSQL schema。測試確認試跑可預估筆數，結束後不會留下新 schema。重跑會保留資料和原有歸屬，遇到無效的來源資料或與目標資料衝突時會停止搬遷。中斷測試會在寫入通知紀錄時暫停 PostgreSQL 的該項操作並終止連線，確認先前寫入的清單及訂閱紀錄已回滾，再重跑並匯入所有組別。
