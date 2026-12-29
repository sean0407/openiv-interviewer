"use client";
// 桌面 App 收音時，每一頁最上面都有的「正在收音」與「停止收音」。正在收的那一場自己有控制面板，不重複。
// 停好了、但字在等同意說明與條款時，同一個位置說還有幾句在等；這一句面試頁也有，由這裡說，那一頁自己不再說。
import { useState } from "react";
import { invoke, useInApp, useLive, useOpenRoom } from "./[id]/bridge.ts";
import css from "./listening.module.css";
import { PHASE, queued } from "./words.ts";

export function Listening() {
  const live = useLive(useInApp() === true), room = useOpenRoom(), [failed, setFailed] = useState(false);
  const phase = live?.phase;
  if (!live) return null;
  if (phase !== "starting" && phase !== "listening" && phase !== "stopping") {
    const waits = queued(live);
    return waits && <section aria-label="還沒送的字" className={css.bar}><p role="status">{waits}</p></section>;
  }
  if (live.interview === room) return null;
  const stop = () => { setFailed(false); invoke("live_stop").catch(() => setFailed(true)); };
  return (
    <section aria-label="收音" className={css.bar}>
      <div>
        <p role="status" className={phase === "listening" ? css.on : undefined}>{PHASE[phase]}</p>
        <button type="button" className="stop" disabled={phase === "stopping"} onClick={stop}>停止收音</button>
      </div>
      {failed && <p role="alert">沒有停下來。請再按一次，或用電腦選單列的「收音」→「停止收音」。</p>}
    </section>
  );
}
