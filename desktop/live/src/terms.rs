//! 術語修正：和術語只差一點的英文字換成術語的寫法。寧可不修，也不動一般的字。
use strsim::levenshtein;

/// 「postgre SQL」這種被拆開的，最多三個字接起來看
const WORDS: usize = 3;

pub fn fix(said: &str, terms: &[String]) -> String {
    // 有大寫才看得出是專有的寫法；頭尾是符號的（C++、.NET）換了會越換越多
    let terms: Vec<(String, &String)> = terms.iter()
        .filter(|t| t.is_ascii() && t.bytes().any(|b| b.is_ascii_uppercase()) && t.as_bytes()[0].is_ascii_alphanumeric() && t.as_bytes()[t.len() - 1].is_ascii_alphanumeric())
        .map(|t| (plain(t), t)).filter(|t| t.0.len() >= 3).collect();
    let words = words(said);
    let (mut out, mut from, mut i) = (String::new(), 0, 0);
    while i < words.len() {
        let joined = (1..WORDS.min(words.len() - i)).take_while(|n| joins(&said[words[i + n - 1].1..words[i + n].0])).count() + 1;
        let heard: Vec<String> = (1..=joined).map(|n| plain(&said[words[i].0..words[i + n - 1].1])).collect();
        let exact = heard.iter().enumerate().rev().find_map(|(n, h)| terms.iter().find(|t| t.0 == *h).map(|t| (n, t.1)));
        match exact.or_else(|| heard.iter().enumerate().find_map(|(n, h)| near(h, &terms).map(|t| (n, t)))) {
            Some((n, term)) => {
                out += &said[from..words[i].0];
                out += term;
                from = words[i + n].1;
                i += n + 1;
            }
            None => i += 1,
        }
    }
    out + &said[from..]
}

fn plain(s: &str) -> String { s.chars().filter(char::is_ascii_alphanumeric).map(|c| c.to_ascii_lowercase()).collect() }
fn joins(between: &str) -> bool { matches!(between, " " | "-" | "/" | "." | "_") }
/// 每個英數字的起點與終點
fn words(s: &str) -> Vec<(usize, usize)> {
    let mut all: Vec<(usize, usize)> = vec![];
    for (i, _) in s.bytes().enumerate().filter(|b| b.1.is_ascii_alphanumeric()) {
        match all.last_mut() { Some(w) if w.1 == i => w.1 += 1, _ => all.push((i, i + 1)) }
    }
    all
}
/// 聽錯一個字母（12 個字母以上可以兩個）。頭尾要一樣，manage 才不會變成 Manager；數字錯了是另一個東西；兩個術語一樣近就不猜
fn near<'a>(h: &str, terms: &[(String, &'a String)]) -> Option<&'a String> {
    let digits = |s: &str| s.bytes().filter(u8::is_ascii_digit).collect::<Vec<_>>();
    let mut best: Vec<(usize, &String)> = terms.iter().filter_map(|(t, term)| {
        let may = match t.len() { 0..7 => return None, 7..12 => 1, _ => 2 };
        if h.len().abs_diff(t.len()) > may || h.as_bytes()[0] != t.as_bytes()[0] || h.as_bytes().last() != t.as_bytes().last() || digits(h) != digits(t) { return None; }
        Some((levenshtein(h, t), *term)).filter(|b| b.0 <= may)
    }).collect();
    best.sort_by_key(|b| b.0);
    match best[..] { [] => None, [a, b, ..] if a.0 == b.0 => None, [a, ..] => Some(a.1) }
}
