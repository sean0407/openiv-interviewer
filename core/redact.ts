// 送 AI 前移除個資：姓名、Email、電話、生日、地址、證號、照片、帳號與網址。
// 先做一份好比對的副本（全形轉半形、拿掉零寬字元），再回原文挖掉同樣的位置，沒命中的字完全不動。
// 會從很多位置重新開始的比對，重複次數都要有上限：不可信的長文字才不會讓它慢到停住。
const HIDDEN = /[\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff\r]/;

function half(c: string) {
  const n = c.charCodeAt(0);
  if (n >= 0xff01 && n <= 0xff5e) return String.fromCharCode(n - 0xfee0);
  if (n === 0x3000 || n === 0xa0) return " ";
  return (n >= 0x2010 && n <= 0x2015) || n === 0x2212 ? "-" : c;
}
/** at[i] 是副本第 i 個字在原文的位置。 */
function fold(text: string) {
  const at: number[] = [];
  let flat = "";
  for (let i = 0; i < text.length; i += 1) {
    if (HIDDEN.test(text[i]!)) continue;
    flat += half(text[i]!);
    at.push(i);
  }
  return { flat, at };
}

const HAN = "\\p{Script=Han}";
const LATIN = "[\\p{Script=Latin}\\p{M}]";
const S = "[ \\t]{0,4}";
const G = `${S}(?:\\n${S})?`; // PDF 會在中間斷行，最多一次
const CN = "[〇零一二三四五六七八九十百]";
const NO = `(?:\\d{1,5}|${CN}{1,7})`;
const YEAR = `(?:\\d{2,4}|${CN}{2,6})`;
const DAY = "(?:\\d{1,2}|[一二三四五六七八九十]{1,3})";
const ERA = `(?:(?:民國|西元)${G})?`;
const YMD = `${ERA}(?:${YEAR}${G}年${G}${DAY}${G}月${G}${DAY}(?:${G}[日號])?|\\d{2,4}${G}[-/.]${G}\\d{1,2}${G}[-/.]${G}\\d{1,2})`;
const YM = `${ERA}${YEAR}${G}年(?:${G}${DAY}${G}月)?`;
const MD = `${DAY}${S}月${S}${DAY}${S}[日號]`;
const DATE = `(?:${YMD}|\\d{1,2}(?:st|nd|rd|th)?[ -][a-z]{3,9}\\.?,?[ -]\\d{4}|[a-z]{3,9}\\.? \\d{1,2}(?:st|nd|rd|th)?,? \\d{4}|\\d{1,2}[-/.]\\d{1,2}[-/.]\\d{4}|${YM}|${MD}|\\d{6,8}|\\d{1,2}[-/]\\d{1,2})`;
const BORN = "(?:出生年月日|出生日期|生日|出生|date of birth|birth ?date|birthday|\\bdob|\\bborn)";
const CITY = "(?:[台臺][北中南東]|新北|桃園|高雄|基隆|新竹|嘉義|苗栗|彰化|南投|雲林|屏東|宜蘭|花蓮|澎湖|金門|連江)[縣市]";
const ROAD = "(?:(?<![網線電道思鐵通迴套出公])路|街|大道)"; // 網路、通路這些不是路名
const FLOOR = `(?:${S}之${S}${NO})?(?:${G},?${S}(?:地下)?${NO}${S}(?:樓|F\\b))?(?:${S}之${S}${NO})?(?:${S}[A-Z\\d]{1,5}${S}室)?`;
const DOOR = `${NO}(?:${S}[-之]${S}${NO})?${S}號${FLOOR}`;
const URL_END = "[^\\s)\"'<>,。;、]";
const IMAGE = "\\.(?:jpe?g|png|gif|webp|heic|bmp|svg)";
const SITES = "(?:[a-z-]{2,10}\\.)?(?:linkedin|facebook|fb|instagram|github|gitlab|twitter|x|threads|medium|behance|dribbble|cakeresume|cake|youtube|tiktok|line|t)\\.(?:com|net|me|io)";
const TLD = "(?:com|net|org|edu|gov|tw|io|me|cc|jp|hk|cn)\\b";
const APPS = "(?:line|wechat|微信|telegram|skype|instagram|\\big)";
const HANDLE = "@?[a-z\\d][\\w.-]{2,40}";

