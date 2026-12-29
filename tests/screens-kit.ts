// tests/pages/screens-*.ts 共用：照人看得到的樣子量顏色、圖示和焦點。放在 tests/ 是因為 tests/pages/ 底下的每個檔案都會被當成測試執行。
// 顏色都問瀏覽器算好的（light-dark、color-mix 已經解開），再把透明度和後面的底色疊上去；不看 class，也不看網頁怎麼組成。
import assert from "node:assert/strict";
import type { Locator, Page } from "playwright";

export type RGB = [number, number, number];
/** text、back：字和它後面的底色，疊完之後真的看到的顏色。ratio：對比；字在閃的話取最淡的那一刻。 */
export type Paint = { text: RGB; back: RGB; ratio: number; size: number; weight: number };

const light = (c: RGB) => { const [r, g, b] = c.map((v) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4)) as RGB; return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
export const contrast = (a: RGB, b: RGB) => { const [x, y] = [light(a), light(b)].sort((m, n) => n - m) as [number, number]; return (x + 0.05) / (y + 0.05); };
export const apart = (a: RGB, b: RGB) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
export const rgb = (c: RGB) => `rgb(${c.map(Math.round).join(", ")})`;

/** pseudo：字寫在 ::before 或 ::after 裡的時候。 */
export async function paint(at: Locator, pseudo: string | null = null): Promise<Paint> {
  const { shots, size, weight } = await at.evaluate(async (el, pseudo) => {
    const ctx = Object.assign(document.createElement("canvas"), { width: 1, height: 1 }).getContext("2d", { willReadFrequently: true })!;
    // 同一個顏色畫在黑底和白底上，差多少就是多透明。回傳的顏色已經乘上不透明度
    const read = (color: string) => {
      const on = (base: string) => { ctx.fillStyle = base; ctx.fillRect(0, 0, 1, 1); ctx.fillStyle = color; ctx.fillRect(0, 0, 1, 1); return [...ctx.getImageData(0, 0, 1, 1).data]; };
      const black = on("#000"), white = on("#fff");
      return [black[0]!, black[1]!, black[2]!, 1 - (white[0]! - black[0]!) / 255];
    };
    const over = (top: number[], under: number[]) => top.map((v, i) => v + under[i]! * (1 - top[3]!));
    const seen = () => {
      let text = [0, 0, 0, 0], back = [0, 0, 0, 0];
      const layer = (s: CSSStyleDeclaration) => {
        const fill = read(s.backgroundColor), o = Number(s.opacity);
        [text, back] = [text, back].map((c) => over(c, fill).map((v) => v * o)) as [number[], number[]];
      };
      const own = getComputedStyle(el, pseudo);
      text = read(own.color);
      if (pseudo) layer(own);
      for (let e: Element | null = el; e; e = e.parentElement) layer(getComputedStyle(e));
      return { text: over(text, [255, 255, 255, 1]).slice(0, 3), back: over(back, [255, 255, 255, 1]).slice(0, 3) };
    };
    // 換顏色的過程走完再量；一直重複的（例如閃爍）整輪都量
    const moving = document.getAnimations(), forever = moving.filter((a) => a.effect?.getComputedTiming().endTime === Infinity);
    await Promise.all(moving.filter((a) => !forever.includes(a) && a.playState === "running").map((a) => a.finished.catch(() => {})));
    const shots = [seen()];
    for (let i = 0; forever.length && i < 12; i++) {
      for (const a of forever) { const { delay = 0, duration } = a.effect!.getComputedTiming(); a.currentTime = delay + (Number(duration) * i) / 12; }
      shots.push(seen());
    }
    const s = getComputedStyle(el, pseudo);
    return { shots, size: parseFloat(s.fontSize), weight: Number(s.fontWeight) };
  }, pseudo);
  const all = (shots as { text: RGB; back: RGB }[]).map((s) => ({ ...s, ratio: contrast(s.text, s.back) }));
  return { ...all.reduce((a, b) => (b.ratio < a.ratio ? b : a)), size, weight };
}
/** 字和底色至少 4.5:1。 */
export function readable(p: Paint, what: string) {
  assert.ok(p.ratio >= 4.5, `${what}：字 ${rgb(p.text)} 和底色 ${rgb(p.back)} 的對比只有 ${p.ratio.toFixed(2)}:1，至少要 4.5:1`);
}

