# 專案管家登入設計:密碼 + Face ID + WebAuthn

狀態:已決定,實作中(2026-12-06)。第 10 節是已經決定的事與實作狀態,第 9 節只留還沒決定的問題。
範圍:第 0–8 節是原本的設計分析;實際做法以第 10 節為準。

## 0. 先說結論

專案管家**已經有密碼登入**,這份設計不重做,而是在現有架構上加三件事:

1. **先補洞**:本機免登入的 API 改用「本機權杖」,關掉瀏覽器網頁從本機打進來的路(也就是狀態裡說的「隱私路徑繞過 / local auth token」)。
2. **iPhone / iPad App**:用 Face ID 解鎖 App;第二步再讓手機自己持有一把只有 Face ID 能用的金鑰,用它換登入。
3. **網頁**:在 HTTPS 入口(Tailscale serve)加 WebAuthn / passkey,Mac 用 Touch ID 登入;不支援的環境照舊輸入密碼。

全部用 Node 內建的 `node:crypto` 和 Apple 內建框架完成,不需要 Passport 這類框架。

---

## 1. 現在的做法(讀程式碼整理)

登入相關的程式都在 `src/terminal-auth.ts`,`src/server.ts` 第 500–540 行負責把關。

| 項目 | 現在的做法 |
|---|---|
| 密碼存放 | `scrypt`,16 bytes 隨機 salt,結果存在 `settings.access.passwordHash`(格式 `scrypt$salt$hash`) |
| 密碼規則 | 至少 8 個字,沒有其他複雜度要求 |
| 登入狀態 | 登入成功發一個 32 bytes 隨機權杖當 cookie `steward_session`(HttpOnly、SameSite=Lax、HTTPS 時加 Secure),有效 30 天,存在 `~/.agent-steward/sessions.json` |
| 防暴力破解 | 每個來源 IP 錯 5 次鎖 5 分鐘,只記在記憶體 |
| 改密碼 | 所有裝置的登入狀態全部清掉 |
| Tailscale 免密碼 | 經 Tailscale serve 進來、帳號在允許清單、來源是個人裝置(Windows/macOS/iOS/Android)就直接放行 |
| 還沒設密碼 | 只有本機直連能進來(用來設密碼) |
| 本機 agent 整合 | `/api/brief`、`/api/ask`、`/api/report`、`/api/projects`、`/api/patrol/run`、`/api/branch/*` 只要是本機直連就免登入 |
| 桌面 App | 每次啟動產生隨機權杖,放在 `X-Steward-Desktop` 標頭 |
| 終端機 | ttyd 只綁本機,管家放行後加上 `X-Steward-User` 標頭再轉過去 |
| iOS App | `ios-native/Steward/API.swift` 用 `HTTPCookieStorage.shared` 記 cookie;`AppModel.connect()` 問 `/api/auth/status`,沒登入就顯示 `LoginView` 輸入密碼 |

所以「進入管家要密碼」**目前已經做到**,只有兩種情況不用輸入:

- 經 Tailscale、從自己的個人裝置連進來(設計上的免密碼)。
- 本機直連(只限上面那幾個 agent 整合 API)。

使用者覺得「沒有密碼」,很可能是因為手機和 Mac 都走 Tailscale,一直被免密碼放行。這點放在待決定問題 Q1。

---

## 2. 要先補的洞:本機免登入與隱私專案

### 2.1 問題

`isPureLocal()` 的判斷是「連線來自 127.0.0.1,而且沒有 Tailscale 標頭、沒有 `X-Forwarded-For`」。這個條件擋不住下面幾種情況:

1. **瀏覽器裡的任何網頁**。使用者在這台電腦上開了惡意網頁,網頁可以 `fetch("http://127.0.0.1:8791/api/ask", { method: "POST", mode: "no-cors", body })`。這是本機連線、沒有那兩個標頭,所以會被放行。雖然讀不到回應,但能觸發提問、回報、巡查、開支線。若再搭配 DNS rebinding,連回應都可能讀到,包含隱私專案的內容。
2. **還沒設密碼的新安裝**。用同樣的方式,惡意網頁可以搶先呼叫 `/api/auth/password` 設一組密碼。
3. **同一台電腦上的其他使用者帳號或程式**。它們不需要任何東西就能讀所有專案的簡報(`/api/brief`、`/api/projects`),隱私專案也一樣。