type Rule = [label: string, pattern: RegExp, ok?: (hit: string) => boolean];
const RULES: Rule[] = [
  ["照片", /!\[[^\]]{0,300}\]\([^)]{0,2000}\)|<img\b[^>]{0,2000}>|data:image\/[\w.+-]{1,40};base64,[a-z\d+/=]*(?:\n[a-z\d+/=]{40,})*/giu],
  ["照片", new RegExp(`https?://${URL_END}{1,2000}${IMAGE}(?:\\?${URL_END}*)?|(?<=(?:照片|大頭照|相片|photo)${S}:${S})https?://\\S+`, "giu")],
  // 看不出是不是個人網址，所以網址一律拿掉
  ["網址", new RegExp(`(?:https?://|(?<![\\w.@-])www\\.)${URL_END}+|(?<![\\w.@/-])${SITES}/${URL_END}+`, "giu")],
  ["網址", new RegExp(`(?<=(?:個人網站|個人網頁|個人頁面|作品集|部落格|portfolio|website|blog)${S}[:是]${S})[a-z\\d-]{1,63}(?:\\.[a-z\\d-]{1,63}){1,5}(?:/${URL_END}*)?`, "giu")],
  // 點前後有空格、斷行或全形句點時，後面要是 com 這類字，才不會吃到下一句
  ["Email", new RegExp(`(?<![\\w.%+-])[\\w.%+-]+ ?(?:@|[[(]at[\\])])${G}[\\w-]{1,63}(?:\\.[\\w-]{1,63}|(?: dot | ?點 ?)[\\w-]{1,63}|${G}[.。]${G}${TLD})+`, "giu")],
  // 唸出來的：at 是常用字，所以網域的點也要是唸的才算
  ["Email", /(?<![\w.%+-])[\w.%+-]{1,64}(?:(?: (?:dot|underscore|dash) | ?(?:點|底線) ?)[\w.%+-]{1,64}){0,5}(?: at | ?小老鼠 ?)[\w-]{1,63}(?:(?: dot | ?點 ?)[\w-]{1,63}){1,4}/giu],
  // 「LINE Pay」「line by line」「product line: …」不是帳號
  ["帳號", new RegExp(`(?<=(?<![a-z])${APPS} ?(?:(?:id|帳號) ?(?:[:=是為] ?)?|[是為] ?))${HANDLE}`, "giu")],
  ["帳號", new RegExp(`(?<=(?<![a-z] ?)${APPS} ?: ?)${HANDLE}(?= {0,4}(?:$|[\\n,;、。|/)]))`, "giu")],
  ["生日", new RegExp(`(?<=${BORN}${S}(?:[:為是於在]|on|in)?${S})${DATE}`, "giu")],
  ["生日", new RegExp(`(?<=${BORN}${S}:?${S}\\n${S})${YMD}`, "giu")],
  ["生日", new RegExp(`${ERA}${YEAR}${S}年次(?![要數級])`, "giu")],
  // 「3月5日生效」「生產」不是生日
  ["生日", new RegExp(`(?:${YMD}|${YM}|${MD})${S}(?:出生(?!率)|是?(?:我的?)?生日|生(?=[於的]|\\P{Script=Han}|$))`, "giu")],
  ["地址", new RegExp(`(?<=(?:地址|住址|(?<!\\b(?:ip|mac|web|e-?mail) )\\baddress)${S}:${S})[^\\s。;|][^\\n。;|]*`, "giu")],
  ["地址", new RegExp(`(?:\\d{3,6}${S})?(?:[台臺]灣${S})?${CITY}[^,。;、]{0,30}?(?:路|街|大道|巷|村|里)[^,。;、]{0,30}?${DOOR}`, "giu")],
  ["地址", new RegExp(`${HAN}{1,6}${ROAD}(?:${G}${NO}${S}段)?(?:${G}${NO}${S}巷)?(?:${G}${NO}${S}弄)?${G}${DOOR}`, "giu")],
  // 沒講門牌：要說是住的地方才算，不然「在台北市復興路門市工作」也會被拿掉
  ["地址", new RegExp(`(?<=(?:住|[我老]家)(?:在|於)?${S}|戶籍地?${S}[:在是]?${S})(?:${CITY}|${HAN}{1,3}[縣市區])[^\\n,。;、]{0,20}?${ROAD}(?:${S}${NO}${S}[段巷弄]){0,3}`, "giu")],
  // 後面接的城市要大寫開頭，才不會把整句英文吃掉，所以不加 i
  ["地址", /(?:\d{1,3}F\.?(?:-\d{1,3})?, ?)?\b[Nn]o\. ?\d{1,5}(?:-\d{1,4})?, ?(?:(?:Ln|Lane|Aly|Alley|Sec|Section)\.? ?\d{1,4}, ?){0,4}[A-Z][\w .'-]{0,40}?(?:Rd|Road|St|Street|Ave|Avenue|Blvd|Boulevard)\b\.?(?:, ?[A-Z][\w'-]{0,30}(?: [A-Z][\w'-]{0,30}){0,4}(?: (?:City|County))?(?: \d{3,6})?){0,5}/gu]
];

const groups = (hit: string) => hit.match(/\d+/g) ?? [];
const year = (g: string) => /^(?:19|20)\d\d$/.test(g);
/** 「09/12 10/15 09」「09-12 2024-09」「05-2019-2020」是日期不是電話。 */
function phone(hit: string) {
  if (/^[(+]/.test(hit)) return true;
  const g = groups(hit), rest = g.slice(1);
  if (rest[0] && rest.every(year)) return false;
  if (rest.some(year) && rest.some((x) => x.length < 3)) return false;
  return g.length < 3 || g.some((x) => x.length > 2) || (new Set(hit.match(/\D+/g)).size === 1 && !/[/,、.]/.test(hit));
}
/** 市話連區碼是 9 或 10 碼；「0830 0930 1015」不是。 */
const landline = (hit: string) => phone(hit) && (/^\+?886/.test(hit) || [9, 10].includes(groups(hit.split(/分機|ext|#/i)[0]!).join("").length));

// 這幾條在「中文數字也換成阿拉伯數字」的副本上比對；一個字換一個字，位置不變
const DIGITS = "〇一二三四五六七八九";
const NUMBERS: Rule[] = [
  ["證號", /(?<![a-z\d])[a-z](?:[1289a-d]\d{8}|[ \t\n-]{1,2}[1289]\d{8}|[1289]\d{2}-\d{3}-\d{3}|[1289]\d{0,7}\n\d{1,8}(?<=[a-z][\d\n]{10}))(?![a-z\d])/giu],
  ["證號", new RegExp(`(?<=(?:身[分份]證|居留證|護照|健保卡|證件|證號|\\bpassport)(?:統一編號|字號|號碼|號| ?no\\.?)?${S}[:是為]?${S})[a-z]{0,2}(?:[ \\t\\n-]{0,2}\\d){7,12}(?!\\d)`, "giu")],
  ["電話", /(?<!\d)(?:\+?886[ .-]?(?:\(0\)|0)?|0)9(?:[ -]?\d{8}|\d{2}([ .-]?)\d{3}\1\d{3})(?!\d)/gu],
  // 前面不能是「數字加分隔」，才不會把 2018-03 2019-2020 這種期間當電話
  ["電話", /(?<!\d[-./]?)(?:\+?886[ \t\n.-]{0,2}(?:\(0\)|0)?|0)[ \t\n-]{0,2}9(?:[ \t\n.,/、·-]{0,3}\d){8}(?!\d)/gu, phone],
  ["電話", /(?<!\d[-./]?)(?:\+?886[ .-]?\(?0?|\(?0)[2-8]\d{0,2}\)?[ \t\n./-]{0,2}\d{3,4}[ \t\n./-]{0,2}\d{3,4}(?!\d)(?: ?(?:分機|ext\.?|#) ?\d{1,6})?/giu, landline],
  ["電話", /(?<!\d[-./]?)0([ -])[2-8](?:\1\d){7,8}(?![ -]?\d)/gu],
  ["電話", /\+(?:[ .()-]{0,2}\d){8,15}(?!\d)/gu],
  ["電話", /(?<=(?:電話|手機|\btel|\bphone|\bmobile)(?:號碼)?\.? ?[:是為]? ?)\(?\d(?:[ .()\n-]{0,2}\d){6,14}(?!\d)/giu, (hit) => !groups(hit).every(year)]
];

const COMPOUND = ["歐陽", "司馬", "上官", "諸葛", "司徒", "司空", "夏侯", "皇甫", "尉遲", "公孫", "慕容", "令狐", "長孫", "宇文", "東方", "南宮", "端木", "范姜", "張簡", "張廖"];
const TITLES = "先生|小姐|女士|太太|同學|老師|副總經理|總經理|經理|副理|協理|襄理|主任|副店長|店長|組長|課長|處長|部長|廠長|院長|校長|所長|隊長|班長|總監|副總|總裁|董事長|執行長|主管|工程師|設計師|護理師|醫師|律師|會計師|教授|博士|專員|助理|秘書|顧問|大哥|大姐|大姊|哥|姐|姊|兄|董|總";
// 姓氏剛好是常用詞的最後一個字時（擔任經理、提高主管…），前面接這些字就不是在叫人
const NOT_AFTER: Record<string, string> = { 任: "擔升歷兼現曾前新就出接上委專信勝責", 高: "提最更較很極升", 方: "對官地雙各我他資甲乙", 程: "課工流過製", 成: "完達組", 連: "串相" };

const escape = (s: string) => s.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");

function nameRules(name: string): RegExp[] {
  const folded = fold(name).flat.normalize("NFC");
  const out: RegExp[] = [];

  const han = [...folded].filter((c) => /\p{Script=Han}/u.test(c)).join("");
  if (han.length > 1) {
    const surname = COMPOUND.find((s) => han.startsWith(s) && han.length > s.length) ?? [...han][0]!;
    const given = han.slice(surname.length);
    const not = NOT_AFTER[surname] ? `(?<![${NOT_AFTER[surname]}])` : "";
    out.push(new RegExp([...han].join(G), "gu"));
    out.push(new RegExp([...given].length > 1 ? [...given].join(S) : `阿${given}`, "gu"));
    out.push(new RegExp(`${not}${surname}${S}(?:${TITLES})|(?<=姓${S}[:是]?${S})${surname}`, "gu"));
    // 小王、老王；常用詞的姓不做（小程式、小高峰）
    if (!not) out.push(new RegExp(`[小老]${surname}`, "gu"));
  }

  const words = folded.replace(/\p{Script=Han}+/gu, " ").match(/\p{L}[\p{L}\p{M}'’-]*/gu) ?? [];
  if (words[0]) {
    const alone = (body: string) => `(?<!${LATIN})(?:(?:Mr|Ms|Mrs|Miss|Dr|Prof)\\.?[ \\t]{1,4})?(?:${body})(?!${LATIN})`;
    const loose = (w: string) => w.split("-").filter(Boolean).map(escape).join("[ -]?");
    const last = words.at(-1)!, first = words.slice(0, -1);
    if (first[0]) {
      const orders = [words, [last, ...first], [first[0], last], [last, first[0]]];
      out.push(new RegExp(alone(orders.map((o) => o.map(loose).join("[ \\t\\n,._-]{0,4}")).join("|")), "giu"));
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
  const { flat, at } = fold(text);
  const digits = flat.replace(/[零〇一二三四五六七八九]/g, (c) => String(Math.max(0, DIGITS.indexOf(c))));
  const rules: Rule[] = [...RULES, ...nameRules(who.name).map((r): Rule => ["姓名", r])];
  const email = fold(who.email.trim()).flat;
  if (email) rules.push(["Email", new RegExp([...email].map(escape).join("\\n?"), "giu")]);

  const find = (from: string, list: Rule[]) =>
    list.flatMap(([label, pattern, ok]) => [...from.matchAll(pattern)].filter((m) => m[0] && (!ok || ok(m[0]))).map((m) => ({ label, from: m.index, to: m.index + m[0].length })));
  const hits = [...find(flat, rules), ...find(digits, NUMBERS)].sort((a, b) => a.from - b.from || b.to - a.to);

  let out = "", done = 0;
  for (let i = 0; i < hits.length; ) {
    const { label, from } = hits[i]!;
    let to = hits[i]!.to;
    // 重疊的合成一段，不留下半截
    for (i += 1; i < hits.length && hits[i]!.from < to; i += 1) to = Math.max(to, hits[i]!.to);
    out += `${text.slice(done, at[from]!)}[${label}]`;
    done = at[to - 1]! + 1;
  }
  return out + text.slice(done);
}
