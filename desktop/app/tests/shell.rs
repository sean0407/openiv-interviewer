//! 桌面外殼的安全：用 Tauri 自己的權限檢查（假的視窗，不會跳出來），看網頁叫得動哪些指令、哪些網址算自己人。
mod kit;
#[path = "../../live/tests/slow/mod.rs"]
mod slow;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use opensaid_app::{COMMANDS, Go, Parts, Vault, guard, make, make_with, remembered, site};
use opensaid_live::allowed::{Allowed, Source, System};
use opensaid_live::http::Http;
use opensaid_live::{Access, Ask, Desk, Ears, Keep, Lang, Net, Refused, Reply, Sound, SystemClock, Way};
use serde_json::{Value, json};
use tauri::test::{INVOKE_KEY, MockRuntime, get_ipc_response, mock_builder};
use tauri::webview::InvokeRequest;
use tauri::{Listener, Manager, Url};

use kit::{OLD_FILE, busy, busy_with, me, site_that};
use slow::Slow;

const HOME: &str = "https://opensaid.example.com";
/// 沒有麥克風權限、沒有網路、什麼都不存的電腦
struct Nothing;
impl Ears for Nothing {
    fn access(&self) -> Access { Access::Denied }
    fn sound(&self) -> Access { Access::Denied }
    fn open(&mut self, _: Way, _: Option<String>, _: Lang) { panic!("測試不能開麥克風") }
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
fn nothing() -> Parts {
    let n = || Box::new(Nothing);
    // 連不到的位址：外殼測試不碰網路
    Parts { desk: Desk::new(n(), n(), n(), Arc::new(SystemClock)), http: Http::new("http://127.0.0.1:9", None), vault: n(), confirm: Box::new(|_| panic!("沒有東西可以捨棄，不該問")) }
}
fn app() -> tauri::App<MockRuntime> {
    // 權限也用假的，馬上有答案：真的系統可能很慢，超過 3 秒 App 就照約定說問不到（tests/slow.rs）
    let allowed = Arc::new(Allowed::new(Slow::new(Access::Denied)));
    make_with(mock_builder(), &HOME.parse().unwrap(), nothing(), allowed).unwrap()
}
fn call(app: &tauri::App<MockRuntime>, cmd: &str, from: &str, args: Value) -> Result<Value, String> {
    let w = app.get_webview_window("main").expect("要有名叫 main 的視窗");
    let r = InvokeRequest { cmd: cmd.into(), callback: tauri::ipc::CallbackFn(0), error: tauri::ipc::CallbackFn(1), url: from.parse().unwrap(), body: tauri::ipc::InvokeBody::Json(args), headers: Default::default(), invoke_key: INVOKE_KEY.into() };
    get_ipc_response(&w, r).map(|b| b.deserialize().unwrap()).map_err(|e| e.to_string())
}
fn denied(r: &Result<Value, String>) -> bool { r.as_ref().is_err_and(|e| e.contains("not allowed") || e.contains("not found")) }

const LOCAL: [&str; 3] = ["desk_open", "desk_sign_in", "desk_sign_out"];
const SITE: [&str; 12] = ["live_state", "live_check", "live_ask", "live_start", "live_stop", "live_end", "live_speaking", "live_fix", "live_lang", "desk_settings", "desk_sign_in", "desk_discard"];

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
    let harmless = ["live_state", "live_stop", "live_end", "live_fix", "live_lang", "live_speaking", "live_start", "desk_discard"];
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
    assert_eq!(state, json!({ "seq": 0, "interview": null, "phase": "idle", "problem": null, "dropped": 0, "sending": "ok", "waiting": 0, "downloading": false, "speaking": "unknown", "lang": "zh-TW", "partial": "", "lines": [], "gone": [], "others": 0, "others_ending": 0, "expiring": 0, "expired": 0, "unkept": false, "revoked": false, "way": "room", "partials": [], "sides": null }));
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
    // 沒說方式（舊的網頁）就是面對面；說了就照說的
    for (more, way) in [(json!({ "way": "call" }), "call"), (json!({ "way": "room" }), "room"), (json!({ "way": "call" }), "call"), (json!({}), "room")] {
        let mut args = json!({ "interview": id, "mic": null, "lang": "zh-TW" });
        args.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        call(&app, "live_start", &home, args).unwrap();
        assert_eq!(call(&app, "live_state", &home, json!({})).unwrap()["way"], way);
    }
    // 電腦聲音的權限分開說
    let check = call(&app, "live_check", &home, json!({})).unwrap();
    assert_eq!(check, json!({ "access": "denied", "sound": "denied", "microphones": [{ "id": "m", "name": "假的", "is_default": true }] }));
    // 亂填的參數要拒絕，不能當掉
    for (cmd, args) in [("live_start", json!({ "interview": "../x", "mic": null, "lang": "zh-TW" })), ("live_start", json!({ "interview": id, "mic": null, "lang": "fr" })), ("live_speaking", json!({ "speaker": "boss" })), ("live_start", json!({ "interview": id, "mic": null, "lang": "zh-TW", "way": "phone" }))] { assert!(call(&app, cmd, &home, args.clone()).is_err(), "{cmd} {args}"); }
}

