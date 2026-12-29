//! IV4：不漏句、不重複、順序正確，沒有同意不收音，每一種中斷畫面都說得出來。時間是假的，30 分鐘幾秒跑完。
//! 這裡通過不代表真的麥克風、真的辨識沒問題；那些在 desktop/REAL-DEVICE.md。
mod kit;
use kit::{Dice, OTHER, ROOM, World, me, span};
use opensaid_live::{Access, Ask, Event, Lang, Phase, Refused, Sending, Speaker, Why};

const ROOM_SPEAKER: interview_audio::Speaker = interview_audio::Speaker::Room;
fn texts(n: usize) -> Vec<String> { (0..n).map(|i| format!("第 {i} 句")).collect() }

// ───── 開始收音之前

#[test]
fn asks_about_consent_first_then_starts_then_opens_the_microphone() {
    let mut w = World::new();
    w.desk.start(ROOM, Some("usb".into()), Lang::EnUs);
    w.server().slow = 0.5;
    w.settle();
    assert_eq!(w.page.phase, Phase::Starting);
    assert!(w.mic().opens.is_empty(), "還不知道有沒有同意就開了麥克風");
    w.run(3.0);
    let asks: Vec<Ask> = w.server().asks.iter().map(|a| a.1.clone()).collect();
    assert_eq!(asks[..2].iter().map(kit::about).collect::<Vec<_>>(), [("look", ROOM), ("start", ROOM)]);
    let opens = w.mic().opens.clone();
    assert_eq!(opens.len(), 1);
    assert_eq!((opens[0].0.as_deref(), opens[0].1), (Some("usb"), Lang::EnUs));
    assert_eq!((w.page.phase, w.page.lang), (Phase::Listening, "en-US"));
}

#[test]
fn never_opens_the_microphone_without_consent() {
    // 還沒開始的一場；已經開始、後來撤回的一場（這時 start 不會再擋）
    for status in ["planned", "live"] {
        let mut w = World::new();
        { let mut s = w.server(); let r = s.room(ROOM); r.no_consent = true; r.status = status.into(); r.started = Some(kit::epoch()); }
        w.desk.start(ROOM, None, Lang::ZhTw);
        w.run(20.0);
        assert!(w.mic().opens.is_empty(), "{status}：沒有同意卻開了麥克風");
        assert_eq!((w.page.phase, w.problem()), (Phase::Idle, Some("no_consent")), "{status}");
        assert_eq!(w.count(|a| matches!(a, Ask::Start { .. })), 0, "{status}：沒有同意就不該開場，會佔住一場");
    }
}

#[test]
fn never_opens_it_when_the_server_cannot_be_asked_or_says_no() {
    let cases: [(&str, fn(&mut kit::Server)); 6] = [
        ("offline", |s| s.offline = true),
        ("signed_out", |s| s.signed_out = true),
        ("no_interviews_left", |s| s.no_interviews_left = true),
        ("interview_ended", |s| s.room(ROOM).status = "ended".into()),
        ("not_found", |s| s.refuse = Some("not_found".into())),
        ("candidate_closed", |s| s.refuse = Some("candidate_closed".into())),
    ];
    for (code, set) in cases {
        let mut w = World::new();
        set(&mut w.server());
        w.desk.start(ROOM, None, Lang::ZhTw);
        w.run(5.0);
        assert!(w.mic().opens.is_empty(), "{code}：不該開麥克風");
        assert_eq!((w.page.phase, w.problem()), (Phase::Idle, Some(code)));
        w.page_is_true();
        // 排除之後，同一個按鈕就能再試
        { let mut s = w.server(); s.offline = false; s.signed_out = false; s.no_interviews_left = false; s.refuse = None; s.room(ROOM).status = "planned".into(); }
        w.desk.signed_in(me());
        w.desk.start(ROOM, None, Lang::ZhTw);
        w.run(3.0);
        assert_eq!((w.page.phase, w.problem()), (Phase::Listening, None), "{code} 排除後");
    }
}

#[test]
fn without_permission_nothing_is_started_and_the_page_says_so() {
    for access in [Access::Denied, Access::NotAsked] {
        let mut w = World::new();
        w.mic().access = Some(access);
        w.desk.start(ROOM, None, Lang::ZhTw);
        w.run(3.0);
        assert_eq!((w.page.phase, w.problem()), (Phase::Idle, Some("no_permission")));
        assert!(w.mic().opens.is_empty());
        assert_eq!(w.count(|a| matches!(a, Ask::Start { .. })), 0, "沒有麥克風可用，先不要開場");
        w.mic().access = Some(Access::Granted);
        w.desk.start(ROOM, None, Lang::ZhTw);
        w.run(3.0);
        assert_eq!((w.page.phase, w.problem()), (Phase::Listening, None));
    }
}

#[test]
fn stopping_while_it_starts_leaves_the_microphone_closed() {
    let mut w = World::new();
    w.server().slow = 1.0;
    w.desk.start(ROOM, None, Lang::ZhTw);
    w.run(1.5);
    w.desk.stop();
    w.run(10.0);
    assert!(w.mic().opens.is_empty(), "按了停止，後來還是開了麥克風");
    assert_eq!(w.page.phase, Phase::Idle);
    // 連按兩次開始也只開一次
    w.desk.start(ROOM, None, Lang::ZhTw);
    w.desk.start(ROOM, None, Lang::ZhTw);
    w.run(5.0);
    w.desk.start(ROOM, None, Lang::ZhTw);
    w.run(5.0);
    assert_eq!(w.mic().opens.len(), 1);
}

