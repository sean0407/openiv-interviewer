//! 還沒存到公司的句子放在這台電腦：加密、只有本人能讀、壞掉不當機。
use opensaid_live::Keep;
use opensaid_live::keep::{FileKeep, NoKey};
use std::path::PathBuf;

fn at(name: &str) -> PathBuf {
    let d = std::path::Path::new(env!("CARGO_TARGET_TMPDIR")).join(format!("keep-{name}-{}", std::process::id()));
    std::fs::create_dir_all(&d).unwrap();
    d.join("unsent")
}
const WORDS: &str = "應徵者說的話 candidate words";

#[test]
fn what_is_kept_comes_back_and_cannot_be_read_in_the_file() {
    let p = at("round");
    let mut k = FileKeep::new(&p, [7; 32]);
    assert_eq!(k.load(), None);
    k.save(WORDS.as_bytes()).unwrap();
    let one = std::fs::read(&p).unwrap();
    for part in ["應徵者", "candidate", "words"] { assert!(!one.windows(part.len()).any(|w| w == part.as_bytes()), "檔案裡看得到「{part}」"); }
    #[cfg(unix)]
    { use std::os::unix::fs::PermissionsExt; assert_eq!(std::fs::metadata(&p).unwrap().permissions().mode() & 0o777, 0o600); }
    // 同樣的內容每次加密出來都不同
    k.save(WORDS.as_bytes()).unwrap();
    assert_ne!(one, std::fs::read(&p).unwrap());
    assert_eq!(FileKeep::new(&p, [7; 32]).load().unwrap(), WORDS.as_bytes());
    // 旁邊不能留下別的檔案
    assert_eq!(std::fs::read_dir(p.parent().unwrap()).unwrap().count(), 1);
    k.clear();
    k.clear();
    assert_eq!((k.load(), std::fs::read_dir(p.parent().unwrap()).unwrap().count()), (None, 0));
}

#[test]
fn a_file_that_was_changed_or_has_another_key_counts_as_nothing() {
    let p = at("broken");
    let mut k = FileKeep::new(&p, [7; 32]);
    k.save(WORDS.as_bytes()).unwrap();
    assert_eq!(FileKeep::new(&p, [8; 32]).load(), None);
    let good = std::fs::read(&p).unwrap();
    for i in [0, good.len() / 2, good.len() - 1] { let mut b = good.clone(); b[i] ^= 1; std::fs::write(&p, b).unwrap(); assert_eq!(k.load(), None, "第 {i} 個位元組被改過"); }
    for n in [0, 5, 24, 30] { std::fs::write(&p, &good[..n]).unwrap(); assert_eq!(k.load(), None, "只剩 {n} 個位元組"); }
    k.save(b"again").unwrap();
    assert_eq!(k.load().unwrap(), b"again");
}

#[test]
fn a_folder_that_is_not_there_is_an_error_not_a_crash() {
    let mut k = FileKeep::new(at("none").parent().unwrap().join("no/such/unsent"), [7; 32]);
    assert!(k.save(b"x").is_err());
    assert_eq!(k.load(), None);
}

#[test]
fn without_a_key_nothing_is_written_and_signing_out_still_deletes_the_old_file() {
    let p = at("no-key");
    let mut k = FileKeep::new(&p, [7; 32]);
    assert!(k.ready());
    k.save(WORDS.as_bytes()).unwrap();
    std::fs::write(p.with_extension("new"), b"half").unwrap();
    let mut n = NoKey::new(&p);
    assert!(!n.ready(), "畫面要知道這台電腦存不了");
    assert_eq!(n.load(), None);
    assert!(n.save(b"x").is_err());
    // 平常不碰舊檔：下次拿得到金鑰還讀得出來
    n.clear();
    assert_eq!(k.load().unwrap(), WORDS.as_bytes());
    n.wipe();
    n.wipe();
    assert_eq!(std::fs::read_dir(p.parent().unwrap()).unwrap().count(), 0, "登出後還留著舊檔");
    k.save(b"x").unwrap();
    k.wipe();
    assert_eq!(std::fs::read_dir(p.parent().unwrap()).unwrap().count(), 0);
}
