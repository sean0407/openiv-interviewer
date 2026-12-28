// 應徵者說到自己私事的字句，送 AI 之前拿掉。逐字稿（core/scores.ts，整句不送）與履歷（core/candidates.ts，整處挖掉）共用這一份；
// 面試官不該問什麼在 core/fair.ts，這裡也用它。
// 只認得常見的說法，會漏：暗示、錯字、簡體字，以及中英文以外的語言都認不出來。
// 速度：時間和字數成正比。每個規則的重複次數都有上限，不要用沒有上限的 * 或 +。
import { unfair } from "./fair.ts";
import { fold } from "./redact.ts";

// ---- 一句話是不是在說自己的私事（逐字稿與履歷都用） ----
const COUNT = "[\\d〇零一二兩三四五六七八九十百]{1,12}多?", ALSO = "(?:自己|本身|其實|今年|現在|目前|已經|以前|之前|曾經|去年|最近|剛剛?|才|快要?|也|就|都|還|算|大概|差不多|滿|是|有){0,4}";
const FAMILY = "(?:(?:小孩|孩子|兒子|女兒|寶寶|太太)(?!們|的?客)|老婆|妻子|先生(?![產成出])|老公|丈夫|男朋?友|女朋?友|另一半|未婚[夫妻]|婆婆|公公(?!司)|岳[父母])";
const PLACE = "(?:[台臺][北中南東]|新北|基隆|桃園|新竹|苗栗|彰化|南投|雲林|嘉義|高雄|屏東|宜蘭|花蓮|澎湖|金門|馬祖|南部|北部|中部|東部|鄉下|本省|外省|客家|閩南|大陸|中國|香港|澳門|越南|印尼|菲律賓|泰國|馬來西亞|緬甸|日本|韓國|美國)";
const PARENT = "(?:爸媽?|媽|父[親母]|母親|雙親|公婆|阿[公嬤媽]|爺爺|奶奶|外[公婆]|家人)", TENS = "(?:[二三四五六七]?十[一二三四五六七八九]?|[2-7]\\d)多?";
const START = "(?:^|[，。！？、；\\s])";
/** core/fair.ts 看的是對應徵者說的話（「你」）；這裡只補它認不得的：應徵者說自己，而且常常連「我」都省掉。寧可多擋。 */
const MYSELF = new RegExp([
  `我${ALSO}${COUNT} ?歲`, `${START}(?:今年|現在|目前|已經|快要?|剛?滿|都){0,3}${COUNT} ?歲(?=了|[，。！？、；\\s]|$)`, "我的?(?:年紀|年齡|歲數)", `${COUNT} ?年次`, "[年月日號]出生", `今年(?:快|剛?滿)${COUNT}(?=了|[，。！？、；]|$)`, `我${ALSO}${TENS}(?=了|出頭|[，。！？、；]|$)`,
  `${START}(?:我們?|家裡|家中|而且|因為|所以|然後|也|還|現在|目前|已經|對|那){0,4}(?:有|生了?|養了?|要[帶顧接])${COUNT}[個位](?:還?在?[^，。！？]{0,8}的)?(?:小孩|孩子|兒子|女兒|寶寶)(?!在[店門賣]|[跑哭吵玩來走客])`,
  `我(?:的|家的?|們家的?)?${FAMILY}`, `${START}(?:我們?家?的?)?(?:小孩|小朋友|孩子|兒子|女兒|老大|老二)(?:現在|今年|目前|還|才|剛剛?|都|要|在|也|很){0,3}(?:[讀念唸]|上(?:小|國|高|大|幼|安親|學)|小(?=，|。|$)|滿?${COUNT} ?(?:歲|個月))`, `我(?:自己|一個人|獨自|一打二)帶${COUNT}個(?=[，。！？、；\\s]|$|小孩|孩子)`,
  `我的?${PARENT}{1,2}[^。！？]{0,12}(?:身體|生病|住院|中風|失智|照顧|開刀|過世|洗腎|癌|長照)`, "(?:要|得|在家|回家)照顧(?:我|家裡|家人|爸|媽|父母)", "我是[^，。！？]{0,6}(?:小孩|孩子)的?[媽爸]", `我${ALSO}(?:一?[個位名])?單[親身]`, `我${ALSO}(?:身為|作為)?(?:一?[個位名])?[男女](?:生|性|人|孩子?)(?![意產用裝鞋客同顧會族])`, "我是[男女]?同志",
  "當完?兵|退伍(?!軍)|役畢|免役|服完?(?:兵役|替代役)", `我(?:們家|家|老家)?${ALSO}(?:道地的?|土生土長的?)?${PLACE}[縣市]?(?:人(?![力事資壽氣潮流口])|出生|長大)`, "我的?(?:老家|家鄉|籍貫|娘家|祖籍)", `我從小在${PLACE}`,
  `我${ALSO}(?:得過?|患有?|罹患|確診|被診斷)?(?!處理|照顧|服務|協助|幫|賣|負責|教|接|跟|看|推|介紹|陳列)[^，。！？]{0,5}(?:病(?![人患房床歷例])|症(?!下)|癌|過敏|氣喘|高血壓|中風|癲癇|障礙(?!排)|聽障|視障|重聽|色盲)(?!的[^，。！？]{0,4}(?:客|人|病|顧|會員|同|孩|者|學|民))`,
  `我${ALSO}(?:生病|住院|開刀|動手術|坐輪椅|流產|坐月子|訂婚|喪偶|離過婚)`, "我[^，。！？]{0,5}(?:[動開做]過)(?:大|小)?(?:手術|刀)", "我的?(?:聽力|視力|身體)[^，。！？]{0,3}[不差弱]"
].join("|"));
/** 提到應徵者自己的私人事項。把「我」換成「你」再看一次，unfair 認得的多半是那種說法。 */
export const personal = (text: string) => MYSELF.test(text) || [text, text.replace(/我(?!們)/g, "你")].some((x) => unfair(x, "text") !== null);

