// 桌面 App 的圖示，全部從網站的標誌 app/icon.svg 產生。標誌改了就跑一次：node scripts/app-icons.ts
// 圖沒有跟著改，或有人手動換掉其中一個，tests/app-icons.test.ts 會失敗。
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import sharp from "sharp"; // Next 帶來的，只有這支程式和它的測試用

const ROOT = join(import.meta.dirname, "..");
type Shape = "mac" | "windows";

/** 標誌的形狀，不含顏色。小圖是照它重畫的，形狀改了 small() 也要重畫，所以不一樣就停下來。 */
const SHAPE = '<path d="M12 55V38a5 5 0 0 1 10 0v17zM27 55V24a5 5 0 0 1 10 0v31z" fill=""/><path d="M42 55V46a5 5 0 0 1 10 0v9z" fill=""/><circle cx="47" cy="22" r="5" fill=""/>';
/** 16 與 32 像素照樣縮小會糊成一片，所以重畫：三條和一點都對齊格子，顏色從標誌拿。u：一格幾個像素。 */
function small(u: number, shape: Shape, [ground, bar, low, dot]: string[]): string {
  const [edge, bottom] = shape === "mac" ? [1, 13] : [0, 14], r = u > 1 ? u : 0;
  const one = (x: number, top: number, fill: string) => `<path d="M${x * u} ${bottom * u}V${top * u + r}a${u} ${r} 0 0 1 ${2 * u} 0V${bottom * u}z" fill="${fill}"/>`;
  return `<rect x="${edge * u}" y="${edge * u}" width="${(16 - 2 * edge) * u}" height="${(16 - 2 * edge) * u}" rx="${3 * u}" fill="${ground}"/>`
    + one(3, 8, bar!) + one(7, 5, bar!) + one(11, bottom - 3, low!) + `<rect x="${11 * u}" y="${5 * u}" width="${2 * u}" height="${2 * u}" rx="${r}" fill="${dot}"/>`;
}
/** 標誌是 64 格、沒有留邊的方形。Mac 照系統的格線：1024 裡留 100 的邊，圓角 185.4。Windows 不留邊。 */
export function draw(logo: string, size: number, shape: Shape): string {
  const m = /^<svg [^>]*viewBox="0 0 64 64"[^>]*><rect width="64" height="64" fill="(#\w+)"\/>(.+)<\/svg>\s*$/s.exec(logo), fills = [...logo.matchAll(/fill="(#\w+)"/g)].map((x) => x[1]!);
  if (!m || m[2]!.replace(/fill="#\w+"/g, 'fill=""') !== SHAPE) throw new Error("app/icon.svg 換了畫法，這裡要一起改");
  const [box, body] = size === 16 || size === 32 ? [size, small(size / 16, shape, fills)]
    : shape === "mac" ? [1024, `<rect x="100" y="100" width="824" height="824" rx="185.4" fill="${m[1]}"/><g transform="translate(100 100) scale(12.875)">${m[2]}</g>`]
      : [64, `<rect width="64" height="64" rx="8" fill="${m[1]}"/>${m[2]}`];
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${box} ${box}">${body}</svg>`;
}
const render = (logo: string, size: number, shape: Shape) => sharp(Buffer.from(draw(logo, size, shape)));
export const pixels = (logo: string, size: number, shape: Shape) => render(logo, size, shape).ensureAlpha().raw().toBuffer();
const png = (logo: string, size: number, shape: Shape) => render(logo, size, shape).png({ compressionLevel: 9 }).toBuffer();

/** icns 每一塊的代碼與像素。16 與 32 的一倍圖只有舊格式到處都認得：顏色一塊、透明度一塊。 */
export const OLD = [["is32", "s8mk", 16], ["il32", "l8mk", 32]] as const;
export const PNGS = [["ic11", 32], ["ic12", 64], ["ic07", 128], ["ic13", 256], ["ic08", 256], ["ic14", 512], ["ic09", 512], ["ic10", 1024]] as const;
export const ICO = [16, 24, 32, 48, 64, 128, 256];

const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
const block = (code: string, body: Buffer) => Buffer.concat([Buffer.from(code, "latin1"), u32(body.length + 8), body]);
/** 一個顏色的壓縮：重複 3 次以上寫成（次數＋125、值），其他原樣（個數－1、值…）。 */
function pack(raw: Buffer): Buffer {
  const out: number[] = [], run = (i: number) => { let n = 1; while (n < 130 && raw[i + n] === raw[i]) n++; return n; };
  for (let i = 0; i < raw.length;) {
    let n = run(i);
    if (n >= 3) { out.push(n + 125, raw[i]!); i += n; continue; }
    const from = i;
    while (i < raw.length && i - from < 128 && (n = run(i)) < 3) i++;
    out.push(i - from - 1, ...raw.subarray(from, i));
  }
  return Buffer.from(out);
}
const channel = (rgba: Buffer, at: number) => Buffer.from(rgba.filter((_, i) => i % 4 === at));

export async function make(logo: string): Promise<Record<"icon.png" | "icon.icns" | "icon.ico", Buffer>> {
  const blocks: Buffer[] = [];
  for (const [color, mask, size] of OLD) {
    const p = await pixels(logo, size, "mac");
    blocks.push(block(color, Buffer.concat([0, 1, 2].map((c) => pack(channel(p, c))))), block(mask, channel(p, 3)));
  }
  for (const [code, size] of PNGS) blocks.push(block(code, await png(logo, size, "mac")));
  const images = await Promise.all(ICO.map((s) => png(logo, s, "windows"))), head = Buffer.alloc(6 + 16 * ICO.length);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(ICO.length, 4);
  let at = head.length;
  images.forEach((b, i) => {
    const e = 6 + 16 * i;
    head[e] = head[e + 1] = ICO[i]! % 256; // 256 寫成 0
    head.writeUInt16LE(1, e + 4);
    head.writeUInt16LE(32, e + 6);
    head.writeUInt32LE(b.length, e + 8);
    head.writeUInt32LE(at, e + 12);
    at += b.length;
  });
  return { "icon.png": await png(logo, 1024, "mac"), "icon.icns": block("icns", Buffer.concat(blocks)), "icon.ico": Buffer.concat([head, ...images]) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  for (const [name, body] of Object.entries(await make(readFileSync(join(ROOT, "app/icon.svg"), "utf8")))) writeFileSync(join(ROOT, "desktop/app/icons", name), body);
