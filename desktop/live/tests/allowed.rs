//! 問權限時系統很慢或卡住：誰都不用等它，停得了，也不會越問越多。權限是假的，不碰這台電腦的設定。
mod kit;
mod slow;
use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};
use std::sync::mpsc::channel;
use std::sync::{Arc, Mutex};
use std::thread::ThreadId;
use std::time::{Duration, Instant};

use interview_audio::Device;
use interview_audio::engine::fake;
use kit::{ROOM, World};
use opensaid_live::allowed::{Allowed, Look};
use opensaid_live::ears::Listener;
use opensaid_live::{Access, Ask, Ears, Lang, Phase, Sound, Way};
use slow::Slow;

/// 比這短才算沒有等
const AT_ONCE: Duration = Duration::from_millis(500);
fn soon() -> Instant { Instant::now() + Duration::from_secs(5) }
fn wait(what: &str, ok: impl Fn() -> bool) {
    let until = soon();
    while !ok() { assert!(Instant::now() < until, "一直沒有：{what}"); std::thread::sleep(Duration::from_millis(5)); }
}

/// 權限用真的那一條路問，聲音是假的
struct Real(Listener);
impl Ears for Real {
    fn access(&self) -> Access { self.0.access() }
    fn sound(&self) -> Access { self.0.sound() }
    fn check(&mut self, way: Way) { self.0.check(way) }
    fn checked(&self, way: Way, late: bool) -> Option<(Access, Access)> { self.0.checked(way, late) }
    fn open(&mut self, _: Way, _: Option<String>, _: Lang) {}
    fn poll(&mut self) -> Vec<Sound> { vec![] }
    fn set_lang(&mut self, _: Lang) {}
    fn close(&mut self) {}
}
fn world(slow: &Arc<Slow>) -> World {
    World::hearing(Box::new(Real(Listener::new(fake(Default::default())).sharing(Arc::new(Allowed::new(slow.clone()))))))
}
fn started(w: &World) -> usize { w.count(|a| matches!(a, Ask::Look { .. })) }

#[test]
fn starting_never_waits_and_stop_works_while_nothing_answers() {
    let slow = Slow::stuck(Access::Granted);
    let mut w = world(&slow);
    let t = Instant::now();
    w.desk.start(ROOM, None, Lang::ZhTw);
    assert!(t.elapsed() < AT_ONCE, "開始時等了 {:?}", t.elapsed());
    w.run(1.0);
    assert_eq!((w.page.phase, w.problem(), started(&w)), (Phase::Starting, None, 0), "還不知道能不能收音，先不要開場");
    w.desk.stop();
    w.step();
    assert_eq!((w.page.phase, w.problem()), (Phase::Idle, None));
    // 停了之後才有答案：不能自己又開始
    slow.release();
    wait("答案", || slow.done() >= 1);
    w.run(5.0);
    assert_eq!((w.page.phase, w.problem(), started(&w)), (Phase::Idle, None, 0));
    w.page_is_true();
}

#[test]
fn after_a_few_seconds_the_page_says_it_is_unknown_and_a_late_answer_changes_that() {
    for (answer, then) in [(Access::Granted, None), (Access::Denied, Some("no_permission")), (Access::NotAsked, Some("no_permission"))] {
        let slow = Slow::stuck(answer);
        let mut w = world(&slow);
        w.desk.start(ROOM, None, Lang::ZhTw);
        w.run(2.5);
        assert_eq!((w.page.phase, w.problem()), (Phase::Starting, None));
        w.run(1.0);
        assert_eq!((w.page.phase, w.problem()), (Phase::Idle, Some("permission_unknown")));
        slow.release();
        wait("答案", || slow.done() >= 1);
        // done 之後還要一下才記好；這裡的時間是假的
        let until = soon();
        while w.problem() == Some("permission_unknown") { assert!(Instant::now() < until, "晚到的答案沒有用上"); std::thread::sleep(Duration::from_millis(5)); w.settle(); }
        w.run(5.0);
        // 人可能走開了：不自己開始收音
        assert_eq!((w.page.phase, w.problem(), started(&w)), (Phase::Idle, then, 0), "{answer:?}");
        w.page_is_true();
        if answer == Access::Granted {
            w.desk.start(ROOM, None, Lang::ZhTw);
            let until = soon();
            while started(&w) == 0 { assert!(Instant::now() < until, "再按一次還是開始不了"); std::thread::sleep(Duration::from_millis(5)); w.settle(); }
        }
    }
}

