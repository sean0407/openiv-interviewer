//! 一場面試的全部規則。外面固定每 0.1 秒左右叫一次 step；這裡不等任何東西，時間、麥克風、網路與檔案都由外面給。
use std::collections::HashSet;
use std::sync::Arc;
use std::time::{Duration, SystemTime};

use interview_audio::Span;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::terms::fix;
use crate::{Access, Ask, Clock, Ears, Event, Keep, Lang, Line, Look, Net, Phase, Refused, Reply, Sending, Shown, Sound, Speaker, State, Why};

const LOOK_EVERY: Duration = Duration::from_secs(5);
/// 換語言最多作廢前 10 秒的字，送出去就收不回來
const HOLD: Duration = Duration::from_secs(11);
const SLEPT: Duration = Duration::from_secs(10);
const RETRY: [u64; 5] = [1, 2, 4, 8, 15];
const BATCH: usize = 50;
/// 一句話有這麼多落在同一個選擇，才標那個人
const SAME: f64 = 0.7;

#[derive(Clone, Copy, PartialEq)]
enum Mic { Off, Look, Start, Opening, On, Closing }

#[derive(Serialize, Deserialize)]
struct Item {
    interview: String,
    line: Line,
    saved: bool,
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
    /// 畫面知道的樣子
    #[serde(skip)]
    told: Option<(Speaker, bool)>,
}
fn yes() -> bool { true }
impl Item {
    fn done(&self) -> bool { self.saved && !self.patch }
    fn shown(&self) -> Shown { Shown { line: self.line.clone(), saved: self.done() } }
}

enum Job { Save(String, Vec<String>), Speaker(String, String, Speaker), End(String), Check(String) }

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
    partial: Option<(String, Span)>,
    downloading: bool,
    /// 什麼時候選了誰；最後一個是現在
    chosen: Vec<(SystemTime, Speaker)>,

    mic: Mic,
    want: Option<String>,
    opened: SystemTime,
    /// 這次收音的第 0 秒，是伺服器時間的第幾毫秒
    base: i64,
    last_ms: i64,
    terms: Vec<String>,
    /// 撤回了：之後的字都不要
    muted: bool,
    /// 什麼時候要求換語言，還沒換好
    changing: Option<SystemTime>,

    items: Vec<Item>,
    /// 要結束、還沒結束好的
    ends: Vec<String>,
    /// 伺服器不再收的
    dead: HashSet<String>,
    /// 伺服器說沒有這一場，還有字在這裡：再問一次才刪
    doubt: Vec<String>,
    ids: u64,
    /// 在路上的查詢或開始；在路上的存檔（一次一個）
    asking: Option<u64>,
    sending: Option<(u64, Job)>,
    look_at: SystemTime,
    retry_at: SystemTime,
    fails: usize,
    offline: bool,
    signed_out: bool,
    /// 檔案要更新、最早什麼時候寫
    stale: bool,
    keep_at: SystemTime,

    seq: u64,
    gone: Vec<String>,
    told: Option<State>,
}

impl Desk {
    pub fn new(ears: Box<dyn Ears>, net: Box<dyn Net>, mut keep: Box<dyn Keep>, clock: Arc<dyn Clock>) -> Desk {
        let (items, ends): (Vec<Item>, Vec<String>) = keep.load().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        let now = clock.now();
        let mut d = Desk {
            ears, net, keep, clock, now,
            interview: ends.last().or(items.last().map(|i| &i.interview)).cloned(),
            ended: false, problem: None, dropped: 0, lang: Lang::ZhTw, partial: None, downloading: false, chosen: vec![],
            mic: Mic::Off, want: None, opened: now, base: 0, last_ms: 0, terms: vec![], muted: false, changing: None,
            items, ends, dead: HashSet::new(), doubt: vec![], ids: 0, asking: None, sending: None, look_at: now, retry_at: now, fails: 0, offline: false, signed_out: false,
            stale: false, keep_at: now, seq: 0, gone: vec![], told: None,
        };
        d.told = Some(d.view());
        d
    }

    // ───── 畫面叫的；都馬上回，結果看狀態

