//! 一場面試的全部規則。外面固定每 0.1 秒左右叫一次 step；這裡不等任何東西，時間、麥克風、網路與檔案都由外面給。
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::{Duration, SystemTime};

use interview_audio::Span;
use serde::{Deserialize, Serialize};
use serde_json::json;
use uuid::Uuid;

use crate::allowed::PATIENCE;
use crate::terms::fix;
use crate::{Access, Ask, Clock, Ears, Event, Keep, Lang, Line, Look, Net, Phase, Refused, Reply, Saying, Sending, Shown, Sides, Sound, Speaker, State, Way, Who, Why};

const LOOK_EVERY: Duration = Duration::from_secs(5);
/// 換語言最多作廢前 10 秒的字，送出去就收不回來。那時還沒定稿的一整句也會作廢，另外看 add
const HOLD: Duration = Duration::from_secs(11);
/// 留在電腦裡的字多久確認一次還能不能留
const CHECK_EVERY: Duration = Duration::from_secs(600);
/// 秒。字最多放 7 天
const DAY: u64 = 86_400;
const SLEPT: Duration = Duration::from_secs(10);
const RETRY: [u64; 5] = [1, 2, 4, 8, 15];
const BATCH: usize = 50;
/// 線上會議：一開始這麼久沒聽到那一路就提醒；應徵者說過話之後可以安靜久一點
const FIRST: Duration = Duration::from_secs(30);
const LATER: Duration = Duration::from_secs(180);
/// 線上會議：這麼久問不到還有沒有同意就停
const UNSURE: Duration = Duration::from_secs(120);
/// 一句話有這麼多落在同一個選擇，才標那個人
const SAME: f64 = 0.7;

#[derive(Clone, Copy, PartialEq)]
enum Mic { Off, Check, Look, Start, Opening, On, Closing }

#[derive(Serialize, Deserialize)]
struct Item {
    interview: String,
    line: Line,
    saved: bool,
    /// 什麼時候說的（秒）；0 是舊格式，沒有寫
    #[serde(default)]
    at: u64,
    /// 說話者改過，公司那邊還沒改
    patch: bool,
    /// 送過，不管有沒有收到回覆。重開後不知道，當作送過
    #[serde(skip, default = "yes")]
    sent: bool,
    /// 和別句一起被拒絕過，下次單獨送
    #[serde(skip)]
    alone: bool,
    /// 就是這一句有問題，不再送
    #[serde(skip)]
    bad: bool,
    /// 這次收音的第幾秒說的、最早什麼時候能送；停止收音後就不用管了
    #[serde(skip)]
    heard: Option<(f64, SystemTime)>,
    /// 哪一路聽到的；換語言各換各的
    #[serde(skip)]
    side: Option<Side>,
    /// 畫面知道的樣子
    #[serde(skip)]
    told: Option<(Speaker, bool)>,
}
fn yes() -> bool { true }
impl Item {
    fn done(&self) -> bool { self.saved && !self.patch }
    /// 還要留在電腦裡。已經結束的一場，有問題的那句永遠存不進去了，不算
    fn left(&self, dead: &HashSet<String>) -> bool { !self.done() && !(self.bad && dead.contains(&self.interview)) }
    fn shown(&self) -> Shown { Shown { line: self.line.clone(), saved: self.done() } }
}

#[derive(Clone, Serialize, Deserialize)]
struct End { interview: String, at: u64 }
/// 一個帳號留在這台電腦裡的；who 是 None 就是不知道是誰的
#[derive(Serialize, Deserialize)]
struct Left { who: Option<Who>, items: Vec<Item>, ends: Vec<End> }
/// 和 Left 存成同一個樣子，不用先複製一份
#[derive(Serialize)]
struct LeftRef<'a> { who: Option<&'a Who>, items: Vec<&'a Item>, ends: &'a [End] }

enum Job { Save(Vec<String>), Speaker(String, Speaker), End }
/// 還沒送的事，照這個順序
#[derive(Clone, Copy)]
enum Due { Save, Speaker, End }

/// 一場失敗之後，隔多久再試
struct Wait { fails: usize, at: SystemTime, offline: bool }
/// 每一場各記各的，一場不行不擋別場
#[derive(Default)]
struct Waits(HashMap<String, Wait>);
impl Waits {
    fn over(&self, i: &str, now: SystemTime) -> bool { self.0.get(i).is_none_or(|w| w.at <= now) }
    fn fails(&self, i: &str) -> usize { self.0.get(i).map_or(0, |w| w.fails) }
    fn offline(&self, i: &str) -> bool { self.0.get(i).is_some_and(|w| w.offline) }
    fn later(&mut self, i: &str, now: SystemTime, offline: bool) {
        let fails = self.fails(i);
        self.0.insert(i.into(), Wait { fails: fails + 1, at: now + Duration::from_secs(RETRY[fails.min(RETRY.len() - 1)]), offline });
    }
    fn clear(&mut self, i: &str) { self.0.remove(i); }
}

/// 別人留下的是哪些、現在是誰：問之前與答好之後一樣才能刪
#[derive(PartialEq)]
pub struct Others { who: [Option<Who>; 2], lines: Vec<String>, ends: Vec<String> }
impl Others {
    pub fn lines(&self) -> usize { self.lines.len() }
    pub fn ends(&self) -> usize { self.ends.len() }
}

type Side = interview_audio::Speaker;
/// 換語言：什麼時候要的、換成哪一種、還在等哪幾路、有沒有哪一路換不成、是不是換不成才自己換回來的
struct Change { at: SystemTime, to: Lang, left: Vec<Side>, failed: bool, back: bool }
/// 線上會議的一路
struct Lane {
    side: Side,
    /// 從什麼時候開始聽、最後一次有字是什麼時候
    ready: Option<SystemTime>,
    last: Option<SystemTime>,
    /// 為什麼斷了、什麼時候斷的
    lost: Option<(Why, SystemTime)>,
}
impl Lane {
    fn both() -> Vec<Lane> {
        [Side::Theirs, Side::Mine].map(|side| Lane { side, ready: None, last: None, lost: None }).into()
    }
    fn how(&self, now: SystemTime) -> &'static str {
        let over = |t: SystemTime, d| now.duration_since(t).is_ok_and(|x| x >= d);
        match (&self.lost, self.last, self.ready) {
            (Some((why, _)), ..) => code(why),
            (_, Some(t), _) if self.side == Side::Theirs && over(t, LATER) => "quiet",
            (_, None, Some(t)) if over(t, FIRST) => "quiet",
            _ => "ok",
        }
    }
}

pub struct Desk {
    ears: Box<dyn Ears>,
    net: Box<dyn Net>,
    keep: Box<dyn Keep>,
    clock: Arc<dyn Clock>,
    now: SystemTime,

    interview: Option<String>,
    ended: bool,
    problem: Option<String>,
    dropped: usize,
    lang: Lang,
    way: Way,
    /// 每一路正在說、還沒定稿的；面對面只有一路
    partial: Vec<(Side, String, Span)>,
    /// 線上會議的兩路；面對面是空的
    lanes: Vec<Lane>,
    downloading: bool,
    /// 什麼時候選了誰；最後一個是現在
    chosen: Vec<(SystemTime, Speaker)>,