// ---- 履歷：看得出在做事的字 ----
// 同一個詞可能是私事，也可能是工作內容（婦產科護理、宗教團體的會計）。先把工作上固定的說法遮起來，再看剩下的；
// 還是分不出來的詞（WEAK），小句裡有這些字就當作工作。
const VERB = "負責|管理|帶領|擔任|曾任|現任|歷任|兼任|任職|就職|到職(?!場)|服務|主導|規劃|企劃|策劃|導入|建置|維護|維修|開發|設計|銷售|採購|陳列|推廣|推動|行銷|承辦|經辦|籌辦|辦理|執行|協調|協助|撰寫|編輯|編寫|分析|統計|培訓|訓練|教學|授課|輔導|接待|操作|營運|經營|業績|達成|降低|提升|減少|改善|優化|盤點|排班|收銀|招募|審[核查]|稽核|檢[驗測]|翻譯|導覽|拍攝|剪輯|製作|生產線|出貨|進貨|主攻|專攻|專精|擅長|安裝|施工|監工|測試";
const TITLE = "店長|經理|主任|主管|專員|助理|助教|工程師|設計師|組長|課長|處長|廠長|領班|店員|會計|出納|業務|秘書|總監|顧問|護理|護士|醫師|藥師|治療師|老師|教師|講師|教練|司機|技[術工]員|作業員|督導|櫃檯|櫃台|客服|行政|人員|服務員|社工|照服員|研究員|記者|實習|工讀|廚師|保全|幹事|承辦人|產品";
const PLACE_OF_WORK = "公司|超商|門市|賣場|百貨|企業|工廠|集團|診所|醫院|醫學中心|銀行|事務所|工作室|中心|機構|餐廳|飯店|旅館|科技|專案|系統|平台|部門|客群|用品";
const WORK = new RegExp(`${VERB}|${TITLE}|${PLACE_OF_WORK}|年資|職稱|職務|職位|\\d ?年(?:的)?(?:工作)?(?:經驗|資歷)`);
const WORK_EN = /\b(?:manag(?:ed?r?|ing|ement)|led|lead|built|develop(?:ed|er|ment)|design(?:ed|er)?|responsible|engineer|supervis(?:ed|or)|coordinat(?:ed|or)|sergeant|officer|assistant|specialist|sales|buyer|nurse|teacher|desk|app|system|api|editor|worked (?:as|at|for)|training|project|program|product|center|clinic|hospital|customers?|patients?|clients?)\b/i;
const FAITH_WORK = "醫院|醫療|大學|學院|中學|高中|國中|小學|幼兒園|書院|基金會|法人|團體|文物|博物|出版|書[局店房]|電視|電台|雜誌|養護|安養|機構|用品|禮品|園區|研究|學?系|建築|藝術|音樂|工程|青年會|女青年會|行政|會計|幹事|秘書|美編|出納";
/** 工作上固定的說法，裡面的字不是在說自己。 */
const JOB = new RegExp([
  "志願役|職業軍人|軍職", "退(?:伍|除役)(?:軍|官兵|袍澤)[^，。]{0,6}", "役男[^，。]{0,12}(?:體檢|系統|業務|徵集|申請|承辦)[^，。]{0,8}", "(?:兵役|役政)[科課處局]",
  `[^，。\\s]{0,2}(?:佛教|道教|基督教?|天主教?|長老教|回教|伊斯蘭教?|宗教|教會|寺廟|寺院|宮廟|慈濟|佛光|法鼓)[^，。\\s]{0,4}(?:${FAITH_WORK})`,
  "母語", "糖尿病患(?![有了])|替代役[^，。\\s]{0,3}(?:管理|中心|制度)", "產後(?:護理|照護|瘦身|用品|課程|修復|中心|月子|運動)", "月子(?:中心|餐|會所)", "(?:育嬰|產假|留停)[^，。\\s]{0,4}(?:代理|職代|職務)", "(?:懷孕|孕期|孕婦|產前|生育|備孕)[^，。\\s]{0,4}(?:課程|用品|護理|照護|營養|保健|衛教|媽咪|媽媽|險|保單|補助|諮詢)", "(?:家庭|親子|兒童|婦幼|婦女|嬰幼?兒|幼兒)(?:用品|餐廳|館|醫學|照護|照顧(?!者(?:$|[，、）)\\s]))|看護|訪視|教育|劇|劇場|旅遊|諮商|諮詢|服務|計畫|代工|KTV|號)",
  "身高體重計|體重(?:計|管理)|身高(?:計|尺)", "國籍航空|外籍(?:移工|勞工|學生|客戶|旅客|人士|師資|教師|生|看護)[^，。\\s]{0,4}", "(?:身心障礙|身障|聽障|視障|殘障|障礙)(?:者|人士|朋友|學生|兒童|孩童)?(?:的)?[^，。\\s]{0,4}(?:就業|職業|職能|重建|服務|福利|照顧|照護|輔具|教育|課程|設施|專案|無障礙|鑑定|運動|支持)",
  "(?:原住民|新住民|客家)(?:族)?[^，。\\s]{0,4}(?:語|教材|文化|服務|輔導|專案|委員會|電視|部落|產業|美食|中心|課程|議題)", "健康(?:告知|檢查|管理|食品|促進|保險|險|照護|產業|餐|諮詢|講座|飲食|數據|平台|中心|管理師|樂活)", "(?:癌|癌症|腫瘤|糖尿病|高血壓|氣喘|失智症?|中風|憂鬱症?|精神|慢性病|罕病|過敏|傳染病|疾病|職業病|心臟|手術|開刀|復健|化療|洗腎|病[歷史房])[^，。\\s]{0,4}(?:篩檢|衛教|防治|宣導|照護|照顧|護理|病房|病人|病患|患者|長者|個案|研究|藥|用藥|試驗|關懷|協會|基金會|中心|專科|科|室|跟刀|器械|材料|門診|師|測試|管制|管理|團隊|資料|疫苗|系統)",
  "(?:信用卡?|貸款|房貸|車貸|信貸|學貸|負債|債務|破產|前科|刑事)[^，。\\s]{0,4}(?:審查|審核|業務|客服|徵審|催收|風險|模型|評分|商品|專員|部|管理|分析|系統|案件|查核|徵信|推廣|行銷|協商專員)", "(?:婚姻|婚禮|結婚|婚紗|婚宴|婚顧|離婚)[^，。\\s]{0,4}(?:諮商|企劃|攝影|顧問|公司|業|會館|登記系統|訴訟|案件|登記)", "(?:星座|血型|生肖|命理)[^，。\\s]{0,4}(?:App|APP|app|專欄|檢驗|試劑|產品|節目|商品|內容)", "(?:父|母)親節|(?:爸爸|媽媽|父母|孩子|小孩|親職)(?:教室|客群|社團|手冊|成長[班課團]|講座|課程|用品|市場)", "(?:性別|性平)[^，。\\s]{0,3}(?:平等|平權|統計|分析|議題|友善|教育|主流)", "年齡(?:層|分群|分布|驗證|組成|限制|段)", "(?:平均|均齡)[^，。]{0,8}歲", "[已未]婚聯誼|單身聯誼", "(?:政黨|選舉|選情|政治)[^，。\\s]{0,4}(?:民調|分析|新聞|線記者|記者|公關|系|學系|研究)"
].join("|"), "g");
/** 中文的重點在最後：整個小句以工作的名詞收尾（單親家庭服務方案社工、身障停車位辨識系統），前面的詞只是在形容它。說自己的字（因、我、是、擔任、期間…）出現時不算。 */
const NOUN_LAST = new RegExp(`^(?!.{0,60}(?:因|為了|為(?!主)|是|我|本人|自己|家[人中裡]|信奉|家父|家母|父親|母親|先生|老公|老婆|曾|期間|後(?!勤|台|端)|離職|擔任|任職|從事|經營|工作|[已未離再]婚|單身|役畢|免役|退伍|罹|患有|教徒|族的?(?:${TITLE})|(?<![-~至到]\\d{1,3} ?)歲(?!以)))[^，]{2,60}(?:系統|流程|專案|方案|計畫|規劃|企劃|行銷|工程|查核|審[查核]|承辦(?:人)?|調查|分析|研究|設計|開發|採購|銷售|業務|服務|推動|管理|編輯|維護|社工|護理師|治療師|工程師|設計師|專員|助理|顧問|講師|電商|作者|自動化|加密|整合|遷移|檢核|[築繪藝藥醫律攝廚]師|${TITLE}|${PLACE_OF_WORK})$`);
/** 處理、辦理的是別人的事（辦理員工產假與育嬰留停申請），到這個小句為止；「處理家務」不是。 */
const HANDLED = /(?:處理|辦理|承辦|受理|審核|查核|核發|核保|理賠|代辦)(?!自己|家[人中裡務計事變]|父|母|小?孩(?!子?[的們]))[^，。]{1,40}/g;
const FILLED = "職務"; // 遮起來的地方換成這個，前後的字才不會接在一起變成別的詞