隱私專案的規則(`src/privacy.ts`)目前只管「內容送給哪個模型」和「推播不帶內容」,沒有管「誰能讀」。所以對隱私專案來說,上面三個洞等於把內容交給本機任何程式。

### 2.2 做法:本機權杖(local token)

- 管家第一次啟動時產生 32 bytes 隨機權杖,寫到 `~/.agent-steward/local-token`,權限 `0600`(Windows 用 ACL 只給目前使用者)。
- `steward` 指令、hook、MCP 伺服器讀這個檔,每次請求帶 `X-Steward-Local: <權杖>`。
- 伺服器把「本機直連就放行」改成「本機直連**而且**權杖正確」(比對用 `timingSafeEqual`)。
- 過渡期:舊版 hook 沒帶權杖時,先記一行警告、照舊放行,一個版本之後關掉。可以用設定開關控制。
- 桌面 App 的 `STEWARD_DESKTOP_TOKEN` 是同一類東西,之後可以合併成同一把。

瀏覽器網頁讀不到這個檔案,所以第 1、3 點都擋得住;另一個 OS 帳號也讀不到 `0600` 的檔案。

### 2.3 「用路徑提問」繞過隱私判斷

這是狀態裡「隱私路徑繞過」指的具體問題(2026-11-03 驗證隱私修正 P1–P5 時發現,這次沒有重新重現):

- 用**專案名稱**問隱私專案(`/api/ask` 帶 `project`)會被擋,回 `PRIVATE_NOTE`。
- 但問題裡不寫名稱,直接寫隱私專案的**資料夾路徑**(例如「/Users/.../某隱私專案 做到哪了」),再從別的專案或「總覽」提問時,判斷認不出這是隱私專案。結果專案狀態和問答可能送進雲端模型。

當時判斷要根治,得先知道「這個請求是誰發的」,所以留到本機權杖一起做。建議分兩層修:

1. **內容判斷(和登入無關,P0 就做)**:不是隱私專案的對話(包含總覽、雜務)要送雲端之前,先掃問題文字和 `cwd`。只要出現任何隱私路徑(`isPrivatePath()`,包含 pi 的隱私清單)或隱私專案的根目錄,就整段改走隱私路由。沒設定隱私路由時直接拒絕,不改用備用模型。總覽管家的工具查到隱私專案時,也只回 `publicProjectView()`。
2. **來源判斷(靠本機權杖)**:帶本機權杖的 agent 請求要記下「從哪個專案資料夾發出」。跨專案查詢一律用這個來源判斷能看什麼,不再相信請求內容自己填的 `cwd`。

### 2.4 其他配套

- **檢查 Origin**:所有會改東西的請求(POST / PUT / DELETE)都要求 `Origin` 是管家自己的網址(`publicUrl`、`http://127.0.0.1:PORT`、`http://localhost:PORT`,開了區網的話再加區網網址)。沒有 Origin 的請求只接受帶本機權杖或桌面權杖的。這一條同時擋掉 CSRF。
- **檢查 Host**:`Host` 標頭不是上面那些網址就回 421,用來擋 DNS rebinding。
- **新安裝設密碼**:要求帶本機權杖。設定精靈從桌面 App 或本機打開時,由伺服器把一次性的設定碼放進網址,網頁拿這個碼去設密碼。
- **agent 寫入需要授權的動作**(例如 agent 自己停止追蹤暫存資料夾專案):改成要求本機權杖,不再只看是不是本機連線。
- **隱私專案再驗證一次(選用,見 Q6)**:讀隱私專案的內容時,要求這個登入狀態最近 N 分鐘內用過密碼、Face ID 或 Touch ID;Tailscale 免密碼的登入也要補一次。

---

## 3. 後端認證機制

### 3.1 維持「伺服器端 session」,不用 JWT

建議**繼續用現在的隨機權杖 + 伺服器端紀錄**,不換 JWT,理由如下:

- 管家只有一台伺服器、一個使用者,不需要 JWT 的「無狀態」好處。
- JWT 撤銷很麻煩;伺服器端紀錄刪掉一筆就登出一台裝置。
- 現在的程式已經是這樣,改動最小。