    mic: Mic,
    /// 什麼時候開始問權限；問不到之後還在等晚到的答案
    checking_since: SystemTime,
    late: bool,
    want: Option<String>,
    opened: SystemTime,
    /// 這次收音的第 0 秒，是伺服器時間的第幾毫秒
    base: i64,
    last_ms: i64,
    terms: Vec<String>,
    /// 撤回了：之後的字都不要
    muted: bool,
    /// 線上會議：最後一次問到還有同意是什麼時候
    sure: SystemTime,
    /// 要求換語言，還沒全部換好
    changing: Option<Change>,

    /// 現在是誰；要換成誰，等麥克風收好
    me: Option<Who>,
    next: Option<Who>,
    /// 以下都是 me 的；別人的在 others，只數、只等到期
    items: Vec<Item>,
    /// 要結束、還沒結束好的
    ends: Vec<End>,
    others: Vec<Left>,
    expired: usize,
    /// 要去查還能不能留的
    visits: Vec<String>,
    visit_at: SystemTime,
    /// 伺服器不再收的
    dead: HashSet<String>,
    /// 伺服器說沒有這一場（true）或已經結案（false），還有字在這裡：再問一次才決定，問到之前不送
    doubt: Vec<(String, bool)>,
    /// 還沒同意說明與條款，伺服器先不收的那幾場與它說的代碼；收了才拿掉。結束在等的話，收音早就停好了，不算正在收尾
    held: HashMap<String, String>,
    ids: u64,
    /// 到這個編號為止，用的是登入之前的憑證
    before: u64,
    // 三條路各走各的，誰也不等誰；每一條一次一個
    /// 畫面上這一場的查詢或開始
    asking: Option<u64>,
    /// 哪一場的字、更正或結束
    sending: Option<(u64, String, Job)>,
    /// 固定來查的一次一個；true 是等著再問的，每一場各問各的，別場沒回不用等
    checking: Vec<(u64, String, bool)>,
    look_at: SystemTime,
    sends: Waits,
    checks: Waits,
    /// 畫面上這一場的查詢，上次連不上
    lost: bool,
    signed_out: bool,
    /// 不是過期，是被人登出：這張憑證永遠不能用了
    revoked: bool,
    /// 檔案要更新、最早什麼時候寫
    stale: bool,
    keep_at: SystemTime,
    /// 上次沒寫進去
    unwritten: bool,

    seq: u64,
    gone: Vec<String>,
    told: Option<State>,
}

impl Desk {
    pub fn new(ears: Box<dyn Ears>, net: Box<dyn Net>, mut keep: Box<dyn Keep>, clock: Arc<dyn Clock>) -> Desk {
        let now = clock.now();
        let (others, old) = keep.load().map_or((vec![], false), |b| read(&b, secs(now)));
        let mut d = Desk {
            ears, net, keep, clock, now,
            interview: None, ended: false, problem: None, dropped: 0, lang: Lang::ZhTw, way: Way::Room, partial: vec![], lanes: vec![], downloading: false, chosen: vec![],
            mic: Mic::Off, checking_since: now, late: false, want: None, opened: now, base: 0, last_ms: 0, terms: vec![], muted: false, sure: now, changing: None,
            me: None, next: None, items: vec![], ends: vec![], others, expired: 0, visits: vec![], visit_at: now,
            dead: HashSet::new(), doubt: vec![], held: HashMap::new(), ids: 0, before: 0, asking: None, sending: None, checking: vec![], look_at: now, sends: Waits::default(), checks: Waits::default(), lost: false, signed_out: false, revoked: false,
            stale: old, keep_at: now, unwritten: false, seq: 0, gone: vec![], told: None,
        };
        d.told = Some(d.view());
        d
    }

    // ───── 畫面叫的；都馬上回，結果看狀態

