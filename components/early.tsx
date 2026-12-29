"use client";
// 網頁程式接手之前就打的字（CONTRACT.md「網頁程式接手之前就打的字」）。慢網路時畫面先出來，人已經可以動手；
// React 接手時會把有內容的多行欄位改回伺服器給的字，其他的雖然還看得到，React 卻不知道，下次重畫就清掉。
// 這個檔載入時先找出已經改過的，之後邊改邊記；接手完再讓 React 照平常的方式收到變更。
// 先打過字的文字欄位，離開那一格時 onChange 會多來一次，內容相同：React 沒有記它上次的內容。onChange 不能靠「來了就是有變」。
import { useLayoutEffect, type ReactNode } from "react";
import { flushSync } from "react-dom";

type Text = HTMLInputElement | HTMLTextAreaElement;
type Field = Text | HTMLSelectElement;
/** 使用者改成什麼：文字與下拉是內容，勾選與單選是有沒有選。 */
const kept = new Map<Field, string | boolean>(), guarded = new Set<Text>();
const isTick = (e: Field): e is HTMLInputElement => e instanceof HTMLInputElement && (e.type === "checkbox" || e.type === "radio");
const isField = (e: unknown): e is Field => (e instanceof HTMLInputElement && !["hidden", "submit", "button", "reset", "image", "file"].includes(e.type)) || e instanceof HTMLTextAreaElement || e instanceof HTMLSelectElement;
/** 這一格原本的 value，不經過任何人加在上面的東西。 */
const own = (e: Text) => Object.getOwnPropertyDescriptor(Object.getPrototypeOf(e), "value")!;
/** 接手完之前，誰都不能用程式改這一格：選字選到一半、游標、復原都不會被打斷。React 也因此不會記它的內容，之後收到事件一定當成有變。
 * 已經被 React 接手的（剛好在這幾毫秒打的）不能擋，由 back 處理。 */
function guard(e: Text) {
  if (guarded.has(e) || Object.hasOwn(e, "value")) return;
  guarded.add(e);
  Object.defineProperty(e, "value", { configurable: true, enumerable: true, get: () => own(e).get!.call(e), set: () => {} });
}
function note(e: Field) {
  kept.set(e, isTick(e) ? e.checked : e.value);
  if (!isTick(e) && !(e instanceof HTMLSelectElement)) guard(e);
}
function changed(e: Field) {
  if (isTick(e)) return e.checked !== e.defaultChecked;
  if (!(e instanceof HTMLSelectElement)) return e.value !== e.defaultValue;
  const all = [...e.options], first = all.findIndex((o) => o.defaultSelected);
  return e.selectedIndex !== (first < 0 ? all.findIndex((o) => !o.disabled) : first);
}
/** 正在用輸入法選字的那一格。 */
let composing: EventTarget | null = null;
const onInput = (e: Event) => {
  composing = (e as InputEvent).isComposing ? e.target : null;
  if (isField(e.target)) note(e.target);
};
const EVENTS = ["input", "change"];

let waiting = typeof document !== "undefined";
if (waiting) {
  // 重新整理、上一頁時，瀏覽器會自己填回舊的內容，那不是使用者現在打的；寫了 autocomplete="off" 的不會被填
  const [nav] = performance.getEntriesByType("navigation") as PerformanceNavigationTiming[], fresh = nav?.type === "navigate";
  for (const e of document.querySelectorAll("input, textarea, select")) if (isField(e) && changed(e) && (fresh || e.autocomplete === "off")) note(e);
  for (const name of EVENTS) document.addEventListener(name, onInput, true);
}

function back(e: Field, was: string | boolean) {
  const tell = () => { for (const name of EVENTS) e.dispatchEvent(new Event(name, { bubbles: true })); };
  if (typeof was === "boolean") {
    // 先當成還沒按，再真的按一下
    if (e instanceof HTMLInputElement && !e.disabled && was !== e.defaultChecked) { e.checked = !was; e.click(); }
  } else if (e instanceof HTMLSelectElement) {
    e.value = was;
    tell();
  } else if (guarded.delete(e)) {
    delete (e as { value?: string }).value; // 不再擋；內容還是使用者打的
    tell();
  } else if (e !== composing) { // 選字選到一半就不動：選好時 React 自己會收到
    // React 已經記了它的內容：讓它記的先變成別的，再放回去，它才看得出有變
    const { selectionStart: from, selectionEnd: to } = e;
    e.value = `${was} `;
    own(e).set!.call(e, was);
    if (from !== null && e === document.activeElement) e.setSelectionRange(from, to);
    tell();
  }
}
function finish() {
  for (const name of EVENTS) document.removeEventListener(name, onInput, true);
  // 單選只有選到的會通知，被換掉的不會：現在沒選到的，就是後來又改選了別的
  for (const e of kept.keys()) if (isTick(e) && e.type === "radio" && !e.checked) kept.delete(e);
  // 一格一格來：同一張表單的好幾格共用一份狀態，一起送出會互相蓋掉。一格出錯不能連累別格，也不能一直擋著
  for (const [e, was] of kept) try { flushSync(() => back(e, was)); } catch (x) { reportError(x); }
  kept.clear();
}

/** 包住整頁：這個檔沒載入好之前，裡面的欄位不會先被接手。 */
export function Early({ children }: { children: ReactNode }) {
  useLayoutEffect(() => {
    if (!waiting) return;
    waiting = false;
    setTimeout(finish); // 在這裡面叫，React 會先把欄位改回去
  }, []);
  return children;
}