要改進的地方:

| 改什麼 | 為什麼 |
|---|---|
| `sessions.json` 只存權杖的 SHA-256,不存權杖本身 | 檔案外洩時不能直接拿來登入 |
| 每筆紀錄多存:登入方式(密碼/passkey/裝置金鑰)、裝置名稱、User-Agent、建立時間、最後使用時間、最近一次驗證時間 | 設定頁可以列出「已登入的裝置」並逐一登出;隱私專案的再驗證要用「最近一次驗證時間」 |
| 加「閒置過期」:超過 N 天沒用就失效(建議 14 天),絕對上限照舊 30 天 | 遺失的裝置不會一直有效 |
| 每次使用時更新「最後使用時間」,但最多每 10 分鐘寫一次檔 | 避免每個請求都寫磁碟 |
| 登入成功時一律發新權杖 | 防 session fixation(現在已經是這樣) |

### 3.2 密碼存放:scrypt 繼續用

- 現在的 `scrypt`(N=16384、r=8、p=1,Node 預設值)是 OWASP 認可的演算法,而且 Node 內建,不需要套件。
- argon2id 比較新,但要裝原生套件(`argon2`),會讓 Windows / 桌面 App 的打包變麻煩。**建議不換**。
- 可以把參數寫進雜湊字串(例如 `scrypt$N=32768,r=8,p=1$salt$hash`),之後要調高強度時,舊密碼在下次登入成功後自動重新雜湊。N 調到 32768 時要把 `maxmem` 設成 64 MB 以上。

### 3.3 新增的資料

`~/.agent-steward/credentials.json`(權限 0600),存放生物辨識用的公鑰:

```jsonc
{
  "webauthn": [
    {
      "id": "base64url 的 credential ID",
      "publicKey": "COSE 轉成的 SPKI PEM",
      "alg": -7,              // ES256
      "rpId": "mac.tailxxxx.ts.net",
      "signCount": 0,
      "name": "MacBook Air(Touch ID)",
      "createdAt": 0, "lastUsedAt": 0
    }
  ],
  "devices": [
    {
      "id": "隨機 ID",
      "publicKey": "Secure Enclave P-256 公鑰(SPKI PEM)",
      "name": "我的 iPhone",
      "createdAt": 0, "lastUsedAt": 0
    }
  ]
}
```

改密碼時:所有 session 照舊全部清掉;passkey 和裝置金鑰要不要一起清,見 Q8。

### 3.4 新增的 API

| 方法與路徑 | 要登入嗎 | 用途 |
|---|---|---|
| `POST /api/auth/webauthn/register/options` | 要 | 產生註冊用的 challenge |
| `POST /api/auth/webauthn/register` | 要 | 驗證並存下新的 passkey |
| `POST /api/auth/webauthn/login/options` | 不用 | 產生登入用的 challenge |
| `POST /api/auth/webauthn/login` | 不用 | 驗證簽章,成功就發 cookie |
| `POST /api/auth/device/register` | 要 | iOS App 登記 Secure Enclave 公鑰 |
| `POST /api/auth/device/challenge` | 不用 | 發給 App 一個 challenge |
| `POST /api/auth/device/login` | 不用 | 驗證簽章,成功就發 cookie |
| `GET /api/auth/sessions`、`DELETE /api/auth/sessions/:id` | 要 | 列出、登出已登入的裝置 |
| `GET/DELETE /api/auth/credentials[/:id]` | 要 | 列出、刪除 passkey 與裝置金鑰 |

challenge 都是 32 bytes 隨機值,只存在記憶體,2 分鐘失效、用過一次就刪。登入相關的端點和密碼登入共用同一套失敗次數限制。

---

## 4. 網頁端:WebAuthn(Touch ID / passkey)

### 4.1 什麼時候能用

WebAuthn 只在「安全環境」能用:HTTPS,或 `localhost` / `127.0.0.1`。

| 入口 | WebAuthn | 說明 |
|---|---|---|
| Tailscale serve(`https://xxx.ts.net`) | ✅ | 主要對象。RP ID 用 ts.net 主機名(不含 port) |
| 本機 `http://127.0.0.1:8791`(桌面 App 打開的) | ⚠️ 可以但沒必要 | 本機本來就能用桌面權杖或本機權杖;而且 `localhost` 註冊的 passkey 和 ts.net 的不通用 |
| 區網 `http://192.168.x.x:8791` | ❌ | 不是 HTTPS,瀏覽器不給用 → 只能輸入密碼 |