    /// 面對面
    pub fn start(&mut self, interview: &str, mic: Option<String>, lang: Lang) { self.begin(interview, Way::Room, mic, lang) }
    /// 線上會議
    pub fn start_call(&mut self, interview: &str, mic: Option<String>, lang: Lang) { self.begin(interview, Way::Call, mic, lang) }
    fn begin(&mut self, interview: &str, way: Way, mic: Option<String>, lang: Lang) {
        let other = self.interview.as_deref() != Some(interview);
        // 上一場的結束還沒送出，也可以開始別場
        if self.mic != Mic::Off || self.next.is_some() || !other && self.view().phase == Phase::Stopping { return; }
        // 這一場的結束在等同意：不開麥克風，不然剛同意就會收到一半被結束。馬上再送一次，說明照舊
        let held = self.held.get(interview).filter(|_| self.ends.iter().any(|e| e.interview == interview)).cloned();
        if held.is_some() { self.sends.clear(interview); }
        if held.is_some() && !other { return; }
        if other {
            self.interview = Some(interview.into());
            self.ended = false;
            self.gone.clear();
            for i in &mut self.items { i.told = None; }
            self.stale = true;
        }
        if held.is_some() { return (self.problem, self.dropped, self.lost) = (held, 0, false); }
        (self.problem, self.dropped, self.muted, self.lang, self.want, self.last_ms) = (None, 0, false, lang, mic, 0);
        (self.lost, self.way, self.late) = (false, way, false);
        self.sends.clear(interview);
        self.chosen.clear();
        self.dead.remove(interview);
        self.expired = 0;
        // 問系統可能要很久，不在這裡等：沒有馬上答就交給 step
        self.ears.check(way);
        match self.ears.checked(way, false) {
            Some(a) => self.checked_out(a),
            None => (self.mic, self.asking, self.checking_since) = (Mic::Check, None, self.clock.now()),
        }
    }
    /// 知道能不能收音了：不能就說原因，能就去問公司
    fn checked_out(&mut self, (mic, sound): (Access, Access)) {
        self.mic = Mic::Off;
        self.problem = barred(mic, sound);
        if self.problem.is_some() { return; }
        if self.me.is_none() { return self.problem = Some("signed_out".into()); }
        if self.revoked { return self.problem = Some("revoked".into()); }
        (self.mic, self.asking) = (Mic::Look, None);
        self.look_at = self.now;
    }
    /// 停止收音；已經說的都留著
    pub fn stop(&mut self) {
        if self.active() { self.problem = None; self.close(); }
    }
    /// 停止、全部存好，再結束這一場
    pub fn end(&mut self) {
        if self.me.is_none() || self.next.is_some() { return; }
        let Some(i) = self.interview.clone().filter(|_| !self.ended) else { return };
        // 已經知道在等同意：那句話還是對的，不要閃掉
        if !self.held.contains_key(&i) { self.problem = None; }
        self.close();
        self.dead.remove(&i);
        if !self.ends.iter().any(|e| e.interview == i) { self.ends.push(End { interview: i, at: secs(self.now) }); }
        self.stale = true;
        self.persist();
    }
    pub fn speaking(&mut self, who: Speaker) { if self.way == Way::Room { self.chosen.push((self.clock.now(), who)); } }
    pub fn fix(&mut self, client_id: &str, who: Speaker) {
        let Some(i) = self.items.iter_mut().find(|i| i.line.client_id == client_id && i.line.speaker != who) else { return };
        i.line.speaker = who;
        // 伺服器會略過重送的句子，所以送過的一定要另外改
        i.patch |= i.sent;
        i.bad &= !i.saved;
        self.stale = true;
        self.persist();
    }
    pub fn set_lang(&mut self, lang: Lang) {
        if !matches!(self.mic, Mic::Opening | Mic::On) { return; }
        self.change(lang, false);
        if self.problem.as_deref() == Some("lang_failed") { self.problem = None; }
    }
    fn change(&mut self, to: Lang, back: bool) {
        self.ears.set_lang(to);
        // 已經斷的那一路不用等
        let left = if self.way == Way::Room { vec![Side::Room] } else { self.lanes.iter().filter(|l| l.lost.is_none()).map(|l| l.side).collect() };
        // 上一次還沒換好就又換：那一次作廢的字也還沒說定，照早的算
        let at = self.changing.as_ref().map_or_else(|| self.clock.now(), |c| c.at);
        self.changing = Some(Change { at, to, left, failed: false, back });
    }
    /// 有新的憑證了。同一個人就接著送；換了人就停止收音，之前的都留給原本那個人。要和換憑證在同一把鎖裡
    pub fn signed_in(&mut self, who: Who) {
        self.before = self.ids;
        self.next = Some(who).filter(|w| self.me.as_ref() != Some(w));
        if self.next.is_some() { self.close(); }
        self.switch();
        (self.signed_out, self.revoked) = (false, false);
        if self.problem.as_deref() == Some("revoked") { self.problem = None; }
        (self.sends, self.checks) = Default::default();
        self.look_at = self.now;
    }
    /// 麥克風收好了才真的換人：最後幾句還是原本那個人的
    fn switch(&mut self) {
        if self.mic != Mic::Off { return; }
        let Some(who) = self.next.take() else { return };
        let (dead, mut items) = (std::mem::take(&mut self.dead), std::mem::take(&mut self.items));
        items.retain(|i| i.left(&dead));
        self.others.push(Left { who: self.me.replace(who), items, ends: std::mem::take(&mut self.ends) });
        for l in std::mem::take(&mut self.others) {
            if l.who == self.me { self.items.extend(l.items); self.ends.extend(l.ends); }
            else if !l.items.is_empty() || !l.ends.is_empty() { self.others.push(l); }
        }
        for i in &mut self.items { (i.told, i.heard, i.alone, i.bad) = (None, None, false, false); }
        self.interview = self.ends.last().map(|e| &e.interview).or(self.items.last().map(|i| &i.interview)).cloned();
        self.fresh();
        (self.muted, self.visit_at, self.keep_at) = (false, self.now, self.now);
        self.expire();
        self.persist();
    }
    /// 換人或登出：上一個人的畫面、在路上的回覆都不算了
    fn fresh(&mut self) {
        (self.problem, self.dropped, self.ended) = (None, 0, false);
        self.partial.clear();
        (self.asking, self.sending, self.lost, self.signed_out, self.revoked) = (None, None, false, false, false);
        (self.sends, self.checks) = Default::default();
        (self.checking.clear(), self.dead.clear(), self.doubt.clear(), self.held.clear(), self.visits.clear(), self.terms.clear(), self.chosen.clear(), self.gone.clear());
        self.stale = true;
    }
    pub fn others(&self) -> Others {
        Others {
            who: [self.me.clone(), self.next.clone()],
            lines: self.others.iter().flat_map(|l| &l.items).map(|i| i.line.client_id.clone()).collect(),
            ends: self.others.iter().flat_map(|l| &l.ends).map(|e| e.interview.clone()).collect(),
        }
    }
    /// 刪掉別的帳號留下的
    pub fn discard(&mut self) {
        self.others.clear();
        (self.stale, self.keep_at) = (true, self.now);
        self.persist();
    }
    /// 麥克風開著，或正在開關
    pub fn listening(&self) -> bool { self.mic != Mic::Off }
    /// 這個帳號還沒存到公司的句數、還沒送出的結束，每一場都算
    pub fn ending(&self) -> usize { self.ends.len() }
    pub fn unsent(&self) -> usize { self.left().count() }
    /// 這台電腦登出：每一場的字都刪掉，也不再收
    pub fn forget(&mut self) {
        self.close();
        (self.items.clear(), self.ends.clear(), self.others.clear());
        self.fresh();
        (self.me, self.next, self.interview, self.expired, self.muted) = (None, None, None, 0, true);
        // 自己登出的，在路上的回覆會說憑證作廢了：不是被人登出
        self.before = self.ids;
        self.keep.wipe();
        self.keep_at = self.now;
        self.persist();
    }
    pub fn state(&self) -> State {
        let view = self.view();
        State { lines: self.items.iter().filter(|i| view.interview.as_ref() == Some(&i.interview)).map(Item::shown).collect(), ..view }
    }

    /// 做一次該做的事。有變才回；lines 只有新增或改過的
    pub fn step(&mut self) -> Option<State> {
        let before = std::mem::replace(&mut self.now, self.clock.now());
        if self.active() && self.now.duration_since(before).is_ok_and(|d| d >= SLEPT) {
            self.problem = Some("slept".into());
            self.close();
        }
        self.permission();
        for s in self.ears.poll() { self.sound(s); }
        for (id, r) in self.net.poll() {
            let revoked = matches!(&r, Err(Refused::Code(c)) if c == "revoked");
            let out = revoked || r == Err(Refused::SignedOut);
            // 登入前用舊憑證送的，現在才說那張不能用：不算，用新的再問一次
            if out && id <= self.before { self.again(id); continue; }
            let r = if revoked { Err(Refused::SignedOut) } else { r };
            if self.asking == Some(id) { self.asking = None; self.answered(r); }
            else if let Some((_, i, job)) = self.sending.take_if(|s| s.0 == id) { self.delivered(&i, job, r); }
            else if let Some(n) = self.checking.iter().position(|c| c.0 == id) {
                let (_, i, again) = self.checking.remove(n);
                if again { self.checked(&i, r) } else { self.visited(&i, r) }
            }
            // 按了停止、已經沒人等的回覆也算：說的是現在這張憑證
            if revoked { self.revoke(); }
        }
        // 線上會議不能一直不知道還有沒有同意；字留著等重送。面對面照舊一直收
        if self.way == Way::Call && matches!(self.mic, Mic::Opening | Mic::On) && self.now.duration_since(self.sure).is_ok_and(|d| d >= UNSURE) {
            self.problem = Some("consent_unknown".into());
            self.close();
        }
        self.switch();
        self.expire();
        self.look();
        self.visit();
        self.persist();
        self.send();
        self.check();
        self.changes()
    }

    /// 開始時在等的權限
    fn permission(&mut self) {
        const UNKNOWN: &str = "permission_unknown";
        if self.mic == Mic::Check {
            // 時鐘往回跳也算等夠了，不能一直等
            let over = self.now.duration_since(self.checking_since).map_or(true, |d| d >= PATIENCE);
            match self.ears.checked(self.way, over) {
                Some(a) => self.checked_out(a),
                None if over => (self.mic, self.problem, self.late) = (Mic::Off, Some(UNKNOWN.into()), true),
                None => {}
            }
        } else if self.late {
            // 畫面已經在說別的，就不用改了
            if self.problem.as_deref() != Some(UNKNOWN) { self.late = false; }
            // 人可能走開了：只改說法，再按才開始
            else if let Some((mic, sound)) = self.ears.checked(self.way, false) { (self.late, self.problem) = (false, barred(mic, sound)); }
        }
    }

