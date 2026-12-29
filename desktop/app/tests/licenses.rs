//! App 裡的授權清單（ui/licenses.html）要和實際會出貨的套件一樣。不一樣就執行 `python3 desktop/licenses.py` 重新產生。
use std::collections::BTreeMap;
use std::process::Command;

/// 和 desktop/licenses.py 一樣
const TARGETS: [&str; 4] = ["aarch64-apple-darwin", "x86_64-apple-darwin", "x86_64-pc-windows-msvc", "aarch64-pc-windows-msvc"];
/// 看過、可以出貨的授權。出現別的（GPL、AGPL、LGPL……）要先有人確認
const KNOWN: [&str; 12] = ["MIT", "Apache-2.0", "Zlib", "ISC", "BSD-3-Clause", "0BSD", "Unicode-3.0", "Unlicense", "MIT-0", "CC0-1.0", "CDLA-Permissive-2.0", "MPL-2.0"];
const PAGE: &str = include_str!("../ui/licenses.html");

/// 「名稱 版本」→ 授權：Cargo.lock 解出來、會包進 App 的別人的套件（不含只在測試、編譯時用的）
fn shipped() -> BTreeMap<String, String> {
    let mut all = BTreeMap::new();
    for target in TARGETS {
        let out = Command::new(env!("CARGO"))
            .args(["tree", "--locked", "-p", "opensaid-app", "--target", target, "-e", "normal,no-proc-macro", "--prefix", "none", "-f", "{p}\t{l}"])
            .current_dir(env!("CARGO_MANIFEST_DIR"))
            .output()
            .expect("cargo tree");
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        for line in String::from_utf8(out.stdout).unwrap().lines() {
            let (package, license) = line.split_once('\t').unwrap();
            let mut words = package.split(' ');
            let (name, version) = (words.next().unwrap(), words.next().unwrap().trim_start_matches('v'));
            // 我們自己的不用列
            if name.starts_with("opensaid-") { continue; }
            all.insert(format!("{name} {version}"), license.trim_end_matches(" (*)").to_string());
        }
    }
    all
}

fn problems(shipped: &BTreeMap<String, String>, page: &str) -> Vec<String> {
    let mut listed = BTreeMap::new();
    for item in page.split("<li data-crate=\"").skip(1) {
        let item = item.split("</li>").next().unwrap();
        let (name, rest) = item.split_once('"').unwrap();
        let license = rest.split("data-license=\"").nth(1).unwrap().split('"').next().unwrap();
        listed.insert(name.to_string(), (license.to_string(), item));
    }
    let mut bad = vec![];
    for (name, license) in shipped {
        let words = license.split([' ', '(', ')', '/']).filter(|w| !matches!(*w, "" | "OR" | "AND"));
        if license.is_empty() { bad.push(format!("{name}：沒有授權")); }
        for word in words { if !KNOWN.contains(&word) { bad.push(format!("{name}：沒看過的授權 {word}")); } }
        let Some((said, item)) = listed.get(name) else { bad.push(format!("{name}：清單沒有")); continue };
        if said != license { bad.push(format!("{name}：清單寫 {said}，實際是 {license}")); }
        if !item.contains("原始碼：<a href=\"https://") { bad.push(format!("{name}：沒有原始碼網址")); }
        if license.contains("MPL") && !item.contains("我們沒有修改過它") { bad.push(format!("{name}：MPL 要寫原始碼在哪、有沒有改")); }
    }
    // 清單之外併進 App 的（標準函式庫等）也一樣
    for item in page.split("</li>").filter_map(|part| part.split_once("<li").map(|p| p.1)).filter(|i| i.contains("<h3>")) {
        let reason = item.split("沒有全文：").nth(1).map(|r| r.split("</p>").next().unwrap().trim_matches(['。', ' ']));
        if !item.contains("授權全文：<a href=\"#t") && reason.is_none_or(str::is_empty) { bad.push(format!("{}：沒有全文，也沒寫原因", item.split("<h3>").nth(1).unwrap().split('<').next().unwrap())); }
    }
    for name in listed.keys() { if !shipped.contains_key(name) { bad.push(format!("{name}：清單多出來的")); } }
    // 發布時沒附全文的：官方庫後來補上的要附，並寫明是後來的；前身專案也要寫
    for name in ["objc2 ", "objc2-encode ", "objc2-foundation ", "block2 "] {
        let Some((_, (_, item))) = listed.iter().find(|(n, _)| n.starts_with(name)) else { continue };
        for word in ["沒有全文：", "我們用的版本發布時沒有附", "/blob/ee9a7ada2131f5944b8750428e265c15632f2a19/LICENSE-MIT.txt", "改自前身專案"] { if !item.contains(word) { bad.push(format!("{name}：少了「{word}」")); } }
    }
    if let Some((_, (_, item))) = listed.iter().find(|(n, _)| n.starts_with("objc2 ")) {
        for old in ["rust-objc<", "rust-objc-id<", "rust-objc-exception<"] { if !item.contains(old) { bad.push(format!("objc2：少了前身 {old}")); } }
    }
    // 頁面上的全文要和取回來的檔案一字不差
    for text in [include_str!("../../licenses-upstream/objc2-LICENSE-MIT.txt"), include_str!("../../licenses-upstream/rust-objc-LICENSE.txt")] {
        let text = text.replace("\r\n", "\n").trim().replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;").replace('\'', "&#x27;");
        if !page.contains(&format!("<pre>{text}</pre>")) { bad.push(format!("全文和取回來的不一樣：{}", text.lines().next().unwrap())); }
    }
    for word in ["Copyright 2026 Mads Marquart", "Copyright (c) Steven Sheldon"] { if !page.contains(word) { bad.push(format!("沒有這個聲明：{word}")); } }
    for link in page.split("href=\"#t").skip(1) {
        let id = link.split('"').next().unwrap();
        if !page.contains(&format!("<section id=\"t{id}\">")) { bad.push(format!("全文 {id} 不見了")); }
    }
    bad
}

#[test]
fn the_license_page_lists_exactly_what_ships() {
    let shipped = shipped();
    let bad = problems(&shipped, PAGE);
    assert!(bad.is_empty(), "重新產生：python3 desktop/licenses.py\n{}", bad.join("\n"));
    // 檢查本身要會失敗
    let (first, _) = shipped.iter().next().unwrap();
    let start = PAGE.find(&format!("<li data-crate=\"{first}\"")).unwrap();
    let end = start + PAGE[start..].find("</li>").unwrap() + 5;
    let short = format!("{}{}", &PAGE[..start], &PAGE[end..]);
    assert_eq!(problems(&shipped, &short), [format!("{first}：清單沒有")]);
    let silent = PAGE.replacen("沒有全文：", "", 1);
    assert!(problems(&shipped, &silent).iter().any(|b| b.contains("沒寫原因")), "沒寫原因沒有被擋下");
    for word in ["Copyright 2026 Mads Marquart", "Copyright (c) Steven Sheldon", "我們用的版本發布時沒有附", "rust-objc-id<", "The above copyright notice"] { assert!(!problems(&shipped, &PAGE.replace(word, "")).is_empty(), "少了「{word}」沒有被擋下"); }
    for license in ["GPL-3.0-only", "AGPL-3.0", "MIT OR LGPL-2.1", ""] {
        let mut other = shipped.clone();
        other.insert(first.clone(), license.into());
        assert!(problems(&other, PAGE).iter().any(|b| b.contains("授權")), "{license:?} 沒有被擋下");
    }
}
