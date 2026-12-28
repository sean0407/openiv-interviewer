//! OpenSaid 面試官桌面 App 的外殼。畫面是公司網站的網頁，規則在 opensaid-live；這裡只管視窗、指令、登入與系統。
mod commands;
mod system;

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering::SeqCst};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

use interview_audio::Device;
use opensaid_live::allowed::{Allowed, Look, PATIENCE};
use opensaid_live::ears::Listener;
use opensaid_live::http::{Http, Token};
use opensaid_live::login::Login;
use opensaid_live::{Access, Desk, Lang, Refused, Sending, Speaker, SystemClock, Way, Who};
use serde_json::{Value, json};
use tauri::ipc::CapabilityBuilder;
use tauri::menu::{Menu, MenuItem, Submenu};
use tauri::webview::{Cookie, NewWindowResponse, PageLoadEvent, WebviewWindowBuilder};
use tauri::{App, AppHandle, Builder, Emitter, Manager, RunEvent, Runtime, Url, WebviewWindow};

pub use commands::COMMANDS;

const LOCAL_PAGE: &str = "tauri://localhost/";
const STOP: &str = "tauri://localhost/stop";
const SIGN_OUT: &str = "tauri://localhost/sign-out";
/// 等瀏覽器登入最多這麼久；ui/main.js 也是 10 分鐘
const WAIT: Duration = Duration::from_secs(600);
/// 停止收音後，最多等這麼久把最後幾句收好
const LAST: Duration = Duration::from_secs(6);

/// 放憑證的地方
pub trait Vault: Send {
    fn get(&self) -> Option<String>;
    fn set(&mut self, secret: &str) -> anyhow::Result<()>;
    fn clear(&mut self);
}
/// 鑰匙圈裡記的憑證與是誰的；少一樣就當成沒有，要重新登入
pub fn remembered(vault: &dyn Vault) -> Option<(String, Who)> {
    let kept: Value = serde_json::from_str(&vault.get()?).ok()?;
    Some((kept["token"].as_str()?.into(), serde_json::from_value(kept.clone()).ok()?))
}
/// 跳出系統的確認視窗，等使用者按；只有按了「捨棄」才是 true
pub type Confirm = Box<dyn Fn(&str) -> bool + Send + Sync>;
pub struct Parts { pub desk: Desk, pub http: Http, pub vault: Box<dyn Vault>, pub confirm: Confirm }

struct Shell {
    home: Url,
    desk: Mutex<Desk>,
    http: Http,
    vault: Mutex<Box<dyn Vault>>,
    /// 正在等瀏覽器回來的那一次登入
    login: Mutex<Option<(Login, Instant)>>,
    /// 按過幾次登出。登入從開始到進網站，中間變了就不算；改的時候拿著 login
    outs: AtomicU64,
    /// 去登入之前在網站的哪一頁
    back: Mutex<Option<Url>>,
    /// 上次把網站的 cookie 放進視窗。放 cookie、換頁、換憑證、清 cookie 都拿著它；要一起拿時照 login、它、desk 的順序
    entered: Mutex<Option<Instant>>,
    /// 能不能收音，和 desk 的耳朵同一份
    allowed: Arc<Allowed>,
    confirm: Confirm,
    /// 確認視窗開著
    confirming: AtomicBool,
}
fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> { m.lock().unwrap_or_else(|e| e.into_inner()) }
fn window<R: Runtime>(app: &AppHandle<R>) -> Option<WebviewWindow<R>> { app.get_webview_window("main") }

// ───── 網址

