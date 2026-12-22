# iPhone / iPad App 的終端機改走 mosh(設計)

狀態:2026-12-21 定案,P0 進行中。

## 為什麼要做

從海外連回家裡的 Mac 時,一來一回約 250ms。現在 App 的終端機是一個網頁(ttyd + xterm.js),走 TCP 上的 WebSocket:

- 每按一個鍵,要等伺服器回應才看得到字。
- 輸出量大時,後面的按鍵要排在積著的輸出後面。
- 手機睡醒、換網路後,TCP 連線常常半死,要重新連線。

mosh 用 UDP 傳「畫面變化」,不傳一個個位元組。網路卡住時直接跳到最新畫面;打字先在手機上顯示;換網路也不會斷。Moshi 就是用 mosh 連 herdr,實測在同樣的網路下順很多。

2026-12-21 已經把專案改成 GPL-3.0-or-later,可以直接把 mosh 的用戶端程式碼編進 App。mosh 作者在 `COPYING.iOS` 承諾,只要其他方面遵守 GPL,不會因為 App Store 條款追究。

## 整體做法

```
App(SwiftTerm 畫面 + mosh 用戶端)
   │ 1. HTTPS:POST /api/mosh/session(已登入、已解鎖)
   │    ← { host, port, key }
   │ 2. UDP:mosh 協定,直接連到 Mac 的 tailnet IP
   ▼
專案管家(Node)── 啟動 ──▶ mosh-server ──▶ herdr
```

1. App 已經登入專案管家,所以不需要另外設定 SSH。App 呼叫專案管家的 API,專案管家在 Mac 上啟動 `mosh-server`,把 UDP 埠和金鑰傳回 App。
2. App 用 mosh 用戶端直接以 UDP 連到 Mac 的 tailnet IP,畫面交給原生的終端機元件顯示。
3. UDP 被擋(有些飯店或公司網路會擋)時,5 秒內沒收到回應就自動改用現在的網頁終端機。

## 伺服器端(專案管家)

三個 `/api/mosh/` 路由都要登入、要解鎖,跟終端機 WebSocket 用同一套檢查。回應都帶 `cache-control: no-store`。

### `GET /api/mosh/status`

回傳 `{ available, platform, path?, host }`。`platform` 是 `unsupported`、`missing` 或 `ok`;找不到 tailnet IP 時,`host` 是 `null`。

### `POST /api/mosh/session`

- 啟動 `mosh-server new -c 256 -l LANG=en_US.UTF-8 -i <tailnet IPv4> -- <herdr>`;不加 `-s`,也不省略 `-i`。
  - herdr 的路徑用 `herdrBin()`。環境變數比照 `src/terminal-runner.ts`:拿掉所有 `HERDR_*`、設 `VSCODE_IPC_HOOK_CLI=steward-web-terminal`(讓 herdr 用 OSC 52 複製)、`COLORTERM=truecolor`。
  - 加 `MOSH_SERVER_NETWORK_TMOUT=604800` 與 `MOSH_SERVER_SIGNAL_TMOUT=60`,不依賴使用者的 shell 設定。
- 從 stdout 讀 `MOSH CONNECT <port> <key>`,從 stderr 的 `detached, pid = N` 讀背景程序 PID。啟動須在 10 秒內完成。
- 成功回 200 `{ host, port, key }`。金鑰只在這個回應中傳給 App,不寫檔、不寫 log,也不放進錯誤訊息。
- 不支援或沒有安裝時回 501 `{ error, reason: "unsupported" | "missing" }`;拿不到 tailnet IP 時回 503 `{ error, reason: "no-tailnet" }`;啟動失敗回 500,不附子程序的原始輸出。

### 工作階段的擁有者、限制與關閉

