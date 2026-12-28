//! IV5 的量測：線上會議時說話的人標錯低於 5%、術語至少 90% 正確。聲音用系統的 `say` 合成到檔案，直接交給共用元件與系統的辨識，
//! 走過和 App 一樣的規則（Desk）。不開麥克風、不出聲、不花錢，可以一直重跑。稿子與術語在 desktop/REAL-DEVICE.md。
//!
//!     cargo test --locked -p opensaid-live --test iv5 -- --ignored --nocapture
//!
//! 只有 macOS 26 以上、裝好中文語音資料與台灣中文聲音的 Mac 跑得了；跑不了會說缺什麼，不會當成通過。
//! 合成的聲音很清楚、回音是算出來的，**過了不代表真的會議會過**：真的會議 App、真人、真的喇叭照 REAL-DEVICE.md 做。
mod kit;
use opensaid_live::{Line, Speaker};

/// 稿子的一句，時間是整段聲音裡的第幾秒
#[derive(Clone, Debug)]
struct Truth { who: Speaker, text: String, term: String, start: f64, end: f64 }

/// 只比字：不算標點、空白、大小寫。中文一個字算一個，英文一個詞算一個（拼錯的詞不會有幾個字母碰巧對上）
fn plain(s: &str) -> Vec<String> {
    let (mut out, mut word) = (vec![], false);
    for c in s.chars() {
        match c {
            c if c.is_ascii_alphanumeric() && word => { let w: &mut String = out.last_mut().unwrap(); w.push(c.to_ascii_lowercase()); }
            c if c.is_ascii_alphanumeric() => { out.push(c.to_ascii_lowercase().to_string()); word = true; }
            c => { if c.is_alphanumeric() { out.push(c.to_string()); } word = false; }
        }
    }
    out
}
/// 依序對得上的字，回傳 a 的哪幾個
fn matched(a: &[String], b: &[String]) -> Vec<bool> {
    let mut t = vec![vec![0u32; b.len() + 1]; a.len() + 1];
    for i in (0..a.len()).rev() { for j in (0..b.len()).rev() { t[i][j] = if a[i] == b[j] { t[i + 1][j + 1] + 1 } else { t[i + 1][j].max(t[i][j + 1]) }; } }
    let (mut i, mut j, mut out) = (0, 0, vec![false; a.len()]);
    while i < a.len() && j < b.len() {
        if a[i] == b[j] { out[i] = true; i += 1; j += 1; } else if t[i + 1][j] >= t[i][j + 1] { i += 1 } else { j += 1 }
    }
    out
}

#[derive(Debug, Default)]
struct Score { chars: usize, wrong: usize, script: usize, found: usize, terms: usize, right: usize, notes: Vec<String> }
impl Score {
    /// 記下來的字裡，標成別人的有多少
    fn mislabelled(&self) -> f64 { 100.0 * self.wrong as f64 / self.chars.max(1) as f64 }
    /// 稿子裡標對的人名下找不到的字
    fn missing(&self) -> f64 { 100.0 * (self.script - self.found) as f64 / self.script.max(1) as f64 }
    fn terms(&self) -> f64 { 100.0 * self.right as f64 / self.terms.max(1) as f64 }
}
/// 時間差這麼多以內的稿子才拿來比：同一個詞會在別的地方再出現
const NEAR: f64 = 4.0;

