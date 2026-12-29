//! 線上會議：電腦的聲音是應徵者、麥克風是面試官，從收音到存檔都不能標錯；一路斷了另一路照常。約定在 CONTRACT.md「線上會議」。
//! 時間、聲音與伺服器都是假的。回音濾得掉多少、字對不對，看 tests/iv5.rs 與 desktop/REAL-DEVICE.md。
mod kit;
use interview_audio::Speaker::{Mine, Theirs};
use kit::{Dice, OTHER, ROOM, World, about, me, them};
use opensaid_live::{Access, Ask, Event, Lang, Phase, Sending, Speaker, Way, Why};
use Speaker::{Candidate, Interviewer, Unknown};

fn by(all: &[(&str, Speaker)]) -> Vec<(String, Speaker)> { all.iter().map(|(t, s)| (t.to_string(), *s)).collect() }
/// 畫面上每一句是誰說的，照時間
fn shown_by(w: &World) -> Vec<(String, Speaker)> {
    let mut l = w.page.lines.clone();
    l.sort_by_key(|l| l.line.start_ms);
    l.into_iter().map(|l| (l.line.text, l.line.speaker)).collect()
}
/// 正在說、還沒定稿的
fn saying(w: &World) -> Vec<(Speaker, &str)> { w.page.partials.iter().map(|p| (p.speaker, p.text.as_str())).collect() }

// ───── 開始

#[test]
fn asks_about_consent_first_and_starts_as_a_call_with_both_sides() {
    let mut w = World::new();
    w.server().slow = 0.5;
    w.desk.start_call(ROOM, Some("usb".into()), Lang::EnUs);
    w.settle();
    assert_eq!((w.page.phase, w.page.way), (Phase::Starting, Way::Call));
    assert!(w.mic().opens.is_empty(), "還不知道有沒有同意就開始收音");
    w.run(3.0);
    let asks: Vec<Ask> = w.server().asks.iter().map(|a| a.1.clone()).collect();
    assert_eq!(asks[..2].iter().map(about).collect::<Vec<_>>(), [("look", ROOM), ("start", ROOM)]);
    assert!(matches!(asks[1], Ask::Start { way: Way::Call, .. }), "公司那邊要記成線上會議");
    { let m = w.mic(); assert_eq!((m.ways.as_slice(), m.opens[0].0.as_deref(), m.opens[0].1), (&[Way::Call][..], Some("usb"), Lang::EnUs)); }
    assert_eq!((w.page.phase, w.sides()), (Phase::Listening, Some(("ok", "ok"))));
    w.page_is_true();
}

#[test]
fn face_to_face_is_as_before_and_needs_nothing_new() {
    let mut w = World::new();
    w.mic().sound = Some(Access::Denied);
    w.desk.start(ROOM, None, Lang::ZhTw);
    w.run(1.0);
    assert_eq!((w.page.phase, w.page.way, w.sides()), (Phase::Listening, Way::Room, None), "面對面不需要電腦聲音的權限");
    assert_eq!(w.mic().ways, [Way::Room]);
    assert_eq!(w.count(|a| matches!(a, Ask::Start { way: Way::Room, .. })), 1);
    w.run(200.0);
    assert_eq!((w.sides(), w.page.partials.len()), (None, 0));
}

#[test]
fn nothing_opens_without_consent_or_when_the_server_says_no() {
    for (code, set) in [("no_consent", (|s| s.room(ROOM).no_consent = true) as fn(&mut kit::Server)), ("no_call_consent", |s| s.room(ROOM).no_call = true), ("offline", |s| s.offline = true), ("no_interviews_left", |s| s.no_interviews_left = true), ("other_device", |s| s.taken = true)] {
        let mut w = World::new();
        set(&mut w.server());
        w.desk.start_call(ROOM, None, Lang::ZhTw);
        w.run(10.0);
        assert!(w.mic().opens.is_empty(), "{code}：電腦聲音和麥克風都不能開");
        assert_eq!((w.page.phase, w.problem(), w.sides()), (Phase::Idle, Some(code), None));
    }
}

#[test]
fn without_leave_to_hear_the_computer_nothing_starts_and_it_says_which_one() {
    for sound in [Access::Denied, Access::NotAsked] {
        let mut w = World::new();
        w.mic().sound = Some(sound);
        w.desk.start_call(ROOM, None, Lang::ZhTw);
        w.run(5.0);
        assert_eq!((w.page.phase, w.problem()), (Phase::Idle, Some("no_sound_permission")), "要和麥克風的權限分得出來");
        assert!(w.mic().opens.is_empty(), "不能默默只收麥克風");
        assert_eq!(w.count(|a| matches!(a, Ask::Start { .. })), 0, "還不能收就先不要開場");
        // 打開權限後，同一個按鈕就能開始
        w.mic().sound = None;
        w.desk.start_call(ROOM, None, Lang::ZhTw);
        w.run(2.0);
        assert_eq!((w.page.phase, w.problem()), (Phase::Listening, None));
    }
    let mut w = World::new();
    { let mut m = w.mic(); (m.access, m.sound) = (Some(Access::Denied), Some(Access::Denied)); }
    w.desk.start_call(ROOM, None, Lang::ZhTw);
    w.run(2.0);
    assert_eq!(w.problem(), Some("no_permission"), "兩個都沒有，先說麥克風");
}

// ───── 誰說的

#[test]
fn each_side_keeps_its_name_from_the_sound_to_the_record() {
    let mut w = World::call();
    // 面對面用的「現在誰在說話」在這裡不算數
    w.desk.speaking(Candidate);
    w.side_says(Mine, "請介紹自己", 3.0);
    w.desk.speaking(Interviewer);
    w.side_says(Theirs, "我做了五年", 4.0);
    w.side_says(Mine, "為什麼離開", 2.0);
    let want = by(&[("請介紹自己", Interviewer), ("我做了五年", Candidate), ("為什麼離開", Interviewer)]);
    assert_eq!(shown_by(&w), want);
    assert_eq!(w.page.speaking, Unknown, "線上會議不用選誰在說話");
    w.run(15.0);
    assert_eq!(w.stored_by(), want);
    assert_eq!(w.server().rooms[ROOM].fixes, 0, "一開始就要標對，不是事後才改");
    w.page_is_true();
}