- owner 用登入檢查回傳的 session id;本機或桌面登入沒有 session 時,改用 user。
- 撤銷單一登入、登出其他裝置或自己登出後,關閉該登入開的 mosh-server;管家啟動時與之後每 10 分鐘也會檢查登入是否已撤銷或過期,但不處理 `desktop`、`local` 等非登入工作階段的 owner。
- 同一個 owner 同時最多 3 個工作階段;建立第 4 個時,對最舊的程序送 SIGTERM。建立與關閉依序處理,避免同時請求超過上限。
- 記憶體與 `<DATA_DIR>/run/mosh-sessions.json` 只存 `{ pid, port, owner, createdAt }`。檔案權限是 600,不含金鑰。管家重新啟動時會載入清單,不會因重新啟動而關閉仍在使用的工作階段。
- 啟動時與工作階段操作、狀態查詢時,用 `process.kill(pid, 0)` 移除已經不存在的 PID。
- 關閉或淘汰前,先執行 `ps -o command= -p <pid>`。只有指令的執行檔是 `mosh-server` 才送 SIGTERM;不是就只移除紀錄,不殺程序。
- `POST /api/mosh/session/close` 的 body 是 `{ port }`,只能關閉自己的工作階段,回 200 `{ ok }`。沒有符合的紀錄時,`ok` 是 `false`;port 格式不正確時回 400。
- 工作階段 log 只記 owner 前 8 碼、port、PID,不記金鑰。

### mosh-server 與 tailnet IPv4 從哪裡來

`STEWARD_MOSH_SERVER` 可以指定測試執行檔;有指定但檔案不存在時,視為沒有安裝。否則依序找 `/opt/homebrew/bin/mosh-server`、`/usr/local/bin/mosh-server`、`/usr/bin/mosh-server`。Windows 一律不支援。

透過 `findTailscale()` 找 CLI,非同步執行 `tailscale ip -4`,逾時 3 秒,結果快取 60 秒。只取第一個 `100.64.0.0/10` 的 IPv4。測試可用 `STEWARD_MOSH_BIND=127.0.0.1`;這個覆寫只接受 tailnet IPv4 或 `127.0.0.1`,不接受 `0.0.0.0` 或其他介面。

| 平台 | 沒有安裝時的提示 |
|---|---|
| macOS | 用 Homebrew 執行 `brew install mosh` |
| Linux | 用系統套件管理員安裝 `mosh` |
| Windows | 這個平台不支援,App 用網頁終端機 |

設定 → 存取,在「Tailscale 遠端存取」區塊下面顯示「mosh(App 的終端機用):可用 / 沒有安裝 / 這個平台不支援」。狀態來自 `GET /api/mosh/status`,沒有安裝時附安裝說明。本階段不修改安裝程式。

### Tailscale ACL

mosh 走 UDP 60000–61000(mosh 預設範圍,mosh-server 會自己挑沒人用的埠,跟 Moshi 同時用也不會衝突)。Tailscale ACL 如果有限制埠號,要把這段 UDP 開給自己的裝置。本階段只做伺服器程式與隔離測試,不更動正式環境的 ACL 或服務設定。

## App 端

### mosh 用戶端

- 使用 mosh 1.4.0 官方原始碼與 protobuf-lite 21.12，由 `scripts/build-mosh-ios.sh` 編成 `Mosh.xcframework`，支援 arm64 iPhone 實機與模擬器。加密沿用 Apple CommonCrypto。
- `MoshSession` 包裝 C 介面，在背景執行 mosh，將輸出與狀態回呼送回主執行緒。打字預測沿用 mosh 的 local echo。
- `running` 只代表本地執行緒已啟動；`connected`（狀態值 4）在首次收到伺服器遠端狀態時送出一次。初始化畫面與本地通知不算連線成功。

### 終端機畫面與輸入