// ───── 文字多快出現、存到哪裡

#[test]
fn words_show_at_once_however_slow_the_server_is() {
    let mut w = World::live();
    w.server().slow = 30.0;
    for i in 0..20 {
        w.run(1.0);
        let t = w.t();
        w.partial(&format!("說到一半 {i}"), t - 1.0, t);
        w.settle();
        assert_eq!(w.page.partial, format!("說到一半 {i}"));
        w.settled(&format!("第 {i} 句"), t - 1.0, t);
        w.settle();
        assert_eq!((w.page.partial.as_str(), w.shown().last().unwrap()), ("", &format!("第 {i} 句")));
    }
    w.page_is_true();
}

#[test]
fn every_sentence_is_stored_once_with_its_time_since_the_start() {
    let mut w = World::live();
    for t in texts(5) { w.say(&t, 2.0); }
    assert!(w.page.lines.iter().any(|l| !l.saved));
    w.until(20.0, "全部存好", |w| w.page.lines.iter().all(|l| l.saved));
    w.all_once(&texts(5));
    let l = w.stored();
    let begun = w.server().rooms[ROOM].started.unwrap();
    let off = w.mic().opens[0].2 - begun.duration_since(kit::epoch()).unwrap().as_secs_f64();
    for (i, l) in l.iter().enumerate() {
        let want = (off + 1.0) * 1000.0 + i as f64 * 2000.0;
        assert!((l.start_ms as f64 - want).abs() < 1000.0 && l.end_ms - l.start_ms == 2000, "{l:?}，應該約在 {want}");
        assert!(l.client_id.len() == 36 && l.client_id.bytes().nth(14) == Some(b'4'), "要是 uuid");
    }
    assert_eq!(w.page.waiting, 0);
    assert!(w.disk().bytes.is_none(), "都存到公司了，電腦裡不能留");
    w.page_is_true();
}

#[test]
fn blank_sentences_are_neither_shown_nor_sent() {
    let mut w = World::live();
    let t = w.t();
    for (i, s) in ["", "  ", "\n"].iter().enumerate() { w.settled(s, t + i as f64, t + i as f64 + 0.5); }
    w.run(20.0);
    assert!(w.page.lines.is_empty());
    assert_eq!(w.count(|a| matches!(a, Ask::Save { .. })), 0);
}

#[test]
fn misheard_terms_are_put_right_on_screen_and_in_the_record() {
    let mut w = World::new();
    w.server().terms = vec!["Kubernetes".into(), "PostgreSQL".into()];
    w.desk.start(ROOM, None, Lang::ZhTw);
    w.run(2.0);
    let t = w.t();
    w.partial("我們用 kubernetis", t - 1.0, t);
    w.settle();
    assert_eq!(w.page.partial, "我們用 Kubernetes");
    w.say("我們用 kubernetis 加 postgre SQL", 2.0);
    w.run(15.0);
    assert_eq!(w.stored_texts(), ["我們用 Kubernetes 加 PostgreSQL"]);
}

// ───── 斷線、重送

#[test]
fn an_outage_loses_and_repeats_nothing() {
    let mut w = World::live();
    let all = texts(120);
    for (i, t) in all.iter().enumerate() {
        if i == 10 { w.server().offline = true; }
        if i == 100 { w.server().offline = false; }
        w.say(t, 3.0);
        assert!(w.mic().on, "斷線時要繼續收音");
        if i == 40 { assert_eq!((w.page.sending, w.problem()), (Sending::Offline, None)); assert!(w.page.waiting >= 25); }
        // 連回來 25 秒內要接上
        if i == 109 { assert!(w.online() && w.page.waiting <= 6, "連回來了還沒補送：{} 句", w.page.waiting); }
    }
    assert_eq!(w.shown(), all);
    w.run(30.0);
    w.all_once(&all);
    assert_eq!(w.server().most_saving, 1, "一次只送一批");
    // 斷線 270 秒：不能一直猛送
    let tries = w.server().asks.iter().filter(|a| a.0 > 31.0 && a.0 < 300.0).count();
    assert!((10..=120).contains(&tries), "斷線時送了 {tries} 次");
    w.page_is_true();
}

#[test]
fn a_reply_that_got_lost_makes_no_second_copy() {
    let mut w = World::live();
    w.server().lose_replies = true;
    for t in texts(8) { w.say(&t, 3.0); }
    w.run(20.0);
    assert!(!w.stored().is_empty(), "其實存到了，只是沒收到回覆");
    let first: Vec<String> = w.stored().iter().map(|l| l.client_id.clone()).collect();
    w.server().lose_replies = false;
    w.run(40.0);
    w.all_once(&texts(8));
    assert!(w.stored().iter().take(first.len()).map(|l| &l.client_id).eq(&first), "重送要用同一個編號");
    assert_eq!(w.page.waiting, 0);
}