/** 主要內容裡有實心底色的按鈕與連結（看起來像主按鈕的），回傳上面的字。 */
export async function solid(page: Page) {
  const out: string[] = [];
  for (const one of await page.locator("main").locator("a, button").all()) {
    if (!(await one.isVisible())) continue;
    const [own, around] = [await paint(one), await paint(one.locator(".."))];
    if (contrast(own.back, around.back) >= 3) out.push((await one.innerText()).trim());
  }
  return out;
}

/** 按鈕上除了字以外還畫了什麼：照截圖看，用什麼方法畫的都算。沒有就是 null。strong：圖示和底色最明顯的地方對比多少。 */
export async function icon(button: Locator, label: string) {
  const shot = (await button.screenshot({ animations: "disabled" })).toString("base64");
  return button.evaluate(async (el, { shot, label }) => {
    const image = await createImageBitmap(new Blob([Uint8Array.from(atob(shot), (c) => c.charCodeAt(0))]));
    const { width, height } = image, ctx = Object.assign(document.createElement("canvas"), { width, height }).getContext("2d")!;
    ctx.drawImage(image, 0, 0);
    const px = ctx.getImageData(0, 0, width, height).data, at = (x: number, y: number) => [...px.slice((y * width + x) * 4, (y * width + x) * 4 + 3)];
    const box = el.getBoundingClientRect(), k = width / box.width, words: DOMRect[] = [];
    const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let n = walk.nextNode(); n; n = walk.nextNode()) if (label && n.textContent!.includes(label)) { const r = document.createRange(); r.selectNodeContents(n); words.push(...r.getClientRects()); }
    const inWords = (x: number, y: number) => words.some((r) => x >= (r.left - box.left - 1.5) * k && x <= (r.right - box.left + 1.5) * k && y >= (r.top - box.top - 1) * k && y <= (r.bottom - box.top + 1) * k);
    const lum = (c: number[]) => { const [r, g, b] = c.map((v) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4)); return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!; };
    // 邊框和圓角不算
    const inside: { x: number; y: number; c: number[] }[] = [], count = new Map<string, number>();
    for (let y = Math.ceil(5 * k); y < height - 5 * k; y++) for (let x = Math.ceil(9 * k); x < width - 9 * k; x++) if (!inWords(x, y)) { const c = at(x, y); inside.push({ x, y, c }); count.set(c.join(), (count.get(c.join()) ?? 0) + 1); }
    const fill = lum([...count].sort((a, b) => b[1] - a[1])[0]![0].split(",").map(Number));
    const from = (c: number[]) => { const l = lum(c); return (Math.max(l, fill) + 0.05) / (Math.min(l, fill) + 0.05); };
    const drawn = inside.filter(({ c }) => from(c) >= 3);
    if (!drawn.length) return null;
    const xs = drawn.map((d) => d.x), ys = drawn.map((d) => d.y);
    return { width: (Math.max(...xs) - Math.min(...xs) + 1) / k, height: (Math.max(...ys) - Math.min(...ys) + 1) / k, strong: Math.max(...drawn.map((d) => from(d.c))) };
  }, { shot, label });
}

/** 瀏覽器交給螢幕閱讀器的名稱。 */
export async function spoken(at: Locator): Promise<string> {
  const cdp = await at.page().context().newCDPSession(at.page());
  try {
    await at.evaluate((e) => { (window as unknown as { spoken: Element }).spoken = e; });
    const { result } = await cdp.send("Runtime.evaluate", { expression: "window.spoken" });
    const { nodes } = await cdp.send("Accessibility.getPartialAXTree", { objectId: result.objectId!, fetchRelatives: false });
    return String(nodes[0]?.name?.value ?? "").replace(/\s+/g, " ").trim();
  } finally { await cdp.detach(); }
}

