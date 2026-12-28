//! 登入的人或公司還沒同意說明與條款、或文字還沒準備好（`agree_first`、`agree_admin`、`legal_missing`）：是「晚一點」，不是「不收了」。
//! 不開麥克風，字與待送的結束都留著，隔一陣子再試，同意之後不用重開 App 就送得出去。約定見 CONTRACT.md「使用者的說明與條款」的「App」。
mod kit;
use kit::{OTHER, ROOM, World};
use opensaid_live::{Ask, Lang, Phase, Refused, Speaker};

const LATER: [&str; 3] = ["agree_first", "agree_admin", "legal_missing"];
const DAY: f64 = 86_400.0;
fn gate(w: &World, code: Option<&str>) { w.server().gate = code.map(Into::into); }
fn asks(w: &World) -> usize { w.server().asks.len() }
/// 收音中說了一句，還沒送出去就被擋
fn blocked(code: &str) -> World {
    let mut w = World::live();
    w.say("還沒送的一句", 2.0);
    gate(&w, Some(code));
    w.until(20.0, "停止收音", |w| !w.mic().on && w.page.phase == Phase::Idle);
    w
}

/// 接下來這麼久，畫面一直是停好的樣子：不能又說正在收尾，也不能自己收音
fn stays_stopped(w: &mut World, secs: f64, what: &str) {
    let end = w.now() + secs;
    while w.now() < end {
        w.step();
        assert_eq!((w.page.phase, w.mic().on), (Phase::Idle, false), "{what}：收音早就停了");
    }
}

#[test]
fn starting_does_not_open_the_microphone_and_works_after_agreeing() {
    for code in LATER {
        let mut w = World::new();
        gate(&w, Some(code));
        w.desk.start(ROOM, None, Lang::ZhTw);
        w.run(3.0);
        assert_eq!((w.page.phase, w.problem(), w.mic().opens.len()), (Phase::Idle, Some(code), 0));
        // 沒有字要送，就不用一直問
        let n = asks(&w);
        w.run(300.0);
        assert_eq!((asks(&w), w.mic().opens.len()), (n, 0), "{code}：不能自己再開始");
        gate(&w, None);
        w.desk.start(ROOM, None, Lang::ZhTw);
        w.until(5.0, "開始收音", |w| w.page.phase == Phase::Listening);
        assert_eq!(w.problem(), None);
    }
}

#[test]
fn words_wait_and_go_by_themselves_after_agreeing() {
    for code in LATER {
        let mut w = blocked(code);
        assert_eq!((w.problem(), w.desk.unsent(), w.page.waiting, w.page.dropped), (Some(code), 1, 1, 0));
        // 一直沒同意：不放棄、不猛問、不自己收音，檔案裡也有
        w.run(60.0);
        let n = asks(&w);
        w.run(600.0);
        let more = asks(&w) - n;
        assert!((5..=60).contains(&more), "{code}：10 分鐘問了 {more} 次");
        assert_eq!((w.problem(), w.desk.unsent(), w.mic().opens.len(), w.disk().bytes.is_some()), (Some(code), 1, 1, true));
        gate(&w, None);
        w.until(60.0, "同意之後送出去", |w| w.desk.unsent() == 0);
        w.run(1.0);
        w.all_once(&["還沒送的一句".into()]);
        assert_eq!((w.problem(), w.mic().opens.len(), w.disk().bytes.is_none()), (None, 1, true), "{code}：那句話不再對；人沒按不能自己收音");
        w.page_is_true();
    }
}