#[test]
fn a_sentence_the_server_never_takes_does_not_hold_up_the_rest() {
    let mut w = World::live();
    w.server().bad_text = Some("第 3 句".into());
    // 先斷線，讓它和別的句子排在同一批
    w.server().offline = true;
    for t in texts(12) { w.say(&t, 1.0); }
    w.run(12.0);
    w.server().offline = false;
    w.run(60.0);
    let want: Vec<String> = texts(12).into_iter().filter(|t| t != "第 3 句").collect();
    w.all_once(&want);
    assert_eq!(w.shown(), texts(12), "那一句還是要看得到");
    assert!(!w.page.lines.iter().find(|l| l.line.text == "第 3 句").unwrap().saved);
    assert!(w.mic().on);
    let sent = w.count(|a| matches!(a, Ask::Save { lines, .. } if lines.iter().any(|l| l.text == "第 3 句")));
    assert!(sent <= 10, "同一句被拒絕了還一直送：{sent} 次");
}

#[test]
fn signed_out_keeps_listening_and_goes_on_after_signing_in() {
    let mut w = World::live();
    w.say("登入過期前", 2.0);
    w.run(12.0);
    w.server().signed_out = true;
    let from = w.server().asks.len();
    for t in texts(20) { w.say(&t, 3.0); }
    assert_eq!((w.page.sending, w.problem(), w.mic().on), (Sending::SignedOut, None, true));
    assert!(w.server().asks.len() - from <= 5, "登入過期還一直送");
    assert_eq!(w.shown().len(), 21);
    w.server().signed_out = false;
    w.desk.signed_in(me());
    w.run(20.0);
    assert!(w.online());
    let mut want = vec!["登入過期前".to_string()];
    want.extend(texts(20));
    w.all_once(&want);
}

// ───── 同意

#[test]
fn a_withdrawal_stops_the_microphone_within_ten_seconds_and_drops_what_was_not_stored() {
    let mut w = World::live();
    for t in texts(8) { w.say(&t, 2.0); }
    let stored = w.stored_texts();
    assert!(!stored.is_empty() && stored.len() < 8, "這個測試要有存好的，也要有還沒存的");
    w.mic().last_words = vec![Event::Final { speaker: ROOM_SPEAKER, text: "撤回後才定稿".into(), span: span(17.0, 18.0) }];
    w.server().room(ROOM).no_consent = true;
    let took = w.until(10.0, "撤回後停止收音", |w| !w.mic().on);
    assert!(took <= 10.0);
    w.run(15.0);
    assert_eq!((w.page.phase, w.problem()), (Phase::Idle, Some("no_consent")));
    assert_eq!(w.stored_texts(), stored, "撤回後不能再存");
    assert_eq!(w.shown(), stored, "已經存的還看得到；沒存的和之後才來的都不留");
    assert_eq!((w.page.dropped, w.page.waiting, w.page.partial.as_str()), (8 - stored.len(), 0, ""));
    assert!(w.disk().bytes.is_none(), "電腦裡也不能留");
    assert_eq!(w.mic().opens.len(), 1, "不能自己再開");
    w.page_is_true();
}

#[test]
fn a_withdrawal_is_noticed_even_if_nobody_is_speaking() {
    let mut w = World::live();
    w.say("一句", 2.0);
    w.run(30.0);
    assert_eq!((w.stored().len(), w.page.waiting), (1, 0));
    w.server().room(ROOM).no_consent = true;
    w.until(10.0, "撤回後停止收音", |w| !w.mic().on);
    w.run(1.0);
    assert_eq!((w.page.phase, w.problem(), w.page.dropped, w.shown().len()), (Phase::Idle, Some("no_consent"), 0, 1));
}

#[test]
fn a_withdrawal_during_an_outage_counts_as_soon_as_the_connection_is_back() {
    let mut w = World::live();
    w.server().offline = true;
    for t in texts(10) { w.say(&t, 2.0); }
    { let mut s = w.server(); s.room(ROOM).no_consent = true; s.offline = false; }
    w.until(20.0, "停止收音", |w| !w.mic().on);
    w.run(20.0);
    assert!(w.stored().is_empty());
    assert_eq!((w.problem(), w.page.dropped, w.shown().len()), (Some("no_consent"), 10, 0));
    assert!(w.disk().bytes.is_none());
}

// ───── 麥克風與辨識

#[test]
fn an_unplugged_microphone_is_told_and_the_next_one_carries_on() {
    let mut w = World::live();
    for t in ["拔掉前一", "拔掉前二"] { w.say(t, 2.0); }
    w.lose(Why::NoDevice);
    w.run(1.0);
    assert_eq!((w.page.phase, w.problem(), w.mic().on), (Phase::Idle, Some("no_device"), false));
    assert_eq!(w.shown(), ["拔掉前一", "拔掉前二"]);
    w.run(20.0);
    assert_eq!(w.mic().opens.len(), 1, "不能自己換一支繼續收");
    w.desk.start(ROOM, Some("另一支".into()), Lang::ZhTw);
    w.run(1.0);
    assert_eq!((w.page.phase, w.problem()), (Phase::Listening, None));
    w.say("換好之後", 2.0);
    w.run(15.0);
    w.all_once(&["拔掉前一", "拔掉前二", "換好之後"].map(String::from));
    let l = w.stored();
    assert!(l[2].start_ms - l[1].end_ms > 19_000, "中間隔了 20 秒，時間要接在後面：{l:?}");
}

