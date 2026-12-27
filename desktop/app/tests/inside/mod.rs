//! 外面叫不到的部分：換頁的關卡，與瀏覽器用連結回來。src/lib.rs 要有這兩行才會跑：
//! `#[cfg(test)] #[path = "../tests/inside/mod.rs"] mod inside;`
#[path = "../kit/mod.rs"]
mod kit;

use super::*;
use kit::{busy, me, site_that, them};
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

#[test]
fn the_sites_own_sign_out_asks_like_the_menu_does_and_does_not_sign_in_again() {
    let (base, log) = site_that(Some("204 No Content"));
    let (app, b) = busy(&base, false);
    go(&app, PAGE);
    for other in ["https://opensaid.example.com/sign-out", "https://evil.example.com/sign-out", "tauri://localhost/sign-out/x"] { may(app.handle(), &other.parse().unwrap()); }
    std::thread::sleep(Duration::from_millis(300));
    assert!(on(&app) && at(&app) == PAGE, "像登出、其實不是的網址");
    assert!(!may(app.handle(), &"tauri://localhost/sign-out".parse().unwrap()), "不能真的換到那個網址");
    assert!(until(Duration::from_secs(10), || at(&app).contains("unsent=")), "沒有走登出流程：{}", at(&app));
    assert_eq!(at(&app), "tauri://localhost/?unsent=1");
    assert!(!on(&app) && b.key.lock().unwrap().is_some() && log.lock().unwrap().is_empty());
    // 沒有東西要問的：直接登出，留在登出後那一頁
    let (app, b) = busy(&base, true);
    go(&app, PAGE);
    may(app.handle(), &"tauri://localhost/sign-out".parse().unwrap());
    assert!(until(Duration::from_secs(10), || at(&app).ends_with("?out")), "{}", at(&app));
    std::thread::sleep(Duration::from_millis(500));
    assert_eq!((at(&app).as_str(), b.key.lock().unwrap().is_none()), ("tauri://localhost/?out", true));
    let asked = log.lock().unwrap().clone();
    assert_eq!(asked, ["DELETE /api/desk/session HTTP/1.1 Bearer old-token"], "又自己登入了");
}

#[test]
fn signing_in_as_someone_else_stops_and_hides_what_the_first_one_said() {
    for same in [true, false] {
        let (base, _) = site_that(Some("200 OK"));
        let (app, b) = busy(&base, false);
        let shell = app.state::<Shell>();
        if same { lock(&shell.desk).signed_in(them()); assert!(until(Duration::from_secs(5), || !on(&app))); lock(&shell.desk).start("11111111-1111-4111-8111-111111111111", None, Lang::ZhTw); assert!(until(Duration::from_secs(5), || lock(&shell.desk).unsent() == 1)); }
        let was = { let d = lock(&shell.desk); (d.unsent(), d.state().others) };
        let login = Login::new();
        let state = login.url("https://opensaid.example.com").split_once("state=").unwrap().1.to_string();
        *lock(&shell.login) = Some((login, Instant::now()));
        came_back(app.handle(), &format!("opensaid://login?code=abc&state={state}").parse().unwrap());
        std::thread::sleep(Duration::from_millis(500));
        let d = lock(&shell.desk).state();
        if same { assert_eq!((on(&app), d.others, d.lines.len()), (true, was.1, 1)); }
        else { assert_eq!((on(&app), was, d.others, d.lines.len(), d.interview), (false, (1, 0), 1, 0, None)); }
        let kept: Value = serde_json::from_str(b.key.lock().unwrap().as_deref().unwrap()).expect("鑰匙圈要一起記是誰");
        assert_eq!((&kept["token"], &kept["me"], &kept["tenant"]), (&json!("new-token"), &json!(them().me), &json!(them().tenant)));
        assert_ne!(me(), them());
    }
}