/** 只用 Tab 走到 target，而且走到時看得出來：有焦點和沒有焦點的畫面要不一樣。 */
export async function tabTo(page: Page, target: Locator, what: string) {
  await page.evaluate(() => { (document.activeElement as HTMLElement | null)?.blur(); getSelection()?.removeAllRanges(); });
  const there = () => target.evaluate((e) => e === document.activeElement);
  for (let i = 0; !(await there()); i++) { assert.ok(i < 80, `按 80 次 Tab 也走不到「${what}」`); await page.keyboard.press("Tab"); }
  const box = (await target.boundingBox())!, size = page.viewportSize()!, x = Math.max(0, box.x - 8), y = Math.max(0, box.y - 8);
  assert.ok(box.y >= 0 && box.y + box.height <= size.height, `焦點在「${what}」時，按鈕不在畫面裡`);
  const clip = { x, y, width: Math.min(size.width, box.x + box.width + 8) - x, height: Math.min(size.height, box.y + box.height + 8) - y };
  const shoot = async () => (await page.screenshot({ clip, animations: "disabled" })).toString("base64");
  const on = await shoot();
  await target.evaluate((e) => (e as HTMLElement).blur());
  const off = await shoot();
  await target.focus();
  const changed = await page.evaluate(async (both) => {
    const [a, b] = await Promise.all(both.map(async (s) => {
      const image = await createImageBitmap(new Blob([Uint8Array.from(atob(s), (c) => c.charCodeAt(0))]));
      const ctx = Object.assign(document.createElement("canvas"), { width: image.width, height: image.height }).getContext("2d")!;
      ctx.drawImage(image, 0, 0);
      return ctx.getImageData(0, 0, image.width, image.height).data;
    }));
    const lum = (d: Uint8ClampedArray, i: number) => { const [r, g, z] = [d[i]!, d[i + 1]!, d[i + 2]!].map((v) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4)); return 0.2126 * r! + 0.7152 * g! + 0.0722 * z!; };
    let n = 0;
    for (let i = 0; i < a!.length; i += 4) { const l = [lum(a!, i), lum(b!, i)]; if ((Math.max(...l) + 0.05) / (Math.min(...l) + 0.05) >= 3) n++; }
    return n;
  }, [on, off]);
  // 大約是繞著按鈕一圈、1 像素粗
  assert.ok(changed >= box.width + box.height, `焦點在「${what}」時看不出來：有沒有焦點只差 ${changed} 個明顯不同的像素`);
}

/** 一次說完所有不對的地方。 */
export const none = (wrong: string[]) => { if (wrong.length) assert.fail(wrong.join("；")); };

/** 一段一段跑，一段沒過不影響下一段；最後一起說。 */
export function steps() {
  const failed: string[] = [];
  return {
    step: async (name: string, run: () => Promise<void>) => { try { await run(); } catch (e) { failed.push(`${name}：${String((e as Error).message).split("\n").slice(0, 6).join(" ")}`); } },
    done: () => { if (failed.length) assert.fail(`${failed.length} 段沒有通過：\n${failed.join("\n")}`); }
  };
}

/** 網頁原始碼裡讀得到的東西，script 裡給網頁程式的資料也算：每一個站內網址、每一段中文、每一個 id。每次載入都不同的（nonce、時間）不在裡面。 */
export function traces(raw: string) {
  // 給網頁程式的資料是一段一段送的，從哪裡切每次不同：先接回去，才不會同一句被切成不同的兩半
  let data = "";
  const page = raw.replace(/<script[^>]*>self\.__next_f\.push\(\[1,("(?:[^"\\]|\\.)*")\]\)<\/script>/g, (_, s: string) => { data += JSON.parse(s) as string; return ""; });
  // nonce 是亂數，剛好以 / 開頭時看起來像網址
  let all = `${page}\n${data}`;
  for (const [, nonce] of all.matchAll(/nonce"?[=:]"([\w+/=]{16,})"/g)) all = all.replaceAll(nonce!, "");
  const set = (r: RegExp) => [...new Set(all.match(r) ?? [])].sort();
  return { 網址: set(/(?<=["'(])\/(?!_next|\/)[\w/?=&#.-]*/g), 字: set(/\p{Script=Han}[\p{Script=Han}，。、；：「」（）\w ]*/gu), id: set(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g) };
}