#[test]
fn each_way_of_going_deaf_has_its_own_name() {
    for (why, code) in [(Why::NoPermission, "no_permission"), (Why::NoDevice, "no_device"), (Why::NoModel, "no_model"), (Why::Failed("secret /Users/x".into()), "hearing_failed")] {
        let mut w = World::live();
        w.say("還在", 1.0);
        w.lose(why.clone());
        w.run(1.0);
        assert_eq!((w.page.phase, w.problem()), (Phase::Idle, Some(code)));
        assert_eq!(w.shown(), ["還在"]);
        // 一開始就開不起來
        let mut w = World::new();
        w.mic().broken = Some(why);
        w.desk.start(ROOM, None, Lang::ZhTw);
        w.run(3.0);
        assert_eq!((w.page.phase, w.problem()), (Phase::Idle, Some(code)));
    }
}

#[test]
fn words_on_screen_stay_even_if_they_were_never_settled() {
    let mut w = World::live();
    w.say("前一句", 2.0);
    let t = w.t();
    w.partial("說到一半就", t, t + 1.0);
    w.run(1.0);
    w.lose(Why::Failed("壞了".into()));
    w.run(15.0);
    w.all_once(&["前一句", "說到一半就"].map(String::from));
    assert_eq!((w.shown().len(), w.page.partial.as_str()), (2, ""));
}

#[test]
fn stopping_keeps_the_last_words_and_tells_if_some_sound_was_missed() {
    let mut w = World::live();
    w.say("第一句", 2.0);
    let t = w.t();
    w.mic().last_words = vec![Event::Final { speaker: ROOM_SPEAKER, text: "最後一句".into(), span: span(t, t + 1.0) }];
    w.desk.stop();
    w.until(5.0, "全部存好", |w| w.page.phase == Phase::Idle && w.page.waiting == 0);
    w.all_once(&["第一句", "最後一句"].map(String::from));
    assert_eq!(w.problem(), None);
    // 停止時還有一段聲音沒聽完
    w.desk.start(ROOM, None, Lang::ZhTw);
    w.run(1.0);
    w.mic().last_words = vec![Event::Lost { speaker: ROOM_SPEAKER, why: Why::Failed("逾時".into()) }];
    w.desk.stop();
    w.run(3.0);
    assert_eq!((w.page.phase, w.problem()), (Phase::Idle, Some("missed")));
}

#[test]
fn after_sleep_it_waits_to_be_told_to_go_on() {
    let mut w = World::live();
    w.say("睡眠前", 2.0);
    w.sleep(900.0);
    w.run(2.0);
    assert_eq!((w.page.phase, w.problem(), w.mic().on), (Phase::Idle, Some("slept"), false), "醒來後不能自己繼續收音");
    assert_eq!(w.shown(), ["睡眠前"]);
    w.run(30.0);
    assert_eq!(w.mic().opens.len(), 1);
    w.desk.start(ROOM, None, Lang::ZhTw);
    w.run(1.0);
    w.say("醒來後", 2.0);
    w.run(15.0);
    w.all_once(&["睡眠前", "醒來後"].map(String::from));
    let l = w.stored();
    assert!((900_000..960_000).contains(&(l[1].start_ms - l[0].end_ms)), "{l:?}");
}

#[test]
fn the_clock_of_this_computer_may_be_wrong() {
    // 公司的時鐘快 5 分鐘、慢 5 分鐘：時間不能是負的，接續的句子也不能跑到前面
    for skew in [300.0, -300.0] {
        let mut w = World::new();
        { let mut s = w.server(); let r = s.room(ROOM); r.status = "live".into(); r.started = Some(if skew > 0.0 { kit::epoch() + std::time::Duration::from_secs_f64(skew) } else { kit::epoch() - std::time::Duration::from_secs_f64(-skew) }); }
        let mut want = vec![];
        for i in 0..3 {
            w.desk.start(ROOM, None, Lang::ZhTw);
            w.run(1.0);
            for j in 0..3 { let t = format!("{i}-{j}"); w.say(&t, 2.0); want.push(t); }
            w.desk.stop();
            w.run(3.0);
            if i == 1 { w.crash(); w.run(1.0); }
        }
        w.all_once(&want);
    }
}

// ───── 換語言

#[test]
fn words_that_the_new_language_replaces_never_reach_the_server() {
    let mut w = World::live();
    for t in ["一", "二", "三", "四", "五", "六"] { w.say(t, 3.0); }
    w.desk.set_lang(Lang::EnUs);
    w.settle();
    assert_eq!(w.mic().langs, [Lang::EnUs]);
    let from = w.t() - 6.05;
    // 追趕 12 秒，舊語言還在聽
    w.say("七", 3.0);
    w.run(9.0);
    let t = w.t();
    w.partial("還沒定稿的舊字", t - 1.0, t);
    w.settle();
    w.hear(Event::Lang { speaker: ROOM_SPEAKER, lang: Lang::EnUs, from });
    for (i, s) in ["five", "six", "seven"].iter().enumerate() { let a = from + i as f64 * 3.0; w.settled(s, a, a + 3.0); }
    w.settle();
    assert_eq!((w.shown(), w.page.partial.as_str(), w.page.lang), (["一", "二", "三", "四", "five", "six", "seven"].map(String::from).to_vec(), "", "en-US"));
    w.run(20.0);
    w.all_once(&["一", "二", "三", "四", "five", "six", "seven"].map(String::from));
    w.page_is_true();
}

