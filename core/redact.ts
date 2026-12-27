// 送 AI 評分前移除個資：姓名、Email、電話、生日、地址、證號、照片。
// 先做一份等長的半形副本來比對，再回原文挖掉同樣的位置，沒命中的字完全不動。
const fold = (s: string) =>
  s.replace(/[\uff01-\uff5e\u3000\u00a0\u2010-\u2015\u2212]/g, (c) => {
    const n = c.charCodeAt(0);
    return n >= 0xff01 ? String.fromCharCode(n - 0xfee0) : n === 0x3000 || n === 0xa0 ? " " : "-";
  });

const HAN = "\\p{Script=Han}";
const LATIN = "[\\p{Script=Latin}\\p{M}]";
const S = "[ \\t]{0,4}"; // 不跨行；要有上限，不然一長串空白會讓比對慢到停住
const NUM = "[\\d一二三四五六七八九十]+";
const YMD = `(?:民國|西元)?${S}\\d{2,4}${S}(?:年|[-/.])${S}\\d{1,2}${S}(?:月|[-/.])${S}\\d{1,2}(?:${S}[日號])?`;
const YM = `(?:民國|西元)?${S}\\d{2,4}${S}年(?:${S}\\d{1,2}${S}月)?`;
const DATE = `(?:${YMD}|\\d{1,2}(?:st|nd|rd|th)?[ -][a-z]{3,9}\\.?,?[ -]\\d{4}|[a-z]{3,9}\\.? \\d{1,2}(?:st|nd|rd|th)?,? \\d{4}|\\d{1,2}[-/.]\\d{1,2}[-/.]\\d{4}|${YM}|\\d{6,8})`;
const CITY = "(?:[台臺][北中南東]|新北|桃園|高雄|基隆|新竹|嘉義|苗栗|彰化|南投|雲林|屏東|宜蘭|花蓮|澎湖|金門|連江)[縣市]";
const FLOOR = `(?:${S}之${S}\\d+)?(?:${S},?${S}(?:地下)?${NUM}${S}(?:樓|F\\b))?(?:${S}之${S}\\d+)?(?:${S}[A-Z\\d]+${S}室)?`;
const IMAGE = "\\.(?:jpe?g|png|gif|webp|heic|bmp|svg)";

