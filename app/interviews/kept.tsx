"use client";
// 「這台電腦」：別的帳號留下的字、存不了、快到期、到期刪掉的。平常一行字加一行按鈕，隨頁面捲走，不蓋住逐字稿與停止鈕；沒有事就沒有這一塊。
import { useState } from "react";
import { invoke, useInApp, useLive } from "./[id]/bridge.ts";
import css from "./interviews.module.css";
import { onThisComputer } from "./words.ts";

export function Kept() {
  const live = useLive(useInApp() === true), [all, setAll] = useState(false), [sure, setSure] = useState(false), [failed, setFailed] = useState(false);
  if (!live) return null;
  const { others, notes, discard } = onThisComputer(live), says = [...others, ...notes], rest = says.length - 1;
  // 問到一半，別的帳號的已經處理掉了：下次有新的要從頭問
  if (sure && !others.length) setSure(false);
  if (!says.length) return null;
  const send = (name: string) => { setSure(false); setFailed(false); invoke(name).catch(() => setFailed(true)); };
  return (
    <section aria-label="這台電腦" className={css.kept}>
      {failed && <p role="alert">App 沒有回應，這次沒有完成。請再試一次。</p>}
      {/* 刪掉救不回來，所以再問一次；不用 confirm()，App 的視窗裡不會跳出來 */}
      {sure ? <>
        <p role="alert">{discard}</p>
        <div className={css.buttons}><button type="button" onClick={() => send("desk_discard")}>確定捨棄</button><button type="button" onClick={() => setSure(false)}>取消</button></div>
      </> : <>
        {/* 收起來的只是看不到，螢幕閱讀器照樣唸 */}
        <ul>{says.map((s, i) => <li key={s} className={i > 0 && !all ? css.spoken : undefined}>{s}</li>)}</ul>
        <div className={css.buttons}>
          {others.length > 0 && <><button type="button" onClick={() => send("desk_sign_in")}>請原本的人登入</button><button type="button" onClick={() => setSure(true)}>捨棄</button></>}
          {rest > 0 && <button type="button" aria-expanded={all} onClick={() => setAll(!all)}>{all ? "收起來" : `還有 ${rest} 件`}</button>}
        </div>
      </>}
    </section>
  );
}
