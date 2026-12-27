//! 留在這台電腦的字：是誰的、還能不能留、存不存得了。約定見 CONTRACT.md「桌面 App：面對面面試」的「離線佇列與接續」。
mod kit;
use kit::{OTHER, ROOM, World, elsewhere, me, them};
use opensaid_live::{Ask, Lang, Phase, Refused, Sending, Speaker};

const DAY: f64 = 86_400.0;
fn texts(n: usize) -> Vec<String> { (0..n).map(|i| format!("第 {i} 句")).collect() }
/// 離線說了 n 句，已經停止收音，都還在電腦裡
fn left(n: usize) -> World {
    let mut w = World::live();
    w.server().offline = true;
    for t in texts(n) { w.say(&t, 2.0); }
    w.desk.stop();
    w.run(1.0);
    assert_eq!((w.desk.unsent(), w.mic().on), (n, false));
    w
}
fn about(w: &World, id: &str) -> usize {
    w.count(|a| kit::about(a).1 == id)
}
/// 舊版 App 留下的檔案：沒有寫是誰的
fn old_file() -> Vec<u8> {
    format!(r#"[[{{"interview":"{ROOM}","line":{{"client_id":"33333333-3333-4333-8333-333333333333","speaker":"candidate","text":"舊版留下的一句","start_ms":0,"end_ms":900}},"saved":false,"patch":false}}],["{ROOM}"]]"#).into()
}

// ───── 是誰的

#[test]
fn what_someone_else_said_is_kept_but_never_sent_or_shown() {
    for next in [them(), elsewhere()] {
        let mut w = left(3);
        w.desk.end();
        w.server().offline = false;
        let before = about(&w, ROOM);
        w.desk.signed_in(next.clone());
        w.run(1300.0);
        assert_eq!((w.page.others, w.page.others_ending), (3, 1), "{next:?}");
        assert_eq!((w.page.interview.clone(), w.page.lines.len(), w.page.waiting, w.page.phase, w.desk.unsent(), w.desk.ending()), (None, 0, 0, Phase::Idle, 0, 0), "看得到別人的東西");
        assert!(!serde_json::to_string(&w.desk.state()).unwrap().contains("句"), "狀態裡有內容");
        // 自己的照樣收、照樣送
        w.desk.start(OTHER, None, Lang::ZhTw);
        w.run(1.0);
        w.say("下一個人的話", 2.0);
        w.desk.end();
        w.run(30.0);
        let other: Vec<String> = w.server().rooms[OTHER].lines.iter().map(|l| l.text.clone()).collect();
        assert_eq!((other, w.page.phase), (vec!["下一個人的話".to_string()], Phase::Ended));
        // 重開也一樣
        w.reopen(Some(next));
        w.run(60.0);
        assert_eq!((w.page.others, w.page.others_ending, about(&w, ROOM), w.stored().len()), (3, 1, before, 0), "用別人的身分送了或查了");
        // 原本的人回來：接著送、接著結束
        w.desk.signed_in(me());
        w.run(60.0);
        w.all_once(&texts(3));
        let ended = w.server().rooms[ROOM].ended;
        assert_eq!((ended, w.page.others, w.page.others_ending, w.disk().bytes.is_none()), (1, 0, 0, true));
        w.page_is_true();
    }
}

#[test]
fn a_file_that_does_not_say_whose_it_is_counts_as_someone_elses() {
    let mut w = World::new();
    w.disk().bytes = Some(old_file());
    w.reopen(Some(me()));
    w.run(60.0);
    assert_eq!((w.page.others, w.page.others_ending, w.page.lines.len(), w.page.interview.clone(), w.desk.unsent()), (1, 1, 0, None, 0));
    assert_eq!(w.server().asks.len(), 0, "不知道是誰的就拿去送");
    w.reopen(Some(me()));
    w.run(1.0);
    assert_eq!(w.page.others, 1, "重開一次就變成自己的");
    w.desk.discard();
    w.run(1.0);
    assert_eq!((w.page.others, w.page.others_ending, w.disk().bytes.is_none()), (0, 0, true));
}

#[test]
fn before_anyone_is_known_nothing_is_sent_shown_or_recorded() {
    let mut w = left(2);
    w.server().offline = false;
    w.reopen(None);
    let asks = w.server().asks.len();
    w.run(1300.0);
    w.desk.start(ROOM, None, Lang::ZhTw);
    w.run(5.0);
    assert_eq!((w.server().asks.len(), w.mic().opens.len()), (asks, 1), "還不知道是誰就去連線或開麥克風");
    assert_eq!((w.problem(), w.page.lines.len(), w.page.others, w.disk().bytes.is_some()), (Some("signed_out"), 0, 2, true));
    w.desk.signed_in(me());
    w.run(30.0);
    w.all_once(&texts(2));
    assert_eq!(w.page.others, 0);
}

#[test]
fn discarding_deletes_only_what_belongs_to_others() {
    let mut w = left(3);
    w.desk.signed_in(them());
    w.desk.start(OTHER, None, Lang::ZhTw);
    w.server().offline = false;
    w.run(1.0);
    w.server().offline = true;
    w.say("自己還沒送的", 2.0);
    w.desk.stop();
    w.run(1.0);
    assert_eq!((w.page.others, w.desk.unsent()), (3, 1));
    w.desk.discard();
    w.run(1.0);
    assert_eq!((w.page.others, w.desk.unsent(), w.shown()), (0, 1, vec!["自己還沒送的".to_string()]));
    w.reopen(Some(me()));
    w.run(1.0);
    assert_eq!((w.page.others, w.desk.unsent(), w.page.lines.len()), (1, 0, 0), "捨棄之後檔案裡還有");
}

#[test]
fn someone_else_signing_in_stops_the_microphone_and_the_last_words_stay_with_the_first() {
    let mut w = World::live();
    w.server().signed_out = true;
    w.say("第 0 句", 2.0);
    w.mic().last_words = vec![opensaid_live::Event::Final { speaker: interview_audio::Speaker::Room, text: "第 1 句".into(), span: kit::span(2.5, 3.5) }];
    w.run(1.0);
    w.server().signed_out = false;
    w.desk.signed_in(them());
    w.run(60.0);
    assert!(!w.mic().on, "換了人還在收音");
    assert_eq!((w.page.others, w.page.lines.len(), w.page.interview.clone(), w.stored().len(), w.desk.unsent()), (2, 0, None, 0, 0));
    w.desk.signed_in(me());
    w.run(60.0);
    w.all_once(&texts(2));
    // 同一個人重新登入，收音不能停
    let mut w = World::live();
    w.desk.signed_in(me());
    w.run(5.0);
    assert!(w.mic().on);
    w.desk.signed_in(them());
    w.run(2.0);
    w.desk.start(OTHER, None, Lang::ZhTw);
    w.run(2.0);
    assert_eq!((w.page.phase, w.problem()), (Phase::Listening, None), "換了人之後要收得了自己的");
}

#[test]
fn an_answer_to_the_last_person_does_not_count_for_the_next() {
    // 送到一半換人：晚到的回覆不能算到別人頭上，也不能漏
    let mut w = left(3);
    { let mut s = w.server(); s.offline = false; s.slow = 3.0; }
    w.until(30.0, "送出去", |w| w.server().saving == 1);
    w.desk.signed_in(them());
    w.run(30.0);
    assert!(w.page.lines.is_empty() && w.online());
    w.server().slow = 0.0;
    w.desk.signed_in(me());
    w.run(60.0);
    w.all_once(&texts(3));
    assert_eq!((w.page.others, w.desk.unsent(), w.disk().bytes.is_none()), (0, 0, true));
}

#[test]
fn an_ending_with_no_words_left_belongs_to_someone_too() {
    let mut w = left(0);
    w.desk.end();
    w.desk.signed_in(them());
    w.server().offline = false;
    w.run(60.0);
    assert_eq!((w.page.others, w.page.others_ending, about(&w, ROOM)), (0, 1, w.count(|_| true)));
    assert_eq!(w.server().rooms[ROOM].ended, 0);
    w.desk.signed_in(me());
    w.run(60.0);
    let ended = w.server().rooms[ROOM].ended;
    assert_eq!((ended, w.page.others_ending, w.disk().bytes.is_none()), (1, 0, true));
}

#[test]
fn a_late_refusal_to_the_last_person_does_not_stop_the_next() {
    let mut w = left(1);
    { let mut s = w.server(); s.offline = false; s.signed_out = true; s.slow = 5.0; }
    w.until(30.0, "送出去", |w| w.server().saving == 1);
    { let mut s = w.server(); s.signed_out = false; s.slow = 0.0; }
    w.desk.signed_in(them());
    w.desk.start(OTHER, None, Lang::ZhTw);
    w.run(8.0);
    assert_eq!((w.page.sending, w.page.phase), (Sending::Ok, Phase::Listening), "前一個人的 401 算到下一個人頭上");
}

// ───── 還能不能留

/// 公司已經不收的一場：字還留著
fn refused(n: usize) -> World {
    let mut w = left(n);
    { let mut s = w.server(); s.offline = false; s.refuse = Some("candidate_closed".into()); }
    w.run(60.0);
    w.server().refuse = None;
    assert_eq!((w.problem(), w.desk.unsent()), (Some("candidate_closed"), n));
    w
}

#[test]
fn whatever_is_left_is_asked_about_at_the_start_and_every_ten_minutes() {
    for gone in [true, false] {
        for restart in [true, false] {
            let mut w = refused(3);
            w.desk.start(OTHER, None, Lang::ZhTw);
            w.run(2.0);
            { let mut s = w.server(); if gone { s.rooms.remove(ROOM); } else { s.room(ROOM).no_consent = true; } }
            let (looks, from) = (|w: &World| w.count(|a| matches!(a, Ask::Look { interview, .. } if interview == ROOM)), w.now());
            let before = looks(&w);
            if restart { w.crash(); }
            w.until(if restart { 10.0 } else { 610.0 }, "刪掉", |w| w.desk.unsent() == 0);
            w.run(2.0);
            assert!(!gone || looks(&w) - before >= 2, "只問一次就刪了");
            assert!(w.disk().bytes.is_none(), "{gone} {restart} {from}：檔案裡還有");
        }
    }
}

#[test]
fn asking_again_deletes_only_when_the_server_is_sure() {
    let sets: [(&str, fn(&mut kit::Server)); 5] = [
        ("還在", |_| {}), ("連不上", |s| s.offline = true), ("登入過期", |s| s.signed_out = true),
        ("別的代碼", |s| s.refuse = Some("something_new".into())), ("別台在收", |s| { s.taken = true; s.bad_text = Some("句".into()); }),
    ];
    for (name, set) in sets {
        let mut w = refused(3);
        if name == "還在" { w.server().room(ROOM).status = "ended".into(); }
        set(&mut w.server());
        w.crash();
        let from = w.count(|a| matches!(a, Ask::Look { .. }));
        w.run(3700.0);
        assert_eq!((w.desk.unsent(), w.page.dropped, w.disk().bytes.is_some()), (3, 0, true), "{name}：不該刪");
        let n = w.count(|a| matches!(a, Ask::Look { .. })) - from;
        if name == "還在" { assert!((6..=9).contains(&n), "一小時查了 {n} 次"); }
    }
}

#[test]
fn an_ending_that_waits_is_asked_about_too() {
    let mut w = left(0);
    w.desk.end();
    w.server().rooms.remove(ROOM);
    w.server().offline = false;
    w.crash();
    w.run(60.0);
    assert_eq!((w.desk.ending(), w.disk().bytes.is_none()), (0, true), "不在了的一場，還一直等著結束");
}

#[test]
fn words_stay_seven_days_at_most_and_it_says_so_before_and_after() {
    // 要結束、一直沒送出去的，跟著字一起到期
    let mut w = left(2);
    w.desk.end();
    w.sleep(6.9 * DAY);
    w.run(1.0);
    assert_eq!((w.desk.unsent(), w.desk.ending()), (2, 1));
    w.sleep(0.2 * DAY);
    w.run(1.0);
    assert_eq!((w.desk.unsent(), w.desk.ending(), w.page.expired, w.disk().bytes.is_none()), (0, 0, 2, true));
    let mut w = left(2);
    // 第 3 天又說了一句
    w.sleep(3.0 * DAY);
    { let mut s = w.server(); s.offline = false; s.shut = true; }
    w.run(1.0);
    w.desk.start(OTHER, None, Lang::ZhTw);
    w.run(1.0);
    w.say("後來的一句", 2.0);
    w.desk.stop();
    w.run(2.0);
    w.sleep(2.9 * DAY);
    w.run(1.0);
    assert_eq!((w.page.expiring, w.page.expired, w.desk.unsent()), (0, 0, 3), "還早");
    w.sleep(0.2 * DAY);
    w.run(1.0);
    assert_eq!((w.page.expiring, w.page.expired, w.desk.unsent()), (2, 0, 3), "剩不到一天要先說");
    w.sleep(1.0 * DAY);
    w.run(1.0);
    assert_eq!((w.page.expiring, w.page.expired, w.desk.unsent()), (0, 2, 1), "滿 7 天要刪，沒滿的留著");
    // 關著的時候滿的：打開就刪，一樣要說
    w.sleep(3.5 * DAY);
    w.crash();
    w.run(1.0);
    assert_eq!((w.page.expired, w.desk.unsent(), w.page.lines.len(), w.disk().bytes.is_none()), (1, 0, 0, true));
    w.desk.start(ROOM, None, Lang::ZhTw);
    w.run(1.0);
    assert_eq!(w.page.expired, 0, "開始下一次就不用再說");
}

#[test]
fn what_others_left_and_old_files_do_not_stay_forever_either() {
    let mut w = left(2);
    w.desk.signed_in(them());
    w.sleep(6.5 * DAY);
    w.run(1.0);
    assert_eq!((w.page.others, w.page.expiring), (2, 2));
    w.sleep(0.6 * DAY);
    w.run(1.0);
    assert_eq!((w.page.others, w.page.expired, w.disk().bytes.is_none()), (0, 2, true));
    // 舊檔沒寫什麼時候說的：從第一次讀到算，重開不能重新起算
    let mut w = World::new();
    // 沒有待送的結束，只有一句
    let one = String::from_utf8(old_file()).unwrap().replace(&format!(",[\"{ROOM}\"]]"), ",[]]");
    assert!(one.ends_with(",[]]"));
    w.disk().bytes = Some(one.into());
    for _ in 0..3 { w.reopen(None); w.run(1.0); w.sleep(2.0 * DAY); }
    w.reopen(Some(me()));
    w.run(1.0);
    assert_eq!((w.page.others, w.page.expired), (1, 0));
    w.sleep(1.1 * DAY);
    w.run(1.0);
    assert_eq!((w.page.others, w.page.expired, w.disk().bytes.is_none()), (0, 1, true));
}

// ───── 存不存得了

#[test]
fn it_says_so_when_this_computer_cannot_keep_words() {
    let mut w = World::live();
    assert!(!w.page.unkept);
    w.server().offline = true;
    w.disk().full = true;
    w.say("第 0 句", 2.0);
    w.run(1.0);
    assert!(w.page.unkept, "存不了卻沒有說");
    assert!(w.mic().on, "不能因此停止收音");
    w.disk().full = false;
    w.run(10.0);
    assert!(!w.page.unkept && w.disk().bytes.is_some());
    w.page_is_true();
}

#[test]
fn without_the_key_it_says_so_from_the_start_and_leaves_the_old_file_until_signing_out() {
    let mut w = left(2);
    let old = w.disk().bytes.clone();
    w.disk().locked = true;
    w.server().offline = false;
    w.crash();
    assert!(w.desk.state().unkept, "還沒說話之前就要知道");
    w.run(1.0);
    assert!(w.page.unkept);
    w.desk.start(ROOM, None, Lang::ZhTw);
    w.run(1.0);
    w.say("拿不到金鑰時說的", 2.0);
    w.desk.stop();
    w.run(30.0);
    assert_eq!((w.stored_texts(), w.page.unkept), (vec!["拿不到金鑰時說的".to_string()], true), "連得上就照樣存到公司");
    assert_eq!(w.disk().bytes, old, "平常不能動讀不出來的舊檔");
    w.desk.forget();
    w.run(1.0);
    assert!(w.disk().bytes.is_none(), "登出後舊檔還在");
}

#[test]
fn signing_out_deletes_what_belongs_to_others_too() {
    let mut w = left(2);
    w.desk.signed_in(them());
    w.run(1.0);
    w.desk.forget();
    w.run(1.0);
    assert_eq!((w.page.others, w.page.others_ending, w.disk().bytes.is_none()), (0, 0, true));
    // 登出後又是不知道是誰
    w.server().offline = false;
    w.desk.start(ROOM, None, Lang::ZhTw);
    w.run(2.0);
    assert_eq!((w.problem(), w.mic().on), (Some("signed_out"), false));
}

// ───── 待送的結束、另一台電腦

#[test]
fn an_ending_that_was_not_sent_is_counted() {
    let mut w = left(1);
    assert_eq!(w.desk.ending(), 0);
    w.desk.end();
    w.run(1.0);
    assert_eq!((w.desk.unsent(), w.desk.ending()), (1, 1));
    w.server().offline = false;
    w.run(60.0);
    assert_eq!((w.desk.unsent(), w.desk.ending(), w.page.phase), (0, 0, Phase::Ended));
}

#[test]
fn another_computer_taking_over_stops_this_one_without_losing_words() {
    let mut w = World::live();
    for t in texts(4) { w.say(&t, 2.0); }
    w.desk.speaking(Speaker::Candidate);
    w.server().taken = true;
    w.until(10.0, "停止", |w| !w.mic().on);
    w.run(60.0);
    assert_eq!((w.problem(), w.page.phase, w.page.dropped, w.page.waiting, w.page.sending), (Some("other_device"), Phase::Idle, 0, 0, Sending::Ok));
    w.all_once(&texts(4));
    let opens = w.mic().opens.len();
    // 還佔著的時候開始：不開麥克風
    w.desk.start(ROOM, None, Lang::ZhTw);
    w.run(5.0);
    assert_eq!((w.problem(), w.mic().opens.len()), (Some("other_device"), opens));
    w.server().taken = false;
    w.desk.start(ROOM, None, Lang::ZhTw);
    w.run(1.0);
    assert_eq!((w.page.phase, w.problem()), (Phase::Listening, None));
}

#[test]
fn a_question_that_meets_another_computer_is_not_a_reason_to_stop_sending() {
    let mut w = left(3);
    { let mut s = w.server(); s.offline = false; s.taken = true; s.once.push_back(Refused::Code("not_found".into())); }
    w.crash();
    w.run(60.0);
    w.all_once(&texts(3));
    assert_eq!((w.desk.unsent(), w.page.dropped), (0, 0));
}

// ───── 一場不行，不擋別的

/// 在 OTHER 收音、說兩句、結束；中途不能說連不上
fn another_interview_goes_as_usual(w: &mut World, why: &str) {
    w.desk.start(OTHER, None, Lang::ZhTw);
    w.until(10.0, "開始收音", |w| w.page.phase == Phase::Listening);
    for t in ["別場的第一句", "別場的第二句"] {
        w.say(t, 2.0);
        for _ in 0..100 { w.step(); assert!(w.online(), "{why}：別場的查詢或存字不行，這一場卻說連不上"); }
    }
    w.desk.end();
    w.until(60.0, why, |w| w.page.phase == Phase::Ended);
    let s = w.server();
    let r = &s.rooms[OTHER];
    assert_eq!((r.lines.len(), r.ended), (2, 1), "{why}");
}

#[test]
fn a_check_that_never_works_holds_up_no_words_and_no_ending() {
    // 馬上 503；一直沒有回覆，過 10 秒才放棄
    for slow in [0.0, 10.0] {
        let mut w = left(60);
        w.desk.end();
        { let mut s = w.server(); s.offline = false; s.broken = vec![("look", ROOM.into(), slow)]; }
        w.crash();
        w.until(30.0, "這一場自己的字與結束", |w| w.server().rooms[ROOM].ended == 1);
        w.all_once(&texts(60));
        another_interview_goes_as_usual(&mut w, "別場的字與結束");
        w.run(5.0);
        assert!(w.disk().bytes.is_none());
    }
}

#[test]
fn a_check_that_failed_is_tried_again_but_not_all_the_time() {
    let mut w = refused(3);
    // 字公司不收，只剩固定的查詢會碰到這一場
    { let mut s = w.server(); s.refuse = Some("candidate_closed".into()); s.broken = vec![("look", ROOM.into(), 0.0)]; }
    w.crash();
    let looks = |w: &World| w.count(|a| kit::about(a) == ("look", ROOM));
    let from = looks(&w);
    w.run(1800.0);
    let n = looks(&w) - from;
    assert!((3..=200).contains(&n), "半小時問了 {n} 次");
    assert_eq!((w.desk.unsent(), w.page.dropped), (3, 0), "沒問到就刪了");
    { let mut s = w.server(); s.broken.clear(); s.refuse = None; s.room(ROOM).no_consent = true; }
    w.until(610.0, "好了之後查得到撤回", |w| w.desk.unsent() == 0);
}

#[test]
fn one_interview_that_cannot_be_saved_or_ended_holds_up_no_other() {
    for what in ["save", "end"] {
        for slow in [0.0, 10.0] {
            let mut w = left(3);
            w.desk.end();
            { let mut s = w.server(); s.offline = false; s.broken = vec![(what, ROOM.into(), slow)]; }
            w.crash();
            w.run(30.0);
            another_interview_goes_as_usual(&mut w, what);
            assert_eq!((w.server().rooms[ROOM].ended, w.desk.ending()), (0, 1));
            assert_eq!(w.server().most_saving, 1, "同時送了兩批");
            // 不行的那一場照 1、2、4、8、15 秒，不能因為別場成功就一直猛送
            let n = w.count(|a| kit::about(a) == (what, ROOM));
            w.run(300.0);
            let more = w.count(|a| kit::about(a) == (what, ROOM)) - n;
            assert!((10..=22).contains(&more), "{what}：5 分鐘試了 {more} 次");
            w.server().broken.clear();
            w.until(30.0, "好了就接著送", |w| w.server().rooms[ROOM].ended == 1);
            w.all_once(&texts(3));
            w.run(1.0);
            assert!(w.disk().bytes.is_none());
        }
    }
}

#[test]
fn an_interview_in_doubt_waits_alone() {
    let mut w = left(3);
    let gone = w.server().rooms.remove(ROOM).unwrap();
    { let mut s = w.server(); s.offline = false; s.broken = vec![("look", ROOM.into(), 0.0)]; }
    w.run(60.0);
    another_interview_goes_as_usual(&mut w, "別場等著再問");
    assert_eq!(w.desk.unsent(), 3, "還沒問到第二次就刪了");
    // 其實還在：接著送
    { let mut s = w.server(); s.broken.clear(); s.rooms.insert(ROOM.into(), gone); }
    w.until(60.0, "接著送", |w| w.desk.unsent() == 0);
    w.all_once(&texts(3));
}

// ───── 這台還在收嗎

#[test]
fn only_a_question_asked_with_the_microphone_on_says_so() {
    let says = |a: &Ask| format!("{a:?}").contains("listening: true");
    let mut w = refused(3);
    w.server().rooms.get_mut(ROOM).unwrap().status = "live".into();
    let from = w.server().asks.len();
    w.desk.start(OTHER, None, Lang::ZhTw);
    w.run(1300.0);
    let asks: Vec<Ask> = w.server().asks[from..].iter().map(|a| a.1.clone()).filter(|a| kit::about(a).0 == "look").collect();
    let (on, off): (Vec<_>, Vec<_>) = asks.iter().partition(|a| says(a));
    assert!(on.len() > 200 && on.iter().all(|a| kit::about(a).1 == OTHER), "收音中的查詢要說麥克風開著：{}", on.len());
    // 開始前那一次，與固定來查別場的
    assert_eq!(off.iter().filter(|a| kit::about(a).1 == OTHER).count(), 1);
    assert!(off.iter().filter(|a| kit::about(a).1 == ROOM).count() >= 2);
    // 停了就不能再說
    w.desk.stop();
    w.run(1.0);
    let n = w.count(says);
    w.run(1300.0);
    assert_eq!(w.count(says), n, "已經停止收音，還說在收");
}

#[test]
fn coming_back_after_a_long_break_stops_only_if_another_computer_took_over() {
    for taken in [false, true] {
        let mut w = World::live();
        w.say("第 0 句", 2.0);
        w.run(20.0);
        w.server().offline = true;
        for i in 1..4 { w.say(&format!("第 {i} 句"), 2.0); }
        w.run(180.0);
        assert!(w.mic().on, "斷線不能停止收音");
        { let mut s = w.server(); s.offline = false; s.taken = taken; }
        w.run(20.0);
        w.run(20.0);
        w.all_once(&texts(4));
        assert_eq!((w.mic().on, w.problem()), (!taken, taken.then_some("other_device")));
        if !taken { assert!(format!("{:?}", w.server().asks.iter().rev().find(|a| kit::about(&a.1).0 == "look").unwrap().1).contains("listening: true")); }
    }
}

#[test]
fn words_do_not_wait_for_a_check_that_is_still_out() {
    let mut w = left(60);
    w.desk.end();
    { let mut s = w.server(); s.offline = false; s.broken = vec![("look", ROOM.into(), 60.0)]; }
    w.crash();
    w.until(10.0, "查詢還沒回，字與結束就要送完", |w| w.server().rooms[ROOM].ended == 1);
    w.all_once(&texts(60));
}

#[test]
fn after_another_computer_had_its_turn_this_one_waits_to_be_asked() {
    let mut w = World::live();
    w.say("第 0 句", 2.0);
    w.run(20.0);
    w.server().offline = true;
    for i in 1..4 { w.say(&format!("第 {i} 句"), 2.0); }
    w.run(180.0);
    // 另一台接手、收完、停了超過 2 分鐘，這台才連回來
    { let mut s = w.server(); s.offline = false; s.took_over = true; }
    w.until(30.0, "停止", |w| !w.mic().on);
    w.run(60.0);
    assert_eq!((w.problem(), w.page.phase, w.page.dropped, w.page.waiting, w.page.sending), (Some("taken_over"), Phase::Idle, 0, 0, Sending::Ok));
    w.all_once(&texts(4));
    let opens = w.mic().opens.len();
    w.run(1300.0);
    assert_eq!(w.mic().opens.len(), opens, "沒有人按，自己又開始收");
    // 人按了才繼續，收得了新的字
    w.server().took_over = false;
    w.desk.start(ROOM, None, Lang::ZhTw);
    w.until(10.0, "重新開始", |w| w.page.phase == Phase::Listening);
    assert_eq!(w.problem(), None);
    w.say("第 4 句", 2.0);
    w.run(20.0);
    w.all_once(&texts(5));
}