const RULES: [label: string, pattern: RegExp][] = [
  ["照片", /!\[[^\]]*\]\([^)]*\)|<img\b[^>]*>|data:image\/[\w.+-]+;base64,[a-z\d+/=]*(?:\r?\n[a-z\d+/=]{40,})*/giu],
  ["照片", new RegExp(`https?://[^\\s)"'<>,。]+${IMAGE}(?:\\?[^\\s)"'<>,。]*)?|(?<=(?:照片|大頭照|相片|photo)${S}:${S})https?://\\S+`, "giu")],
  ["Email", /(?<![\w.%+-])[\w.%+-]+ ?(?:@|[[(]at[\])]) ?[\w-]+(?:\.[\w-]+)+/giu],
  ["證號", /(?<![a-z\d])[a-z][1289a-d]\d{8}(?![a-z\d])/giu],
  ["生日", new RegExp(`(?<=(?:出生年月日|出生日期|生日|出生|date of birth|birth ?date|birthday|\\bdob|\\bborn)${S}(?:[:為是於]|on|in)?${S})${DATE}`, "giu")],
  // 「3月5日生效」「生產」不是生日
  ["生日", new RegExp(`(?:${YMD}|${YM})${S}(?:出生(?!率)|生(?=於|\\P{Script=Han}|$))`, "giu")],
  ["地址", new RegExp(`(?<=(?:地址|住址|(?<!\\b(?:ip|mac|web|e-?mail) )\\baddress)${S}:${S})[^\\s。;|][^\\n。;|]*`, "giu")],
  ["地址", new RegExp(`(?:\\d{3,6}${S})?(?:[台臺]灣${S})?${CITY}[^\\n,。;、]{0,30}?(?:路|街|大道|巷|村|里)[^\\n,。;、]{0,30}?\\d+${S}號${FLOOR}`, "giu")],
  ["地址", new RegExp(`${HAN}{1,6}(?:路|街|大道)(?:${S}${NUM}${S}段)?(?:${S}\\d+${S}巷)?(?:${S}\\d+${S}弄)?${S}\\d+(?:[-之]\\d+)?${S}號${FLOOR}`, "giu")],
  // 後面接的城市要大寫開頭，才不會把整句英文吃掉，所以不加 i
  ["地址", /(?:\d+F\.?(?:-\d+)?, ?)?\b[Nn]o\. ?\d+(?:-\d+)?, ?(?:(?:Ln|Lane|Aly|Alley|Sec|Section)\.? ?\d+, ?)*[A-Z][\w .'-]{0,40}?(?:Rd|Road|St|Street|Ave|Avenue|Blvd|Boulevard)\b\.?(?:, ?[A-Z][\w'-]*(?: [A-Z][\w'-]*)*(?: (?:City|County))?(?: \d{3,6})?)*/gu],
  ["電話", /(?<!\d)(?:\+?886[ .-]?(?:\(0\)|0)?|0)9(?:[ .-]?\d){8}(?!\d)/gu],
  // 前面不能是「數字加分隔」，才不會把 2018-03 2019-2020 這種期間當市話
  ["電話", /(?<!\d[-./]?)(?:\+?886[ .-]?\(?0?|\(?0)[2-8]\d{0,2}\)?[ .-]?\d{3,4}[ .-]?\d{3,4}(?!\d)(?: ?(?:分機|ext\.?|#) ?\d{1,6})?/giu],
  ["電話", /\+(?:[ .()-]{0,2}\d){8,15}(?!\d)|(?<=(?:電話|手機|\btel|\bphone|\bmobile)\.? ?:? ?)\(?\d(?:[ .()-]{0,2}\d){6,14}(?!\d)/giu]
];

const COMPOUND = ["歐陽", "司馬", "上官", "諸葛", "司徒", "司空", "夏侯", "皇甫", "尉遲", "公孫", "慕容", "令狐", "長孫", "宇文", "東方", "南宮", "端木", "范姜", "張簡", "張廖"];
const TITLES = "先生|小姐|女士|太太|同學|老師|副總經理|總經理|經理|副理|協理|襄理|主任|副店長|店長|組長|課長|處長|部長|廠長|院長|校長|所長|隊長|班長|總監|副總|總裁|董事長|執行長|主管|工程師|設計師|護理師|醫師|律師|會計師|教授|博士|專員|助理|秘書|顧問|大哥|大姐|大姊|哥|姐|姊|兄|董|總";
// 姓氏剛好是常用詞的最後一個字時（擔任經理、提高主管…），前面接這些字就不是在叫人
const NOT_AFTER: Record<string, string> = { 任: "擔升歷兼現曾前新就出接上委專信勝責", 高: "提最更較很極升", 方: "對官地雙各我他資甲乙", 程: "課工流過製", 成: "完達組", 連: "串相" };

const escape = (s: string) => s.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");

function nameRules(name: string): RegExp[] {
  const folded = fold(name).normalize("NFC");
  const out: RegExp[] = [];

  const han = [...folded].filter((c) => /\p{Script=Han}/u.test(c)).join("");
  if (han.length > 1) {
    const surname = COMPOUND.find((s) => han.startsWith(s) && han.length > s.length) ?? [...han][0]!;
    const given = han.slice(surname.length);
    const not = NOT_AFTER[surname] ? `(?<![${NOT_AFTER[surname]}])` : "";
    out.push(new RegExp([...han].join(S), "gu"));
    out.push(new RegExp([...given].length > 1 ? [...given].join(S) : `阿${given}`, "gu"));
    out.push(new RegExp(`${not}${surname}${S}(?:${TITLES})|(?<=姓${S}[:是]?${S})${surname}`, "gu"));
    // 小王、老王；常用詞的姓不做（小程式、小高峰）
    if (!not) out.push(new RegExp(`[小老]${surname}`, "gu"));
  }

  const words = folded.replace(/\p{Script=Han}+/gu, " ").match(/\p{L}[\p{L}\p{M}'’-]*/gu) ?? [];
  if (words[0]) {
    const alone = (body: string) => `(?<!${LATIN})(?:(?:Mr|Ms|Mrs|Miss|Dr|Prof)\\.?[ \\t]+)?(?:${body})(?!${LATIN})`;
    const loose = (w: string) => w.split("-").filter(Boolean).map(escape).join("[ -]?");
    const last = words.at(-1)!, first = words.slice(0, -1);
    if (first[0]) {
      const orders = [words, [last, ...first], [first[0], last], [last, first[0]]];
      out.push(new RegExp(alone(orders.map((o) => o.map(loose).join("[ \\t,._-]*")).join("|")), "giu"));
    }
    for (const w of words.filter((x) => [...x].length > 1)) {
      // 短的名字常和一般英文字同形（will、may、an），單獨出現時要大寫開頭才算
      if (w.length > 4) out.push(new RegExp(alone(loose(w)), "giu"));
      else out.push(new RegExp(alone([w[0]!.toUpperCase() + w.slice(1).toLowerCase(), w.toUpperCase()].map(loose).join("|")), "gu"));
    }
  }
  return out;
}

export function redact(text: string, who: { name: string; email: string }): string {
  const flat = fold(text);
  const rules: [string, RegExp][] = [...RULES, ...nameRules(who.name).map((r): [string, RegExp] => ["姓名", r])];
  if (who.email.trim()) rules.push(["Email", new RegExp(escape(fold(who.email.trim())), "giu")]);

  const hits = rules
    .flatMap(([label, pattern]) => [...flat.matchAll(pattern)].map((m) => ({ label, from: m.index, to: m.index + m[0].length })))
    .filter((h) => h.to > h.from)
    .sort((a, b) => a.from - b.from || b.to - a.to);

  let out = "", at = 0;
  for (let i = 0; i < hits.length; ) {
    const { label, from } = hits[i]!;
    let to = hits[i]!.to;
    // 重疊的合成一段，不留下半截
    for (i += 1; i < hits.length && hits[i]!.from < to; i += 1) to = Math.max(to, hits[i]!.to);
    out += `${text.slice(at, from)}[${label}]`;
    at = to;
  }
  return out + text.slice(at);
}