RP ID 綁網域:同一把 passkey 只能在註冊時的網域用。Tailscale 機器改名或換 tailnet 時,passkey 會失效,要重新註冊(密碼照舊可用)。

### 4.2 Mac 與其他平台的支援

| 環境 | 支援情況 |
|---|---|
| Mac + Touch ID(Apple 晶片筆電、有 Touch ID 的 Magic Keyboard) | Safari、Chrome、Edge、Firefox 都支援。Safari 存進 iCloud 鑰匙圈,同一個 Apple 帳號的裝置之間會同步 |
| Mac 沒有 Touch ID(Mac mini、iMac 用一般鍵盤) | 可以用 iPhone 掃 QR 碼(hybrid / 跨裝置驗證),或用 macOS 登入密碼。不想這樣就輸入管家密碼 |
| Windows(Windows Hello 臉部、指紋、PIN) | Chrome、Edge 支援 |
| iPhone / iPad 的 Safari | 支援 Face ID,passkey 從 iCloud 鑰匙圈同步過來 |
| iOS App 內嵌的 WKWebView | ❌ 一般 App 的 WKWebView 不能呼叫 WebAuthn(只有瀏覽器類 App 有權限)→ App 用第 5 節的做法 |

網頁在顯示按鈕前先檢查 `window.PublicKeyCredential` 和 `PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable()`,不支援就不顯示「用 Touch ID 登入」。

### 4.3 註冊流程(已登入後,在 設定 → 存取 按「新增 Touch ID / passkey」)

```mermaid
sequenceDiagram
    participant U as 使用者
    participant B as 瀏覽器
    participant S as 管家伺服器
    U->>B: 按「新增 Touch ID」
    B->>S: POST /api/auth/webauthn/register/options(帶 cookie)
    S-->>B: challenge、rp.id、user.id、excludeCredentials、alg=[-7,-257]
    B->>U: 系統跳出 Touch ID
    U-->>B: 按指紋
    B->>S: POST /api/auth/webauthn/register(clientDataJSON、attestationObject)
    S->>S: 檢查 type、challenge、origin、rpIdHash、UP/UV 旗標,取出公鑰
    S-->>B: 存好了
```

註冊參數:

- `authenticatorSelection: { residentKey: "preferred", userVerification: "required" }`(一定要生物辨識或裝置密碼,不能只按一下)
- `attestation: "none"`:不檢查是哪家硬體。個人工具不需要,也省掉驗證憑證鏈的程式碼。

### 4.4 登入流程

```mermaid
sequenceDiagram
    participant U as 使用者
    participant B as 瀏覽器
    participant S as 管家伺服器
    B->>S: GET /api/auth/status
    S-->>B: 沒登入,hasPasskey=true
    B->>U: 顯示「用 Touch ID 登入」與密碼欄
    U->>B: 按 Touch ID 按鈕
    B->>S: POST /api/auth/webauthn/login/options
    S-->>B: challenge、rpId、userVerification=required
    B->>U: 系統跳出 Touch ID
    U-->>B: 按指紋
    B->>S: POST /api/auth/webauthn/login(credential id、authenticatorData、clientDataJSON、signature)
    S->>S: 找公鑰、檢查 challenge/origin/rpIdHash/UV、用公鑰驗簽章、檢查 signCount
    S-->>B: Set-Cookie steward_session(和密碼登入一樣)
```

登入成功後的 cookie 和密碼登入的完全一樣,後面的程式(包含終端機、程式碼頁)都不用改。

### 4.5 伺服器端驗證怎麼做(不用框架)

有兩個選擇:

- **A. 自己寫(建議)**:只支援 `attestation: "none"` 加 ES256 / RS256,需要的東西都在 `node:crypto` 裡:
  - 一個很小的 CBOR 解碼器(只要解 map、bytes、整數、字串,約 80 行),用來讀 `attestationObject` 和 COSE 公鑰。
  - COSE 公鑰轉成 JWK,再用 `crypto.createPublicKey({ key: jwk, format: "jwk" })`。
  - 簽章用 `crypto.verify("sha256", authData ‖ sha256(clientDataJSON), { key, dsaEncoding: "der" }, sig)`。
  - 預估 250–350 行加測試。可以拿 W3C 規格與 SimpleWebAuthn 公開的測試向量當單元測試。
