// 桌面 App 的圖示和網站的標誌（app/icon.svg）是同一個。照標誌重新畫一次，和 desktop/app/icons 裡的成品逐點比。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import sharp from "sharp";
import { draw, ICO, make, OLD, pixels, PNGS } from "../scripts/app-icons.ts";

const ROOT = join(import.meta.dirname, ".."), logo = readFileSync(join(ROOT, "app/icon.svg"), "utf8"), file = (name: string) => readFileSync(join(ROOT, "desktop/app/icons", name));
const AGAIN = "標誌和 App 的圖示對不上，跑一次 node scripts/app-icons.ts";
/** 不同電腦畫出來的邊緣可能差一點點。 */
const same = (got: Buffer, want: Buffer, what: string) => {
  assert.equal(got.length, want.length, `${what}：大小不對`);
  let worst = 0;
  for (let i = 0; i < want.length; i++) worst = Math.max(worst, Math.abs(got[i]! - want[i]!));
  assert.ok(worst <= 8, `${what}：${AGAIN}（差 ${worst}）`);
};
const open = async (b: Buffer, size: number, what: string) => {
  const { data, info } = await sharp(b).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  assert.deepEqual([info.width, info.height], [size, size], what);
  return data;
};
/** icns 的每一塊。 */
function parts(b: Buffer): Map<string, Buffer> {
  assert.deepEqual([b.toString("latin1", 0, 4), b.readUInt32BE(4)], ["icns", b.length]);
  const all = new Map<string, Buffer>();
  for (let i = 8; i < b.length; i += b.readUInt32BE(i + 4)) all.set(b.toString("latin1", i, i + 4), b.subarray(i + 8, i + b.readUInt32BE(i + 4)));
  return all;
}
/** 解開三個顏色，接上透明度。 */
function unpack(color: Buffer, mask: Buffer): Buffer {
  const flat: number[] = [];
  for (let i = 0; i < color.length;) {
    const n = color[i++]!;
    if (n >= 128) { for (let k = 0; k < n - 125; k++) flat.push(color[i]!); i++; } else { flat.push(...color.subarray(i, i + n + 1)); i += n + 1; }
  }
  assert.equal(flat.length, mask.length * 3);
  return Buffer.from([...mask].flatMap((a, i) => [flat[i]!, flat[i + mask.length]!, flat[i + 2 * mask.length]!, a]));
}

test("Mac：每一種尺寸都有，都是現在的標誌", async () => {
  const all = parts(file("icon.icns"));
  assert.deepEqual([...all.keys()], [...OLD.flatMap(([c, m]) => [c, m]), ...PNGS.map(([c]) => c)]);
  for (const [color, mask, size] of OLD) same(unpack(all.get(color)!, all.get(mask)!), await pixels(logo, size, "mac"), `icon.icns ${color}`);
  for (const [code, size] of PNGS) same(await open(all.get(code)!, size, code), await pixels(logo, size, "mac"), `icon.icns ${code}`);
  same(await open(file("icon.png"), 1024, "icon.png"), await pixels(logo, 1024, "mac"), "icon.png");
});

test("Windows：每一種尺寸都有，都是現在的標誌", async () => {
  const b = file("icon.ico");
  assert.deepEqual([b.readUInt16LE(0), b.readUInt16LE(2), b.readUInt16LE(4)], [0, 1, ICO.length]);
  for (const [i, size] of ICO.entries()) {
    const e = 6 + 16 * i, at = b.readUInt32LE(e + 12);
    assert.deepEqual([b[e], b[e + 1]], [size % 256, size % 256]);
    same(await open(b.subarray(at, at + b.readUInt32LE(e + 8)), size, `ico ${size}`), await pixels(logo, size, "windows"), `icon.ico ${size}`);
  }
});

test("標誌換了顏色就對不上；換了畫法就停下來，不會畫出怪的圖", async () => {
  const other = logo.replace("#8FE3C0", "#1f5fff");
  assert.notEqual(other, logo);
  assert.ok(!(await pixels(other, 16, "mac")).equals(await pixels(logo, 16, "mac")));
  assert.ok(!(await make(other))["icon.png"].equals(file("icon.png")));
  for (const [a, b] of [["V24a5", "V20a5"], ['cy="22"', 'cy="18"'], ["<circle", "<ellipse"]] as const) {
    assert.ok(logo.includes(a));
    assert.throws(() => draw(logo.replace(a, b), 64, "mac"), /換了畫法/);
  }
});

test("打包用的是這三個檔", () => {
  const { bundle } = JSON.parse(readFileSync(join(ROOT, "desktop/app/tauri.conf.json"), "utf8")) as { bundle: { icon: string[] } };
  assert.deepEqual(bundle.icon, ["icons/icon.png", "icons/icon.icns", "icons/icon.ico"]);
});