- 使用 [SwiftTerm](https://github.com/migueldeicaza/SwiftTerm) 1.99.6（MIT，SPM 固定版本）顯示原生畫面。背景為 `#1d2021`，前景為 `#ebdbb2`。
- `TerminalTarget` 是快捷列與輸入框的共用介面。mosh 連上時交給 `MoshTerminalController`；其他狀態維持 WebStore 的操作。
- 原有 WebContainer 持續存在；連線中、mosh 畫面或錯誤畫面疊在它上方，不影響其他分頁使用網頁。
- SwiftTerm 輸出交給 `feed`，輸入送進 MoshSession，尺寸改變時通知 mosh。herdr 快捷鍵與 Ctrl／Alt 的位元組編碼沿用網頁。
- OSC 52 直接寫入 `UIPasteboard`，並顯示「已複製 N 字」。不接受遠端讀取剪貼簿。
- 文字貼上遵守終端機的 bracketed paste 模式。圖片使用 `/api/terminal/paste-image` 上傳，收到路徑後以 bracketed paste 送入 mosh。
- 字體大小預設 15，範圍 10–24。原生端以 UserDefaults 的 `steward.font` 儲存，並與網頁同名的 localStorage 設定同步。
- mosh 模式點「⌨︎」後，15 秒內再點終端機才叫出軟體鍵盤；再次按按鈕會收起鍵盤。網頁模式保持原有原生輸入框的行為。

### 連線方式、生命週期與自動退回

- 設定 → 一般 → 終端機提供「自動（優先 mosh）」、「只用 mosh」與「網頁」，以 UserDefaults 儲存；預設為自動。
- 進入終端機分頁後向 `/api/mosh/session` 要工作階段。從開始請求起計時 5 秒，只有收到 `connected` 才取消計時，不能用本地輸出判斷成功。
- 自動模式遇到 API 錯誤或連線逾時時停止 mosh、盡力呼叫 close API，並顯示網頁。只用 mosh 時顯示安全的錯誤原因與「重試」，不退回。
- 金鑰只在記憶體中使用，不寫入鑰匙圈、UserDefaults、log 或畫面。API 使用沒有磁碟快取的 URLSession，錯誤訊息不包含原始回應或底層錯誤。
- App 回前景時保留仍在執行的工作階段，讓 mosh 自行恢復 UDP 連線。只有工作階段已停止或失敗時才重新建立。
- 切換專案時呼叫 `/api/terminal/focus`，並保留 OSC 0／2 的標題供確認目前 space。改選網頁或重設登入連線時停止並關閉工作階段；逾時後才收到的 API 工作階段也會關閉。

### 狀態標示

終端機右上角的 VoiceOver 可讀膠囊依狀態顯示「mosh 連線中…」、「mosh」、「網頁（mosh 連不上）」或「mosh 已中斷」。本階段不提供 mosh RTT 數值，網頁原有的連線品質顯示保持不變。

## 遵守 GPL 要做的事

- App 的 設定 → 關於 加「授權」頁:顯示 GPLv3 全文、原始碼網址(GitHub)、mosh / protobuf / SwiftTerm 的授權聲明。
- `THIRD_PARTY_NOTICES.md` 加上 mosh、protobuf、SwiftTerm。
- App Store 說明頁註明原始碼網址。

## 分階段

| 階段 | 內容 | 風險 |
|---|---|---|
| P0 試做 | 編出 `Mosh.xcframework`,寫一個最小畫面,在模擬器連到手動啟動的 mosh-server,打字和看到畫面 | 最高:mosh 的 C++ 在 iOS 上編譯 |
| P1 伺服器 | `/api/mosh/session`、設定頁狀態、安裝程式 | 低 |
| P2 App 整合 | SwiftTerm 畫面、快捷列共用介面、剪貼簿、自動退回、鑰匙圈 | 中 |
| P3 授權與發布 | 授權頁、第三方聲明、TestFlight | 低 |

P0 先做。編不起來或效果不如預期,就停下來重新評估,不繼續 P1–P3。

### P3 授權與發布

- [x] 設定 → 關於 → 授權提供 GPLv3 全文、原始碼網址、無擔保說明，以及 mosh、protobuf、SwiftTerm、SwiftMath 的授權全文。
- [x] 授權文字與 mosh 的 `COPYING.iOS` 原文隨 App 打包，介面支援繁體中文與英文。
- [x] 第三方聲明與 App Store 說明改為 GPL-3.0-or-later，並說明 mosh 連線與自動退回網頁終端機。
- [x] iOS CI 在產生 Xcode 專案前快取並建置 `Mosh.xcframework`；本機 TestFlight 腳本在輸出缺少或比建置原始碼舊時重建。
- [ ] 簽章 archive、ipa 匯出及刪除 xcframework 後的自動重建驗證，留給 Claude commit 後執行。本輪不上傳 TestFlight。

## 已經決定的事

- 保留自動退回,等待 5 秒;設定裡另外提供「只用 mosh」。(2026-12-21)
- iPhone 和 iPad 一起做,P0 就在兩種模擬器上驗證。(2026-12-21)
- App 維持 Swift,伺服器維持 Node,不改用 Go。(2026-12-21)
