//! 用系統瀏覽器登入：App 自己帶一組只用一次的祕密，別的程式攔到連結也沒用。
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use opensaid_live::login::Login;
use sha2::{Digest, Sha256};

fn part<'a>(url: &'a str, name: &str) -> &'a str { url.split(['?', '&']).find_map(|p| p.strip_prefix(&format!("{name}="))).unwrap_or_else(|| panic!("{url} 沒有 {name}")) }

#[test]
fn the_browser_gets_the_hash_and_never_the_secret() {
    let (a, b) = (Login::new(), Login::new());
    let url = a.url("https://opensaid.example.com");
    assert!(url.starts_with("https://opensaid.example.com/interviews/device?"), "{url}");
    assert_eq!(part(&url, "challenge"), URL_SAFE_NO_PAD.encode(Sha256::digest(a.verifier())));
    assert!(!url.contains(a.verifier()) && a.verifier().len() >= 43 && part(&url, "state").len() >= 22);
    assert_ne!(a.verifier(), b.verifier());
    assert_ne!(part(&url, "state"), part(&b.url("https://opensaid.example.com"), "state"));
}

#[test]
fn only_the_link_for_this_sign_in_counts() {
    let l = Login::new();
    let state = part(&l.url("https://opensaid.example.com"), "state").to_string();
    assert_eq!(l.code(&format!("opensaid://login?code=abc-1_2.x&state={state}")).as_deref(), Some("abc-1_2.x"));
    for bad in [
        "opensaid://login?code=abc".into(), "opensaid://login?code=abc&state=".into(), "opensaid://login?code=abc&state=other".into(),
        format!("opensaid://login?code=&state={state}"), format!("opensaid://login?state={state}"), format!("opensaid://other?code=abc&state={state}"),
        format!("https://login?code=abc&state={state}"), format!("opensaid://login.evil?code=abc&state={state}"), format!("opensaid://login?code=a%0Ab&state={state}"),
        String::new(), "opensaid://login".into(),
    ] { assert_eq!(l.code(&bad), None, "{bad}"); }
}
