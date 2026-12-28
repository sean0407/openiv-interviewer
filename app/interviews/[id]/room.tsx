"use client";
// 面試中的畫面：逐字稿往下長，控制鈕貼在視窗底部。在 App 裡能收音；一般瀏覽器只能看、改說話者、改用手動。
import Link from "next/link";
import { useRouter } from "next/navigation";
import { memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Form, Tenant } from "../../../components/form.tsx";
import type { Line, Speaker } from "../../../core/contract.ts";
import type { Page } from "../../../core/live.ts";
import { finish, fixSpeaker, manual } from "../actions.ts";
import css from "../interviews.module.css";
import { together, type Lang, type Said } from "../state.ts";
import { clock, PHASE, say, SPEAKER, STATUS, TONE } from "../words.ts";
import { invoke, useInApp, useLive, useMicrophones, useRoom, type Check } from "./bridge.ts";

const NOW: [Speaker, string, string][] = [["candidate", "應徵者", "1"], ["interviewer", "我", "2"], ["unknown", "不確定", "0"]];
const LANGS: [Lang, string][] = [["zh-TW", "中文"], ["en-US", "英文"]];
/** 這些狀況收不了音，要讓人可以改用手動。 */
const STUCK = ["no_consent", "no_interviews_left", "no_permission", "no_device", "no_model", "hearing_failed"];

const One = memo(function One({ line: l, speaker, fix }: { line: Said; speaker: Speaker; fix?: (line: string, to: Speaker) => void }) {
  return (
    <div data-line={l.client_id} className={`${css.line} ${css[speaker]}`}>
      <div className={css.by}>
        {fix ? (
          <select aria-label="這句是誰說的" value={speaker} onChange={(e) => fix(l.client_id, e.target.value as Speaker)}>
            {Object.entries(SPEAKER).map(([v, name]) => <option key={v} value={v}>{name}</option>)}
          </select>
        ) : <strong>{SPEAKER[speaker]}</strong>}
        <span>{clock(l.start_ms)}</span>
        {!l.saved && <span>還沒存</span>}
      </div>
      <p className="long">{l.text}</p>
    </div>
  );
});

/** 有新的字就停在最下面；使用者往上捲就不動，直到他自己回到最下面。 */
function useFollow(on: boolean) {
  const box = useRef<HTMLDivElement>(null), state = useRef({ on, following: true, y: 0 }), [away, setAway] = useState(false);
  const bottom = useCallback(() => {
    const s = state.current;
    if (s.on && s.following) window.scrollTo(0, document.documentElement.scrollHeight);
    s.y = window.scrollY;
  }, []);
  useLayoutEffect(() => { state.current.on = on; bottom(); }, [on, bottom]);
  useEffect(() => {
    const s = state.current;
    const scrolled = () => {
      const y = window.scrollY, end = y + innerHeight >= document.documentElement.scrollHeight - 24;
      // 只有真的往上才算離開：字剛長出來、還沒捲下去的那一刻也不在最下面
      if (end) s.following = true;
      else if (y < s.y) s.following = false;
      s.y = y;
      setAway(!s.following);
    };
    const grown = new ResizeObserver(bottom);
    grown.observe(box.current!);
    window.addEventListener("scroll", scrolled, { passive: true });
    window.addEventListener("resize", bottom);
    return () => { grown.disconnect(); window.removeEventListener("scroll", scrolled); window.removeEventListener("resize", bottom); };
  }, [bottom]);
  return { box, away: on && away, back: () => { state.current.following = true; setAway(false); bottom(); } };
}

const Manual = ({ id }: { id: string }) => <Form action={manual}><input type="hidden" name="interview" value={id} /><button>改用手動記錄</button></Form>;

/** 結束不能復原，所以先問一次。不用 confirm()：App 的視窗裡不會跳出來。live：由 App 結束，會先把還沒存的送完。 */
function End({ id, live }: { id: string; live?: () => void }) {
  const [sure, setSure] = useState(false);
  if (!sure) return <button type="button" onClick={() => setSure(true)}>結束面試</button>;
  const no = <button type="button" onClick={() => setSure(false)}>先不要</button>;
  return (
    <div role="group" aria-label="確認結束" className={css.sure}>
      <p>結束後不能再收音或繼續這一場。確定嗎？</p>
      {live ? <div className={css.buttons}><button type="button" className="main" onClick={() => { setSure(false); live(); }}>確定結束</button>{no}</div>
        : <Form action={finish} className={css.buttons}><input type="hidden" name="interview" value={id} /><button className="main">確定結束</button>{no}</Form>}
    </div>
  );
}