// ---- 履歷：私事的說法。履歷常省略「我」，所以比逐字稿多一套 ----
const NUM = "(?:\\d{1,3}|[〇零一二兩三四五六七八九十百]{1,5})", CHILD = "(?:小孩子?|孩子|兒子|女兒|子女|兒女|寶寶|幼[子女]|稚[子女])", ELDER = "(?:父母親?|父親|母親|家父|家母|雙親|爸爸?|媽媽?|公婆|公公|婆婆|岳父|岳母|祖父母?|祖母|外祖父|外祖母|爺爺|奶奶|阿公|阿嬤|外公|外婆|長輩|家人|家屬)";
const MATE = "(?:配偶|太太|老公|老婆|丈夫|妻子|內人|外子|伴侶(?!動物)|另一半|男友|女友|男朋友|女朋友|未婚夫|未婚妻)", TRIBE = "(?:阿美|泰雅|排灣|布農|卑南|魯凱|鄒|賽夏|雅美|達悟|邵|噶瑪蘭|太魯閣|撒奇萊雅|賽德克|拉阿魯哇|卡那卡那富|平埔)族";
const HOMETOWN = "(?:[台臺][灣北中南東]|新北|基隆|桃園|新竹|苗栗|彰化|南投|雲林|嘉義|高雄|屏東|宜蘭|花蓮|澎湖|金門|馬祖|南部|北部|中部|東部|鄉下|眷村|部落|農村|漁村|大陸|中國|香港|澳門|越南|印尼|菲律賓|泰國|馬來西亞|緬甸|柬埔寨|日本|韓國|美國|印度)", SIGN = "(?:牡羊|白羊|金牛|雙子|巨蟹|獅子|處女|天秤|天平|天蠍|射手|人馬|摩羯|魔羯|山羊|水瓶|寶瓶|雙魚)座";
const AILMENT = "(?:癌|腫瘤|白血病|氣喘|糖尿病|高血壓|低血壓|心臟病|心律不整|心血管|憂鬱|躁鬱|焦慮症|恐慌症|思覺失調|精神疾病|癲癇|中風|失智|帕金森|洗腎|腎臟病|肝炎|肝硬化|甲狀腺|紅斑性狼瘡|僵直性脊椎炎|類風濕|關節炎|椎間盤|脊椎側彎|骨折|車禍|痛風|貧血|過敏|異位性皮膚炎|乾癬|妥瑞|自閉症|亞斯伯格|過動|唐氏症|小兒麻痺|海洋性貧血|蠶豆症|罕見疾病|慢性病|重大傷病|宿疾|舊疾|後遺症|愛滋|結核|蕁麻疹|潰瘍|麻痺|症候群|結石|疝氣|青光眼|白內障|暈眩|偏頭痛|失眠|新冠|確診)";
const FAITH = "(?:佛教|道教|一貫道|基督|天主|回教|伊斯蘭|穆斯林|摩門|耶和華|長老教會|教會|教堂|團契|主日|禮拜堂|佛堂|佛學|佛光|佛青|慈濟|慈青|法鼓|禪修|禪坐|禪學|共修|查經|禱告|誦經|唸佛|念佛|進香|媽祖|宮廟|廟會|拜拜|寺廟|茹素|吃素|吃齋|皈依|宗教|信仰|信徒|教友|福音)", PARTY = "(?:國民黨|民進黨|民眾黨|時代力量|基進黨|親民黨|新黨|共產黨|政黨|黨員|黨工|黨部|黨籍|助選|輔選|學運|社運|罷免|造勢|政治立場|台灣獨立|臺灣獨立|兩岸統一)";
/** 不管旁邊寫什麼，都是自己的私事。 */
const STRONG = new RegExp([
  // 年齡
  `(?:^|[，、\\s（(])${NUM}歲(?=$|[，、\\s）)]|的我|時)`, `(?:現年|年僅|年滿|實歲|虛歲|足歲|今年|年約)${NUM}`, "\\d{2,4}年(?:\\d{1,2}月)?(?:\\d{1,2}[日號])?(?:出生|生(?=$|[，、\\s]|於))", "(?:民國|西元)?\\d{2,4}年次", `(?:邁入|步入|年屆|年逾|年過)${NUM}`, `(?:^|[，、\\s我]|目前|今年|現年|快|就|剛)(?:[二三四五六]十|\\d0)(?:多歲|出頭|歲了)`, "[〇零一二三四五六七八九十]{2,5}年(?:[一二三四五六七八九十]{1,2}月)?(?:[一二三四五六七八九十]{1,3}[日號])?生(?=$|[，、\\s])", "年(?:近|過|屆)(?:[二三四五六]十|半百|不惑)|(?:步入|邁入|人到)中年", "[五六七八九]年級(?:生|[前中後]段班)(?=$|[，、\\s])", "^(?:我|生肖)?屬[鼠牛虎兔龍蛇馬羊猴雞狗豬]的?$",
  // 婚姻
  "(?:已|未|新|再|離過?|訂|結過?)婚(?![紗禮宴攝戒顧]|女性|男性|客|族群|會員|夫妻|者)", "(?:^|[，、\\s]|目前|現在|仍|是)單身(?![公宿套貴族客])", "離異|喪偶|鰥寡|有家室|分居中|同居中|婚後|育有", "(?:因為?|跟著?|隨|陪|與|和)先生", "(?:步入|走入)(?:婚姻|家庭)|組[成織]家庭|成家(?=$|[，、立])", `(?:與|和|跟|隨|陪|因|為|由|我的?|[，、\\s]|^)${MATE}(?!客|市場|們)`, "(?:^|[，、\\s]|我)先生(?=支持|同意|[在是為任也因外工經從開]|目前|現在)",
  // 生育、子女
  "懷孕|懷胎|第[一二三四]胎|懷有|待產|安胎|流產|坐月子|試管|不孕|生產(?=$|[，、\\s後前完]後?)|預產期", "產後(?=復|返|回|離|休|在|重|$)|產假|陪產|孕期", "育嬰(?!用品|室|師)|育兒(?=$|[，、\\s]|假|離職|期間|後|需|而|留)", "(?:全職|專職|單親|新手)(?:媽媽|爸爸|母親|父親|媽咪|奶爸|主婦|主夫|家管|帶|照顧|在家)|家庭主[婦夫]|家庭管理|(?:^|[，、\\s]|為|是)家管", `[一二兩三四五1-5](?:個|名|位)?(?:${CHILD}|子(?=[一二兩三，、\\s]|$)|[男女](?=$|[，、\\s一二兩三]))`, `${CHILD}(?:們)?[^，。]{0,6}(?:出生|年幼|還小|尚小|幼小|就學|上學|入學|讀|念|唸|上[小國高大幼托]|托育|接送|需要|需人|成年|長大|生病|滿|\\d歲)`, `(?:生|帶|顧|養|扶養|撫養|養育|照顧|照料|接送|陪伴|陪)(?:自己|家中|家裡|年幼|剛出生|兩個|幼小|我|的){0,3}${CHILD}(?!們|的?(?:課業|閱讀|客))`,
  // 家庭、父母
  `因[^，。]{0,3}(?:照顧|${ELDER}|${CHILD}|${MATE})(?!客|們)`, "家有[^，。]{0,6}[老小]|(?:家中|家裡)(?:是|從事|經營|經商|開|做|務農|種|以|世代)", `(?:家中|家裡|家有|我的?|自己的?)[^，。]{0,4}(?:${ELDER}|${CHILD})`, "(?<!服務|協助|訪視|關懷|輔導|弱勢|高風險)單親(?!客)|隔代教養|(?:出生|出身|生長|成長|生)於?[^，。]{0,8}(?:家庭|世家|農家)|出身(?!於業務)", `(?:照顧|照料|照護|陪伴|看護|侍奉|奉養|扶養|孝順|探望)[^，。\\d]{0,6}(?:父|母|爸|媽|雙親|公婆|家人|家中長輩|家裡|祖|爺爺|奶奶|阿公|阿嬤|外公|外婆)`, "(?:父親|母親|家父|家母|父母(?=親|健在|皆|都|均|早|離|務|從|經|為|是|在)|雙親|岳父|岳母|公婆|祖父|祖母|阿嬤|阿公)(?!節|們|客)", "(?:為|因|基於|由於|處理)?(?:家庭|家中|家裡|家人)(?:的)?(?:因素|關係|需要|變故|狀況|事務|經濟|負擔|照顧|生病|環境|開銷|支持|和樂|幸福|和諧|美滿|小康|清寒|健康)|家境|家計|家業|家變|家務", "祖先[^，。]{0,2}(?:來自|是)", "家庭照顧者(?=$|[，、）)\\s])|排行(?!榜)|獨[生]?[子女](?=$|[，、\\s])|(?:為|是|身為)(?:家中)?[長次么][子女男]|老[大二三么](?=$|[，、\\s])|(?:兄|弟|姊|姐|妹)[^，。]{0,3}[一二兩三四五]人|[一二兩三四五](?:個|位)?(?:兄|弟|姊|姐|妹|哥)|兄弟姊妹|兄弟姐妹|手足",
  // 健康、障礙
  "(?:罹患|罹癌|患有|診斷出|被診斷|確診為?)(?![^，。]{0,8}[者人])", `(?:因|有|為|得過?|曾|動過|開過|接受|做過|進行)[^，。]{0,4}(?:${AILMENT}|手術|開刀|化療|放療)(?![^，。]{0,4}(?:經驗|客|病人|患者|個案))`, `${AILMENT}[^，。]{0,4}(?:康復|痊癒|復原|穩定|控制|追蹤|治療中|病史|體質|開刀|手術|休養|離職|受傷)`, "休養(?!中心|所|院)|養病|養傷|調養|靜養|療養(?!院)|病假|傷病|住院(?!醫師|部|病|收|服務|組)|康復(?!中心|之友|輔|科)|臥病|大病|生病|體弱|車禍(?=受傷|後|休|骨)", "(?:身體|健康|身心)(?:狀況|狀態|因素|不適|欠佳|不佳|微恙|出[了現]?問題|良好|健康|健全|強健|硬朗|無虞|檢查|很好|亮紅燈|不好)|(?:定期|持續|固定)(?:回診|服藥|吃藥|追蹤治療|就醫|看診)|無(?:重大)?(?:疾病|病史)", "(?:輕度|中度|重度|極重度|第[一二三四五六七八]類)[^，。]{0,3}(?:障|殘|聽損)|(?:裝有?|裝了|植入)[^，。]{0,4}(?:支架|心律調節器|節律器)|(?:領有|持有?|具有?)[^，。]{0,8}(?:障礙|殘障|重大傷病|身障)[^，。]{0,3}(?:手冊|證明|卡|身[分份])", "(?:腰|背|手|腳|膝蓋?|頸|肩|腿|頭)部?(?:的)?(?:舊?傷|疼痛|受過?傷)|(?:右|左|雙)[手腳腿][^，。]{0,3}受過?傷|無法(?:提|搬|久站|久坐|負重)|(?:聽力|視力)[^，。]{0,3}(?:受損|退化|不佳|不好|較?差|障礙)|[開動]過刀|(?:服用|在吃|吃)[^，。]{0,6}藥(?!局|師|廠|品|妝)|戒[菸酒](?!專線|門診|衛教|班)|因病", "(?:障礙|身障|殘障)(?:手冊|證明|身[分份])|身心障礙(?:者|人士)?(?=$|[，、\\s])|(?:坐|使用|乘坐|仰賴)輪椅|^輪椅使用者|(?:配戴|戴|使用)(?:助聽器|義肢|人工電子耳)|(?:左|右|雙|單)[耳眼手腳腿][^，。]{0,4}(?:失聰|失明|聽力|視力|不便|受損|障|截肢|弱視)|色盲|色弱|重聽|行動不便",
  // 宗教、政黨
  "(?:佛|基督|天主|道|回|伊斯蘭)教?徒|穆斯林|受洗|受浸|皈依|虔誠|信(?:奉|佛|主|耶穌|上帝|媽祖)|司琴|執事|詩班|主日學|敬拜|服事|事奉|傳教|宣教|受戒|(?:佛堂|教會|教堂|寺廟|宮廟|慈濟|佛光山|法鼓山|團契)[^，。]{0,4}(?:[志義]工|同工|師兄|師姐|弟子)|(?:做|作|去|上)禮拜(?![一二三四五六日天])|(?:國民|民進|民眾|基進|親民|共產)黨[^，。]{0,3}(?:黨員|黨籍)|(?:加入|參加|參與|身為|是|為)[^，。]{0,6}(?:黨員|政黨)|競選[^，。]{0,4}[志義]工|無黨籍|無黨派|無宗教|無神論|無特定信仰",
  // 族群、籍貫
  `(?:我|本人)?(?:是|為|具|具有|有)[^，。]{0,4}(?:原住民|新住民|外省人?|本省人?|客家人?|閩南人?|僑生|外籍|混血|${TRIBE})(?![^，。]{0,6}(?:客|語|教|服務))`, `^(?:原住民|新住民|客家人|外省人|本省人|僑生|${TRIBE})(?:身[分份])?$|(?:原住民|新住民)[（(]|(?:原住民|新住民)(?:族)?身[分份]`, `(?:來自|生於|出生於?|長於|自小在|從小在|自幼在|祖居|世居|成長於|在)${HOMETOWN}[^，。]{0,6}(?:的?[^，。]{0,3}(?:家庭|小孩|孩子|家(?=$|[，、\\s])|農家|漁家)|人(?=$|[，、])|出生|長大|成長)`, `(?:^|[，、\\s]|我是|本人是|道地的?|土生土長的?)${HOMETOWN}[縣市]?(?:在地|本地)?人(?=$|[，、\\s])|(?:^|[，、\\s我])(?:生|長|成長|出生)於${HOMETOWN}|外省[^，。]{0,3}代|土生土長|(?:出生|生長|長大)[在於]|從小(?:生長|成長|長大)|(?:來自|老家在?|家鄉在?|故鄉在?|娘家在?|祖籍)${HOMETOWN}(?=$|[縣市，、\\s])|歸化|${HOMETOWN}(?:籍|華僑|僑)|外籍配偶|外配|陸配`,
  // 性別、性傾向、外貌、血型星座
  "生理[男女]性?(?=$|[，、\\s])", "^(?:我|本人)?(?:是|為)?(?:一[名位個])?[男女](?:性|生|孩|士)?$", "(?:是|為|身為)[^，。]{0,3}(?:[男女]?同志|同性戀|雙性戀|跨性別|非二元)|同性(?:伴侶|婚姻|配偶)|出櫃", "(?:身高|體重)(?:約|為|是|大約)?\\d|\\d{3} ?(?:公分|cm)[，、\\s/]{0,2}\\d{2,3} ?(?:公斤|kg)", `(?:^|[，、\\s]|血型)(?:AB|[ABO])型(?=$|[，、\\s血的]|人)|(?:^|我是|[，、\\s]|是)${SIGN}`,
  // 前科、信用
  "(?:無|沒有|有|曾有)[^，。]{0,4}(?:前科|犯罪紀錄|犯罪記錄|刑事紀錄|不良紀錄|案底|負債|欠款|卡債|貸款)|前科|更生人(?!輔|就|服)|服刑|入獄|假釋|緩刑|易科罰金|(?:申請|曾|宣告)[^，。]{0,3}破產|信用(?:評分|分數|紀錄|記錄)?(?:良好|正常|瑕疵|破產|不良|紀錄|記錄|無|狀況)|債務(?:協商|更生|清算)|卡債|(?:有|背|繳|還)[^，。]{0,4}(?:房貸|車貸|信貸|學貸|貸款)(?=$|[，、\\s]|要|需|壓力|未|待)|背負[^，。]{0,4}(?:貸|債)"
].join("|"));
/** 工作內容也常用到的詞：同一個小句看不出在做事才算。 */
const WEAK = new RegExp(`${FAITH}|${PARTY}|${MATE}|${CHILD}|${ELDER}|${AILMENT}|${TRIBE}|${SIGN}|原住民|新住民|聽障|視障|肢障|身障|身心障礙|殘障|障礙者|開刀|手術|復健|就醫|同志|多元性別|婚姻|結婚|家庭|前科|負債|生肖|血型|出生|國籍|性別|年齡`);
/** 役別狀態：只有這幾個字要拿掉，軍職做過的事是工作。 */
const DUTY = /役畢|免役|未役|待役|已役|停役|除役|退役|替代役|義務役|常備役|補充兵|國民兵|體位|[甲乙丙丁]等(?=$|[,，、)\s])|退伍(?!軍)|入伍|[服當]完?過?(?:兵|役)|兵役|服役/;
const STATUS = /役畢|免役|未役|待役|除役|替代役|義務役|常備役|補充兵|國民兵|役別|退伍(?!軍)|入伍|[服當]完?過?(?:兵|役)|兵役/;
/** 「退伍後進入某公司擔任…」：只有開頭是役別狀態。 */
const AFTER_DUTY = /(?:\d{2,4}年)?(?:\d{1,2}月)?(?:服完兵役|當完兵|退伍|退役|役畢)(?:之後|以後|後)?[,，]?/;
const EN_KIN = "(?:husband|wife|spouse|fianc[eé]e?|boyfriend|girlfriend|kids?|child(?:ren)?|sons?|daughters?|baby|babies|mother|father|mom|dad|parents?|grandmother|grandfather|grandparents|brothers?|sisters?|siblings?)", EN_NUM = "(?:\\d|an?|one|two|three|four|five)", EN_FAITH = "(?:christian|catholic|buddhist|muslim|hindu|jewish|taoist|protestant|mormon)";
const STRONG_EN = new RegExp([
  "\\blook(?:ed|ing)? after my\\b", "^\\W{0,3}(?:status ?: ?)?(?:(?:happily|currently|recently|newly|still) )?(?:married|divorced|widowed|separated|engaged|single|unmarried)(?=\\W*$|\\s*[,.;)/]|\\s+(?:with|and|mother|father|parent|since|to|for)\\b)", "\\b(?:got|getting|am|i'm|was) (?:married|divorced|engaged|widowed)\\b",
  `\\bmy (?:\\w+ ){0,2}${EN_KIN}\\b`, `\\b(?:husband|wife) (?:is|was|works|has)\\b`, `\\b(?:mother|father|mom|mum|dad|parent) (?:of|to) (?:${EN_NUM}|twins|toddlers?)\\b`, `\\b(?:with|have|has|having|raising|raise) (?:\\w+ )?${EN_NUM}(?:[- ]year[- ]old)? (?:[\\w-]+ )?(?:kids?|children|child|sons?|daughters?|baby)\\b`, "\\bstay[- ]at[- ]home (?:mom|dad|mum|mother|father|parent|wife|husband)\\b|\\bhome ?maker\\b|\\bhousewife\\b|\\bsingle (?:mom|dad|mum|mother|father|parent)\\b", "\\b(?:off|break|leave|job|work) (?:\\w+ ){0,3}for (?:child ?care|family)\\b|\\bfamily of (?:\\d|two|three|four|five|six|seven)\\b|\\b(?:family|personal health) reasons\\b|\\braised by\\b|\\bonly child\\b",
  "\\b(?:maternity|paternity|parental|sick|medical|childcare) leave\\b(?! (?:polic|cover|replace|management|system|request))", "\\bpregnan(?:t|cy)\\b(?! (?:\\w+ ){0,2}(?:women|customers|apps?|products?|tests?|care|system|platform))|\\b(?:gave|giving) birth\\b|\\bchildbirth\\b", `\\bcar(?:e|ed|ing) for (?:my|an?|our) (?:\\w+ ){0,3}(?:${EN_KIN}|family|relative)\\b`,
  "\\b(?:i am|i'm|aged?) (?:\\w+ )?\\d{2}\\b(?! (?:years? of|%))|^\\W{0,3}\\d{2}[- ]?(?:(?:years?|yrs?)[- ]old|y\\/?o)\\b|\\b(?:i am|i'm) \\d{2}\\b|\\bi was born\\b|\\bborn (?:in|on|and raised)\\b", "\\bi(?: am|'m) (?:an? )?(?:\\w+ ){0,2}(?:male|female|man|woman|gay|lesbian|bisexual|transgender|queer|disabled|deaf|blind|" + EN_FAITH + ")\\b|^\\W{0,3}(?:fe)?male\\W*$", `\\b(?:devout|practi[cs]ing|baptized|born-again) (?:\\w+ )?${EN_FAITH}|\\b(?:attend|go to|active in|volunteer at) (?:\\w+ )?(?:church|temple|mosque)\\b`,
  "(?:^|\\b(?:was|been|i) |[,.;] ?)diagnosed with\\b|^\\W{0,3}wheelchair user\\b", "\\b(?:suffer(?:ed|ing|s)? from|recover(?:ed|ing|y)? from|surviv(?:ed|or of)|living with|treated for) (?:\\w+ ){0,3}(?:cancer|surgery|depression|anxiety|asthma|epilepsy|diabetes|illness|disease|injury|stroke|disorder|accident|condition|burnout)", "\\bi have (?:\\w+ ){0,3}(?:disability|cancer|depression|asthma|epilepsy|diabetes|allergy|allergies)\\b|\\b(?:hearing|visually|vision|mobility)[ -]impaired(?=\\s*(?:[,.;]|$))|\\bhearing aids?(?=\\W*$|[,.;])|\\b(?:use|uses|using|in) a wheelchair\\b|\\bdisability (?:card|certificate|status)\\b|\\b(?:good|excellent|poor) health\\b",
  "\\bserved in the (?:\\w+ )?(?:army|navy|air force|marines|military)\\b|\\b(?:completed|finished|fulfilled|exempt(?:ed)? from|discharged from) (?:\\w+ ){0,3}(?:military|national|army)(?: service)?\\b", "\\bopenly (?:gay|lesbian|queer|bisexual)\\b|\\bconscript\\b|\\b(?:due to|because of) (?:\\w+ )?(?:depression|illness|pregnancy|surgery|marriage|cancer|childbirth)\\b|\\bi turned \\d0\\b|\\bsuffered an? (?:\\w+ )?(?:injury|stroke|fracture)\\b|\\b(?:overcame|beat|battled) (?:\\w+ )?(?:cancer|depression|illness|addiction)\\b|\\bivf\\b|\\bmarital status\\b(?! (?:field|column|data))|\\bpermanent resident\\b", `^\\W{0,3}${EN_FAITH}\\s*(?:,|$)|\\b(?:look(?:ed|ing)? after|car(?:e|ed|ing) for|support(?:ed|ing)?) (?:my|our|elderly|age?ing|sick|ill) (?:\\w+ ){0,2}(?:parents?|mother|father|grand(?:mother|father|parents?))\\b`, "\\b(?:no|have a|with a) criminal (?:record|history)\\b|\\bgood credit\\b", "\\b(?:native of|grew up in|originally from|raised in)\\b|\\b(?:taiwanese|vietnamese|filipino|indonesian|malaysian|chinese|japanese|korean|indian) (?:citizen|national|nationality)\\b|\\bindigenous (?:person|status|background)\\b", "\\bblood type\\b"
].join("|"), "i");

