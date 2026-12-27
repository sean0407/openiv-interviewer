//! 桌面外殼的安全：用 Tauri 自己的權限檢查（假的視窗，不會跳出來），看網頁叫得動哪些指令、哪些網址算自己人。
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use opensaid_app::{COMMANDS, Go, Parts, Vault, guard, make, site};
use opensaid_live::http::Http;
use opensaid_live::{Access, Ask, Desk, Ears, Keep, Lang, Net, Refused, Reply, Sound, SystemClock};
use serde_json::{Value, json};
use tauri::test::{INVOKE_KEY, MockRuntime, get_ipc_response, mock_builder};
use tauri::webview::InvokeRequest;
use tauri::{Listener, Manager, Url};

const HOME: &str = "https://opensaid.example.com";
/// 沒有麥克風權限、沒有網路、什麼都不存的電腦
struct Nothing;
impl Ears for Nothing {
    fn access(&self) -> Access { Access::Denied }
    fn open(&mut self, _: Option<String>, _: Lang) { panic!("測試不能開麥克風") }
    fn poll(&mut self) -> Vec<Sound> { vec![] }
    fn set_lang(&mut self, _: Lang) {}
    fn close(&mut self) {}
}
impl Net for Nothing {
    fn send(&mut self, _: u64, _: Ask) {}
    fn poll(&mut self) -> Vec<(u64, Result<Reply, Refused>)> { vec![] }
}
impl Keep for Nothing {
    fn load(&mut self) -> Option<Vec<u8>> { None }
    fn save(&mut self, _: &[u8]) -> anyhow::Result<()> { Ok(()) }
    fn clear(&mut self) {}
}
impl Vault for Nothing {
    fn get(&self) -> Option<String> { None }
    fn set(&mut self, _: &str) -> anyhow::Result<()> { Ok(()) }
    fn clear(&mut self) {}
}
fn app() -> tauri::App<MockRuntime> {
    let n = || Box::new(Nothing);
    let desk = Desk::new(n(), n(), n(), Arc::new(SystemClock));
    // 連不到的位址：外殼測試不碰網路
    make(mock_builder(), &HOME.parse().unwrap(), Parts { desk, http: Http::new("http://127.0.0.1:9", None), vault: n() }).unwrap()
}
fn call(app: &tauri::App<MockRuntime>, cmd: &str, from: &str, args: Value) -> Result<Value, String> {
    let w = app.get_webview_window("main").expect("要有名叫 main 的視窗");
    let r = InvokeRequest { cmd: cmd.into(), callback: tauri::ipc::CallbackFn(0), error: tauri::ipc::CallbackFn(1), url: from.parse().unwrap(), body: tauri::ipc::InvokeBody::Json(args), headers: Default::default(), invoke_key: INVOKE_KEY.into() };
    get_ipc_response(&w, r).map(|b| b.deserialize().unwrap()).map_err(|e| e.to_string())
}
fn denied(r: &Result<Value, String>) -> bool { r.as_ref().is_err_and(|e| e.contains("not allowed") || e.contains("not found")) }

const LOCAL: [&str; 3] = ["desk_open", "desk_sign_in", "desk_sign_out"];
const SITE: [&str; 11] = ["live_state", "live_check", "live_ask", "live_start", "live_stop", "live_end", "live_speaking", "live_fix", "live_lang", "desk_settings", "desk_sign_in"];

#[test]
fn the_list_of_commands_is_exactly_this() {
    let mut want: Vec<&str> = LOCAL.iter().chain(&SITE).copied().collect();
    want.sort();
    want.dedup();
    let mut have = COMMANDS.to_vec();
    have.sort();
    assert_eq!(have, want);
}

#[test]
fn only_our_own_address_can_call_and_only_what_is_listed() {
    let app = app();
    // 不真的執行會開瀏覽器、跳系統視窗的指令：只給錯的參數或只問權限
    let harmless = ["live_state", "live_stop", "live_end", "live_fix", "live_lang", "live_speaking", "live_start"];
    for cmd in harmless { let r = call(&app, cmd, &format!("{HOME}/interviews"), json!({})); assert!(!denied(&r), "{cmd}：自己的網頁要叫得動，{r:?}"); }
    for from in ["https://evil.example.com/", "https://opensaid.example.com.evil.example/", "http://opensaid.example.com/", "https://opensaid.example.com:8443/", "https://sub.opensaid.example.com/", "tauri://localhost/", "http://tauri.localhost/"] {
        for cmd in COMMANDS {
            if from.contains("localhost") && LOCAL.contains(&cmd) { continue; }
            assert!(denied(&call(&app, cmd, from, json!({}))), "{from} 叫得動 {cmd}");
        }
    }
    for cmd in ["desk_open", "desk_sign_out"] { assert!(denied(&call(&app, cmd, &format!("{HOME}/"), json!({}))), "網頁不需要 {cmd}"); }
    // Tauri 自帶的功能：只留「聽事件」
    for cmd in ["plugin:event|emit", "plugin:event|emit_to", "plugin:window|create", "plugin:window|close", "plugin:webview|create_webview_window", "plugin:webview|internal_toggle_devtools", "plugin:path|resolve_directory", "plugin:app|version", "plugin:resources|close", "plugin:shell|open", "plugin:fs|read_file", "plugin:opener|open_url", "plugin:http|fetch"] {
        for from in [format!("{HOME}/"), "tauri://localhost/".into(), "https://evil.example.com/".into()] { assert!(denied(&call(&app, cmd, &from, json!({}))), "{from} 叫得動 {cmd}"); }
    }
    assert!(!denied(&call(&app, "plugin:event|listen", &format!("{HOME}/"), json!({}))));
    assert!(denied(&call(&app, "plugin:event|listen", "https://evil.example.com/", json!({}))));
}