- **B. 用 `@simplewebauthn/server`**:輕量、沒有原生相依,但會多幾個傳遞相依(CBOR、ASN.1 相關套件)。比較不容易寫錯,代價是多一個要跟版本的套件。

專案目前只有 4 個執行期相依,所以建議 A;要選 B 也可以,見 Q9。

---

## 5. iOS / iPadOS App:Face ID

### 5.1 為什麼不在 App 裡直接用 passkey

iOS 的原生 passkey(`ASAuthorizationPlatformPublicKeyCredentialProvider`)要求 App 的 entitlement 寫死 `webcredentials:<網域>`,而且那個網域要放 `apple-app-site-association` 檔案。每個使用者的管家網址都不一樣(各自的 ts.net),上架的 App 沒辦法事先列出所有網域,所以**不可行**。

改用下面兩層,都只靠 Apple 內建的 `LocalAuthentication` 和 Secure Enclave。

### 5.2 第一層:Face ID 解鎖 App(App lock)

最簡單、最快能做。伺服器完全不用改。

- 設定新增「用 Face ID 鎖定 App」(預設關,見 Q4)與「離開多久後要重新解鎖」(立即 / 1 分鐘 / 5 分鐘 / 15 分鐘)。
- App 進背景時記下時間;回到前景時超過設定的時間,就先蓋上鎖定畫面,再呼叫:

```swift
let ctx = LAContext()
ctx.localizedFallbackTitle = "輸入管家密碼"
ctx.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: "解鎖專案管家") { ok, err in … }
```

- `.deviceOwnerAuthentication` 在 Face ID 失敗時會讓使用者輸入手機密碼;不想允許手機密碼就改用 `.deviceOwnerAuthenticationWithBiometrics`,再自己提供「輸入管家密碼」(見 Q5)。
- App 切到 App 切換器時,畫面要先蓋上模糊或貓咪圖,避免縮圖露出內容。

和現有程式的整合點:

| 位置 | 要做的事 |
|---|---|
| `StewardApp.swift` 的 `scenePhase` 監看(第 63 行附近) | 進背景記時間;回前景判斷要不要鎖 |
| `AppModel.Phase` | 新增 `.locked`;`RootView` 依它顯示新的 `LockView`(和 `LoginView` 同一層) |
| `Info.plist` | 加 `NSFaceIDUsageDescription`(中英文放 `InfoPlist.xcstrings`) |
| 設定 → 存取(原生設定頁) | 加開關與時間選項,存在 `UserDefaults`;示範模式也要能顯示 |
| 推播 / 通知擴充 `StewardNotify` | 不受影響(通知內容本來就依隱私規則處理) |
| Apple Watch(`WatchBridge`) | iPhone App 鎖住時,手錶送來的操作(核准派工等)要不要擋,見 Q7 |
| `WebViews.swift` 的 WKWebView | 鎖住時一併蓋住;不需要清 cookie |

**限制**:這一層只保護「在手機上打開 App」。cookie 還是在手機裡,伺服器不知道有沒有通過 Face ID,所以它不能當作隱私專案的再驗證依據。

### 5.3 第二層:Secure Enclave 裝置金鑰(用 Face ID 換登入)

想要「每次登入或看隱私專案,伺服器都確認是本人」時再做。做法和 WebAuthn 一樣是 challenge / 簽章,只是金鑰由 App 自己管:

1. 使用者用密碼登入成功後,App 問「要不要以後用 Face ID 登入?」。
2. 同意就在 Secure Enclave 產生一把 P-256 私鑰,存取條件是 `SecAccessControl(.privateKeyUsage, .biometryCurrentSet)`。私鑰拿不出來,而且換了 Face ID(加了一張臉)就失效。
3. 把公鑰送到 `POST /api/auth/device/register`,伺服器記在 `credentials.json`。
4. 之後要登入時:App 拿 challenge → `SecKeyCreateSignature(.ecdsaSignatureMessageX962SHA256)` 簽名(系統跳 Face ID)→ 送到 `/api/auth/device/login` → 伺服器用 `crypto.verify` 驗簽 → 發 cookie。