#[test]
fn both_talking_at_once_are_two_lines_and_neither_wipes_the_other() {
    let mut w = World::call();
    w.run(6.0);
    let t = w.t();
    w.side_partial(Mine, "我想先問", t - 3.0, t);
    w.side_partial(Theirs, "不好意思我", t - 2.0, t);
    w.settle();
    let both = |w: &World| { let mut p: Vec<(Speaker, String)> = saying(w).into_iter().map(|(s, t)| (s, t.to_string())).collect(); p.sort_by_key(|p| p.1.clone()); p };
    assert_eq!(both(&w), [(Candidate, "不好意思我".into()), (Interviewer, "我想先問".into())]);
    assert_eq!(w.page.partial, "", "舊的欄位只給面對面用，不能同一句出現兩次");
    // 一邊定稿，另一邊正在說的還在
    w.side_settled(Theirs, "不好意思我剛才沒聽到", t - 2.0, t);
    w.settle();
    assert_eq!(saying(&w), [(Interviewer, "我想先問")]);
    w.side_partial(Mine, "我想先問你的", t - 3.0, t);
    w.settle();
    assert_eq!(saying(&w), [(Interviewer, "我想先問你的")]);
    w.side_settled(Mine, "我想先問你的上一份工作", t - 3.0, t + 0.5);
    w.settle();
    assert!(saying(&w).is_empty());
    w.run(15.0);
    // 開頭早的在前面，重疊的時間照實留著
    assert_eq!(w.stored_by(), by(&[("我想先問你的上一份工作", Interviewer), ("不好意思我剛才沒聽到", Candidate)]));
    let l = w.stored();
    assert!(l[1].start_ms < l[0].end_ms, "同時說話的時間不能被改成一前一後");
}

#[test]
fn what_turns_out_to_be_an_echo_leaves_the_screen_and_is_never_stored() {
    let mut w = World::call();
    w.run(5.0);
    let t = w.t();
    w.side_partial(Theirs, "我負責推薦系統", t - 2.0, t);
    w.side_partial(Mine, "我負責推薦", t - 1.8, t);
    w.settle();
    assert_eq!(saying(&w).len(), 2);
    // 元件認出是喇叭的回音：那一路送空字
    w.side_partial(Mine, "", t - 1.8, t);
    w.settle();
    assert_eq!(saying(&w), [(Candidate, "我負責推薦系統")], "只清掉麥克風那一路");
    w.desk.stop();
    w.run(5.0);
    assert_eq!(w.stored_by(), by(&[("我負責推薦系統", Candidate)]));
}

#[test]
fn a_correction_by_hand_wins_before_and_after_it_is_stored() {
    let mut w = World::call();
    w.side_says(Theirs, "其實是另一位面試官", 2.0);
    w.desk.fix(&w.id("其實是另一位面試官"), Interviewer);
    w.side_says(Theirs, "晚一點才改", 2.0);
    w.run(15.0);
    w.desk.fix(&w.id("晚一點才改"), Unknown);
    w.run(5.0);
    assert_eq!(w.stored_by(), by(&[("其實是另一位面試官", Interviewer), ("晚一點才改", Unknown)]));
    // 之後的照原本的規則，不會因為改過就跟著變
    w.side_says(Theirs, "後面這句", 2.0);
    assert_eq!(shown_by(&w)[2].1, Candidate);
}

#[test]
fn terms_are_put_right_on_both_sides() {
    let mut w = World::new();
    w.server().terms = vec!["Kubernetes".into()];
    w.desk.start_call(ROOM, None, Lang::ZhTw);
    w.run(2.0);
    let t = w.t();
    w.side_partial(Theirs, "用過 kubernetis", t - 1.0, t);
    w.settle();
    assert_eq!(saying(&w), [(Candidate, "用過 Kubernetes")]);
    w.side_says(Mine, "kubernetis 用多久", 2.0);
    w.side_says(Theirs, "kubernetis 三年", 2.0);
    assert_eq!(shown_by(&w), by(&[("Kubernetes 用多久", Interviewer), ("Kubernetes 三年", Candidate)]));
}

#[test]
fn stopping_keeps_the_unfinished_words_of_both_under_the_right_name() {
    let mut w = World::call();
    w.run(5.0);
    let t = w.t();
    w.side_partial(Theirs, "說到一半的回答", t - 3.0, t);
    w.side_partial(Mine, "說到一半的問題", t - 1.0, t);
    w.desk.stop();
    w.run(5.0);
    assert_eq!((w.page.phase, w.problem(), w.sides()), (Phase::Idle, None, None));
    assert!(saying(&w).is_empty());
    assert_eq!(w.stored_by(), by(&[("說到一半的回答", Candidate), ("說到一半的問題", Interviewer)]));
}

// ───── 其中一路

#[test]
fn one_side_lost_is_told_and_the_other_goes_on() {
    for (gone, stays, name, want) in [(Theirs, Mine, Interviewer, ("no_permission", "ok")), (Mine, Theirs, Candidate, ("ok", "no_device"))] {
        let mut w = World::call();
        w.side_says(gone, "斷掉之前說的", 2.0);
        let t = w.t();
        w.side_partial(gone, "說到一半", t, t + 0.5);
        w.hear(Event::Lost { speaker: gone, why: if gone == Theirs { Why::NoPermission } else { Why::NoDevice } });
        w.run(1.0);
        assert_eq!((w.page.phase, w.mic().on, w.sides()), (Phase::Listening, true, Some(want)), "{gone:?}：另一路要照常");
        w.side_says(stays, "另一路接著說", 2.0);
        w.run(100.0);
        assert_eq!(w.sides(), Some(want), "過了多久都要看得到是哪一路、為什麼；不能變成只是沒聲音");
        let said = if gone == Theirs { Candidate } else { Interviewer };
        // 停掉的那一路說到一半的字不能丟，也不能一直掛在「正在說」
        assert!(saying(&w).is_empty());
        assert_eq!(w.stored_by().into_iter().filter(|l| l.0 != "另一路接著說").collect::<Vec<_>>(), by(&[("斷掉之前說的", said), ("說到一半", said)]));
        // 電腦的聲音斷了，喇叭放出來的應徵者會從麥克風進來：分不出是誰。麥克風斷了則不影響
        assert!(w.stored_by().contains(&("另一路接著說".into(), if gone == Theirs { Unknown } else { name })));
        // 停止再開始就重新接兩路
        w.desk.stop();
        w.run(2.0);
        w.desk.start_call(ROOM, None, Lang::ZhTw);
        w.run(2.0);
        assert_eq!((w.sides(), w.problem()), (Some(("ok", "ok")), None));
        w.side_says(Mine, "接回來之後", 1.0);
        w.side_partial(Mine, "正在問", w.t(), w.t() + 0.2);
        w.settle();
        assert_eq!((shown_by(&w).last().unwrap().1, saying(&w)[0].0), (Interviewer, Interviewer), "恢復後照常標面試官");
    }
}

#[test]
fn once_the_computer_goes_silent_the_microphone_may_be_anyone() {
    let mut w = World::call();
    w.side_says(Mine, "斷掉前就說完", 2.0);
    w.run(1.0);
    let t = w.t();
    w.side_partial(Mine, "說到一半時斷的", t - 0.3, t);
    w.settle();
    assert_eq!(saying(&w), [(Interviewer, "說到一半時斷的")]);
    w.hear(Event::Lost { speaker: Theirs, why: Why::NoDevice });
    w.settle();
    assert_eq!(saying(&w), [(Unknown, "說到一半時斷的")], "正在說的也要馬上改，不能先寫面試官再變");
    // 斷掉之前就說完、只是晚一點才定稿的，還分得出來
    w.side_settled(Mine, "晚定稿的", t - 0.9, t - 0.4);
    w.run(1.0);
    w.side_settled(Mine, "說到一半時斷的話", t - 0.3, t + 1.0);
    w.settle();
    w.side_says(Mine, "喇叭放出來的回答", 2.0);
    w.desk.fix(&w.id("喇叭放出來的回答"), Candidate);
    w.run(15.0);
    assert_eq!(w.stored_by(), by(&[("斷掉前就說完", Interviewer), ("晚定稿的", Interviewer), ("說到一半時斷的話", Unknown), ("喇叭放出來的回答", Candidate)]), "斷掉之前的不改，之後的標不確定，還是能自己改");
}

