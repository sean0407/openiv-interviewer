//! 假的時鐘、麥克風、公司伺服器與存檔。伺服器照 CONTRACT.md 與資料庫的規則回答，弄錯的寫法在這裡才會露出來。
#![allow(dead_code)]
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, SystemTime};

use opensaid_live::{Access, Ask, Clock, Desk, Ears, Event, Keep, Lang, Line, Look, Net, Phase, Refused, Reply, Sending, Sound, Speaker, State, Way, Who, Why};

pub const ROOM: &str = "11111111-1111-4111-8111-111111111111";
pub const OTHER: &str = "22222222-2222-4222-8222-222222222222";
/// 現在登入的人；同公司的另一個人；同一個人在另一家公司
pub fn me() -> Who { Who { me: "aaaaaaaa-0000-4000-8000-000000000001".into(), tenant: "cccccccc-0000-4000-8000-000000000001".into() } }
pub fn them() -> Who { Who { me: "aaaaaaaa-0000-4000-8000-000000000002".into(), ..me() } }
pub fn elsewhere() -> Who { Who { tenant: "cccccccc-0000-4000-8000-000000000002".into(), ..me() } }
/// 一步是 0.1 秒
pub const STEP: f64 = 0.1;

pub fn span(start: f64, end: f64) -> interview_audio::Span { interview_audio::Span { start, end } }
/// 可重現的亂數
pub struct Dice(pub u64);
impl Dice {
    pub fn roll(&mut self, n: u64) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0 % n
    }
}

