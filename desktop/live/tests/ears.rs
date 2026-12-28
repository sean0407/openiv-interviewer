//! 接上真的共用聲音元件（用它自己的假辨識與假樣本，不開麥克風）。
use std::sync::Arc;
use std::time::{Duration, Instant};

use interview_audio::engine::{Line, Model, Script, What, fake, voice};
use interview_audio::{Input, Span, Speaker};
use opensaid_live::ears::{Listener, input};
use opensaid_live::{Ears, Event, Lang, Sound, Way, Why};

fn say(at: f64, lang: Lang, text: &str, start: f64, end: f64) -> Line { Line { speaker: Speaker::Mine, lang, at, what: What::Final(text.into(), Span { start, end }) } }
fn samples(_: Way, _: Option<String>) -> Input { Input::Samples { theirs: vec![], mine: voice(Speaker::Mine, 6.0), realtime: false } }
fn gather(l: &mut Listener, what: &str, done: impl Fn(&[Sound]) -> bool) -> Vec<Sound> {
    let (t, mut all) = (Instant::now(), vec![]);
    loop {
        all.extend(l.poll());
        if done(&all) { return all; }
        assert!(t.elapsed() < Duration::from_secs(30), "一直沒有：{what}。得到 {all:?}");
        std::thread::sleep(Duration::from_millis(5));
    }
}
fn finals(all: &[Sound]) -> Vec<&str> { all.iter().filter_map(|s| match s { Sound::Event(Event::Final { text, .. }) => Some(text.as_str()), _ => None }).collect() }
fn stopped(all: &[Sound]) -> bool { all.last() == Some(&Sound::Event(Event::Stopped)) }

#[test]
fn opens_and_closes_without_making_anyone_wait_and_hands_on_the_last_words() {
    let engine = fake(Script {
        zh: Model { open_takes: Duration::from_millis(700), ..Default::default() },
        lines: vec![say(2.0, Lang::ZhTw, "第一句", 1.0, 2.0), say(f64::INFINITY, Lang::ZhTw, "最後一句", 5.0, 6.0)],
        finish_takes: Duration::from_millis(700),
        ..Default::default()
    });
    let mut l = Listener::with(engine.clone(), samples);
    let t = Instant::now();
    l.open(Way::Room, None, Lang::ZhTw);
    assert!(l.poll().is_empty());
    assert!(t.elapsed() < Duration::from_millis(300), "open 不能等：{:?}", t.elapsed());
    let all = gather(&mut l, "第一句", |a| finals(a) == ["第一句"]);
    assert_eq!(all[0], Sound::Opened);
    let t = Instant::now();
    l.close();
    l.close();
    assert!(t.elapsed() < Duration::from_millis(300), "close 不能等：{:?}", t.elapsed());
    let rest = gather(&mut l, "Stopped", stopped);
    assert_eq!(finals(&rest), ["最後一句"]);
    std::thread::sleep(Duration::from_millis(300));
    assert!(l.poll().is_empty(), "Stopped 之後還有東西");
}

#[test]
fn changes_the_language_and_opens_again() {
    let engine = fake(Script { lines: vec![say(5.0, Lang::EnUs, "hello", 4.0, 5.0)], ..Default::default() });
    let mut l = Listener::with(engine.clone(), samples);
    for _ in 0..2 {
        l.open(Way::Room, None, Lang::ZhTw);
        gather(&mut l, "Ready", |a| a.iter().any(|s| matches!(s, Sound::Event(Event::Ready(_)))));
        l.set_lang(Lang::EnUs);
        gather(&mut l, "換好語言", |a| a.iter().any(|s| matches!(s, Sound::Event(Event::Lang { lang: Lang::EnUs, .. }))));
        l.close();
        gather(&mut l, "Stopped", stopped);
    }
}

#[test]
fn closing_or_dropping_it_ends_the_listening() {
    let engine = fake(Script { zh: Model { open_takes: Duration::from_millis(500), ..Default::default() }, ..Default::default() });
    // 還在開就關掉
    let mut l = Listener::with(engine.clone(), samples);
    l.open(Way::Room, None, Lang::ZhTw);
    l.close();
    gather(&mut l, "Stopped", stopped);
    // 沒有關就丟掉
    l.open(Way::Room, None, Lang::ZhTw);
    gather(&mut l, "Opened", |a| a.contains(&Sound::Opened));
    drop(l);
    let t = Instant::now();
    while engine.threads() > 0 || engine.ears().iter().any(|e| !e.dropped) { assert!(t.elapsed() < Duration::from_secs(8), "丟掉 8 秒後還在聽"); std::thread::sleep(Duration::from_millis(20)); }
}

#[test]
fn an_engine_that_cannot_open_is_told() {
    let engine = fake(Script { zh: Model { refuses: vec![0, 1], ..Default::default() }, ..Default::default() });
    let mut l = Listener::with(engine as Arc<dyn interview_audio::Engine>, |_, _| Input::Samples { theirs: vec![], mine: vec![], realtime: false });
    l.open(Way::Room, None, Lang::ZhTw);
    let all = gather(&mut l, "結果", |a| !a.is_empty());
    // 這台電腦沒有麥克風或沒給權限時，原因會是那兩個；重點是不能當作在聽
    assert!(matches!(all[..], [Sound::NotOpened(Why::Failed(_) | Why::NoDevice | Why::NoPermission)]), "{all:?}");
}

/// 面對面只開一支麥克風；線上會議才收電腦的聲音。選的麥克風兩種都要用到
#[test]
fn only_a_call_listens_to_what_the_computer_plays() {
    for mic in [None, Some("usb".to_string())] {
        assert!(matches!(input(Way::Room, mic.clone()), Input::Room { mic: m } if m == mic));
        assert!(matches!(input(Way::Call, mic.clone()), Input::Call { mic: m } if m == mic));
    }
}

#[test]
fn a_call_hands_on_both_sides_under_their_own_names() {
    fn both(way: Way, _: Option<String>) -> Input {
        assert_eq!(way, Way::Call);
        Input::Samples { theirs: voice(Speaker::Theirs, 6.0), mine: voice(Speaker::Mine, 6.0), realtime: false }
    }
    let one = |speaker, text: &str, start, end| Line { speaker, ..say(end, Lang::ZhTw, text, start, end) };
    let engine = fake(Script { lines: vec![one(Speaker::Theirs, "我做過五年的前端開發", 1.0, 2.5), one(Speaker::Mine, "請問你為什麼離開上一家公司", 3.5, 5.0)], ..Default::default() });
    let mut l = Listener::with(engine, both);
    l.open(Way::Call, None, Lang::ZhTw);
    let mut all = gather(&mut l, "兩句", |a| finals(a).len() == 2);
    l.close();
    all.extend(gather(&mut l, "Stopped", stopped));
    let who: Vec<_> = all.iter().filter_map(|s| match s { Sound::Event(Event::Final { speaker, text, .. }) => Some((*speaker, text.as_str())), _ => None }).collect();
    assert_eq!(who.len(), 2, "{who:?}");
    assert!(who.contains(&(Speaker::Theirs, "我做過五年的前端開發")) && who.contains(&(Speaker::Mine, "請問你為什麼離開上一家公司")), "{who:?}");
}