#[test]
fn the_end_waits_too() {
    for code in LATER {
        // 按結束時才被擋
        let mut w = World::live();
        w.say("最後一句", 2.0);
        gate(&w, Some(code));
        w.desk.end();
        w.run(120.0);
        assert_eq!((w.desk.ending(), w.desk.unsent(), w.problem()), (1, 1, Some(code)), "{code}：結束與最後一句都要留著");
        stays_stopped(&mut w, 600.0, code);
        w.crash();
        w.run(60.0);
        stays_stopped(&mut w, 600.0, "重開之後");
        assert_eq!((w.desk.ending(), w.desk.unsent(), w.page.waiting, w.problem()), (1, 1, 1, Some(code)));
        gate(&w, None);
        w.until(60.0, "存好並結束", |w| w.page.phase == Phase::Ended);
        w.all_once(&["最後一句".into()]);
        assert_eq!((w.server().room(ROOM).ended, w.desk.ending(), w.problem()), (1, 0, None));

        // 字都存好了，只有結束被擋
        let mut w = World::live();
        w.say("存好的一句", 2.0);
        w.until(20.0, "存好", |w| w.desk.unsent() == 0);
        w.server().shut = true;
        w.desk.end();
        w.run(5.0);
        w.server().shut = false;
        gate(&w, Some(code));
        w.run(120.0);
        assert_eq!((w.desk.ending(), w.server().room(ROOM).ended), (1, 0), "{code}：待送的結束不見了");
        stays_stopped(&mut w, 600.0, code);
        assert_eq!((w.desk.ending(), w.problem()), (1, Some(code)));
        gate(&w, None);
        w.until(60.0, "結束", |w| w.page.phase == Phase::Ended);
        assert_eq!(w.server().room(ROOM).ended, 1);
    }
}

/// 結束還在等的時候又按開始：不能開麥克風，也不能把結束或字弄丟。剛同意就按也一樣，不會收到一半被結束
#[test]
fn starting_again_while_the_end_waits_is_refused() {
    for code in LATER {
        for agreed_first in [false, true] {
            let mut w = World::live();
            w.say("最後一句", 2.0);
            gate(&w, Some(code));
            w.desk.end();
            w.run(60.0);
            if agreed_first { gate(&w, None); }
            w.desk.start(ROOM, None, Lang::ZhTw);
            if !agreed_first {
                w.run(5.0);
                stays_stopped(&mut w, 60.0, code);
                assert_eq!((w.desk.ending(), w.desk.unsent(), w.problem()), (1, 1, Some(code)));
                gate(&w, None);
            }
            w.until(60.0, "存好並結束", |w| w.page.phase == Phase::Ended);
            w.all_once(&["最後一句".into()]);
            assert_eq!((w.server().room(ROOM).ended, w.mic().opens.len(), w.desk.ending()), (1, 1, 0), "{code}：麥克風不能再開");
        }
    }
}

#[test]
fn a_changed_speaker_waits_too() {
    for code in LATER {
        let mut w = World::live();
        w.say("說話的人標錯了", 2.0);
        w.until(20.0, "存好", |w| w.desk.unsent() == 0);
        w.desk.stop();
        w.run(1.0);
        gate(&w, Some(code));
        let id = w.id("說話的人標錯了");
        w.desk.fix(&id, Speaker::Candidate);
        w.run(60.0);
        assert_eq!((w.desk.unsent(), w.problem()), (1, Some(code)));
        gate(&w, None);
        w.until(60.0, "更正送出去", |w| w.desk.unsent() == 0);
        assert_eq!(w.stored_by(), [("說話的人標錯了".to_string(), Speaker::Candidate)]);
    }
}

#[test]
fn kept_over_a_restart_and_starting_again_sends_the_old_words() {
    let mut w = blocked("agree_first");
    w.crash();
    w.run(60.0);
    assert_eq!((w.desk.unsent(), w.mic().opens.len()), (1, 1));
    gate(&w, None);
    w.desk.start(ROOM, None, Lang::ZhTw);
    w.until(60.0, "接著收音，舊的也送出去", |w| w.page.phase == Phase::Listening && w.desk.unsent() == 0);
    w.all_once(&["還沒送的一句".into()]);
}

#[test]
fn seven_days_still_counts() {
    let mut w = blocked("agree_first");
    w.sleep(7.0 * DAY);
    w.run(1.0);
    assert_eq!((w.desk.unsent(), w.page.expired, w.disk().bytes.is_none()), (0, 1, true));
}

/// 這三個代碼說的是登入的人，不是這一場：不能當成「再查一次」的答案
#[test]
fn it_is_not_an_answer_about_the_interview() {
    for first in ["not_found", "candidate_closed"] {
        // 其實還在：同意之後，字送得出去
        let mut w = World::live();
        w.say("不能不見的一句", 2.0);
        w.desk.end();
        w.server().once = [Refused::Code(first.into())].into();
        gate(&w, Some("agree_first"));
        w.run(120.0);
        assert_eq!((w.desk.unsent(), w.desk.ending()), (1, 1), "{first}：沒問到就不能刪，也不能丟掉結束");
        gate(&w, None);
        w.until(90.0, "存好並結束", |w| w.desk.unsent() == 0 && w.desk.ending() == 0);
        w.all_once(&["不能不見的一句".into()]);
        assert_eq!(w.server().room(ROOM).ended, 1);
    }
}