// interview-audio 9c2301b 起，換語言時還沒定稿的那一句從頭重聽，最早約 45 秒前：舊語言在換好之前把它定稿了也一樣
#[test]
fn a_long_sentence_heard_again_from_its_beginning_is_kept_once() {
    for asked_twice in [false, true] {
        let mut w = World::live();
        w.say("早就說完的", 3.0);
        w.run(1.0);
        let from = w.t();
        w.run(25.0);
        w.partial("很長的一句", from, w.t());
        w.settle();
        w.desk.set_lang(Lang::EnUs);
        w.run(2.0);
        let end = w.t();
        w.settled("很長的一句舊的", from, end);
        // 換好之前就等得夠久，會先送出去的話這時已經送了
        w.run(4.0);
        if asked_twice { w.desk.set_lang(Lang::EnUs); w.run(4.0); }
        assert_eq!(w.shown(), ["早就說完的", "很長的一句舊的"], "畫面照樣馬上看得到");
        w.hear(Event::Lang { speaker: ROOM_SPEAKER, lang: Lang::EnUs, from });
        w.settled("one long sentence", from, end);
        w.settle();
        w.run(20.0);
        assert_eq!(w.shown(), ["早就說完的", "one long sentence"]);
        w.all_once(&["早就說完的", "one long sentence"].map(String::from));
        w.page_is_true();
    }
}

#[test]
fn a_long_sentence_settled_during_a_change_is_sent_if_the_change_fails_or_the_microphone_stops() {
    for stop in [false, true] {
        let mut w = World::live();
        let from = w.t();
        w.run(25.0);
        w.desk.set_lang(Lang::EnUs);
        w.run(2.0);
        w.settled("很長的一句", from, w.t());
        w.run(4.0);
        if stop { w.desk.stop(); } else { w.hear(Event::LangFailed { speaker: ROOM_SPEAKER, lang: Lang::EnUs }); }
        w.settle();
        w.run(3.0);
        w.all_once(&["很長的一句"].map(String::from));
    }
}

#[test]
fn if_the_language_cannot_change_everything_stays() {
    let mut w = World::live();
    for t in ["一", "二", "三"] { w.say(t, 3.0); }
    w.desk.set_lang(Lang::EnUs);
    w.run(14.0);
    w.hear(Event::LangFailed { speaker: ROOM_SPEAKER, lang: Lang::EnUs });
    w.settle();
    assert_eq!((w.problem(), w.page.lang, w.page.phase), (Some("lang_failed"), "zh-TW", Phase::Listening));
    assert!(w.mic().on);
    w.say("四", 3.0);
    w.run(15.0);
    w.all_once(&["一", "二", "三", "四"].map(String::from));
}

// ───── 誰在說話

#[test]
fn who_speaks_is_what_was_chosen_during_the_sentence_and_never_guessed() {
    let mut w = World::live();
    assert_eq!(w.page.speaking, Speaker::Unknown);
    w.say("還沒選", 2.0);
    w.desk.speaking(Speaker::Interviewer);
    w.settle();
    assert_eq!(w.page.speaking, Speaker::Interviewer);
    w.say("問題", 4.0);
    // 應徵者開口後 0.8 秒才按
    let t = w.t();
    w.run(0.8);
    w.desk.speaking(Speaker::Candidate);
    w.run(4.2);
    w.settled("回答", t, t + 5.0);
    // 一句中間換人：各一半
    let t = w.t();
    w.run(2.0);
    w.desk.speaking(Speaker::Interviewer);
    w.run(2.0);
    w.settled("兩個人一起", t, t + 4.0);
    // 定稿來得晚：看說話的時候，不是看現在
    let t = w.t();
    w.run(3.0);
    w.desk.speaking(Speaker::Candidate);
    w.run(2.0);
    w.settled("晚到的問題", t, t + 3.0);
    w.run(15.0);
    let who: Vec<(String, Speaker)> = w.stored().into_iter().map(|l| (l.text, l.speaker)).collect();
    use Speaker::*;
    assert_eq!(who, [("還沒選", Unknown), ("問題", Interviewer), ("回答", Candidate), ("兩個人一起", Unknown), ("晚到的問題", Interviewer)].map(|(t, s)| (t.to_string(), s)));
}

#[test]
fn a_correction_wins_whenever_it_is_made() {
    use Speaker::*;
    // 還沒送、送出去了還沒回、送到了但回覆掉了、已經存好、斷線中
    for case in ["before", "in flight", "lost reply", "saved", "offline"] {
        let mut w = World::live();
        w.desk.speaking(Interviewer);
        w.say("認錯的一句", 2.0);
        match case {
            "in flight" => { w.server().slow = 3.0; w.until(15.0, "送出", |w| w.count(|a| matches!(a, Ask::Save { .. })) > 0); }
            "lost reply" => { w.server().lose_replies = true; w.until(15.0, "送出", |w| !w.stored().is_empty()); w.run(0.5); }
            "saved" => { w.run(15.0); assert!(w.page.lines[0].saved); }
            "offline" => { w.run(15.0); w.server().offline = true; }
            _ => {}
        }
        let id = w.id("認錯的一句");
        w.desk.fix(&id, Unknown);
        w.desk.fix(&id, Candidate);
        w.settle();
        assert_eq!(w.page.lines[0].line.speaker, Candidate, "{case}：畫面要馬上改");
        w.run(5.0);
        { let mut s = w.server(); s.offline = false; s.lose_replies = false; }
        w.run(40.0);
        assert_eq!((w.stored()[0].speaker, w.stored().len()), (Candidate, 1), "{case}：公司存的沒有改到");
        assert_eq!(w.page.lines[0].line.speaker, Candidate, "{case}");
        assert!(w.disk().bytes.is_none(), "{case}：改好了就不用留");
    }
}

