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

### `POST /api/mosh/session`

- 要登入、要解鎖,跟終端機 WebSocket 同一套檢查。
- 啟動 `mosh-server new -s -c 256 -l LANG=en_US.UTF-8 -i <tailnet IP> -- <herdr>`。
  - herdr 的路徑和環境變數跟 `src/terminal-runner.ts` 一樣:拿掉 `HERDR_*`、設 `VSCODE_IPC_HOOK_CLI`(讓 herdr 用 OSC 52 複製)、`COLORTERM=truecolor`。
  - 環境變數加 `MOSH_SERVER_NETWORK_TMOUT=604800`,7 天沒聯絡就自己結束,不依賴使用者的 shell 設定。
- 讀 `mosh-server` 印出的 `MOSH CONNECT <port> <key>`,回傳 `{ host, port, key }`。`host` 用專案管家已經知道的 tailnet IP。
- 金鑰只經過 HTTPS 傳給已登入的 App,不寫進 log。
- 每台裝置同時最多 3 個 mosh 工作階段;超過時結束最舊的一個。
- 找不到 `mosh-server` 時回 501,App 改用網頁終端機。

### mosh-server 從哪裡來

| 平台 | 做法 |
|---|---|
| macOS | 安裝程式用 Homebrew 裝 `mosh`(已經有 Homebrew 的話);沒有就在設定頁提示 |
| Linux | 提示 `apt install mosh` 或對應的套件管理指令 |
| Windows | 不支援(mosh-server 沒有原生 Windows 版),App 一律用網頁終端機 |

設定 → 遠端存取 加一列「mosh:可用 / 沒有安裝」,附安裝說明。

### Tailscale ACL

mosh 走 UDP 60000–61000(mosh 預設範圍,mosh-server 會自己挑沒人用的埠,跟 Moshi 同時用也不會衝突)。Tailscale ACL 如果有限制埠號,要把這段 UDP 開給自己的裝置。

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