    /// 這一次不算，換新的憑證重來
    fn again(&mut self, id: u64) {
        if self.asking == Some(id) {
            (self.asking, self.look_at) = (None, self.now);
            if self.mic == Mic::Start { self.mic = Mic::Look; }
        }
        self.sending.take_if(|s| s.0 == id);
        if let Some(n) = self.checking.iter().position(|c| c.0 == id) {
            let (_, i, again) = self.checking.remove(n);
            if !again { self.visits.push(i); }
        }
    }
    /// 滿 7 天的都刪掉，不管是誰的
    fn expire(&mut self) {
        let old = |at: u64| at + 7 * DAY <= secs(self.now);
        let ends = |l: &[End]| l.iter().any(|e| old(e.at));
        // 平常什麼都沒有：先看一眼，不要每次都整理
        if !self.items.iter().any(|i| !i.done() && old(i.at)) && !ends(&self.ends) && !self.others.iter().any(|l| ends(&l.ends) || l.items.iter().any(|i| old(i.at))) { return; }
        let now = self.now;
        let old = |at: u64| at + 7 * DAY <= secs(now);
        let mut n = self.remove(|i| !i.done() && old(i.at));
        self.ends.retain(|e| !old(e.at));
        for l in &mut self.others {
            let before = l.items.len();
            l.items.retain(|i| !old(i.at));
            l.ends.retain(|e| !old(e.at));
            n += before - l.items.len();
        }
        self.others.retain(|l| !l.items.is_empty() || !l.ends.is_empty());
        self.expired += n;
        self.stale = true;
    }
    /// 每 10 分鐘把留著東西的每一場排進去查一次。正在收音的那一場本來就每 5 秒查
    fn visit(&mut self) {
        if self.me.is_none() || self.now < self.visit_at { return; }
        self.visit_at = self.now + CHECK_EVERY;
        let mut all: Vec<String> = self.left().map(|i| &i.interview).chain(self.ends.iter().map(|e| &e.interview)).cloned().collect();
        all.sort();
        all.dedup();
        all.retain(|i| !(self.active() && self.interview.as_ref() == Some(i)));
        self.visits = all;
    }

    // ───── 麥克風

    fn active(&self) -> bool { !matches!(self.mic, Mic::Off | Mic::Closing) }
    fn close(&mut self) {
        match self.mic {
            Mic::Check | Mic::Look | Mic::Start => (self.mic, self.asking) = (Mic::Off, None),
            Mic::Opening | Mic::On => { self.ears.close(); self.mic = Mic::Closing; }
            Mic::Off | Mic::Closing => {}
        }
    }
    fn off(&mut self) {
        (self.mic, self.downloading, self.changing) = (Mic::Off, false, None);
        // 還沒定稿的字當作一句留下
        for (side, text, span) in std::mem::take(&mut self.partial) { self.add(side, &text, span, false); }
        self.lanes.clear();
        for i in &mut self.items { i.heard = None; }
    }

    fn sound(&mut self, s: Sound) {
        match s {
            Sound::Opened => if self.mic == Mic::Opening { self.mic = Mic::On },
            Sound::NotOpened(why) => {
                if self.active() { self.problem = Some(code(&why).into()); }
                self.off();
            }
            Sound::Event(e) => match e {
                Event::Downloading => self.downloading = true,
                Event::Ready(side) => {
                    self.downloading = false;
                    let (now, waiting) = (self.now, self.waiting());
                    if let Some(l) = self.lane(side) { l.ready.get_or_insert(now); }
                    // 兩路都好了才算開始，有沒有聲音也從這時算起
                    if waiting && !self.waiting() { for l in &mut self.lanes { (l.ready, l.last) = (Some(now), None); } }
                }
                Event::Partial { speaker, text, span } => {
                    self.partial.retain(|p| p.0 != speaker);
                    self.spoke(speaker, &text);
                    let text = fix(text.trim(), &self.terms);
                    if !self.muted && !self.early(span.end) && !text.is_empty() { self.partial.push((speaker, text, span)); }
                }
                Event::Final { speaker, text, span } => {
                    self.partial.retain(|p| p.0 != speaker);
                    self.spoke(speaker, &text);
                    self.add(speaker, &text, span, true);
                }
                Event::Lang { speaker, lang, from } => {
                    self.downloading = false;
                    self.partial.retain(|p| p.0 != speaker);
                    self.remove(|i| !i.sent && i.side == Some(speaker) && i.heard.is_some_and(|h| h.0 >= from));
                    self.changed(speaker, Some(lang), true);
                }
                Event::LangFailed { speaker, lang } => {
                    self.downloading = false;
                    self.changed(speaker, Some(lang), false);
                }
                // 兩路還沒都準備好就少一路：這次不算開始，兩路都關
                Event::Lost { speaker, why } if self.active() && self.waiting() => {
                    (self.muted, self.problem) = (true, Some(lost(speaker, &why).into()));
                    self.close();
                }
                // 線上會議斷了一路：說到一半的留下，另一路照常
                Event::Lost { speaker, why } if self.active() && self.lanes.iter().any(|l| l.side != speaker && l.lost.is_none()) => {
                    if let Some(n) = self.partial.iter().position(|p| p.0 == speaker) {
                        let (_, text, span) = self.partial.remove(n);
                        self.add(speaker, &text, span, false);
                    }
                    let now = self.now;
                    if let Some(l) = self.lane(speaker) { l.lost = Some((why, now)); }
                    self.changed(speaker, None, true);
                }
                Event::Lost { speaker, why } => {
                    if self.active() { self.problem = Some(lost(speaker, &why).into()); self.close(); }
                    // 停止時還有一段沒聽完
                    else if self.problem.is_none() && !self.waiting() { self.problem = Some("missed".into()); }
                }
                Event::Stopped => {
                    if self.active() { self.problem = Some("hearing_failed".into()); }
                    self.off();
                }
            },
        }
    }

    /// 收音的第幾秒
    fn at(&self, t: SystemTime) -> f64 { t.duration_since(self.opened).map_or(0.0, |d| d.as_secs_f64()) }
    /// 線上會議還有一路沒準備好：還不算在收音
    fn waiting(&self) -> bool { self.lanes.iter().any(|l| l.ready.is_none()) }
    /// 兩路都準備好之前就說完的都不要；end 是第幾秒說完
    fn early(&self, end: f64) -> bool { self.lanes.iter().any(|l| l.ready.is_none_or(|t| self.at(t) >= end)) }
    /// 電腦的聲音斷了之後，喇叭放出來的應徵者會從麥克風進來，分不出是誰；斷之前就說完（done）的還分得出來
    fn mine_is(&self, done: bool, end: f64) -> Speaker {
        let cut = self.lanes.iter().find(|l| l.side == Side::Theirs).and_then(|l| l.lost.as_ref());
        if cut.is_some_and(|(_, t)| !done || end > self.at(*t)) { Speaker::Unknown } else { Speaker::Interviewer }
    }
    fn lane(&mut self, side: Side) -> Option<&mut Lane> { self.lanes.iter_mut().find(|l| l.side == side) }
    fn spoke(&mut self, side: Side, text: &str) {
        let now = self.now;
        if let Some(l) = self.lane(side).filter(|_| !text.trim().is_empty()) { l.last = Some(now); }
    }
    /// 這一路換好語言了、換不成，或已經不在了（沒有 to）。每一路都有答案才算完，之前可能作廢的字都不送
    fn changed(&mut self, side: Side, to: Option<Lang>, ok: bool) {
        // 之後又選了別的，這個答案就不算
        let Some(c) = self.changing.as_mut().filter(|c| to.is_none_or(|l| l == c.to)) else { return };
        c.left.retain(|s| *s != side);
        c.failed |= !ok;
        let (done, back) = (c.left.is_empty().then_some((c.to, c.failed)), c.back);
        if !ok && self.active() {
            self.problem = Some("lang_failed".into());
            // 兩路不能一種一路：都換回原本的。換回來也不成就停在這裡，等人再選
            if !back && self.lanes.iter().filter(|l| l.lost.is_none()).count() > 1 { return self.change(self.lang, true); }
        }
        let Some((to, failed)) = done else { return };
        self.changing = None;
        if !failed { self.lang = to; }
    }

