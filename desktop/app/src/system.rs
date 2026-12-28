//! 只有這個檔案碰作業系統。現在只有 Mac。
use std::path::Path;
#[cfg(target_os = "macos")]
use std::sync::mpsc::channel;

use anyhow::anyhow;
use base64::{Engine, engine::general_purpose::STANDARD};
use interview_audio::Device;
use objc2::rc::Retained;
use objc2::runtime::{NSObjectProtocol, ProtocolObject};
use objc2_foundation::{NSActivityOptions, NSProcessInfo, NSString};
use opensaid_live::{Keep, keep::{FileKeep, NoKey}};
use tauri::{Url, WebviewWindow};

use crate::Vault;

/// 鑰匙圈與資料夾的名字。開發版分開放，不會碰到正式版的
const NAME: &str = if cfg!(debug_assertions) { "com.opensaid.interviewer.dev" } else { "com.opensaid.interviewer" };

/// 用系統的程式打開（瀏覽器、信件、系統設定）
#[cfg(not(test))]
fn open(what: &str) { let _ = std::process::Command::new("/usr/bin/open").arg(what).spawn().map(|mut c| std::thread::spawn(move || c.wait())); }
/// 測試時只記下來，不能真的在開發的電腦上跳出分頁或系統設定
#[cfg(test)]
pub static OPENED: std::sync::Mutex<Vec<String>> = std::sync::Mutex::new(vec![]);
#[cfg(test)]
fn open(what: &str) { OPENED.lock().unwrap().push(what.into()) }
pub fn browser(url: &Url) { open(url.as_str()) }
pub fn settings(what: Device) {
    open(match what { Device::Microphone => "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone", Device::SystemSound => "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture" })
}

const ASK: &str = "捨棄還沒送出的內容？";
/// 系統的確認視窗，等使用者按；跳不出來也當作取消。會等，不能在視窗的執行緒上叫。
/// 貼在視窗上、不佔住主執行緒：佔住的話，收音那一半要改標題時會跟著停
#[cfg(target_os = "macos")]
pub fn confirm(w: &WebviewWindow, words: &str) -> bool {
    use objc2::MainThreadMarker;
    use objc2_app_kit::{NSAlert, NSAlertSecondButtonReturn, NSAlertStyle, NSWindow};
    let (answer, answered) = channel();
    let (on, words) = (w.clone(), words.to_string());
    let shown = w.run_on_main_thread(move || {
        let (Some(main), Ok(window)) = (MainThreadMarker::new(), on.ns_window()) else { return };
        // SAFETY: Tauri 給的就是這個視窗的 NSWindow，現在在主執行緒，視窗還在
        let Some(window) = (unsafe { Retained::retain(window.cast::<NSWindow>()) }) else { return };
        let alert = NSAlert::new(main);
        alert.setAlertStyle(NSAlertStyle::Critical);
        alert.setMessageText(&NSString::from_str(ASK));
        alert.setInformativeText(&NSString::from_str(&words));
        // 按 Esc 是取消；兩顆都不設 Return，正在打字時按到也不會有事
        alert.addButtonWithTitle(&NSString::from_str("取消")).setKeyEquivalent(&NSString::from_str("\u{1b}"));
        let discard = alert.addButtonWithTitle(&NSString::from_str("捨棄"));
        discard.setHasDestructiveAction(true);
        discard.setKeyEquivalent(&NSString::new());
        let done = block2::RcBlock::new(move |button| { let _ = answer.send(button == NSAlertSecondButtonReturn); });
        alert.beginSheetModalForWindow_completionHandler(&window, Some(&done));
    });
    // 沒跳出來、或沒答就關了，answer 會跟著不見，這裡就收到錯誤
    shown.is_ok() && answered.recv().unwrap_or(false)
}
#[cfg(windows)]
pub fn confirm(w: &WebviewWindow, words: &str) -> bool {
    use windows::{Win32::UI::WindowsAndMessaging::{IDOK, MB_DEFBUTTON2, MB_ICONWARNING, MB_OKCANCEL, MessageBoxW}, core::HSTRING};
    let Ok(window) = w.hwnd() else { return false };
    // SAFETY: 視窗與兩段字在這一行都還在。在自己的執行緒上等，視窗那一條照常；預設是第二個按鈕「取消」
    unsafe { MessageBoxW(Some(window), &HSTRING::from(words), &HSTRING::from(ASK), MB_OKCANCEL | MB_ICONWARNING | MB_DEFBUTTON2) == IDOK }
}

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
