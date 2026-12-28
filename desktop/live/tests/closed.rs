//! 收音中被結案。送字先被拒絕、或查詢先知道，結果都一樣：馬上停、沒存的字馬上刪。約定見 CONTRACT.md「收音中被結案或刪除」。
//! 只憑 candidate_closed 這個代碼不刪：馬上再查一次這一場，查到不能再記錄才刪；查不到就留著、照平常的間隔再查。
mod kit;
use kit::{OTHER, ROOM, World, me, span};
use opensaid_live::{Ask, Event, Lang, Phase, Refused, Sending, Speaker};

fn texts(n: usize) -> Vec<String> { (0..n).map(|i| format!("第 {i} 句")).collect() }
fn asks(w: &World, what: &str, id: &str) -> usize { w.count(|a| kit::about(a) == (what, id)) }
/// 負責人結案：面試同時結束；晚到的字是 candidate_closed，查詢是 ended 而且不能再記錄
fn close(w: &World, id: &str) { w.server().room(id).close(); }
/// 說了 12 句，有存好的，也有還沒送的
fn talking() -> World {
    let mut w = World::live();
    for t in texts(12) { w.say(&t, 2.0); }
    let kept = w.stored().len();
    assert!(kept > 0 && kept < 12, "要有存過的，也要有還沒送的");
    w
}
/// 結案剛好卡在 App 下一次送字（save）或下一次查詢（look）之前，所以是那一次先知道
fn closed_when(w: &mut World, what: &'static str) {
    w.server().close_at = Some((what, ROOM.into()));
    w.until(10.0, "結案", |w| w.server().close_at.is_none());
    assert!(w.stored().len() < 12, "要還有沒送的");
}

fn outcome(w: &World) -> (Phase, Option<String>, usize, bool, usize, usize, usize) {
    (w.page.phase, w.page.problem.clone(), w.page.waiting, w.mic().on, w.desk.unsent(), w.desk.ending(), w.disk().bytes.as_ref().map_or(0, Vec::len))
}

#[test]
fn whichever_is_told_first_the_end_is_the_same() {
    let mut ends = vec![];
    for what in ["save", "look"] {
        let mut w = talking();
        closed_when(&mut w, what);
        let kept = w.stored_texts();
        // 馬上：不等每 5 秒或每 10 分鐘的那一次
        w.until(1.0, "沒存的字刪掉", |w| w.desk.unsent() == 0 && !w.mic().on);
        w.run(0.5);
        assert_eq!((w.page.dropped, w.shown(), w.stored_texts()), (12 - kept.len(), kept.clone(), kept.clone()), "{what} 先回：沒存的要刪、存過的要留、說的句數要對");
        ends.push(outcome(&w));
        // 不再送、不再問，重開也沒有
        let n = w.server().asks.len();
        w.run(1300.0);
        assert_eq!(w.server().asks.len(), n, "{what} 先回：已經知道了還一直問");
        w.page_is_true();
        w.crash();
        w.run(5.0);
        assert!(w.page.lines.is_empty() && w.desk.unsent() == 0);
    }
    assert_eq!(ends[0], ends[1], "送字先回與查詢先回，最後不一樣");
    assert_eq!(ends[0], (Phase::Idle, Some("no_consent".into()), 0, false, 0, 0, 0));
}

#[test]
fn the_last_words_after_the_stop_are_not_kept_either() {
    for what in ["save", "look"] {
        let mut w = talking();
        let t = w.t();
        w.mic().last_words = vec![Event::Final { speaker: interview_audio::Speaker::Room, text: "關麥克風時才給的一句".into(), span: span(t, t + 0.5) }];
        closed_when(&mut w, what);
        let kept = w.stored_texts();
        w.run(3.0);
        assert_eq!((w.shown(), w.desk.unsent(), w.page.partial.as_str(), w.disk().bytes.is_none()), (kept, 0, "", true), "{what} 先回");
    }
}

#[test]
fn if_the_second_question_gets_no_answer_the_words_wait_for_one() {
    for signed_out in [false, true] {
        let mut w = talking();
        w.server().broken = vec![("look", ROOM.into(), 0.0)];
        closed_when(&mut w, "save");
        let kept = w.stored_texts();
        if signed_out { let mut s = w.server(); s.broken.clear(); s.signed_out = true; }
        let (saves, looks) = (asks(&w, "save", ROOM), asks(&w, "look", ROOM));
        w.run(40.0);
        assert_eq!((w.mic().on, w.page.dropped, w.shown(), w.desk.unsent()), (false, 0, texts(12), 12 - kept.len()), "沒問到就刪了，或還在收音");
        assert!(w.disk().bytes.is_some(), "要留在電腦裡，關掉 App 才接得上");
        assert_eq!(asks(&w, "save", ROOM), saves, "還沒問清楚就一直送");
        let n = asks(&w, "look", ROOM) - looks;
        if signed_out { assert_eq!((n, w.page.sending), (1, Sending::SignedOut)); } else { assert!((3..=8).contains(&n), "40 秒問了 {n} 次"); }
        { let mut s = w.server(); s.broken.clear(); s.signed_out = false; }
        if signed_out { w.desk.signed_in(me()); }
        w.until(16.0, "問到了就刪", |w| w.desk.unsent() == 0);
        w.run(0.5);
        assert_eq!((w.page.dropped, w.shown(), outcome(&w)), (12 - kept.len(), kept, (Phase::Idle, Some("no_consent".into()), 0, false, 0, 0, 0)));
    }
}