/** 小句用做事的動詞開頭，受詞是別人（協助更生人返回職場、輔導單親媽媽就業、建立會員性別欄位）；提到自己或家人、離開工作的原因時不算。 */
const VERB_FIRST = /^(?:曾|曾經|主要|並|也|另|同時)?(?:協助|輔導|服務(?!於)|訪視|關懷|招募|訓練|培訓|教導|指導|建立|建置|設計|開發|撰寫|編輯|編寫|規劃|企劃|管理|執行|推動|推廣|分析|統計|審查|審核|熟悉|熟稔|了解|負責|維護|銷售|採購|配合(?:客戶|公司|廠商)|為[^，]{2,10}(?:設計|提供|規劃|編製|服務)|替[^，]{2,10}(?:設計|提供|規劃))(?!.{0,40}(?:我|本人|自己|因|為了|期間|離職|辭職|留停|之?後(?!勤|台|端|續)|父親|母親|雙親|爸爸|家[人中裡務計事]|太太|先生|老公|老婆|兒子|女兒|公公|公婆|婆婆|搬))[^，]{2,60}$/;
/** 說的是自己得了什麼病、吃什麼藥，不是照顧這種病人，要在 JOB 遮起來之前看。 */
const PATIENT = new RegExp(`^(?:我|本人)?(?:是|為)?${AILMENT}(?:病)?患者(?=$|，)|(?:服用|在吃)[^，。]{0,6}藥(?!局|師|廠|品|妝)|信用(?:評分|分數)(?:良好|正常|優良)|看過?[^，。]{0,2}(?:精神科|身心科)`);

