// 面試畫面的純資料部分：套用桌面 App 的通知、和公司存的句子合在一起、每一種狀況都有話說。
import assert from "node:assert/strict";
import { test } from "node:test";
import { MESSAGES } from "../core/errors.ts";

type Line = { client_id: string; speaker: "candidate" | "interviewer" | "unknown"; text: string; start_ms: number; end_ms: number };
type Live = { seq: number; interview: string | null; phase: string; problem: string | null; dropped: number; sending: string; waiting: number; downloading: boolean; speaking: string; lang: string; partial: string; lines: (Line & { saved: boolean })[]; gone: string[] };
const load = (path: string) => import(path) as Promise<any>;
const state = () => load("../app/interviews/state.ts") as Promise<{ apply: (now: Live, change: Live) => Live | null; together: (interview: string, stored: Line[], live: Live | null) => (Line & { saved: boolean })[] }>;
const words = () => load("../app/interviews/words.ts") as Promise<{ say: (code: string, dropped?: number) => { what: string; next: string } }>;

const line = (id: string, start_ms: number, more: Partial<Line & { saved: boolean }> = {}) => ({ client_id: id, speaker: "unknown" as const, text: `句 ${id}`, start_ms, end_ms: start_ms + 500, saved: false, ...more });
const live = (more: Partial<Live> = {}): Live => ({ seq: 3, interview: "a", phase: "listening", problem: null, dropped: 0, sending: "ok", waiting: 0, downloading: false, speaking: "unknown", lang: "zh-TW", partial: "", lines: [], gone: [], ...more });
const ids = (l: { client_id: string }[]) => l.map((x) => x.client_id).join("");