/// 每一句先和自己名下的稿子對；剩下的字如果是另一個人同時說的，就是標錯。「不確定」整句算標錯。
/// 回音（面試官名下出現應徵者剛說的話）因此也算標錯；聽錯的字兩邊都對不上，不算標錯，看術語與漏字。
fn score(lines: &[Line], script: &[Truth]) -> Score {
    let mut s = Score::default();
    let near = |t: &Truth, l: &Line| t.start < l.end_ms as f64 / 1000.0 + NEAR && l.start_ms as f64 / 1000.0 < t.end + NEAR;
    let words = |who: Speaker, l: &Line, same: bool| script.iter().filter(|t| (t.who == who) == same && near(t, l)).flat_map(|t| plain(&t.text)).collect::<Vec<_>>();
    for l in lines {
        let said = plain(&l.text);
        s.chars += said.len();
        if l.speaker == Speaker::Unknown { s.wrong += said.len(); s.notes.push(format!("不確定：{}", l.text)); continue; }
        let own = matched(&said, &words(l.speaker, l, true));
        let rest: Vec<String> = said.iter().zip(&own).filter(|x| !x.1).map(|x| x.0.clone()).collect();
        let (count, theirs) = (|m: Vec<bool>| m.into_iter().filter(|x| *x).count(), words(l.speaker, l, false));
        // 整句比較像另一個人說的，就整句算錯
        let whole = count(matched(&said, &theirs)) > said.len() - rest.len();
        let (rest, other) = if whole { (said.clone(), count(matched(&said, &theirs))) } else { let n = count(matched(&rest, &theirs)); (rest, n) };
        // 一兩個字碰巧一樣不算
        if other >= 3 && other * 2 >= rest.len() { s.wrong += rest.len(); s.notes.push(format!("標成{:?}，其實是另一個人：{}", l.speaker, l.text)); }
    }
    for t in script {
        let (own, all) = (lines.iter().filter(|l| l.speaker == t.who && near(t, l)), plain(&t.text));
        let text: Vec<&str> = own.map(|l| l.text.as_str()).collect();
        // 漏字只看中文：英文術語聽錯另外算
        let han = |w: &String| !w.is_ascii();
        s.script += all.iter().filter(|w| han(w)).count();
        s.found += matched(&all, &plain(&text.concat())).iter().zip(&all).filter(|x| *x.0 && han(x.1)).count();
        s.terms += 1;
        if text.iter().any(|x| x.contains(&t.term)) { s.right += 1 } else { s.notes.push(format!("術語 {} 不對：{:?}", t.term, text)); }
    }
    s
}

const PAPER: &str = include_str!("../../REAL-DEVICE.md");
fn terms() -> Vec<String> { PAPER.lines().find_map(|l| l.strip_prefix("術語：")).expect("REAL-DEVICE.md 沒有術語").split('、').map(String::from).collect() }
/// 稿子：誰、說什麼、哪個術語
fn script() -> Vec<(Speaker, String, String)> {
    let terms = terms();
    PAPER.lines().filter_map(|l| {
        let (n, rest) = l.split_once(". ")?;
        n.parse::<u32>().ok()?;
        let (who, text) = rest.split_once('：')?;
        let who = match who { "面" => Speaker::Interviewer, "應" => Speaker::Candidate, _ => return None };
        // 長的優先：PostgreSQL 裡沒有別的術語，但以後可能會有
        let term = terms.iter().filter(|t| text.contains(*t)).max_by_key(|t| t.len()).unwrap_or_else(|| panic!("第 {n} 句沒有術語"));
        Some((who, text.into(), term.clone()))
    }).collect()
}

#[test]
fn the_script_has_40_lines_two_people_and_every_term_twice() {
    let s = script();
    assert_eq!((s.len(), terms().len()), (40, 20));
    assert_eq!(s.iter().filter(|x| x.0 == Speaker::Candidate).count(), 20);
    for t in terms() { assert_eq!(s.iter().filter(|x| x.2 == t).count(), 2, "{t}"); }
}

#[test]
fn the_ruler_measures_what_it_says() {
    let truth = |who, text: &str, term: &str, start: f64, end: f64| Truth { who, text: text.into(), term: term.into(), start, end };
    let line = |speaker, text: &str, start: f64, end: f64| Line { client_id: String::new(), speaker, text: text.into(), start_ms: (start * 1000.0) as i64, end_ms: (end * 1000.0) as i64, way: None };
    use Speaker::*;
    let script = [truth(Interviewer, "你為什麼選 Kafka？", "Kafka", 0.0, 3.0), truth(Candidate, "因為訊息太多，Kafka 撐得住。", "Kafka", 2.5, 6.0), truth(Interviewer, "後來 Redis 呢？", "Redis", 30.0, 32.0)];
    let good = [line(Interviewer, "你為什麼選Kafka", 0.2, 3.1), line(Candidate, "因為訊息太多，Kafka撐得住", 2.6, 6.2), line(Interviewer, "後來 Redis 呢", 30.0, 32.0)];
    let s = score(&good, &script);
    assert_eq!((s.wrong, s.missing(), s.right), (0, 0.0, 3), "{s:?}");
    // 兩個人對調：全錯
    let swapped = good.clone().map(|l| Line { speaker: if l.speaker == Candidate { Interviewer } else { Candidate }, ..l });
    assert!(score(&swapped, &script).mislabelled() > 90.0);
    // 回音多出一句、黏在自己的話後面、標不確定，都量得到
    let echo = [&good[..], &[line(Interviewer, "因為訊息太多Kafka撐得住", 2.8, 6.4)]].concat();
    let s = score(&echo, &script);
    assert!(s.wrong >= 8 && s.missing() == 0.0, "{s:?}");
    let mut glued = good.to_vec();
    glued[0].text.push_str("因為訊息太多");
    assert_eq!(score(&glued, &script).wrong, 6);
    let mut unsure = good.to_vec();
    unsure[2].speaker = Unknown;
    let s = score(&unsure, &script);
    assert_eq!((s.wrong, s.right), (4, 2));
    // 聽錯的字不是標錯；術語錯一個字母就是錯；漏掉的看得到；很久以前說過的不能拿來抵
    let mut misheard = good.to_vec();
    misheard[2].text = "後來瑞迪斯呢".into();
    let s = score(&misheard, &script);
    assert_eq!((s.wrong, s.right), (0, 2));
    let s = score(&good[1..], &script);
    assert!((25.0..50.0).contains(&s.missing()) && s.right == 2, "{s:?}");
    let mut late = good.to_vec();
    late[0] = line(Interviewer, "你為什麼選Kafka", 60.0, 63.0);
    assert_eq!(score(&late, &script).right, 2);
}