#[derive(Default)]
pub struct Mic {
    pub access: Option<Access>,
    /// 能不能收電腦播放的聲音（線上會議才要）
    pub sound: Option<Access>,
    /// 每一次開麥克風用哪一種方式
    pub ways: Vec<Way>,
    /// 這幾路一開始就不能用
    pub dead: Vec<(interview_audio::Speaker, Why)>,
    /// 這幾路開了還沒準備好，由測試自己送 Ready 或 Lost
    pub wait: Vec<interview_audio::Speaker>,
    /// 每一次開麥克風：選了哪一支、語言、幾點開
    pub opens: Vec<(Option<String>, Lang, f64)>,
    pub on: bool,
    pub closed_at: Option<f64>,
    pub langs: Vec<Lang>,
    out: VecDeque<Sound>,
    /// 關掉之後才給的最後幾句
    pub last_words: Vec<Event>,
    /// 開不起來
    pub broken: Option<Why>,
    /// 自己 Lost 之後，等 App 來關
    lost: bool,
}
#[derive(Default)]
pub struct Room {
    pub status: String,
    pub no_consent: bool,
    /// 沒有同意線上會議（或公司還沒開放）：查詢的 call 是 false，線上會議開不了，線上收的句子也不收；面對面不受影響
    pub no_call: bool,
    /// 負責人結案了：字與更正都是 candidate_closed，查詢是不能再記錄（狀態另外設成 ended）
    pub closed: bool,
    pub lines: Vec<Line>,
    pub ended: usize,
    pub started: Option<SystemTime>,
    /// 最後一次開始用的方式
    pub way: Option<Way>,
    /// 改過說話者的次數
    pub fixes: usize,
}
impl Room {
    pub fn close(&mut self) { (self.closed, self.status) = (true, "ended".into()); }
    /// 還沒同意時也要先說的：這一場已經不能再記錄。沒有就是 None
    fn over(&self, ask: &Ask) -> Option<Result<Reply, Refused>> {
        let online = |l: &Line| l.way.or(self.way) == Some(Way::Call);
        let code = match ask {
            Ask::Look { .. } if self.closed || self.no_consent => return Some(Ok(Reply::Look(Look { status: self.status.clone(), transcript: false, call: false, terms: vec![], last_ms: 0 }))),
            Ask::Save { .. } | Ask::Speaker { .. } if self.closed => "candidate_closed",
            Ask::Save { .. } if self.status != "live" => "not_live",
            Ask::Save { .. } | Ask::Speaker { .. } if self.no_consent => "no_consent",
            Ask::Save { lines, .. } if self.no_call && lines.iter().any(online) => "no_call_consent",
            Ask::Speaker { client_id, .. } if self.no_call && self.lines.iter().any(|l| l.client_id == *client_id && online(l)) => "no_call_consent",
            _ => return None,
        };
        Some(Err(Refused::Code(code.into())))
    }
}
#[derive(Default)]
pub struct Server {
    pub rooms: HashMap<String, Room>,
    pub offline: bool,
    pub signed_out: bool,
    /// 這台電腦的憑證被人登出了（不是過期）
    pub revoked: bool,
    /// 存好了，但回覆沒有回來
    pub lose_replies: bool,
    /// 回覆要等幾秒
    pub slow: f64,
    pub no_interviews_left: bool,
    /// 舊的資料庫規則：開始之後不能換方式
    pub one_way: bool,
    /// 另一台電腦正在收：查詢與開始都不行，句子照收
    pub taken: bool,
    /// 另一台接手過、現在停了：收音中的查詢不給延長，重新開始可以
    pub took_over: bool,
    /// 查得到、開始得了，但存不進去也結束不了（503）
    pub shut: bool,
    /// 只有某一場的某件事一直不行（503 或逾時）：做什麼（look、save、end）、哪一場、過幾秒才回
    pub broken: Vec<(&'static str, String, f64)>,
    /// 收到這一場的這件事時才結案（見 Room::closed），所以是那一次先知道；做過就變回 None
    pub close_at: Option<(&'static str, String)>,
    /// 接下來幾次先照這裡回，用完才照規則
    pub once: VecDeque<Refused>,
    /// 任何動作都回這個代碼
    pub refuse: Option<String>,
    /// 登入的人或公司還沒同意說明與條款：回這個代碼；這一場已經不能再記錄的，先照平常的樣子說
    pub gate: Option<String>,
    /// 這幾個字的句子內容不合規定
    pub bad_text: Option<String>,
    pub terms: Vec<String>,
    /// 收到的要求與時間（斷線時也算送過一次）
    pub asks: Vec<(f64, Ask)>,
    out: Vec<(f64, u64, Result<Reply, Refused>)>,
    /// 同時在路上的 Save
    pub saving: usize,
    pub most_saving: usize,
}
#[derive(Default)]
pub struct Disk {
    pub bytes: Option<Vec<u8>>,
    pub full: bool,
    pub saves: usize,
    /// 鑰匙圈拿不到金鑰：讀不出來、寫不進去，舊檔還在
    pub locked: bool,
}

pub struct Shared { pub now: Mutex<f64>, pub mic: Mutex<Mic>, pub server: Mutex<Server>, pub disk: Mutex<Disk> }
pub fn epoch() -> SystemTime { SystemTime::UNIX_EPOCH + Duration::from_secs(1_800_000_000) }
#[derive(Clone)]
struct Part(Arc<Shared>);
impl Clock for Part { fn now(&self) -> SystemTime { epoch() + Duration::from_secs_f64(*self.0.now.lock().unwrap()) } }

impl Ears for Part {
    fn access(&self) -> Access { self.0.mic.lock().unwrap().access.unwrap_or(Access::Granted) }
    fn sound(&self) -> Access { self.0.mic.lock().unwrap().sound.unwrap_or(Access::Granted) }
    fn open(&mut self, way: Way, mic: Option<String>, lang: Lang) {
        let now = *self.0.now.lock().unwrap();
        let mut m = self.0.mic.lock().unwrap();
        assert!(!m.on, "上一次還沒關就又開了一次");
        m.opens.push((mic, lang, now));
        m.ways.push(way);
        m.out.clear();
        if let Some(why) = m.broken.clone() { m.out.push_back(Sound::NotOpened(why)); return; }
        m.on = true;
        m.lost = false;
        m.closed_at = None;
        let all: &[_] = match way { Way::Room => &[interview_audio::Speaker::Room], Way::Call => &[interview_audio::Speaker::Theirs, interview_audio::Speaker::Mine] };
        let (dead, wait) = (m.dead.clone(), m.wait.clone());
        m.out.push_back(Sound::Opened);
        m.out.extend(all.iter().filter(|s| !wait.contains(s)).map(|s| Sound::Event(match dead.iter().find(|d| d.0 == *s) { Some(d) => Event::Lost { speaker: *s, why: d.1.clone() }, None => Event::Ready(*s) })));
    }
    fn poll(&mut self) -> Vec<Sound> { self.0.mic.lock().unwrap().out.drain(..).collect() }
    fn set_lang(&mut self, lang: Lang) { self.0.mic.lock().unwrap().langs.push(lang); }
    fn close(&mut self) {
        let now = *self.0.now.lock().unwrap();
        let mut m = self.0.mic.lock().unwrap();
        if !m.on { return; }
        m.on = false;
        m.closed_at = Some(now);
        let last = std::mem::take(&mut m.last_words);
        m.out.extend(last.into_iter().map(Sound::Event));
        m.out.push_back(Sound::Event(Event::Stopped));
    }
}
/// 做什麼、哪一場
pub fn about(ask: &Ask) -> (&'static str, &str) {
    match ask {
        Ask::Look { interview, .. } => ("look", interview), Ask::Start { interview, .. } => ("start", interview), Ask::Save { interview, .. } => ("save", interview),
        Ask::Speaker { interview, .. } => ("speaker", interview), Ask::End { interview, .. } => ("end", interview),
    }
}
impl Net for Part {
    fn send(&mut self, id: u64, ask: Ask) {
        let now = *self.0.now.lock().unwrap();
        let mut s = self.0.server.lock().unwrap();
        s.asks.push((now, ask.clone()));
        if s.close_at.as_ref().is_some_and(|c| (c.0, c.1.as_str()) == about(&ask)) {
            let r = s.close_at.take().map(|c| c.1).unwrap();
            s.room(&r).close();
        }
        if matches!(ask, Ask::Save { .. }) { s.saving += 1; s.most_saving = s.most_saving.max(s.saving); }
        let answer = if s.offline || s.broken.iter().any(|b| (b.0, b.1.as_str()) == about(&ask)) { Err(Refused::Offline) } else { s.answer(&ask, epoch() + Duration::from_secs_f64(now)) };
        let answer = if s.lose_replies { Err(Refused::Offline) } else { answer };
        let (what, room) = about(&ask);
        let broken = s.broken.iter().find(|b| b.0 == what && b.1 == room).map(|b| b.2);
        let at = now + s.slow + broken.unwrap_or(0.0);
        if matches!(ask, Ask::Save { .. }) { s.out.push((at, id | 1 << 63, answer)) } else { s.out.push((at, id, answer)) }
    }
    fn poll(&mut self) -> Vec<(u64, Result<Reply, Refused>)> {
        let now = *self.0.now.lock().unwrap();
        let mut s = self.0.server.lock().unwrap();
        let (due, wait) = std::mem::take(&mut s.out).into_iter().partition::<Vec<_>, _>(|o| o.0 <= now + 1e-9);
        s.out = wait;
        due.into_iter().map(|(_, id, r)| { if id >> 63 == 1 { s.saving -= 1; } (id & !(1 << 63), r) }).collect()
    }
}
impl Server {
    /// 連線恢復正常
    pub fn well(&mut self) { (self.offline, self.lose_replies) = (false, false); }
    pub fn room(&mut self, id: &str) -> &mut Room { self.rooms.get_mut(id).expect("這一場不存在") }
    fn answer(&mut self, ask: &Ask, now: SystemTime) -> Result<Reply, Refused> {
        let no = |c: &str| Err(Refused::Code(c.into()));
        if let Some(r) = self.once.pop_front() { return Err(r); }
        if self.revoked { return no("revoked"); }
        if self.signed_out { return Err(Refused::SignedOut); }
        if self.shut && matches!(ask, Ask::Save { .. } | Ask::End { .. }) { return Err(Refused::Offline); }
        if let Some(c) = &self.refuse { return no(c); }
        let gate = self.gate.clone();
        let (bad, terms, none_left, one_way) = (self.bad_text.clone(), self.terms.clone(), self.no_interviews_left, self.one_way);
        let Some(r) = self.rooms.get_mut(about(ask).1) else { return no("not_found") };
        if let Some(c) = gate { return r.over(ask).unwrap_or_else(|| no(&c)); }
        if self.taken && matches!(ask, Ask::Look { .. } | Ask::Start { .. }) { return no("other_device"); }
        if self.took_over && matches!(ask, Ask::Look { listening: true, .. }) { return no("taken_over"); }
        match ask {
            Ask::Look { .. } => Ok(Reply::Look(Look { status: r.status.clone(), transcript: !r.no_consent && !r.closed, call: !r.no_call && !r.no_consent && !r.closed, terms, last_ms: r.lines.iter().map(|l| l.end_ms).max().unwrap_or(0) })),
            Ask::Start { way, .. } => {
                if one_way && r.way.is_some_and(|w| w != *way) { return no("already_started"); }
                if r.status == "ended" { return no("interview_ended"); }
                if *way == Way::Call && !r.no_consent && r.no_call { return no("no_call_consent"); }
                if r.status == "planned" {
                    if r.no_consent { return no("no_consent"); }
                    if none_left { return no("no_interviews_left"); }
                    r.status = "live".into();
                    r.started = Some(now);
                }
                r.way = Some(*way);
                Ok(Reply::Started(r.started.unwrap()))
            }
            Ask::Save { lines, .. } => {
                assert!((1..=50).contains(&lines.len()), "一次送了 {} 句", lines.len());
                let have: HashSet<&String> = r.lines.iter().map(|l| &l.client_id).collect();
                let fresh: Vec<Line> = lines.iter().filter(|l| !have.contains(&l.client_id)).cloned().collect();
                for l in &fresh { assert!(l.start_ms >= 0 && l.end_ms >= l.start_ms, "時間不對：{l:?}"); assert!(!l.text.trim().is_empty(), "送了空白句"); }
                if !fresh.is_empty() {
                    if fresh.iter().any(|l| bad.as_ref().is_some_and(|b| l.text.contains(b.as_str()))) { return no("refused"); }
                    if r.closed { return no("candidate_closed"); }
                    if r.status != "live" { return no("not_live"); }
                    if r.no_consent { return no("no_consent"); }
                    if r.no_call && fresh.iter().any(|l| l.way.or(r.way) == Some(Way::Call)) { return no("no_call_consent"); }
                }
                r.lines.extend(fresh);
                Ok(Reply::Saved(lines.iter().map(|l| l.client_id.clone()).collect()))
            }
            Ask::Speaker { client_id, speaker, .. } => {
                if r.closed { return no("candidate_closed"); }
                if r.no_consent { return no("no_consent"); }
                let Some(l) = r.lines.iter_mut().find(|l| l.client_id == *client_id) else { return no("not_found") };
                if r.no_call && l.way.or(r.way) == Some(Way::Call) { return no("no_call_consent"); }
                l.speaker = *speaker;
                r.fixes += 1;
                Ok(Reply::Done)
            }
            Ask::End { .. } => { if r.status != "ended" { r.ended += 1; r.status = "ended".into(); } Ok(Reply::Done) }
        }
    }
}
impl Keep for Part {
    fn ready(&self) -> bool { !self.0.disk.lock().unwrap().locked }
    fn load(&mut self) -> Option<Vec<u8>> { let d = self.0.disk.lock().unwrap(); d.bytes.clone().filter(|_| !d.locked) }
    fn save(&mut self, bytes: &[u8]) -> anyhow::Result<()> {
        let mut d = self.0.disk.lock().unwrap();
        d.saves += 1;
        if d.full || d.locked { anyhow::bail!("存不了"); }
        d.bytes = Some(bytes.to_vec());
        Ok(())
    }
    fn clear(&mut self) { let mut d = self.0.disk.lock().unwrap(); if !d.locked { d.bytes = None; } }
    fn wipe(&mut self) { self.0.disk.lock().unwrap().bytes = None; }
}

/// 一台電腦上的 App，加上一個只靠變更通知更新的假畫面。
pub struct World { pub all: Arc<Shared>, pub desk: Desk, pub page: State, pub before: HashMap<String, Speaker> }
/// 剛打開 App，還不知道是誰
pub fn open(all: &Arc<Shared>) -> Desk {
    let p = || Box::new(Part(all.clone()));
    Desk::new(p(), p(), p(), Arc::new(Part(all.clone())))
}
impl World {
    pub fn new() -> World {
        let mut server = Server::default();
        for id in [ROOM, OTHER] { server.rooms.insert(id.into(), Room { status: "planned".into(), ..Default::default() }); }
        let all = Arc::new(Shared { now: Mutex::new(0.0), mic: Mutex::default(), server: Mutex::new(server), disk: Mutex::default() });
        let mut desk = open(&all);
        desk.signed_in(me());
        World { page: desk.state(), desk, all, before: HashMap::new() }
    }
    /// 換成別的耳朵（tests/iv5.rs 用真的辨識）；其餘照舊是假的
    pub fn hearing(ears: Box<dyn Ears>) -> World {
        let mut w = World::new();
        let part = || Part(w.all.clone());
        w.desk = Desk::new(ears, Box::new(part()), Box::new(part()), Arc::new(part()));
        w.desk.signed_in(me());
        w.page = w.desk.state();
        w
    }
    /// 已經在收音的一場
    pub fn live() -> World {
        let mut w = World::new();
        w.desk.start(ROOM, None, Lang::ZhTw);
        w.run(1.0);
        assert_eq!((w.page.phase, w.page.problem.as_deref(), w.mic().on), (Phase::Listening, None, true), "開不了場");
        w
    }
    /// 已經在收音的一場線上會議
    pub fn call() -> World {
        let mut w = World::new();
        w.desk.start_call(ROOM, None, Lang::ZhTw);
        w.run(1.0);
        assert_eq!((w.page.phase, w.problem()), (Phase::Listening, None), "開不了線上會議");
        assert!(w.mic().on);
        w
    }
    pub fn mic(&self) -> MutexGuard<'_, Mic> { self.all.mic.lock().unwrap() }
    pub fn server(&self) -> MutexGuard<'_, Server> { self.all.server.lock().unwrap() }
    pub fn disk(&self) -> MutexGuard<'_, Disk> { self.all.disk.lock().unwrap() }
    pub fn now(&self) -> f64 { *self.all.now.lock().unwrap() }
    /// 這一次開麥克風之後過了幾秒
    pub fn t(&self) -> f64 { let n = self.now(); n - self.mic().opens.last().expect("還沒開麥克風").2 }
    pub fn step(&mut self) {
        *self.all.now.lock().unwrap() += STEP;
        self.settle();
    }
    /// 做一次該做的事，時間不動；畫面只套用通知
    pub fn settle(&mut self) {
        let Some(c) = self.desk.step() else { return };
        assert_eq!(c.seq, self.page.seq + 1, "通知的編號要一個接一個");
        let mut lines = std::mem::take(&mut self.page.lines);
        if c.interview != self.page.interview { lines.clear(); }
        lines.retain(|l| !c.gone.contains(&l.line.client_id));
        for l in &c.lines {
            match lines.iter_mut().find(|x| x.line.client_id == l.line.client_id) { Some(x) => *x = l.clone(), None => lines.push(l.clone()) }
        }
        self.page = State { lines, gone: vec![], ..c };
    }
    pub fn run(&mut self, secs: f64) { for _ in 0..(secs / STEP).round() as usize { self.step(); } }
    /// 跑到成立為止，最多 secs 秒；回傳花了幾秒
    pub fn until(&mut self, secs: f64, what: &str, done: impl Fn(&World) -> bool) -> f64 {
        let from = self.now();
        while !done(self) {
            assert!(self.now() - from < secs, "等了 {secs} 秒還沒有：{what}。畫面：{:?}", self.page);
            self.step();
        }
        self.now() - from
    }
    pub fn hear(&self, e: Event) {
        let mut m = self.mic();
        assert!(m.on, "麥克風沒開，測試不該給聲音");
        m.out.push_back(Sound::Event(e));
    }
    pub fn partial(&self, text: &str, start: f64, end: f64) { self.hear(Event::Partial { speaker: interview_audio::Speaker::Room, text: text.into(), span: span(start, end) }); }
    pub fn settled(&self, text: &str, start: f64, end: f64) { self.hear(Event::Final { speaker: interview_audio::Speaker::Room, text: text.into(), span: span(start, end) }); }
    /// 線上會議其中一路：Theirs 是電腦的聲音，Mine 是麥克風
    pub fn side_partial(&self, speaker: interview_audio::Speaker, text: &str, start: f64, end: f64) { self.hear(Event::Partial { speaker, text: text.into(), span: span(start, end) }); }
    pub fn side_settled(&self, speaker: interview_audio::Speaker, text: &str, start: f64, end: f64) { self.hear(Event::Final { speaker, text: text.into(), span: span(start, end) }); }
    pub fn side_says(&mut self, speaker: interview_audio::Speaker, text: &str, secs: f64) {
        self.run(secs);
        let t = self.t();
        self.side_settled(speaker, text, t - secs, t);
        self.settle();
    }
    /// 兩路現在的狀況：應徵者、面試官
    pub fn sides(&self) -> Option<(&str, &str)> { self.page.sides.as_ref().map(|s| (s.candidate.as_str(), s.interviewer.as_str())) }
    /// 剛剛說完的一句，長 secs 秒；結束時間就是現在
    pub fn say(&mut self, text: &str, secs: f64) {
        self.run(secs);
        let t = self.t();
        self.settled(text, t - secs, t);
        self.settle();
    }
    /// 那一路停了（例如拔掉麥克風）
    pub fn lose(&self, why: Why) { self.hear(Event::Lost { speaker: interview_audio::Speaker::Room, why }); }
    /// 當機或強制結束後重開
    pub fn crash(&mut self) { self.reopen(Some(me())); }
    /// 重開之後鑰匙圈裡是誰；沒有人就是還沒登入
    pub fn reopen(&mut self, who: Option<Who>) {
        { let mut m = self.mic(); m.on = false; m.out.clear(); }
        { let mut s = self.server(); s.out.clear(); s.saving = 0; }
        self.desk = open(&self.all);
        if let Some(w) = who { self.desk.signed_in(w); }
        self.page = self.desk.state();
    }
    pub fn sleep(&mut self, secs: f64) { *self.all.now.lock().unwrap() += secs; }
    pub fn stored(&self) -> Vec<Line> { let mut l = self.server().rooms[ROOM].lines.clone(); l.sort_by_key(|l| l.start_ms); l }
    pub fn stored_by(&self) -> Vec<(String, Speaker)> { self.stored().into_iter().map(|l| (l.text, l.speaker)).collect() }
    pub fn stored_texts(&self) -> Vec<String> { self.stored().into_iter().map(|l| l.text).collect() }
    pub fn shown(&self) -> Vec<String> { let mut l = self.page.lines.clone(); l.sort_by_key(|l| l.line.start_ms); l.into_iter().map(|l| l.line.text).collect() }
    pub fn id(&self, text: &str) -> String { self.page.lines.iter().find(|l| l.line.text == text).unwrap_or_else(|| panic!("畫面上沒有「{text}」")).line.client_id.clone() }
    pub fn count(&self, f: impl Fn(&Ask) -> bool) -> usize { self.server().asks.iter().filter(|a| f(&a.1)).count() }
    pub fn problem(&self) -> Option<&str> { self.page.problem.as_deref() }
    pub fn online(&self) -> bool { self.page.sending == Sending::Ok }
    /// 畫面靠通知更新的樣子，和直接問到的完整狀態相同
    pub fn page_is_true(&self) {
        let sort = |s: &State| { let mut l = s.lines.clone(); l.sort_by(|a, b| a.line.client_id.cmp(&b.line.client_id)); State { lines: l, ..s.clone() } };
        assert_eq!(sort(&self.page), sort(&self.desk.state()), "只靠通知更新的畫面，和完整狀態不一樣");
    }
    /// 每一句剛好一份，順序是說的順序
    pub fn all_once(&self, want: &[String]) {
        let got = self.stored();
        assert_eq!(got.iter().map(|l| l.text.clone()).collect::<Vec<_>>(), want, "公司存到的句子不對（漏句、重複或順序錯）");
        assert_eq!(got.iter().map(|l| &l.client_id).collect::<HashSet<_>>().len(), got.len());
    }
}