#[test]
fn an_online_meeting_waits_for_neither_of_the_two() {
    let slow = Slow::stuck(Access::Granted);
    slow.only(Device::SystemSound);
    let mut w = world(&slow);
    let t = Instant::now();
    w.desk.start_call(ROOM, None, Lang::ZhTw);
    w.run(1.0);
    assert!(t.elapsed() < AT_ONCE * 2, "等了 {:?}", t.elapsed());
    assert_eq!(w.page.phase, Phase::Starting);
    w.run(3.0);
    assert_eq!((w.page.phase, w.problem(), started(&w)), (Phase::Idle, Some("permission_unknown"), 0));
    slow.release();
}

#[test]
fn pressing_again_and_again_asks_no_more_than_twice() {
    let slow = Slow::stuck(Access::Granted);
    let mut w = world(&slow);
    let t = Instant::now();
    for _ in 0..40 {
        w.desk.start(ROOM, None, Lang::ZhTw);
        w.step();
        w.desk.stop();
        w.step();
    }
    assert!(t.elapsed() < AT_ONCE * 2, "等了 {:?}", t.elapsed());
    wait("第一次", || slow.calls() >= 1);
    assert_eq!(slow.calls(), 1, "卡住的時候又多問了");
    slow.release();
    wait("第二次", || slow.done() == 2);
    std::thread::sleep(Duration::from_millis(50));
    // 卡住的那一次，加上之後的一次：後來才改的設定才看得到
    assert_eq!((slow.calls(), slow.most()), (2, 1));
}

#[test]
fn an_answer_is_never_older_than_the_question() {
    let n = Arc::new(AtomicUsize::new(0));
    let (count, go) = (n.clone(), Arc::new(Mutex::new(())));
    let (held, gate) = (go.lock().unwrap(), go.clone());
    let look = Look::new(move || { let mine = count.fetch_add(1, SeqCst); drop(gate.lock()); mine });
    let first = look.ask();
    wait("第一次", || n.load(SeqCst) == 1);
    let second = look.ask();
    assert_eq!((look.answer(first), look.recent(), look.wait(first, Instant::now())), (None, None, None));
    let (told, heard) = channel();
    look.then(move || told.send(()).unwrap());
    drop(held);
    assert_eq!((look.wait(second, soon()), look.recent()), (Some(1), Some(1)));
    assert!(heard.recv_timeout(Duration::from_secs(5)).is_ok(), "問到了要說一聲");
    assert!(heard.recv_timeout(Duration::from_millis(50)).is_err(), "只說一次");
}

#[test]
fn a_question_that_breaks_can_be_asked_again() {
    let n = AtomicUsize::new(0);
    let look = Look::new(move || { assert!(n.fetch_add(1, SeqCst) > 0, "第一次故意壞掉"); 7 });
    let t = Instant::now();
    let first = look.ask();
    let (told, heard) = channel();
    look.then(move || { let _ = told.send(()); });
    assert_eq!(look.wait(first, soon()), None);
    // 沒有答案就不要說問到了：網頁聽到會馬上再問，一直壞的話就停不下來
    assert!(heard.recv_timeout(Duration::from_millis(200)).is_err());
    let (told, heard) = channel();
    look.then(move || { let _ = told.send(()); });
    assert!(heard.recv_timeout(Duration::from_millis(200)).is_err());
    assert!(t.elapsed() < Duration::from_secs(4), "壞掉了就不用等到底");
    assert_eq!(look.wait(look.ask(), soon()), Some(7));
}

/// 主執行緒的替身：排進來的由測試自己做
type Task = Box<dyn FnOnce() + Send>;

#[test]
fn windows_asks_the_person_on_the_main_thread_and_only_when_it_knows_they_were_not_asked() {
    let slow = Slow::new(Access::NotAsked);
    let allowed = Arc::new(Allowed::new(slow.clone()));
    let (queue, main) = channel::<Task>();
    let ask = |allowed: Arc<Allowed>| { let q = queue.clone(); std::thread::spawn(move || allowed.ask(Device::Microphone, Some(&move |f: Task| q.send(f).is_ok()))) };
    let first = ask(allowed.clone());
    let task = main.recv_timeout(Duration::from_secs(5)).expect("沒有拿到主執行緒上做");
    assert!(slow.prompts().is_empty(), "還沒輪到主執行緒就跳了");
    // 又按了一次：不多跳一個，也不多排一個
    assert_eq!(ask(allowed.clone()).join().unwrap(), Some(Access::NotAsked));
    assert!(main.try_recv().is_err());
    task();
    assert_eq!(first.join().unwrap(), Some(Access::NotAsked));
    let here: ThreadId = std::thread::current().id();
    assert_eq!(slow.prompts(), [here], "跳視窗的不是主執行緒");
    assert!(slow.askers().iter().all(|t| *t != here), "在主執行緒上查了權限");
    // 已經答過就不用跳
    slow.say(Access::Denied);
    assert_eq!(ask(allowed).join().unwrap(), Some(Access::Denied));
    assert!(main.try_recv().is_err() && slow.prompts().len() == 1);
}

