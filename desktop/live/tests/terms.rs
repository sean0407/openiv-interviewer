//! 術語修正：聽錯的換成職缺與履歷裡的寫法；一般的字不能動。
//! 術語 90% 正確要用真的麥克風量（desktop/REAL-DEVICE.md），這裡只證明會修、不亂修。
use opensaid_live::terms::fix;

fn terms() -> Vec<String> { ["Kubernetes", "PostgreSQL", "TypeScript", "React", "Go", "Tableau", "Salesforce", "C++", "台積電"].map(String::from).to_vec() }

#[test]
fn puts_right_what_was_almost_heard() {
    for (said, want) in [
        ("我們用 kubernetes 部署", "我們用 Kubernetes 部署"),
        ("我們用 kubernetis 部署", "我們用 Kubernetes 部署"),
        ("我們用kubernetis部署", "我們用Kubernetes部署"),
        ("資料放 postgre SQL。", "資料放 PostgreSQL。"),
        ("type script 和 react", "TypeScript 和 React"),
        ("用 sales force 追客戶", "用 Salesforce 追客戶"),
        ("Salesforse, Tableau", "Salesforce, Tableau"),
    ] { assert_eq!(fix(said, &terms()), want); }
}

#[test]
fn leaves_everything_else_as_it_was() {
    for said in [
        "", "沒有英文的一句話，30% 成長。", "I can reach the target and go home", "the script types react to it later", "let's go", "table and tablet",
        "2019-2023 年", "email 是 a@example.com", "她說 C 還有 D", "a type of script", "reaction, posted, sales", "😀 emoji　全形空白",
    ] {
        // 大小寫照原樣也算沒動
        assert_eq!(fix(said, &["Kubernetes", "PostgreSQL", "TypeScript", "Tableau", "Salesforce"].map(String::from)), said);
    }
    for said in ["kubernetis", "任何字"] { assert_eq!(fix(said, &[]), said); }
}

#[test]
fn a_right_sentence_stays_right() {
    let s = "Kubernetes、PostgreSQL、TypeScript、React、Go、Tableau、Salesforce、C++、台積電";
    assert_eq!(fix(s, &terms()), s);
    let once = fix("kubernetis 和 postgre SQL", &terms());
    assert_eq!(fix(&once, &terms()), once);
}

#[test]
fn many_terms_and_long_words_take_no_time() {
    // 說話時一秒會修好幾次；測試版比正式版慢很多，所以放寬到 2 秒
    let many: Vec<String> = (0..200).map(|i| format!("Technology{i:03}Name")).collect();
    let long = "supercalifragilistic word ".repeat(20);
    let t = std::time::Instant::now();
    for _ in 0..3 { fix(&long, &many); }
    assert!(t.elapsed().as_secs_f64() < 2.0, "{:?}", t.elapsed());
}
