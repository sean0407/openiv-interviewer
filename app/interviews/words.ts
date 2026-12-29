// 收音時每一種狀況的說法：發生什麼、接下來怎麼做。不直接用 core/errors.ts：那邊寫的是「這次沒有儲存」，這裡的句子都還在 App 裡。
import type { Live, Side } from "./state.ts";

type Said = { what: string; next: string };

const SAY: Record<string, Said> = {
  no_permission: { what: "OpenSaid 沒有使用麥克風的權限，所以沒有收音。", next: "請打開系統設定，在「隱私權與安全性」的「麥克風」允許 OpenSaid，再回來按「開始收音」。" },
  permission_unknown: { what: "電腦還沒回答能不能收音，所以還沒開始。", next: "請等幾秒，再按一次「開始收音」。一直這樣的話，請關掉 OpenSaid 再打開，或改用手動記錄。" },
  no_device: { what: "找不到麥克風，或麥克風被拔掉了，收音已經停止。", next: "請接上麥克風，或改選另一支麥克風，再按「開始收音」。" },
  no_sound_permission: { what: "OpenSaid 沒有收電腦聲音的權限，所以沒有收音。", next: "請按「打開系統設定」，在「螢幕錄製與系統錄音」允許 OpenSaid。OpenSaid 只收聲音，不會錄畫面。改好後可能要關掉 OpenSaid 再打開。也可以改選「面對面」或用手動記錄。" },
  no_sound_device: { what: "收不到電腦播放的聲音，收音已經停止。", next: "請確認電腦的喇叭或耳機接好、選對了，再按「開始收音」。" },
  no_model: { what: "這台電腦的語音辨識還沒準備好，沒有開始收音。", next: "請確認網路正常後再按一次「開始收音」，第一次要下載語音資料。" },
  hearing_failed: { what: "語音辨識中途停住了，收音已經停止。", next: "前面的字都還在。請再按「開始收音」接著記錄。" },
  missed: { what: "停止收音時，最後一小段話可能沒有記到。", next: "請看一下最後幾句，漏掉的重點先自己記下來。" },
  slept: { what: "電腦剛才睡著了，收音已經停止，那段時間的話沒有記到。", next: "要繼續的話，請再按「開始收音」。" },
  lang_failed: { what: "語言沒有換成功，現在還是用原本的語言辨識。", next: "收音沒有中斷。請再選一次要用的語言。" },
  no_consent: { what: "應徵者沒有同意逐字稿，或剛剛撤回了，收音已經停止。", next: "請先停止記錄對話。應徵者重新同意之後，才能再收音。" },
  no_call_consent: { what: "這一場目前不能用線上會議收音。", next: "可以改用「面對面」，或自己做筆記，不影響應徵。" },
  consent_unknown: { what: "已經 2 分鐘問不到能不能收音，線上會議停了。", next: "字留在這台電腦，連上後會自動補送。請確認網路或重新登入，再開始收音，或改用面對面。" },
  offline: { what: "連不上公司的網站，所以還沒開始收音。", next: "請確認網路後再按「開始收音」。" },
  signed_out: { what: "登入已經過期，新的句子先留在這台電腦上，還沒存到公司。", next: "請按「重新登入」，登入後會自動接著存。" },
  revoked: { what: "這台電腦已經被登出，所以沒有在收音。", next: "還沒存的句子先留在這台電腦上。請按「重新登入」，登入後會自動接著存；要繼續收音，請再按「開始收音」。" },
  still_open: { what: "收音剛才停了一下。", next: "這一場還能記錄，字都留著，按「開始收音」繼續。" },
  no_interviews_left: { what: "公司剩餘的面試場數不夠，這一場沒有開始收音。", next: "請公司管理員購買場次，或改用手動記錄，不扣場數。" },
  interview_ended: { what: "這場面試已經結束，不能再收音。", next: "要再面試一次，請負責人安排新的一場。" },
  not_live: { what: "這場面試現在不在收音的狀態，新的句子存不進公司。", next: "請重新整理，確認這一場還沒結束，也沒有改成手動記錄。" },
  candidate_closed: { what: "這位應徵者已經結案或停用，不能再收音。", next: "如果還要面試，請先聯絡這個職缺的負責人。" },
  already_started: { what: "這場面試已經用別的方式開始了，不能改成收音。", next: "請重新整理，看現在是用哪一種方式進行。" },
  not_found: { what: "找不到這場面試，或你已經沒有被指派。", next: "請聯絡這個職缺的負責人，確認有指派給你。" },
  other_device: { what: "另一台電腦正在收這場面試的聲音，所以這台沒有在收音。", next: "要改用這台，請先在那台按「停止收音」，等 2 分鐘再按「開始收音」。這台已經有的字會照樣存到公司。" },
  taken_over: { what: "另一台電腦接手過這場面試，所以這台沒有在收音。", next: "要繼續請再按「開始收音」。這台已經有的字會照樣存到公司。" },
  agree_first: { what: "要先同意 OpenSaid 的說明與條款，所以這台沒有在收音。", next: "請重新整理這一頁，看過並同意。這台已經有的字會先留著，同意之後自己送出去；還要收音的話，請再按「開始收音」。" },
  agree_admin: { what: "公司的管理員還沒有代表公司同意資料處理約定，所以這台沒有在收音。", next: "請管理員用瀏覽器登入處理。這台已經有的字會先留著，好了之後自己送出去；還要收音的話，請再按「開始收音」。" },
  legal_missing: { what: "OpenSaid 的說明與條款還沒準備好，所以這台沒有在收音。", next: "請晚一點再試。這台已經有的字會先留著，準備好之後自己送出去；還要收音的話，請再按「開始收音」。" }
};
const OTHER: Said = { what: "發生沒有預期的狀況，收音可能已經停止。", next: "已經有的字都還在。請再試一次，還是不行就改用手動記錄。" };

