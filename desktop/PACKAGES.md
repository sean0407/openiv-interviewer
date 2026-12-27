# 桌面 App 用的套件

全部來自官方來源（crates.io 或作者自己的 GitHub），免費、可商用。實際版本以 `Cargo.lock` 為準；改版本時一起改這張表。

| 套件 | 版本 | 用在哪裡 | 來源 | 授權 |
|---|---|---|---|---|
| interview-audio | commit 05df776 | 收音、本機辨識 | https://github.com/sean0407/interview-audio | MIT 或 Apache-2.0 |
| tauri | 2.13.1 | 視窗與指令 | https://github.com/tauri-apps/tauri | Apache-2.0 或 MIT |
| tauri-build | 2.8.1 | 編譯時產生權限 | https://github.com/tauri-apps/tauri | Apache-2.0 或 MIT |
| keyring | 4.2.0 | 系統的鑰匙圈 | https://github.com/open-source-cooperative/keyring-rs | MIT 或 Apache-2.0 |
| objc2 | 0.6.5 | 收音時不讓 Mac 睡著 | https://github.com/madsmtm/objc2 | MIT |
| objc2-foundation | 0.3.2 | 同上 | https://github.com/madsmtm/objc2 | MIT |
| ureq | 3.6.1 | HTTP | https://github.com/algesten/ureq | MIT 或 Apache-2.0 |
| chacha20poly1305 | 0.11.0 | 還沒送出的句子加密 | https://github.com/RustCrypto/AEADs | Apache-2.0 或 MIT |
| sha2 | 0.11.3 | 登入的雜湊與核對碼 | https://github.com/RustCrypto/hashes | MIT 或 Apache-2.0 |
| getrandom | 0.4.4 | 亂數 | https://github.com/rust-random/getrandom | MIT 或 Apache-2.0 |
| base64 | 0.23.1 | 編碼 | https://github.com/marshallpierce/rust-base64 | MIT 或 Apache-2.0 |
| uuid | 1.30.0 | 句子的編號 | https://github.com/uuid-rs/uuid | Apache-2.0 或 MIT |
| strsim | 0.11.1 | 術語修正 | https://github.com/rapidfuzz/strsim-rs | MIT |
| time | 0.3.55 | 讀時間 | https://github.com/time-rs/time | MIT 或 Apache-2.0 |
| serde | 1.0.230 | 資料轉換 | https://github.com/serde-rs/serde | MIT 或 Apache-2.0 |
| serde_json | 1.0.157 | JSON | https://github.com/serde-rs/json | MIT 或 Apache-2.0 |
| anyhow | 1.0.105 | 錯誤 | https://github.com/dtolnay/anyhow | MIT 或 Apache-2.0 |

間接用到的套件（含 Windows、Linux 才用的共 479 個）都有寬鬆的授權可選；其中 5 個是 MPL-2.0：不改它們的原始碼就可以商用，發佈時要附上授權與原始碼的來源。圖示是暫代的，自己畫的。

## 打包
`OPENSAID_SITE` 一定要給：正式版只收 `https://` 開頭、後面沒有路徑的網址。辨識的小程式從 `target/release/` 放進 App；打包開發版（只有開發版能連本機網站）時，要另外用設定把 `tauri.conf.json` 的 `bundle.macOS.files` 指到 `target/debug/`。還沒實際打包過。