#[test]
fn both_lost_stops_and_says_so() {
    for (first, last, code) in [
        ((Mine, Why::NoDevice), (Theirs, Why::NoPermission), "no_sound_permission"),
        ((Mine, Why::NoDevice), (Theirs, Why::NoDevice), "no_sound_device"),
        ((Theirs, Why::NoPermission), (Mine, Why::NoDevice), "no_device"),
        ((Theirs, Why::NoPermission), (Mine, Why::NoPermission), "no_permission"),
        ((Mine, Why::NoModel), (Theirs, Why::NoModel), "no_model"),
        ((Theirs, Why::Failed("x".into())), (Mine, Why::Failed("x".into())), "hearing_failed"),
    ] {
        let mut w = World::call();
        w.side_says(Theirs, "先前的話", 2.0);
        w.hear(Event::Lost { speaker: first.0, why: first.1.clone() });
        w.run(3.0);
        assert!(w.mic().on);
        w.hear(Event::Lost { speaker: last.0, why: last.1.clone() });
        w.run(3.0);
        assert_eq!((w.mic().on, w.page.phase, w.problem(), w.sides()), (false, Phase::Idle, Some(code), None), "{first:?} {last:?}");
        w.run(15.0);
        assert_eq!(w.stored_texts(), ["先前的話"]);
    }
}

#[test]
fn a_side_that_never_opens_means_the_call_did_not_start() {
    for (side, why, code) in [
        (Theirs, Why::NoPermission, "no_sound_permission"), (Theirs, Why::NoDevice, "no_sound_device"), (Theirs, Why::Failed("x".into()), "hearing_failed"),
        (Mine, Why::NoPermission, "no_permission"), (Mine, Why::NoDevice, "no_device"),
    ] {
        let mut w = World::new();
        w.mic().dead = vec![(side, why.clone())];
        w.mic().last_words = vec![Event::Final { speaker: if side == Mine { Theirs } else { Mine }, text: "關掉時才定稿".into(), span: kit::span(0.0, 0.1) }];
        w.desk.start_call(ROOM, None, Lang::ZhTw);
        for _ in 0..30 { w.step(); assert_ne!(w.page.phase, Phase::Listening, "{side:?} {why:?}：只有一路，不能說在收音"); }
        assert_eq!((w.mic().on, w.page.phase, w.problem(), w.sides()), (false, Phase::Idle, Some(code), None), "{side:?} {why:?}：兩路都要關");
        assert_eq!((w.page.lines.len(), w.desk.unsent(), w.stored().len()), (0, 0, 0), "沒有開始就沒有字");
        // 公司那邊已經開始了：改用面對面接著同一場，時間不重來
        w.mic().dead.clear();
        let began = w.server().rooms[ROOM].started;
        assert!(began.is_some());
        w.desk.start(ROOM, None, Lang::ZhTw);
        w.run(1.0);
        assert_eq!((w.page.phase, w.problem(), w.page.way), (Phase::Listening, None, Way::Room));
        w.say("改用面對面", 1.0);
        w.run(15.0);
        assert_eq!(w.stored_texts(), ["改用面對面"]);
        assert_eq!(w.server().rooms[ROOM].started, began);
    }
}

#[test]
fn it_is_starting_until_both_sides_are_ready() {
    for (late, first) in [(Theirs, Mine), (Mine, Theirs)] {
        let mut w = World::new();
        w.mic().wait = vec![late];
        w.desk.start_call(ROOM, None, Lang::ZhTw);
        w.run(2.0);
        w.side_partial(first, "太早", 0.5, 1.0);
        w.settle();
        assert_eq!((w.page.phase, w.sides(), saying(&w).len()), (Phase::Starting, None, 0), "還有一路沒準備好");
        w.side_settled(first, "太早說的", 0.5, 1.0);
        w.run(20.0);
        assert!(w.page.lines.is_empty() && w.stored().is_empty(), "還沒開始就不留字");
        w.hear(Event::Ready(late));
        w.settle();
        assert_eq!((w.page.phase, w.sides()), (Phase::Listening, Some(("ok", "ok"))));
        w.side_says(first, "開始之後", 1.0);
        w.run(15.0);
        assert_eq!(w.stored_texts(), ["開始之後"]);
        // 等到一半才說不行，也一樣不算開始
        w.desk.stop();
        w.run(1.0);
        w.desk.start_call(ROOM, None, Lang::ZhTw);
        w.run(3.0);
        w.hear(Event::Lost { speaker: late, why: Why::NoModel });
        w.run(1.0);
        assert_eq!((w.mic().on, w.page.phase, w.problem()), (false, Phase::Idle, Some("no_model")));
    }
}

#[test]
fn a_side_nobody_hears_is_mentioned_within_30_seconds_and_taken_back_when_it_speaks() {
    let mut w = World::call();
    w.run(20.0);
    assert_eq!(w.sides(), Some(("ok", "ok")), "開始沒多久就說會嚇到人");
    // 空字（回音、空白）不算聽到
    let t = w.t();
    w.side_partial(Mine, "", t - 1.0, t);
    w.side_settled(Theirs, "  ", t - 1.0, t);
    w.until(11.5, "說兩邊都還沒聽到", |w| w.sides() == Some(("quiet", "quiet")));
    assert_eq!((w.page.phase, w.problem(), w.mic().on), (Phase::Listening, None, true), "只是提醒，不停止收音");
    let t = w.t();
    w.side_partial(Theirs, "喂", t - 0.5, t);
    w.settle();
    assert_eq!(w.sides(), Some(("ok", "quiet")), "一有字就收掉，不用等定稿");
    w.side_says(Mine, "聽得到", 1.0);
    assert_eq!(w.sides(), Some(("ok", "ok")));
    w.page_is_true();
}

#[test]
fn later_the_candidate_may_listen_for_a_while_and_the_interviewer_for_as_long_as_it_takes() {
    let mut w = World::call();
    w.side_says(Theirs, "你好", 1.0);
    w.side_says(Mine, "你好我先介紹公司", 3.0);
    w.run(150.0);
    assert_eq!(w.sides(), Some(("ok", "ok")), "面試官在介紹公司，對方安靜兩分半是正常的");
    w.until(45.0, "三分鐘沒有對方的聲音", |w| w.sides() == Some(("quiet", "ok")));
    w.side_says(Theirs, "了解", 1.0);
    assert_eq!(w.sides(), Some(("ok", "ok")));
    for _ in 0..30 { w.side_says(Theirs, "回答很長", 20.0); }
    assert_eq!(w.sides(), Some(("ok", "ok")), "面試官只是在聽");
}

// ───── 換語言：兩路各換各的