test("套用通知：新增、更新、作廢；不改到原本的物件", async () => {
  const { apply } = await state();
  const was = live({ lines: [line("1", 0), line("2", 1000)] }), copy = structuredClone(was);
  const now = apply(was, live({ seq: 4, partial: "說到", lines: [line("2", 1000, { saved: true, speaker: "candidate" }), line("3", 2000)], gone: ["1"] }))!;
  assert.equal(ids(now.lines), "23");
  assert.deepEqual([now.seq, now.partial, now.lines[0]!.saved, now.lines[0]!.speaker], [4, "說到", true, "candidate"]);
  assert.deepEqual(was, copy);
});
test("漏掉一則通知就回 null，由畫面重新要完整狀態；舊的通知不理", async () => {
  const { apply } = await state(), was = live({ lines: [line("1", 0)] });
  assert.equal(apply(was, live({ seq: 5 })), null);
  for (const seq of [3, 2, 0]) assert.deepEqual(apply(was, live({ seq, partial: "舊的" })), was);
});
test("換了一場，上一場的句子不能留在畫面上", async () => {
  const { apply } = await state();
  assert.equal(ids(apply(live({ lines: [line("1", 0)] }), live({ seq: 4, interview: "b", lines: [line("9", 0)] }))!.lines), "9");
});
test("公司存的加上 App 裡的：同一句只出現一次、照時間排；別場的不混進來", async () => {
  const { together } = await state();
  const stored: Line[] = [line("1", 0), line("3", 2000)].map(({ saved: _, ...l }) => l);
  const l = live({ lines: [line("3", 2000, { speaker: "candidate", saved: true }), line("4", 3000), line("2", 1000)] });
  const all = together("a", stored, l);
  assert.equal(ids(all), "1234");
  assert.deepEqual(all.map((x) => x.saved), [true, false, true, false]);
  assert.equal(all[2]!.speaker, "candidate", "App 裡剛改的說話者比較新");
  assert.equal(ids(together("b", stored, l)), "13");
  assert.equal(ids(together("a", stored, null)), "13");
  // 開頭時間相同時順序固定
  assert.equal(ids(together("a", [], live({ lines: [line("y", 5), line("x", 5)] }))), ids(together("a", [], live({ lines: [line("x", 5), line("y", 5)] }))));
});
/** 桌面 App 會說的每一種狀況，見 CONTRACT.md。 */
const CODES = ["no_permission", "no_device", "no_model", "hearing_failed", "missed", "slept", "lang_failed", "no_consent", "offline", "signed_out", "no_interviews_left", "interview_ended", "not_live", "candidate_closed", "already_started", "not_found", "other_device", "taken_over", "still_open", "revoked", "permission_unknown"];
test("每一種狀況都說發生什麼、接下來怎麼做；不露出代碼", async () => {
  const { say } = await words(), seen = new Set<string>();
  for (const code of [...CODES, "something_new"]) {
    const { what, next } = say(code);
    for (const s of [what, next]) {
      assert.ok(s.length >= 6 && /[一-鿿]/.test(s), `${code}：「${s}」`);
      assert.doesNotMatch(s, /[a-z]+_[a-z]+|undefined|null/, code);
    }
    seen.add(what);
  }
  assert.equal(seen.size, CODES.length + 1, "不同的狀況要說得出差別");
  assert.match(say("no_permission").next, /系統設定|允許/);
  assert.match(say("no_device").next, /麥克風/);
  // 還不知道，不是沒有權限
  const late = say("permission_unknown");
  assert.match(late.next, /等幾秒.*「開始收音」/);
  assert.doesNotMatch(late.what + late.next, /拒絕|沒有[^。]*權限|不允許/);
  assert.match(say("slept").next, /繼續|開始收音/);
  assert.match(say("no_interviews_left").next, /手動/);
  assert.match(say("signed_out").next, /登入/);
  // 刪掉了幾句要老實說
  assert.match(say("no_consent", 3).what, /3 句/);
  assert.doesNotMatch(say("no_consent", 0).what, /0 句/);
  const taken = say("other_device");
  assert.match(taken.what, /另一台電腦/);
  assert.match(taken.next, /停止收音.*2 分鐘/);
  const over = say("taken_over");
  assert.match(over.what, /另一台電腦接手過這場面試/);
  assert.match(over.next, /要繼續請再按「開始收音」/);
  assert.match(over.next, /已經有的字.*存/, "斷線前說的不會丟");
  assert.doesNotMatch(over.what + over.next, /2 分鐘/, "現在沒有人在收，不用等");
  assert.match(say("not_found", 4).what, /這一場的資料已經不在了，這台電腦上沒送出的 4 句也刪了/);
  assert.doesNotMatch(say("not_found", 0).what, /0 句|刪了/);
  assert.notEqual(say("signed_out").what, MESSAGES.signed_out, "句子都還在 App 裡，不能叫人先複製");
});
test("線上會議：其中一路的狀況分得出是誰的、都說怎麼辦；沒看過的代碼也說得出話", async () => {
  const { saySide, say } = (await words()) as unknown as { saySide: (side: string, code: string) => string | null; say: (code: string) => { what: string; next: string } };
  for (const side of ["candidate", "interviewer"]) {
    assert.equal(saySide(side, "ok"), null);
    const all = ["quiet", "no_permission", "no_device"].map((c) => saySide(side, c)!);
    assert.equal(new Set(all).size, 3);
    for (const s of [...all, ...["no_model", "hearing_failed", "constructor", "沒看過"].map((c) => saySide(side, c)!)]) {
      assert.match(s, side === "candidate" ? /應徵者|電腦的聲音/ : /你/);
      // 電腦的聲音斷了，喇叭放出來的會從麥克風進來
      if (side === "candidate" && s !== all[0]) assert.match(s, /電腦的聲音斷了，之後的話分不出是誰說的/);
      assert.match(s, /請/);
      assert.doesNotMatch(s, /[a-z]+_[a-z]+/);
    }
  }
  const sound = say("no_sound_permission"), mic = say("no_permission");
  assert.match(sound.what, /電腦/);
  assert.match(sound.next, /只收聲音/, "系統會說成螢幕錄製，要先說清楚");
  assert.match(sound.next, /面對面/);
  assert.notEqual(sound.what, mic.what);
  assert.notEqual(say("no_sound_device").what, say("no_device").what);
  // 線上會議另外的同意：說法要中性，不能讓人看出是本人不同意或撤回；也要說還能怎麼做
  const none = say("no_call_consent");
  assert.match(none.next, /面對面/);
  assert.match(none.next, /筆記|手動/);
  assert.match(none.what + none.next, /不影響應徵/);
  assert.doesNotMatch(none.what + none.next, /拒絕|不同意|沒有同意|撤回/);
  assert.match((say as (code: string, n: number) => { what: string })("no_call_consent", 3).what, /3 句/);
  const lost = say("consent_unknown");
  assert.match(lost.what, /2 分鐘/);
  assert.match(lost.next, /留在這台電腦/);
  assert.match(lost.next, /面對面/);
});
test("線上會議的狀態照樣套用：正在說的整份換掉；舊版 App 沒有這些欄位也不會壞", async () => {
  const { apply } = await state(), was = { ...live(), way: "call", partials: [{ speaker: "candidate", text: "說到" }], sides: { candidate: "ok", interviewer: "ok" } } as Live;
  const now = apply(was, { ...was, seq: 4, partials: [], sides: null } as Live) as unknown as { partials: unknown[]; sides: unknown };
  assert.deepEqual([now.partials, now.sides], [[], null]);
  assert.equal((apply(live(), live({ seq: 4 })) as unknown as { way?: string }).way, undefined);
});