#[test]
fn the_code_alone_deletes_nothing() {
    // 說了一次 candidate_closed，再查卻還能記錄：字留著、接著送；人沒有按，不自己再收音
    let mut w = talking();
    w.server().once.push_back(Refused::Code("candidate_closed".into()));
    w.until(10.0, "停止收音", |w| w.server().once.is_empty() && !w.mic().on);
    let opens = w.mic().opens.len();
    w.run(60.0);
    assert_eq!((w.page.dropped, w.shown(), w.mic().opens.len()), (0, texts(12), opens));
    w.all_once(&texts(12));
}

#[test]
fn another_interviews_words_are_not_touched() {
    // 畫面上的這一場被結案，別場還有三句公司暫時不收
    let mut w = World::live();
    w.server().bad_text = Some("句".into());
    for t in texts(3) { w.say(&t, 2.0); }
    w.desk.stop();
    w.run(30.0);
    w.desk.start(OTHER, None, Lang::ZhTw);
    w.run(2.0);
    w.say("被結案的那一場說的話", 2.0);
    close(&w, OTHER);
    w.until(20.0, "刪掉", |w| w.page.dropped == 1);
    assert_eq!((w.page.lines.len(), w.desk.unsent()), (0, 3), "別場的字也刪了");
    w.server().bad_text = None;
    w.crash();
    w.run(30.0);
    w.all_once(&texts(3));

    // 反過來：留在電腦裡的那一場被結案，正在收的這一場照常
    let mut w = World::live();
    w.server().offline = true;
    for t in texts(3) { w.say(&t, 2.0); }
    w.desk.stop();
    w.run(1.0);
    close(&w, ROOM);
    // 固定的查詢先不通，所以是送字先知道
    { let mut s = w.server(); s.offline = false; s.broken = vec![("look", ROOM.into(), 0.0)]; }
    w.desk.start(OTHER, None, Lang::ZhTw);
    w.run(2.0);
    w.say("正在收的這一場", 2.0);
    w.run(20.0);
    assert_eq!(w.desk.unsent(), 3, "還沒問到就刪了");
    w.server().broken.clear();
    w.until(16.0, "刪掉", |w| w.desk.unsent() == 0);
    assert_eq!((w.page.phase, w.problem(), w.page.dropped, w.mic().on, w.shown()), (Phase::Listening, None, 0, true, vec!["正在收的這一場".to_string()]), "別場結案，影響到正在收的這一場");
    w.run(1.0);
    assert!(w.disk().bytes.is_none());
}

#[test]
fn closing_the_app_after_sending_changes_nothing() {
    // 送出之後、還沒收到回覆就關掉；或收到了、還沒問到第二次就關掉
    for answered in [false, true] {
        let mut w = talking();
        if answered { w.server().broken = vec![("look", ROOM.into(), 0.0)]; } else { w.server().slow = 5.0; }
        closed_when(&mut w, "save");
        w.run(if answered { 3.0 } else { 0.5 });
        assert!(w.desk.unsent() > 0 && w.disk().bytes.is_some());
        { let mut s = w.server(); s.slow = 0.0; s.broken.clear(); }
        w.crash();
        w.until(5.0, "重開之後刪掉", |w| w.desk.unsent() == 0);
        w.run(1.0);
        assert!(w.disk().bytes.is_none() && !w.mic().on);
        w.crash();
        assert_eq!((w.page.lines.len(), w.desk.unsent()), (0, 0));
    }
}

#[test]
fn an_ending_that_waits_is_still_sent_and_a_changed_speaker_is_given_up() {
    // 按了結束、還有字沒送完時被結案：字刪掉，結束照送（公司回成功），不會一直卡著
    let mut w = talking();
    w.server().offline = true;
    w.desk.end();
    w.run(2.0);
    close(&w, ROOM);
    w.server().offline = false;
    w.until(20.0, "結束送完", |w| w.desk.ending() == 0);
    w.run(1.0);
    assert_eq!((w.page.phase, w.desk.unsent(), w.disk().bytes.is_none()), (Phase::Ended, 0, true));
    assert_eq!(asks(&w, "end", ROOM), 1);

    // 字都存好了，只剩改說話者：改不了就算了，存好的字還看得到，不能一直標「還沒存」
    let mut w = World::live();
    for t in texts(3) { w.say(&t, 2.0); }
    w.desk.stop();
    w.run(30.0);
    w.all_once(&texts(3));
    close(&w, ROOM);
    let id = w.id("第 1 句");
    w.desk.fix(&id, Speaker::Candidate);
    w.run(3.0);
    assert_eq!((w.page.waiting, w.page.dropped, w.shown(), w.disk().bytes.is_none()), (0, 0, texts(3), true));
    assert!(w.count(|a| matches!(a, Ask::Speaker { .. })) == 1);
}