// ───── 當機、結束

#[test]
fn whatever_was_on_screen_survives_a_crash() {
    let mut dice = Dice(7);
    for round in 0..40 {
        let mut w = World::live();
        let all = texts(12);
        w.server().offline = round % 2 == 0;
        w.server().lose_replies = round % 3 == 0;
        for t in &all { w.say(t, 1.0 + dice.roll(30) as f64 / 10.0); }
        w.run(dice.roll(150) as f64 / 10.0);
        let fixed = round % 4 < 2;
        if fixed { let id = w.id("第 11 句"); w.desk.fix(&id, Speaker::Candidate); }
        w.crash();
        { let mut s = w.server(); s.offline = false; s.lose_replies = false; }
        w.run(40.0);
        w.all_once(&all);
        assert_eq!(w.stored()[11].speaker, if fixed { Speaker::Candidate } else { Speaker::Unknown }, "第 {round} 回：改過的說話者不見了");
        assert_eq!(w.mic().opens.len(), 1, "重開 App 不能自己收音");
        assert!(w.disk().bytes.is_none());
    }
}

#[test]
fn what_is_left_of_one_interview_does_not_mix_with_the_next() {
    let mut w = World::live();
    w.server().offline = true;
    for t in texts(3) { w.say(&t, 2.0); }
    w.crash();
    assert_eq!((w.page.waiting, w.shown(), w.page.interview.as_deref()), (3, texts(3), Some(ROOM)), "重開後要看得到還沒存的");
    w.server().offline = false;
    w.desk.start(OTHER, None, Lang::ZhTw);
    w.run(1.0);
    w.say("另一場的第一句", 2.0);
    assert_eq!((w.page.interview.as_deref(), w.shown()), (Some(OTHER), vec!["另一場的第一句".to_string()]));
    w.run(30.0);
    w.all_once(&texts(3));
    assert_eq!(w.server().rooms[OTHER].lines.iter().map(|l| l.text.as_str()).collect::<Vec<_>>(), ["另一場的第一句"]);
    w.page_is_true();
}

#[test]
fn a_full_disk_does_not_stop_the_interview() {
    let mut w = World::live();
    w.disk().full = true;
    for t in texts(5) { w.say(&t, 2.0); }
    w.run(15.0);
    w.all_once(&texts(5));
}

#[test]
fn ending_waits_until_every_sentence_is_stored() {
    for offline in [false, true] {
        let mut w = World::live();
        w.server().offline = offline;
        for t in texts(4) { w.say(&t, 2.0); }
        let t = w.t();
        w.mic().last_words = vec![Event::Final { speaker: ROOM_SPEAKER, text: "謝謝".into(), span: span(t, t + 0.5) }];
        w.desk.end();
        w.run(8.0);
        assert!(!w.mic().on);
        if offline {
            assert_eq!((w.page.phase, w.page.sending, w.page.waiting), (Phase::Stopping, Sending::Offline, 5));
            // 還沒結束好就關掉 App，下次打開要接著做完
            w.crash();
            w.server().offline = false;
        }
        w.run(20.0);
        assert_eq!(w.page.phase, Phase::Ended, "斷線：{offline}");
        assert_eq!(w.server().rooms[ROOM].ended, 1);
        let mut want = texts(4);
        want.push("謝謝".into());
        w.all_once(&want);
        // 結束之後不能再開
        w.desk.start(ROOM, None, Lang::ZhTw);
        w.run(3.0);
        assert_eq!(w.mic().opens.len(), 1);
    }
}

#[test]
fn ending_an_interview_where_nobody_spoke() {
    let mut w = World::live();
    w.desk.end();
    w.run(5.0);
    let ended = w.server().rooms[ROOM].ended;
    assert_eq!((w.page.phase, ended, w.count(|a| matches!(a, Ask::Save { .. }))), (Phase::Ended, 1, 0));
}

#[test]
fn when_the_server_will_not_take_any_more_it_stops_and_the_words_stay_on_screen() {
    // 結案要再查一次、刪掉沒存的，見 closed.rs
    for code in ["not_live", "interview_ended"] {
        let mut w = World::live();
        for t in texts(8) { w.say(&t, 2.0); }
        w.server().refuse = Some(code.into());
        w.until(15.0, "停止收音", |w| !w.mic().on);
        w.run(10.0);
        assert_eq!((w.page.phase, w.problem()), (Phase::Idle, Some(code)));
        assert_eq!(w.shown(), texts(8), "{code}：畫面上的字不能不見");
        let asks = w.server().asks.len();
        w.run(60.0);
        assert!(w.server().asks.len() - asks <= 2, "{code}：已經被拒絕還一直送");
    }
}

// ───── 伺服器說沒有這一場（404）：應徵者刪除了，或不再指派給我。再問一次才刪

fn code(c: &str) -> Refused { Refused::Code(c.into()) }