/** children：名字底下的說明。 */
export function Room({ interview: i, name, stored, children }: { interview: Pick<Page, "id" | "status" | "mode" | "mine" | "active" | "transcript">; name: string; stored: Line[]; children: ReactNode }) {
  const { id } = i, inApp = useInApp(), router = useRouter(), tenant = useContext(Tenant);
  useRoom(id);
  const live = useLive(inApp === true), { check, recheck } = useMicrophones(inApp === true && i.mine);
  const [mic, setMic] = useState(""), [picked, setPicked] = useState<Lang | null>(null), [failed, setFailed] = useState<string | null>(null);
  const own = live?.interview === id, phase = live?.phase ?? "idle", running = phase === "starting" || phase === "listening" || phase === "stopping";
  const busy = own && running, over = i.status === "ended" || (own && phase === "ended"), partial = own ? live.partial : "";
  // App 比公司的資料早知道開始了：正在收音，或 App 裡已經有這一場的字。還在準備不算，可能開始失敗
  const begun = own && (phase === "listening" || live.lines.length > 0), status = over ? "ended" : begun ? "live" : i.status;
  const lines = useMemo(() => together(id, stored, live), [id, stored, live]);
  const { box, away, back } = useFollow(own && !over);
  const send = useCallback((name: string, args?: Record<string, unknown>) => {
    setFailed(null);
    return invoke<unknown>(name, args).catch(() => setFailed("App 沒有回應，這次沒有完成。請再試一次。"));
  }, []);

  // 剛改的說話者：等 App 或公司說好之前先照選的顯示
  const [fixes, setFixes] = useState<Record<string, Speaker>>({});
  const inside = useRef(new Set<string>());
  useLayoutEffect(() => { inside.current = new Set(own ? live.lines.map((l) => l.client_id) : []); });
  const fix = useCallback(async (line: string, speaker: Speaker) => {
    setFixes((f) => ({ ...f, [line]: speaker }));
    // App 裡有的句子由 App 改，它知道存了沒；其他的（以前存的，或在一般瀏覽器）直接改公司的
    if (inside.current.has(line)) await send("live_fix", { clientId: line, speaker });
    else {
      const f = new FormData();
      for (const [k, v] of Object.entries({ tenant, interview: id, line, speaker })) f.set(k, v);
      const r = await fixSpeaker(f).catch(() => ({ error: "連線中斷，說話者沒有改到。請再試一次。" }));
      setFailed(r.error ?? null);
    }
    setFixes(({ [line]: _, ...rest }) => rest);
  }, [id, tenant, send]);

  // App 開始或結束了這一場，重新拿公司的狀態
  useEffect(() => { if (own && (phase === "listening" || phase === "ended")) router.refresh(); }, [own, phase, router]);
  // 收音被公司那邊停下來，也重新拿。not_found 不能拿：這一頁會變成找不到，就看不到刪了幾句
  const stopped = own && ["no_consent", "candidate_closed", "interview_ended", "still_open"].includes(live.problem ?? "");
  useEffect(() => { if (stopped) router.refresh(); }, [stopped, router]);
  useEffect(() => {
    if (!busy) return;
    const press = (e: KeyboardEvent) => {
      const to = NOW.find(([, , key]) => key === e.key);
      if (!to || e.repeat || e.isComposing || e.ctrlKey || e.metaKey || e.altKey || (e.target as Element).closest?.("input, select, textarea, [contenteditable]")) return;
      send("live_speaking", { speaker: to[0] });
    };
    window.addEventListener("keydown", press);
    return () => window.removeEventListener("keydown", press);
  }, [busy, send]);

  // App 剛問過還能記錄：這一頁還沒重新拿到狀態之前，不能再說已經結案或沒有同意。拿到了就照公司的，之後結案、撤回、結束都要看得到。
  // i 每次重新拿都是新的物件，所以記下 App 說的時候手上是哪一份
  const still = own && live.problem === "still_open", [before, setBefore] = useState<typeof i | null>(null);
  if (still !== (before !== null)) setBefore(still ? i : null);
  const again = still && (before === null || before === i);
  // 結案時 App 只知道不能再記錄了，會說成沒有同意；這一頁重新拿過狀態，就知道是結案
  const now = over ? "interview_ended" : !i.active ? "candidate_closed" : !i.transcript ? "no_consent" : "still_open";
  const problem = !own ? null : still && !again ? now : live.problem === "no_consent" && !i.active ? "candidate_closed" : live.problem;
  const active = i.active || again, agreed = again || (i.transcript && problem !== "no_consent");
  const canStart = i.mine && active && !over && i.mode !== "manual" && !running;
  const denied = canStart && agreed && check?.access === "denied";
  // 被登出是整台電腦的事，看別場的時候也不能說成過期
  const revoked = live?.revoked ?? live?.problem === "revoked", signedOut = revoked || live?.sending === "signed_out", expired = revoked ? "revoked" : "signed_out";
  const code = problem === "signed_out" ? expired : problem ?? (denied ? "no_permission" : signedOut ? expired : null);
  const said = code ? say(code, live?.dropped) : null;
  const settings = code === "no_permission", signIn = signedOut || code === "signed_out";
  const byHand = canStart && status === "planned" && (!agreed || denied || (problem !== null && STUCK.includes(problem)));
  // App 裡有這一場就由它結束；沒有的話（例如別台電腦開始的）直接跟公司說
  const end = i.mine && !over && (own || status === "live") && <End id={id} live={own && i.mode !== "manual" ? () => send("live_end") : undefined} />;
  const waiting = live && (own || !running) && live.waiting > 0 && (
    own && !active ? `已經結案，還沒存的 ${live.waiting} 句不會再存，${signedOut ? "重新登入、確認過之後" : "連上網路後"}就會從這台電腦刪掉。`
      : live.sending === "offline" ? `連不上公司網站，${live.waiting} 句還沒存。連上後會自動補送，先不要關掉 App。`
      : signedOut ? `${live.waiting} 句還沒存。` : busy ? `${live.waiting} 句等著存` : `${live.waiting} 句正在存，先不要關掉 App。`);

  return (
    <div ref={box} className={css.talk}>
      <div>
        <div className="head"><h1>{name}</h1><span className={`chip ${TONE[status]}`}>{STATUS[status]}</span></div>
        {children}
      </div>
      <section className="card">
        <h2>逐字稿</h2>
        {!lines.length && !partial && <p>{i.mode === "manual" && status !== "planned" ? "這一場用手動記錄，沒有逐字稿。" : over ? "這一場沒有逐字稿。" : "開始收音後，說的話會出現在這裡。"}</p>}
        <div role="log" aria-label="逐字稿" className={css.log}>
          {lines.map((l) => <One key={l.client_id} line={l} speaker={fixes[l.client_id] ?? l.speaker} fix={i.mine && active && agreed ? fix : undefined} />)}
          {/* 一直在變的字不要讓螢幕閱讀器每次都唸 */}
          {partial && <p aria-live="off" className={`long ${css.partial}`}>{partial}</p>}
        </div>
      </section>
      <div className={css.panel}>
        {away && <button type="button" className={css.latest} onClick={back}>跳到最新的字</button>}
        {(said || failed) && (
          <div role="alert" className={`note bad ${css.alert}`}>
            {said && <p><strong>{said.what}</strong>{said.next}</p>}
            {failed && <p>{failed}</p>}
          </div>
        )}
        {(settings || signIn) && <div className={css.buttons}>
          {signIn && <button type="button" onClick={() => send("desk_sign_in")}>重新登入</button>}
          {settings && <button type="button" onClick={() => send("desk_settings")}>打開系統設定</button>}
          {denied && <button type="button" onClick={recheck}>我改好了</button>}
        </div>}
        {controls()}
      </div>
    </div>
  );

  function controls() {
    // 只要 App 正在收這一場就要停得了，不管公司那邊是什麼狀態
    if (busy) return <>
      <p className={css.now}><strong className={phase === "listening" ? css.on : undefined}>{PHASE[phase as keyof typeof PHASE]}</strong>{live.downloading && <span>第一次要下載語音資料，請稍等。</span>}{waiting && <span>{waiting}</span>}{live.unkept && <span>這台電腦存不了字，請保持連線。</span>}</p>
      <div role="group" aria-label="現在誰在說話" className={css.who}>
        {NOW.map(([who, name, key]) => <button key={who} type="button" aria-pressed={live.speaking === who} onClick={() => send("live_speaking", { speaker: who })}>{name}<kbd aria-hidden="true">{key}</kbd></button>)}
      </div>
      <div className={css.buttons}>
        <button type="button" className="main" disabled={phase === "stopping"} onClick={() => send("live_stop")}>停止收音</button>
        <select aria-label="語言" value={live.lang} onChange={(e) => send("live_lang", { lang: e.target.value })}>{LANGS.map(([v, name]) => <option key={v} value={v}>{name}</option>)}</select>
        {end}
      </div>
    </>;
    if (!i.mine) return <p>你沒有被指派這一場，只能看。要收音或改說話者，負責人要先在應徵者頁指派給你。</p>;
    if (over) return <p>這場面試已經結束。{waiting}</p>;
    if (i.mode === "manual" && status === "live") return <><p>這一場用手動記錄，不收音、不扣場數。</p><div className={css.buttons}>{end}</div></>;
    if (!active) return <><p>這位應徵者已經結案或停用，不能再開始面試。</p>{waiting && <p>{waiting}</p>}<div className={css.buttons}>{end}</div></>;
    if (inApp === null) return null;
    if (!inApp) return <>
      <p>{status === "live" ? "這一場正在用 OpenSaid App 收音。要停止或繼續，請到那台電腦的 App 操作；還沒存的句子要在那裡送完，才不會漏掉。"
        : "收音要用電腦上的 OpenSaid App：打開 App、登入，再選這一場。沒有 App 也可以改用手動記錄，不扣場數，但這一場之後就不能再收音。"}</p>
      <div className={css.buttons}>{status === "planned" && <Manual id={id} />}{end}</div>
    </>;
    const lang = picked ?? live?.lang ?? "zh-TW", ready = agreed && !running && check?.access === "granted";
    return <>
      {waiting && <p>{waiting}</p>}
      {running ? <p>App 正在收另一場面試。<Link href={`/interviews/${live!.interview}`}>回到那一場</Link>，停止之後才能開始這一場。</p>
        : !agreed ? <p>{problem !== "no_consent" && "應徵者還沒有同意逐字稿，所以不能收音。請應徵者先用他的連結同意，再重新整理這一頁。"}{status === "planned" && "也可以改用手動記錄，不扣場數，但這一場之後就不能再收音。"}</p>
        : !check || !live ? <p role="status">正在檢查麥克風…</p>
        : check.access === "not_asked" ? <p>收音之前，要先允許 OpenSaid 使用麥克風。按下面的按鈕後，電腦會再問你一次。聲音只用來轉成文字，不會存成檔案。</p> : null}
      {ready && live && <div className={css.setup}>
        <label>麥克風<select value={check.microphones.some((m) => m.id === mic) ? mic : ""} onChange={(e) => setMic(e.target.value)}>
          <option value="">{usual(check)}</option>{check.microphones.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
        </select></label>
        <label>語言<select value={lang} onChange={(e) => setPicked(e.target.value as Lang)}>{LANGS.map(([v, name]) => <option key={v} value={v}>{name}</option>)}</select></label>
      </div>}
      <div className={css.buttons}>
        {ready && live && <button type="button" className="main" onClick={() => send("live_start", { interview: id, mic: check.microphones.some((m) => m.id === mic) ? mic : null, lang })}>開始收音</button>}
        {agreed && !running && check?.access === "not_asked" && <button type="button" className="main" onClick={() => send("live_ask").then(recheck)}>允許使用麥克風</button>}
        {byHand && <Manual id={id} />}
        {end}
      </div>
    </>;
  }
}
/** 沒有自己選就跟著電腦的設定。 */
const usual = ({ microphones }: Check) => { const m = microphones.find((x) => x.is_default); return m ? `跟著電腦的設定（${m.name}）` : "跟著電腦的設定"; };
