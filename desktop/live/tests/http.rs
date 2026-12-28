//! 真的 HTTP 程式對一個假的公司網站（本機的 TCP）。路徑、內容、錯誤代碼照 CONTRACT.md；憑證只給自己的網站，不出現在紀錄裡。
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};

use opensaid_live::http::Http;
use opensaid_live::{Ask, Line, Look, Net, Refused, Reply, Speaker, Way, Who};

const ID: &str = "11111111-1111-4111-8111-111111111111";
const LINE: &str = "33333333-3333-4333-8333-333333333333";
const TOKEN: &str = "secret-token-for-test";

#[derive(Clone, Debug)]
struct Got { first: String, headers: Vec<(String, String)>, body: String }
impl Got { fn header(&self, name: &str) -> Option<&str> { self.headers.iter().find(|h| h.0.eq_ignore_ascii_case(name)).map(|h| h.1.as_str()) } }

/// 每個要求都回同一段；wait 是回之前等多久
fn site(reply: String, wait: Duration) -> (String, Arc<Mutex<Vec<Got>>>) {
    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}", l.local_addr().unwrap());
    let all = Arc::new(Mutex::new(vec![]));
    let log = all.clone();
    std::thread::spawn(move || {
        for s in l.incoming() {
            let Ok(mut s) = s else { return };
            let (log, reply) = (log.clone(), reply.clone());
            std::thread::spawn(move || {
                let mut r = BufReader::new(s.try_clone().unwrap());
                let mut first = String::new();
                if r.read_line(&mut first).unwrap_or(0) == 0 { return; }
                let mut headers = vec![];
                loop {
                    let mut h = String::new();
                    if r.read_line(&mut h).unwrap_or(0) == 0 || h.trim().is_empty() { break; }
                    let (k, v) = h.trim().split_once(':').unwrap();
                    headers.push((k.to_string(), v.trim().to_string()));
                }
                let n = headers.iter().find(|h| h.0.eq_ignore_ascii_case("content-length")).map_or(0, |h| h.1.parse().unwrap());
                let mut body = vec![0; n];
                r.read_exact(&mut body).unwrap();
                log.lock().unwrap().push(Got { first: first.trim().into(), headers, body: String::from_utf8(body).unwrap() });
                std::thread::sleep(wait);
                let _ = s.write_all(reply.as_bytes());
            });
        }
    });
    (base, all)
}
fn json(status: &str, body: &str) -> String { format!("HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()) }
fn ask(net: &mut Http, a: Ask) -> Result<Reply, Refused> {
    net.send(9, a);
    let t = Instant::now();
    loop {
        let mut got = net.poll();
        if let Some((id, r)) = got.pop() { assert_eq!((id, got.len()), (9, 0)); return r; }
        assert!(t.elapsed() < Duration::from_secs(20), "20 秒還沒有結果");
        std::thread::sleep(Duration::from_millis(5));
    }
}
fn at() -> String { ID.into() }

#[test]
fn asks_the_way_the_contract_says() {
    let line = Line { client_id: LINE.into(), speaker: Speaker::Candidate, text: "他說「\"好\"」\n😀".into(), start_ms: 5, end_ms: 1005, way: Some(Way::Call) };
    let cases = [
        // 麥克風開著時的查詢要說，公司才知道這台還在收
        (Ask::Look { interview: at(), listening: true }, r#"{"status":"live","transcript":true,"call":true,"terms":[],"last_ms":7}"#, format!("GET /api/desk/interviews/{ID}?listening=1 HTTP/1.1"), None,
            Reply::Look(Look { status: "live".into(), transcript: true, call: true, terms: vec![], last_ms: 7 })),
        // 舊的網站沒有 call：當作沒有同意線上會議
        (Ask::Look { interview: at(), listening: false }, r#"{"status":"live","transcript":true,"terms":["Go"],"last_ms":7}"#, format!("GET /api/desk/interviews/{ID} HTTP/1.1"), None,
            Reply::Look(Look { status: "live".into(), transcript: true, call: false, terms: vec!["Go".into()], last_ms: 7 })),
        (Ask::Start { interview: at(), way: Way::Call }, r#"{"started_at":"2027-02-28T23:59:58.250Z"}"#, format!("POST /api/desk/interviews/{ID}/start HTTP/1.1"), Some(serde_json::json!({ "mode": "call" })),
            Reply::Started(SystemTime::UNIX_EPOCH + Duration::from_millis(1_803_859_198_250))),
        (Ask::Save { interview: at(), lines: vec![line.clone()] }, r#"{"saved":["33333333-3333-4333-8333-333333333333"]}"#, format!("POST /api/desk/interviews/{ID}/lines HTTP/1.1"),
            Some(serde_json::json!({ "lines": [{ "client_id": LINE, "speaker": "candidate", "text": line.text, "start_ms": 5, "end_ms": 1005, "way": "call" }] })), Reply::Saved(vec![LINE.into()])),
        (Ask::Speaker { interview: at(), client_id: LINE.into(), speaker: Speaker::Unknown }, "{}", format!("PATCH /api/desk/interviews/{ID}/lines/{LINE} HTTP/1.1"), Some(serde_json::json!({ "speaker": "unknown" })), Reply::Done),
        (Ask::End { interview: at() }, r#"{"ended_at":"2027-02-28T23:59:58.250Z"}"#, format!("POST /api/desk/interviews/{ID}/end HTTP/1.1"), None, Reply::Done),
    ];
    assert_eq!(serde_json::to_value([Way::Room, Way::Call]).unwrap(), serde_json::json!(["room", "call"]));
    for (a, reply, first, body, want) in cases {
        let (base, log) = site(json("200 OK", reply), Duration::ZERO);
        // 網址結尾有沒有斜線都一樣
        let mut net = Http::new(&format!("{base}/"), Some(TOKEN.into()));
        assert_eq!(ask(&mut net, a), Ok(want), "{first}");
        let got = log.lock().unwrap().clone();
        assert_eq!((got.len(), &got[0].first), (1, &first));
        assert_eq!(got[0].header("authorization"), Some(format!("Bearer {TOKEN}").as_str()));
        assert_eq!(got[0].header("cookie"), None);
        if let Some(b) = body {
            assert_eq!(serde_json::from_str::<serde_json::Value>(&got[0].body).unwrap(), b);
            assert!(got[0].header("content-type").unwrap().starts_with("application/json"));
        }
    }
}

#[test]
fn tells_apart_what_to_try_again_and_what_not() {
    let code = |c: &str| format!(r#"{{"error":{{"code":"{c}","message":"x"}}}}"#);
    let no = |c: &str| Err(Refused::Code(c.into()));
    let cases = [
        ("401 Unauthorized", code("signed_out"), Err(Refused::SignedOut)),
        ("409 Conflict", code("no_consent"), no("no_consent")),
        ("404 Not Found", code("not_found"), no("not_found")),
        ("400 Bad Request", code("refused"), no("refused")),
        // 以下都要當成暫時的，留著再送：絕不能因此丟掉句子
        ("503 Service Unavailable", code("unavailable"), Err(Refused::Offline)),
        ("500 Internal Server Error", "<html>".into(), Err(Refused::Offline)),
        ("429 Too Many Requests", "".into(), Err(Refused::Offline)),
        ("404 Not Found", "<html>旅館的登入頁</html>".into(), Err(Refused::Offline)),
        ("200 OK", "<html>旅館的登入頁</html>".into(), Err(Refused::Offline)),
        ("200 OK", r#"{"saved":"全部"}"#.into(), Err(Refused::Offline)),
    ];
    for (status, body, want) in cases {
        let (base, _) = site(json(status, &body), Duration::ZERO);
        let mut net = Http::new(&base, Some(TOKEN.into()));
        assert_eq!(ask(&mut net, Ask::Save { interview: at(), lines: vec![] }), want, "{status} {body}");
    }
    // 沒有人在聽
    let gone = { let l = TcpListener::bind("127.0.0.1:0").unwrap(); format!("http://{}", l.local_addr().unwrap()) };
    assert_eq!(ask(&mut Http::new(&gone, Some(TOKEN.into())), Ask::End { interview: at() }), Err(Refused::Offline));
}

#[test]
fn does_not_take_the_token_to_another_address() {
    let (other, seen) = site(json("200 OK", r#"{"saved":[]}"#), Duration::ZERO);
    for status in ["302 Found", "307 Temporary Redirect", "308 Permanent Redirect"] {
        let (base, _) = site(format!("HTTP/1.1 {status}\r\nLocation: {other}/x\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"), Duration::ZERO);
        let mut net = Http::new(&base, Some(TOKEN.into()));
        assert_eq!(ask(&mut net, Ask::Save { interview: at(), lines: vec![] }), Err(Refused::Offline));
    }
    assert!(seen.lock().unwrap().is_empty(), "跟著轉址走了");
}

#[test]
fn a_silent_server_is_given_up_within_fifteen_seconds_without_blocking() {
    let (base, _) = site(json("200 OK", "{}"), Duration::from_secs(60));
    let mut net = Http::new(&base, Some(TOKEN.into()));
    let t = Instant::now();
    net.send(1, Ask::End { interview: at() });
    assert!(t.elapsed() < Duration::from_millis(500), "send 不能等");
    assert!(net.poll().is_empty());
    while net.poll().is_empty() { assert!(t.elapsed() < Duration::from_secs(15), "等太久"); std::thread::sleep(Duration::from_millis(20)); }
}

#[test]
fn without_a_token_nothing_is_sent_and_odd_ids_neither() {
    let (base, log) = site(json("200 OK", "{}"), Duration::ZERO);
    let mut net = Http::new(&base, None);
    assert_eq!(ask(&mut net, Ask::End { interview: at() }), Err(Refused::SignedOut));
    net.set_token(Some(TOKEN.into()));
    for bad in ["../../jobs", "", "a/b", "x?y=1", "1#2"] {
        assert_eq!(ask(&mut net, Ask::End { interview: bad.into() }), Err(Refused::Code("not_found".into())), "{bad}");
        assert_eq!(ask(&mut net, Ask::Speaker { interview: at(), client_id: bad.into(), speaker: Speaker::Unknown }), Err(Refused::Code("not_found".into())), "{bad}");
    }
    assert!(log.lock().unwrap().is_empty());
    assert_eq!(ask(&mut net, Ask::End { interview: at() }), Ok(Reply::Done));
}

#[test]
fn revoking_says_whether_the_server_really_did() {
    let empty = |s: &str| format!("HTTP/1.1 {s}\r\nConnection: close\r\n\r\n");
    let code = |c: &str| format!(r#"{{"error":{{"code":"{c}","message":"x"}}}}"#);
    for (reply, done) in [
        (empty("204 No Content"), true), (json("401 Unauthorized", &code("signed_out")), true),
        // 以下都不算作廢，App 要說「最晚 30 天到期」
        (json("503 Service Unavailable", &code("unavailable")), false), (json("500 Internal Server Error", "<html>"), false),
        (json("401 Unauthorized", "<html>公司的代理伺服器</html>"), false), (json("200 OK", "<html>旅館的登入頁</html>"), false), (json("404 Not Found", "<html>"), false),
    ] {
        let (base, log) = site(reply.clone(), Duration::ZERO);
        assert_eq!(Http::new(&base, Some(TOKEN.into())).revoke().is_ok(), done, "{reply}");
        let got = log.lock().unwrap().clone();
        assert_eq!((got.len(), got[0].first.as_str(), got[0].header("authorization"), got[0].header("cookie")), (1, "DELETE /api/desk/session HTTP/1.1", Some(format!("Bearer {TOKEN}").as_str()), None));
    }
    let gone = { let l = TcpListener::bind("127.0.0.1:0").unwrap(); format!("http://{}", l.local_addr().unwrap()) };
    assert!(Http::new(&gone, Some(TOKEN.into())).revoke().is_err());
}

#[test]
fn a_computer_that_was_signed_out_is_not_the_same_as_one_whose_sign_in_ran_out() {
    let body = |more: &str| format!(r#"{{"error":{{"code":"signed_out","message":"x"{more}}}}}"#);
    // 只有真的是 true 才算；看不懂的當成過期，過期的照樣收音
    for (more, want) in [(r#","revoked":true"#, Refused::Code("revoked".into())), ("", Refused::SignedOut), (r#","revoked":false"#, Refused::SignedOut), (r#","revoked":"true""#, Refused::SignedOut), (r#","revoked":null"#, Refused::SignedOut)] {
        for one in [Ask::Look { interview: at(), listening: true }, Ask::Start { interview: at(), way: Way::Room }, Ask::Save { interview: at(), lines: vec![] }, Ask::End { interview: at() }] {
            let (base, _) = site(json("401 Unauthorized", &body(more)), Duration::ZERO);
            assert_eq!(ask(&mut Http::new(&base, Some(TOKEN.into())), one.clone()), Err(want.clone()), "{more} {one:?}");
        }
        // 進網站與登出：一樣是「要重新登入」與「已經登出」
        let (base, _) = site(json("401 Unauthorized", &body(more)), Duration::ZERO);
        let net = Http::new(&base, Some(TOKEN.into()));
        assert_eq!((net.web_session().err(), net.revoke()), (Some(Refused::SignedOut), Ok(())), "{more}");
    }
}

#[test]
fn signing_in_and_the_page_session() {
    let (base, log) = site(json("200 OK", r#"{"token":"secret-new-token","expires_at":"2027-01-01T00:00:00.000Z","me":"a-person","tenant":"a-company"}"#), Duration::ZERO);
    let net = Http::new(&base, None);
    let t = net.token("the-code", "the-verifier").unwrap();
    assert_eq!((t.token.as_str(), t.expires_at.as_str()), ("secret-new-token", "2027-01-01T00:00:00.000Z"));
    assert_eq!(t.who, Who { me: "a-person".into(), tenant: "a-company".into() });
    // 沒說是誰的回覆不能用：之後分不出留著的字是誰的
    for lacks in ["", r#","me":"a-person""#, r#","tenant":"a-company""#] {
        let (base, _) = site(json("200 OK", &format!(r#"{{"token":"secret-new-token","expires_at":"2027-01-01T00:00:00.000Z"{lacks}}}"#)), Duration::ZERO);
        assert_eq!(Http::new(&base, None).token("the-code", "the-verifier").err(), Some(Refused::Offline), "{lacks}");
    }
    let got = log.lock().unwrap()[0].clone();
    assert_eq!(got.first, "POST /api/desk/token HTTP/1.1");
    assert_eq!(serde_json::from_str::<serde_json::Value>(&got.body).unwrap(), serde_json::json!({ "code": "the-code", "verifier": "the-verifier", "system": if cfg!(windows) { "windows" } else if cfg!(target_os = "macos") { "mac" } else { "unknown" } }), "只說是哪一種系統，不說電腦名稱或版本");
    // 紀錄裡看不到憑證
    net.set_token(Some(TOKEN.into()));
    for s in [format!("{net:?}"), format!("{t:?}")] { assert!(!s.contains("secret"), "{s}"); }

    let cookie = "iv_session=abc.def; Path=/; HttpOnly; Secure; SameSite=Lax";
    let (base, log) = site(format!("HTTP/1.1 200 OK\r\nSet-Cookie: {cookie}\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{{}}"), Duration::ZERO);
    let net = Http::new(&base, Some(TOKEN.into()));
    assert_eq!(net.web_session().unwrap(), cookie);
    let got = log.lock().unwrap()[0].clone();
    assert_eq!((got.first.as_str(), got.header("authorization")), ("POST /api/desk/session HTTP/1.1", Some(format!("Bearer {TOKEN}").as_str())));
}
