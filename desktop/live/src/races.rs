//! 兩件事同時發生：結案、被登出、斷線、關掉 App。補 tests/closed.rs 與 tests/revoked.rs 沒有的
#[path = "../tests/kit/mod.rs"]
mod kit;
use crate::keep::FileKeep;
use crate::{Ask, Keep, Lang, Phase, Refused, Sending, Speaker};
use kit::{OTHER, ROOM, World, about, me, them};

fn talking(n: usize) -> World {
    let mut w = World::live();
    for i in 0..n { w.say(&format!("第 {i} 句"), 2.0); }
    w
}
fn looks(w: &World, id: &str) -> usize { w.count(|a| about(a) == ("look", id)) }
/// 別場留了一句，正在收這一場
fn with_another() -> World {
    let mut w = World::live();
    w.server().offline = true;
    w.say("別場的字", 2.0);
    w.desk.stop();
    w.run(1.0);
    { let mut s = w.server(); s.offline = false; s.broken = vec![("save", ROOM.into(), 0.0)]; }
    w.desk.start(OTHER, None, Lang::ZhTw);
    w.run(20.0);
    assert!(w.mic().on && w.desk.unsent() == 1);
    w
}

#[test]
fn closed_and_signed_out_at_once_keeps_the_words_until_someone_can_ask() {
    for (reopened, other_first) in [(false, false), (true, false), (false, true)] {
        let mut w = with_another();
        w.say("結案的那一場", 2.0);
        w.server().close_at = Some(("save", OTHER.into()));
        w.until(15.0, "結案", |w| w.server().close_at.is_none());
        w.server().revoked = true;
        w.run(20.0);
        assert_eq!((w.mic().on, w.desk.unsent(), w.page.dropped, w.page.sending, w.problem()), (false, 2, 0, Sending::SignedOut, Some("revoked")));
        if reopened { w.crash(); }
        { let mut s = w.server(); s.revoked = false; s.broken.clear(); }
        if other_first {
            w.desk.signed_in(them());
            w.run(30.0);
            assert_eq!((w.desk.unsent(), w.page.others), (0, 2), "換了人就去查或刪前一個人的");
        }
        w.desk.signed_in(me());
        w.until(20.0, "該刪的刪、該送的送", |w| w.desk.unsent() == 0);
        w.run(1.0);
        w.all_once(&["別場的字".into()]);
        assert!(w.server().rooms[OTHER].lines.is_empty() && w.disk().bytes.is_none());
    }
}

#[test]
fn a_question_about_another_interview_does_not_hold_up_this_one() {
    let mut w = with_another();
    // 別場的固定查詢 10 秒後才會說不行
    w.server().broken.push(("look", ROOM.into(), 10.0));
    let n = looks(&w, ROOM);
    w.until(601.0, "固定的查詢", |w| looks(w, ROOM) > n);
    w.say("這一場的", 0.5);
    w.server().once.push_back(Refused::Code("candidate_closed".into()));
    w.server().room(OTHER).close();
    // 拿到代碼的可能是查詢或送字，都一樣
    w.until(12.0, "停止", |w| !w.mic().on);
    w.until(1.0, "馬上問到", |w| w.desk.unsent() == 1);
    assert_eq!(w.problem(), Some("no_consent"));
}

#[test]
fn closed_and_then_not_there_is_asked_twice() {
    let mut w = talking(3);
    w.server().rooms.remove(ROOM);
    w.server().once.push_back(Refused::Code("candidate_closed".into()));
    let n = looks(&w, ROOM);
    w.until(20.0, "刪掉", |w| w.desk.unsent() == 0);
    w.run(1.0);
    assert_eq!((w.problem(), w.page.dropped, w.mic().on, w.disk().bytes.is_none()), (Some("not_found"), 3, false, true));
    let after = w.server().asks.iter().rev().take(2).map(|a| about(&a.1).0).collect::<Vec<_>>();
    assert!(looks(&w, ROOM) - n >= 2 && after == ["look", "look"], "只聽一次就刪了");
}

