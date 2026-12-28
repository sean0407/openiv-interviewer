//! 面對面面試的規則：開始、佇列、接續、說話者、術語、HTTP、加密存檔、登入連結。約定在 CONTRACT.md「桌面 App：面對面面試」。
pub mod allowed;
mod desk;
pub mod ears;
pub mod http;
pub mod keep;
pub mod login;
pub mod terms;
#[cfg(test)]
extern crate self as opensaid_live;
#[cfg(test)]
mod races;

use std::time::SystemTime;

pub use desk::{Desk, Others};
pub use interview_audio::{Access, Event, Lang, Why};
use serde::{Deserialize, Serialize};

/// 哪一個人、在哪一家公司；兩個都一樣才是同一個人
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Who { pub me: String, pub tenant: String }

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Speaker { Candidate, Interviewer, Unknown }

/// 面對面：一支麥克風，分不出是誰。線上會議：電腦的聲音是應徵者、麥克風是面試官
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Way { Room, Call }

/// 線上會議時正在說、還沒定稿的
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Saying { pub speaker: Speaker, pub text: String }
/// 線上會議的兩路現在怎麼樣：ok、quiet（該有聲音卻一直沒有），或停了的原因
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Sides { pub candidate: String, pub interviewer: String }

/// 一句話；時間從伺服器的 started_at 算起
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Line {
    pub client_id: String, pub speaker: Speaker, pub text: String, pub start_ms: i64, pub end_ms: i64,
    /// 這一句是怎麼收的；舊版 App 存在電腦裡的沒有寫，由公司照那一場的方式決定
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub way: Option<Way>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Phase { Idle, Starting, Listening, Stopping, Ended }
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Sending { Ok, Offline, SignedOut }

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Shown { #[serde(flatten)] pub line: Line, pub saved: bool }

/// 給畫面的狀態；通知和完整狀態同一個形狀
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct State {
    pub seq: u64,
    pub interview: Option<String>,
    pub phase: Phase,
    pub problem: Option<String>,
    pub dropped: usize,
    pub sending: Sending,
    pub waiting: usize,
    pub downloading: bool,
    pub speaking: Speaker,
    pub lang: &'static str,
    pub partial: String,
    pub lines: Vec<Shown>,
    pub gone: Vec<String>,
    // 以下是整台電腦的，不分哪一場，也不帶內容
    /// 別的帳號還沒送出的句數、結束面試的場數
    pub others: usize,
    pub others_ending: usize,
    /// 24 小時內會滿 7 天的句數、已經因此刪掉的句數
    pub expiring: usize,
    pub expired: usize,
    /// 這台電腦存不了未送出的字
    pub unkept: bool,
    /// 這台被登出了，不是過期；重新登入才清掉，和 problem 說什麼無關
    pub revoked: bool,
    pub way: Way,
    /// 只有線上會議有；面對面看 partial
    pub partials: Vec<Saying>,
    /// 線上會議正在收音時才有
    pub sides: Option<Sides>,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Ask {
    /// listening：這台的麥克風現在開著，公司才會讓這台繼續佔著這一場
    Look { interview: String, listening: bool },
    Start { interview: String, way: Way },
    Save { interview: String, lines: Vec<Line> },
    Speaker { interview: String, client_id: String, speaker: Speaker },
    End { interview: String },
}
#[derive(Clone, Debug, PartialEq, Deserialize)]
pub struct Look {
    pub status: String, pub transcript: bool,
    /// 能不能用線上會議收音；舊的網站沒有這一項，當作不能
    #[serde(default)]
    pub call: bool,
    pub terms: Vec<String>, pub last_ms: i64,
}
#[derive(Clone, Debug, PartialEq)]
pub enum Reply { Look(Look), Started(SystemTime), Saved(Vec<String>), Done }
/// Offline 是「留著再試」：連不上、伺服器一時不行、看不懂的回覆
#[derive(Clone, Debug, PartialEq)]
pub enum Refused { Offline, SignedOut, Code(String) }

/// 麥克風給的
#[derive(Clone, Debug, PartialEq)]
pub enum Sound { Opened, NotOpened(Why), Event(Event) }

// 以下都不能讓呼叫的人等（Keep 除外，它只寫一個小檔案）
pub trait Clock: Send + Sync { fn now(&self) -> SystemTime; }
pub trait Ears: Send {
    fn access(&self) -> Access;
    /// 能不能收電腦播放的聲音
    fn sound(&self) -> Access;
    /// 開始問這種方式要的權限，不等。真的麥克風這兩個都要自己寫；上面兩個馬上有答案的才用預設的
    fn check(&mut self, _: Way) {}
    /// 上次 check 的答案：麥克風、電腦的聲音（面對面不用問）。None 是還沒問到；late 是等太久了，不久前問到的也算
    fn checked(&self, way: Way, _late: bool) -> Option<(Access, Access)> {
        let mic = self.access();
        Some((mic, if way == Way::Call && mic == Access::Granted { self.sound() } else { Access::Granted }))
    }
    fn open(&mut self, way: Way, mic: Option<String>, lang: Lang);
    fn poll(&mut self) -> Vec<Sound>;
    fn set_lang(&mut self, lang: Lang);
    /// 之後 poll 給最後幾句，最後一個是 Stopped；還沒開好就關，也可能是 NotOpened
    fn close(&mut self);
}
pub trait Net: Send {
    fn send(&mut self, id: u64, ask: Ask);
    fn poll(&mut self) -> Vec<(u64, Result<Reply, Refused>)>;
}
pub trait Keep: Send {
    /// 存得了嗎
    fn ready(&self) -> bool { true }
    fn load(&mut self) -> Option<Vec<u8>>;
    fn save(&mut self, bytes: &[u8]) -> anyhow::Result<()>;
    fn clear(&mut self);
    /// 登出：讀不出來的舊檔也要刪掉
    fn wipe(&mut self) { self.clear() }
}

pub struct SystemClock;
impl Clock for SystemClock { fn now(&self) -> SystemTime { SystemTime::now() } }