/// 這個 App 是哪個網站的外殼：只收 https 的 origin；開發版另外可以連本機
pub fn site(s: &str, debug: bool) -> Result<Url, String> {
    let url = Url::parse(s).map_err(|e| e.to_string())?;
    let host = url.host_str().unwrap_or("");
    let near = debug && url.scheme() == "http" && ["127.0.0.1", "localhost"].contains(&host);
    // 網址會放進權限的規則，* 之類的不能混進去
    let plain = !host.is_empty() && host.bytes().all(|b| b.is_ascii_alphanumeric() || b".-".contains(&b));
    let origin = url.as_str().strip_suffix('/') == Some(&url.origin().ascii_serialization());
    if (url.scheme() == "https" || near) && plain && origin { Ok(url) } else { Err(format!("not an https origin: {s}")) }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Go { Here, SignIn, Browser, No }
pub fn guard(url: &Url, home: &Url) -> Go {
    if !url.username().is_empty() || url.password().is_some() { return Go::No; }
    if url.origin() == home.origin() {
        let p = url.path();
        return if p == "/login" || p.starts_with("/login/") || p.starts_with("/api/google/") { Go::SignIn } else { Go::Here };
    }
    match (url.scheme(), url.host_str()) {
        ("tauri", Some("localhost")) | ("http", Some("tauri.localhost")) => Go::Here,
        ("https" | "mailto", _) => Go::Browser,
        _ => Go::No,
    }
}
/// 可以在視窗裡打開嗎；不行的話，該去哪就去哪
fn may<R: Runtime>(app: &AppHandle<R>, url: &Url) -> bool {
    // 本機頁的「停止收音」是一個連結：本機頁叫不動 live_stop
    if url.as_str() == STOP { lock(&app.state::<Shell>().desk).stop(); return false; }
    if url.as_str() == SIGN_OUT { let app = app.clone(); std::thread::spawn(move || sign_out(&app, false)); return false; }
    match guard(url, &app.state::<Shell>().home) {
        Go::Here => return true,
        Go::Browser => system::browser(url),
        Go::SignIn => { let app = app.clone(); std::thread::spawn(move || expired(&app)); }
        Go::No => {}
    }
    false
}

// ───── 登入；以下都會等，不能在視窗的執行緒上叫

/// 本機頁顯示核對碼，再打開系統瀏覽器
fn sign_in<R: Runtime>(app: &AppHandle<R>) {
    let (shell, Some(w)) = (app.state::<Shell>(), window(app)) else { return };
    let login = Login::new();
    let Ok(url) = login.url(shell.home.as_str()).parse() else { return };
    if let Some(here) = site_page(&w, &shell) { *lock(&shell.back) = Some(here); }
    local_page(&w, &format!("wait={}", login.check().replace(' ', "")));
    *lock(&shell.login) = Some((login, Instant::now()));
    system::browser(&url);
}
/// 用這台電腦的憑證進網站，回到原來那一頁。outs 是開始時按過幾次登出
fn enter<R: Runtime>(app: &AppHandle<R>, outs: u64) -> Result<(), Refused> {
    let shell = app.state::<Shell>();
    let token = shell.http.mine()?;
    let set = shell.http.web_session_of(&token)?;
    // 等的時候換了人或按了登出：這個 cookie 不能放，也不能換頁
    let mut entered = lock(&shell.entered);
    if !shell.http.has(&token) || shell.outs.load(SeqCst) != outs { return Ok(()); }
    let (Ok(mut cookie), Some(w)) = (Cookie::parse(set), window(app)) else { return Err(Refused::Offline) };
    cookie.set_domain(shell.home.host_str().unwrap_or("").to_string());
    // 沒有期限的 cookie 只在記憶體，關掉 App 就沒了
    cookie.unset_expires();
    cookie.set_max_age(None);
    w.set_cookie(cookie).map_err(|_| Refused::Offline)?;
    *entered = Some(Instant::now());
    let back = lock(&shell.back).take();
    let to = site_page(&w, &shell).or(back).or(shell.home.join("interviews").ok()).ok_or(Refused::Offline)?;
    w.navigate(to).map_err(|_| Refused::Offline)
}
/// 網站要人登入：先用憑證再進一次；剛進過還這樣，就請人用瀏覽器登入
fn expired<R: Runtime>(app: &AppHandle<R>) {
    let shell = app.state::<Shell>();
    let outs = shell.outs.load(SeqCst);
    let just = lock(&shell.entered).is_some_and(|t| t.elapsed() < Duration::from_secs(60));
    if just || enter(app, outs) == Err(Refused::SignedOut) && shell.outs.load(SeqCst) == outs { sign_in(app); }
}
/// 瀏覽器用連結回來了
fn came_back<R: Runtime>(app: &AppHandle<R>, link: &Url) {
    let (shell, Some(w)) = (app.state::<Shell>(), window(app)) else { return };
    let mut waiting = lock(&shell.login);
    let Some(code) = waiting.as_ref().filter(|l| l.1.elapsed() < WAIT).and_then(|l| l.0.code(link.as_str())) else { return };
    let Some((login, _)) = waiting.take() else { return };
    let outs = shell.outs.load(SeqCst);
    drop(waiting);
    let done = shell.http.token(&code, login.verifier()).and_then(|t| {
        let token = t.token.clone();
        if now_is(&shell, t, outs) { return enter(app, outs); }
        // 等的時候按了登出：這一張沒有用過，請伺服器作廢
        shell.http.revoke_of(&token)
    });
    let _window = lock(&shell.entered);
    if shell.outs.load(SeqCst) != outs { return; }
    let _ = w.set_focus();
    if done.is_err() { local_page(&w, "failed"); }
}
/// 換憑證與換人。兩件事在 desk 這把鎖裡一起做：要送什麼、用哪張憑證，都是拿著這把鎖決定的，所以不會用新的憑證送前一個人的字。
/// 中間按過登出就什麼都不動，回 false
fn now_is(shell: &Shell, t: Token, outs: u64) -> bool {
    // 登出要先拿到這把鎖才算按下，所以不會換到一半
    let _login = lock(&shell.login);
    if shell.outs.load(SeqCst) != outs { return false; }
    // 鑰匙圈寫不進去也能用，只是下次打開要再登入；舊的那張不能留著，那可能是另一個人
    let mut vault = lock(&shell.vault);
    if vault.set(&json!({ "token": t.token, "me": t.who.me, "tenant": t.who.tenant }).to_string()).is_err() { vault.clear(); }
    drop(vault);
    let _window = lock(&shell.entered);
    let mut desk = lock(&shell.desk);
    shell.http.set_token(Some(t.token));
    desk.signed_in(t.who);
    true
}
/// 收音中取消登入：回到原來那一頁接著看
fn still_listening<R: Runtime>(w: &WebviewWindow<R>, shell: &Shell) -> bool {
    if !lock(&shell.desk).listening() { return false; }
    lock(&shell.back).take().is_some_and(|to| w.navigate(to).is_ok())
}
/// 停止收音、送完、作廢憑證，再清掉這台電腦上的。還有句子沒送出就先問，anyway 是問過了
fn sign_out<R: Runtime>(app: &AppHandle<R>, anyway: bool) {
    let (shell, Some(w)) = (app.state::<Shell>(), window(app)) else { return };
    // 正在進行的登入從這裡開始不算，不管最後有沒有真的登出
    {
        let mut login = lock(&shell.login);
        shell.outs.fetch_add(1, SeqCst);
        *login = None;
    }
    lock(&shell.desk).stop();
    {
        let _window = lock(&shell.entered);
        if let Some(here) = site_page(&w, &shell) { *lock(&shell.back) = Some(here); }
        local_page(&w, "leaving");
    }
    let busy = || { let d = lock(&shell.desk); d.listening() || !anyway && d.unsent() + d.ending() > 0 && d.state().sending == Sending::Ok };
    until(LAST, || !busy());
    let (on, mine, more) = {
        let d = lock(&shell.desk);
        let s = d.state();
        (d.listening(), d.unsent(), [("ending", d.ending()), ("others", s.others), ("others_ending", s.others_ending)])
    };
    // 還沒收完就什麼都不清，問過了也一樣
    if on || !anyway && mine + more.iter().map(|m| m.1).sum::<usize>() > 0 {
        let more: String = more.iter().filter(|m| m.1 > 0).map(|(name, n)| format!("&{name}={n}")).collect();
        return local_page(&w, &format!("unsent={mine}{more}{}", if on { "&closing" } else { "" }));
    }

    let revoked = shell.http.revoke().is_ok();
    lock(&shell.vault).clear();
    let mut entered = lock(&shell.entered);
    {
        let mut desk = lock(&shell.desk);
        shell.http.set_token(None);
        desk.forget();
    }
    (*lock(&shell.back), *entered) = (None, None);
    // 伺服器作廢不了視窗裡的 cookie，一定要看到它不見了才算
    let _ = w.clear_all_browsing_data();
    let clean = until(Duration::from_secs(3), || w.cookies().is_ok_and(|all| {
        let mut ours = all.into_iter().filter(|c| c.name() == "iv_session").peekable();
        let none = ours.peek().is_none();
        for c in ours { let _ = w.delete_cookie(c); }
        none
    }));
    local_page(&w, match (clean, revoked) { (true, true) => "out", (true, false) => "out=token", (false, true) => "out=cookie", (false, false) => "out=both" });
}
/// 等到好了為止，最多等這麼久；回傳好了沒
fn until(most: Duration, ok: impl Fn() -> bool) -> bool {
    let t = Instant::now();
    loop {
        if ok() { return true; }
        if t.elapsed() >= most { return false; }
        std::thread::sleep(Duration::from_millis(50));
    }
}
fn site_page<R: Runtime>(w: &WebviewWindow<R>, shell: &Shell) -> Option<Url> { w.url().ok().filter(|u| u.origin() == shell.home.origin()) }
fn local_page<R: Runtime>(w: &WebviewWindow<R>, say: &str) { let _ = Url::parse(&format!("{LOCAL_PAGE}?{say}")).map(|u| w.navigate(u)); }

// ───── 指令；叫不叫得動由權限決定。(async) 的會等，不能佔住視窗

type Shared<'a> = tauri::State<'a, Shell>;

#[tauri::command]
fn live_state(shell: Shared) -> opensaid_live::State { lock(&shell.desk).state() }
/// 系統不回答時最多等幾秒，網頁就會繼續說「正在檢查」；晚一點答了再請網頁看一次
#[tauri::command]
async fn live_check<R: Runtime>(app: AppHandle<R>) -> Result<Value, &'static str> {
    // 會等，所以不佔住其他指令要用的執行緒
    tauri::async_runtime::spawn_blocking(move || check(&app)).await.unwrap_or(Err(UNKNOWN))
}
const UNKNOWN: &str = "permission_unknown";
fn check<R: Runtime>(app: &AppHandle<R>) -> Result<Value, &'static str> {
    let shell = app.state::<Shell>();
    let a = &shell.allowed;
    // 三個一起問，一起等
    let (mic, sound, list, until) = (a.mic.ask(), CALLS.then(|| a.sound.ask()), a.microphones.ask(), Instant::now() + PATIENCE);
    let (mic, sound, list) = (get(app, &a.mic, mic, until), sound.map(|s| get(app, &a.sound, s, until)), get(app, &a.microphones, list, until));
    let (Some(mic), Some(list)) = (mic, list) else { return Err(UNKNOWN) };
    let all: Vec<Value> = list.into_iter().map(|m| json!({ "id": m.id, "name": m.name, "is_default": m.is_default })).collect();
    let mut check = json!({ "access": word(mic), "microphones": all });
    // 沒打開就不說，網頁就不會讓人選
    if let Some(s) = sound { check["sound"] = s.map_or("unknown", word).into(); }
    Ok(check)
}
fn get<R: Runtime, T: Clone + Send + 'static>(app: &AppHandle<R>, look: &Look<T>, ticket: u64, until: Instant) -> Option<T> {
    let got = look.wait(ticket, until).or_else(|| look.recent());
    if got.is_none() {
        let app = app.clone();
        // 網頁回到視窗時會再看一次權限，用的就是這個事件
        look.then(move || { let _ = window(&app).map(|w| w.eval("window.dispatchEvent(new Event('focus'))")); });
    }
    got
}
/// 會跳出系統視窗。Mac 最多等 60 秒；Windows 規定在主執行緒上叫，不等使用者答
#[tauri::command(async)]
fn live_ask<R: Runtime>(app: AppHandle<R>, what: Option<String>) -> Result<&'static str, String> {
    let (device, shell) = (device(what)?, app.state::<Shell>());
    let main = |f: Box<dyn FnOnce() + Send>| app.run_on_main_thread(f).is_ok();
    shell.allowed.ask(device, if cfg!(windows) { Some(&main) } else { None }).map(word).ok_or_else(|| UNKNOWN.into())
}
/// 沒說就是麥克風（舊的網頁）
fn device(what: Option<String>) -> Result<Device, String> {
    match what.as_deref() {
        None | Some("mic") => Ok(Device::Microphone),
        Some("sound") if CALLS => Ok(Device::SystemSound),
        _ => Err("unknown device".into()),
    }
}
fn word(a: Access) -> &'static str { match a { Access::Granted => "granted", Access::Denied => "denied", Access::NotAsked => "not_asked" } }
fn language(s: &str) -> Result<Lang, String> { match s { "zh-TW" => Ok(Lang::ZhTw), "en-US" => Ok(Lang::EnUs), _ => Err("unknown language".into()) } }
#[tauri::command]
fn live_start(shell: Shared, interview: String, mic: Option<String>, lang: String, way: Option<Way>) -> Result<(), String> {
    let (id, lang) = (uuid::Uuid::try_parse(&interview).map_err(|e| e.to_string())?, language(&lang)?);
    if way == Some(Way::Call) && !CALLS { return Err("online meetings are off".into()); }
    let (id, mut desk) = (id.to_string(), lock(&shell.desk));
    if way == Some(Way::Call) { desk.start_call(&id, mic, lang) } else { desk.start(&id, mic, lang) }
    Ok(())
}
#[tauri::command]
fn live_stop(shell: Shared) { lock(&shell.desk).stop() }
#[tauri::command]
fn live_end(shell: Shared) { lock(&shell.desk).end() }
#[tauri::command]
fn live_speaking(shell: Shared, speaker: Speaker) { lock(&shell.desk).speaking(speaker) }
#[tauri::command]
fn live_fix(shell: Shared, client_id: String, speaker: Speaker) { lock(&shell.desk).fix(&client_id, speaker) }
#[tauri::command]
fn live_lang(shell: Shared, lang: String) -> Result<(), String> { lock(&shell.desk).set_lang(language(&lang)?); Ok(()) }
#[tauri::command(async)]
fn desk_sign_in<R: Runtime>(app: AppHandle<R>) { sign_in(&app) }
/// 刪掉別人留下的。網頁說的不算，由 App 自己問；問的時候不拿著 desk，收音照常
#[tauri::command(async)]
fn desk_discard(shell: Shared) {
    if shell.confirming.swap(true, SeqCst) { return; }
    // 不管怎麼離開都要放開，不然以後就問不了
    struct Done<'a>(&'a AtomicBool);
    impl Drop for Done<'_> { fn drop(&mut self) { self.0.store(false, SeqCst) } }
    let _done = Done(&shell.confirming);
    let seen = lock(&shell.desk).others();
    let (lines, ends) = (seen.lines(), seen.ends());
    let mut left = vec![];
    if lines > 0 { left.push(format!("{lines} 句")); }
    if ends > 0 { left.push(format!("結束面試 {ends} 場")); }
    if left.is_empty() { return; }
    let more = if ends > 0 { format!("那 {ends} 場會一直顯示「進行中」，要再進那一場按「結束面試」。") } else { String::new() };
    if !(shell.confirm)(&format!("另一個帳號或公司還沒送出的 {}會從這台電腦刪掉，救不回來。{more}", left.join("、"))) { return; }
    // 答的是剛才問的那些：換了人、多了少了，或換成別的，就不刪，下次再問
    let mut desk = lock(&shell.desk);
    if desk.others() == seen { desk.discard(); }
}
#[tauri::command]
fn desk_settings(what: Option<String>) -> Result<(), String> { system::settings(device(what)?); Ok(()) }
/// 進網站。正在等登入時就是取消那一次
#[tauri::command(async)]
fn desk_open<R: Runtime>(app: AppHandle<R>) -> Result<(), String> {
    let shell = app.state::<Shell>();
    let outs = shell.outs.load(SeqCst);
    let cancelled = lock(&shell.login).take().is_some();
    if cancelled && window(&app).is_some_and(|w| still_listening(&w, &shell)) { return Ok(()); }
    enter(&app, outs).map_err(|e| match e { Refused::SignedOut => "signed_out".into(), Refused::Offline => "offline".into(), Refused::Code(c) => c })
}
#[tauri::command(async)]
fn desk_sign_out<R: Runtime>(app: AppHandle<R>, anyway: Option<bool>) { sign_out(&app, anyway == Some(true)) }