    /// done：已經定稿；不是的話，是收音停下來時說到一半的
    fn add(&mut self, side: Side, text: &str, span: Span, done: bool) {
        let (text, Some(interview)) = (fix(text.trim(), &self.terms), self.interview.clone()) else { return };
        if self.muted || self.early(span.end) || text.is_empty() { return; }
        // 壞掉的數字不能讓 App 當掉
        let start = span.start.clamp(0.0, 1e6);
        let start = if start.is_nan() { 0.0 } else { start };
        let end = span.end.clamp(start, 1e6).max(start);
        let ms = |s: f64| self.base + (s * 1000.0).round() as i64;
        let speaker = match side { Side::Theirs => Speaker::Candidate, Side::Mine => self.mine_is(done, end), Side::Room => self.who(start, end) };
        let line = Line { client_id: Uuid::new_v4().to_string(), speaker, text, start_ms: ms(start), end_ms: ms(end), way: Some(self.way) };
        let ripe = self.opened + Duration::from_secs_f64(start) + HOLD;
        // 換語言時還沒定稿的那一句會從頭重聽，不管多久以前開始的：這時才定稿的都等換好再送
        let ripe = self.changing.as_ref().map_or(ripe, |c| ripe.max(c.at + Duration::from_millis(1)));
        let heard = Some((start, ripe));
        self.items.push(Item { interview, line, at: secs(self.now), saved: false, patch: false, sent: false, alone: false, bad: false, heard, side: Some(side), told: None });
        self.stale = true;
    }
    /// 說這句話的時候選的是誰
    fn who(&self, start: f64, end: f64) -> Speaker {
        let whole = (end - start).max(0.001);
        [Speaker::Candidate, Speaker::Interviewer].into_iter().find(|who| {
            let same: f64 = self.chosen.iter().enumerate().filter(|(_, c)| c.1 == *who).map(|(i, c)| {
                let until = self.chosen.get(i + 1).map_or(f64::INFINITY, |n| self.at(n.0));
                (until.min(start + whole) - self.at(c.0).max(start)).max(0.0)
            }).sum();
            same >= whole * SAME
        }).unwrap_or(Speaker::Unknown)
    }
    fn remove(&mut self, which: impl Fn(&Item) -> bool) -> usize {
        let before = self.items.len();
        let (gone, now) = (&mut self.gone, &self.interview);
        self.items.retain(|i| {
            let out = which(i);
            if out && i.told.is_some() && now.as_ref() == Some(&i.interview) { gone.push(i.line.client_id.clone()); }
            !out
        });
        self.stale |= self.items.len() < before;
        before - self.items.len()
    }

    // ───── 查詢與開始

    fn ask(&mut self, ask: Ask) -> u64 {
        self.ids += 1;
        self.net.send(self.ids, ask);
        self.ids
    }
    fn look(&mut self) {
        let Some(interview) = self.interview.clone() else { return };
        // 開始時一定問，那就是使用者在再試一次；收音中登入過期就先不問
        let due = self.now >= self.look_at && (self.mic == Mic::Look || matches!(self.mic, Mic::Opening | Mic::On) && !self.signed_out);
        if !due || self.asking.is_some() { return; }
        self.look_at = self.now + LOOK_EVERY;
        // 麥克風真的開著才說這台在收，公司才會讓這台繼續佔著
        self.asking = Some(self.ask(Ask::Look { interview, listening: self.mic == Mic::On }));
    }
    fn answered(&mut self, r: Result<Reply, Refused>) {
        let Some(interview) = self.interview.clone() else { return };
        let was_lost = std::mem::replace(&mut self.lost, r == Err(Refused::Offline));
        match r { Err(Refused::SignedOut) => self.signed_out = true, Err(Refused::Offline) => {} _ => self.signed_out = self.revoked }
        let starting = matches!(self.mic, Mic::Look | Mic::Start);
        match r {
            Ok(Reply::Look(Look { transcript: false, .. })) => self.withdrawn(&interview),
            Ok(Reply::Look(Look { call: false, .. })) if self.calling() => { self.no_call(&interview, false); }
            Ok(Reply::Look(Look { status, .. })) if status == "ended" => self.refused(&interview, "interview_ended"),
            Ok(Reply::Look(look)) => {
                if was_lost { self.sends.clear(&interview); }
                if !look.call { self.no_call(&interview, false); }
                self.agreed(&interview);
                self.sure = self.now;
                (self.terms, self.last_ms) = (look.terms, look.last_ms);
                if self.mic == Mic::Look {
                    self.mic = Mic::Start;
                    self.asking = Some(self.ask(Ask::Start { interview, way: self.way }));
                }
            }
            Ok(Reply::Started(at)) if self.mic == Mic::Start => {
                let since = self.now.duration_since(at).map_or(0, |d| d.as_millis() as i64);
                // 這台電腦的時鐘可能不準：新的字不能跑到已經有的前面
                self.base = self.mine().map(|i| i.line.end_ms).fold(since.max(self.last_ms), i64::max);
                (self.opened, self.mic) = (self.now, Mic::Opening);
                self.lanes = if self.way == Way::Call { Lane::both() } else { vec![] };
                self.ears.open(self.way, self.want.take(), self.lang);
            }
            // 另一台電腦在收，或中途接手過：這一台停下來，已經說的照樣送；人再按才開始
            Err(Refused::Code(c)) if elsewhere(&c) => { self.problem = Some(c); self.close(); }
            // 還沒同意說明與條款也一樣
            Err(Refused::Code(c)) if unagreed(&c) => { self.held.insert(interview, c.clone()); self.problem = Some(c); self.close(); }
            Err(Refused::Code(c)) if c == "candidate_closed" => self.closed(&interview),
            Err(Refused::Code(c)) if c == "no_call_consent" && self.calling() => { self.no_call(&interview, false); }
            Err(Refused::Code(c)) => {
                self.refused(&interview, &c);
                if c == "not_found" { self.missing(&interview); }
            }
            // 收音中連不上或登入過期：照樣收音
            Err(e) if starting => {
                self.problem = Some(if e == Refused::SignedOut { "signed_out" } else { "offline" }.into());
                self.close();
            }
            _ if starting => { self.problem = Some("offline".into()); self.close(); }
            _ => {}
        }
    }

