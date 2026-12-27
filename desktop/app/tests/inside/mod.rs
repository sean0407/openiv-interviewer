//! 外面叫不到的部分：換頁的關卡，與瀏覽器用連結回來。src/lib.rs 要有這兩行才會跑：
//! `#[cfg(test)] #[path = "../tests/inside/mod.rs"] mod inside;`
#[path = "../kit/mod.rs"]
mod kit;

use super::*;
use kit::{busy, site_that};
use tauri::test::MockRuntime;

const PAGE: &str = "https://opensaid.example.com/interviews/11111111-1111-4111-8111-111111111111";
fn on(app: &App<MockRuntime>) -> bool { lock(&app.state::<Shell>().desk).listening() }
fn at(app: &App<MockRuntime>) -> String { window(app.handle()).unwrap().url().unwrap().into() }
fn go(app: &App<MockRuntime>, url: &str) { window(app.handle()).unwrap().navigate(url.parse().unwrap()).unwrap(); }

#[test]
fn the_stop_link_stops_and_stays_on_the_page() {
    for page in ["tauri://localhost/?wait=964404", "tauri://localhost/?failed", PAGE] {
        let (app, _) = busy("http://127.0.0.1:9", false);
        go(&app, page);
        // 像停止、其實不是的網址不能停
        for other in ["https://opensaid.example.com/stop", "https://evil.example.com/stop", "tauri://localhost/index.html"] { may(app.handle(), &other.parse().unwrap_or_else(|_| panic!("{other}"))); }
        assert!(on(&app));
        assert!(!may(app.handle(), &"tauri://localhost/stop".parse().unwrap()), "不能換頁");
        assert!(until(Duration::from_secs(3), || !on(&app)), "沒有停");
        assert_eq!(at(&app), page);
        assert_eq!(lock(&app.state::<Shell>().desk).unsent(), 1, "停止不能丟掉已經說的");
    }
}

#[test]
fn a_failed_sign_in_stays_on_the_local_page_and_keeps_listening() {
    // 代碼過期、伺服器壞了、連不上
    for status in [Some("400 Bad Request"), Some("503 Service Unavailable"), None] {
        let (base, log) = site_that(status);
        let (app, b) = busy(&base, false);
        let shell = app.state::<Shell>();
        let login = Login::new();
        let state = login.url("https://opensaid.example.com").split_once("state=").unwrap().1.to_string();
        *lock(&shell.back) = Some(PAGE.parse().unwrap());
        *lock(&shell.login) = Some((login, Instant::now()));
        go(&app, "tauri://localhost/?wait=964404");
        // 不是這一次的連結：當作沒看到，還在等
        came_back(app.handle(), &"opensaid://login?code=abc&state=other".parse().unwrap());
        assert_eq!((at(&app).as_str(), lock(&shell.login).is_some(), log.lock().unwrap().len()), ("tauri://localhost/?wait=964404", true, 0));
        came_back(app.handle(), &format!("opensaid://login?code=abc&state={state}").parse().unwrap());
        assert_eq!(at(&app), "tauri://localhost/?failed", "{status:?}");
        assert!(lock(&shell.login).is_none(), "失敗的那一次不能再用");
        std::thread::sleep(Duration::from_millis(500));
        assert!(on(&app), "登入失敗不能停掉收音");
        assert_eq!(b.key.lock().unwrap().as_deref(), Some("old-token"), "舊的憑證不能因此不見");
        // 同一個連結再來一次：沒有在等，什麼都不做
        go(&app, PAGE);
        came_back(app.handle(), &format!("opensaid://login?code=abc&state={state}").parse().unwrap());
        assert_eq!(at(&app), PAGE);
    }
}
