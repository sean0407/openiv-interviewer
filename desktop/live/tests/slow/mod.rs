//! 會卡住的假權限。沒人放開的話 8 秒後自己放，寫錯的程式才會是「太慢」而不是停在那裡。
#![allow(dead_code)]
use std::sync::{Arc, Condvar, Mutex};
use std::thread::ThreadId;
use std::time::Duration;

use interview_audio::{Access, Device, Microphone};
use opensaid_live::allowed::Source;

#[derive(Default)]
struct Told { stuck: bool, only: Option<Device>, says: Option<Access>, calls: usize, done: usize, now: usize, most: usize, askers: Vec<ThreadId>, prompts: Vec<ThreadId> }
#[derive(Default)]
pub struct Slow(Mutex<Told>, Condvar);
impl Slow {
    pub fn new(says: Access) -> Arc<Slow> { let s = Slow::default(); s.0.lock().unwrap().says = Some(says); Arc::new(s) }
    pub fn stuck(says: Access) -> Arc<Slow> { let s = Slow::new(says); s.0.lock().unwrap().stuck = true; s }
    /// 只有這一個卡住
    pub fn only(&self, d: Device) { self.0.lock().unwrap().only = Some(d); }
    pub fn release(&self) { self.0.lock().unwrap().stuck = false; self.1.notify_all(); }
    pub fn stick(&self) { self.0.lock().unwrap().stuck = true; }
    pub fn say(&self, a: Access) { self.0.lock().unwrap().says = Some(a); }
    pub fn calls(&self) -> usize { self.0.lock().unwrap().calls }
    pub fn done(&self) -> usize { self.0.lock().unwrap().done }
    /// 同時最多幾個在問
    pub fn most(&self) -> usize { self.0.lock().unwrap().most }
    pub fn askers(&self) -> Vec<ThreadId> { self.0.lock().unwrap().askers.clone() }
    pub fn prompts(&self) -> Vec<ThreadId> { self.0.lock().unwrap().prompts.clone() }
}
impl Source for Slow {
    fn access(&self, device: Device) -> Access {
        let mut t = self.0.lock().unwrap();
        t.askers.push(std::thread::current().id());
        (t.calls, t.now) = (t.calls + 1, t.now + 1);
        t.most = t.most.max(t.now);
        let mut t = self.1.wait_timeout_while(t, Duration::from_secs(8), |t| t.stuck && t.only.is_none_or(|d| d == device)).unwrap().0;
        (t.done, t.now) = (t.done + 1, t.now - 1);
        t.says.unwrap()
    }
    fn ask(&self, _: Device) -> Access { let mut t = self.0.lock().unwrap(); t.prompts.push(std::thread::current().id()); t.says.unwrap() }
    fn microphones(&self) -> Vec<Microphone> { vec![Microphone { id: "m".into(), name: "假的".into(), is_default: true }] }
}