    /// 這台被人登出：馬上停，不再問也不再送。字留著，同一個人重新登入才送
    fn revoke(&mut self) {
        (self.signed_out, self.revoked) = (true, true);
        // 刪了幾句的說明不能蓋掉
        if !matches!(self.problem.as_deref(), Some("no_consent" | "no_call_consent" | "not_found")) { self.problem = Some("revoked".into()); }
        self.close();
    }
    /// 送字或再查一次時說還沒同意說明與條款：畫面上這一場馬上停，說原因。什麼都不刪。
    /// 別場的不管：換了新版時，正在收的這一場可以做完，結束很久的那一場不行
    fn unagreed(&mut self, interview: &str, code: String) {
        self.held.insert(interview.into(), code.clone());
        if self.interview.as_deref() != Some(interview) { return; }
        // 被登出了、刪了幾句的說明不能蓋掉
        if !self.revoked && !matches!(self.problem.as_deref(), Some("no_consent" | "no_call_consent" | "not_found")) { self.problem = Some(code); }
        self.close();
    }
    /// 公司收了，或說了只有同意之後才會說的，就是已經同意了：那句話不再對。不能再記錄的（見 over）沒同意也會說，不算
    fn agreed(&mut self, interview: &str) {
        self.held.remove(interview);
        if self.interview.as_deref() == Some(interview) && self.problem.as_deref().is_some_and(unagreed) { self.problem = None; }
    }
    /// 送字時說已經結案：馬上停。只憑這個不刪，馬上再查一次；問到之前這一場先不送
    fn closed(&mut self, interview: &str) {
        let here = self.interview.as_deref() == Some(interview);
        let left = self.items.iter().any(|i| i.interview == interview && !i.done());
        // 查詢先知道、已經刪好了，送字的回覆才到：不用再問
        if !left && !(here && self.active()) { return; }
        if (left || matches!(self.mic, Mic::Opening | Mic::On)) && !self.doubted(interview) {
            self.doubt.push((interview.into(), false));
            self.checks.clear(interview);
        }
        if here {
            // 已經知道被登出了，晚到的這個不蓋掉
            if !self.revoked { self.problem = Some("candidate_closed".into()); }
            self.close();
        }
    }
    fn doubted(&self, interview: &str) -> bool { self.doubt.iter().any(|d| d.0 == interview) }
    /// 撤回同意或結案：馬上停，沒存的都刪掉。要結束的還是會結束
    fn withdrawn(&mut self, interview: &str) {
        self.doubt.retain(|d| d.0 != interview);
        self.sends.clear(interview);
        let n = self.remove(|i| i.interview == interview && !i.saved);
        for i in self.items.iter_mut().filter(|i| i.interview == interview) { i.patch = false; }
        self.stale = true;
        if self.interview.as_deref() != Some(interview) { return; }
        self.dropped += n;
        self.partial.clear();
        (self.muted, self.problem) = (true, Some("no_consent".into()));
        self.close();
    }
    /// 用線上會議收音中，或正在開關
    fn calling(&self) -> bool { self.way == Way::Call && self.mic != Mic::Off }
    /// 沒有線上會議的同意：線上會議馬上停，線上收的句子還沒存的刪掉、待送的更正不送；面對面的照舊。
    /// unsaid：舊版 App 留下、沒寫怎麼收的也算。回傳有沒有東西可以丟
    fn no_call(&mut self, interview: &str, unsaid: bool) -> bool {
        let online = |i: &Item| i.interview == interview && (i.line.way == Some(Way::Call) || unsaid && i.line.way.is_none());
        let n = self.remove(|i| online(i) && !i.saved);
        let mut any = n > 0;
        for i in self.items.iter_mut().filter(|i| i.patch && online(i)) { (i.patch, any) = (false, true); }
        self.stale |= any;
        if self.interview.as_deref() != Some(interview) { return any; }
        self.dropped += n;
        if any || self.calling() { self.problem = Some("no_call_consent".into()); }
        if self.calling() {
            self.partial.clear();
            self.muted = true;
            self.close();
        }
        any
    }
    /// 伺服器不再收這一場：停止收音、不再送，字留著
    fn refused(&mut self, interview: &str, code: &str) {
        if code == "no_consent" { return self.withdrawn(interview); }
        self.dead.insert(interview.into());
        // 說沒有這一場的，再問一次才算
        if code != "not_found" { self.ends.retain(|e| e.interview != interview); }
        self.stale = true;
        if self.interview.as_deref() != Some(interview) { return; }
        self.problem = Some(code.into());
        self.close();
    }

    /// 伺服器說沒有這一場：這裡還有東西就先記著，再問一次
    fn missing(&mut self, interview: &str) {
        if !self.items.iter().any(|i| i.interview == interview) && !self.ends.iter().any(|e| e.interview == interview) { self.refused(interview, "not_found"); }
        else if let Some(d) = self.doubt.iter_mut().find(|d| d.0 == interview) { d.1 = true; }
        else { self.doubt.push((interview.into(), true)); }
    }
    /// 問了兩次都沒有：這一場的字與待送的結束全部刪掉
    fn gone(&mut self, interview: &str) {
        let n = self.items.iter().filter(|i| i.interview == interview && !i.saved).count();
        self.remove(|i| i.interview == interview);
        self.ends.retain(|e| e.interview != interview);
        self.refused(interview, "not_found");
        if self.interview.as_deref() == Some(interview) { self.partial.clear(); (self.muted, self.dropped) = (true, n); }
    }

    // ───── 存到公司

