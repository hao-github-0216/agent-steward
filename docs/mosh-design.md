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

- 用 mosh 1.4.0 官方原始碼,寫一支 `scripts/build-mosh-ios.sh`,編成 `Mosh.xcframework`(iPhone 實機 + 模擬器)。
  - 依賴 protobuf(BSD,版本固定)。
  - 加密用 Apple CommonCrypto(`--with-crypto-library=apple-common-crypto`),不需要 OpenSSL。
  - 原始碼網址和 SHA-256 記在 `components.json`,跟 ttyd 的做法一樣。
- mosh 的用戶端原本直接讀寫 stdin / stdout。包一層 C 介面:
  - `mosh_start(host, port, key, cols, rows, 寫出回呼)`
  - `mosh_input(bytes)`、`mosh_resize(cols, rows)`、`mosh_stop()`
  - 在背景執行緒跑,畫面輸出經回呼交給 Swift。
- 打字先在手機上顯示(local echo)是 mosh 用戶端內建的功能,直接沿用。

### 終端機畫面

- 用 [SwiftTerm](https://github.com/migueldeicaza/SwiftTerm)(MIT,跟 GPLv3 相容)顯示 mosh 送來的畫面。
- 現有的原生快捷列(`TerminalKeyBar`)現在是呼叫網頁的 `window.termKeys`。改成一個共用介面,背後可以是網頁終端機,也可以是 mosh 終端機。
- 複製:herdr 送出 OSC 52 時,直接寫進 `UIPasteboard`。原生 App 沒有網頁「要在手勢當下才能寫剪貼簿」的限制,前面查到的複製失敗問題在 mosh 模式下不會發生。
- 貼上:原生「貼上」按鈕讀到文字後送進 mosh。
- 字體大小、herdr 快捷鍵、圖片貼上沿用現有功能。

### 連線方式與自動退回

- 設定 → 終端機:「連線方式」選「自動(優先 mosh)」、「只用 mosh」或「網頁」。預設是自動。
- 「只用 mosh」連不上時顯示錯誤,不退回;用來確認 mosh 有沒有在用。
- 自動模式:先要 mosh 工作階段,5 秒內沒收到 mosh 的回應就改用網頁終端機,並在標頭顯示「網頁(mosh 連不上)」。
- 金鑰存在鑰匙圈。App 回前景時,只要 mosh-server 還在,就用同一把金鑰接回原本的工作階段,不必重開。

### 連線品質顯示

沿用這次在網頁加的標頭顯示。mosh 模式下,延遲改用 mosh 自己量到的來回時間,另外標示「mosh」。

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

## 已經決定的事

- 保留自動退回,等待 5 秒;設定裡另外提供「只用 mosh」。(2026-12-21)
- iPhone 和 iPad 一起做,P0 就在兩種模擬器上驗證。(2026-12-21)
- App 維持 Swift,伺服器維持 Node,不改用 Go。(2026-12-21)
