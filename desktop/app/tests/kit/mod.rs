//! shell.rs 與 inside 共用：正在收音的假電腦，和本機的假網站。
#![allow(dead_code)]
use std::io::{BufRead, BufReader, Write};
use std::net::TcpListener;
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, SystemTime};

use opensaid_live::http::Http;
use opensaid_live::{Access, Ask, Desk, Ears, Event, Keep, Lang, Look, Net, Refused, Reply, Sound, SystemClock, Way, Who};
use tauri::test::{MockRuntime, mock_builder};

// 外殼的東西由用的那一邊帶進來：從外面測是 opensaid_app，從裡面測是 crate
use super::{Parts, Vault, make};

pub fn me() -> Who { Who { me: "aaaaaaaa-0000-4000-8000-000000000001".into(), tenant: "cccccccc-0000-4000-8000-000000000001".into() } }
/// 換憑證成功時假網站說的是誰
pub fn them() -> Who { Who { me: "aaaaaaaa-0000-4000-8000-000000000002".into(), ..me() } }
/// 舊版 App 留下的檔案，沒有寫是誰的
pub const OLD_FILE: &str = r#"[[{"interview":"22222222-2222-4222-8222-222222222222","line":{"client_id":"33333333-3333-4333-8333-333333333333","speaker":"candidate","text":"舊版留下的一句","start_ms":0,"end_ms":900},"saved":false,"patch":false}],["22222222-2222-4222-8222-222222222222"]]"#;

/// 收著音、連不上公司的電腦：聽到一句，存檔與鑰匙圈都看得到
#[derive(Clone, Default)]
pub struct Busy { sounds: Arc<Mutex<Vec<Sound>>>, replies: Arc<Mutex<Vec<(u64, Result<Reply, Refused>)>>>, pub disk: Arc<Mutex<Option<Vec<u8>>>>, pub key: Arc<Mutex<Option<String>>>, takes: bool,
    /// 關了麥克風，最後幾句一直沒收完
    pub stuck: Arc<Mutex<bool>>,
    /// 確認視窗：問過哪些話、按不按確定、開著的時候發生什麼事
    pub asked: Arc<Mutex<Vec<String>>>, pub yes: Arc<Mutex<bool>>, pub meanwhile: Arc<Mutex<Option<Box<dyn FnOnce() + Send>>>> }