    fn mine(&self) -> impl Iterator<Item = &Item> { self.items.iter().filter(|i| self.interview.as_ref() == Some(&i.interview)) }
    /// 現在該送哪一場的什麼。等著再問的、剛失敗的先跳過；失敗少的先送，一直不行的才不會佔住位子
    fn due(&self) -> Option<(String, Due)> {
        let until = self.until();
        let open = |i: &&Item| !i.bad && !self.dead.contains(&i.interview);
        let left = |e: &String| self.items.iter().any(|i| i.interview == *e && !i.bad && !i.done());
        let saves = self.items.iter().filter(open).filter(|i| !i.saved && i.heard.is_none_or(|h| h.1 <= until)).map(|i| (&i.interview, Due::Save));
        let fixes = self.items.iter().filter(open).filter(|i| i.saved && i.patch).map(|i| (&i.interview, Due::Speaker));
        let ends = self.ends.iter().map(|e| &e.interview).filter(|e| (self.mic == Mic::Off || self.interview.as_ref() != Some(e)) && !left(e)).map(|e| (e, Due::End));
        let (i, what) = saves.chain(fixes).chain(ends).filter(|(i, _)| self.sends.over(i, self.now) && !self.doubted(i)).min_by_key(|(i, _)| self.sends.fails(i))?;
        Some((i.clone(), what))
    }
    /// 在這之前說完的才能送：正在換語言時，之後的還可能作廢
    fn until(&self) -> SystemTime { self.changing.as_ref().map_or(self.now, |c| c.at) }
    fn send(&mut self) {
        if self.sending.is_some() || self.signed_out || self.me.is_none() || self.next.is_some() { return; }
        let Some((interview, what)) = self.due() else { return };
        let (until, i) = (self.until(), interview.clone());
        let mut open = self.items.iter_mut().filter(|i| i.interview == interview && !i.bad);
        let (job, ask) = match what {
            Due::Save => {
                let mut due = open.filter(|i| !i.saved && i.heard.is_none_or(|h| h.1 <= until)).peekable();
                let alone = due.peek().is_some_and(|i| i.alone);
                let batch = due.filter(|i| alone || !i.alone).take(if alone { 1 } else { BATCH });
                let lines: Vec<Line> = batch.map(|i| { i.sent = true; i.line.clone() }).collect();
                (Job::Save(lines.iter().map(|l| l.client_id.clone()).collect()), Ask::Save { interview, lines })
            }
            Due::Speaker => {
                let Some(l) = open.find(|i| i.saved && i.patch).map(|i| &i.line) else { return };
                let (client_id, speaker) = (l.client_id.clone(), l.speaker);
                (Job::Speaker(client_id.clone(), speaker), Ask::Speaker { interview, client_id, speaker })
            }
            Due::End => (Job::End, Ask::End { interview }),
        };
        self.sending = Some((self.ask(ask), i, job));
    }
    fn delivered(&mut self, interview: &str, job: Job, r: Result<Reply, Refused>) {
        self.stale = true;
        let here = self.interview.as_deref() == Some(interview);
        if r.is_ok() && here { self.lost = false; }
        if r.is_ok() || matches!(&r, Err(Refused::Code(c)) if !matches!(c.as_str(), "not_found" | "candidate_closed") && !elsewhere(c) && !unagreed(c)) { self.sends.clear(interview); }
        match &r { Ok(_) => self.agreed(interview), Err(Refused::Code(c)) if !unagreed(c) && !over(c) => self.agreed(interview), _ => {} }
        match (job, r) {
            // 字、更正、結束都一樣，要在「改不了」與「不收了」之前
            (_, Err(Refused::Code(c))) if unagreed(&c) => { self.sends.later(interview, self.now, false); self.unagreed(interview, c); }
            (Job::Save(ids), Ok(Reply::Saved(saved))) => {
                for i in self.items.iter_mut().filter(|i| saved.contains(&i.line.client_id)) { i.saved = true; }
                // 少回了幾句：等一下再送，不要一直猛送
                if ids.iter().any(|id| !saved.contains(id)) { self.sends.later(interview, self.now, false); }
            }
            (Job::Save(ids), Err(Refused::Code(c))) if c == "refused" => {
                for i in self.items.iter_mut().filter(|i| ids.contains(&i.line.client_id)) { (i.alone, i.bad) = (true, ids.len() == 1); }
            }
            (Job::Speaker(id, who), Ok(_)) => for i in self.items.iter_mut().filter(|i| i.line.client_id == id && i.line.speaker == who) { i.patch = false; },
            // 結束不刪任何字，也沒有東西要查：等一下再送
            (Job::End, Err(Refused::Code(c))) if c == "candidate_closed" => self.sends.later(interview, self.now, false),
            (_, Err(Refused::Code(c))) if c == "candidate_closed" => self.closed(interview),
            // 先丟寫明是線上會議的再送一次；沒有那種了還被拒絕，才是沒寫的那些。都沒有就等一下再送，不要一直猛送
            (Job::Save(_) | Job::Speaker(..), Err(Refused::Code(c))) if c == "no_call_consent" => {
                if !self.no_call(interview, false) && !self.no_call(interview, true) { self.sends.later(interview, self.now, false); }
            }
            // 改不了：畫面會標「還沒存」
            (Job::Speaker(id, _), Err(Refused::Code(c))) if c != "no_consent" && !elsewhere(&c) => {
                for i in self.items.iter_mut().filter(|i| i.line.client_id == id) { i.bad = true; }
                if c == "not_found" { self.missing(interview); }
            }
            (Job::End, Ok(_)) => {
                self.ends.retain(|x| x.interview != interview);
                self.ended |= here;
                self.dead.insert(interview.into());
            }
            (_, Err(Refused::Code(c))) if c == "not_found" => self.missing(interview),
            (_, Err(Refused::Code(c))) if elsewhere(&c) => self.sends.later(interview, self.now, false),
            (_, Err(Refused::Code(c))) => self.refused(interview, &c),
            (_, Err(Refused::SignedOut)) => self.signed_out = true,
            _ => self.sends.later(interview, self.now, true),
        }
    }

    // ───── 確認留著的還能不能留；不擋上面的字

    fn check(&mut self) {
        if self.signed_out || self.me.is_none() || self.next.is_some() { return; }
        let ready = |i: &&String| self.checks.over(i, self.now);
        let mut now: Vec<(String, bool)> = self.doubt.iter().map(|d| &d.0).filter(ready).filter(|i| !self.checking.iter().any(|c| c.2 && c.1 == **i)).map(|i| (i.clone(), true)).collect();
        if self.checking.iter().all(|c| c.2) {
            let visit = self.visits.iter().filter(ready).filter(|i| !self.doubted(i)).min_by_key(|i| self.checks.fails(i));
            now.extend(visit.map(|i| (i.clone(), false)));
        }
        for (interview, again) in now {
            self.visits.retain(|v| *v != interview);
            let id = self.ask(Ask::Look { interview: interview.clone(), listening: false });
            self.checking.push((id, interview, again));
        }
    }
    /// 沒問到就等一下再問，不會放棄；回傳有沒有問到
    fn asked(&mut self, interview: &str, r: &Result<Reply, Refused>) -> bool {
        match r {
            Err(Refused::Offline) => self.checks.later(interview, self.now, true),
            Err(Refused::SignedOut) => self.signed_out = true,
            _ => { self.checks.clear(interview); return true; }
        }
        false
    }
    /// 固定來查的結果：撤回就刪；說沒有的再問一次；其他都不動
    fn visited(&mut self, interview: &str, r: Result<Reply, Refused>) {
        // 沒問到，但不用急著再問：送字那邊本來就會再試，下一輪也會再查
        if matches!(&r, Err(Refused::Code(c)) if unagreed(c)) { return; }
        if !self.asked(interview, &r) {
            if !self.visits.iter().any(|v| v == interview) { self.visits.push(interview.into()); }
            return;
        }
        match r {
            Ok(Reply::Look(Look { transcript: false, .. })) => self.withdrawn(interview),
            Ok(Reply::Look(Look { call: false, .. })) => { self.no_call(interview, false); }
            Err(Refused::Code(c)) if c == "not_found" => self.missing(interview),
            _ => {}
        }
    }
    /// 再問一次的結果。不能再記錄、或第二次說沒有，才刪
    fn checked(&mut self, interview: &str, r: Result<Reply, Refused>) {
        // 別條路已經問清楚了
        let Some(n) = self.doubt.iter().position(|d| d.0 == interview) else { return };
        if let Err(Refused::Code(c)) = &r && unagreed(c) {
            // 等於沒問到。已經沒有東西要留（例如滿 7 天刪掉了）就不用再問
            if self.left().any(|i| i.interview == interview) || self.ends.iter().any(|e| e.interview == interview) { self.checks.later(interview, self.now, false); }
            else { self.doubt.remove(n); }
            return self.unagreed(interview, c.clone());
        }
        if !self.asked(interview, &r) { return; }
        if !matches!(&r, Ok(Reply::Look(Look { transcript: false, .. }))) && !matches!(&r, Err(Refused::Code(c)) if over(c)) { self.agreed(interview); }
        self.stale = true;
        match &r {
            // 查詢不會這樣回；真的回了，就當作還沒問到
            Err(Refused::Code(c)) if c == "candidate_closed" => return self.checks.later(interview, self.now, false),
            // 之前說的是結案，這是第一次說沒有：再問一次
            Err(Refused::Code(c)) if c == "not_found" && !self.doubt[n].1 => return self.doubt[n].1 = true,
            _ => { self.doubt.remove(n); }
        }
        if matches!(&r, Ok(Reply::Look(Look { transcript: true, call: false, .. }))) { self.no_call(interview, false); }
        match r {
            Err(Refused::Code(c)) if c == "not_found" => self.gone(interview),
            Err(Refused::Code(c)) if !elsewhere(&c) => self.refused(interview, &c),
            Ok(Reply::Look(Look { transcript: false, .. })) => self.withdrawn(interview),
            Ok(Reply::Look(Look { status, .. })) if status == "ended" => self.refused(interview, "interview_ended"),
            // 還在：等一下再送。畫面不能再說已經結案；更嚴重的、重新開始之後的都不蓋掉，也不自己再收音
            r => {
                self.dead.remove(interview);
                self.sends.later(interview, self.now, false);
                if self.interview.as_deref() == Some(interview) && self.problem.as_deref() == Some("candidate_closed") {
                    self.problem = Some(if let Err(Refused::Code(c)) = r { c } else { "still_open".into() });
                }
            }
        }
    }