#[test]
fn each_side_changes_the_language_for_its_own_words_only() {
    let mut w = World::call();
    w.side_says(Theirs, "對方一", 3.0);
    w.side_says(Mine, "我一", 3.0);
    w.side_says(Theirs, "對方二", 3.0);
    w.side_says(Mine, "我二", 3.0);
    let from = w.t() - 6.05;
    w.desk.set_lang(Lang::EnUs);
    w.run(1.0);
    let t = w.t();
    w.side_partial(Mine, "我正在說", t - 0.5, t);
    w.hear(Event::Lang { speaker: Theirs, lang: Lang::EnUs, from });
    w.side_settled(Theirs, "theirs two", from + 0.05, from + 3.0);
    w.settle();
    assert_eq!(shown_by(&w), by(&[("對方一", Candidate), ("我一", Interviewer), ("theirs two", Candidate), ("我二", Interviewer)]), "對方換好了，不能連我的字一起作廢");
    assert_eq!(saying(&w), [(Interviewer, "我正在說")]);
    assert_eq!(w.page.lang, "zh-TW", "還有一路沒換好");
    // 我這一路追了 14 秒：會作廢的字一直不能送
    w.run(14.0);
    assert!(!w.stored_texts().contains(&"我二".into()), "還可能作廢的字先送出去了，收不回來");
    w.hear(Event::Lang { speaker: Mine, lang: Lang::EnUs, from: from + 3.0 });
    w.side_settled(Mine, "mine two", from + 3.05, from + 6.0);
    w.settle();
    assert_eq!(w.page.lang, "en-US");
    w.run(20.0);
    assert_eq!(w.stored_by(), by(&[("對方一", Candidate), ("我一", Interviewer), ("theirs two", Candidate), ("mine two", Interviewer)]));
    w.page_is_true();
}

#[test]
fn if_one_side_cannot_change_both_go_back_and_any_choice_still_works() {
    for (ok, bad) in [(Theirs, Mine), (Mine, Theirs)] {
        for first in [true, false] {
            let mut w = World::call();
            w.desk.set_lang(Lang::EnUs);
            w.run(1.0);
            let good = Event::Lang { speaker: ok, lang: Lang::EnUs, from: w.t() };
            if first { w.hear(good.clone()); w.settle(); }
            w.hear(Event::LangFailed { speaker: bad, lang: Lang::EnUs });
            if !first { w.hear(good); }
            w.settle();
            assert_eq!(w.mic().langs, [Lang::EnUs, Lang::ZhTw], "不能一路英文、一路中文：自己要求兩路都換回來");
            for s in [ok, bad] { w.hear(Event::Lang { speaker: s, lang: Lang::ZhTw, from: w.t() }); }
            w.run(1.0);
            assert_eq!((w.problem(), w.page.lang, w.page.phase, w.mic().on), (Some("lang_failed"), "zh-TW", Phase::Listening, true), "換回來了還是要說沒換成；收音不停");
            assert_eq!(w.mic().langs.len(), 2, "不能自己一直換");
            w.side_says(ok, "照常", 2.0);
            w.run(15.0);
            assert_eq!(w.stored_texts(), ["照常"]);
            // 再選一次原本的、再選一次新的，都要送出去，提醒也要收掉
            for (n, (lang, name)) in [(Lang::ZhTw, "zh-TW"), (Lang::EnUs, "en-US")].into_iter().enumerate() {
                w.desk.set_lang(lang);
                w.settle();
                assert_eq!(w.mic().langs.len(), 3 + n);
                assert_eq!(w.problem(), None);
                for s in [Theirs, Mine] { w.hear(Event::Lang { speaker: s, lang, from: w.t() }); }
                w.settle();
                assert_eq!((w.problem(), w.page.lang), (None, name));
            }
        }
    }
}

#[test]
fn going_back_that_fails_or_is_overtaken_does_not_go_round_in_circles() {
    let mut w = World::call();
    w.desk.set_lang(Lang::EnUs);
    w.settle();
    for lang in [Lang::EnUs, Lang::ZhTw] { for s in [Theirs, Mine] { w.hear(Event::LangFailed { speaker: s, lang }); } w.settle(); }
    w.run(5.0);
    assert_eq!(w.mic().langs.len(), 2, "換回來也不成就停在這裡，等人再選");
    assert_eq!((w.problem(), w.page.lang), (Some("lang_failed"), "zh-TW"));
    w.side_says(Mine, "字還是要送", 1.0);
    w.run(15.0);
    assert_eq!(w.stored_texts(), ["字還是要送"]);
    // 正在換回來時又選了新的：以人選的為準
    w.desk.set_lang(Lang::EnUs);
    w.settle();
    w.hear(Event::LangFailed { speaker: Mine, lang: Lang::EnUs });
    w.settle();
    w.desk.set_lang(Lang::EnUs);
    w.settle();
    w.hear(Event::Lang { speaker: Theirs, lang: Lang::ZhTw, from: w.t() });
    for s in [Theirs, Mine] { w.hear(Event::Lang { speaker: s, lang: Lang::EnUs, from: w.t() }); }
    w.settle();
    assert_eq!((w.problem(), w.page.lang), (None, "en-US"));
    assert_eq!(w.mic().langs.len(), 5);
}

#[test]
fn a_lost_side_is_not_waited_for_when_the_language_changes() {
    for before in [true, false] {
        let mut w = World::call();
        let lose = |w: &mut World| { w.hear(Event::Lost { speaker: Mine, why: Why::NoDevice }); w.settle(); };
        if before { lose(&mut w); }
        w.desk.set_lang(Lang::EnUs);
        w.settle();
        let t = w.t();
        w.hear(Event::Lang { speaker: Theirs, lang: Lang::EnUs, from: t });
        w.settle();
        if !before { lose(&mut w); }
        assert_eq!(w.page.lang, "en-US");
        w.side_says(Theirs, "still here", 2.0);
        w.run(15.0);
        assert_eq!(w.stored_texts(), ["still here"], "等一路已經不在的，字會永遠送不出去");
    }
}

/// 這一路說了 25 秒還沒定稿；回傳從第幾秒開始
fn long_open(w: &mut World, side: interview_audio::Speaker, text: &str) -> f64 {
    let from = w.t();
    w.run(25.0);
    w.side_partial(side, text, from, w.t());
    w.settle();
    from
}
/// 換好了，接著是新語言的整句
fn heard_again(w: &mut World, side: interview_audio::Speaker, lang: Lang, from: f64, text: &str, end: f64) {
    w.hear(Event::Lang { speaker: side, lang, from });
    w.side_settled(side, text, from, end);
    w.settle();
}
fn who(side: interview_audio::Speaker) -> Speaker { if side == Theirs { Candidate } else { Interviewer } }