const HAN = "\\p{Script=Han}";
/** 逗號、頓號、括號，或中文字之間的空白，把一句切成幾段；一段是工作，不代表隔壁那段也是（管理門市五年 已婚）。 */
const APART = new RegExp(`([，、()]|(?<=${HAN}) {1,4}(?=${HAN}))`, "u");
/** 句子裡說到自己的私事。s 是一句（可能跨行）。 */
function mine(piece: string): boolean {
  const line = piece.replace(/\s*\n\s*/g, " ").replace(/,/g, "，").trim();
  if (!line) return false;
  if (/[a-z]{3}/i.test(line) && STRONG_EN.test(line.replace(/，/g, ",").replace(/’/g, "'").replace(/ {1,20}/g, " "))) return true;
  if (!/\p{Script=Han}/u.test(line) && !/^\W*\d/.test(line)) return personal(line);
  // 中文字之間的空白可有可無，兩種都看：「陸軍 役畢」「因 懷孕離職」
  if (PATIENT.test(line)) return true;
  const s = line.replace(HANDLED, FILLED).replace(JOB, FILLED).split(APART).map((x) => (NOUN_LAST.test(x) || VERB_FIRST.test(x) ? FILLED : x)).join(""), tight = s.replace(TIGHT, "");
  if (STRONG.test(s) || STRONG.test(tight) || STATUS.test(tight) || personal(tight)) return true;
  return tight.split("，").some((x) => WEAK.test(x) && !WORK.test(x) && !WORK_EN.test(x) && !x.includes(FILLED));
}
const TIGHT = new RegExp(`(?<=[${HAN}，、]) {1,4}(?=[${HAN}，、\\d])|(?<=\\d) {1,4}(?=${HAN})`, "gu");

