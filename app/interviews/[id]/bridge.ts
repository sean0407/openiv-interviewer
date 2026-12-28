"use client";
// 和桌面 App 的外殼說話。指令見 CONTRACT.md「網頁叫得動的指令」；沒有 __TAURI__ 就是一般瀏覽器。
import { useEffect, useLayoutEffect, useState, useSyncExternalStore } from "react";
import { apply, type Live, type Way } from "../state.ts";

type Tauri = {
  core: { invoke: <T>(name: string, args?: Record<string, unknown>) => Promise<T> };
  event: { listen: <T>(name: string, f: (e: { payload: T }) => void) => Promise<() => void> };
};
type Access = "granted" | "denied" | "not_asked";
/** sound：能不能收電腦播放的聲音；舊版 App 沒有這一項，也就不能收線上會議。 */
export type Check = { access: Access; sound?: Access; microphones: { id: string; name: string; is_default: boolean }[] };
const tauri = () => (window as unknown as { __TAURI__?: Tauri }).__TAURI__;
export const invoke = <T,>(name: string, args: Record<string, unknown> = {}) => tauri()!.core.invoke<T>(name, args);

const WAY = "opensaid.way";
/** 上次選的收音方式。瀏覽器不給存也照常用，只是下次要再選。 */
export const lastWay = (): Way => { try { return localStorage.getItem(WAY) === "call" ? "call" : "room"; } catch { return "room"; } };
export const keepWay = (way: Way) => { try { localStorage.setItem(WAY, way); } catch { /* 存不了就算了 */ } };

/** null：還不知道（伺服器先畫的那一次）。 */
export const useInApp = () => useSyncExternalStore<boolean | null>(() => () => {}, () => !!tauri(), () => null);

// 現在開著哪一場的面試頁
let room: string | null = null;
const told = new Set<() => void>(), enter = (id: string | null) => { room = id; for (const f of told) f(); };
/** 面試頁叫：App 正在收這一場時，控制面板裡有「停止收音」，最上面那一條（listening.tsx）不用再放。 */
export const useRoom = (id: string) => useLayoutEffect(() => { enter(id); return () => enter(null); }, [id]);
export const useOpenRoom = () => useSyncExternalStore((f) => { told.add(f); return () => { told.delete(f); }; }, () => room, () => null);

/** App 的狀態。先聽通知再要完整的；漏了一則就重新要。 */
export function useLive(on: boolean): Live | null {
  const [live, set] = useState<Live | null>(null);
  useEffect(() => {
    if (!on) return;
    let here = true, asking = false, now: Live | null = null, seen = 0;
    const show = (next: Live) => { if (here && next !== now) { now = next; set(next); } };
    const ask = async () => {
      if (asking) return;
      asking = true;
      try {
        // 等回覆的時候又來了更新的通知，就再要一次
        do {
          const all = await invoke<Live>("live_state");
          if (!now || all.seq > now.seq) show(all);
          if (all.seq >= seen) break;
          await new Promise((r) => setTimeout(r, 50));
        } while (here);
      } catch {
        if (here) setTimeout(ask, 1000);
      } finally {
        asking = false;
      }
    };
    const heard = tauri()!.event.listen<Live>("live", ({ payload }) => {
      seen = Math.max(seen, payload.seq);
      const next = now && apply(now, payload);
      if (next) show(next);
      else ask();
    });
    heard.then(ask, ask);
    return () => { here = false; heard.then((stop) => stop(), () => {}); };
  }, [on]);
  return live;
}

/** 麥克風權限與清單；回到視窗時再看一次（可能剛在系統設定改過，或剛接上麥克風）。不會跳出系統視窗。 */
export function useMicrophones(on: boolean) {
  const [check, set] = useState<Check | null>(null), [again, setAgain] = useState(0);
  useEffect(() => {
    if (!on) return;
    let here = true;
    const look = () => { invoke<Check>("live_check").then((c) => { if (here) set(c); }, () => {}); };
    look();
    window.addEventListener("focus", look);
    return () => { here = false; window.removeEventListener("focus", look); };
  }, [on, again]);
  return { check, recheck: () => setAgain((n) => n + 1) };
}