#[test]
fn a_long_sentence_on_one_side_is_replaced_once_whichever_side_changes_first() {
    for (long, other) in [(Theirs, Mine), (Mine, Theirs)] {
        for long_first in [true, false] {
            let mut w = World::call();
            w.side_says(other, "早就說完的", 3.0);
            let from = w.t();
            w.run(22.5);
            w.side_says(other, "插話", 1.5);
            w.run(1.0);
            w.side_partial(long, "很長的一句", from, w.t());
            w.settle();
            w.desk.set_lang(Lang::EnUs);
            w.run(2.0);
            let end = w.t();
            w.side_settled(long, "很長的一句舊的", from, end);
            w.settle();
            assert_eq!(shown_by(&w), by(&[("早就說完的", who(other)), ("很長的一句舊的", who(long)), ("插話", who(other))]), "畫面照樣馬上看得到");
            w.run(4.0);
            for turn in [long_first, !long_first] {
                assert_eq!(w.stored_texts(), ["早就說完的"], "還可能作廢的先送出去了");
                if turn { heard_again(&mut w, long, Lang::EnUs, from, "one long sentence", end); }
                else { heard_again(&mut w, other, Lang::EnUs, from + 22.5, "cut in", from + 24.0); }
                if turn == long_first {
                    let want = if turn { [("one long sentence", long), ("插話", other)] } else { [("很長的一句舊的", long), ("cut in", other)] };
                    assert_eq!(w.shown(), ["早就說完的", want[0].0, want[1].0], "一路換好，不能動到另一路的字");
                    assert_eq!(w.page.lang, "zh-TW");
                    w.run(1.0);
                }
            }
            assert_eq!(w.page.lang, "en-US");
            w.run(15.0);
            assert_eq!(w.stored_by(), by(&[("早就說完的", who(other)), ("one long sentence", who(long)), ("cut in", who(other))]));
            w.page_is_true();
        }
    }
}

#[test]
fn a_long_sentence_is_kept_once_in_the_right_version_when_one_side_fails_and_both_go_back() {
    for (long, other) in [(Theirs, Mine), (Mine, Theirs)] {
        // 長句那一路：先換成了、另一路先失敗、自己失敗
        for how in ["changed", "overtaken", "failed"] {
            let mut w = World::call();
            let from = long_open(&mut w, long, "很長的一句");
            w.desk.set_lang(Lang::EnUs);
            w.run(2.0);
            let end = w.t();
            w.side_settled(long, "很長的一句舊的", from, end);
            w.run(4.0);
            match how {
                "changed" => {
                    // 英文也還沒定稿，另一路就失敗了：換回來時又從頭重聽
                    w.hear(Event::Lang { speaker: long, lang: Lang::EnUs, from });
                    w.side_partial(long, "one long", from, end);
                    w.settle();
                    assert_eq!((w.page.lines.len(), saying(&w)), (0, vec![(who(long), "one long")]));
                    w.hear(Event::LangFailed { speaker: other, lang: Lang::EnUs });
                }
                "overtaken" => w.hear(Event::LangFailed { speaker: other, lang: Lang::EnUs }),
                _ => { w.hear(Event::Lang { speaker: other, lang: Lang::EnUs, from: w.t() }); w.hear(Event::LangFailed { speaker: long, lang: Lang::EnUs }); }
            }
            w.settle();
            assert_eq!(w.mic().langs, [Lang::EnUs, Lang::ZhTw]);
            w.hear(Event::Lang { speaker: other, lang: Lang::ZhTw, from: w.t() });
            w.settle();
            let want = if how == "changed" {
                w.side_settled(long, "one long sentence", from, end);
                w.settle();
                assert_eq!(w.shown(), ["one long sentence"], "畫面照樣馬上看得到");
                w.run(5.0);
                assert!(w.stored().is_empty(), "換回來還會重聽，英文那一版不能先送");
                heard_again(&mut w, long, Lang::ZhTw, from, "很長的一句重聽的", end);
                "很長的一句重聽的"
            } else {
                assert!(w.stored().is_empty(), "還沒有答案就送了");
                w.hear(Event::Lang { speaker: long, lang: Lang::ZhTw, from: w.t() });
                w.settle();
                "很長的一句舊的"
            };
            w.run(3.0);
            assert_eq!(w.stored_by(), by(&[(want, who(long))]), "{how}");
            assert_eq!((w.shown(), w.page.lang, w.problem()), (vec![want.to_string()], "zh-TW", Some("lang_failed")));
            w.page_is_true();
        }
    }
}

#[test]
fn a_long_sentence_on_a_side_lost_during_a_change_is_kept_once() {
    for (long, other) in [(Theirs, Mine), (Mine, Theirs)] {
        for (settled, other_first) in [(true, true), (true, false), (false, true), (false, false)] {
            let mut w = World::call();
            let from = long_open(&mut w, long, "很長的一句");
            w.desk.set_lang(Lang::EnUs);
            w.run(2.0);
            if settled { w.side_settled(long, "很長的一句", from, w.t()); }
            w.run(4.0);
            // 另一路的 from 比長句早也不關它的事
            let done = |w: &mut World| { w.hear(Event::Lang { speaker: other, lang: Lang::EnUs, from: from - 0.5 }); w.settle(); };
            if other_first { done(&mut w); }
            w.hear(Event::Lost { speaker: long, why: Why::NoDevice });
            w.settle();
            assert_eq!(shown_by(&w), by(&[("很長的一句", who(long))]), "說到一半斷了也要馬上留在畫面上");
            if !other_first { w.run(1.0); done(&mut w); }
            assert_eq!(w.page.lang, "en-US");
            w.run(3.0);
            assert_eq!(w.stored_by(), by(&[("很長的一句", who(long))]));
            w.page_is_true();
        }
    }
}

#[test]
fn a_long_sentence_is_kept_once_when_a_language_is_asked_for_again_before_the_first_is_done() {
    for (long, other) in [(Theirs, Mine), (Mine, Theirs)] {
        // 同一種再按一次；還沒換好就切回來；長句那一路換好了才切回來
        for how in ["same", "back", "back_after_long"] {
            let mut w = World::call();
            let from = long_open(&mut w, long, "很長的一句");
            w.desk.set_lang(Lang::EnUs);
            w.run(2.0);
            let end = w.t();
            w.side_settled(long, "很長的一句舊的", from, end);
            w.run(4.0);
            if how == "back_after_long" {
                w.hear(Event::Lang { speaker: long, lang: Lang::EnUs, from });
                w.side_partial(long, "one long", from, end);
                w.settle();
            }
            let to = if how == "same" { Lang::EnUs } else { Lang::ZhTw };
            w.desk.set_lang(to);
            if how == "back_after_long" { w.side_settled(long, "one long sentence", from, end); }
            w.settle();
            assert_eq!(w.shown(), [if how == "back_after_long" { "one long sentence" } else { "很長的一句舊的" }]);
            w.run(4.0);
            assert!(w.stored().is_empty(), "{how}：還沒換好就先送了");
            w.hear(Event::Lang { speaker: other, lang: to, from: w.t() });
            w.run(1.0);
            assert!(w.stored().is_empty(), "{how}：長句那一路還沒換好");
            let want = match how {
                "same" => { heard_again(&mut w, long, to, from, "one long sentence", end); "one long sentence" }
                "back" => { w.hear(Event::Lang { speaker: long, lang: to, from: w.t() }); "很長的一句舊的" }
                _ => { heard_again(&mut w, long, to, from, "很長的一句重聽的", end); "很長的一句重聽的" }
            };
            w.run(3.0);
            assert_eq!(w.stored_by(), by(&[(want, who(long))]), "{how}");
            assert_eq!((w.shown(), w.page.lang), (vec![want.to_string()], if to == Lang::EnUs { "en-US" } else { "zh-TW" }));
            w.page_is_true();
        }
    }
}

