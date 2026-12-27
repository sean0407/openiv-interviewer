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

  test("一份混在一起的履歷，處理兩次結果一樣", () => {
    const text = "姓名：王小明\nEmail：ming.wang@example.com\n手機：0912-345-678\n生日：1990年3月5日\n地址：台北市信義區松仁路100號5樓\n身分證：A123456789\n2019 年起任店長，年營收 12,500,000 元，熟 Excel VBA。";
    check(zh, text, ["王小明", "ming.wang", "345-678", "1990年", "松仁路", "A123456789"], ["2019 年起任店長", "12,500,000 元", "Excel VBA"]);
    const once = redact(text, zh);
    assert.equal(redact(once, zh), once);
  });
});