#[cfg(target_os = "macos")]
mod real {
    use super::*;
    use interview_audio::{Input, engine::apple};
    use kit::{ROOM, World};
    use opensaid_live::ears::Listener;
    use opensaid_live::{Access, Ears, Lang, Phase, Sound, Way};
    use std::process::Command;
    use std::sync::Mutex;
    use std::time::{Duration, Instant};

    const RATE: f64 = 48000.0;
    /// 兩個台灣中文聲音，用這台有的第一個。它們唸英文術語沒有真人清楚，所以術語的數字只能拿來前後比較，不能當成真人的結果
    fn voice(names: &[&str]) -> String {
        let o = Command::new("say").args(["-v", "?"]).output().expect("say");
        let list = String::from_utf8_lossy(&o.stdout).to_string();
        let all: Vec<&str> = list.lines().filter_map(|l| l.split_once(" zh_TW ")).map(|l| l.0.trim()).collect();
        names.iter().find_map(|n| all.iter().find(|v| v.starts_with(n))).unwrap_or_else(|| panic!("這台 Mac 沒有台灣中文的聲音 {names:?}（系統設定 → 輔助使用 → 朗讀內容）")).to_string()
    }
    /// 合成到檔案再讀回來，不會出聲
    fn speak(voice: &str, text: &str, n: usize) -> Vec<f32> {
        let wav = std::path::Path::new(env!("CARGO_TARGET_TMPDIR")).join(format!("iv5-{}-{n}.wav", std::process::id()));
        let o = Command::new("say").args(["-v", voice, "--data-format=LEF32@48000", "-o"]).arg(&wav).arg(text).output().expect("say");
        assert!(o.status.success(), "say：{}", String::from_utf8_lossy(&o.stderr));
        let b = std::fs::read(&wav).unwrap();
        let _ = std::fs::remove_file(&wav);
        let mut at = 12;
        while let Some(head) = b.get(at..at + 8) {
            let size = u32::from_le_bytes(head[4..].try_into().unwrap()) as usize;
            if &head[..4] == b"data" { return b[at + 8..(at + 8 + size).min(b.len())].chunks_exact(4).map(|c| f32::from_le_bytes(c.try_into().unwrap())).collect(); }
            at += 8 + size + size % 2;
        }
        panic!("say 沒有寫出聲音");
    }
    fn add(to: &mut Vec<f32>, at: usize, sound: &[f32], loud: f32) {
        if to.len() < at + sound.len() { to.resize(at + sound.len(), 0.0); }
        for (i, x) in sound.iter().enumerate() { to[at + i] += x * loud; }
    }

    /// 電腦的聲音、麥克風的聲音、稿子。四句裡有一句在上一句還有 1.2 秒才說完時就開口
    fn talk(speakers: bool) -> (Vec<f32>, Vec<f32>, Vec<Truth>) {
        let (hers, his, mut at) = (voice(&["Meijia", "Flo"]), voice(&["Eddy", "Reed", "Rocko"]), 1.0);
        let (mut theirs, mut mine, mut truth) = (vec![], vec![], vec![]);
        for (n, (who, text, term)) in script().into_iter().enumerate() {
            let sound = speak(if who == Speaker::Interviewer { &hers } else { &his }, &text, n);
            let start = if n % 4 == 3 { at - 1.2 } else { at + 0.6 };
            add(if who == Speaker::Interviewer { &mut mine } else { &mut theirs }, (start * RATE) as usize, &sound, 1.0);
            let end = start + sound.len() as f64 / RATE;
            truth.push(Truth { who, text, term, start, end });
            at = end.max(at);
        }
        let len = ((at + 2.0) * RATE) as usize;
        for s in [&mut theirs, &mut mine] { s.resize(len, 0.0); }
        // 喇叭：晚 0.18 秒傳回麥克風，牆壁再彈一次
        if speakers { for (late, loud) in [(0.18, 0.2), (0.24, 0.08)] { let from = theirs.clone(); add(&mut mine, (late * RATE) as usize, &from, loud); } mine.truncate(len); }
        // 房間裡一直都有一點聲音
        let mut x = 1u32;
        for s in &mut mine { x = x.wrapping_mul(1664525).wrapping_add(1013904223); *s += (x as f32 / u32::MAX as f32 - 0.5) * 0.002; }
        (theirs, mine, truth)
    }