#[test]
fn both_answers_on_their_way_end_the_same() {
    let mut w = talking(12);
    w.server().slow = 3.0;
    w.server().room(ROOM).close();
    w.until(20.0, "刪掉", |w| w.desk.unsent() == 0);
    w.run(10.0);
    assert_eq!((w.page.phase, w.problem(), w.mic().on, w.page.dropped + w.stored().len()), (Phase::Idle, Some("no_consent"), false, 12));
    let n = w.server().asks.len();
    w.run(1300.0);
    assert_eq!(w.server().asks.len(), n, "晚到的那一個又開始問");
}

#[test]
fn a_correction_refused_once_is_sent_again() {
    let mut w = talking(2);
    w.desk.stop();
    w.run(20.0);
    let id = w.id("第 1 句");
    w.server().once.push_back(Refused::Code("candidate_closed".into()));
    w.desk.fix(&id, Speaker::Candidate);
    w.until(10.0, "改好", |w| w.server().rooms[ROOM].fixes == 1);
    w.run(1.0);
    assert_eq!((w.page.waiting, w.page.dropped), (0, 0));
}

#[test]
fn closed_but_still_open_says_so_until_someone_starts_again() {
    let mut w = talking(12);
    w.server().once.push_back(Refused::Code("candidate_closed".into()));
    w.until(10.0, "停止", |w| !w.mic().on);
    let opens = w.mic().opens.len();
    w.until(3.0, "問到還能記錄", |w| w.problem() != Some("candidate_closed"));
    w.run(60.0);
    assert_eq!((w.problem(), w.page.phase, w.mic().opens.len(), w.page.dropped, w.desk.unsent()), (Some("still_open"), Phase::Idle, opens, 0, 0));
    w.desk.start(ROOM, None, Lang::ZhTw);
    w.run(5.0);
    assert_eq!((w.problem(), w.mic().on), (None, true));
}

#[test]
fn still_open_does_not_hide_something_worse() {
    for worse in ["revoked", "no_consent"] {
        let mut w = talking(12);
        w.server().once.push_back(Refused::Code("candidate_closed".into()));
        w.until(10.0, "停止", |w| !w.mic().on);
        { let mut s = w.server(); if worse == "revoked" { s.revoked = true; } else { s.room(ROOM).close(); } }
        w.run(20.0);
        assert_eq!((w.problem(), w.mic().on), (Some(worse), false));
    }
    // 被登出的先到，結案的晚到
    let mut w = talking(12);
    { let mut s = w.server(); s.slow = 8.0; s.once.push_back(Refused::Code("candidate_closed".into())); }
    w.until(10.0, "問了", |w| w.server().once.is_empty());
    { let mut s = w.server(); s.slow = 0.0; s.revoked = true; }
    w.until(6.0, "先知道被登出", |w| w.problem() == Some("revoked"));
    w.run(20.0);
    assert_eq!((w.problem(), w.page.dropped), (Some("revoked"), 0));
    // 還能記錄的回覆在路上時按了開始：不能蓋到新的這一次
    let mut w = talking(12);
    w.server().once.push_back(Refused::Code("candidate_closed".into()));
    w.server().slow = 2.0;
    w.until(20.0, "停好", |w| w.page.phase == Phase::Idle);
    assert_eq!(w.problem(), Some("candidate_closed"), "要在問到之前按");
    w.desk.start(ROOM, None, Lang::ZhTw);
    w.run(20.0);
    assert_eq!((w.problem(), w.mic().on), (None, true));
}

#[test]
fn still_open_with_an_expired_credential_says_both() {
    // 查到還能記錄，接著送的時候才過期；或再查時就過期，登入後才查到
    for expired_first in [false, true] {
        let mut w = talking(12);
        w.server().once.push_back(Refused::Code("candidate_closed".into()));
        if expired_first { w.server().once.push_back(Refused::SignedOut); }
        w.until(10.0, "停止", |w| !w.mic().on);
        if expired_first {
            w.run(20.0);
            assert_eq!((w.problem(), w.page.sending), (Some("candidate_closed"), Sending::SignedOut));
            w.desk.signed_in(me());
            w.run(20.0);
            assert_eq!((w.problem(), w.page.sending), (Some("still_open"), Sending::Ok));
        } else {
            w.until(3.0, "問到還能記錄", |w| w.problem() == Some("still_open"));
            w.server().signed_out = true;
            let id = w.id("第 1 句");
            w.desk.fix(&id, Speaker::Candidate);
            w.run(20.0);
            assert_eq!((w.problem(), w.page.sending), (Some("still_open"), Sending::SignedOut));
        }
        assert_eq!((w.page.revoked, w.mic().on, w.page.dropped), (false, false, 0));
    }
}