#[test]
fn a_long_sentence_settled_before_the_change_is_not_held_by_a_change_that_is_stuck() {
    for (long, other) in [(Theirs, Mine), (Mine, Theirs)] {
        let mut w = World::call();
        let from = long_open(&mut w, long, "很長的一句");
        w.server().offline = true;
        w.side_settled(long, "很長的一句", from, w.t());
        w.settle();
        w.side_says(other, "剛說的", 0.5);
        w.desk.set_lang(Lang::EnUs);
        w.settle();
        w.server().well();
        w.until(3.0, "換語言前就定稿的長句送出去", |w| !w.stored().is_empty());
        // 只有一路換好也一樣還在等：最後 10 秒內的照樣不能送
        w.hear(Event::Lang { speaker: long, lang: Lang::EnUs, from: w.t() });
        w.run(14.0);
        assert_eq!(w.stored_texts(), ["很長的一句"]);
        w.hear(Event::Lang { speaker: other, lang: Lang::EnUs, from: w.t() });
        w.run(3.0);
        assert_eq!(w.stored_by(), by(&[("很長的一句", who(long)), ("剛說的", who(other))]));
        w.page_is_true();
    }
}

#[test]
fn a_long_sentence_is_sent_once_when_listening_stops_before_the_change_is_done() {
    for (long, other) in [(Theirs, Mine), (Mine, Theirs)] {
        // 停止前定稿、停止後才定稿、一直沒定稿
        for how in ["before", "after", "never"] {
            for other_done in [false, true] {
                let mut w = World::call();
                let from = long_open(&mut w, long, "很長的一句");
                w.desk.set_lang(Lang::EnUs);
                w.run(2.0);
                let last = Event::Final { speaker: long, text: "很長的一句".into(), span: kit::span(from, w.t()) };
                match how { "before" => w.hear(last), "after" => w.mic().last_words.push(last), _ => {} }
                if other_done { w.hear(Event::Lang { speaker: other, lang: Lang::EnUs, from: w.t() }); }
                w.run(4.0);
                assert!(w.stored().is_empty(), "還沒換好就先送了");
                w.desk.stop();
                w.settle();
                w.run(3.0);
                assert_eq!((w.page.phase, w.shown()), (Phase::Idle, vec!["很長的一句".to_string()]));
                assert_eq!(w.stored_by(), by(&[("很長的一句", who(long))]), "{how}");
                w.page_is_true();
            }
        }
    }
}

// ───── 中斷：和面對面一樣，而且名字不能變

#[test]
fn an_outage_a_crash_and_a_replay_change_nobodys_name() {
    let mut w = World::call();
    w.server().lose_replies = true;
    w.side_says(Theirs, "回覆沒收到", 2.0);
    w.side_says(Mine, "我也是", 2.0);
    w.run(14.0);
    { let mut s = w.server(); s.lose_replies = false; s.offline = true; }
    w.side_says(Theirs, "斷線時的回答", 2.0);
    w.side_says(Mine, "斷線時的問題", 2.0);
    w.run(20.0);
    assert_eq!((w.page.phase, w.page.sending, w.page.waiting), (Phase::Listening, Sending::Offline, 4));
    w.crash();
    assert_eq!((w.page.phase, w.sides()), (Phase::Idle, None), "重開不會自己收音");
    w.run(3.0);
    w.server().offline = false;
    let want = by(&[("回覆沒收到", Candidate), ("我也是", Interviewer), ("斷線時的回答", Candidate), ("斷線時的問題", Interviewer)]);
    w.until(40.0, "全部補送", |w| w.desk.unsent() == 0);
    assert_eq!(w.stored_by(), want);
    assert!(w.disk().bytes.is_none());
}

#[test]
fn a_withdrawal_closes_both_sides_and_drops_what_was_not_stored() {
    let mut w = World::call();
    w.side_says(Theirs, "存過的", 2.0);
    w.run(13.0);
    w.side_says(Theirs, "還沒存一", 1.0);
    w.side_says(Mine, "還沒存二", 1.0);
    let t = w.t();
    w.side_partial(Theirs, "正在說", t - 0.5, t);
    w.settle();
    w.server().room(ROOM).no_consent = true;
    w.until(10.0, "停止收音", |w| !w.mic().on);
    w.run(1.0);
    assert_eq!((w.problem(), w.page.dropped, saying(&w).len(), w.sides()), (Some("no_consent"), 2, 0, None));
    w.run(20.0);
    assert_eq!(w.stored_texts(), ["存過的"]);
    assert!(w.disk().bytes.is_none());
}

// ───── 線上會議另外同意

#[test]
fn withdrawing_only_the_call_stops_it_within_seconds_and_face_to_face_goes_on() {
    let mut w = World::live();
    w.say("面對面先說的", 1.0);
    w.desk.stop();
    w.run(1.0);
    w.desk.start_call(ROOM, None, Lang::ZhTw);
    w.run(1.0);
    w.side_says(Theirs, "線上存過的", 1.0);
    w.run(15.0);
    w.side_says(Theirs, "線上還沒存", 1.0);
    w.side_partial(Mine, "正在說", w.t() - 0.5, w.t());
    w.mic().last_words = vec![Event::Final { speaker: Theirs, text: "關掉時才定稿".into(), span: kit::span(17.0, 18.0) }];
    w.settle();
    w.server().room(ROOM).no_call = true;
    w.until(10.0, "停止收音", |w| !w.mic().on);
    w.run(1.0);
    assert_eq!((w.page.phase, w.problem(), w.page.dropped, saying(&w).len()), (Phase::Idle, Some("no_call_consent"), 1, 0));
    assert_eq!(w.shown(), ["面對面先說的", "線上存過的"], "存過的還看得到");
    // 不能再開線上會議，面對面照常
    w.desk.start_call(ROOM, None, Lang::ZhTw);
    w.run(3.0);
    assert_eq!((w.page.phase, w.problem()), (Phase::Idle, Some("no_call_consent")));
    assert_eq!(w.mic().opens.len(), 2);
    w.desk.start(ROOM, None, Lang::ZhTw);
    w.run(1.0);
    w.say("改用面對面", 1.0);
    w.run(20.0);
    assert_eq!((w.page.phase, w.problem()), (Phase::Listening, None), "面對面不受這項同意影響");
    assert_eq!(w.stored_texts(), ["面對面先說的", "線上存過的", "改用面對面"]);
    assert!(w.disk().bytes.is_none());
    w.page_is_true();
}

