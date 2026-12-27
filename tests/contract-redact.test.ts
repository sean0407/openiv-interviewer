// CONTRACT.md「內部介面」的 core/redact.ts：redact(文字, { name, email }) → 文字。資料全部虛構。
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { redact } from "../core/redact.ts";

const zh = { name: "王小明", email: "ming.wang@example.com" };
const en = { name: "David Chen", email: "david.chen@example.com" };
const short = { name: "Ann Li", email: "ann@example.com" };
const two = { name: "歐陽美玲", email: "meiling@example.com" };

/** 每一句：gone 裡的字都不能留下（不分大小寫），keep 裡的字要原樣還在 */
function check(who: { name: string; email: string }, text: string, gone: string[], keep: string[] = []) {
  const out = redact(text, who);
  for (const g of gone) assert.ok(!out.toLowerCase().includes(g.toLowerCase()), `「${text}」沒移除「${g}」→「${out}」`);
  for (const k of keep) assert.ok(out.includes(k), `「${text}」誤刪「${k}」→「${out}」`);
}

describe("內部介面 core/redact.ts", () => {
  test("中文姓名：全名、只寫姓、只寫名、複姓", () => {
    check(zh, "王小明負責門市營運", ["王小明", "小明"], ["負責門市營運"]);
    for (const t of ["王先生", "王小姐", "王經理", "王同學"]) check(zh, `主管稱讚${t}很細心`, ["王"], ["主管稱讚", "很細心"]);
    check(zh, "大家都叫我小明，做事可靠", ["小明"], ["做事可靠"]);
    check(two, "歐陽美玲表示歐陽小姐就是我", ["歐陽", "美玲"], ["就是我"]);
  });

  test("英文姓名：大小寫、順序顛倒、只寫姓、全形", () => {
    for (const t of ["David Chen", "david chen", "DAVID CHEN", "Chen David", "Chen, David", "DavidChen", "Ｄａｖｉｄ　Ｃｈｅｎ"])
      check(en, `Candidate: ${t} led the team`, ["david", "chen", "Ｄａｖｉｄ", "Ｃｈｅｎ"], ["led the team"]);
    check(en, "Mr. Chen shipped the release", ["chen"], ["shipped the release"]);
    check(en, "David shipped the release", ["david"], ["shipped the release"]);
  });

  test("短的英文姓名不能吃掉別的字", () => {
    check(short, "Ann Li planned the Linux migration and annual reliability review", ["Ann Li"], ["planned", "Linux", "annual", "reliability"]);
    check(short, "Ms. Li uses Kubernetes, Ansible and LinkedIn", ["Ms. Li "], ["Kubernetes", "Ansible", "LinkedIn"]);
  });

  test("Email：本人的、別人的、各種寫法", () => {
    for (const e of ["ming.wang@example.com", "MING.WANG@EXAMPLE.COM", "xm+job@mail.example.com.tw", "boss_01@corp.test", "ｍｉｎｇ＠ｅｘａｍｐｌｅ．ｃｏｍ"])
      check(zh, `聯絡信箱：${e}，謝謝`, [e, "@example", "＠"], ["謝謝"]);
  });

  test("手機與市話的多種寫法", () => {
    for (const [t, core] of [
      ["0912-345-678", "345"], ["0912345678", "345678"], ["0912 345 678", "345"], ["0912.345.678", "345"], ["+886 912 345 678", "345"], ["+886-912-345-678", "345"], ["+886912345678", "345678"],
      ["(02) 2345-6789", "6789"], ["02-23456789", "3456789"], ["02 2345 6789", "6789"], ["(04)2222-3333 分機 12", "3333"], ["07-123-4567", "4567"], ["０９１２－３４５－６７８", "３４５"], ["０９１２３４５６７８", "３４５６７８"]
    ] as const) check(zh, `電話 ${t}，下午方便`, [core], ["下午方便"]);
  });

  test("生日：西元與民國", () => {
    for (const [t, core] of [
      ["生日：1990年3月5日", "1990"], ["出生日期 1990/03/05", "1990"], ["出生年月日：1990.03.05", "1990"], ["Date of Birth: 1990-03-05", "1990"], ["DOB: 5 March 1990", "1990"],
      ["1990年3月5日出生", "1990"], ["民國79年3月5日生", "79年"], ["生日 79/03/05", "79/03"], ["出生：民國 79 年 03 月 05 日", "79 年"], ["生日：１９９０年３月５日", "１９９０"]
    ] as const) check(zh, `${t}。喜歡爬山`, [core], ["喜歡爬山"]);
  });

  test("地址", () => {
    const list: [string, string[]][] = [
      ["台北市信義區松仁路100號5樓", ["松仁路", "100號"]], ["新北市板橋區文化路一段188巷5弄3號", ["文化路", "188巷", "3號"]],
      ["住址：臺中市西屯區台灣大道三段99號12樓之1", ["台灣大道", "99號", "12樓"]], ["高雄市苓雅區四維三路2號", ["四維三路", "2號"]],
      ["通訊地址：桃園市中壢區中大路３００號", ["中大路", "３００號"]], ["No. 7, Sec. 5, Xinyi Rd., Taipei 110", ["Xinyi Rd", "No. 7"]]
    ];
    for (const [t, gone] of list) check(zh, `${t}\n專長是庫存管理`, gone, ["專長是庫存管理"]);
  });

  test("身分證字號與居留證號（含新式）", () => {
    for (const id of ["A123456789", "a123456789", "Ａ１２３４５６７８９", "A800000014", "AB12345678"])
      check(zh, `證號 ${id}，可立即到職`, [id, "3456789", "800000014"], ["可立即到職"]);
  });

  test("照片", () => {
    for (const [t, gone] of [
      ["![大頭照](https://example.com/me.jpg)", "me.jpg"], ['<img src="https://example.com/face.png" alt="照片">', "face.png"],
      ["data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==", "iVBORw0KGgo"], ["照片：https://example.com/photo/123.jpeg", "123.jpeg"]
    ] as const) check(zh, `${t}\n熟悉 POS 系統`, [gone], ["熟悉 POS 系統"]);
  });

  test("不能誤刪年份、金額、數量與技術名詞", () => {
    const keep = [
      "2019 年加入公司", "2018–2022 就讀期間", "2024年3月完成改版", "民國 108 年升任店長", "年營收 12,500,000 元", "預算 NT$3000000", "US$1,200.50", "成長 35%", "團隊 8 人", "管理 1200 個 SKU",
      "Node.js 22", "Python 3.12", "ISO 27001", "HTTP 404", "IPv6", "PostgreSQL 16", "RFC 2616", "S3 與 EC2", "C++17", "OAuth 2.0", "在台北市場拓展通路", "走的路線很清楚", "訂單編號 20240305"
    ];
    for (const who of [zh, en, short]) for (const k of keep) assert.equal(redact(k, who), k);
    assert.equal(redact("", zh), "");
  });

  // 語音轉文字與 PDF 常見的寫法
  const each = (list: [text: string, gone: string[]][]) => { for (const [t, gone] of list) check(zh, `${t}\n熟悉庫存管理`, gone, ["熟悉庫存管理"]); };

  test("電話：中文數字、混寫、奇怪的分隔", () => {
    each([
      ["零九一二三四五六七八", ["三四五"]], ["〇九一二 三四五 六七八", ["三四五"]], ["09一二345678", ["345678"]], ["我的電話是九一二三四五六七八", ["三四五"]],
      ["0912/345/678", ["345"]], ["手機 0912，345，678", ["345"]], ["0912、345、678", ["345"]], ["0912\u200b345\u200b678", ["345"]], ["0912-345\n678", ["345", "678"]],
      ["電話 ２３４５６７８９", ["４５６７"]]
    ]);
  });

  test("門牌與路名：中文數字、沒講門牌", () => {
    each([
      ["我住台北市大安區和平東路二段一百號三樓", ["和平東路", "一百號"]], ["我住台北市大安區和平東路", ["和平東路"]],
      ["住在新北市板橋區文化路一段一八八巷五弄三號", ["文化路", "八八巷"]]
    ]);
  });

  test("生日：中文數字、年次、只講月日", () => {
    each([
      ["我民國七十九年三月五日出生", ["七十九", "三月五日"]], ["我是八十五年次", ["八十五"]], ["生日3月5日", ["3月5日"]], ["生日是三月五號", ["三月五"]],
      ["出生於一九九〇年三月五日", ["九九〇"]]
    ]);
  });

  test("證號：中間有空格與符號、護照", () => {
    each([["A 123456789", ["3456789"]], ["身分證字號 A123-456-789", ["456"]], ["護照號碼 312345678", ["2345678"]]]);
  });

  test("Email 唸出來、全形句點；LINE 帳號與個人網址", () => {
    each([
      ["ming dot wang at gmail dot com", ["ming", "gmail"]], ["ming.wang＠gmail。com", ["ming", "gmail"]], ["boss at example dot com dot tw", ["boss", "example"]],
      ["LINE ID: ming0912", ["ming0912"]], ["我的 LINE 是 xiao_ming88", ["xiao_ming88"]],
      ["https://linkedin.com/in/wang-xiaoming", ["xiaoming"]], ["https://www.facebook.com/ming.wang.9", ["ming.wang"]], ["個人網站：https://xiaoming.example.com", ["xiaoming"]]
    ]);
  });

  test("姓名裡夾零寬字元或斷行", () => {
    each([["王\u200b小明", ["小明"]], ["王小\n明", ["王小", "明"]], ["王\u200d小\ufeff明", ["小"]], ["我叫王\n小明", ["小明"]]]);
    check(en, "Candidate: Dav\u200bid Ch\u00aden led the team", ["dav", "ch\u00aden"], ["led the team"]);
  });

  test("年資、金額、一般數字、專案起訖日期不能誤刪", () => {
    const keep = [
      "年資十二年", "五年門市經驗", "年營收一千二百萬元", "營收九千一百二十三萬四千五百六十七元", "預算 3,000,000 元", "團隊九人", "成長百分之三十五",
      "專案期間 2019/03/05–2020/06/30", "專案起訖：2019年3月5日至2020年6月30日", "民國一百零八年升任店長", "三月五日完成改版", "3月5日生效", "一九九九年成立的公司",
      "經營 LINE 官方帳號，好友成長到 30000 人", "導入 LINE Pay 收款", "負責第三號倉庫與二樓賣場", "走的路線很清楚", "I looked at the report line by line."
    ];
    for (const k of keep) assert.equal(redact(k, zh), k);
  });

  test("唸的和打的混在一起、多空格與斷行、混合分隔", () => {
    each([
      ["ming at gmail.com", ["ming", "gmail"]], ["ming 小老鼠 gmail.com", ["ming", "gmail"]], ["ming.wang at gmail.com", ["ming", "wang", "gmail"]],
      ["ming.wang (at) gmail (dot) com", ["ming", "gmail"]],
      ["LINE ID：   ming_88", ["ming_88"]], ["LINE ID：\nming_88", ["ming_88"]], ["LINE   ID ：  \n  ming_88", ["ming_88"]],
      ["加我 LINE ming0912", ["ming0912"]], ["line的ID是ming0912", ["ming0912"]],
      ["我的生日是一九九零年零三月零五日", ["九九零", "零三月", "零五日"]],
      ["聯絡我 09 12 34 56 78", ["34", "56"]], ["聯絡我 09-12 34.56-78", ["34", "56"]],
      ["身分證 A 123 456 789", ["456", "789"]], ["A 123 456 789", ["456", "789"]],
      ["作品集 xiaoming.dev", ["xiaoming"]], ["地址是台北市大安區和平東路二段", ["和平東路"]]
    ]);
  });

  test("看起來像個資的一般文字不能誤刪", () => {
    const keep = ["I was good at ASP dot NET", "Look at Node dot js", "民國108年次月升任", "production line ID: A1234", "熟悉 C++ 2019–2022"];
    for (const k of keep) assert.equal(redact(k, zh), k);
  });

  test("「1990 年代」年份遮不遮都可以，但不能剩半個「代」", () => {
    for (const t of ["出生於 1990 年代", "出生於1990年代"]) {
      const out = redact(t, zh);
      assert.ok(out === t || !out.includes("代"), `「${t}」→「${out}」`);
    }
  });

  test("地址遮到門牌樓層為止，後面的經歷留著", () => {
    check(zh, "地址：台北市信義區松仁路100號，曾管理十二家門市，負責年度預算。", ["松仁路", "100號"], ["曾管理十二家門市", "負責年度預算"]);
    check(zh, "地址是台北市信義區松仁路100號5樓，曾任店長三年", ["松仁路", "100號", "5樓"], ["曾任店長三年"]);
    check(zh, "通訊地址：台北市大安區和平東路二段一百號三樓。做過五年門市", ["和平東路", "一百號", "三樓"], ["做過五年門市"]);
  });

  test("名字剛好是常用詞：全名與姓加稱謂要遮，一般的詞留著", () => {
    const who = { name: "林成功", email: "lin@example.com" };
    check(who, "林成功成功導入庫存系統，專案很成功", ["林成功"], ["成功導入庫存系統", "專案很成功"]);
    check(who, "主管稱讚林先生很細心", ["林"], ["很細心"]);
    for (const k of ["成功導入庫存系統", "上線後很成功"]) assert.equal(redact(k, who), k);
    // 比較常當人名的，單獨出現也要遮
    for (const given of ["建國", "志成", "國華", "玫瑰"])
      for (const t of [`${given}，請你介紹一下自己`, `好的${given}。`]) check({ name: `林${given}`, email: "lin@example.com" }, t, [given]);
  });

  test("公司名、產品名、數字不能當成 Email、帳號或電話", () => {
    const keep = [
      "PM at Booking.com", "Data Scientist at Character.ai", "Consultant at Monday.com", "Software Engineer II at Booking.com",
      "I learned React at Codecademy.com", "LINE iOS15 版本", "Plan B 200 300 400"
    ];
    for (const who of [zh, en]) for (const k of keep) assert.equal(redact(k, who), k);
    check(zh, "Address: 12 Baker Street, London. I led a team of five.", [], ["I led a team of five."]);
  });

  test("唸的 Email 與沒講縣市的地址要遮", () => {
    each([
      ["ming at gmail.com", ["ming", "gmail"]], ["我的信箱是 ming at mycompany.com", ["ming", "mycompany"]],
      ["地址是大安區和平東路二段", ["和平東路"]], ["住址是和平東路二段", ["和平東路"]]
    ]);
  });

  // 下一行是經歷的年份：只遮這一行的電話、生日，下一行一個字都不能動
  const NEXT = [
    "2019-2023 某公司", "2019 - 2023 門市店長", "2019–2023 門市店長", "2019～2023 門市店長", "2019/03 - 2020/06 專案經理", "2019/03/05 到職", "2019.03–2021.05 工程師",
    "2019 年起任店長", "2019年3月到職", "民國108年升任店長", "108年-111年 倉管", "108/03 - 111/05 倉管", "２０１９－２０２３　某公司", "２０１９／０３　到職"
  ];
  const keepsNext = (first: string, secret: string) => {
    for (const next of NEXT) for (const gap of ["\n", "\r\n"]) {
      const text = `${first}${gap}${next}`, out = redact(text, zh);
      assert.ok(out.endsWith(`${gap}${next}`), `「${JSON.stringify(text)}」動到下一行 →「${JSON.stringify(out)}」`);
      assert.ok(!out.includes(secret), `「${JSON.stringify(text)}」沒遮掉 →「${JSON.stringify(out)}」`);
    }
  };

  test("電話後面換行接年份：只遮電話", () => {
    for (const [first, secret] of [
      ["手機：0912-345-678", "345"], ["手機：0912345678", "345678"], ["電話 0912 345 678", "345"], ["+886 912 345 678", "345"],
      ["電話：02-2345-6789", "6789"], ["(02) 2345-6789", "6789"], ["０９１２－３４５－６７８", "３４５"], ["聯絡電話：07-123-4567", "4567"]
    ] as const) keepsNext(first, secret);
  });

  test("生日後面換行接年份：只遮生日", () => {
    for (const [first, secret] of [
      ["生日：1990/03/05", "1990"], ["生日：1990年3月5日", "1990"], ["出生：民國79年3月5日", "79年"], ["生日 79/03/05", "79/03"], ["生日：3月5日", "3月5日"], ["DOB: 1990-03-05", "1990"]
    ] as const) keepsNext(first, secret);
  });

  test("生日只寫到年月：年月整個遮掉，下一行的年份照樣留著", () => {
    for (const [first, ...secrets] of [
      ["生日：1990/03", "1990", "03"], ["生日：1990.03", "1990", "03"], ["生日：1990-03", "1990", "03"], ["生日：1990年3月", "1990", "3月"],
      ["生日：民國79年3月", "79", "3月"], ["生日 79/03", "79", "03"], ["生日 79.03", "79", "03"], ["生日 79-03", "79", "03"],
      ["出生年月：1990/03", "1990", "03"], ["DOB: 1990/03", "1990", "03"], ["1990/03出生", "1990", "03"], ["生日：１９９０／０３", "１９９０", "０３"]
    ] as const)
      for (const next of NEXT) for (const gap of ["\n", "\r\n"]) {
        const text = `${first}${gap}${next}`, out = redact(text, zh);
        assert.ok(out.endsWith(`${gap}${next}`), `「${JSON.stringify(text)}」動到下一行 →「${JSON.stringify(out)}」`);
        const head = out.slice(0, -(gap + next).length);
        for (const secret of secrets) assert.ok(!head.includes(secret), `「${JSON.stringify(text)}」留下 ${secret} →「${JSON.stringify(out)}」`);
      }
  });

  test("9 碼的 04 市話後面換行接經歷：只遮電話", () => {
    for (const [first, secret] of [["電話：04-723-4567", "4567"], ["04-723-4567", "4567"], ["電話：04-8321234", "8321234"], ["04-8321234", "8321234"], ["聯絡電話：(04) 723-4567", "4567"]] as const)
      for (const next of ["5 年門市經驗", "108 年起任店長", "2019 迄今", "2019 加入某公司"]) for (const gap of ["\n", "\r\n"]) {
        const text = `${first}${gap}${next}`, out = redact(text, zh);
        assert.ok(out.endsWith(`${gap}${next}`), `「${JSON.stringify(text)}」動到下一行 →「${JSON.stringify(out)}」`);
        assert.ok(!out.includes(secret), `「${JSON.stringify(text)}」沒遮掉 →「${JSON.stringify(out)}」`);
      }
  });

  test("被斷行切開的 10 碼 04 號碼仍要整個遮", () => {
    for (const [phone, parts] of [
      ["04-2345\n6789", ["2345", "6789"]], ["04-\n2345-6789", ["2345", "6789"]], ["(04) 2345\n6789", ["2345", "6789"]], ["04 2345 67\n89", ["2345", "67", "89"]], ["0423\n456789", ["456789"]]
    ] as const) {
      check(zh, `電話：${phone}`, [...parts]);
      check(zh, `電話：${phone}\n5 年門市經驗`, [...parts], ["\n5 年門市經驗"]);
    }
  });

  test("生日標籤自成一行，下一行日期後面還有別的字：只遮生日", () => {
    for (const [next, secrets, rest] of [
      ["1990/03 性別：男", ["1990", "03"], "性別：男"], ["1990/03 (33歲)", ["1990", "03"], "(33歲)"], ["民國79年3月(33歲)", ["79", "3月"], "(33歲)"],
      ["1990/03｜男", ["1990", "03"], "｜男"], ["1990年3月 男", ["1990", "3月"], " 男"]
    ] as const)
      for (const label of ["生日", "生日："]) for (const gap of ["\n", "\r\n"]) check(zh, `${label}${gap}${next}`, [...secrets], [label, rest]);
  });

  test("「生日」後面空著，下一行是經歷：一個字都不能動", () => {
    for (const label of ["生日", "生日："]) for (const gap of ["\n", "\r\n"]) for (const next of ["2019 年起任店長", "2019年3月到職", "108 年起任店長"]) {
      const text = `${label}${gap}${next}`;
      assert.equal(redact(text, zh), text, JSON.stringify(text));
    }
  });

  test("生日把年份寫在後面（月/年）：整個遮掉", () => {
    for (const value of ["03/1990", "3/1990", "34/1990.03"]) for (const label of ["生日：", "生日 ", "DOB: "]) {
      const out = redact(`${label}${value}\n熟悉庫存管理`, zh);
      assert.ok(out.endsWith("\n熟悉庫存管理"), JSON.stringify(out));
      assert.doesNotMatch(out.slice(0, out.indexOf("\n")), /\d/, `「${label}${value}」→「${JSON.stringify(out)}」`);
    }
  });

  test("被斷行切開的同一支電話仍要遮，後面的年份照樣留著", () => {
    for (const [phone, parts] of [
      ["0912-345\n678", ["345", "678"]], ["0912-\n345-678", ["345", "678"]], ["0912\n345678", ["345678"]], ["0912 345\n678", ["345", "678"]],
      ["02-2345\n6789", ["2345", "6789"]], ["+886 912\n345 678", ["345", "678"]]
    ] as const) {
      check(zh, `手機：${phone}`, [...parts]);
      check(zh, `手機：${phone}\n2019-2023 某公司`, [...parts], ["\n2019-2023 某公司"]);
    }
  });

  test("一份混在一起的履歷，處理兩次結果一樣", () => {
    const text = "姓名：王小明\nEmail：ming.wang@example.com\n手機：0912-345-678\n生日：1990年3月5日\n地址：台北市信義區松仁路100號5樓\n身分證：A123456789\n2019 年起任店長，年營收 12,500,000 元，熟 Excel VBA。";
    check(zh, text, ["王小明", "ming.wang", "345-678", "1990年", "松仁路", "A123456789"], ["2019 年起任店長", "12,500,000 元", "Excel VBA"]);
    const once = redact(text, zh);
    assert.equal(redact(once, zh), once);
  });
});
