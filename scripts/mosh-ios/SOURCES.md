# iOS mosh 用戶端的原始碼

這兩個套件只用於編譯 iOS App，不屬於安裝程式的元件清單。
建置指令是 `sh scripts/build-mosh-ios.sh`。腳本使用以下固定版本，下載後和使用快取時都會核對 SHA-256。

| 套件 | 版本 | 壓縮檔大小 | SHA-256 | 授權 |
| --- | --- | ---: | --- | --- |
| mosh | 1.4.0 | 393465 bytes | `872e4b134e5df29c8933dff12350785054d2fd2839b5ae6b5587b14db1465ddd` | GPL-3.0-or-later |
| protobuf | 21.12（C++ 版本號 3.21.12） | 7649074 bytes | `2c6a36c7b5a55accae063667ef3c55f2642e67476d96d355ff0acb13dbb47f09` | BSD-3-Clause |

## mosh 1.4.0

- 原始碼：https://github.com/mobile-shell/mosh/releases/download/mosh-1.4.0/mosh-1.4.0.tar.gz
- 核對依據：Debian 官方 `mosh_1.4.0-1.dsc` 的 orig tarball SHA-256，與 GitHub 下載檔相同；此依據由 Claude Code 核對後提供。
- 上游授權見壓縮檔內的 `COPYING`、`COPYING.iOS`。建置時將授權檔一併放入 xcframework。

## protobuf 21.12

- 原始碼：https://github.com/protocolbuffers/protobuf/releases/download/v21.12/protobuf-all-21.12.tar.gz
- 核對依據：Homebrew 官方 `protobuf@21` formula 的 SHA-256，與 GitHub 下載檔相同；此依據由 Claude Code 核對後提供。
- 授權見壓縮檔內的 `LICENSE`。

## 編譯方式

protobuf 使用壓縮檔附帶的 configure 和 Makefile。主機的 protoc 只用來產生 mosh 的三組 protobuf 原始檔；xcframework 只包含 protobuf-lite。

mosh 使用這個資料夾的最小 config.h 及 Makefile，直接以 Xcode clang++ 編譯。不執行 mosh configure，不依賴 pkg-config、OpenSSL、terminfo 或 ncurses。加密使用上游的 Apple CommonCrypto 路徑，並保留原有的加密協定。

0001-ios-library.patch 將用戶端改為使用獨立的輸入、輸出及控制 socketpair。網路處理和輸出回呼各有一個背景執行緒；Swift 包裝把回呼轉到主佇列。停止時會等待兩個執行緒結束。控制通道傳遞大小變更，不讀取終端機大小或安裝訊號處理器。Display 固定使用 xterm-256color 能力。

時間快取和壓縮緩衝區各執行緒獨立；封包計數器以互斥鎖保護。0002-utf8-without-locale.patch 使用內建 UTF-8 解碼、編碼與 macOS en_US.UTF-8 字寬區間表，讓用戶端不依賴系統語系；表由 gen-wcwidth.c 產生，建置時直接使用已產生的 mosh_wcwidth_table.h。測試開關 STEWARD_MOSH_TEST_C_LOCALE=1 只讓 mosh 工作執行緒使用 C 語系，不變更 App 的全域語系。

## C 與 Swift 介面

MoshClient.h 是 xcframework 的公開標頭，module.modulemap 提供 Swift 的 `import Mosh`。App 另外連結系統的 libc++ 與 zlib。MoshSession 只包裝連線、輸入、輸出、調整大小及停止，不包含畫面或 App 流程。

C 回呼的位元組只在回呼期間有效，呼叫端必須複製。每個 handle 的 API 呼叫需要序列化；不要在 C 回呼內直接停止該 handle。Swift 包裝會複製資料，將輸出及狀態 closure 排到主佇列，並在停止時取消尚未送出的回呼。C 的 stop 會等待兩個工作執行緒結束，返回後不能再使用同一個 handle；Swift 的 stop 可以重複呼叫。

## P0 端對端測試

先完成建置，再透過 sim-lock 執行：

```sh
sim-lock status
sim-lock run --name "agent-steward:mosh-p0" -- sh scripts/run-mosh-p0-test.sh
```

腳本預設使用 iPhone 17 與第一台可用且已關機的 iPad；可用 `--iphone` 和 `--ipad` 指定名稱。它先編譯測試並完成模擬器開機，再為每台啟動新的 localhost mosh-server，並在結束時收掉自己的伺服器和模擬器。它只使用原本關機的模擬器。單次 xcodebuild test 的上限是 20 分鐘。連線金鑰只透過測試環境變數傳遞，不放在命令列或輸出中。

MoshP0Tests 需要在 10 秒內收到遠端 shell 算出的 P0_42；接著確認調整大小後的 stty size 回覆，再檢查 stop 返回後沒有回呼。未提供 MOSH_PORT 時，這個新測試會跳過；測試腳本會把跳過視為失敗，避免把未連線的結果當成端對端測試通過。
