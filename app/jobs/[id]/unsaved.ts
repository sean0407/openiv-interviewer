"use client";
import { useEffect } from "react";
import { sure } from "../../../components/sure.ts";

// 同一頁有兩塊各自儲存的內容（職缺、評分標準），所以放在一起算：兩塊都沒存也只問一次。
// 攔得住：站內連結、切換公司、登出（App 的也是）、重新整理、關分頁。攔不住：瀏覽器的上一頁與下一頁，那是網站內部換頁，瀏覽器不讓網頁擋。
const unsaved = new Set<symbol>();
let agreed = false;
/** App 的登出連結。不是站內網址，但 App 攔下來之後這一頁就沒了，beforeunload 在那裡也跳不出來 */
const SIGN_OUT = "tauri://localhost/sign-out";

const close = (e: BeforeUnloadEvent) => { if (!agreed) e.preventDefault(); };
function click(e: MouseEvent) {
  const to = (e.target as Element).closest?.<HTMLElement>("a[href], header form button");
  if (!to || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  if (to instanceof HTMLAnchorElement) {
    // 開新分頁、下載、同一頁的錨點都不會離開；外站由 beforeunload 問
    if ((to.target && to.target !== "_self") || to.hasAttribute("download") || (to.origin !== location.origin && to.href !== SIGN_OUT)) return;
    if (to.pathname === location.pathname && to.search === location.search && to.hash) return;
  }
  if (sure("還有內容沒儲存，離開就會不見。確定要離開嗎？", to)) {
    // 已經問過了，接下來如果是整頁換掉，不要再問一次
    agreed = true;
    setTimeout(() => { agreed = false; }, 1000);
  } else {
    e.preventDefault();
    e.stopImmediatePropagation();
  }
}

/** dirty 時離開這一頁會先問。 */
export function useUnsaved(dirty: boolean) {
  useEffect(() => {
    if (!dirty) return;
    const me = Symbol();
    if (!unsaved.size) {
      addEventListener("beforeunload", close);
      document.addEventListener("click", click, true); // 要比 next/link 早收到
    }
    unsaved.add(me);
    return () => {
      unsaved.delete(me);
      if (unsaved.size) return;
      removeEventListener("beforeunload", close);
      document.removeEventListener("click", click, true);
    };
  }, [dirty]);
}