/// 還沒同意時，應徵者撤回、結案、刪除或不再指派：伺服器先說這些，留在電腦上的字馬上刪，不等同意
#[test]
fn words_that_can_never_be_saved_do_not_wait_for_agreeing() {
    type Change = fn(&World);
    let over: [(&str, Change); 3] = [("no_consent", |w| w.server().room(ROOM).no_consent = true), ("no_consent", |w| w.server().room(ROOM).close()), ("not_found", |w| { w.server().rooms.remove(ROOM); })];
    for code in LATER {
        for (n, (said, change)) in over.iter().enumerate() {
            for end in [false, true] {
                let mut w = blocked(code);
                if end { w.desk.end(); w.run(30.0); }
                change(&w);
                w.until(60.0, "刪掉沒存的", |w| w.desk.unsent() == 0);
                w.run(5.0);
                assert_eq!((w.problem(), w.page.dropped, w.page.waiting, w.shown().len()), (Some(*said), 1, 0, 0), "{code}，第 {n} 種");
                stays_stopped(&mut w, 60.0, said);
                assert!(!w.disk().bytes.as_ref().is_some_and(|b| String::from_utf8_lossy(b).contains("還沒送的一句")), "檔案裡還有");
            }
        }
        // 只撤回線上會議：線上收的刪掉
        let mut w = World::call();
        w.side_says(interview_audio::Speaker::Theirs, "線上收的一句", 2.0);
        gate(&w, Some(code));
        w.until(20.0, "停止收音", |w| !w.mic().on && w.page.phase == Phase::Idle);
        assert_eq!(w.desk.unsent(), 1);
        w.server().room(ROOM).no_call = true;
        w.until(60.0, "刪掉線上收的", |w| w.desk.unsent() == 0);
        assert_eq!((w.problem(), w.page.dropped, w.stored().len()), (Some("no_call_consent"), 1, 0));
    }
}

#[test]
fn withdrawing_and_being_signed_out_still_win() {
    // 等的時候應徵者撤回了：同意之後不能送出去
    let mut w = blocked("agree_first");
    w.server().room(ROOM).no_consent = true;
    gate(&w, None);
    w.until(60.0, "刪掉沒存的", |w| w.desk.unsent() == 0);
    assert_eq!((w.problem(), w.stored().len()), (Some("no_consent"), 0));

    let mut w = blocked("agree_first");
    w.server().revoked = true;
    w.until(60.0, "知道被登出了", |w| w.page.revoked);
    assert_eq!((w.problem(), w.desk.unsent()), (Some("revoked"), 1));
}

#[test]
fn words_of_another_interview_do_not_change_what_this_one_says() {
    let mut w = World::live();
    w.server().offline = true;
    w.say("上一場的字", 2.0);
    w.desk.stop();
    w.run(1.0);
    w.server().offline = false;
    gate(&w, Some("agree_admin"));
    w.desk.start(OTHER, None, Lang::ZhTw);
    w.run(60.0);
    assert_eq!((w.page.interview.as_deref(), w.problem(), w.desk.unsent()), (Some(OTHER), Some("agree_admin"), 1));
    gate(&w, None);
    w.until(60.0, "上一場的也送出去", |w| w.desk.unsent() == 0);
    w.all_once(&["上一場的字".into()]);
    assert_eq!(w.count(|a| matches!(a, Ask::Start { interview, .. } if interview == OTHER)), 0, "沒按就不能開始");
}

/// 其他代碼照舊：停下來、不再送，結束也不送
#[test]
fn any_other_code_still_means_no() {
    let mut w = World::live();
    w.say("公司不收的一句", 2.0);
    gate(&w, Some("something_new"));
    w.desk.end();
    w.run(60.0);
    let n = asks(&w);
    w.run(300.0);
    assert_eq!((w.problem(), w.desk.ending(), asks(&w), w.shown()), (Some("something_new"), 0, n, vec!["公司不收的一句".to_string()]));
}