```mermaid
sequenceDiagram
    participant A as iOS App
    participant SE as Secure Enclave
    participant S as 管家伺服器
    A->>S: POST /api/auth/device/challenge(device id)
    S-->>A: challenge(2 分鐘有效)
    A->>SE: 用私鑰簽 challenge + 網址 + device id
    SE->>SE: 跳 Face ID
    SE-->>A: 簽章
    A->>S: POST /api/auth/device/login
    S->>S: 用登記的公鑰驗簽章
    S-->>A: Set-Cookie steward_session
```

App 已經有使用鑰匙圈的程式(`PushCrypto.swift`),可以照它的寫法。cookie 也可以改成每次打開 App 都重新用 Face ID 換新的、有效期較短的(例如 12 小時)。這樣手機被拿走、又被解開時,攻擊者還是要過 Face ID。

### 5.4 舊的 `ios-app/`(Tauri)

`ios-app/` 是舊的 Tauri 版,目前上架的是 `ios-native/`。這份設計只處理 `ios-native/`。

---

## 6. 沒有生物辨識時(fallback)

一律回到**輸入管家密碼**,現在的 `LoginView` 和網頁登入表單都保留。

| 情況 | 處理 |
|---|---|
| 瀏覽器不支援 WebAuthn,或走區網 http | 不顯示 Touch ID 按鈕,只顯示密碼欄 |
| 使用者取消 Touch ID / 驗證失敗 | 停在登入畫面,密碼欄已經在旁邊 |
| passkey 被刪了(換 tailnet、清了鑰匙圈) | 伺服器回「找不到這把金鑰」,提示用密碼登入後重新新增 |
| iPhone 沒設 Face ID、Face ID 被鎖(失敗太多次) | `LAContext` 回錯誤 → 顯示「輸入管家密碼」 |
| 換了 Face ID(`biometryCurrentSet` 失效) | 第二層的金鑰失效 → 用密碼登入,App 再問一次要不要重新設定 |
| 忘記管家密碼 | 只能在這台電腦上重設:`steward password reset`(讀本機權杖),或刪掉設定裡的 `passwordHash` 後用本機設定一次 |

---

## 7. 安全性注意事項

### 7.1 防暴力破解

現在的限制是「同一個來源錯 5 次鎖 5 分鐘」,鎖完歸零重算。也就是說,一天最多還是能試大約 1,440 次。建議:

- 每個來源的鎖定時間逐次加倍:5 分 → 10 分 → 20 分……上限 1 小時,24 小時沒錯才歸零。
- 再加一個全域上限:所有來源合計 1 小時錯 20 次,就全部的密碼登入暫停 15 分鐘(passkey、裝置金鑰登入不受影響,所以本人還進得來)。
- 失敗紀錄寫進檔案,重開管家不會歸零。
- 連續失敗時送一則通知(「有人一直輸錯密碼」),走現有的推播,內容不帶 IP 以外的資訊。
- 經 Tailscale 時用 `X-Forwarded-For` 當來源(現在已經這樣),只在連線真的來自本機時相信它。

### 7.2 登入狀態過期

| 項目 | 建議值 | 備註 |
|---|---|---|
| 絕對過期 | 30 天(現在的值) | Q2 |
| 閒置過期 | 14 天 | Q2 |
| 隱私專案再驗證 | 15 分鐘內驗證過 | Q6 |
| challenge | 2 分鐘、只能用一次 | |
| 改密碼 | 清掉所有登入狀態(現在的行為) | Q8:passkey 要不要一起清 |

### 7.3 HTTPS

- Tailscale serve 已經是 HTTPS(憑證由 Tailscale 自動管理),建議當作遠端存取的唯一推薦方式。
- **區網模式是 http**:密碼和 cookie 在 Wi-Fi 上是明文,同網路的人可以側錄。建議設定頁開區網時顯示警告,而且區網登入的 session 有效期縮短(例如 1 天),見 Q10。
- cookie 在 HTTPS 時已經加 `Secure`;建議同時把名稱改成 `__Host-steward_session`(要求 Secure、Path=/、不能帶 Domain),http 入口維持舊名稱。