/** 系統還沒回答，不是沒有權限：都要說等一下、按哪個鈕再試。 */
export const WAITING = {
  check: "電腦還沒回答能不能用麥克風，請等幾秒。有答案時這裡會自己更新，也可以按「再檢查一次」。",
  sound: "還沒確認能不能收電腦的聲音。按「開始收音」會先確認，也可以按「再檢查一次」。",
  ask: "電腦還沒回答。請等幾秒，有答案時這裡會自己更新；沒有的話，請再按一次同一個按鈕。"
} as const;

/** dropped：還沒存就刪掉的句數。撤回同意、結案時會刪；送字時才發現這一場不在了（應徵者已刪除，或不再指派給我）也會刪。 */
export function say(code: string, dropped = 0): Said {
  const said = Object.hasOwn(SAY, code) ? SAY[code]! : OTHER;
  if (code === "not_found" && dropped > 0) return { what: `這一場的資料已經不在了，這台電腦上沒送出的 ${dropped} 句也刪了。`, next: "可能是應徵者的資料已經刪除，或這一場不再指派給你。有疑問請聯絡這個職缺的負責人。" };
  return ["no_consent", "no_call_consent", "candidate_closed"].includes(code) && dropped > 0 ? { ...said, what: `${said.what}還沒存的 ${dropped} 句已經刪掉。` } : said;
}

/** 還沒存的字在等同意（或說明與條款準備好）時說的一句；不是在等這個，或沒有字在等，就是 null。每一頁最上面都有（listening.tsx）。 */
export function queued(l: Pick<Live, "problem" | "waiting">): string | null {
  if (!l.waiting || !["agree_first", "agree_admin", "legal_missing"].includes(l.problem ?? "")) return null;
  return `還有 ${l.waiting} 句等${l.problem === "legal_missing" ? "說明與條款準備好" : l.problem === "agree_admin" ? "管理員同意" : "同意"}之後才送。`;
}

const SIDE: Record<Side, Record<string, string>> = {
  candidate: {
    quiet: "有一陣子沒聽到應徵者。請確認會議有聲音、對方沒有靜音。",
    no_permission: "電腦的聲音斷了，之後的話分不出是誰說的，會標成「不確定」。沒有收電腦聲音的權限，請停止收音，打開系統設定允許後再開始。",
    no_device: "電腦的聲音斷了，之後的話分不出是誰說的，會標成「不確定」。找不到喇叭或耳機，請接好後停止收音，再重新開始。",
    other: "電腦的聲音斷了，之後的話分不出是誰說的，會標成「不確定」。請停止收音，再重新開始。"
  },
  interviewer: {
    quiet: "還沒聽到你說話。請確認麥克風選對了、沒有關掉。",
    no_permission: "你的聲音停了：沒有使用麥克風的權限。請停止收音，打開系統設定允許後再開始。",
    no_device: "你的聲音停了：麥克風不見了。請接好後停止收音，再重新開始。",
    other: "你的聲音停了，應徵者的還在收。請停止收音，再重新開始。"
  }
};
/** 線上會議收音中，其中一路要告訴人的事；正常就是 null。 */
export const saySide = (side: Side, code: string): string | null => code === "ok" ? null : Object.hasOwn(SIDE[side], code) ? SIDE[side][code]! : SIDE[side].other!;
export const WAY = { room: "面對面", call: "線上會議" } as const;

/** 整台電腦的事，不分哪一場，也不說是誰、什麼內容。others 是別的帳號或公司留下的，要問怎麼處理；notes 只是告訴人。 */
export function onThisComputer(l: Pick<Live, "others" | "others_ending" | "unkept" | "expiring" | "expired">): { others: string[]; notes: string[] } {
  const some = (list: (string | false)[]) => list.filter((s) => s !== false);
  return {
    others: some([l.others > 0 && `有另一個帳號或公司還沒送出的 ${l.others} 句。`, l.others_ending > 0 && `有另一個帳號或公司還沒送出的結束面試 ${l.others_ending} 場。`]),
    notes: some([l.unkept && "這台電腦目前存不了未送出的字，請保持連線。", l.expiring > 0 && `${l.expiring} 句在 24 小時內滿 7 天，還沒送出就會刪掉。`, l.expired > 0 && `${l.expired} 句放了 7 天還沒送出，已經刪掉。`])
  };
}

export const SPEAKER = { candidate: "應徵者", interviewer: "面試官", unknown: "不確定" } as const;
export const STATUS = { planned: "還沒開始", live: "進行中", ended: "已結束" } as const;
export const PHASE = { starting: "正在準備收音…", listening: "正在收音", stopping: "正在收尾…" } as const;
/** 顏色沿用職缺狀態的樣式。 */
export const TONE = { planned: "draft", live: "open", ended: "closed" } as const;
/** 從開始算起的時間，例如 3:07。 */
export const clock = (ms: number) => `${Math.floor(ms / 60_000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, "0")}`;
