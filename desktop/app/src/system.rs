//! 只有這個檔案碰作業系統。現在只有 Mac。
use std::path::Path;
use std::process::Command;

use anyhow::anyhow;
use base64::{Engine, engine::general_purpose::STANDARD};
use objc2::rc::Retained;
use objc2::runtime::{NSObjectProtocol, ProtocolObject};
use objc2_foundation::{NSActivityOptions, NSProcessInfo, NSString};
use opensaid_live::{Keep, keep::{FileKeep, NoKey}};
use tauri::Url;

use crate::Vault;

/// 鑰匙圈與資料夾的名字。開發版分開放，不會碰到正式版的
const NAME: &str = if cfg!(debug_assertions) { "com.opensaid.interviewer.dev" } else { "com.opensaid.interviewer" };

/// 用系統的程式打開（瀏覽器、信件、系統設定）
fn open(what: &str) { let _ = Command::new("/usr/bin/open").arg(what).spawn().map(|mut c| std::thread::spawn(move || c.wait())); }
pub fn browser(url: &Url) { open(url.as_str()) }
pub fn microphone_settings() { open("x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone") }

/// 拿著的時候電腦不會自己睡著，也不會因為在背景就變慢
pub struct Awake(Retained<ProtocolObject<dyn NSObjectProtocol>>);
impl Awake {
    pub fn new() -> Awake { Awake(NSProcessInfo::processInfo().beginActivityWithOptions_reason(NSActivityOptions::UserInitiated, &NSString::from_str("Listening to an interview"))) }
}
impl Drop for Awake {
    // SAFETY: 就是 beginActivity 給的那一個，只還一次
    fn drop(&mut self) { unsafe { NSProcessInfo::processInfo().endActivity(&self.0) } }
}

/// 鑰匙圈裡的一筆。每個網站分開，測試站的憑證才不會送到正式站
pub struct Keychain(String);
impl Keychain {
    pub fn token(home: &Url) -> Keychain { Keychain(format!("token {}", home.origin().ascii_serialization())) }
    fn entry(&self) -> keyring::Result<keyring::Entry> { keyring::Entry::new(NAME, &self.0) }
}
impl Vault for Keychain {
    fn get(&self) -> Option<String> { self.entry().ok()?.get_password().ok() }
    fn set(&mut self, secret: &str) -> anyhow::Result<()> { Ok(self.entry()?.set_password(secret)?) }
    fn clear(&mut self) { let _ = self.entry().map(|e| e.delete_credential()); }
}

/// 加密檔的金鑰；第一次用時產生
fn key(home: &Url) -> anyhow::Result<[u8; 32]> {
    let entry = Keychain(format!("unsent {}", home.origin().ascii_serialization())).entry()?;
    match entry.get_password() {
        Ok(k) => if let Ok(k) = STANDARD.decode(k)?.try_into() { return Ok(k) },
        Err(keyring::Error::NoEntry) => {}
        // 例如使用者按了拒絕：舊的金鑰還在，不能蓋掉
        Err(e) => return Err(e.into()),
    }
    let mut k = [0; 32];
    getrandom::fill(&mut k).map_err(|e| anyhow!("{e}"))?;
    entry.set_password(&STANDARD.encode(k))?;
    Ok(k)
}

/// 還沒存到公司的句子放哪裡；每個網站一個檔案
pub fn unsent(home: &Url) -> Box<dyn Keep> {
    let dir = std::env::home_dir().unwrap_or_default().join("Library/Application Support").join(NAME);
    let _ = std::fs::create_dir_all(&dir);
    unsent_in(&dir, home, key(home))
}
fn unsent_in(dir: &Path, home: &Url, key: anyhow::Result<[u8; 32]>) -> Box<dyn Keep> {
    let path = dir.join(format!("unsent-{}-{}", home.host_str().unwrap_or(""), home.port_or_known_default().unwrap_or(0)));
    match key { Ok(k) => Box::new(FileKeep::new(path, k)), Err(_) => Box::new(NoKey::new(path)) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn without_the_key_the_app_knows_it_cannot_keep_words_and_signing_out_still_deletes_them() {
        let dir = std::env::temp_dir().join(format!("opensaid-unsent-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let home = "https://opensaid.example.com".parse().unwrap();
        let mut good = unsent_in(&dir, &home, Ok([7; 32]));
        assert!(good.ready());
        good.save(b"x").unwrap();
        let mut bad = unsent_in(&dir, &home, Err(anyhow!("denied")));
        assert!(!bad.ready() && bad.load().is_none() && bad.save(b"y").is_err());
        bad.clear();
        assert_eq!(good.load().unwrap(), b"x");
        bad.wipe();
        assert!(good.load().is_none());
        std::fs::remove_dir(&dir).unwrap();
    }
}