### 7.4 其他

- 所有比對權杖與雜湊的地方都用 `timingSafeEqual`(現在已經是)。
- 登入相關的回應都加 `cache-control: no-store`(現在已經是)。
- `sessions.json`、`credentials.json`、`local-token` 權限 `0600`;寫入用暫存檔再改名。
- 紀錄檔不能寫密碼、權杖、challenge 和簽章。
- Tailscale 免密碼:現在只要裝置是個人 OS 就放行。手機被別人拿到又解開鎖時,對方就能直接進管家。這是決定「要不要每次都要 Face ID」的關鍵,見 Q1。

---

## 8. 分階段計畫與工作量

工作量以「一個 agent 實作 + Claude 驗收」估算,包含測試。

| 階段 | 內容 | 改動範圍 | 預估 |
|---|---|---|---|
| **P0 補洞** | 本機權杖(伺服器、`steward` 指令、hook、MCP、桌面 App)、用路徑提問的隱私判斷(2.3)、Origin / Host 檢查、新安裝設密碼要權杖、session 只存雜湊、防暴力破解加強 | `terminal-auth.ts`、`server.ts`、`steward.ts`、`agent-cli.ts`、整合設定、桌面 App、測試 | 1–1.5 天 |
| **P1 iOS Face ID 鎖** | 第 5.2 節:鎖定畫面、設定開關、App 切換器遮罩、手錶的處理 | `ios-native/Steward`(StewardApp、AppModel、新 LockView、設定頁、字串)、UI 測試 | 1 天 |
| **P2 網頁 WebAuthn** | 第 4 節:註冊/登入 API、CBOR 與 COSE 解析、網頁按鈕、設定頁管理 passkey、已登入裝置清單 | 新 `src/webauthn.ts`、`server.ts`、`web/index.html`、i18n、測試 | 2–3 天 |
| **P3 iOS 裝置金鑰** | 第 5.3 節:Secure Enclave 金鑰、伺服器 device API、短效 cookie | `ios-native/Steward`、`src/` 新端點、測試 | 1.5–2 天 |
| **P4 隱私專案再驗證** | 第 2.4 節最後一條:讀隱私專案內容要近期驗證過,網頁跳 Touch ID / 密碼,App 跳 Face ID | `server.ts` 隱私專案相關路由、網頁、App | 1 天 |

建議順序:**P0 → P1 → P2 → P3 → P4**。

- P0 不管其他怎麼決定都該做,而且狀態裡已經列為待修。
- P1 最快讓使用者在手機上感受到 Face ID。
- P2、P3 讓伺服器真的知道「本人剛驗證過」,P4 要靠它們。
- iOS 的 P1、P3 要等下一次送審。可以和「App 圖示 badge 顯示」排在同一版(例如 1.2.0)。
- 公開軟體要能選語言:所有新字串都要有繁中和英文。

---

## 9. 還沒決定的問題

1. **密碼要不要加複雜度要求?** 目前維持至少 8 個字。建議改成至少 12 個字、不限字元種類,並擋常見弱密碼清單。
2. **改密碼時,passkey 和 iPhone 的裝置金鑰要一起清掉嗎?** 目前:清掉所有登入狀態,保留金鑰;設定頁有「登出其他所有裝置」。
3. **區網(http)模式怎麼處理?** 目前繼續允許,只能用密碼。可以再加警告、縮短區網登入的有效期,或改成只允許 Tailscale HTTPS。
4. **本機權杖什麼時候改成強制?** 目前是過渡期:沒帶權杖的本機請求照樣放行並記警告。建議下一個版本把 `access.requireLocalToken` 預設改成開啟。

## 10. 已經決定的事與實作狀態

2026-12-06 決定:

