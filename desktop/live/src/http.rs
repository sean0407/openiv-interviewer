//! 對公司網站的 HTTP。憑證只在記憶體，只給自己的網站；看不懂的回覆一律當成連不上，才不會因此丟掉句子。
use std::fmt;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use serde::Deserialize;
use serde_json::{Value, json};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};
use ureq::http::{HeaderMap, Request, Response};
use ureq::{Agent, Body};

use crate::{Ask, Net, Refused, Reply, Who};

type Done = Vec<(u64, Result<Reply, Refused>)>;

/// 複製出來的是同一個：共用憑證與回覆
#[derive(Clone)]
pub struct Http { base: String, agent: Agent, token: Arc<Mutex<Option<String>>>, done: Arc<Mutex<Done>> }

#[derive(Deserialize)]
pub struct Token { pub token: String, pub expires_at: String, #[serde(flatten)] pub who: Who }

impl fmt::Debug for Http { fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result { write!(f, "Http({})", self.base) } }
impl fmt::Debug for Token { fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result { write!(f, "Token(expires {})", self.expires_at) } }

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> { m.lock().unwrap_or_else(|e| e.into_inner()) }
/// 登入時只說是哪一種系統，不說電腦名稱、版本或網路位址
fn system() -> &'static str { match std::env::consts::OS { "macos" => "mac", "windows" => "windows", _ => "unknown" } }
fn is_id(s: &str) -> bool { s.len() == 36 && uuid::Uuid::try_parse(s).is_ok() }

impl Http {
    pub fn new(site: &str, token: Option<String>) -> Http {
        let agent = Agent::config_builder().timeout_global(Some(Duration::from_secs(10))).max_redirects(0).max_redirects_will_error(false).http_status_as_error(false).build().into();
        Http { base: site.trim_end_matches('/').into(), agent, token: Arc::new(Mutex::new(token)), done: Arc::default() }
    }
    /// 換人時要和 Desk::signed_in 在同一把鎖裡一起叫
    pub fn set_token(&self, token: Option<String>) { *lock(&self.token) = token; }
    pub fn has(&self, token: &str) -> bool { lock(&self.token).as_deref() == Some(token) }

    /// 用登入連結的代碼換憑證。會等
    pub fn token(&self, code: &str, verifier: &str) -> Result<Token, Refused> {
        let got = self.call("POST", "token", Some(json!({ "code": code, "verifier": verifier, "system": system() })), None)?;
        serde_json::from_value(got.1).map_err(|_| Refused::Offline)
    }
    /// 給視窗用的 cookie（整段 Set-Cookie）。會等
    pub fn web_session(&self) -> Result<String, Refused> { self.web_session_of(&self.mine()?) }
    pub fn web_session_of(&self, token: &str) -> Result<String, Refused> {
        let (headers, _) = self.call("POST", "session", None, Some(token.into()))?;
        headers.get_all("set-cookie").iter().filter_map(|c| c.to_str().ok()).find(|c| c.starts_with("iv_session=")).map(String::from).ok_or(Refused::Offline)
    }

    /// 作廢這台電腦的憑證；早就無效了也算好。會等
    pub fn revoke(&self) -> Result<(), Refused> { self.mine().map_or(Ok(()), |t| self.revoke_of(&t)) }
    pub fn revoke_of(&self, token: &str) -> Result<(), Refused> {
        match self.call("DELETE", "session", None, Some(token.into())) { Ok(_) | Err(Refused::SignedOut) => Ok(()), Err(e) => Err(e) }
    }

    pub fn mine(&self) -> Result<String, Refused> { lock(&self.token).clone().ok_or(Refused::SignedOut) }

