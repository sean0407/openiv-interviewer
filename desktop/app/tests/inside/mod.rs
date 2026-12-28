//! 外面叫不到的部分：換頁的關卡，與瀏覽器用連結回來。src/lib.rs 要有這兩行才會跑：
//! `#[cfg(test)] #[path = "../tests/inside/mod.rs"] mod inside;`
#[path = "../kit/mod.rs"]
mod kit;

use super::*;
use kit::{Busy, OLD_FILE, Slow, busy, busy_with, me, site_that, them};
use tauri::test::{INVOKE_KEY, MockRuntime, get_ipc_response};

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

/// 別的網站交給瀏覽器；測試時只記下來，不真的打開（以前每跑一次就在開發的電腦上跳出好幾個分頁）
#[test]
fn another_site_goes_to_the_browser_and_a_test_opens_nothing() {
    let (app, _) = busy("http://127.0.0.1:9", false);
    let opened = |what: &str| system::OPENED.lock().unwrap().iter().filter(|o| *o == what).count();
    let (other, ours, bad) = ("https://example.org/only-in-this-test", "https://opensaid.example.com/only-in-this-test", "http://example.org/only-in-this-test");
    assert!(!may(app.handle(), &other.parse().unwrap()), "不能在視窗裡打開");
    assert!(may(app.handle(), &ours.parse().unwrap()));
    assert!(!may(app.handle(), &bad.parse().unwrap()));
    assert_eq!((opened(other), opened(ours), opened(bad)), (1, 0, 0));
    for what in [None, Some("sound")] { desk_settings(what.map(String::from)).unwrap(); }
    for page in ["Privacy_Microphone", "Privacy_ScreenCapture"] { assert!(opened(&format!("x-apple.systempreferences:com.apple.preference.security?{page}")) > 0, "{page}"); }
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

// ───── 登出途中，另一次登入剛好完成

const TOKEN: &str = "POST /api/desk/token";
const OLD: &str = "DELETE /api/desk/session Bearer old-token";
const NEW: &str = "DELETE /api/desk/session Bearer new-token";
/// 已經按了允許、正在換憑證，伺服器還沒回
fn half_signed_in(app: &App<MockRuntime>, site: &Slow) -> std::thread::JoinHandle<()> {
    let shell = app.state::<Shell>();
    let login = Login::new();
    let link: Url = format!("opensaid://login?code=abc&state={}", login.url("https://x").split_once("state=").unwrap().1).parse().unwrap();
    *lock(&shell.login) = Some((login, Instant::now()));
    let handle = app.handle().clone();
    let back = std::thread::spawn(move || came_back(&handle, &link));
    assert!(until(Duration::from_secs(5), || site.saw(TOKEN) == 1));
    back
}
/// 登出了，重開也是沒有登入；兩張憑證都作廢
fn really_out(app: &App<MockRuntime>, b: &Busy, site: &Slow, how: &str) {
    let shell = app.state::<Shell>();
    let seen = site.log.lock().unwrap().clone();
    assert!(b.key.lock().unwrap().is_none() && remembered(b).is_none(), "{how}：鑰匙圈留著憑證，重開會自己登入");
    assert_eq!(shell.http.mine(), Err(Refused::SignedOut), "{how}：還拿著憑證");
    assert_eq!((site.saw(OLD), site.saw(NEW)), (1, 1), "{how}：兩張都要作廢，各一次。{seen:?}");
    assert!(!seen.iter().any(|l| l.starts_with("POST /api/desk/session")), "{how}：又進了網站");
    assert_eq!(at(app), "tauri://localhost/?out", "{how}");
    assert!(b.disk.lock().unwrap().is_none());
    // 晚到的登入也不能變成「現在是這個人」
    lock(&shell.desk).start("11111111-1111-4111-8111-111111111111", None, Lang::ZhTw);
    assert_eq!(lock(&shell.desk).state().problem.as_deref(), Some("signed_out"), "{how}");
}

#[test]
fn a_sign_in_that_finishes_after_signing_out_is_thrown_away() {
    let site = Slow::new(&[TOKEN]);
    let (app, b) = busy(&site.base, true);
    let back = half_signed_in(&app, &site);
    sign_out(app.handle(), false);
    assert_eq!(at(&app), "tauri://localhost/?out");
    site.release(TOKEN);
    back.join().unwrap();
    really_out(&app, &b, &site, "登出完才回來");
}

#[test]
fn a_sign_in_that_finishes_in_the_middle_of_signing_out_is_thrown_away() {
    // 正在請伺服器作廢舊的時候回來
    let site = Slow::new(&[TOKEN, OLD]);
    let (app, b) = busy(&site.base, true);
    let (back, handle) = (half_signed_in(&app, &site), app.handle().clone());
    let out = std::thread::spawn(move || sign_out(&handle, false));
    assert!(until(Duration::from_secs(8), || site.saw(OLD) == 1));
    site.release(TOKEN);
    std::thread::sleep(Duration::from_millis(500));
    site.release(OLD);
    (back.join().unwrap(), out.join().unwrap());
    really_out(&app, &b, &site, "作廢舊的那一刻回來");

    // 還在等最後幾句的時候回來：不能變成作廢新的、留下舊的
    let site = Slow::new(&[TOKEN]);
    let (app, b) = busy(&site.base, true);
    *b.stuck.lock().unwrap() = true;
    let (back, handle) = (half_signed_in(&app, &site), app.handle().clone());
    let out = std::thread::spawn(move || sign_out(&handle, true));
    assert!(until(Duration::from_secs(5), || at(&app).ends_with("?leaving")));
    site.release(TOKEN);
    std::thread::sleep(Duration::from_millis(500));
    b.unstick();
    (back.join().unwrap(), out.join().unwrap());
    really_out(&app, &b, &site, "等最後幾句時回來");
}

#[test]
fn pressing_sign_out_cancels_a_sign_in_even_if_the_answer_is_no() {
    let site = Slow::new(&[TOKEN]);
    let (app, b) = busy(&site.base, false);
    let back = half_signed_in(&app, &site);
    sign_out(app.handle(), false);
    assert_eq!(at(&app), "tauri://localhost/?unsent=1");
    site.release(TOKEN);
    back.join().unwrap();
    assert_eq!((site.saw(OLD), site.saw(NEW)), (0, 1), "晚到的那張要作廢，現在用的不能動");
    assert_eq!((at(&app).as_str(), b.key.lock().unwrap().as_deref()), ("tauri://localhost/?unsent=1", Some("old-token")), "問到一半，畫面或憑證被換掉");
    assert!(app.state::<Shell>().http.has("old-token") && lock(&app.state::<Shell>().desk).unsent() == 1);
    // 之後重新登入照常
    let back = { let site = &site; site.log.lock().unwrap().clear(); half_signed_in(&app, site) };
    back.join().unwrap();
    assert!(app.state::<Shell>().http.has("new-token") && site.saw(NEW) == 0, "取消過一次，之後就登入不了");
}

// ───── 捨棄別人的字：App 自己問

fn discard(app: &AppHandle<MockRuntime>, args: Value) {
    let r = tauri::webview::InvokeRequest { cmd: "desk_discard".into(), callback: tauri::ipc::CallbackFn(0), error: tauri::ipc::CallbackFn(1), url: PAGE.parse().unwrap(), body: tauri::ipc::InvokeBody::Json(args), headers: Default::default(), invoke_key: INVOKE_KEY.into() };
    get_ipc_response(&window(app).unwrap(), r).unwrap();
}
fn others(app: &App<MockRuntime>) -> (usize, usize) { let s = lock(&app.state::<Shell>().desk).state(); (s.others, s.others_ending) }
fn kept(b: &Busy) -> bool { b.disk.lock().unwrap().as_ref().is_some_and(|d| String::from_utf8_lossy(d).contains("舊版留下")) }

#[test]
fn discarding_asks_in_a_window_the_page_cannot_skip() {
    let (app, b) = busy_with("http://127.0.0.1:9", true, Some(OLD_FILE));
    // 網頁帶什麼參數都一樣要問；取消就什麼都不動
    for (n, args) in [json!({}), json!({ "anyway": true }), json!({ "sure": true, "confirmed": true, "force": true })].into_iter().enumerate() {
        discard(app.handle(), args);
        assert_eq!((b.asked.lock().unwrap().len(), others(&app), kept(&b)), (n + 1, (1, 1), true), "沒有問，或取消了還是刪");
    }
    let words = b.asked.lock().unwrap()[0].clone();
    for w in ["另一個帳號或公司", "1 句", "1 場", "進行中", "救不回來"] { assert!(words.contains(w), "沒說「{w}」：{words}"); }
    assert!(!words.contains("舊版留下") && !words.contains("2222"), "露出內容或哪一場：{words}");
    *b.yes.lock().unwrap() = true;
    discard(app.handle(), json!({}));
    assert_eq!((others(&app), kept(&b), on(&app)), ((0, 0), false, true));
    // 沒有了就不問
    discard(app.handle(), json!({}));
    assert_eq!(b.asked.lock().unwrap().len(), 4);
    // 只有字、沒有待送的結束：不提場數
    let file = OLD_FILE.replace(r#"["22222222-2222-4222-8222-222222222222"]]"#, "[]]");
    let (app, b) = busy_with("http://127.0.0.1:9", true, Some(&file));
    discard(app.handle(), json!({}));
    let words = b.asked.lock().unwrap()[0].clone();
    assert!(words.contains("1 句") && !words.contains('場') && !words.contains("進行中") && !words.contains("0 "), "{words}");
}

#[test]
fn while_it_asks_the_app_goes_on_and_a_changed_answer_deletes_nothing() {
    // 問的時候：狀態問得到、再叫一次不會再跳一個
    let (app, b) = busy_with("http://127.0.0.1:9", true, Some(OLD_FILE));
    *b.yes.lock().unwrap() = true;
    let (handle, free) = (app.handle().clone(), Arc::new(Mutex::new(false)));
    let ok = free.clone();
    *b.meanwhile.lock().unwrap() = Some(Box::new(move || {
        *ok.lock().unwrap() = until(Duration::from_secs(2), || handle.state::<Shell>().desk.try_lock().is_ok());
        if !*ok.lock().unwrap() { return; }
        // 換一條執行緒叫，和網頁再按一次一樣；不能等第一次答完才回
        let (done, back) = std::sync::mpsc::channel();
        std::thread::spawn(move || { discard(&handle, json!({})); let _ = done.send(()); });
        *ok.lock().unwrap() = back.recv_timeout(Duration::from_secs(5)).is_ok();
    }));
    discard(app.handle(), json!({}));
    assert!(*free.lock().unwrap(), "問的時候整個 App 停住了，收音會斷；或再按一次就卡住");
    assert_eq!((b.asked.lock().unwrap().len(), others(&app)), (1, (0, 0)));

    // 問到一半換人：原本自己的一句變成別人的，句數不同，那一句沒問過
    let (app, b) = busy_with("http://127.0.0.1:9", false, Some(OLD_FILE));
    *b.yes.lock().unwrap() = true;
    let handle = app.handle().clone();
    *b.meanwhile.lock().unwrap() = Some(Box::new(move || {
        let shell = handle.state::<Shell>();
        lock(&shell.desk).signed_in(them());
        assert!(until(Duration::from_secs(5), || lock(&shell.desk).state().others == 2));
    }));
    discard(app.handle(), json!({}));
    assert_eq!((others(&app), kept(&b)), ((2, 1), true), "刪了沒問過的");

    // 換人之後句數剛好一樣，也不是問的那些
    let (app, b) = busy("http://127.0.0.1:9", false);
    let shell = app.state::<Shell>();
    lock(&shell.desk).signed_in(them());
    assert!(until(Duration::from_secs(5), || !on(&app) && others(&app) == (1, 0)));
    lock(&shell.desk).start("11111111-1111-4111-8111-111111111111", None, Lang::ZhTw);
    assert!(until(Duration::from_secs(5), || lock(&shell.desk).unsent() == 1));
    *b.yes.lock().unwrap() = true;
    let handle = app.handle().clone();
    *b.meanwhile.lock().unwrap() = Some(Box::new(move || {
        let shell = handle.state::<Shell>();
        lock(&shell.desk).signed_in(me());
        assert!(until(Duration::from_secs(5), || { let d = lock(&shell.desk); !d.listening() && d.unsent() == 1 && d.state().others == 1 }));
    }));
    discard(app.handle(), json!({}));
    assert_eq!((others(&app), lock(&shell.desk).unsent()), ((1, 0), 1), "刪了另一個人的");
}

/// 乙留下的句子，每一句寫幾秒後滿 7 天
fn left_by_them(soon: &[i64]) -> String {
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs() as i64;
    let items: Vec<Value> = soon.iter().enumerate().map(|(i, s)| json!({ "interview": "22222222-2222-4222-8222-222222222222", "saved": false, "patch": false, "at": now - 7 * 86_400 + s,
        "line": { "client_id": format!("33333333-3333-4333-8333-33333333333{i}"), "speaker": "candidate", "text": "乙留下的一句", "start_ms": 0, "end_ms": 900 } })).collect();
    json!({ "left": [{ "who": them(), "items": items, "ends": [] }] }).to_string()
}

#[test]
fn the_same_person_but_a_changed_list_deletes_nothing() {
    // 開著的時候一句滿 7 天：問的是兩句，剩一句
    let (app, b) = busy_with("http://127.0.0.1:9", true, Some(&left_by_them(&[4, 86_400])));
    assert_eq!(others(&app), (2, 0));
    *b.yes.lock().unwrap() = true;
    let handle = app.handle().clone();
    *b.meanwhile.lock().unwrap() = Some(Box::new(move || {
        assert!(until(Duration::from_secs(10), || lock(&handle.state::<Shell>().desk).state().others == 1));
    }));
    discard(app.handle(), json!({}));
    assert_eq!((b.asked.lock().unwrap().len(), others(&app)), (1, (1, 0)), "清單變了還是刪");

    // 換成乙錄一句再換回來，原本那句剛好滿 7 天：人一樣、句數一樣，已經不是問的那一句
    for soon in [4, 86_400] {
        let (app, b) = busy_with("http://127.0.0.1:9", false, Some(&left_by_them(&[soon])));
        assert_eq!(others(&app), (1, 0));
        *b.yes.lock().unwrap() = true;
        let (handle, n) = (app.handle().clone(), if soon == 4 { 1 } else { 2 });
        *b.meanwhile.lock().unwrap() = Some(Box::new(move || {
            let shell = handle.state::<Shell>();
            let wait = |what: &str, ok: &dyn Fn(&Desk) -> bool| assert!(until(Duration::from_secs(10), || ok(&lock(&shell.desk))), "{what}");
            lock(&shell.desk).signed_in(them());
            // 會滿 7 天的那句先等它刪掉，才開始錄新的
            wait("換成乙", &|d| !d.listening() && d.state().others == 1 && d.unsent() == n - 1);
            lock(&shell.desk).start("11111111-1111-4111-8111-111111111111", None, Lang::ZhTw);
            wait("乙錄了一句", &|d| d.listening() && d.unsent() == n);
            lock(&shell.desk).signed_in(me());
            wait("換回甲", &|d| !d.listening() && d.unsent() == 1 && d.state().others == n);
        }));
        discard(app.handle(), json!({}));
        assert_eq!((b.asked.lock().unwrap().len(), others(&app)), (1, (n, 0)), "刪了沒問過的");
    }
}

#[test]
fn the_menu_can_stop_while_it_asks() {
    let (app, b) = busy_with("http://127.0.0.1:9", true, Some(OLD_FILE));
    let (handle, stopped) = (app.handle().clone(), Arc::new(Mutex::new(false)));
    let ok = stopped.clone();
    // 選單的「停止收音」做的就是這一件事（lib.rs 的 on_menu_event）
    *b.meanwhile.lock().unwrap() = Some(Box::new(move || {
        let shell = handle.state::<Shell>();
        *ok.lock().unwrap() = until(Duration::from_secs(2), || shell.desk.try_lock().map(|mut d| d.stop()).is_ok()) && until(Duration::from_secs(3), || !lock(&shell.desk).listening());
    }));
    discard(app.handle(), json!({}));
    assert!(*stopped.lock().unwrap(), "問的時候停不了");
    assert_eq!(others(&app), (1, 1));
}

/// 真的視窗要人看（REAL-DEVICE.md 第 19 項）；這裡只看程式怎麼設按鍵
#[test]
fn no_button_answers_to_return_and_escape_cancels() {
    let code: String = include_str!("../../src/system.rs").lines().map(|l| l.split("//").next().unwrap()).collect::<Vec<_>>().join("\n");
    let mac = code.split("pub fn confirm").nth(1).unwrap();
    assert!(!mac.contains(r#""\r""#) && !mac.contains(r#""\n""#), "有按鈕設成 Return");
    let keys: Vec<&str> = mac.split(".setKeyEquivalent(").skip(1).map(|k| k.split(';').next().unwrap()).collect();
    assert_eq!(keys.len(), 2, "兩顆都要自己設，不然系統會把第一顆當成 Return：{keys:?}");
    assert!(keys[0].contains(r"\u{1b}") && !keys[1].contains(r"\u{1b}"), "第一顆「取消」才是 Esc：{keys:?}");
}