| 項目 | 決定 |
|---|---|
| Tailscale 免密碼 | **拿掉**。每台裝置、瀏覽器都要登入 |
| 登入狀態 | 30 天;閒置 14 天就失效 |
| 網頁 | 每次打開(新分頁、重開瀏覽器),或同一個分頁 15 分鐘沒有操作,都要用 Touch ID 或密碼解鎖 |
| iPhone / iPad App | 從頭打開,或離開超過 1 分鐘,要用 Face ID 解鎖(預設開);失敗可以用 iPhone 密碼,也可以輸入管家密碼 |
| 範圍 | P0、P1、P2、P3 全做;P4(隱私專案再驗證)已經被「每次都要近期解鎖」涵蓋,不另做 |
| WebAuthn 驗證 | 自己寫(`src/webauthn.ts`),不加套件 |
| 多裝置 | 不限數量;設定頁列出已登入的裝置,可以逐一登出 |
| Apple Watch | iPhone 上的管家鎖定時,手錶顯示「請在 iPhone 上解鎖管家」 |

### 10.1 兩層狀態:登入與解鎖

| 層級 | 意思 | 期限 | 怎麼取得 |
|---|---|---|---|
| 登入 | 這台裝置被記住 | 30 天、閒置 14 天 | 密碼、passkey、iOS 裝置金鑰 |
| 解鎖 | 本人剛剛驗證過 | 15 分鐘,只有使用者有操作時才延長 | Touch ID / Face ID(passkey)、Face ID(裝置金鑰)、密碼 |

- 伺服器只在請求帶 `X-Steward-Active: 1` 時延長解鎖。網頁在使用者最近 1 分鐘有輸入時才帶,每分鐘補一次心跳;背景請求(SSE、輪詢)不帶。
- 沒解鎖時,API、程式碼頁、終端機回 `401 { locked: true }`;沒登入回 `401 { login: true }`。
- 不受解鎖限制:`/api/health`、`/api/clientlog`、`/api/auth/*`、帶本機權杖的 agent 整合、桌面 App 的權杖、`/dav/*`。
- 網頁的「每個新分頁都要解鎖」由前端判斷(`sessionStorage`),伺服器端的 15 分鐘負責擋真正的存取。

### 10.2 和原設計不同的地方

- **沒有 Origin 的請求不擋**:瀏覽器跨站送請求時一定會帶 Origin,所以沒有 Origin 的是原生 App 或 CLI,照常檢查登入與解鎖;只有 `Sec-Fetch-Site` 標明跨站時才擋。
- **iOS App 同時做第一層和第二層**:Face ID 通過後,一定用 Secure Enclave 的裝置金鑰向伺服器解鎖,伺服器才知道是本人。
- **桌面 App 改開 `http://localhost:<port>/`**:WebAuthn 的網域不能是 IP。
- **第一次設定密碼**:要本機權杖、設定碼或本機登入。
- **本機連線不等於本人(2026-12-28)**:同一台電腦的其他帳號也連得到 `127.0.0.1`,所以拿掉所有「本機就放行」的規則:
  - agent 用的 API 一律要本機權杖,不再有過渡期。
  - 還沒設密碼時,App 或 `steward board` 用權杖換一次性票券(60 秒、只能用一次),網頁再用票券登入。
  - 網頁終端機的 ttyd 在 macOS 和 Linux 改聽 `~/.agent-steward/run/ttyd.sock`,資料夾只有本人能進;Windows 仍用本機連接埠,但認證標頭的名稱每次啟動都隨機產生。
  - `~/.agent-steward` 的權限設為 0700,其他帳號不能直接讀檔。

### 10.3 實作狀態

| 任務 | 內容 | 狀態 |
|---|---|---|
| 1 | 後端:本機權杖、拿掉 Tailscale 免密碼、登入/解鎖兩層、Origin/Host、防暴力破解、用路徑提問的隱私判斷 | 完成(af88b28) |
| 2 | 網頁:鎖定畫面、Touch ID / passkey、設定頁管理 passkey 與已登入裝置 | 完成(734577c) |
| 3A | 伺服器:iOS 裝置金鑰登入 `/api/auth/device/*` | 完成(02abaee) |
| 3B | iOS:Face ID 解鎖、Secure Enclave 金鑰、WKWebView 帶登入、手錶提示 | 完成 |
| 4 | 文件、部署、下一版 App 送審 | 進行中 |

部署注意:拿掉 Tailscale 免密碼之後,每台裝置第一次都會被要求登入。已上架的舊版 App 不會送 `X-Steward-Active`,大約每 15 分鐘會要求輸入一次密碼,要等新版 App 上架才會改善。