#[test]
fn being_signed_out_is_known_until_signing_in_whatever_the_problem_says() {
    // 被登出後按結束：problem 清掉了，還是要說得出是被登出，不是過期
    let mut w = talking(3);
    w.server().revoked = true;
    w.until(6.0, "停止", |w| !w.mic().on);
    w.run(1.0);
    assert_eq!((w.problem(), w.page.revoked), (Some("revoked"), true));
    w.desk.end();
    w.run(20.0);
    assert_eq!((w.problem(), w.page.revoked, w.page.sending), (None, true, Sending::SignedOut));
    w.server().revoked = false;
    w.desk.signed_in(me());
    w.run(5.0);
    assert_eq!((w.page.revoked, w.page.sending), (false, Sending::Ok));

    // 這一場先結案，送別場的字才知道被登出
    let mut w = with_another();
    w.server().room(OTHER).close();
    w.until(10.0, "結案", |w| w.problem() == Some("no_consent"));
    assert!(!w.page.revoked);
    { let mut s = w.server(); s.broken.clear(); s.revoked = true; }
    w.until(120.0, "知道被登出", |w| w.page.sending == Sending::SignedOut);
    assert_eq!((w.problem(), w.page.revoked), (Some("no_consent"), true));
    w.server().revoked = false;
    w.desk.signed_in(me());
    w.run(5.0);
    assert!(!w.page.revoked);
}

#[test]
fn starting_with_the_new_credential_is_not_stopped_by_the_old_one() {
    for revoked in [true, false] {
        let mut w = World::new();
        { let mut s = w.server(); (s.revoked, s.signed_out, s.slow) = (revoked, !revoked, 3.0); }
        w.desk.start(ROOM, None, Lang::ZhTw);
        w.run(1.0);
        { let mut s = w.server(); (s.revoked, s.signed_out, s.slow) = (false, false, 0.0); }
        w.desk.signed_in(me());
        w.run(5.0);
        assert_eq!((w.page.phase, w.problem()), (Phase::Listening, None));
    }
}

#[test]
fn a_revoked_credential_is_not_used_to_start_and_signing_out_oneself_is_not_being_signed_out() {
    let mut w = talking(1);
    w.server().revoked = true;
    w.until(6.0, "停止", |w| !w.mic().on);
    w.run(1.0);
    let n = w.server().asks.len();
    w.desk.start(ROOM, None, Lang::ZhTw);
    w.run(5.0);
    assert_eq!((w.server().asks.len(), w.problem()), (n, Some("revoked")));

    let mut w = World::live();
    { let mut s = w.server(); s.revoked = true; s.slow = 3.0; }
    let n = w.server().asks.len();
    w.until(6.0, "在路上", |w| w.server().asks.len() > n);
    w.desk.forget();
    w.run(5.0);
    assert_eq!(w.problem(), None);
    assert!(w.count(|a| matches!(a, Ask::Save { .. })) == 0);
}

#[test]
fn a_file_half_written_when_the_app_closed_does_not_stay() {
    let dir = std::env::temp_dir().join(format!("opensaid-half-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let (path, half) = (dir.join("unsent"), dir.join("unsent.new"));
    FileKeep::new(&path, [7; 32]).save(b"kept").unwrap();
    std::fs::write(&half, b"half").unwrap();
    assert_eq!(FileKeep::new(&path, [7; 32]).load().unwrap(), b"kept");
    assert!(!half.exists());
    FileKeep::new(&path, [7; 32]).clear();
    std::fs::remove_dir(&dir).unwrap();
}