    static TALK: Mutex<Option<(Vec<f32>, Vec<f32>)>> = Mutex::new(None);
    fn played(_: Way, _: Option<String>) -> Input { let (theirs, mine) = TALK.lock().unwrap().take().unwrap(); Input::Samples { theirs, mine, realtime: false } }
    /// 不看這台電腦的權限：沒有要收真的聲音
    struct Played(Listener);
    impl Ears for Played {
        fn access(&self) -> Access { Access::Granted }
        fn sound(&self) -> Access { Access::Granted }
        fn open(&mut self, way: Way, mic: Option<String>, lang: Lang) { self.0.open(way, mic, lang) }
        fn poll(&mut self) -> Vec<Sound> { self.0.poll() }
        fn set_lang(&mut self, lang: Lang) { self.0.set_lang(lang) }
        fn close(&mut self) { self.0.close() }
    }

    fn measure(name: &str, speakers: bool) -> Score {
        let (theirs, mine, truth) = talk(speakers);
        let secs = mine.len() as f64 / RATE;
        *TALK.lock().unwrap() = Some((theirs, mine));
        let mut w = World::hearing(Box::new(Played(Listener::with(apple(), played))));
        w.server().terms = terms();
        w.desk.start_call(ROOM, None, Lang::ZhTw);
        // 辨識比真的說話快；等到最後一句都有了、又過一陣子沒有新的字
        let (t, mut last, mut seen) = (Instant::now(), Instant::now(), 0);
        loop {
            w.step();
            std::thread::sleep(Duration::from_millis(20));
            assert!(!matches!(w.page.phase, Phase::Idle | Phase::Ended), "{name}：收音停了：{:?}", w.problem());
            let now = w.page.seq;
            if now != seen { (seen, last) = (now, Instant::now()); }
            let end = w.page.lines.iter().map(|l| l.line.end_ms).max().unwrap_or(0) as f64 / 1000.0;
            if end > secs - 4.0 && last.elapsed() > Duration::from_secs(5) { break; }
            assert!(t.elapsed() < Duration::from_secs(600), "{name}：10 分鐘還沒辨識完，到第 {end:.0} 秒（共 {secs:.0} 秒）");
        }
        w.desk.stop();
        let t = Instant::now();
        while w.page.phase != Phase::Idle || w.stored().len() < w.page.lines.len() { w.step(); std::thread::sleep(Duration::from_millis(5)); assert!(t.elapsed() < Duration::from_secs(60), "{name}：收不了尾"); }
        // 量的是公司存的那一份，不是畫面
        let mut lines = w.stored();
        lines.sort_by_key(|l| l.start_ms);
        let s = score(&lines, &truth);
        println!("\n【{name}】{secs:.0} 秒的對話，{} 句", lines.len());
        for l in &lines { println!("  {:6.1}–{:6.1} {:?}：{}", l.start_ms as f64 / 1000.0, l.end_ms as f64 / 1000.0, l.speaker, l.text); }
        for n in &s.notes { println!("  ✗ {n}"); }
        println!("  標錯 {:.1}%（{}/{} 字，要低於 5%） 術語 {:.1}%（{}/{}，至少 90%） 漏字 {:.1}%", s.mislabelled(), s.wrong, s.chars, s.terms(), s.right, s.terms, s.missing());
        s
    }

    #[test]
    #[ignore = "要用這台 Mac 的辨識，約幾分鐘；見檔案開頭"]
    fn synthetic_call_meets_iv5() {
        let all = [("戴耳機", measure("戴耳機", false)), ("用喇叭、有回音", measure("用喇叭、有回音", true))];
        // 兩種都量完再判斷，才看得到全部數字
        for (name, s) in &all {
            assert!(s.missing() < 20.0, "{name}：漏了 {:.1}%，漏太多時標錯的比例不能信", s.missing());
            assert!(s.mislabelled() < 5.0, "{name}：說話的人標錯 {:.1}%", s.mislabelled());
            assert!(s.terms() >= 90.0, "{name}：術語只對 {:.1}%", s.terms());
        }
    }
}