#[test]
fn words_of_an_interview_that_is_gone_are_deleted_after_asking_twice() {
    let mut w = World::live();
    for t in texts(12) { w.say(&t, 2.0); }
    let kept = w.stored().len();
    assert!(kept > 0 && kept < 12, "要有存過的，也要有還沒送的");
    // 收尾時才給的最後一句也算
    w.mic().last_words = vec![interview_audio::Event::Final { speaker: interview_audio::Speaker::Room, text: "最後一句".into(), span: kit::span(24.0, 25.0) }];
    let from = w.server().asks.len();
    w.server().rooms.remove(ROOM);
    w.until(20.0, "刪掉", |w| w.page.lines.is_empty());
    assert_eq!((w.page.phase, w.problem(), w.page.dropped), (Phase::Idle, Some("not_found"), 13 - kept));
    assert!(!w.mic().on);
    let asked: Vec<Ask> = w.server().asks[from..].iter().map(|a| a.1.clone()).collect();
    assert!(asked.len() >= 2 && matches!(asked.last(), Some(Ask::Look { .. })), "沒有再問一次就刪了：{asked:?}");
    assert!(w.disk().bytes.is_none(), "電腦裡不能留");
    assert_eq!((w.page.waiting, w.page.partial.as_str()), (0, ""));
    let asks = w.server().asks.len();
    w.run(120.0);
    assert!(w.page.lines.is_empty() && w.server().asks.len() == asks, "已經沒有的還一直問");
    w.page_is_true();
    w.crash();
    assert!(w.page.lines.is_empty());
}

#[test]
fn one_404_alone_deletes_nothing() {
    let mut w = World::live();
    for t in texts(12) { w.say(&t, 2.0); }
    w.server().once.push_back(code("not_found"));
    w.run(60.0);
    assert_eq!((w.shown(), w.page.dropped), (texts(12), 0));
    w.all_once(&texts(12));
}

#[test]
fn any_other_answer_to_the_second_question_keeps_the_words() {
    // 第一次 404，之後一直是別的回答
    let after: [(&str, fn(&mut kit::Server)); 3] = [
        ("401", |s| s.signed_out = true), ("斷線或 5xx", |s| s.offline = true),
        ("409 not_live", |s| s.refuse = Some("not_live".into())),
    ];
    for (name, set) in after {
        let mut w = World::live();
        for t in texts(12) { w.say(&t, 2.0); }
        let left = 12 - w.stored().len();
        // 斷線時假伺服器不會用到 once，所以先等第一次 404 回來
        let from = w.server().asks.len();
        w.server().once.push_back(code("not_found"));
        w.until(10.0, "第一次 404", |w| w.server().once.is_empty());
        set(&mut w.server());
        w.run(90.0);
        assert!(w.server().asks.len() > from + 1, "{name}：沒有再問");
        assert_eq!((w.shown(), w.page.dropped), (texts(12), 0), "{name}：字不見了");
        assert!(w.page.waiting > 0 && w.page.waiting <= left && w.disk().bytes.is_some(), "{name}：還沒送的要留在電腦裡");
        if name.starts_with("409") { continue; }
        { let mut s = w.server(); s.signed_out = false; s.offline = false; }
        w.desk.signed_in(me());
        w.run(60.0);
        w.all_once(&texts(12));
    }
}

#[test]
fn the_second_question_may_find_it_withdrawn_or_ended() {
    for withdrawn in [true, false] {
        let mut w = World::live();
        for t in texts(12) { w.say(&t, 2.0); }
        w.server().once.push_back(code("not_found"));
        w.until(10.0, "第一次 404", |w| w.server().once.is_empty());
        // 問第二次之前，公司那邊撤回了，或別人結束了
        { let mut s = w.server(); let r = s.room(ROOM); r.no_consent = withdrawn; if !withdrawn { r.status = "ended".into(); } }
        let kept = w.stored_texts();
        assert!(!kept.is_empty() && kept.len() < 12);
        let saves = w.count(|a| matches!(a, Ask::Save { .. }));
        w.run(60.0);
        assert!(!w.mic().on);
        assert_eq!((w.count(|a| matches!(a, Ask::Save { .. })), w.stored_texts()), (saves, kept.clone()), "之後不能再送");
        if withdrawn {
            // 和收音中撤回一樣：沒存的刪掉並說幾句，存過的還看得到
            assert_eq!((w.problem(), w.page.dropped, w.shown()), (Some("no_consent"), 12 - kept.len(), kept));
            assert!(w.disk().bytes.is_none(), "撤回後電腦裡不能留");
        } else {
            // 結束不是刪除的理由：字都留著，標還沒存
            assert_eq!((w.problem(), w.page.dropped, w.shown(), w.page.waiting), (Some("interview_ended"), 0, texts(12), 12 - kept.len()));
            assert!(w.disk().bytes.is_some());
        }
        let asks = w.server().asks.len();
        w.run(60.0);
        assert_eq!(w.server().asks.len(), asks, "已經知道了還一直問");
        w.page_is_true();
    }
}

#[test]
fn no_error_but_404_ever_deletes() {
    // 從頭到尾都沒有 404：401、409、斷線輪流來
    let mut w = World::live();
    for t in texts(12) { w.say(&t, 2.0); }
    for r in [Refused::SignedOut, Refused::Offline, code("not_live"), Refused::Offline, code("candidate_closed"), Refused::SignedOut] { w.server().once.push_back(r); }
    for _ in 0..6 { w.desk.signed_in(me()); w.run(20.0); assert_eq!((w.shown(), w.page.dropped), (texts(12), 0)); }
}