#[test]
fn windows_opens_no_second_prompt_while_the_first_waits_for_its_answer() {
    let slow = Slow::new(Access::NotAsked);
    let allowed = Allowed::new(slow.clone());
    // 主執行緒馬上做；Windows 叫了就回來，視窗還開著
    let press = |a: &Allowed| a.ask(Device::Microphone, Some(&|f: Task| { f(); true }));
    for _ in 0..3 { assert_eq!(press(&allowed), Some(Access::NotAsked)); }
    assert_eq!(slow.prompts().len(), 1, "視窗還開著，又跳了一個");
    // 看到答了，那個視窗就算關了：之後又變回沒問過（在設定裡重設），再按要跳得出來
    slow.say(Access::Denied);
    assert_eq!(allowed.mic.wait(allowed.mic.ask(), soon()), Some(Access::Denied));
    slow.say(Access::NotAsked);
    press(&allowed);
    assert_eq!(slow.prompts().len(), 2);
}

#[test]
fn a_prompt_nobody_answered_can_be_opened_again_after_a_while() {
    let slow = Slow::new(Access::NotAsked);
    let mut allowed = Allowed::new(slow.clone());
    allowed.prompt = Duration::from_millis(300);
    let press = |ok: bool| allowed.ask(Device::Microphone, Some(&move |f: Task| { if ok { f(); } ok }));
    // 排不進主執行緒就是沒有跳，馬上可以再按
    assert_eq!((press(false), press(true), press(true)), (None, Some(Access::NotAsked), Some(Access::NotAsked)));
    assert_eq!(slow.prompts().len(), 1);
    std::thread::sleep(Duration::from_millis(350));
    press(true);
    assert_eq!(slow.prompts().len(), 2, "視窗關了沒答，以後都按不出來");
}

#[test]
fn a_system_that_is_always_slow_can_still_start_on_the_second_press() {
    let slow = Slow::stuck(Access::Granted);
    let mut w = world(&slow);
    w.desk.start(ROOM, None, Lang::ZhTw);
    w.run(3.5);
    assert_eq!((w.problem(), started(&w)), (Some("permission_unknown"), 0));
    slow.release();
    let until = soon();
    while w.problem().is_some() { assert!(Instant::now() < until, "晚到的答案沒有用上"); std::thread::sleep(Duration::from_millis(5)); w.settle(); }
    // 再按還是一樣慢：用剛才那個答案，不然永遠開始不了
    slow.stick();
    w.desk.start(ROOM, None, Lang::ZhTw);
    w.run(2.5);
    assert_eq!(started(&w), 0, "還在等這一次的答案");
    w.run(1.0);
    assert_eq!((w.problem(), started(&w)), (None, 1));
    slow.release();
}

#[test]
fn windows_does_not_touch_the_main_thread_while_nothing_answers() {
    let slow = Slow::stuck(Access::NotAsked);
    let allowed = Allowed::new(slow.clone());
    let (t, touched) = (Instant::now(), AtomicUsize::new(0));
    assert_eq!(allowed.ask(Device::Microphone, Some(&|_| { touched.fetch_add(1, SeqCst); true })), None);
    assert!(t.elapsed() < Duration::from_secs(4), "等了 {:?}", t.elapsed());
    assert_eq!((touched.load(SeqCst), slow.prompts().len()), (0, 0));
    slow.release();
}

#[test]
fn a_mac_asks_where_it_did_before_and_looks_nothing_up_first() {
    let slow = Slow::new(Access::Granted);
    assert_eq!(Allowed::new(slow.clone()).ask(Device::SystemSound, None), Some(Access::Granted));
    assert_eq!((slow.prompts(), slow.calls()), (vec![std::thread::current().id()], 0));
}
