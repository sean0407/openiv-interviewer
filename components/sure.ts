// 「確定嗎？」一律走這裡。瀏覽器用 confirm()；桌面 App 的視窗不會跳出 confirm()，一律當成「取消」，按了什麼都不會發生，所以在頁面裡自己問。
let passed = false;

/** 問一次，等答案。 */
export function asked(text: string): Promise<boolean> {
  if (!("__TAURI__" in window)) return Promise.resolve(confirm(text));
  return new Promise((done) => {
    const box = document.createElement("dialog"), says = document.createElement("p"), row = document.createElement("div");
    const button = (name: string, yes: boolean) => Object.assign(document.createElement("button"), { type: "button", textContent: name, className: yes ? "main" : "", onclick: () => box.close(yes ? "yes" : "") });
    says.textContent = text;
    says.id = "sure-says";
    row.append(button("確定", true), button("先不要", false));
    box.append(says, row);
    box.className = "sure";
    box.setAttribute("aria-labelledby", says.id);
    // 按 Esc 關掉就是先不要
    box.onclose = () => { box.remove(); done(box.returnValue === "yes"); };
    document.body.append(box);
    box.showModal();
    (row.lastChild as HTMLButtonElement).focus();
  });
}
/** 放在按下按鈕或連結的處理裡：回 false 就先不要往下做。App 裡要等人回答，確定了會替他把 on 再按一次，那次回 true。 */
export function sure(text: string, on: HTMLElement): boolean {
  if (passed) return true;
  if (!("__TAURI__" in window)) return confirm(text);
  void asked(text).then((yes) => {
    if (!yes || !on.isConnected) return;
    passed = true;
    try { on.click(); } finally { passed = false; }
  });
  return false;
}
