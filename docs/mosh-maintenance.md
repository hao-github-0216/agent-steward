# mosh 維護手冊

專案管家的 mosh 分成兩半，更新方式不一樣:

| 部分 | 在哪裡 | 版本由誰決定 | 使用者怎麼拿到更新 |
| --- | --- | --- | --- |
| mosh 用戶端 | iOS App 裡的 `Mosh.xcframework` | 我們。版本固定在 `scripts/build-mosh-ios.sh` | 更新 App(App Store / TestFlight) |
| mosh-server | 使用者電腦上的系統套件 | 使用者的套件管理員(Homebrew / apt / dnf) | 管家「設定 → 遠端存取」提示，或自己跑套件管理員的更新指令 |

mosh 的通訊協定多年來沒有變過，用戶端和伺服器的版本不必一致。所以這兩半可以各自更新，不用同時發版。

## 怎麼知道上游有新版

- `.github/workflows/mosh-upstream.yml` 每週一次，查 mosh 與 protobuf 在 GitHub 上的最新 release 和安全公告。有比我們固定的版本新的，就開一個 issue,附上版本、release notes 連結和下面的更新步驟。它不會自己改程式。
- 也可以在 Actions 頁面手動執行這個 workflow。
- 安全公告優先處理：先讀公告，判斷影響的是用戶端、伺服器，還是兩邊都有。只影響 mosh-server 的，App 不用發版，只要提醒使用者更新電腦上的 mosh。

## 更新 App 內的 mosh 用戶端

1. **改版本和檢查碼**:改 `scripts/build-mosh-ios.sh` 開頭的 `MOSH_VERSION`、`MOSH_URL`、`MOSH_SHA256`、`MOSH_SIZE`、`MOSH_CHECKSUM_SOURCE`(protobuf 也一樣)。
   - SHA-256 要用兩個獨立來源核對，例如 GitHub release 的檔案，加上 Debian 的 `.dsc` 或 Homebrew formula。兩邊一致才採用，並把第二個來源寫進 `*_CHECKSUM_SOURCE`。
   - 同步更新 `scripts/mosh-ios/SOURCES.md` 的表格和說明。
2. **重套 patch**:`scripts/mosh-ios/0001-ios-library.patch`(改成函式庫)和 `0002-utf8-without-locale.patch`(不依賴系統語系)。套不上時照新版原始碼手動調整，再重新產生 patch。改動要盡量小，不要順便重構上游程式。
3. **字寬表**:macOS 的 Unicode 版本有更新時，重產 `mosh_wcwidth_table.h`:
   ```sh
   xcrun clang scripts/mosh-ios/gen-wcwidth.c -o /tmp/gen-wcwidth
   /tmp/gen-wcwidth > scripts/mosh-ios/mosh_wcwidth_table.h
   ```
   重產兩次，結果要一模一樣。
4. **編譯**:`sh scripts/build-mosh-ios.sh > /tmp/mosh-build.log 2>&1`。下載和使用快取時都會核對 SHA-256,不一致就停止。
5. **測試**(用 `sim-lock` 排隊):
   - `sh scripts/run-mosh-p0-test.sh`:iPhone、iPad 都要連上真的 mosh-server,包括中文、框線字、C 語系的測試。
   - `sh scripts/run-mosh-p2-test.sh`:App 整合、自動退回網頁、長按圈選、貼上與鍵盤。
6. **授權**:上游的 `COPYING` 或授權條款有變動時，更新 `ios-native/Steward/Licenses/` 和 `THIRD_PARTY_NOTICES.md`。
7. **發版**:commit,推上 GitHub(iOS CI 會重新編譯 mosh,快取依編譯腳本的雜湊值失效),再用 `scripts/ios-testflight.sh` 上傳 TestFlight。實機確認後送審。

使用者的 iPhone 開著 App Store 自動更新，就會自動拿到新的用戶端。「設定 → 關於 → 授權」會顯示 App 內建的 mosh 版本。

## 電腦上的 mosh-server

- **安裝**:安裝程式的元件清單裡有「mosh(選用)」。勾選後用系統的套件管理員安裝:macOS 用 Homebrew,Debian/Ubuntu 用 apt,Fedora 用 dnf。沒有 Homebrew 時只會給說明，不會自動安裝 Homebrew。Windows 不支援 mosh,App 一律使用網頁終端機。
- **版本與更新**:管家「設定 → 遠端存取」會顯示 mosh-server 的版本和安裝來源，每天最多查一次上游有沒有新版。
  - 用 Homebrew 安裝的：有「更新」按鈕，會執行 `brew upgrade mosh`。
  - 用 apt 或 dnf 安裝的：更新需要管理員權限，管家只顯示指令，讓使用者自己複製去執行。
- **已經開著的連線**:mosh-server 更新後，已經開著的連線仍然用舊版，要在 App 重新連線才會換新版。

## 相容性

- App 連線時，管家會回報 mosh-server 的版本。低於已知相容的版本時，終端機上方會提示「電腦上的 mosh 過舊」。
- 調整最低相容版本前，先用舊版 mosh-server 實際連線測過一次。
