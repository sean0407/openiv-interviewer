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
export function fold(text: string) {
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
const DAY = "(?:\\d{1,2}|[〇零一二三四五六七八九十]{1,3})";
const ERA = `(?:(?:民國|西元)${G})?`;
// 日在下一行時，要看得出是被切開的，不是下一行自己的「2019-2023」「5 年經驗」
const SPLIT = `(?!\\d|${CN}|${S}[年月個人歲名項.、)/-])`;
const LAST_DAY = `(?:${S}${DAY}(?:${G}[日號])?|${S}\\n${S}${DAY}(?:${G}[日號]|${SPLIT}))`;
const LAST_NUMBER = `(?:${S}[-/.]${S}(?!(?:19|20)\\d\\d)\\d{1,2}|${S}(?:\\n${S}[-/.]|[-/.]${S}\\n)${S}\\d{1,2}${SPLIT})`;
const YMD = `${ERA}(?:${YEAR}${G}年${G}${DAY}${G}月${LAST_DAY}|\\d{2,4}${G}[-/.]${G}\\d{1,2}${LAST_NUMBER})`;
const YM = `${ERA}${YEAR}${G}年(?!代)(?:${G}${DAY}${G}月)?`;
const Y_M = `(?:\\d{1,2}${S}[-/.]${S}(?:19|20)\\d\\d(?!\\d)|${ERA}\\d{2,4}${S}[-/.]${S}\\d{1,2}(?!\\d))`; // 03/1990、1990/03
const D_M_Y = "\\d{1,2}[-/.]\\d{1,2}[-/.]\\d{4}";
const MD = `${DAY}${S}月${S}${DAY}${S}[日號]`;
const AGE_FIRST = `(?:1[3-9]|[2-9]\\d)${S}歲?${S}[/|,、]${S}(?=(?:19|20)\\d\\d${S}[-/.年])(?:${YMD}|${YM}|${Y_M})`; // 「年齡/生日：34/1990.03」
const DATE = `(?:${AGE_FIRST}|${YMD}|\\d{1,2}(?:st|nd|rd|th)?[ -][a-z]{3,9}\\.?,?[ -]\\d{4}|[a-z]{3,9}\\.? \\d{1,2}(?:st|nd|rd|th)?,? \\d{4}|${D_M_Y}|${YM}|${MD}|\\d{6,8}|${Y_M}|\\d{1,2}[-/]\\d{1,2})`;
const BORN = "(?:出生年月日|出生年月|出生日期|生日|出生|date of birth|birth ?date|birthday|\\bdob|\\bborn)";
// 日期後面接的是這些，才是個人資料那一行，不是「2019/03 到職」「2019/03 男裝部」
const ABOUT_ME = `(?:性別|年齡|婚姻|[已未]婚|血型|籍貫|國籍|星座|身高|[男女](?=性|\\P{Script=Han}|$)|(?:現年|今年|年齡)?${S}${NO}${S}歲(?!以|到|至|[-~]))`;
const CITY = "(?:[台臺][北中南東]|新北|桃園|高雄|基隆|新竹|嘉義|苗栗|彰化|南投|雲林|屏東|宜蘭|花蓮|澎湖|金門|連江)[縣市]";
const ROAD = "(?:(?<![網線電道思鐵通迴套出公])路|街|大道)"; // 網路、通路這些不是路名
const FLOOR = `(?:${S}之${S}${NO})?(?:${S}[A-Z\\d甲乙丙丁]{1,3}${S}棟)?(?:${G},?${S}(?:地下)?${NO}${S}(?:樓|F\\b))?(?:${S}之${S}${NO})?(?:${S}[A-Z\\d]{1,5}${S}室)?`;
const DOOR = `${NO}(?:${S}[-之]${S}${NO})?${S}號${FLOOR}`;
const ADDRESS = "(?:地址|住址|(?<!\\b(?:[Ii][Pp]|[Mm][Aa][Cc]|[Ww]eb|[Ee]-?mail) )\\b(?:[Aa]ddress|ADDRESS))"; // 用在分大小寫的規則
const URL_END = "[^\\s)\"'<>,。;、]";
const IMAGE = "\\.(?:jpe?g|png|gif|webp|heic|bmp|svg)";
const SITES = "(?:[a-z-]{2,10}\\.)?(?:linkedin|facebook|fb|instagram|github|gitlab|twitter|x|threads|medium|behance|dribbble|cakeresume|cake|youtube|tiktok|line|t)\\.(?:com|net|me|io)";
const TLD = "(?:com|net|org|edu|gov|tw|io|me|cc|jp|hk|cn)\\b";
const SITE_END = "(?:com|net|org|edu|gov|tw|io|me|cc|jp|hk|cn|dev|app|co|ai|info|biz|xyz|site|page|design|studio|online|blog|art|tech)(?![\\w-])";
const APPS = "(?:(?<!\\b(?:production|product|assembly) ?)line|wechat|微信|telegram|skype|instagram|\\big)";
const HANDLE = "@?[a-z\\d][\\w.-]{2,40}";
// 沒有冒號時，後面像地點才算：「地址是新的」「地址在網站上」不是
const PLACE = `(?:(?:[臺台]灣)?${HAN}{2}[縣市]|${HAN}{1,6}[市區鄉鎮]${HAN}{1,6}${ROAD}|${HAN}{1,6}${ROAD}${S}${NO}${S}[段巷弄號])`;

// 「good at ASP dot NET」「worked at Yahoo.com」：at 前面是這些字時不是 Email
const NOT_USER = /^(?:good|great|expert|experts|skilled|proficient|excellent|look|looking|looked|work|works|worked|working|job|role|intern|interned|internship|engineer|developer|designer|manager|director|specialist|assistant|lead|leader|team|staff|employee|sales|marketing|based|was|is|am|are|been|be|me|us|it|people|started|joined|stayed|arrived|sold|listed|hosted|available)$/i;
const MAILBOX = /(?:^|\.)(?:gmail|googlemail|yahoo|ymail|kimo|hotmail|outlook|live|msn|icloud|me|mac|aol|gmx|zoho|proton|protonmail|hinet|pchome|seed|qq|163|126|foxmail)\./i;
const MAIL_NEARBY = /(?:e-?mail|信箱|郵件|郵箱|[聯連]絡|\bcontact)(?:[^\n。;|@]{0,15}|[ :]{0,4}\n[ ]{0,4})$/i;
/** 「PM at Booking.com」是在哪裡工作，不是 Email：只有空格的 at，要再看信箱商、帳號的樣子或前面的字。 */
function mail(hit: string, before: string) {
  const [user, host] = hit.split(/[ \n]at[ \n]+(?=[^ \n]*(?:\.| dot | ?點| ?[[(]dot))/i) as [string, string?];
  if (host === undefined || MAIL_NEARBY.test(before)) return true;
  if (NOT_USER.test(user.trim().split(/[ \n]/).at(-1)!)) return false;
  return / dot |點|[[(]dot/i.test(host) || MAILBOX.test(host) || (/[._\d]/.test(user) && /[a-z]/i.test(user));
}

/** before、after 是命中位置前後的幾十個字。回傳數字時只遮前面那幾個字。 */
type Rule = [label: string, pattern: RegExp, ok?: (hit: string, before: string, after: string) => boolean | number];
const RULES: Rule[] = [
  ["照片", /!\[[^\]]{0,300}\]\([^)]{0,2000}\)|<img\b[^>]{0,2000}>|data:image\/[\w.+-]{1,40};base64,[a-z\d+/=]*(?:\n[a-z\d+/=]{40,})*/giu],
  ["照片", new RegExp(`https?://${URL_END}{1,2000}${IMAGE}(?:\\?${URL_END}*)?|(?<=(?:照片|大頭照|相片|photo)${S}:${S})https?://\\S+`, "giu")],
  // 看不出是不是個人網址，所以網址一律拿掉
  ["網址", new RegExp(`(?:https?://|(?<![\\w.@-])www\\.)${URL_END}+|(?<![\\w.@/-])${SITES}/${URL_END}+`, "giu")],
  ["網址", new RegExp(`(?<=(?:個人網站|個人網頁|個人頁面|個人網址|作品集|部落格|portfolio|website|blog)${G}[:是]${G})[a-z\\d-]{1,63}(?:\\.[a-z\\d-]{1,63}){1,5}(?:/${URL_END}*)?`, "giu")],
  // 標籤後面沒有冒號時，結尾要像網域，「作品集 resume.pdf」才不算
  ["網址", new RegExp(`(?<=(?:個人網站|個人網頁|個人頁面|個人網址|作品集|部落格|portfolio|website|blog)${G})(?:[a-z\\d-]{1,63}(?:\\.| dot | ?點 ?)){1,4}${SITE_END}(?:/${URL_END}*)?`, "giu")],
  // 點前後有空格、斷行或全形句點時，後面要是 com 這類字，才不會吃到下一句
  ["Email", new RegExp(`(?<![\\w.%+-])[\\w.%+-]+ ?(?:@|[[(]at[\\])])${G}[\\w-]{1,63}(?:\\.[\\w-]{1,63}|(?: dot | ?點 ?)[\\w-]{1,63}|${G}[.。]${G}${TLD})+`, "giu")],
  // 唸出來的，也可能和打的混在一起。at 是常用字，所以結尾要像網域
  ["Email", new RegExp(`(?<![\\w.%+-])(?:[a-z\\d] ){0,30}[\\w.%+-]{1,64}(?:(?: (?:dot|underscore|dash) | ?(?:點|底線) ?)[\\w.%+-]{1,64}){0,5}(?:[ \\n]{1,3}at[ \\n]{1,3}| ?[[(]at[\\])] ?|[ \\n]{0,3}小老鼠[ \\n]{0,3})(?:[\\w-]{1,63}(?:\\.| dot | ?點 ?| ?[[(]dot[\\])] ?)){1,4}${SITE_END}`, "giu"), mail],
  // 「LINE Pay」「line by line」「product line: …」不是帳號
  ["帳號", new RegExp(`(?<=(?<![a-z])${APPS}${S}的?${S}(?:(?:id|帳號)${G}(?:[:=是為-]${G})?|[是為]${S}))${HANDLE}`, "giu")],
  ["帳號", new RegExp(`(?<=(?<![a-z] ?)${APPS}${S}:${G})${HANDLE}(?= {0,4}(?:$|[\\n,;、。|/)]))`, "giu")],
  // 「加我 LINE ming0912」：什麼標籤都沒有，要英文開頭又帶數字或底線才算；「LINE iOS15 版本」不是
  ["帳號", new RegExp(`(?<=(?<![a-z] ?)${APPS}[ \\t]{1,4})(?!(?:ios|ipados|android|windows|macos|version|ver|v|api|sdk|bot|oa|pay)[ .-]?\\d)@?(?=[a-z.-]{2,40}[\\d_])${HANDLE}`, "giu")],
  ["生日", new RegExp(`(?<=${BORN}${S}(?:[:為是於在]|on|in)?${S})${DATE}`, "giu")],
  // 標籤自己一行：前面已經有日期（1990/03 出生）就不是標籤；只有年月時，後面要沒有字或是性別、年齡這些，「2019 年起任店長」才不算
  ["生日", new RegExp(`(?<=(?<![\\d年月日號]${S})${BORN}${S}:?${S}\\n${S})(?:${AGE_FIRST}|${YMD}|${D_M_Y}|(?:${YM}|${Y_M})(?=${S}(?:[-/.]?${S}(?:\\n|$)|[-/.,、;|(]?${S}${ABOUT_ME})))`, "giu")],
  ["生日", new RegExp(`${ERA}${YEAR}${S}年次(?![要數級月年日])`, "giu")],
  // 「3月5日生效」「生產」不是生日
  ["生日", new RegExp(`(?:${YMD}|${YM}|(?<![\\d/.-])(?:${D_M_Y}|${Y_M})|${MD})${S}(?:出生(?!率)|是?(?:我的?)?生日|生(?=[於的]|\\P{Script=Han}|$))`, "giu")],
  // 有標籤的：找得到門牌就遮到門牌樓層為止，後面可能接著經歷；沒有門牌時，中文到逗號為止，英文地址本來就用逗號分段
  ["地址", new RegExp(`(?<=${ADDRESS}${S}(?::|[是為在](?=${S}${PLACE})))${S}(?:[^\\n。;|]{0,60}?${DOOR}|(?=[^\\n,。;|]{0,60}${HAN})[^\\n,。;|]+|(?:(?!\\. [A-Z][a-z]*(?: [a-z]|ed ))[^\\n。;|\\p{Script=Han}])+)`, "gu")],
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
  // 09 12 34 56 78：有一組比 31 大就不會是日期或時間，分隔不一致也算
  if (g.some((x) => x.length === 2 && Number(x) > 31) && !/[,、]/.test(hit)) return true;
  return g.length < 3 || g.some((x) => x.length > 2) || (new Set(hit.match(/\D+/g)).size === 1 && !/[/,、.]/.test(hit));
}
/** 市話連區碼是 9 或 10 碼；「0830 0930 1015」不是。 */
const landline = (hit: string, _: string, after: string) => phone(hit)
  && !(/^0\d[-/.](?:19|20)\d\d[ \t]*\n/.test(hit) && /^[ \t]*[-/.~年]/.test(after)) // 「03/1990」換行「108/09」是兩個日期
  && (/^\+?886/.test(hit) || [9, 10].includes(groups(hit.split(/分機|ext|#/i)[0]!).join("").length));

// 台灣的完整號碼：手機、0800、含區碼的市話。02 是 10 碼；04 在彰化（7、8 開頭）是 9 碼，台中與 049 是 10 碼；其他 9 碼
const WHOLE = /^(?:0|8860?)(?:9\d{8}|80\d{7}|2\d{8}|4[78]\d{6}|4[0-69]\d{7}|[35-7]\d{7}|8[1-9]\d{6})$/;
/** 有「電話」標籤的號碼可能被斷行切開，也可能這一行已經寫完、下一行是別的數字。回傳遮到第幾個字。 */
function lines(hit: string, after: string) {
  for (let i = hit.indexOf("\n"); i >= 0; i = hit.indexOf("\n", i + 1)) {
    const line = hit.slice(0, i), n = line.replace(/\D/g, ""), next = (hit.slice(i + 1) + after).trimStart();
    const alone = /^\d{1,4}[ \t]*(?:$|[\n,。;])/.test(next); // 整行只有幾個數字，像是被切下來的尾巴
    const date = /^(?:19|20)\d\d(?!\d)/.test(next) || /^\d{1,3}[ \t]*[年/.]/.test(next);
    const done = WHOLE.test(n) || (/^[2-8]\d{7}$/.test(n) && (date || (!alone && !n.startsWith("886")))) || (/^(?:0[24])?[2-8]\d{6}$/.test(n) && date && !alone)
      || (n.length > 6 && !/^886\d{0,7}$/.test(n) && /^(?:19|20)\d\d[ \t]*[-~至到/.年][ \t]*\S/.test(next));
    if (done) return line.trimEnd().length;
  }
  return hit.length;
}

// 這幾條在「中文數字也換成阿拉伯數字」的副本上比對；一個字換一個字，位置不變
const DIGITS = "〇一二三四五六七八九";
const NUMBERS: Rule[] = [
  ["證號", /(?<![a-z\d])[a-z](?:[1289a-d]\d{8}|[ \t\n-]{1,2}[1289]\d{8}|[ \t\n-]{0,2}[1289]\d{2}[ \t-]{1,2}\d{3}[ \t-]{1,2}\d{3}|[1289]\d{0,7}\n\d{1,8}(?<=[a-z][\d\n]{10}))(?![a-z\d])/giu, (hit) => !/^[a-z][ \t]+\d\d0[ \t]+\d\d0[ \t]+\d\d0$/i.test(hit)], // 「Plan B 200 300 400」是數量
  ["證號", new RegExp(`(?<=(?:身[分份]證|居留證|護照|健保卡|證件|證號|\\bpassport)(?:統一編號|字號|號碼|號| ?no\\.?)?${S}[:是為]?${S})[a-z]{0,2}(?:[ \\t\\n-]{0,2}\\d){7,12}(?!\\d)`, "giu")],
  ["電話", /(?<!\d)(?:\+?886[ .-]?(?:\(0\)|0)?|0)9(?:[ -]?\d{8}|\d{2}([ .-]?)\d{3}\1\d{3})(?!\d)/gu],
  // 前面不能是「數字加分隔」，才不會把 2018-03 2019-2020 這種期間當電話
  ["電話", /(?<!\d[-./]?)(?:\+?886[ \t\n.-]{0,2}(?:\(0\)|0)?|0)[ \t\n-]{0,2}9(?:[ \t\n.,/、·-]{0,3}\d){8}(?!\d)/gu, phone],
  ["電話", /(?<!\d[-./]?)(?:\+?886[ .-]?\(?0?|\(?0)[2-8]\d{0,2}\)?[ \t\n./-]{0,2}\d{3,4}[ \t\n./-]{0,2}\d{3,4}(?!\d)(?: ?(?:分機|ext\.?|#) ?\d{1,6})?/giu, landline],
  ["電話", /(?<!\d[-./]?)0([ -])[2-8](?:\1\d){7,8}(?![ -]?\d)/gu],
  // 「C++ 2019-2022」不是電話
  ["電話", /(?<![\w+])\+(?:[ .()-]{0,2}\d){8,15}(?!\d)/gu],
  ["電話", /(?<=(?:電話|手機|\btel|\bphone|\bmobile)(?:號碼)?\.? ?[:是為]? ?)\(?\d(?:[ .()\n-]{0,2}\d){6,14}(?!\d)/giu, (hit, _, after) => !groups(hit).every(year) && lines(hit, after)]
];

const COMPOUND = ["歐陽", "司馬", "上官", "諸葛", "司徒", "司空", "夏侯", "皇甫", "尉遲", "公孫", "慕容", "令狐", "長孫", "宇文", "東方", "南宮", "端木", "范姜", "張簡", "張廖"];
const TITLES = "先生|小姐|女士|太太|同學|老師|副總經理|總經理|經理|副理|協理|襄理|主任|副店長|店長|組長|課長|處長|部長|廠長|院長|校長|所長|隊長|班長|總監|副總|總裁|董事長|執行長|主管|工程師|設計師|護理師|醫師|律師|會計師|教授|博士|專員|助理|秘書|顧問|大哥|大姐|大姊|哥|姐|姊|兄|董|總";
// 姓氏剛好是常用詞的最後一個字時（擔任經理、提高主管…），前面接這些字就不是在叫人
const NOT_AFTER: Record<string, string> = { 任: "擔升歷兼現曾前新就出接上委專信勝責", 高: "提最更較很極升", 方: "對官地雙各我他資甲乙", 程: "課工流過製", 成: "完達組", 連: "串相" };

// 名字剛好是這些詞時，前後看得出是在叫人才遮；沒列到的照遮，寧可多遮。比較常當人名的（建國、志成）不列
const WORDS = new Set("成功 文化 建設 建立 建成 自立 自信 永續 永恆 永久 安全 安心 健康 和平 和諧 天才 天天 美麗 美好 明星 明白 明天 明亮 大同 大方 大力 幸福 快樂 勇敢 智慧 中山 中正 中和 信義 信心 信用 仁愛 忠孝 忠誠 復興 民生 民主 平安 平和 平凡 立業 文山 文明 文件 理想 希望 家庭 長安 長青 品質 品德 冠軍 傑出 卓越 優秀 正義 正直 正常 正確 誠信 誠實 誠品 進步 進展 高雄 富裕 思考 思維 思想 新生 新竹 世界 世代 國際 順利 順興 光復 三井 四維 八德 可愛 可能 開心 開朗 開展 有為 有效 有力 樂觀 向上 上進 創新 創意 宏觀 遠見 遠大 友善 友情 和氣 心理 心得 心意 真誠 真理 晨光 陽光 春天 秋天 冬天 夏天 海洋 青山 清楚 清新 清潔 子女 主動 主力 培養 培育 華麗 英文 英雄 英語 中華 中興 重慶 學習 學成 博愛 博士 博學 精誠 精明 精進 專業 力行 實踐 達成 完成 統一 全球 全家 萬能 千里 水晶 鑽石 黃金 金門 銀行 建議 建築 維持 維護 承諾 承接 承擔 志工 志願 智能 立體 立即 彩虹 靈活 靈感".split(" "));
const CALLED = "先生|小姐|女士|同學|老師|哥|姐|姊|兄|經理(?!人)|主任|店長";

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
    if (WORDS.has(given)) {
      const g = [...given].join(S);
      out.push(new RegExp(`(?<=(?:我叫|叫我|名叫|名字[是叫]|嗨|哈囉|[Hh]i|[Hh]ello|阿)[ ,]{0,2})${g}|(?<=(?:我是|謝謝|感謝|請) ?)${g}(?=${S}(?:[,。!?\\n]|$))|${g}(?=${S}(?:${CALLED}|[您妳]|你(?!我)|表示|提到|回答|認為|覺得))|(?<=(?:^|\\n)${S})${g}(?=${S}:)`, "gu"));
    } else out.push(new RegExp([...given].length > 1 ? [...given].join(S) : `阿${given}`, "gu"));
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

/** 應徵者。 */
export type Person = { name: string; email: string };
export function redact(text: string, who: Person): string {
  const { flat, at } = fold(text);
  const digits = flat.replace(/[零〇一二三四五六七八九]/g, (c) => String(Math.max(0, DIGITS.indexOf(c))));
  const rules: Rule[] = [...RULES, ...nameRules(who.name).map((r): Rule => ["姓名", r])];
  const email = fold(who.email.trim()).flat;
  if (email) rules.push(["Email", new RegExp([...email].map(escape).join("\\n?"), "giu")]);

  const find = (from: string, list: Rule[]) =>
    list.flatMap(([label, pattern, ok]) => [...from.matchAll(pattern)].flatMap((m) => {
      const end = m.index + m[0].length;
      const keep = ok ? ok(m[0], from.slice(Math.max(0, m.index - 40), m.index), from.slice(end, end + 40)) : true;
      const size = typeof keep === "number" ? keep : keep ? m[0].length : 0;
      return size ? [{ label, from: m.index, to: m.index + size }] : [];
    }));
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
