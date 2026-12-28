//! 問系統能不能收音。平常馬上有答案，但系統沒有保證（Windows 要等它的一個服務）：所以都在旁邊問，問的人自己決定等多久。
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::atomic::{AtomicBool, Ordering::SeqCst};
use std::sync::mpsc::channel;
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use interview_audio::{Device, Microphone};

use crate::Access;

/// 等這麼久還沒有答案，就說問不到
pub const PATIENCE: Duration = Duration::from_secs(3);
/// 系統一直很慢時，這麼久以內問到的還算數；不然每次都問不到，永遠開始不了
const RECENT: Duration = Duration::from_secs(10);

/// 真的去問的那一邊，每一個都可能要等很久
pub trait Source: Send + Sync {
    fn access(&self, device: Device) -> Access;
    /// 會跳出系統視窗
    fn ask(&self, device: Device) -> Access;
    fn microphones(&self) -> Vec<Microphone>;
}
pub struct System;
impl Source for System {
    fn access(&self, device: Device) -> Access { interview_audio::access(device) }
    fn ask(&self, device: Device) -> Access { interview_audio::ask(device) }
    fn microphones(&self) -> Vec<Microphone> { interview_audio::microphones() }
}

type Then = Box<dyn FnOnce() + Send>;
struct Now<T> {
    /// 開始問過幾次；正在問的就是最後一次
    asked: u64,
    running: bool,
    /// 問到一半又有人要：答案可能是改之前的，問完再問一次。再多人要也只有這一次
    again: bool,
    /// 答案、是第幾次的、什麼時候問到
    answer: Option<(T, u64, Instant)>,
    then: Option<Then>,
}
/// 同一件事一次只有一個在問，卡住了也不會越積越多
pub struct Look<T> { ask: Arc<dyn Fn() -> T + Send + Sync>, now: Arc<(Mutex<Now<T>>, Condvar)> }
impl<T: Clone + Send + 'static> Look<T> {
    pub fn new(ask: impl Fn() -> T + Send + Sync + 'static) -> Look<T> {
        Look { ask: Arc::new(ask), now: Arc::new((Mutex::new(Now { asked: 0, running: false, again: false, answer: None, then: None }), Condvar::new())) }
    }
    fn now(&self) -> MutexGuard<'_, Now<T>> { lock(&self.now.0) }
    /// 不等。回傳的號碼拿去要答案；那個答案一定是現在之後才問的
    pub fn ask(&self) -> u64 {
        let mut n = self.now();
        if n.running { n.again = true; return n.asked + 1; }
        (n.asked, n.running) = (n.asked + 1, true);
        let (ask, now, mine) = (self.ask.clone(), self.now.clone(), n.asked);
        // 開不了執行緒：當作這一次沒問到
        n.running = std::thread::Builder::new().spawn(move || run(&*ask, &now)).is_ok();
        mine
    }
    /// 不等
    pub fn answer(&self, ticket: u64) -> Option<T> { self.now().answer.as_ref().filter(|a| a.1 >= ticket).map(|a| a.0.clone()) }
    /// 不久前問到的。不等
    pub fn recent(&self) -> Option<T> { self.now().answer.as_ref().filter(|a| a.2.elapsed() < RECENT).map(|a| a.0.clone()) }
    /// 最多等到這個時候
    pub fn wait(&self, ticket: u64, until: Instant) -> Option<T> {
        let wait = until.saturating_duration_since(Instant::now());
        drop(self.now.1.wait_timeout_while(self.now(), wait, |n| n.running && n.answer.as_ref().is_none_or(|a| a.1 < ticket)));
        self.answer(ticket)
    }
    /// 問到時叫一次；剛好已經問到就馬上叫。只記得最後一個，沒問到（問的時候壞掉）就不叫
    pub fn then(&self, f: impl FnOnce() + Send + 'static) {
        let mut n = self.now();
        if n.running { n.then = Some(Box::new(f)); return; }
        let known = n.answer.as_ref().is_some_and(|a| a.2.elapsed() < RECENT);
        drop(n);
        if known { f(); }
    }
}
fn run<T>(ask: &(dyn Fn() -> T + Send + Sync), now: &(Mutex<Now<T>>, Condvar)) {
    loop {
        // 問的時候壞掉：這一次沒有答案，下次照樣能問
        let answer = catch_unwind(AssertUnwindSafe(ask)).ok();
        let mut n = lock(&now.0);
        let known = answer.is_some();
        if let Some(a) = answer { n.answer = Some((a, n.asked, Instant::now())); }
        let more = std::mem::take(&mut n.again);
        (n.running, n.asked) = (more, n.asked + u64::from(more));
        let then = n.then.take();
        drop(n);
        now.1.notify_all();
        if let Some(f) = then.filter(|_| known) { f(); }
        if !more { return; }
    }
}
fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> { m.lock().unwrap_or_else(|e| e.into_inner()) }

/// 整個 App 共用一份
pub struct Allowed { source: Arc<dyn Source>, pub mic: Look<Access>, pub sound: Look<Access>, pub microphones: Look<Vec<Microphone>>, asking: Arc<AtomicBool> }
impl Allowed {
    pub fn new(source: Arc<dyn Source>) -> Allowed {
        let access = |device| { let s = source.clone(); Look::new(move || s.access(device)) };
        let (mic, sound, list) = (access(Device::Microphone), access(Device::SystemSound), source.clone());
        Allowed { mic, sound, microphones: Look::new(move || list.microphones()), asking: Arc::default(), source }
    }
    pub fn system() -> Arc<Allowed> { Arc::new(Allowed::new(Arc::new(System))) }
    /// 直接問，會等
    pub fn access(&self, device: Device) -> Access { self.source.access(device) }
    /// 跳出系統視窗。main 是怎麼拿到主執行緒上做：Windows 一定要在那裡叫，叫了就回來，不等使用者。
    /// Mac 給 None：就在這裡叫，會等使用者答，所以不可以在主執行緒。
    /// 回傳 None 是問不到；那時候不去佔主執行緒
    pub fn ask(&self, device: Device, main: Option<&dyn Fn(Box<dyn FnOnce() + Send>) -> bool>) -> Option<Access> {
        let Some(main) = main else { return Some(self.source.ask(device)) };
        // 先在旁邊問清楚：source.ask 自己也會再查一次，不能是第一次，也不能在系統卡住的時候
        let look = match device { Device::Microphone => &self.mic, Device::SystemSound => &self.sound };
        let now = look.wait(look.ask(), Instant::now() + PATIENCE)?;
        if now != Access::NotAsked || self.asking.swap(true, SeqCst) { return Some(now); }
        let (source, asking, (tell, told)) = (self.source.clone(), self.asking.clone(), channel());
        let queued = main(Box::new(move || {
            let a = source.ask(device);
            asking.store(false, SeqCst);
            let _ = tell.send(a);
        }));
        if !queued { self.asking.store(false, SeqCst); return None; }
        told.recv_timeout(PATIENCE).ok()
    }
}