// ---- 履歷：欄名 ----
const list = (s: string) => s.split(" ").sort((a, b) => b.length - a.length).join("|");
const BIRTH = "出生年月日 出生日期 出生年月 出生年份 出生年次 出生日 出生 生日 年次 生辰", SOLDIER = "兵役狀況 兵役狀態 兵役 役別 役況 體位 服役狀況 服役情形 服役期間 服役 退伍日期 退伍時間 退伍 入伍日期";
/** 值只有一小段的欄位：逗號後面就是別的事。 */
const SHORT = `${BIRTH} 性別 生理性別 年齡 年紀 歲數 實歲 足歲 身高 體重 血型 星座 生肖 籍貫 祖籍 省籍 國籍 出生地 族別 族群 種族 民族`;
const LONG_ONE = "婚姻狀況 婚姻狀態 婚姻 婚況 婚別 感情狀況 性傾向 性別認同 特殊身分 特殊身份 身分別 身份別 原住民身分 原住民身份 原住民族別 原住民 新住民 血統 宗教信仰 宗教 信仰 政黨傾向 政黨 黨籍 政治傾向 政治立場 健康狀況 健康狀態 健康情形 健康 身體狀況 疾病史 病史 疾病 過敏史 慢性病 用藥狀況 用藥 身心障礙手冊 身心障礙證明 身心障礙類別 身心障礙 身障手冊 殘障手冊 障礙類別 障礙等級 視力 聽力 辨色力 懷孕 生育狀況 生育 前科 犯罪紀錄 犯罪記錄 刑事紀錄 刑事記錄 良民證 信用狀況 信用紀錄 信用記錄 個人信用 負債 負債狀況";
const KIN_LABEL = "家庭狀況 家庭成員 家庭背景 家庭人數 家庭環境 家庭 家中成員 家人 家世 子女人數 子女數 子女狀況 子女 小孩 扶養人數 扶養親屬 配偶姓名 配偶職業 配偶 父親 母親 父母 父 母 兄弟姊妹 兄弟姐妹 兄弟 姊妹 手足 排行 稱謂 關係 與本人關係 與應徵者關係 緊急聯絡人姓名 緊急聯絡人關係 緊急聯絡人 緊急連絡人 緊急聯繫人";
const EN_LABEL = ["marital(?: status)?", "relationship status", "date of birth", "birth ?(?:date|day|place)", "(?:place|year|country) of birth", "d\\.?o\\.?b\\.?", "born", "age", "gender(?: identity)?", "sex", "sexual orientation", "pronouns?", "nationality", "citizenship", "race", "ethnicity", "ethnic (?:group|origin|background)", "native place", "hometown", "religion", "religious (?:belief|affiliation)s?", "faith", "political (?:party|affiliation|views?)", "military(?: (?:service|status|obligation))?(?: status)?", "draft status", "height", "weight", "blood (?:type|group)", "zodiac(?: sign)?", "health(?: (?:status|condition))?", "medical (?:history|condition)s?", "disabilit(?:y|ies)(?: status)?", "(?:number of )?(?:children|kids|dependents)", "spouse(?: name)?", "husband", "wife", "father", "mother", "parents", "siblings", "family(?: (?:status|background|members))?", "emergency contact(?: person)?", "criminal (?:record|history)", "credit (?:score|history)", "pregnan(?:t|cy)"].join("|");
const ANY_ZH = list(`${SHORT} ${SOLDIER} ${LONG_ONE} ${KIN_LABEL}`), CORE = `(?:${ANY_ZH}|(?<![a-z])(?:${EN_LABEL})(?![a-z]))`;
/** 欄名：可以有「目前」「是否」這類開頭、「情形」「（選填）」這類結尾，也可以兩三個寫在一起（性別/年齡、婚姻 Marital Status） */
const NAME = `(?:我的|個人|本人|目前|是否|有無|應徵者|求職者){0,2}(?:${CORE})(?:[ \\t]{0,2}[/、&與及和-]?[ \\t]{0,2}(?:${CORE})){0,3}(?:狀況|狀態|情形|日期|資料|證明|人數|與否)?(?:[ \\t]{0,2}\\([^()\\n]{0,12}\\))?`;
const EDGE = "(?<=^|[\\s|│,，、;；。.()\\[\\]【】《》<>•●■◆◎○▪*·/-])";
const FIELD = new RegExp(`${EDGE}(?:[【\\[(<《][ \\t]{0,3}${NAME}[ \\t]{0,3}[】\\])>》][ \\t]{0,3}:?|${NAME}(?:[ \\t]{0,3}[:=]| - ))`, "gimu");
const LABEL = new RegExp(`^(?:${NAME})$`, "iu"), KINSHIP = /^(?:父親?|母親?|爸爸|媽媽|配偶|夫|妻|先生|太太|兄|弟|姊|姐|妹|哥哥|弟弟|姊姊|姐姐|妹妹|長子|長女|次子|次女|兒子|女兒|祖父|祖母|father|mother|husband|wife|spouse|son|daughter|brother|sister)$/i;
const is = (words: string) => new RegExp(`^[\\s【\\[(<《]{0,4}(?:我的|個人|本人|目前|是否|有無|應徵者|求職者){0,2}(?:${list(words)})`);
const IS_BIRTH = new RegExp(`${is(BIRTH).source}(?!地)|birth(?! ?place)|\\bborn|d\\.?o\\.?b`, "i"), IS_DUTY = is(SOLDIER), IS_KIN = is(KIN_LABEL), IS_SHORT = new RegExp(`${is(SHORT).source}|^\\W{0,3}(?:age|gender|sex|height|weight|blood|zodiac|nationality|born|date of birth|birth|d\\.?o\\.?b)`, "i");
/** 沒有冒號時，後面要像這種欄位的值才算（「婚姻 諮商所」「年齡 20-30 歲客群」不是）。 */
const END = `(?=$|[\\s|│,，、;；。)/(]|${ANY_ZH})`, DATE = "(?:民國|西元)? ?(?:\\d{1,2}[-/.]\\d{1,2}[-/.]\\d{4}|\\d{2,4} ?[-/.年] ?\\d{1,2}(?: ?[-/.月] ?\\d{1,2} ?[日號]?|月)?|\\d{6,8}|\\d{2,4} ?年)";
const VALUES: [names: string, value: string][] = [
  [BIRTH, DATE], ["性別 生理性別", "(?:[■□☑☐✓✔V] ?)?(?:男|女)[性生]?|(?:fe)?male|[MF]"], ["年齡 年紀 歲數 實歲 足歲", "\\d{2}(?: ?歲)?"], ["身高 體重", "\\d{2,3}(?:\\.\\d)? ?(?:公分|公斤|cm|kg)?"], ["血型", "(?:AB|[ABO])型?"], ["星座 生肖", `${HAN}{1,3}座?`],
  ["dob", DATE], ["age", "\\d{2}"], ["gender sex", "(?:fe)?male|[MF]"], ["height weight", "\\d{2,3} ?(?:cm|kg)"], ["緊急聯絡人 緊急連絡人 緊急聯繫人", "[^\\s:]{2,10}"],
  ["籍貫 祖籍 省籍 國籍 出生地 族別", `${HAN}{2,8}`], [SOLDIER, `役畢|免役|未役|待役|已役|除役|已?退伍|替代役|義務役|志願役|常備役|[甲乙丙丁]等|無|${DATE}`], ["婚姻狀況 婚姻狀態 婚姻 婚況", "(?:[■□☑☐✓✔V] ?)?(?:[已未離再]婚|離異|喪偶|單身|分居|無|有)|single|married"],
  ["宗教信仰 宗教 信仰", `無|佛教?|道教?|基督教?|天主教?|回教|伊斯蘭教?|一貫道|民間信仰|${HAN}{1,4}教`], ["政黨 黨籍", `無|${HAN}{1,4}黨籍?`], ["健康狀況 健康狀態 健康情形 健康 身體狀況 視力 聽力 辨色力 病史 疾病史 過敏史 前科 犯罪紀錄 信用狀況 負債 身心障礙手冊 身心障礙 身障手冊", "無|有|\\d\\.\\d|良好?|正常|佳|普通|尚可|欠佳|健康|輕度|中度|重度"], ["子女 小孩 子女人數 子女數 配偶 父親 母親 父 母 兄弟姊妹 家庭狀況", "無|有|健在|已?歿|已故|小康|[\\d一二兩三四] ?[人個名位]?"]
];
const FITS = VALUES.map(([names, value]) => [new RegExp(`^(?:${list(names)})$`), new RegExp(`^(?:${value})$`, "iu")] as const);
const BARE = new RegExp(VALUES.map(([names, value]) => `${EDGE}(?:${list(names)})[ \\t]{${/^(?:緊急|籍貫|星座|宗教|政黨|dob|age|gender|height)/.test(names) ? 1 : 0},8}(?:${value})${END}`).join("|"), "gimu");
const BARE_NAME = new RegExp(`^(?:${ANY_ZH}|dob|age|gender|sex|height|weight)[ \\t]{0,8}`, "i");
/** 表格第一列常見的其他欄名：認得出整列都是欄名，才知道值在下一列。 */
const OTHER_LABEL = /^(?:姓名|英文姓名|電話|手機|行動電話|信箱|電子信箱|e-?mail|地址|通訊地址|學歷|科系|專長|技能|語言|語文能力|駕照|證照|年資|經歷|職稱|職務|應徵職務|應徵職缺|希望待遇|到職日|可上班日|備註|name|phone|mobile|position|education|skills?|experience|職業|服務單位)$/i;