#[test]
fn every_line_says_how_it_was_heard_also_after_a_restart() {
    let mut w = World::call();
    w.server().offline = true;
    w.side_says(Theirs, "線上", 1.0);
    w.desk.stop();
    w.run(1.0);
    w.crash();
    w.server().offline = false;
    w.desk.start(ROOM, None, Lang::ZhTw);
    w.run(1.0);
    w.say("面對面", 1.0);
    w.run(20.0);
    assert_eq!(w.stored().iter().map(|l| (l.text.as_str(), l.way)).collect::<Vec<_>>(), [("線上", Some(Way::Call)), ("面對面", Some(Way::Room))]);
}

#[test]
fn whoever_learns_it_first_only_what_was_heard_online_is_dropped() {
    // 送字或改說話者先被拒絕、或重開之後才查到：線上的刪、面對面的送、不能一直猛送
    for how in ["save", "speaker", "crash", "room"] {
        let mut w = World::call();
        w.side_says(Theirs, "線上存過的", 1.0);
        w.run(14.0);
        w.server().offline = true;
        w.side_says(Mine, "線上還沒存", 1.0);
        w.desk.stop();
        w.run(1.0);
        if how == "speaker" { w.desk.fix(&w.id("線上存過的"), Unknown); }
        w.server().room(ROOM).no_call = true;
        if how == "crash" { w.crash(); }
        w.server().offline = false;
        let before = w.server().asks.len();
        if how == "room" {
            w.desk.start(ROOM, None, Lang::ZhTw);
            w.run(1.0);
            w.say("面對面", 1.0);
        }
        w.run(20.0);
        if how == "room" { assert_eq!((w.page.phase, w.page.dropped), (Phase::Listening, 1), "丟掉幾句要說，面對面不停"); }
        let mut want = vec![("線上存過的", Candidate)];
        if how == "room" { want.push(("面對面", Unknown)); }
        assert_eq!(w.stored_by(), by(&want), "{how}");
        assert_eq!((w.desk.unsent(), w.disk().bytes.is_none()), (0, true), "{how}：電腦上的檔案也要刪");
        assert!(w.server().asks.len() - before < 12, "{how}：一直猛送");
    }
}

#[test]
fn words_kept_by_an_older_app_follow_the_way_of_the_interview() {
    for (way, kept) in [(Way::Call, 0), (Way::Room, 1)] {
        let mut w = World::new();
        let old = serde_json::json!({ "left": [{ "who": me(), "ends": [], "items": [
            { "interview": ROOM, "line": { "client_id": "33333333-3333-4333-8333-333333333333", "speaker": "unknown", "text": "升級前", "start_ms": 0, "end_ms": 900 }, "saved": false, "at": 1_800_000_000u64, "patch": false }] }] });
        w.disk().bytes = Some(old.to_string().into_bytes());
        { let mut s = w.server(); let r = s.room(ROOM); (r.status, r.started, r.way, r.no_call) = ("live".into(), Some(kit::epoch()), Some(way), true); }
        w.crash();
        w.run(20.0);
        assert_eq!((w.stored().len(), w.desk.unsent()), (kept, 0), "{way:?}");
    }
}

#[test]
fn two_minutes_without_an_answer_about_consent_stop_the_call_but_not_face_to_face() {
    for how in ["offline", "signed_out", "lose_replies"] {
        let set = |w: &World, on: bool| { let mut s = w.server(); match how { "offline" => s.offline = on, "signed_out" => s.signed_out = on, _ => s.lose_replies = on } };
        let mut w = World::call();
        w.run(10.0);
        set(&w, true);
        w.run(100.0);
        assert!(w.mic().on, "{how}：還沒兩分鐘");
        set(&w, false);
        if how == "signed_out" { w.desk.signed_in(me()); }
        w.run(8.0);
        set(&w, true);
        w.run(100.0);
        assert!(w.mic().on, "{how}：中間問到過就要重新算");
        w.side_says(Theirs, "斷線時說的", 1.0);
        w.until(25.0, "停止收音", |w| !w.mic().on);
        w.run(1.0);
        assert_eq!((w.page.phase, w.problem(), w.page.dropped, w.page.waiting), (Phase::Idle, Some("consent_unknown"), 0, 1), "{how}：字留著");
        set(&w, false);
        w.crash();
        w.run(20.0);
        assert_eq!(w.stored_texts(), ["斷線時說的"], "{how}：連上就補送");
        assert!(!w.mic().on, "{how}：不自己再收音");

        let mut w = World::live();
        set(&w, true);
        w.run(400.0);
        assert!(w.mic().on, "{how}：面對面照舊一直收");
        assert_eq!((w.page.phase, w.problem()), (Phase::Listening, None));
    }
}

#[test]
fn signed_out_closed_and_taken_over_stop_both_sides() {
    // 被登出：字留著，同一個人登入才送
    let mut w = World::call();
    w.side_says(Theirs, "登出前", 1.0);
    w.server().revoked = true;
    w.until(6.0, "停止收音", |w| !w.mic().on);
    w.run(1.0);
    assert_eq!((w.problem(), w.page.sending, w.sides(), w.desk.unsent()), (Some("revoked"), Sending::SignedOut, None, 1));
    w.server().revoked = false;
    w.desk.signed_in(me());
    w.run(15.0);
    assert_eq!(w.stored_by(), by(&[("登出前", Candidate)]));
    assert!(!w.mic().on, "不會自己再收");
    // 結案：不能再記錄，沒存的刪掉
    let mut w = World::call();
    w.side_says(Mine, "結案前", 1.0);
    w.server().room(ROOM).close();
    w.until(20.0, "停止收音", |w| !w.mic().on);
    w.run(10.0);
    assert_eq!((w.desk.unsent(), w.stored().len()), (0, 0));
    // 另一台接手
    let mut w = World::call();
    w.side_says(Mine, "接手前", 1.0);
    w.server().took_over = true;
    w.until(6.0, "停止收音", |w| !w.mic().on);
    w.run(15.0);
    assert_eq!((w.problem(), w.stored_by()), (Some("taken_over"), by(&[("接手前", Interviewer)])));
    // 換人登入：最後幾句是原本那個人的
    let mut w = World::call();
    w.mic().last_words = vec![Event::Final { speaker: Theirs, text: "最後一句".into(), span: kit::span(0.2, 0.9) }];
    w.desk.signed_in(them());
    w.run(2.0);
    assert_eq!((w.mic().on, w.page.lines.len(), w.page.partials.len(), w.page.others), (false, 0, 0, 1));
}

#[test]
fn while_listening_it_says_so_and_sleep_stops_both() {
    let mut w = World::call();
    w.run(12.0);
    assert!(w.count(|a| matches!(a, Ask::Look { listening: true, .. })) >= 2, "公司要知道這台還在收");
    w.sleep(60.0);
    w.run(1.0);
    assert_eq!((w.mic().on, w.problem()), (false, Some("slept")));
}

#[test]
fn sound_that_was_missed_while_closing_is_told() {
    let mut w = World::call();
    w.mic().last_words = vec![Event::Lost { speaker: Theirs, why: Why::Failed("x".into()) }];
    w.desk.stop();
    w.run(1.0);
    assert_eq!((w.page.phase, w.problem()), (Phase::Idle, Some("missed")));
}

