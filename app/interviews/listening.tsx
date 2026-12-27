"use client";
// 桌面 App 收音時，每一頁最上面都有的「正在收音」與「停止收音」。正在收的那一場自己有控制面板，不重複。
import { useState } from "react";
import { invoke, useInApp, useLive, useOpenRoom } from "./[id]/bridge.ts";
import css from "./listening.module.css";
import { PHASE } from "./words.ts";

export function Listening() {
  const live = useLive(useInApp() === true), room = useOpenRoom(), [failed, setFailed] = useState(false);
  const phase = live?.phase;
  if (!live || live.interview === room || (phase !== "starting" && phase !== "listening" && phase !== "stopping")) return null;
  const stop = () => { setFailed(false); invoke("live_stop").catch(() => setFailed(true)); };
  return (
    <section aria-label="收音" className={css.bar}>
      <div>
        <p role="status" className={phase === "listening" ? css.on : undefined}>{PHASE[phase]}</p>
        <button type="button" className="main" disabled={phase === "stopping"} onClick={stop}>停止收音</button>
      </div>
      {failed && <p role="alert">沒有停下來。請再按一次，或用電腦選單列的「收音」→「停止收音」。</p>}
    </section>
  );
}