    // ───── 電腦上的檔案

    fn left(&self) -> impl Iterator<Item = &Item> { self.items.iter().filter(|i| i.left(&self.dead)) }

    fn persist(&mut self) {
        if !self.stale || self.now < self.keep_at { return; }
        // 別場的存好就不用記得
        let now = self.interview.clone();
        self.items.retain(|i| !i.done() || now.as_ref() == Some(&i.interview));
        let mut all = vec![LeftRef { who: self.me.as_ref(), items: self.left().collect(), ends: &self.ends }];
        all.extend(self.others.iter().map(|l| LeftRef { who: l.who.as_ref(), items: l.items.iter().collect(), ends: &l.ends }));
        all.retain(|l| !l.items.is_empty() || !l.ends.is_empty());
        let ok = if all.is_empty() { self.keep.clear(); true } else { serde_json::to_vec(&json!({ "left": all })).is_ok_and(|b| self.keep.save(&b).is_ok()) };
        // 寫不進去（例如磁碟滿了）：不停收音，等一下再試
        if !ok { self.keep_at = self.now + Duration::from_secs(5); }
        (self.stale, self.unwritten) = (!ok, !ok);
    }

    // ───── 給畫面

    fn view(&self) -> State {
        let ending = self.ends.iter().any(|e| self.interview.as_ref() == Some(&e.interview));
        let held = self.interview.as_ref().is_some_and(|i| self.held.contains_key(i));
        let waiting = self.mine().filter(|i| !i.done()).count();
        // 等著換人：原本那個人的都不給看了
        let hide = self.next.is_some();
        // 別場連不上不用提；沒有事情要連線時，上次連不上也不用提
        let offline = self.interview.as_ref().is_some_and(|i| self.lost || self.sends.offline(i) || self.doubted(i) && self.checks.offline(i));
        let soon = |i: &&Item| i.at + 6 * DAY <= secs(self.now);
        State {
            seq: self.seq,
            interview: self.interview.clone().filter(|_| !hide),
            phase: match self.mic {
                Mic::Check | Mic::Look | Mic::Start | Mic::Opening => Phase::Starting,
                Mic::On if self.waiting() => Phase::Starting,
                Mic::On => Phase::Listening,
                Mic::Closing => Phase::Stopping,
                Mic::Off if ending && held => Phase::Idle,
                Mic::Off if ending => Phase::Stopping,
                Mic::Off if self.ended => Phase::Ended,
                Mic::Off => Phase::Idle,
            },
            problem: self.problem.clone().filter(|_| !hide),
            dropped: if hide { 0 } else { self.dropped },
            sending: if self.signed_out { Sending::SignedOut } else if offline && (self.listening() || ending || waiting > 0) { Sending::Offline } else { Sending::Ok },
            waiting: if hide { 0 } else { waiting },
            downloading: self.downloading,
            speaking: self.chosen.last().map_or(Speaker::Unknown, |c| c.1),
            lang: match self.lang { Lang::ZhTw => "zh-TW", Lang::EnUs => "en-US" },
            partial: self.partial.iter().find(|p| !hide && p.0 == Side::Room).map_or(String::new(), |p| p.1.clone()),
            lines: vec![],
            gone: vec![],
            others: self.others.iter().map(|l| l.items.len()).sum(),
            others_ending: self.others.iter().map(|l| l.ends.len()).sum(),
            expiring: self.left().chain(self.others.iter().flat_map(|l| &l.items)).filter(soon).count(),
            expired: self.expired,
            unkept: self.unwritten || !self.keep.ready(),
            revoked: self.revoked,
            way: self.way,
            partials: self.lanes.iter().filter(|_| !hide).filter_map(|l| {
                let p = self.partial.iter().find(|p| p.0 == l.side)?;
                Some(Saying { speaker: if l.side == Side::Theirs { Speaker::Candidate } else { self.mine_is(false, 0.0) }, text: p.1.clone() })
            }).collect(),
            sides: match &self.lanes[..] {
                [theirs, mine] if self.mic == Mic::On && !self.waiting() && !hide => Some(Sides { candidate: theirs.how(self.now).into(), interviewer: mine.how(self.now).into() }),
                _ => None,
            },
        }
    }
    fn changes(&mut self) -> Option<State> {
        let (view, gone) = (self.view(), std::mem::take(&mut self.gone));
        let mut lines = vec![];
        for i in self.items.iter_mut().filter(|i| view.interview.as_ref() == Some(&i.interview)) {
            let now = Some((i.line.speaker, i.done()));
            if i.told != now { i.told = now; lines.push(i.shown()); }
        }
        if lines.is_empty() && gone.is_empty() && self.told.as_ref() == Some(&view) { return None; }
        self.seq += 1;
        let view = State { seq: self.seq, ..view };
        self.told = Some(view.clone());
        Some(State { lines, gone, ..view })
    }
}

fn secs(t: SystemTime) -> u64 { t.duration_since(SystemTime::UNIX_EPOCH).map_or(0, |d| d.as_secs()) }
/// 讀電腦上的檔案；回傳要不要重寫。舊格式沒寫是誰的、什麼時候說的：當成別人的，從現在算起
fn read(b: &[u8], now: u64) -> (Vec<Left>, bool) {
    #[derive(Deserialize)]
    struct Kept { left: Vec<Left> }
    let Ok((mut items, ends)) = serde_json::from_slice::<(Vec<Item>, Vec<String>)>(b) else { return (serde_json::from_slice::<Kept>(b).map_or(vec![], |k| k.left), false) };
    for i in &mut items { i.at = now; }
    (vec![Left { who: None, items, ends: ends.into_iter().map(|interview| End { interview, at: now }).collect() }], true)
}
/// 哪一路、為什麼不能用；電腦的聲音和麥克風的說法分開
fn lost(side: Side, why: &Why) -> &'static str {
    match (side, why) { (Side::Theirs, Why::NoPermission) => "no_sound_permission", (Side::Theirs, Why::NoDevice) => "no_sound_device", _ => code(why) }
}
/// 哪一個權限不給用；兩個都不行先說麥克風
fn barred(mic: Access, sound: Access) -> Option<String> {
    if mic != Access::Granted { Some(code(&Why::NoPermission).into()) } else if sound != Access::Granted { Some("no_sound_permission".into()) } else { None }
}
/// 這一場還在，只是輪不到這台收
fn elsewhere(code: &str) -> bool { matches!(code, "other_device" | "taken_over") }
/// 登入的人或公司還沒同意說明與條款，或文字還沒準備好：說的是人，不是這一場。字與結束都留著，晚一點再試
fn unagreed(code: &str) -> bool { matches!(code, "agree_first" | "agree_admin" | "legal_missing") }
/// 這一場已經不能再記錄，或沒有這一場：還沒同意說明與條款時，伺服器也會先說這些
fn over(code: &str) -> bool { matches!(code, "not_found" | "candidate_closed" | "no_consent" | "no_call_consent" | "not_live") }
fn code(why: &Why) -> &'static str {
    match why { Why::NoPermission => "no_permission", Why::NoDevice => "no_device", Why::NoModel => "no_model", Why::Failed(_) => "hearing_failed" }
}
