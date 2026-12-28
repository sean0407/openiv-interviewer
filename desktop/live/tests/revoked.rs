//! 這台電腦被人在網站上登出（電腦遺失、帳號停用、公司停權）。和憑證過期不同：過期照樣收音，被登出要馬上停。約定見 CONTRACT.md「登入的電腦」。
//! 沒存的字照既有規則：加密留在電腦上，同一個人重新登入才送；換了人就是別人的；滿 7 天刪掉。
mod kit;
use kit::{OTHER, ROOM, World, me, span, them};
use opensaid_live::{Event, Lang, Phase, Sending};

fn texts(n: usize) -> Vec<String> { (0..n).map(|i| format!("第 {i} 句")).collect() }
/// 說了 12 句、還有沒送的，然後被登出
fn signed_out_while_talking() -> World {
    let mut w = World::live();
    for t in texts(12) { w.say(&t, 2.0); }
    assert!(w.stored().len() < 12, "要有還沒送的");
    let t = w.t();
    w.mic().last_words = vec![Event::Final { speaker: interview_audio::Speaker::Room, text: "最後一句".into(), span: span(t, t + 0.5) }];
    w.server().revoked = true;
    w.until(6.0, "停止收音", |w| !w.mic().on);
    w.run(1.0);
    w
}
fn all() -> Vec<String> { texts(12).into_iter().chain(["最後一句".into()]).collect() }

#[test]
fn it_stops_at_once_keeps_the_words_and_asks_no_more() {
    let mut w = signed_out_while_talking();
    assert_eq!((w.page.phase, w.problem(), w.page.sending, w.page.dropped), (Phase::Idle, Some("revoked"), Sending::SignedOut, 0));
    assert_eq!(w.shown(), all(), "停下來的最後一句也要留");
    let left = 13 - w.stored().len();
    assert_eq!((w.desk.unsent(), w.page.waiting, w.disk().bytes.is_some()), (left, left, true));
    // 拿著沒用的憑證一直問沒有意義
    let (n, opens) = (w.server().asks.len(), w.mic().opens.len());
    w.run(1300.0);
    assert_eq!((w.server().asks.len(), w.mic().opens.len()), (n, opens));
    w.page_is_true();
}

#[test]
fn the_same_person_signs_in_again_and_the_words_go() {
    for reopened in [false, true] {
        let mut w = signed_out_while_talking();
        if reopened { w.crash(); w.run(2.0); assert!(w.desk.unsent() > 0, "重開就不見了"); }
        w.server().revoked = false;
        let opens = w.mic().opens.len();
        w.desk.signed_in(me());
        w.until(20.0, "送完", |w| w.desk.unsent() == 0);
        w.run(1.0);
        w.all_once(&all());
        // 那句「被登出」不再對；人沒有按，不自己收音
        assert_eq!((w.problem(), w.mic().opens.len(), w.disk().bytes.is_none()), (None, opens, true));
        w.desk.start(ROOM, None, Lang::ZhTw);
        w.run(2.0);
        assert_eq!(w.page.phase, Phase::Listening);
    }
}

#[test]
fn someone_else_signs_in_and_neither_sees_nor_sends_them() {
    let mut w = signed_out_while_talking();
    let (left, saved) = (w.desk.unsent(), w.stored().len());
    w.server().revoked = false;
    w.desk.signed_in(them());
    w.run(60.0);
    assert_eq!((w.page.lines.len(), w.page.others, w.desk.unsent(), w.stored().len(), w.problem()), (0, left, 0, saved, None));
}

#[test]
fn the_words_are_not_kept_for_more_than_seven_days() {
    let mut w = signed_out_while_talking();
    w.sleep(7.0 * 86_400.0);
    w.run(1.0);
    assert_eq!((w.desk.unsent(), w.disk().bytes.is_none()), (0, true));
}

#[test]
fn found_out_by_any_of_the_things_it_asks() {
    // 送字先知道
    let mut w = World::live();
    w.server().broken = vec![("look", ROOM.into(), 0.0)];
    w.server().revoked = true;
    for t in texts(3) { if w.mic().on { w.say(&t, 2.0); } }
    w.until(10.0, "停止收音", |w| !w.mic().on);
    w.run(0.5);
    assert_eq!((w.problem(), w.page.sending), (Some("revoked"), Sending::SignedOut));
    assert!(w.desk.unsent() > 0);

    // 正在收這一場，先問到的是留在電腦裡的別場
    let mut w = World::live();
    w.server().offline = true;
    w.say("別場的字", 2.0);
    w.desk.stop();
    w.run(1.0);
    { let mut s = w.server(); s.offline = false; s.broken = vec![("save", ROOM.into(), 0.0), ("look", ROOM.into(), 0.0)]; }
    w.desk.start(OTHER, None, Lang::ZhTw);
    w.run(2.0);
    assert!(w.mic().on);
    { let mut s = w.server(); s.broken = vec![("look", OTHER.into(), 0.0)]; s.revoked = true; }
    w.until(20.0, "停止收音", |w| !w.mic().on);
    w.run(0.5);
    assert_eq!((w.problem(), w.desk.unsent()), (Some("revoked"), 1));

    // 按開始才知道
    let mut w = World::new();
    w.server().revoked = true;
    w.desk.start(ROOM, None, Lang::ZhTw);
    w.run(2.0);
    assert_eq!((w.page.phase, w.problem(), w.mic().opens.len()), (Phase::Idle, Some("revoked"), 0));
}

#[test]
fn a_late_answer_to_the_old_credential_does_not_count() {
    let mut w = World::live();
    { let mut s = w.server(); s.revoked = true; s.slow = 3.0; }
    w.until(8.0, "用舊憑證問了", |w| w.count(|a| matches!(a, opensaid_live::Ask::Look { .. })) > 1);
    w.run(1.0);
    { let mut s = w.server(); s.revoked = false; s.slow = 0.0; }
    w.desk.signed_in(me());
    w.run(10.0);
    assert_eq!((w.page.phase, w.problem(), w.mic().on, w.page.sending), (Phase::Listening, None, true, Sending::Ok));
}