#[test]
fn the_page_gets_the_state_and_hears_what_changes() {
    let app = app();
    let home = format!("{HOME}/interviews/x");
    let state = call(&app, "live_state", &home, json!({})).unwrap();
    assert_eq!(state, json!({ "seq": 0, "interview": null, "phase": "idle", "problem": null, "dropped": 0, "sending": "ok", "waiting": 0, "downloading": false, "speaking": "unknown", "lang": "zh-TW", "partial": "", "lines": [], "gone": [] }));
    let heard = Arc::new(Mutex::new(vec![]));
    let log = heard.clone();
    app.get_webview_window("main").unwrap().listen("live", move |e| log.lock().unwrap().push(serde_json::from_str::<Value>(e.payload()).unwrap()));
    let id = "11111111-1111-4111-8111-111111111111";
    call(&app, "live_start", &home, json!({ "interview": id, "mic": null, "lang": "zh-TW" })).unwrap();
    let t = Instant::now();
    while heard.lock().unwrap().is_empty() { assert!(t.elapsed() < Duration::from_secs(5), "畫面收不到通知"); std::thread::sleep(Duration::from_millis(10)); }
    let first = heard.lock().unwrap()[0].clone();
    assert_eq!((&first["seq"], &first["interview"], &first["phase"], &first["problem"]), (&json!(1), &json!(id), &json!("idle"), &json!("no_permission")));
    for (cmd, args) in [("live_speaking", json!({ "speaker": "candidate" })), ("live_lang", json!({ "lang": "en-US" })), ("live_fix", json!({ "clientId": id, "speaker": "unknown" })), ("live_stop", json!({}))] { call(&app, cmd, &home, args).unwrap_or_else(|e| panic!("{cmd}：{e}")); }
    // 亂填的參數要拒絕，不能當掉
    for (cmd, args) in [("live_start", json!({ "interview": "../x", "mic": null, "lang": "zh-TW" })), ("live_start", json!({ "interview": id, "mic": null, "lang": "fr" })), ("live_speaking", json!({ "speaker": "boss" }))] { assert!(call(&app, cmd, &home, args.clone()).is_err(), "{cmd} {args}"); }
}

#[test]
fn where_a_link_goes() {
    let home: Url = HOME.parse().unwrap();
    for (url, want) in [
        ("https://opensaid.example.com/", Go::Here), ("https://opensaid.example.com/interviews/1?x=2#y", Go::Here), ("tauri://localhost/index.html", Go::Here), ("http://tauri.localhost/index.html", Go::Here),
        // 登入一律到系統瀏覽器，網頁的登入頁與 Google 不在 App 裡打開
        ("https://opensaid.example.com/login", Go::SignIn), ("https://opensaid.example.com/login?error=state", Go::SignIn), ("https://opensaid.example.com/api/google/start", Go::SignIn),
        ("https://opensaid.example.com/loginhelp", Go::Here),
        ("https://example.org/help", Go::Browser), ("https://accounts.google.com/", Go::Browser), ("https://opensaid.example.com.evil.example/", Go::Browser), ("https://opensaid.example.com:8443/", Go::Browser), ("mailto:hr@example.com", Go::Browser),
        ("http://opensaid.example.com/", Go::No), ("http://example.org/", Go::No), ("file:///etc/passwd", Go::No), ("javascript:alert(1)", Go::No), ("data:text/html,x", Go::No), ("opensaid://login?code=1", Go::No), ("x-apple.systempreferences:com.apple.preference.security", Go::No), ("https://opensaid.example.com@evil.example/", Go::No), ("https://user:pass@opensaid.example.com/", Go::No),
    ] { assert_eq!(guard(&url.parse().unwrap(), &home), want, "{url}"); }
}

#[test]
fn which_site_it_may_be_built_for() {
    for debug in [true, false] {
        assert_eq!(site("https://opensaid.example.com", debug).unwrap().as_str(), "https://opensaid.example.com/");
        for bad in ["", "opensaid.example.com", "http://opensaid.example.com", "https://opensaid.example.com/path", "https://a:b@opensaid.example.com", "https://opensaid.example.com?x=1", "file:///x", "https://*.example.com"] { assert!(site(bad, debug).is_err(), "{bad}"); }
    }
    for near in ["http://127.0.0.1:3210", "http://localhost:3210"] { assert!(site(near, true).is_ok()); assert!(site(near, false).is_err(), "正式版不能連 {near}"); }
}
