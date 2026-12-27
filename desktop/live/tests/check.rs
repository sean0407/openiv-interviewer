//! 核對碼：App 與網頁各自算，要一模一樣。算法見 CONTRACT.md；這三組和 tests/live-login.test.ts 的 CODES 相同，要改就一起改。
use opensaid_live::login::{Login, check};

#[test]
fn the_same_six_digits_as_the_page() {
    for (challenge, want) in [
        ("E9Melhoa2OwvFrEMTJguCM0suHe9TGCo-dGC8wC5Y_w", "964 404"),
        ("t-voxhaGfBijXHrCNlFFjXBYALH1TzEC8q19Q_3se14", "074 192"), // 開頭的 0 要留著
        ("7lCL86-XJI0aGG8cDE35NyQB8NCS8fu7_flQ70NFM4Y", "933 265"), // 最高位是 1，不能當成負數
    ] { assert_eq!(check(challenge), want, "{challenge}"); }
}

#[test]
fn the_digits_belong_to_this_sign_in_and_are_not_sent() {
    let l = Login::new();
    let url = l.url("https://opensaid.example.com");
    let query: Vec<_> = url.split_once('?').unwrap().1.split('&').map(|p| p.split_once('=').unwrap()).collect();
    assert_eq!(query.iter().map(|p| p.0).collect::<Vec<_>>(), ["challenge", "state"], "網址只能有這兩個，核對碼不送出去");
    assert_eq!(l.check(), check(query[0].1));
}
