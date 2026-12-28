//! 接上共用聲音元件。開、關、換語言都要等幾秒，所以每一次收音自己一個執行緒。
use std::sync::Arc;
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender, TryRecvError, channel};
use std::time::{Duration, Instant};

use interview_audio::{Device, Engine, Input, Session};

use crate::allowed::{Allowed, Look, PATIENCE};
use crate::{Access, Ears, Event, Lang, Sound, Way, Why};

enum Do { Lang(Lang), Close }
type Pick = fn(Way, Option<String>) -> Input;
/// 只有線上會議才收電腦播放的聲音
pub fn input(way: Way, mic: Option<String>) -> Input { match way { Way::Room => Input::Room { mic }, Way::Call => Input::Call { mic } } }

pub struct Listener { engine: Arc<dyn Engine>, input: Pick, tell: Option<Sender<Do>>, sounds: Option<Receiver<Sound>>, opened: bool, allowed: Arc<Allowed>, asked: (u64, u64) }

impl Listener {
    pub fn new(engine: Arc<dyn Engine>) -> Listener { Listener::with(engine, input) }
    pub fn with(engine: Arc<dyn Engine>, input: Pick) -> Listener { Listener { engine, input, tell: None, sounds: None, opened: false, allowed: Allowed::system(), asked: (0, 0) } }
    /// 權限和 App 的其他地方一起問
    pub fn sharing(self, allowed: Arc<Allowed>) -> Listener { Listener { allowed, ..self } }
}

impl Ears for Listener {
    fn access(&self) -> Access { self.allowed.access(Device::Microphone) }
    fn sound(&self) -> Access { self.allowed.access(Device::SystemSound) }
    fn check(&mut self, way: Way) { self.asked = (self.allowed.mic.ask(), if way == Way::Call { self.allowed.sound.ask() } else { 0 }); }
    fn checked(&self, way: Way, late: bool) -> Option<(Access, Access)> {
        let get = |look: &Look<Access>, ticket| look.answer(ticket).or_else(|| look.recent().filter(|_| late));
        let mic = get(&self.allowed.mic, self.asked.0)?;
        // 麥克風不行就不用等電腦的聲音
        Some((mic, if way == Way::Call && mic == Access::Granted { get(&self.allowed.sound, self.asked.1)? } else { Access::Granted }))
    }
    fn open(&mut self, way: Way, mic: Option<String>, lang: Lang) {
        let ((tell, told), (out, sounds)) = (channel(), channel());
        let (engine, input, allowed) = (self.engine.clone(), self.input, self.allowed.clone());
        std::thread::spawn(move || listen(input(way, mic.clone()), mic, lang, engine, &allowed, &told, &out));
        (self.tell, self.sounds, self.opened) = (Some(tell), Some(sounds), false);
    }
    fn poll(&mut self) -> Vec<Sound> {
        let mut all = vec![];
        while let Some(r) = &self.sounds {
            let s = match r.try_recv() {
                Ok(s) => s,
                Err(TryRecvError::Empty) => break,
                // 執行緒自己壞掉了，不能讓人以為還在收音
                Err(TryRecvError::Disconnected) if self.opened => Sound::Event(Event::Stopped),
                Err(TryRecvError::Disconnected) => Sound::NotOpened(Why::Failed("the listening thread ended".into())),
            };
            self.opened |= s == Sound::Opened;
            if matches!(s, Sound::NotOpened(_) | Sound::Event(Event::Stopped)) { (self.tell, self.sounds) = (None, None); }
            all.push(s);
        }
        all
    }
    fn set_lang(&mut self, lang: Lang) { if let Some(t) = &self.tell { let _ = t.send(Do::Lang(lang)); } }
    fn close(&mut self) { if let Some(t) = &self.tell { let _ = t.send(Do::Close); } }
}

fn listen(input: Input, mic: Option<String>, lang: Lang, engine: Arc<dyn Engine>, allowed: &Allowed, told: &Receiver<Do>, out: &Sender<Sound>) {
    let session = match Session::start(input, lang, engine) {
        Ok(s) => s,
        Err(e) => return drop(out.send(Sound::NotOpened(why(allowed, mic, format!("{e:#}"))))),
    };
    let _ = out.send(Sound::Opened);
    loop {
        match told.try_recv() {
            Ok(Do::Lang(l)) => session.set_lang(l),
            Ok(Do::Close) => return session.stop().into_iter().for_each(|e| drop(out.send(Sound::Event(e)))),
            // App 不要了：丟掉 session 就是停止收音
            Err(TryRecvError::Disconnected) => return,
            Err(TryRecvError::Empty) => {}
        }
        match session.events().recv_timeout(Duration::from_millis(20)) {
            Ok(e) => drop(out.send(Sound::Event(e))),
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => std::thread::sleep(Duration::from_millis(20)),
        }
    }
}

/// 元件開不起來時只給一段文字，原因要自己看
fn why(allowed: &Allowed, mic: Option<String>, text: String) -> Why {
    let (may, list, until) = (allowed.mic.ask(), allowed.microphones.ask(), Instant::now() + PATIENCE);
    // 問不到就不猜原因；一直等的話，按了停止也停不完
    if allowed.mic.wait(may, until).is_some_and(|a| a != Access::Granted) { return Why::NoPermission; }
    let Some(there) = allowed.microphones.wait(list, until) else { return Why::Failed(text) };
    if there.is_empty() || mic.is_some_and(|m| there.iter().all(|t| t.id != m)) { return Why::NoDevice; }
    Why::Failed(text)
}
