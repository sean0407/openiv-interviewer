//! 系統一直不回答權限時，視窗照常：指令都馬上回，停得了，看權限的那一個過幾秒說問不到。
mod kit;
#[path = "../../live/tests/slow/mod.rs"]
mod slow;
use std::sync::Arc;
use std::time::{Duration, Instant};

use opensaid_app::{Parts, Vault, make_with};
use opensaid_live::allowed::Allowed;
use opensaid_live::ears::Listener;
use opensaid_live::http::Http;
use opensaid_live::{Access, Desk, SystemClock};
use serde_json::{Value, json};
use tauri::test::{INVOKE_KEY, MockRuntime, get_ipc_response, mock_builder};
use tauri::webview::InvokeRequest;
use tauri::{App, Manager, WebviewWindow};

// kit 要從這裡拿
use opensaid_app::make;
use kit::{Busy, me};
use slow::Slow;

const HOME: &str = "https://opensaid.example.com";
fn app(slow: &Arc<Slow>) -> App<MockRuntime> {
    let (b, allowed) = (Busy::default(), Arc::new(Allowed::new(slow.clone())));
    // 權限問不到就不會走到開麥克風
    let ears = Listener::new(interview_audio::engine::fake(Default::default())).sharing(allowed.clone());
    let mut desk = Desk::new(Box::new(ears), Box::new(b.clone()), Box::new(b.clone()), Arc::new(SystemClock));
    desk.signed_in(me());
    make_with(mock_builder(), &HOME.parse().unwrap(), Parts { desk, http: Http::new("http://127.0.0.1:9", None), vault: Box::new(b), confirm: Box::new(|_| false) }, allowed).unwrap()
}
fn call(w: &WebviewWindow<MockRuntime>, cmd: &str, args: Value) -> Result<Value, Value> {
    let r = InvokeRequest { cmd: cmd.into(), callback: tauri::ipc::CallbackFn(0), error: tauri::ipc::CallbackFn(1), url: format!("{HOME}/interviews/x").parse().unwrap(), body: tauri::ipc::InvokeBody::Json(args), headers: Default::default(), invoke_key: INVOKE_KEY.into() };
    get_ipc_response(w, r).map(|b| b.deserialize().unwrap())
}

#[test]
fn the_window_goes_on_while_the_permission_is_not_told() {
    let slow = Slow::stuck(Access::Granted);
    let app = app(&slow);
    let w = app.get_webview_window("main").unwrap();
    // 網頁每次回到視窗都會看一次：都在旁邊等
    let checks: Vec<_> = (0..12).map(|_| { let w = w.clone(); std::thread::spawn(move || { let t = Instant::now(); (call(&w, "live_check", json!({})), t.elapsed()) }) }).collect();
    std::thread::sleep(Duration::from_millis(200));
    // 這幾個在主執行緒上做
    let t = Instant::now();
    call(&w, "live_start", json!({ "interview": "11111111-1111-4111-8111-111111111111", "mic": null, "lang": "zh-TW" })).unwrap();
    let state = call(&w, "live_state", json!({})).unwrap();
    call(&w, "live_stop", json!({})).unwrap();
    let after = call(&w, "live_state", json!({})).unwrap();
    assert!(t.elapsed() < Duration::from_secs(1), "視窗停了 {:?}", t.elapsed());
    assert_eq!((&state["phase"], &after["phase"], &after["problem"]), (&json!("starting"), &json!("idle"), &Value::Null));
    for c in checks {
        let (r, took) = c.join().unwrap();
        assert_eq!(r, Err(json!("permission_unknown")));
        assert!(took < Duration::from_secs(6), "看權限等了 {took:?}");
    }
    assert!(slow.most() <= 2, "同時問了 {} 個（麥克風、電腦的聲音各一個）", slow.most());
    // 晚一點答了：再看就有
    slow.release();
    let check = call(&w, "live_check", json!({})).unwrap();
    assert_eq!((&check["access"], &check["sound"], check["microphones"].as_array().unwrap().len()), (&json!("granted"), &json!("granted"), 1));
    // 兩種權限各最多三次：卡住的、之後補問的、放開後再看的
    assert!(slow.calls() <= 6, "總共問了 {} 次", slow.calls());
}

#[test]
fn only_the_sound_is_unknown() {
    let slow = Slow::stuck(Access::Granted);
    slow.only(interview_audio::Device::SystemSound);
    let app = app(&slow);
    let check = call(&app.get_webview_window("main").unwrap(), "live_check", json!({})).unwrap();
    assert_eq!((&check["access"], &check["sound"]), (&json!("granted"), &json!("unknown")), "面對面照樣能收");
    slow.release();
}