#[test]
fn another_interviews_words_are_not_touched() {
    // 這一場有三句公司暫時不收，留在電腦裡
    let mut w = World::live();
    w.server().bad_text = Some("句".into());
    for t in texts(3) { w.say(&t, 2.0); }
    w.desk.stop();
    w.run(30.0);
    assert_eq!(w.desk.unsent(), 3);
    // 另一場說到一半不在了
    w.desk.start(OTHER, None, Lang::ZhTw);
    w.run(2.0);
    w.say("另一場的話", 2.0);
    w.server().rooms.remove(OTHER);
    w.until(30.0, "刪掉", |w| w.page.dropped > 0);
    assert_eq!((w.problem(), w.page.dropped, w.page.lines.len(), w.desk.unsent()), (Some("not_found"), 1, 0, 3));
    w.server().bad_text = None;
    w.crash();
    w.run(30.0);
    w.all_once(&texts(3));
}

#[test]
fn asked_again_from_the_beginning_after_a_crash() {
    let mut w = World::live();
    w.server().offline = true;
    for t in texts(4) { w.say(&t, 2.0); }
    w.run(2.0);
    w.crash();
    assert_eq!(w.shown(), texts(4));
    { let mut s = w.server(); s.offline = false; s.rooms.remove(ROOM); }
    let from = w.server().asks.len();
    w.until(60.0, "刪掉", |w| w.page.lines.is_empty());
    assert!(w.server().asks.len() - from >= 2);
    assert_eq!((w.problem(), w.page.dropped, w.disk().bytes.is_none()), (Some("not_found"), 4, true));
}

// ───── 登出這台電腦

#[test]
fn forgetting_leaves_nothing_behind_for_the_next_person() {
    let mut w = World::live();
    w.server().offline = true;
    for t in texts(3) { w.say(&t, 2.0); }
    w.run(2.0);
    assert_eq!(w.desk.unsent(), 3);
    w.mic().last_words = vec![interview_audio::Event::Final { speaker: interview_audio::Speaker::Room, text: "登出後才收尾的一句".into(), span: kit::span(7.0, 8.0) }];
    w.desk.forget();
    w.run(5.0);
    w.server().offline = false;
    let asks = w.server().asks.len();
    w.run(60.0);
    assert!(!w.mic().on);
    assert_eq!((w.desk.unsent(), w.page.interview.clone(), w.page.phase, w.problem(), w.disk().bytes.is_none()), (0, None, Phase::Idle, None, true));
    assert!(w.page.lines.is_empty() && w.page.partial.is_empty());
    let after = w.server().asks.len();
    let stored = w.stored().len();
    assert_eq!((after, stored), (asks, 0), "登出之後還在送");
    w.page_is_true();
    // 下一個人登入照樣能用
    w.desk.signed_in(me());
    w.desk.start(OTHER, None, Lang::ZhTw);
    w.run(2.0);
    assert_eq!((w.page.phase, w.page.lines.len()), (Phase::Listening, 0));
}

#[test]
fn unsent_counts_every_interview() {
    let mut w = World::live();
    w.server().offline = true;
    for t in texts(2) { w.say(&t, 1.0); }
    w.desk.stop();
    w.run(2.0);
    w.server().offline = false;
    assert_eq!(w.desk.unsent(), 2);
    w.until(60.0, "都存好", |w| w.desk.unsent() == 0);
}

// ───── 30 分鐘

#[test]
fn half_an_hour_with_everything_going_wrong() {
    for seed in 1..=4 {
        let mut dice = Dice(seed * 7919);
        let mut w = World::live();
        let (mut want, mut who, mut bad_until) = (vec![], vec![], 0.0);
        while w.now() < 1800.0 {
            if w.now() > bad_until {
                { let mut s = w.server(); s.offline = false; s.lose_replies = false; s.slow = 0.2; if s.signed_out { s.signed_out = false; drop(s); w.desk.signed_in(me()); } }
                let mut s = w.server();
                match dice.roll(12) { 0 => s.offline = true, 1 => s.lose_replies = true, 2 => s.slow = 8.0, 3 => s.signed_out = true, _ => {} }
                drop(s);
                bad_until = w.now() + 5.0 + dice.roll(60) as f64;
            }
            let speaker = [Speaker::Candidate, Speaker::Interviewer][dice.roll(2) as usize];
            w.desk.speaking(speaker);
            let text = format!("第 {} 句", want.len());
            w.say(&text, 1.0 + dice.roll(40) as f64 / 10.0);
            assert!(w.mic().on && w.page.phase == Phase::Listening && w.problem().is_none(), "中斷在 {} 秒：{:?}", w.now(), w.problem());
            want.push(text);
            who.push(speaker);
            // 有時候回頭改前面的句子
            if dice.roll(8) == 0 {
                let i = dice.roll(want.len() as u64) as usize;
                who[i] = Speaker::Unknown;
                let id = w.id(&want[i]);
                w.desk.fix(&id, Speaker::Unknown);
            }
        }
        { let mut s = w.server(); s.offline = false; s.lose_replies = false; s.signed_out = false; s.slow = 0.2; }
        w.desk.signed_in(me());
        w.desk.end();
        w.run(60.0);
        assert!(want.len() > 400);
        w.all_once(&want);
        assert_eq!(w.stored().iter().map(|l| l.speaker).collect::<Vec<_>>(), who, "說話者不對");
        assert_eq!((w.page.phase, w.page.waiting, w.shown().len(), w.mic().opens.len()), (Phase::Ended, 0, want.len(), 1));
        assert!(w.server().asks.len() < 2500, "送了 {} 次", w.server().asks.len());
        assert!(w.disk().bytes.is_none());
        w.page_is_true();
    }
}