// ---- 履歷：版面 ----
/** 欄位的值到這裡為止：換行、格線、大空白、句號，或下一個欄位。 */
const STOP = new RegExp(`[\\n|│\\t。；;]| {2,}(?![■□☑☐✓✔])|[ ,，、/](?= ?${HAN}{1,10}(?: [A-Za-z ]{1,16})?(?:\\([^()\\n]{0,12}\\))? ?[:=])|[ ,](?= ?[A-Za-z][A-Za-z' ]{1,20}:)|[ ,，、/](?=(?:手機|電話|信箱|地址|駕照|姓名|學歷|專長|經歷|證照)[ \\t])|[ ,，、/](?=(?:${ANY_ZH})[ \\t])| (?=(?:19|20)\\d\\d ?[-/.年~])`, "gu");
const FULL_DATE = /^[ \t]{0,4}(?:民國|西元|公元)?[ \t]{0,3}(?:[a-z]{3,9}\.? \d{1,2}(?:st|nd|rd|th)?,? \d{4}|\d{1,2}(?:st|nd|rd|th)? [a-z]{3,9}\.?,? \d{4}|\d[\d \t年月日號/.~至到-]{0,40})/i;
const TITLES = /^\s{0,8}(?:[【\[<(]|[•●■◆◎▪*-] ?|\d{1,2}[.、)] ?|[一二三四五六七八九十]、)?(?:工作|學歷|經歷|專長|技能|證照|自傳|語言|專案|作品|成就|應徵|教育|社團|獎項|求職|期望|work|education|skills?|experience|summary|projects?)[^,，。:]{0,8}$/i;
/** 新的一段：條列、年份、欄位、標題。不會是上一句的後半。 */
const FRESH = new RegExp(`${TITLES.source}|^\\s{0,8}(?:[•●■◆◎▪*-]|(?:19|20)\\d\\d ?[-/.年~]|\\d{1,2}[.、)]|[【\\[]|[^\\s:,，。]{1,12}(?: [A-Za-z]{1,12}){0,2} ?:)`, "i");
/** 停在這些字就是還沒寫完。 */
const HANGING = /(?:因為?|由於|所以|因此|於是|目前|現在|後來|當時|之後|育有|定期|固定|而且?|並且?|以及|但是?|還有?|仍|才|又|也|都|就|再|並|[與和跟及或的地得在到於從被把讓由為需要是有會曾已正大小個位名]|\b(?:and|or|with|because|since|due|my|the|to|of|in|for|from|a|an|is|was|while|who|when))$/i;
/** 要接回來的詞：PDF 剛好在詞的中間斷行。 */
const BROKEN = new RegExp(`(?:${ANY_ZH}|[已未離再結訂]婚|離異|喪偶|單身|懷孕|育嬰|育兒|產假|流產|安胎|孩子|小孩|兒子|女兒|子女|父親|母親|父母|雙親|先生|太太|丈夫|妻子|家人|照顧|罹患|癌症?|手術|住院|休養|氣喘|憂鬱症?|身心障礙|聽障|視障|役畢|免役|退伍|替代役|義務役|當兵|佛教|道教|基督徒?|天主教|教會|信仰|原住民|新住民|黨員|前科|同志|良好)`, "y");

type Span = { from: number; to: number };
/** 比對用的副本：全形轉半形、去掉零寬字元（fold），再把一個字一個字隔開的空白（婚 姻）和切開詞的換行拿掉。at 是每個字在原文的位置。 */
function readable(text: string) {
  const { flat, at } = fold(text), keep = new Uint8Array(flat.length).fill(1);
  const edge = (c: string | undefined) => c === undefined || /[\s:,，、。|│()\[\]【】]/.test(c), han = (c: string | undefined) => c !== undefined && /\p{Script=Han}/u.test(c), mark = (c: string | undefined) => c !== undefined && /[:,，。、]/.test(c);
  const alone = (i: number) => mark(flat[i]) || (han(flat[i]) && edge(flat[i - 1]) && edge(flat[i + 1]));
  for (const m of flat.matchAll(/(?<=\S)[ \t]{1,3}(?=\S)/g)) if (!/: ?[男女]$/.test(flat.slice(Math.max(0, m.index - 3), m.index)) && alone(m.index - 1) && alone(m.index + m[0].length) && (han(flat[m.index - 1]) || han(flat[m.index + m[0].length]))) keep.fill(0, m.index, m.index + m[0].length);
  for (const m of flat.matchAll(/[ \t]{0,20}\n[ \t]{0,20}(?=\S)/g)) {
    const end = m.index + m[0].length, left: string = [...flat.slice(Math.max(0, m.index - 16), m.index)].filter((_, i, all) => keep[m.index - all.length + i]).join("").split("\n").at(-1)!.slice(-6), word = left + flat.slice(end, end + 8).split("\n")[0]!.replace(/(?<=\p{Script=Han}) (?=\p{Script=Han})/gu, "").slice(0, 6);
    if (!han(left.at(-1)) || !han(flat[end]) || LABEL.test(left)) continue;
    for (let i = 0; i < left.length; i += 1) { BROKEN.lastIndex = i; if (BROKEN.test(word) && BROKEN.lastIndex > left.length) { keep.fill(0, m.index, end); break; } }
  }
  let s = "";
  const where: number[] = [];
  for (let i = 0; i < flat.length; i += 1) if (keep[i]) { s += flat[i]; where.push(at[i]!); }
  return { s, at: where };
}

/** 拿掉應徵者的私事，其他的字完全不動。removed 是拿掉幾處：一個欄位或一句算一處，只拿掉一部分也算一處。 */
export function publicOnly(text: string): { text: string; removed: number } {
  const { s, at } = readable(text);
  /** 每個字屬於第幾處，0 是留著 */
  const gone = new Int32Array(s.length), trimmed = new Set<number>();
  let last = 0;
  const drop = (from: number, to: number, id = 0) => { if (to <= from) return 0; if (!id) id = last += 1; gone.fill(id, from, to); return id; };
  const clean = ({ from, to }: Span) => gone.subarray(from, to).every((x) => x === 0);
  const lineEnd = (i: number) => { const n = s.indexOf("\n", i); return n < 0 ? s.length : n; };
  const stop = (from: number) => { STOP.lastIndex = from; return STOP.exec(s)?.index ?? s.length; };

  /** 有役別狀態也有工作的一段：只拿掉狀態那幾個小句。分不出工作就回傳 false，由呼叫的人整段拿掉。head 是欄名的開頭。 */
  const duty = (head: number, from: number, to: number) => {
    const parts = [...s.slice(from, to).matchAll(/(?:(?!(?<![\d月日]) (?:役畢|免役|未役|已役|除役|退伍|\d{4}[/.年]\d{1,2}月? ?退伍))[^,，、()/\n]|(?<=\d)\/(?=\d)){1,400}/g)].map((m) => ({ from: from + m.index, to: from + m.index + m[0].length, s: m[0].replace(TIGHT, "") }));
    const keep = parts.filter((x) => !DUTY.test(x.s.replace(JOB, FILLED)));
    const works = (x: string) => WORK.test(x) || /志願役|職業軍人|軍職|士官|士兵|[排連營班]長|[上中下]士|[上中少]尉/.test(x);
    // 「退伍後進入星河超商擔任店員，負責收銀」：整句都是工作，只拿掉開頭
    const lead = AFTER_DUTY.exec(s.slice(from, to));
    if (lead && head === from && /後/.test(lead[0]) && works(s.slice(from + lead.index + lead[0].length, to)) && !mine(s.slice(from, from + lead.index) + s.slice(from + lead.index + lead[0].length, to))) { trimmed.add(drop(from + lead.index, from + lead.index + lead[0].length)); return true; }
    if (!keep.some((x) => works(x.s)) || keep.some((x) => mine(x.s)) || (keep.length === parts.length && head === from)) return false;
    const id = last += 1;
    trimmed.add(id);
    drop(head, from, id);
    for (const x of parts) if (!keep.includes(x)) drop(x.from, x.to, id);
    return true;
  };

  /** 到 end 為止的私事還沒寫完：後面接著的幾行也是同一處。 */
  const follow = (start: number, end: number, id: number) => {
    for (let to = end; s[to] === "\n" && id; ) {
      const from = to + 1, stopAt = lineEnd(from), next = s.slice(from, stopAt), before = s.slice(Math.max(start, s.lastIndexOf("\n", to - 1) + 1), to).trimEnd();
      if (!next.trim() || FRESH.test(next) || LABEL.test(next.trim())) return;
      const hanging = HANGING.test(before), open = /[,，、(:]$/.test(before);
      // 「我先生目前」換行「在銀行上班」：主詞是家人，後面說的也是他
      const about = hanging && new RegExp(`(?:${MATE}|${ELDER}|${CHILD}|先生)[^,，、]{0,6}$|\\b${EN_KIN}(?: \\w+)?$`, "i").test(before);
      const prose = !hanging && !open && before.length >= 16 && /[,，]/.test(before) && !/[。.!?！？)）]$/.test(before) && /[。]/.test(next);
      if (!(hanging || open || prose) || (!about && (WORK.test(next) || WORK_EN.test(next)))) return;
      const dot = next.search(/[。；;!?]/), upto = dot < 0 ? stopAt : from + dot + 1;
      drop(from, upto, id);
      if (dot >= 0) return;
      to = upto;
    }
  };

  // 1. 有欄名的：欄名連同它的值
  const field = (at: number, from: number) => {
    const name = s.slice(at, from), birth = IS_BIRTH.test(name), army = IS_DUTY.test(name) || /^\W{0,3}(?:military|draft)/i.test(name);
    let begin = from + /^[ \t|│]{0,8}/.exec(s.slice(from, from + 8))![0].length;
    if (s[begin] === "\n") {
      // 值在下一行。下一行是另一個欄位或工作，這一欄就是空的
      const next = begin + 1, line = s.slice(next, lineEnd(next));
      if (line.trim() && !FRESH.test(line) && !LABEL.test(line.trim()) && (IS_KIN.test(name) || army || !WORK.test(line))) begin = next; else { drop(at, from); return; }
    }
    const date = birth || army ? (FULL_DATE.exec(s.slice(begin, begin + 60))?.[0].trimEnd().length ?? 0) : 0;
    let end = stop(begin + date);
    // 性別、年齡這類的值只有一小段；其他的，逗號後面看得出是在做事就留著
    if (!IS_KIN.test(name) && !army) {
      const value = s.slice(begin + date, end);
      for (const m of value.matchAll(/[,，]| (?=\S)/g)) if (m.index) {
        const rest = value.slice(m.index + 1);
        if (IS_SHORT.test(name) && m[0] !== " " ? !/^ ?\d/.test(rest) : WORK.test(rest.split(/[,，、 ]/)[0]!) && !mine(rest)) { end = begin + date + m.index; break; }
      }
    }
    if (army && duty(at, begin, end)) return;
    follow(begin, end, drop(at, Math.max(end, from)));
  };
  for (const m of s.matchAll(FIELD)) {
    const from = m.index + m[0].length;
    // 「健康 - 食品門市」的連字號不一定是冒號，後面是工作就不算
    if (gone[m.index] || (m[0].endsWith("- ") && (WORK.test(s.slice(from, stop(from))) || WORK_EN.test(s.slice(from, stop(from)))))) continue;
    field(m.index, from);
  }
  for (const m of s.matchAll(BARE)) if (!gone[m.index]) field(m.index, m.index + BARE_NAME.exec(m[0])![0].length);

  // 2. 表格：欄名自成一格，值在下一格、下一行，或下一列的同一欄
  const cellsIn = (from: number, to: number): Span[] => [...s.slice(from, to).matchAll(/(?:[^|│\t ]| (?! )){1,2000}/g)].flatMap((m) => { const x = m[0].trim(), begin = from + m.index + m[0].indexOf(x); return x ? [{ from: begin, to: begin + x.length }] : []; });
  const rows: Span[][] = [];
  for (let i = 0; i <= s.length; i = lineEnd(i) + 1) { const cells = cellsIn(i, lineEnd(i)); if (cells.length) rows.push(cells); }
  const said = (c: Span) => s.slice(c.from, Math.min(c.to, c.from + 60)), label = (c?: Span) => !!c && c.to - c.from < 40 && LABEL.test(said(c)), named = (c: Span) => label(c) || OTHER_LABEL.test(said(c));
  const fits = (name: Span, value?: Span) => !!value && FITS.some(([names, what]) => names.test(said(name)) && what.test(said(value)));
  rows.forEach((cells, r) => {
    const below = rows[r + 1], head = cells.length > 1 && cells.filter(named).length * 2 > cells.length;
    // 家人的那一列：「父 | 王範例 | 務農」
    if (cells.length > 1 && cells.some((c) => KINSHIP.test(said(c))) && !cells.some((c) => WORK.test(said(c)) && c.to - c.from > 6)) { drop(cells[0]!.from, cells.at(-1)!.to); return; }
    cells.forEach((cell, i) => {
      if (gone[cell.from] || !label(cell)) return;
      const right = cells[i + 1], under = below?.length === cells.length ? below[i] : undefined;
      let value = fits(cell, right) ? right : fits(cell, under) || head ? under : right ?? under;
      if (cells.length === 1 && value && !fits(cell, value) && (named(value) || FRESH.test(said(value)) || WORK.test(said(value)) || value.to - value.from > 20)) value = undefined;
      if (value && label(value)) value = undefined;
      // 找不到值時，生日的欄名要留著，遮蔽才認得出後面的日期
      if (!value && IS_BIRTH.test(said(cell)) && /\d/.test(s.slice(cell.to, cell.to + 30))) return;
      if (value && IS_DUTY.test(said(cell)) && duty(value.from, value.from, value.to)) { drop(cell.from, cell.to, last); return; }
      const id = drop(cell.from, cell.to);
      if (value && clean(value)) { drop(value.from, value.to, id); if (cells.length === 1) follow(value.from, value.to, id); }
    });
  });

  // 3. 抬頭的一串「34 | F」「女／34 歲／已婚」：每一段都只是一個狀態
  for (const m of s.matchAll(STATES)) {
    const words = m[0].split(/[ ,，/|│、()\t·]{1,4}/).filter(Boolean), sexes = new Set(words.flatMap((w) => /^男/.test(w) ? "男" : /^女/.test(w) ? "女" : []));
    if (sexes.size < 2 && !words.every((w) => /^(?:\d{2}|[MF])$/.test(w) && words.every((x) => /^\d/.test(x) === /^\d/.test(w))) && clean({ from: m.index, to: m.index + m[0].length })) drop(m.index, m.index + m[0].length);
  }

  // 4. 宗教社團的職務：只拿掉社團的名稱
  for (const m of s.matchAll(CLUB)) if (!gone[m.index]) trimmed.add(drop(m.index, m.index + m[0].length));

  // 5. 一句一句看。欄位隔開句子；只拿掉一部分的（社團名稱、役別）不隔開
  const pieces: (Span & { s: string })[] = [];
  let from = 0, words = "";
  for (let i = 0; i <= s.length; i += 1) {
    const cut = i === s.length || (gone[i]! > 0 && !trimmed.has(gone[i]!)) || /[\n|│\t。；;!?•●■◆]/.test(s[i]!) || (s[i] === " " && s[i + 1] === " ") || (s[i] === "." && /^\. ?(?:[A-Z\n]|$)/.test(s.slice(i, i + 3)));
    if (!cut) { if (!gone[i]) words += s[i]; continue; }
    if (words.trim()) pieces.push({ from, to: i, s: words });
    from = i + 1; words = "";
  }
  const bad = pieces.map((p) => mine(p.s));
  pieces.forEach((p, i) => {
    if (gone[p.from] && !trimmed.has(gone[p.from]!)) return; // 已經跟著上一句拿掉
    const next = pieces[i + 1], sentence = (x: Span) => x.to + (/[。；;!?.]/.test(s[x.to] ?? "") ? 1 : 0);
    if (bad[i]) {
      if (DUTY.test(p.s.replace(JOB, FILLED)) && duty(p.from, p.from, p.to)) return;
      const id = drop(p.from, sentence(p)), prev = pieces[i - 1], before = prev && prev.s.trimEnd();
      // 上一行只有開頭：「離職的原因是因為」
      if (prev && before && s[prev.to] === "\n" && !s.slice(prev.to, p.from).trim() && !gone[prev.from] && HANGING.test(before) && !WORK.test(before) && !FRESH.test(before)) drop(prev.from, prev.to, id);
      follow(p.from, p.to, id);
      return;
    }
    // 兩行分開看都沒事，接起來才是：「照顧生病的」換行「母親」
    if (!next || bad[i + 1] || s[p.to] !== "\n" || s.slice(p.to, next.from).trim() || FRESH.test(next.s) || gone[next.from]) return;
    const a = p.s.trimEnd().slice(-14), b = next.s.trimStart().slice(0, 14);
    if (/[,，、。]$/.test(a) || mine(a) || mine(b) || !mine(a + (/\w$/.test(a) && /^\w/.test(b) ? " " : "") + b) || WORK.test(a) || WORK.test(b) || NOUN_LAST.test(a)) return;
    follow(next.from, next.to, drop(p.from, sentence(next)));
    bad[i + 1] = false;
  });

  const removed = new Set(gone).size - (gone.includes(0) ? 1 : 0);
  return removed ? { text: without(text, at, gone), removed } : { text, removed };
}
const SEX = "男性?|女性?|男生|女生|[Mm]ale|[Ff]emale|MALE|FEMALE|[MF]", STATE = `(?:${SEX}|1\\d{2} ?(?:公分|cm|CM)|\\d{2,3} ?(?:公斤|kg|KG)|(?:[Aa]ge ?)?\\d{2}(?: ?歲| ?[yY]\\/?[oO]\\.?| years old)?|[已未離]婚|單身|離異|喪偶|[Mm]arried|[Ss]ingle|[Dd]ivorced|役畢|免役|未役|(?:AB|[ABO])型)`;
const STATES = new RegExp(`(?<=^|[\\s,，/|│、(])${STATE}(?:[ ,，/|│、()\\t·]{1,4}${STATE}){1,6}(?=$|[\\s,，/|│、)。])`, "gm");
const ROLE = "(?:副|正)?(?:主席|理事|負責人|社長|會長|團長|隊長|組長|小組長|召集人|幹部|總務|公關|活動長|執行長|執行秘書|總幹事|器材長|美宣長|文書)";
const CLUB = new RegExp(`(?:(?:在|於)?(?:佛學|佛青|佛光|慈青|慈濟|禪學|禪坐|福音|聖經|基督教?|天主教?|長老教?|教會|主日學|團契|校園團契)[^,，、。\\s]{0,6}?(?:社團?|團契|團|會|教會|班|營)?|(?:在|於)?[^,，、。\\s當任為是]{0,4}(?:團契|教會))(?=(?:的)?(?:擔任|內|中|裡)?(?:(?![社團會契])[^,，、。\\s]){0,3}${ROLE})`, "gu");

/** 回原文挖掉。沒動到的行一個字都不變；整行都拿掉的不留空行，留下的兩段之間只留一個分隔符號，看不出這裡少了東西。 */
function without(text: string, at: number[], gone: Int32Array): string {
  const cut = new Uint8Array(text.length);
  for (let i = 0; i < gone.length; i += 1) if (gone[i]) cut.fill(1, at[i]!, gone[i + 1] === gone[i] ? at[i + 1]! : at[i]! + 1);
  const out: string[] = [], HEAD = /^[\s|│｜,，、／/·]{1,40}/, TAIL = /[\s|│｜,，、／/·]{1,40}$/;
  let from = 0;
  for (const line of text.split("\n")) {
    const parts: string[] = [];
    let part = "", any = false;
    for (let i = 0; i < line.length; i += 1) if (cut[from + i]) { any = true; if (part) parts.push(part); part = ""; } else part += line[i];
    if (part) parts.push(part);
    from += line.length + 1;
    if (!any) { if (line.trim() || !cut[from - 1]) out.push(line); continue; }
    let whole = "", tail = "";
    for (const p of parts) {
      const body = p.replace(HEAD, "").replace(TAIL, "");
      if (!body) { tail += p; continue; }
      // 兩段之間原本隔著什麼，就留一個那樣的；本來就連在一起的直接接上
      const gap = tail + (HEAD.exec(p)?.[0] ?? ""), sep = /[|│｜]/.exec(gap)?.[0], comma = /[,，、]/.exec(gap)?.[0];
      if (whole && !/^\p{P}/u.test(body)) whole += sep ? ` ${sep} ` : gap.includes("\t") ? "\t" : /[。；;!?！？]$/.test(whole) ? "" : comma ?? (gap || (/\w$/.test(whole) && /^\w/.test(body)) ? " " : "");
      whole += body;
      tail = TAIL.exec(p)?.[0] ?? "";
    }
    whole = whole.replace(/[（(][\s,，、]{0,4}[）)]/g, "");
    if (/[\p{L}\p{N}]/u.test(whole.replace(/^\s{0,8}[(（]?\d{1,2}[.、)）]/, ""))) out.push(whole);
  }
  return out.join("\n");
}