/// 真的問這台電腦：看權限與麥克風不會跳出系統視窗，都有答案。不管要多久，慢的時候 App 怎麼說在 tests/slow.rs
#[test]
fn the_real_computer_answers_without_asking_anyone() {
    for device in [interview_audio::Device::Microphone, interview_audio::Device::SystemSound] { assert!(matches!(System.access(device), Access::Granted | Access::Denied | Access::NotAsked)); }
    for m in System.microphones() { assert!(!m.id.is_empty() && !m.name.is_empty(), "{} {}", m.id, m.name); }
    // 正式的 App 接的也是真的電腦。慢的時候先說問不到，晚到的答案下次就拿得到，所以一直問到有；兩分鐘都沒有就是壞了
    let app = make(mock_builder(), &HOME.parse().unwrap(), nothing()).unwrap();
    let until = Instant::now() + Duration::from_secs(120);
    let check = loop {
        match call(&app, "live_check", &format!("{HOME}/interviews"), json!({})) { Ok(c) => break c, Err(e) => assert!(e.contains("permission_unknown") && Instant::now() < until, "{e}") }
    };
    for k in ["access", "sound"] { assert!(["granted", "denied", "not_asked"].contains(&check[k].as_str().unwrap_or("")) || (k == "sound" && check[k] == "unknown"), "{k}：{check}"); }
    assert!(check["microphones"].is_array(), "{check}");
}

// ───── 登出這台電腦

fn shown(app: &tauri::App<MockRuntime>) -> String { app.get_webview_window("main").unwrap().url().unwrap().query().unwrap_or("").into() }
const DELETE: &str = "DELETE /api/desk/session HTTP/1.1 Bearer old-token";

#[test]
fn signing_out_asks_before_deleting_words_that_were_not_sent() {
    let (base, log) = site_that(Some("204 No Content"));
    let (app, b) = busy(&base, false);
    call(&app, "desk_sign_out", "tauri://localhost/", json!({})).unwrap();
    assert_eq!(shown(&app), "unsent=1", "要先問");
    assert!(b.key.lock().unwrap().is_some() && b.disk.lock().unwrap().is_some(), "還沒回答就刪了");
    assert!(log.lock().unwrap().is_empty(), "還沒回答就作廢了");
    call(&app, "desk_sign_out", "tauri://localhost/", json!({ "anyway": true })).unwrap();
    assert_eq!((shown(&app).as_str(), log.lock().unwrap().clone()), ("out", vec![DELETE.to_string()]));
    assert!(b.key.lock().unwrap().is_none() && b.disk.lock().unwrap().is_none());
    let s = call(&app, "live_state", &format!("{HOME}/interviews"), json!({})).unwrap();
    assert_eq!((&s["interview"], &s["phase"], &s["lines"]), (&json!(null), &json!("idle"), &json!([])));
    // 忘了憑證：再登出一次不會再拿舊的去叫
    call(&app, "desk_sign_out", "tauri://localhost/", json!({})).unwrap();
    assert_eq!(log.lock().unwrap().len(), 1);
}