    pub fn start(&mut self, interview: &str, mic: Option<String>, lang: Lang) {
        if self.mic != Mic::Off || self.view().phase == Phase::Stopping { return; }
        if self.interview.as_deref() != Some(interview) {
            self.interview = Some(interview.into());
            self.ended = false;
            self.gone.clear();
            for i in &mut self.items { i.told = None; }
            self.stale = true;
        }
        (self.problem, self.dropped, self.muted, self.lang, self.want, self.last_ms) = (None, 0, false, lang, mic, 0);
        self.chosen.clear();
        self.dead.remove(interview);
        if self.ears.access() != Access::Granted { return self.problem = Some(code(&Why::NoPermission).into()); }
        (self.mic, self.asking) = (Mic::Look, None);
        self.look_at = self.now;
    }
    /// 停止收音；已經說的都留著
    pub fn stop(&mut self) {
        if self.active() { self.problem = None; self.close(); }
    }
    /// 停止、全部存好，再結束這一場
    pub fn end(&mut self) {
        let Some(i) = self.interview.clone().filter(|_| !self.ended) else { return };
        self.problem = None;
        self.close();
        self.dead.remove(&i);
        if !self.ends.contains(&i) { self.ends.push(i); }
        self.stale = true;
        self.persist();
    }
    pub fn speaking(&mut self, who: Speaker) { self.chosen.push((self.clock.now(), who)); }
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
        self.ears.set_lang(lang);
        self.changing = Some(self.clock.now());
        if self.problem.as_deref() == Some("lang_failed") { self.problem = None; }
    }
    /// 有新的憑證了：接著送
    pub fn signed_in(&mut self) {
        self.signed_out = false;
        self.retry();
        self.look_at = self.now;
    }
    /// 麥克風開著，或正在開關
    pub fn listening(&self) -> bool { self.mic != Mic::Off }
    /// 還沒存到公司的句數，每一場都算
    pub fn unsent(&self) -> usize { self.left().count() }
    /// 這台電腦登出：每一場的字都刪掉，也不再收
    pub fn forget(&mut self) {
        self.close();
        self.remove(|_| true);
        (self.interview, self.problem, self.partial, self.dropped, self.ended, self.muted) = (None, None, None, 0, false, true);
        (self.asking, self.sending, self.offline, self.signed_out) = (None, None, false, false);
        self.terms.clear();
        self.ends.clear();
        self.doubt.clear();
        self.dead.clear();
        (self.stale, self.keep_at) = (true, self.now);
        self.persist();
    }
    pub fn state(&self) -> State { State { lines: self.mine().map(Item::shown).collect(), ..self.view() } }

    /// 做一次該做的事。有變才回；lines 只有新增或改過的
    pub fn step(&mut self) -> Option<State> {
        let before = std::mem::replace(&mut self.now, self.clock.now());
        if self.active() && self.now.duration_since(before).is_ok_and(|d| d >= SLEPT) {
            self.problem = Some("slept".into());
            self.close();
        }
        for s in self.ears.poll() { self.sound(s); }
        for (id, r) in self.net.poll() {
            if self.asking == Some(id) { self.asking = None; self.answered(r); }
            else if let Some((_, job)) = self.sending.take_if(|s| s.0 == id) { self.delivered(job, r); }
        }
        self.look();
        self.persist();
        self.send();
        self.changes()
    }

    // ───── 麥克風

    fn active(&self) -> bool { !matches!(self.mic, Mic::Off | Mic::Closing) }
    fn close(&mut self) {
        match self.mic {
            Mic::Look | Mic::Start => (self.mic, self.asking) = (Mic::Off, None),
            Mic::Opening | Mic::On => { self.ears.close(); self.mic = Mic::Closing; }
            Mic::Off | Mic::Closing => {}
        }
    }
    fn off(&mut self) {
        (self.mic, self.downloading, self.changing) = (Mic::Off, false, None);
        // 還沒定稿的字當作一句留下
        if let Some((text, span)) = self.partial.take() { self.add(&text, span); }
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
                Event::Ready(_) => self.downloading = false,
                Event::Partial { text, span, .. } => self.partial = Some((fix(text.trim(), &self.terms), span)).filter(|p| !self.muted && !p.0.is_empty()),
                Event::Final { text, span, .. } => { self.partial = None; self.add(&text, span); }
                Event::Lang { lang, from, .. } => {
                    (self.lang, self.partial, self.changing, self.downloading) = (lang, None, None, false);
                    self.remove(|i| !i.sent && i.heard.is_some_and(|h| h.0 >= from));
                }
                Event::LangFailed { .. } => {
                    (self.changing, self.downloading) = (None, false);
                    if self.active() { self.problem = Some("lang_failed".into()); }
                }
                Event::Lost { why, .. } => {
                    if self.active() { self.problem = Some(code(&why).into()); self.close(); }
                    // 停止時還有一段沒聽完
                    else if self.problem.is_none() { self.problem = Some("missed".into()); }
                }
                Event::Stopped => {
                    if self.active() { self.problem = Some("hearing_failed".into()); }
                    self.off();
                }
            },
        }
    }

    fn add(&mut self, text: &str, span: Span) {
        let (text, Some(interview)) = (fix(text.trim(), &self.terms), self.interview.clone()) else { return };
        if self.muted || text.is_empty() { return; }
        // 壞掉的數字不能讓 App 當掉
        let start = span.start.clamp(0.0, 1e6);
        let start = if start.is_nan() { 0.0 } else { start };
        let end = span.end.clamp(start, 1e6).max(start);
        let ms = |s: f64| self.base + (s * 1000.0).round() as i64;
        let line = Line { client_id: Uuid::new_v4().to_string(), speaker: self.who(start, end), text, start_ms: ms(start), end_ms: ms(end) };
        let heard = Some((start, self.opened + Duration::from_secs_f64(start) + HOLD));
        self.items.push(Item { interview, line, saved: false, patch: false, sent: false, alone: false, bad: false, heard, told: None });
        self.stale = true;
    }
    /// 說這句話的時候選的是誰
    fn who(&self, start: f64, end: f64) -> Speaker {
        let at = |t: SystemTime| t.duration_since(self.opened).map_or(0.0, |d| d.as_secs_f64());
        let whole = (end - start).max(0.001);
        [Speaker::Candidate, Speaker::Interviewer].into_iter().find(|who| {
            let same: f64 = self.chosen.iter().enumerate().filter(|(_, c)| c.1 == *who).map(|(i, c)| {
                let until = self.chosen.get(i + 1).map_or(f64::INFINITY, |n| at(n.0));
                (until.min(start + whole) - at(c.0).max(start)).max(0.0)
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
        self.asking = Some(self.ask(Ask::Look { interview }));
    }
    fn answered(&mut self, r: Result<Reply, Refused>) {
        let Some(interview) = self.interview.clone() else { return };
        let was_offline = self.heard_back(&r);
        let starting = matches!(self.mic, Mic::Look | Mic::Start);
        match r {
            Ok(Reply::Look(Look { transcript: false, .. })) => self.withdrawn(&interview),
            Ok(Reply::Look(Look { status, .. })) if status == "ended" => self.refused(&interview, "interview_ended"),
            Ok(Reply::Look(look)) => {
                (self.terms, self.last_ms) = (look.terms, look.last_ms);
                if self.mic == Mic::Look {
                    self.mic = Mic::Start;
                    self.asking = Some(self.ask(Ask::Start { interview }));
                }
                if was_offline { self.retry(); }
            }
            Ok(Reply::Started(at)) if self.mic == Mic::Start => {
                let since = self.now.duration_since(at).map_or(0, |d| d.as_millis() as i64);
                // 這台電腦的時鐘可能不準：新的字不能跑到已經有的前面
                self.base = self.mine().map(|i| i.line.end_ms).fold(since.max(self.last_ms), i64::max);
                (self.opened, self.mic) = (self.now, Mic::Opening);
                self.ears.open(self.want.take(), self.lang);
            }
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
    /// 記下連不連得上；回傳之前是不是連不上
    fn heard_back<T>(&mut self, r: &Result<T, Refused>) -> bool {
        self.signed_out = matches!(r, Err(Refused::SignedOut));
        std::mem::replace(&mut self.offline, matches!(r, Err(Refused::Offline)))
    }
    fn retry(&mut self) { (self.fails, self.retry_at) = (0, self.now); }

    /// 撤回同意：馬上停，沒存的都刪掉。要結束的還是會結束
    fn withdrawn(&mut self, interview: &str) {
        let n = self.remove(|i| i.interview == interview && !i.saved);
        for i in self.items.iter_mut().filter(|i| i.interview == interview) { i.patch = false; }
        self.stale = true;
        if self.interview.as_deref() != Some(interview) { return; }
        self.dropped += n;
        (self.muted, self.partial, self.problem) = (true, None, Some("no_consent".into()));
        self.close();
    }
    /// 伺服器不再收這一場：停止收音、不再送，字留著
    fn refused(&mut self, interview: &str, code: &str) {
        if code == "no_consent" { return self.withdrawn(interview); }
        self.dead.insert(interview.into());
        self.ends.retain(|e| e != interview);
        self.stale = true;
        if self.interview.as_deref() != Some(interview) { return; }
        self.problem = Some(code.into());
        self.close();
    }

    /// 伺服器說沒有這一場：這裡還有字就先記著，再問一次
    fn missing(&mut self, interview: &str) {
        if !self.items.iter().any(|i| i.interview == interview) { self.refused(interview, "not_found"); }
        else if !self.doubt.iter().any(|d| d == interview) { self.doubt.push(interview.into()); }
    }
    /// 問了兩次都沒有：這一場的字全部刪掉
    fn gone(&mut self, interview: &str) {
        let n = self.items.iter().filter(|i| i.interview == interview && !i.saved).count();
        self.remove(|i| i.interview == interview);
        self.refused(interview, "not_found");
        if self.interview.as_deref() == Some(interview) { (self.muted, self.partial, self.dropped) = (true, None, n); }
    }

    // ───── 存到公司

    fn mine(&self) -> impl Iterator<Item = &Item> { self.items.iter().filter(|i| self.interview.as_ref() == Some(&i.interview)) }
    fn send(&mut self) {
        if self.sending.is_some() || self.signed_out || self.now < self.retry_at { return; }
        let until = self.changing.unwrap_or(self.now);
        let open = |i: &&mut Item| !i.bad && !self.dead.contains(&i.interview);
        let mut due = self.items.iter_mut().filter(open).filter(|i| !i.saved && i.heard.is_none_or(|h| h.1 <= until)).peekable();
        let (job, ask) = if let Some(interview) = self.doubt.first().cloned() {
            (Job::Check(interview.clone()), Ask::Look { interview })
        } else if let Some(first) = due.peek() {
            let (interview, alone) = (first.interview.clone(), first.alone);
            let batch = due.filter(|i| i.interview == interview && (alone || !i.alone)).take(if alone { 1 } else { BATCH });
            let lines: Vec<Line> = batch.map(|i| { i.sent = true; i.line.clone() }).collect();
            (Job::Save(interview.clone(), lines.iter().map(|l| l.client_id.clone()).collect()), Ask::Save { interview, lines })
        } else if let Some(i) = self.items.iter_mut().filter(open).find(|i| i.saved && i.patch) {
            let (interview, client_id, speaker) = (i.interview.clone(), i.line.client_id.clone(), i.line.speaker);
            (Job::Speaker(interview.clone(), client_id.clone(), speaker), Ask::Speaker { interview, client_id, speaker })
        } else {
            let left = |e: &String| self.items.iter().any(|i| i.interview == *e && !i.bad && !i.done());
            let ready = |e: &&String| (self.mic == Mic::Off || self.interview.as_ref() != Some(e)) && !left(e);
            let Some(interview) = self.ends.iter().find(ready).cloned() else { return };
            (Job::End(interview.clone()), Ask::End { interview })
        };
        self.sending = Some((self.ask(ask), job));
    }
    fn delivered(&mut self, job: Job, r: Result<Reply, Refused>) {
        self.heard_back(&r);
        self.stale = true;
        let job = match job {
            Job::Check(i) => return self.checked(&i, r),
            job => job,
        };
        if r.is_ok() { self.retry(); }
        match (job, r) {
            (Job::Save(_, ids), Ok(Reply::Saved(saved))) => {
                for i in self.items.iter_mut().filter(|i| saved.contains(&i.line.client_id)) { i.saved = true; }
                // 少回了幾句：等一下再送，不要一直猛送
                if ids.iter().any(|id| !saved.contains(id)) { self.later(); }
            }
            (Job::Save(_, ids), Err(Refused::Code(c))) if c == "refused" => {
                for i in self.items.iter_mut().filter(|i| ids.contains(&i.line.client_id)) { (i.alone, i.bad) = (true, ids.len() == 1); }
            }
            (Job::Speaker(_, id, who), Ok(_)) => for i in self.items.iter_mut().filter(|i| i.line.client_id == id && i.line.speaker == who) { i.patch = false; },
            // 改不了：畫面會標「還沒存」
            (Job::Speaker(e, id, _), Err(Refused::Code(c))) if c != "no_consent" => {
                for i in self.items.iter_mut().filter(|i| i.line.client_id == id) { i.bad = true; }
                if c == "not_found" { self.missing(&e); }
            }
            (Job::Save(i, _) | Job::End(i), Err(Refused::Code(c))) if c == "not_found" => self.missing(&i),
            (Job::End(e), Ok(_)) => {
                self.ends.retain(|x| *x != e);
                self.ended |= self.interview.as_ref() == Some(&e);
                self.dead.insert(e);
            }
            (Job::Save(i, _) | Job::Speaker(i, ..) | Job::End(i), Err(Refused::Code(c))) => self.refused(&i, &c),
            (_, Err(Refused::SignedOut)) => {}
            _ => self.later(),
        }
    }
    /// 再問一次的結果。只有又說沒有才刪；連不上或要登入就等一下再問
    fn checked(&mut self, interview: &str, r: Result<Reply, Refused>) {
        let known = !matches!(r, Err(Refused::Offline | Refused::SignedOut));
        if known { self.doubt.retain(|d| d != interview); }
        match r {
            Err(Refused::Code(c)) if c == "not_found" => self.gone(interview),
            Err(Refused::Code(c)) => self.refused(interview, &c),
            Ok(Reply::Look(Look { transcript: false, .. })) => self.withdrawn(interview),
            Ok(Reply::Look(Look { status, .. })) if status == "ended" => self.refused(interview, "interview_ended"),
            Err(Refused::SignedOut) => {}
            // 還在：等一下再送
            _ => { if known { self.dead.remove(interview); } self.later(); }
        }
    }
    fn later(&mut self) {
        self.retry_at = self.now + Duration::from_secs(RETRY[self.fails.min(RETRY.len() - 1)]);
        self.fails += 1;
    }

    // ───── 電腦上的檔案

    /// 還沒存好的。已經結束的一場，有問題的那句永遠存不進去了，不算
    fn left(&self) -> impl Iterator<Item = &Item> { self.items.iter().filter(|i| !i.done() && !(i.bad && self.dead.contains(&i.interview))) }

    fn persist(&mut self) {
        if !self.stale || self.now < self.keep_at { return; }
        // 別場的存好就不用記得
        let now = self.interview.clone();
        self.items.retain(|i| !i.done() || now.as_ref() == Some(&i.interview));
        let left: Vec<&Item> = self.left().collect();
        let ok = if left.is_empty() && self.ends.is_empty() { self.keep.clear(); true }
            else { serde_json::to_vec(&(left, &self.ends)).is_ok_and(|b| self.keep.save(&b).is_ok()) };
        // 寫不進去（例如磁碟滿了）：不停收音，等一下再試
        if !ok { self.keep_at = self.now + Duration::from_secs(5); }
        self.stale = !ok;
    }

    // ───── 給畫面

    fn view(&self) -> State {
        let ending = self.interview.as_ref().is_some_and(|i| self.ends.contains(i));
        let waiting = self.mine().filter(|i| !i.done()).count();
        State {
            seq: self.seq,
            interview: self.interview.clone(),
            phase: match self.mic {
                Mic::Look | Mic::Start | Mic::Opening => Phase::Starting,
                Mic::On => Phase::Listening,
                Mic::Closing => Phase::Stopping,
                Mic::Off if ending => Phase::Stopping,
                Mic::Off if self.ended => Phase::Ended,
                Mic::Off => Phase::Idle,
            },
            problem: self.problem.clone(),
            dropped: self.dropped,
            // 沒有事情要連線時，上次連不上就不用提了
            sending: if self.signed_out { Sending::SignedOut } else if self.offline && (self.listening() || ending || waiting > 0) { Sending::Offline } else { Sending::Ok },
            waiting,
            downloading: self.downloading,
            speaking: self.chosen.last().map_or(Speaker::Unknown, |c| c.1),
            lang: match self.lang { Lang::ZhTw => "zh-TW", Lang::EnUs => "en-US" },
            partial: self.partial.as_ref().map_or(String::new(), |p| p.0.clone()),
            lines: vec![],
            gone: vec![],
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

fn code(why: &Why) -> &'static str {
    match why { Why::NoPermission => "no_permission", Why::NoDevice => "no_device", Why::NoModel => "no_model", Why::Failed(_) => "hearing_failed" }
}
