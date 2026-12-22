# Third-party notices

agent-steward itself is released under the GNU General Public License, version 3 or any later version (GPL-3.0-or-later). See [LICENSE](LICENSE) for the full license and [COPYRIGHT](COPYRIGHT) for the copyright notice. The installer also downloads the components below. Each one keeps its own license. Every download uses a pinned version, and the installer checks it against a pinned SHA-256 before using it. The versions and checksums are listed in [`components.json`](components.json).

中文說明：專案管家本身依 GNU 通用公眾授權條款第 3 版或之後的版本（GPL-3.0-or-later）授權。授權全文見 [LICENSE](LICENSE)，著作權聲明見 [COPYRIGHT](COPYRIGHT)。安裝程式另外會下載下列元件，各自沿用原本的授權；每個下載都固定版本，並在使用前比對 SHA-256。版本與檢查碼記在 `components.json`。

## Components the installer downloads

| Component | Version | License | Downloaded from |
|---|---|---|---|
| [Node.js](https://nodejs.org) | 24.22.2 (only when no Node.js 22.6 or newer is installed) | MIT, plus the licenses of its bundled dependencies ([LICENSE](https://github.com/nodejs/node/blob/v24.22.2/LICENSE)) | nodejs.org |
| [herdr](https://github.com/hao-github-0216/herdr), modified build | steward-v0.9.5-1 | Apache-2.0 ([full text](licenses/herdr-LICENSE.txt)) | github.com/hao-github-0216/herdr releases |
| [ttyd](https://github.com/tsl0922/ttyd) | 1.7.7 (Linux and Windows; macOS uses Homebrew) | MIT ([full text](licenses/ttyd-LICENSE.txt)) | github.com/tsl0922/ttyd releases |
| npm dependencies of agent-steward | as locked in `package-lock.json` | see each package | registry.npmjs.org |

## JavaScript bundled with the web interface

The pairing dialog generates QR codes locally in the browser with **qrcode-generator 2.0.4** by Kazuhiko Arase, licensed under the MIT License. The bundled file is [`web/vendor/qrcode.js`](web/vendor/qrcode.js), copied without changes from `package/dist/qrcode.js` in the official npm release, obtained with `npm pack qrcode-generator@2.0.4 --ignore-scripts`. The browser does not download this library from a CDN or send the pairing link to a QR service.

- Upstream: https://github.com/kazuhikoarase/qrcode-generator
- Official npm archive: https://registry.npmjs.org/qrcode-generator/-/qrcode-generator-2.0.4.tgz
- SHA-256 of the npm archive: `02e2e18a99a90b02dad940851f59b7c3c5fd1ab79cbdece8595cb06328878159`
- SHA-256 of `web/vendor/qrcode.js`: `79ec86f82856005b1c887905cfccfcfbec3821ca61c7fd5a952faa5f778f791c`

中文說明：配對對話框使用 Kazuhiko Arase 的 qrcode-generator 2.0.4，在瀏覽器本地產生 QR code。此元件採 MIT 授權，檔案直接取自 npm 官方發佈套件，沒有修改。瀏覽器不會從 CDN 下載此元件，也不會把配對連結送到外部 QR 服務。上方列出來源與 SHA-256。

### qrcode-generator — MIT License

Copyright (c) 2009 Kazuhiko Arase

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.

## Components downloaded only when you turn on a plugin

| Component | Version | License | Downloaded from |
|---|---|---|---|
| [uv](https://github.com/astral-sh/uv) (Jupyter notebook plugin) | 0.13.7 | MIT OR Apache-2.0 | github.com/astral-sh/uv releases |
| Python packages: ipykernel, numpy, pandas, matplotlib (Jupyter notebook plugin) | 7.4.0, 2.5.4, 3.1.1, 3.11.2 | BSD-3-Clause (ipykernel, numpy, pandas); Matplotlib License, PSF-based (matplotlib) | pypi.org |
| [TinyTeX](https://github.com/rstudio/tinytex-releases) (LaTeX plugin) | v2026.11 | MIT for TinyTeX itself; each TeX Live package keeps its own license | github.com/rstudio/tinytex-releases |

## Components bundled in the desktop App (macOS and Windows)

The desktop App does not download these components at install time. They ship inside the App, and the build checks each download against the SHA-256 pinned in `components.json` before bundling it.

| Component | Version | License |
|---|---|---|
| Node.js official binary | 24.22.2 | MIT, plus the licenses of its bundled dependencies |
| herdr, modified build | steward-v0.9.5-1 | Apache-2.0 |
| ttyd | 1.7.7 (on macOS, built from source by this project's `build-ttyd-macos` workflow) | MIT |
| Libraries linked into the macOS ttyd: json-c, libuv, mbedtls, libwebsockets | see `licenses/ttyd/LICENSES` in the App | MIT (json-c, libuv, libwebsockets); Apache-2.0 (mbedtls) |
| agent-steward and its npm dependencies | as locked in `package-lock.json` | GPL-3.0-or-later for agent-steward; see each package |
| Rust crates compiled into the App, including Tauri | as locked in `desktop/src-tauri/Cargo.lock` | listed per crate in `licenses/rust/README.md` in the App |

The full license texts are in the App's `licenses` folder. On macOS it is `Agent Steward.app/Contents/Resources/licenses/`. On Windows it is the `licenses` folder inside the install folder. The App's menu item "About and third-party licenses" opens this file from that folder. The Rust crate list is generated at build time from `cargo metadata`. It copies each crate's own license files. When a crate ships no license file, the list shows the license declared in its metadata.

中文說明：桌面 App 不會在安裝時下載東西，上表的元件直接包在 App 裡；打包時每個下載都比對 `components.json` 裡固定的 SHA-256。各元件的授權全文放在 App 的 `licenses` 資料夾：Mac 在 `Agent Steward.app/Contents/Resources/licenses/`，Windows 在安裝資料夾的 `licenses` 底下，App 選單的「關於與第三方授權」會打開資料夾裡的這份說明。編進 App 的 Rust 套件清單在建置時從 `cargo metadata` 產生，並附上各套件自己的授權檔；套件本身沒附授權檔時，清單會列出它在 metadata 裡標示的授權。

## Components in the iOS App

The iOS App bundles the following components. Their full license texts are available in Settings → About → Licenses, together with the GNU GPLv3 text for agent-steward and a link to this repository.

| Component | Version | License | Source |
|---|---|---|---|
| mosh | 1.4.0 | GPL-3.0-or-later ([full text](ios-native/Steward/Licenses/GPL-3.0.txt)), with the upstream [COPYING.iOS statement](ios-native/Steward/Licenses/mosh-COPYING.iOS.txt) about App Store distribution | [mobile-shell/mosh](https://github.com/mobile-shell/mosh/tree/mosh-1.4.0) |
| protobuf-lite | 21.12 | BSD-3-Clause ([full text](ios-native/Steward/Licenses/protobuf-BSD-3-Clause.txt)) | [protocolbuffers/protobuf](https://github.com/protocolbuffers/protobuf/tree/v21.12) |
| SwiftTerm | 1.99.6 | MIT ([full text](ios-native/Steward/Licenses/SwiftTerm-LICENSE.txt)) | [migueldeicaza/SwiftTerm](https://github.com/migueldeicaza/SwiftTerm/tree/v1.99.6) |
| SwiftMath | 1.7.3 | MIT ([full text](ios-native/Steward/Licenses/SwiftMath-LICENSE.txt)) | [mgriebling/SwiftMath](https://github.com/mgriebling/SwiftMath/tree/1.7.3) |

The corresponding source for the iOS App is in this repository. For mosh and protobuf, [`scripts/build-mosh-ios.sh`](scripts/build-mosh-ios.sh) downloads the pinned upstream source archives and verifies their checksums. The iOS build files and source changes are in [`scripts/mosh-ios/`](scripts/mosh-ios/), including [`0001-ios-library.patch`](scripts/mosh-ios/0001-ios-library.patch). These files provide the upstream source locations, the modifications to mosh, and the instructions needed to rebuild the bundled library as part of the GPL corresponding source. SwiftTerm and SwiftMath are pinned in [`ios-native/project.yml`](ios-native/project.yml).

The mosh copyright holders state in `COPYING.iOS` that they will not pursue a license violation caused solely by a conflict between GPLv3 and Apple's App Store terms, provided that distribution complies with the GPL in all other respects, including providing source code and the license text.

中文說明：iOS App 內含上表的元件。設定 → 關於 → 授權可查看各元件的授權全文、專案管家的 GPLv3 全文與原始碼連結。為了依 GPL 提供對應原始碼，本專案保留了固定版本的上游原始碼下載網址、檢查碼、建置腳本及所有 iOS 修改：`scripts/build-mosh-ios.sh` 下載並驗證 mosh 與 protobuf 原始碼，`scripts/mosh-ios/` 包含建置所需的檔案與 `0001-ios-library.patch`。mosh 的 `COPYING.iOS` 聲明只涵蓋 App Store 條款與 GPLv3 的衝突，其他 GPL 要求仍須遵守。

## About the modified herdr build

agent-steward uses a modified build of [herdr](https://github.com/herdrdev/herdr), which is licensed under the Apache License 2.0. The modified build is published at [hao-github-0216/herdr](https://github.com/hao-github-0216/herdr). It is based on upstream herdr v0.9.5 and adds two commits:

- Tasks, an inspector, file preview, and menu commands that agent-steward uses. These changes cover the shell client, the API and its schema, the CLI, platform helpers, and the integrations, and they come with new tests.
- A release workflow that builds herdr for macOS, Linux, and Windows.

Upstream herdr does not ship a NOTICE file. The full Apache License 2.0 text is in [licenses/herdr-LICENSE.txt](licenses/herdr-LICENSE.txt). For the exact changes, compare `v0.9.5` with `steward-v0.9.5-1` in that repository.

## Data and privacy

agent-steward and its installer do not send usage data or analytics anywhere. During installation, the network is used only to reach GitHub (agent-steward's own releases and the latest-version lookup) and the sources listed above.