// ───── 中途換方式

#[test]
fn stopping_and_starting_the_other_way_goes_on_with_the_same_interview() {
    let mut w = World::call();
    w.side_says(Theirs, "線上說的", 2.0);
    // 收音中不能換：要先停
    w.desk.start(ROOM, None, Lang::ZhTw);
    w.run(1.0);
    assert_eq!((w.page.way, w.mic().opens.len()), (Way::Call, 1));
    w.desk.stop();
    w.run(1.0);
    w.desk.start(ROOM, None, Lang::ZhTw);
    w.run(1.0);
    assert_eq!((w.page.phase, w.page.way, w.sides()), (Phase::Listening, Way::Room, None));
    w.say("面對面說的", 2.0);
    w.desk.speaking(Interviewer);
    w.say("選了才標", 2.0);
    w.desk.stop();
    w.run(1.0);
    w.desk.start_call(ROOM, None, Lang::ZhTw);
    w.run(1.0);
    assert_eq!((w.page.way, w.page.speaking), (Way::Call, Unknown));
    w.side_says(Theirs, "又回到線上", 2.0);
    w.run(15.0);
    assert_eq!(w.stored_by(), by(&[("線上說的", Candidate), ("面對面說的", Unknown), ("選了才標", Interviewer), ("又回到線上", Candidate)]));
    assert_eq!(w.server().rooms[ROOM].way, Some(Way::Call));
}

#[test]
fn a_company_site_that_does_not_allow_changing_is_told_and_loses_nothing() {
    let mut w = World::live();
    w.say("面對面說的", 2.0);
    w.desk.stop();
    w.run(1.0);
    w.server().one_way = true;
    w.desk.start_call(ROOM, None, Lang::ZhTw);
    w.run(3.0);
    assert_eq!((w.page.phase, w.problem(), w.mic().opens.len()), (Phase::Idle, Some("already_started"), 1));
    w.desk.start(ROOM, None, Lang::ZhTw);
    w.run(15.0);
    assert_eq!((w.page.phase, w.stored_texts()), (Phase::Listening, vec!["面對面說的".to_string()]), "用原本的方式還能繼續");
}

#[test]
fn another_interview_starts_clean() {
    let mut w = World::call();
    w.hear(Event::Lost { speaker: Mine, why: Why::NoDevice });
    w.run(1.0);
    w.desk.stop();
    w.run(1.0);
    w.desk.start_call(OTHER, None, Lang::ZhTw);
    w.run(2.0);
    assert_eq!((w.sides(), w.page.lines.len()), (Some(("ok", "ok")), 0));
}

// ───── 舊資料

#[test]
fn what_the_page_gets_keeps_the_old_fields() {
    let mut w = World::call();
    w.side_says(Theirs, "一句", 1.0);
    let v = serde_json::to_value(w.desk.state()).unwrap();
    for k in ["seq", "interview", "phase", "problem", "dropped", "sending", "waiting", "downloading", "speaking", "lang", "partial", "lines", "gone", "others", "others_ending", "expiring", "expired", "unkept", "revoked"] { assert!(v.get(k).is_some(), "少了 {k}"); }
    assert_eq!((v["way"].as_str(), v["sides"]["candidate"].as_str(), v["sides"]["interviewer"].as_str()), (Some("call"), Some("ok"), Some("ok")));
    assert_eq!(v["lines"][0]["speaker"], "candidate");
    let t = w.t();
    w.side_partial(Mine, "嗯", t, t + 0.2);
    w.settle();
    assert_eq!(serde_json::to_value(&w.page).unwrap()["partials"], serde_json::json!([{ "speaker": "interviewer", "text": "嗯" }]));
}

#[test]
fn words_left_by_the_app_before_this_one_are_sent_as_they_were() {
    let w = World::new();
    let kept = serde_json::json!({ "left": [{ "who": me(), "ends": [], "items": [
        { "interview": ROOM, "line": { "client_id": "33333333-3333-4333-8333-333333333333", "speaker": "unknown", "text": "升級前的一句", "start_ms": 0, "end_ms": 900 }, "saved": false, "at": 1_800_000_000u64, "patch": false }] }] });
    w.disk().bytes = Some(kept.to_string().into_bytes());
    { let mut s = w.server(); let r = s.room(ROOM); (r.status, r.started) = ("live".into(), Some(kit::epoch())); }
    let mut w = w;
    w.crash();
    w.desk.start_call(ROOM, None, Lang::ZhTw);
    w.run(2.0);
    w.side_says(Theirs, "升級後的一句", 1.0);
    w.run(15.0);
    assert_eq!(w.stored_by(), by(&[("升級前的一句", Unknown), ("升級後的一句", Candidate)]));
}

// ───── 整場

#[test]
fn half_an_hour_of_two_people_with_everything_going_wrong() {
    for seed in [7, 77, 777] {
        let (mut w, mut dice, mut want) = (World::call(), Dice(seed), vec![]);
        let mut bad: Option<f64> = None;
        for i in 0..240 {
            // 線上會議問不到同意兩分鐘就會停（另外檢查），這裡在那之前恢復
            if bad.is_some_and(|t| w.now() - t > 90.0) { w.server().well(); }
            let off = { let s = w.server(); s.offline || s.lose_replies };
            bad = if off { bad.or(Some(w.now())) } else { None };
            let who = if dice.roll(2) == 0 { Theirs } else { Mine };
            let (text, secs) = (format!("第 {i} 句"), 1.0 + dice.roll(40) as f64 / 10.0);
            let name = if who == Theirs { Candidate } else { Interviewer };
            // 三句裡有一句和另一個人同時說
            if dice.roll(3) == 0 {
                let (other, his) = if who == Theirs { (Mine, Interviewer) } else { (Theirs, Candidate) };
                w.run(secs);
                let t = w.t();
                w.side_settled(who, &text, t - secs, t);
                w.side_settled(other, &format!("{text}插話"), t - secs / 2.0, t);
                w.settle();
                want.extend([(text.clone(), name), (format!("{text}插話"), his)]);
            } else { w.side_says(who, &text, secs); want.push((text, name)); }
            match dice.roll(24) {
                0 => w.server().offline = true,
                1 => w.server().lose_replies = true,
                2..=6 => w.server().well(),
                7 => { w.desk.stop(); w.run(1.0); w.server().well(); w.desk.start_call(ROOM, None, Lang::ZhTw); w.run(3.0); assert!(w.mic().on); }
                8 => { w.run(0.2); w.server().well(); w.crash(); w.desk.start_call(ROOM, None, Lang::ZhTw); w.run(3.0); assert!(w.mic().on); }
                _ => {}
            }
        }
        w.server().well();
        w.desk.end();
        w.until(120.0, "全部存好並結束", |w| w.page.phase == Phase::Ended);
        let mut got = w.stored_by();
        let key = |l: &(String, Speaker)| l.0.clone();
        (got.sort_by_key(key), want.sort_by_key(key));
        assert_eq!(got, want, "漏句、重複，或名字變了（種子 {seed}）");
        w.page_is_true();
    }
}
