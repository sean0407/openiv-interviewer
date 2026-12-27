//! 用系統瀏覽器登入。連結可能被別的程式攔到，所以要帶只有這裡知道的 verifier 才換得到憑證。
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use sha2::{Digest, Sha256};

pub struct Login { verifier: String, state: String }

fn random<const N: usize>() -> String {
    let mut b = [0; N];
    getrandom::fill(&mut b).expect("系統給不出亂數");
    URL_SAFE_NO_PAD.encode(b)
}

impl Login {
    #[allow(clippy::new_without_default)] // 每次都不同，不是「預設值」
    pub fn new() -> Login { Login { verifier: random::<32>(), state: random::<16>() } }
    pub fn verifier(&self) -> &str { &self.verifier }
    fn challenge(&self) -> String { URL_SAFE_NO_PAD.encode(Sha256::digest(&self.verifier)) }
    /// 給系統瀏覽器開的網址
    pub fn url(&self, site: &str) -> String {
        format!("{}/interviews/device?challenge={}&state={}", site.trim_end_matches('/'), self.challenge(), self.state)
    }
    /// 這一次的核對碼
    pub fn check(&self) -> String { check(&self.challenge()) }
    /// 連結裡的代碼；不是這一次登入的就沒有
    pub fn code(&self, link: &str) -> Option<String> {
        let part = |name: &str| link.strip_prefix("opensaid://login?")?.split('&').find_map(|p| p.strip_prefix(name)?.strip_prefix('='));
        let code = part("code").filter(|c| !c.is_empty() && c.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_.~".contains(&b)))?;
        (part("state")? == self.state).then(|| code.into())
    }
}

/// App 和瀏覽器都看得到的 6 位數，本人確認一樣才按允許：別人傳來的登入連結，數字不會一樣
pub fn check(challenge: &str) -> String {
    let h = Sha256::digest(challenge);
    let n = u32::from_be_bytes([h[0], h[1], h[2], h[3]]) % 1_000_000;
    format!("{:03} {:03}", n / 1000, n % 1000)
}