#[test]
fn signing_out_sends_the_last_words_first_and_then_needs_no_question() {
    let (base, log) = site_that(Some("204 No Content"));
    let (app, b) = busy(&base, true);
    call(&app, "desk_sign_out", "tauri://localhost/", json!({})).unwrap();
    assert_eq!((shown(&app).as_str(), log.lock().unwrap().len()), ("out", 1));
    assert!(b.key.lock().unwrap().is_none() && b.disk.lock().unwrap().is_none());
}

#[test]
fn signing_out_clears_this_computer_whatever_the_server_says() {
    for (status, says) in [(None, "out=token"), (Some("503 Service Unavailable"), "out=token"), (Some("401 Unauthorized"), "out")] {
        let (base, _) = site_that(status);
        let (app, b) = busy(&base, true);
        call(&app, "desk_sign_out", "tauri://localhost/", json!({})).unwrap();
        assert_eq!(shown(&app), says, "{status:?}");
        assert!(b.key.lock().unwrap().is_none() && b.disk.lock().unwrap().is_none(), "{status:?}：這台電腦還留著");
    }
}

#[test]
fn an_interview_that_was_not_ended_yet_also_asks_first() {
    let (base, log) = site_that(Some("204 No Content"));
    for (takes, asks) in [(false, "unsent=1&ending=1"), (true, "unsent=0&ending=1")] {
        let (app, b) = busy(&base, takes);
        call(&app, "live_end", &format!("{HOME}/interviews"), json!({})).unwrap();
        call(&app, "desk_sign_out", "tauri://localhost/", json!({})).unwrap();
        assert_eq!(shown(&app), asks);
        assert!(b.key.lock().unwrap().is_some() && b.disk.lock().unwrap().is_some() && log.lock().unwrap().is_empty(), "還沒回答就清了");
    }
}

#[test]
fn what_others_left_is_asked_about_and_then_deleted_too() {
    let (base, _) = site_that(Some("204 No Content"));
    let (app, b) = busy_with(&base, true, Some(OLD_FILE));
    call(&app, "desk_sign_out", "tauri://localhost/", json!({})).unwrap();
    assert_eq!(shown(&app), "unsent=0&others=1&others_ending=1");
    assert!(b.disk.lock().unwrap().is_some());
    call(&app, "desk_sign_out", "tauri://localhost/", json!({ "anyway": true })).unwrap();
    assert_eq!((shown(&app).as_str(), b.disk.lock().unwrap().is_none()), ("out", true));
}

#[test]
fn nothing_is_cleared_while_the_last_words_are_still_coming() {
    let (base, log) = site_that(Some("204 No Content"));
    let (app, b) = busy(&base, false);
    *b.stuck.lock().unwrap() = true;
    // 問過了也一樣：還在收就不能清
    call(&app, "desk_sign_out", "tauri://localhost/", json!({ "anyway": true })).unwrap();
    assert_eq!(shown(&app), "unsent=1&closing");
    assert!(b.key.lock().unwrap().is_some() && b.disk.lock().unwrap().is_some() && log.lock().unwrap().is_empty(), "還在收音就清了");
}

#[test]
fn the_keychain_entry_says_whose_it_is() {
    let b = kit::Busy::default();
    for old in ["old-token", "", "{}", r#"{"token":"t"}"#, r#"{"token":"t","me":"a"}"#] {
        *b.key.lock().unwrap() = Some(old.into());
        assert!(remembered(&b).is_none(), "{old}：不知道是誰，要重新登入");
    }
    *b.key.lock().unwrap() = Some(json!({ "token": "t", "me": me().me, "tenant": me().tenant }).to_string());
    assert_eq!(remembered(&b), Some(("t".into(), me())));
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