impl Busy {
    pub fn unstick(&self) { *self.stuck.lock().unwrap() = false; self.sounds.lock().unwrap().push(Sound::Event(Event::Stopped)); }
    fn confirm(&self, words: &str) -> bool {
        self.asked.lock().unwrap().push(words.into());
        let f = self.meanwhile.lock().unwrap().take();
        if let Some(f) = f { f() }
        *self.yes.lock().unwrap()
    }
}
impl Ears for Busy {
    fn access(&self) -> Access { Access::Granted }
    fn sound(&self) -> Access { Access::Granted }
    fn open(&mut self, _: Way, _: Option<String>, _: Lang) {
        let said = Event::Final { speaker: interview_audio::Speaker::Room, text: "還沒送的一句".into(), span: interview_audio::Span { start: 0.0, end: 1.0 } };
        self.sounds.lock().unwrap().extend([Sound::Opened, Sound::Event(said)]);
    }
    fn poll(&mut self) -> Vec<Sound> { std::mem::take(&mut self.sounds.lock().unwrap()) }
    fn set_lang(&mut self, _: Lang) {}
    fn close(&mut self) { if !*self.stuck.lock().unwrap() { self.sounds.lock().unwrap().push(Sound::Event(Event::Stopped)); } }
}
impl Net for Busy {
    fn send(&mut self, id: u64, ask: Ask) {
        let r = match ask {
            Ask::Look { .. } => Ok(Reply::Look(Look { status: "live".into(), transcript: true, call: true, terms: vec![], last_ms: 0 })),
            Ask::Start { .. } => Ok(Reply::Started(SystemTime::now())),
            Ask::Save { lines, .. } if self.takes => Ok(Reply::Saved(lines.into_iter().map(|l| l.client_id).collect())),
            _ => Err(Refused::Offline),
        };
        self.replies.lock().unwrap().push((id, r));
    }
    fn poll(&mut self) -> Vec<(u64, Result<Reply, Refused>)> { std::mem::take(&mut self.replies.lock().unwrap()) }
}
impl Keep for Busy {
    fn load(&mut self) -> Option<Vec<u8>> { self.disk.lock().unwrap().clone() }
    fn save(&mut self, b: &[u8]) -> anyhow::Result<()> { *self.disk.lock().unwrap() = Some(b.into()); Ok(()) }
    fn clear(&mut self) { *self.disk.lock().unwrap() = None; }
}
impl Vault for Busy {
    fn get(&self) -> Option<String> { self.key.lock().unwrap().clone() }
    fn set(&mut self, s: &str) -> anyhow::Result<()> { *self.key.lock().unwrap() = Some(s.into()); Ok(()) }
    fn clear(&mut self) { *self.key.lock().unwrap() = None; }
}
/// 記下每個要求的第一行與憑證，都回 status；None 是沒有人在聽
pub fn site_that(status: Option<&str>) -> (String, Arc<Mutex<Vec<String>>>) {
    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    let (base, log) = (format!("http://{}", l.local_addr().unwrap()), Arc::new(Mutex::new(vec![])));
    let (Some(status), all) = (status.map(String::from), log.clone()) else { return (base, log) };
    std::thread::spawn(move || for s in l.incoming() {
        let mut s = s.unwrap();
        let head: Vec<String> = BufReader::new(s.try_clone().unwrap()).lines().map_while(Result::ok).take_while(|l| !l.is_empty()).collect();
        let who = head.iter().find(|h| h.to_lowercase().starts_with("authorization:")).map_or("", |h| h.split_once(':').unwrap().1.trim());
        all.lock().unwrap().push(format!("{} {who}", head[0]));
        let body = match &status[..3] { "401" => r#"{"error":{"code":"signed_out","message":"x"}}"#.into(), "400" => r#"{"error":{"code":"state","message":"x"}}"#.into(), "200" => format!(r#"{{"token":"new-token","expires_at":"2027-01-01T00:00:00.000Z","me":"{}","tenant":"{}"}}"#, them().me, them().tenant), _ => String::new() };
        let size = if status.starts_with("204") { String::new() } else { format!("Content-Length: {}\r\n", body.len()) };
        let _ = s.write_all(format!("HTTP/1.1 {status}\r\n{size}Set-Cookie: iv_session=a.b; Path=/\r\nConnection: close\r\n\r\n{body}").as_bytes());
    });
    (base, log)
}
/// 換憑證給 new-token、作廢回 204 的假網站。hold 扣著的要求先不回，release 才回；都記在 log
pub struct Slow { pub base: String, pub log: Arc<Mutex<Vec<String>>>, held: Arc<(Mutex<Vec<String>>, Condvar)> }
impl Slow {
    pub fn new(hold: &[&str]) -> Slow {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let s = Slow { base: format!("http://{}", l.local_addr().unwrap()), log: Arc::default(), held: Arc::new((Mutex::new(hold.iter().map(|h| h.to_string()).collect()), Condvar::new())) };
        let (log, held) = (s.log.clone(), s.held.clone());
        std::thread::spawn(move || for c in l.incoming() {
            let (mut c, log, held) = (c.unwrap(), log.clone(), held.clone());
            std::thread::spawn(move || {
                let head: Vec<String> = BufReader::new(c.try_clone().unwrap()).lines().map_while(Result::ok).take_while(|l| !l.is_empty()).collect();
                let who = head.iter().find(|h| h.to_lowercase().starts_with("authorization:")).map_or("", |h| h.split_once(':').unwrap().1.trim());
                let what = format!("{} {who}", head[0].trim_end_matches(" HTTP/1.1")).trim_end().to_string();
                log.lock().unwrap().push(what.clone());
                drop(held.1.wait_timeout_while(held.0.lock().unwrap(), Duration::from_secs(9), |h| h.contains(&what)).unwrap());
                let body = if what.contains("/token") { format!(r#"{{"token":"new-token","expires_at":"2027-01-01T00:00:00.000Z","me":"{}","tenant":"{}"}}"#, them().me, them().tenant) } else { "{}".into() };
                let _ = c.write_all(if what.starts_with("DELETE") { "HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n".into() } else { format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nSet-Cookie: iv_session=a.b; Path=/\r\nConnection: close\r\n\r\n{body}", body.len()) }.as_bytes());
            });
        });
        s
    }
    pub fn release(&self, what: &str) { self.held.0.lock().unwrap().retain(|h| h != what); self.held.1.notify_all(); }
    pub fn saw(&self, what: &str) -> usize { self.log.lock().unwrap().iter().filter(|l| *l == what).count() }
}
/// 收音中、有一句還沒送
pub fn busy(base: &str, takes: bool) -> (tauri::App<MockRuntime>, Busy) { busy_with(base, takes, None) }
/// file 是打開 App 之前就在的檔案
pub fn busy_with(base: &str, takes: bool, file: Option<&str>) -> (tauri::App<MockRuntime>, Busy) {
    let b = Busy { takes, ..Default::default() };
    *b.key.lock().unwrap() = Some("old-token".into());
    *b.disk.lock().unwrap() = file.map(|f| f.into());
    let mut desk = Desk::new(Box::new(b.clone()), Box::new(b.clone()), Box::new(b.clone()), Arc::new(SystemClock));
    desk.signed_in(me());
    desk.start("11111111-1111-4111-8111-111111111111", None, Lang::ZhTw);
    for _ in 0..6 { desk.step(); }
    assert_eq!((desk.unsent(), desk.listening()), (1, true));
    (make(mock_builder(), &"https://opensaid.example.com".parse().unwrap(), Parts { desk, http: Http::new(base, Some("old-token".into())), vault: Box::new(b.clone()), confirm: { let b = b.clone(); Box::new(move |words: &str| b.confirm(words)) } }).unwrap(), b)
}
