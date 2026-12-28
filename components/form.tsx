"use client";
import { createContext, useContext, useEffect, useId, useRef, useState, useTransition, type FormEvent, type MouseEvent, type ReactNode } from "react";
import type { Result } from "../core/act.ts";

export const Tenant = createContext("");
export const TenantProvider = ({ id, children }: { id: string; children: ReactNode }) => <Tenant value={id}>{children}</Tenant>;

/** 使用者看得到的每一格現在的內容。hidden 的不算：重新整理時會自己換掉。 */
const typed = (form: HTMLFormElement) => JSON.stringify([...form.elements].map((e) => e as HTMLInputElement).filter((e) => e.type !== "hidden").map((e) => [e.value, e.checked]));

/** 每次送出都帶上這個畫面是替哪家公司開的。送出後保留使用者打的字（React 內建的表單動作會清掉），並顯示結果。
 * 還在送的時候又按送出：不送、也不排隊（有些事不能反悔），說明要等一下；在按鈕自己的「確定嗎？」之前就擋下。
 * className 有 clears 的，成功後清空；等待時又改過任何一格就整張留著。 */
export function Form({ action, children, className, label }: { action: (f: FormData) => Promise<Result>; children: ReactNode; className?: string; label?: string }) {
  const [busy, go] = useTransition();
  const [result, setResult] = useState<Result>({}), [early, setEarly] = useState(false);
  const tenant = useContext(Tenant), id = useId();
  const [pressed, setPressed] = useState(false), unsent = useRef<HTMLParagraphElement>(null);
  // 太早按過的那張表單：把 #id 從網址拿掉，重新整理、書籤、複製網址才不會又說沒有送出。:target 不受影響，這一次的說明還看得到。
  // 等一下才改：Next 要先接手 history，不然它之後會把 #id 寫回來。
  useEffect(() => {
    if (location.hash !== `#${id}`) return;
    const soon = setTimeout(() => {
      history.replaceState(null, "", location.pathname + location.search);
      // 讓螢幕閱讀器唸得到，但不搶走正在打字的焦點
      if (document.activeElement === document.body) unsent.current?.focus({ preventScroll: true });
    });
    return () => clearTimeout(soon);
  }, [id]);
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (busy) return setEarly(true);
    setEarly(false);
    setPressed(true);
    const form = e.currentTarget, data = new FormData(form, (e.nativeEvent as SubmitEvent).submitter);
    data.set("tenant", tenant);
    const sent = typed(form);
    go(async () => {
      const r: Result | undefined = await action(data).catch((x): Result => {
        if (String((x as { digest?: string })?.digest).startsWith("NEXT_")) throw x;
        return { error: "連線中斷，還沒有儲存，請再試一次。" };
      });
      setResult(r ?? {});
      if (r?.ok && className?.includes("clears") && typed(form) === sent) form.reset();
    });
  };
  const tooEarly = (e: MouseEvent<HTMLFormElement>) => {
    const b = (e.target as Element).closest("button");
    if (!busy || b?.type !== "submit") return;
    e.preventDefault();
    e.stopPropagation();
    setEarly(true);
  };
  // 網頁程式還沒載入就按送出，瀏覽器會自己送：一定要用 post，不然填的內容會進網址與紀錄。伺服器不會處理這種送出，只會重新給這一頁。
  // 不要加 encType：multipart 會被 Next 當成伺服器動作，變成錯誤頁；上傳檔案也不需要，載入後是用 FormData 送的。
  // 網址後面的 #id 讓這張表單顯示「沒有送出」，不用等程式載入。id 是照位置編的：清單裡的表單，剛好這時多一列或少一列，說明會出現在隔壁那張。
  return (
    <form id={id} method="post" action={`#${id}`} onSubmit={submit} onClickCapture={tooEarly} className={className} aria-label={label} aria-busy={busy}>
      <style href="unsent" precedence="default">{".unsent { display: none; } form:target > .unsent { display: block; }"}</style>
      {!pressed && <p ref={unsent} role="alert" tabIndex={-1} className="note full bad unsent">剛才沒有送出，因為網頁還沒載入完。請再試一次。</p>}
      {children}
      {busy && early && <p role="status" className="note full">上一次還在儲存，請等一下再按。</p>}
      {(result.error || result.ok) && <p role={result.error ? "alert" : "status"} className={`note full ${result.error ? "bad" : "ok"}`}>{result.error ?? result.ok}</p>}
    </form>
  );
}

export function Theme() {
  return (
    <button type="button" className="quiet" onClick={() => {
      const d = document.documentElement;
      const dark = d.dataset.theme ? d.dataset.theme === "dark" : matchMedia("(prefers-color-scheme: dark)").matches;
      const next = dark ? "light" : "dark";
      d.dataset.theme = next;
      document.cookie = `theme=${next}; path=/; max-age=31536000; samesite=lax`;
    }}>深淺色</button>
  );
}