// ───── 組起來

pub fn make<R: Runtime>(builder: Builder<R>, home: &Url, parts: Parts) -> tauri::Result<App<R>> { make_with(builder, home, parts, Allowed::system()) }
pub fn make_with<R: Runtime>(builder: Builder<R>, home: &Url, parts: Parts, allowed: Arc<Allowed>) -> tauri::Result<App<R>> {
    let shell = Shell { home: home.clone(), desk: Mutex::new(parts.desk), http: parts.http, vault: Mutex::new(parts.vault), login: Mutex::default(), outs: AtomicU64::new(0), back: Mutex::default(), entered: Mutex::default(), allowed, confirm: parts.confirm, confirming: AtomicBool::new(false) };
    let app = builder.manage(shell).invoke_handler(tauri::generate_handler![
        live_state, live_check, live_ask, live_start, live_stop, live_end, live_speaking, live_fix, live_lang, desk_sign_in, desk_settings, desk_open, desk_sign_out, desk_discard
    ]).build(tauri::generate_context!())?;

    let allow = |to: CapabilityBuilder, list: &[&str]| list.iter().fold(to.window("main"), |to, name| to.permission(format!("allow-{}", name.replace('_', "-"))));
    let ours = allow(CapabilityBuilder::new("site").local(false).remote(format!("{home}*")), &commands::SITE);
    app.add_capability(ours.permission("core:event:allow-listen").permission("core:event:allow-unlisten"))?;
    app.add_capability(allow(CapabilityBuilder::new("local"), &commands::LOCAL))?;

    let config = app.config().app.windows[0].clone();
    let (a, b) = (app.handle().clone(), app.handle().clone());
    WebviewWindowBuilder::from_config(&app, &config)?
        .on_navigation(move |url| may(&a, url))
        .on_new_window(move |url, _| {
            // 只有一個視窗：自己的網頁就在原地打開
            if may(&b, &url) { let _ = window(&b).map(|w| w.navigate(url)); }
            NewWindowResponse::Deny
        })
        .on_download(|_, _| false)
        .on_page_load(|w, e| if e.event() == PageLoadEvent::Finished {
            let on = lock(&w.state::<Shell>().desk).listening();
            tell(&w, on);
        })
        .build()?;

    let handle = app.handle().clone();
    std::thread::spawn(move || run_desk(&handle));
    Ok(app)
}
/// 不管在哪一頁都看得到正在收音：視窗標題，加上本機頁自己的一塊
fn tell<R: Runtime>(w: &WebviewWindow<R>, on: bool) {
    let _ = w.set_title(if on { "正在收音 — OpenSaid" } else { "OpenSaid" });
    if w.url().is_ok_and(|u| u.scheme() == "tauri") { let _ = w.eval(format!("listening({on})")); }
}
/// 規則那一半要一直有人叫；有變就告訴畫面
fn run_desk<R: Runtime>(app: &AppHandle<R>) {
    let (shell, mut awake) = (app.state::<Shell>(), None);
    loop {
        let (change, on) = { let mut d = lock(&shell.desk); (d.step(), d.listening()) };
        if let Some(s) = change { let _ = app.emit_to("main", "live", s); }
        if on != awake.is_some() {
            awake = on.then(system::Awake::new);
            if let Some(w) = window(app) { tell(&w, on); }
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

/// 線上會議會收到電腦播放的所有聲音，所以正式版先關著，編譯時給 OPENSAID_CALL=on 才有；開發版本來就有，給 off 可以關掉
const CALLS: bool = calls(option_env!("OPENSAID_CALL"), cfg!(debug_assertions));
const fn calls(set: Option<&str>, debug: bool) -> bool {
    match set { None => debug, Some(s) => matches!(s.as_bytes(), b"on") }
}

const SITE: Option<&str> = option_env!("OPENSAID_SITE");
const _: () = assert!(SITE.is_some() || cfg!(debug_assertions), "set OPENSAID_SITE to the site this app is for, such as https://opensaid.example.com");

pub fn run() {
    let home = site(SITE.unwrap_or("http://127.0.0.1:3210"), cfg!(debug_assertions)).expect("OPENSAID_SITE");
    let vault = system::Keychain::token(&home);
    let (token, who) = remembered(&vault).unzip();
    let http = Http::new(home.as_str(), token);
    let allowed = Allowed::system();
    let ears = Listener::new(interview_audio::engine::apple()).sharing(allowed.clone());
    let mut desk = Desk::new(Box::new(ears), Box::new(http.clone()), system::unsent(&home), Arc::new(SystemClock));
    if let Some(who) = who { desk.signed_in(who); }
    let builder = Builder::default()
        .menu(|app| {
            let menu = Menu::default(app)?;
            let item = |app, id: &str, name: &str| MenuItem::with_id(app, id, name, true, None::<&str>);
            menu.insert(&Submenu::with_items(app, "帳號", true, &[&item(app, "sign_out", "登出這台電腦")?])?, 1)?;
            // 網站打不開、畫面空白時也停得了
            menu.insert(&Submenu::with_items(app, "收音", true, &[&item(app, "stop", "停止收音")?])?, 2)?;
            Ok(menu)
        })
        .on_menu_event(|app, e| match e.id().as_ref() {
            "sign_out" => { let app = app.clone(); std::thread::spawn(move || sign_out(&app, false)); }
            "stop" => lock(&app.state::<Shell>().desk).stop(),
            _ => {}
        });
    // 視窗在 make 裡才開；還沒有視窗就問不了，當成取消
    let opened = Arc::new(OnceLock::<AppHandle>::new());
    let handle = opened.clone();
    let confirm = Box::new(move |words: &str| handle.get().and_then(window).is_some_and(|w| system::confirm(&w, words)));
    let app = make_with(builder, &home, Parts { desk, http, vault: Box::new(vault), confirm }, allowed).expect("OpenSaid could not start");
    let _ = opened.set(app.handle().clone());
    app.run(|app, e| match e {
        RunEvent::Opened { urls } => for url in urls { let app = app.clone(); std::thread::spawn(move || came_back(&app, &url)); },
        // 關掉 App 前把最後幾句收好
        RunEvent::Exit => {
            let shell = app.state::<Shell>();
            lock(&shell.desk).stop();
            until(LAST, || !lock(&shell.desk).listening());
        }
        _ => {}
    });
}

#[test]
fn online_meetings_are_off_unless_the_release_says_on() {
    for (set, debug, want) in [(None, false, false), (Some(""), false, false), (Some("off"), false, false), (Some("true"), false, false), (Some("on"), false, true), (None, true, true), (Some("off"), true, false)] {
        assert_eq!(calls(set, debug), want, "{set:?} {debug}");
    }
}

#[cfg(test)]
#[path = "../tests/inside/mod.rs"]
mod inside;

#[cfg(test)]
#[path = "../tests/kit/mod.rs"]
mod kit;
/// 換人的那一刻：tests/inside 之外補的，看得到的只有鎖住時與等回覆時
#[cfg(test)]
mod changing {
    use super::*;
    use std::io::{Read, Write};

    #[test]
    fn the_token_does_not_change_before_the_person_does() {
        let (base, log) = kit::site_that(Some("200 OK"));
        let (app, _) = kit::busy(&base, false);
        let shell = app.state::<Shell>();
        let login = Login::new();
        let link: Url = format!("opensaid://login?code=abc&state={}", login.url("https://x").split_once("state=").unwrap().1).parse().unwrap();
        *lock(&shell.login) = Some((login, Instant::now()));
        // 規則那一半正在忙：這時候送出去的還是前一個人的，憑證不能先換
        let desk = lock(&shell.desk);
        let handle = app.handle().clone();
        let back = std::thread::spawn(move || came_back(&handle, &link));
        assert!(until(Duration::from_secs(5), || !log.lock().unwrap().is_empty()));
        std::thread::sleep(Duration::from_millis(300));
        assert!(shell.http.has("old-token") && desk.unsent() == 1, "人還沒換，憑證先換了");
        drop(desk);
        back.join().unwrap();
        let s = lock(&shell.desk).state();
        assert!(shell.http.has("new-token") && s.lines.is_empty() && s.interview.is_none());
    }

    #[test]
    fn a_cookie_asked_for_by_the_last_person_is_not_used() {
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let (app, _) = kit::busy(&format!("http://{}", l.local_addr().unwrap()), false);
        let (shell, handle) = (app.state::<Shell>(), app.handle().clone());
        let entering = std::thread::spawn(move || enter(&handle, 0));
        let mut s = l.accept().unwrap().0;
        let mut sent = [0; 4096];
        let n = s.read(&mut sent).unwrap();
        assert!(String::from_utf8_lossy(&sent[..n]).contains("Bearer old-token"));
        assert!(now_is(&shell, Token { token: "new-token".into(), expires_at: String::new(), who: kit::them() }, 0));
        s.write_all(b"HTTP/1.1 200 OK\r\nSet-Cookie: iv_session=a.b; Path=/\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}").unwrap();
        assert_eq!(entering.join().unwrap(), Ok(()));
        assert!(lock(&shell.entered).is_none(), "放了前一個人的 cookie");
    }

    #[test]
    fn what_was_asked_of_one_person_is_not_the_answer_of_the_next() {
        // 別人留下的一模一樣，只有登入的人換了
        let (app, b) = kit::busy_with("http://127.0.0.1:9", true, Some(kit::OLD_FILE));
        let shell = app.state::<Shell>();
        lock(&shell.desk).stop();
        assert!(until(Duration::from_secs(5), || { let d = lock(&shell.desk); d.unsent() == 0 && !d.listening() }));
        *b.yes.lock().unwrap() = true;
        let handle = app.handle().clone();
        *b.meanwhile.lock().unwrap() = Some(Box::new(move || lock(&handle.state::<Shell>().desk).signed_in(kit::them())));
        desk_discard(app.state());
        let left = || { let s = lock(&shell.desk).state(); (s.others, s.others_ending) };
        assert_eq!((b.asked.lock().unwrap().len(), left()), (1, (1, 1)));
        // 再按一次是重新問，不是沿用上次的答案
        desk_discard(app.state());
        assert_eq!((b.asked.lock().unwrap().len(), left()), (2, (0, 0)));
    }
}