    fn ask(&self, ask: Ask, token: Result<String, Refused>) -> Result<Reply, Refused> {
        let token = Some(token?);
        let at = |i: &str, rest: &str| if is_id(i) { Ok(format!("interviews/{i}{rest}")) } else { Err(Refused::Code("not_found".into())) };
        let read = |v: Option<Reply>| v.ok_or(Refused::Offline);
        match ask {
            Ask::Look { interview, listening } => {
                let v = self.call("GET", &at(&interview, if listening { "?listening=1" } else { "" })?, None, token)?.1;
                read(serde_json::from_value(v).ok().map(Reply::Look))
            }
            Ask::Start { interview, way } => {
                let v = self.call("POST", &at(&interview, "/start")?, Some(json!({ "mode": way })), token)?.1;
                read(v["started_at"].as_str().and_then(|t| OffsetDateTime::parse(t, &Rfc3339).ok()).map(|t| Reply::Started(t.into())))
            }
            Ask::Save { interview, lines } => {
                let v = self.call("POST", &at(&interview, "/lines")?, Some(json!({ "lines": lines })), token)?.1;
                read(serde_json::from_value(v["saved"].clone()).ok().map(Reply::Saved))
            }
            Ask::Speaker { interview, client_id, speaker } => {
                if !is_id(&client_id) { return Err(Refused::Code("not_found".into())); }
                self.call("PATCH", &at(&interview, &format!("/lines/{client_id}"))?, Some(json!({ "speaker": speaker })), token).map(|_| Reply::Done)
            }
            Ask::End { interview } => self.call("POST", &at(&interview, "/end")?, None, token).map(|_| Reply::Done),
        }
    }

    fn call(&self, method: &str, path: &str, body: Option<Value>, token: Option<String>) -> Result<(HeaderMap, Value), Refused> {
        let mut r = Request::builder().method(method).uri(format!("{}/api/desk/{path}", self.base));
        if let Some(t) = token { r = r.header("authorization", format!("Bearer {t}")); }
        let sent = match body {
            Some(b) => r.header("content-type", "application/json").body(b.to_string()).map(|r| self.agent.run(r)),
            None if method == "GET" || method == "DELETE" => r.body(()).map(|r| self.agent.run(r)),
            None => r.body("").map(|r| self.agent.run(r)),
        };
        let mut res: Response<Body> = sent.map_err(|_| Refused::Offline)?.map_err(|_| Refused::Offline)?;
        let v: Option<Value> = res.body_mut().read_to_vec().ok().and_then(|b| serde_json::from_slice(&b).ok()).filter(Value::is_object);
        match (res.status().as_u16(), v) {
            (204, _) if method == "DELETE" => Ok((res.headers().clone(), Value::Null)),
            (200..300, Some(v)) => Ok((res.headers().clone(), v)),
            // 這台被人登出了，不是過期。只有面試那邊要分；進網站與登出都一樣是沒登入
            (401, Some(v)) if path.starts_with("interviews/") && v["error"]["revoked"] == true => Err(Refused::Code("revoked".into())),
            // 太多次（429）等一下就好，也算暫時的
            (n @ 400..500, Some(v)) if n != 429 => Err(match v["error"]["code"].as_str() { Some("signed_out") => Refused::SignedOut, Some(c) => Refused::Code(c.into()), None => Refused::Offline }),
            _ => Err(Refused::Offline),
        }
    }
}

impl Net for Http {
    fn send(&mut self, id: u64, ask: Ask) {
        // 憑證現在就拿：等執行緒開始才拿，可能已經換人了，會用新的帳號送前一個人的字
        let (me, token) = (self.clone(), self.mine());
        // 一定要有回覆，不然那一批會一直等下去
        std::thread::spawn(move || { let r = catch_unwind(AssertUnwindSafe(|| me.ask(ask, token))).unwrap_or(Err(Refused::Offline)); lock(&me.done).push((id, r)); });
    }
    fn poll(&mut self) -> Done { std::mem::take(&mut lock(&self.done)) }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Write};
    use std::net::TcpListener;

    #[test]
    fn what_was_sent_before_a_change_goes_with_the_token_of_that_moment() {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let mut net = Http::new(&format!("http://{}", l.local_addr().unwrap()), None);
        for n in 0..50 {
            net.set_token(Some("first".into()));
            net.send(n, Ask::End { interview: "11111111-1111-4111-8111-111111111111".into() });
            net.set_token(Some("next".into()));
            let mut s = l.accept().unwrap().0;
            let head: Vec<String> = BufReader::new(s.try_clone().unwrap()).lines().map_while(Result::ok).take_while(|l| !l.is_empty()).collect();
            s.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}").unwrap();
            assert!(head.iter().any(|h| h.ends_with("Bearer first")), "{head:?}");
        }
    }
}
