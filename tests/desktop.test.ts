// 桌面 App 的設定檔檢查：權限、內容安全、版本、授權。不編譯，任何電腦都能跑；指令權限由 desktop/app/tests/shell.rs 用 Tauri 實際檢查。
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const ROOT = "desktop", APP = `${ROOT}/app`;
const read = (f: string) => readFileSync(f, "utf8");
const conf = () => JSON.parse(read(`${APP}/tauri.conf.json`));
const sources = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
  ["target", "gen", "node_modules", "tests"].includes(e.name) ? [] : e.isDirectory() ? sources(join(dir, e.name)) : [join(dir, e.name)]);
/** 去掉註解，免得說明文字被當成程式 */
const rust = (dir = ROOT) => { const all = sources(dir).filter((f) => f.endsWith(".rs")).map((f) => [f, read(f).replace(/\/\/.*$/gm, "")] as const); assert.ok(all.length > 0, "還沒有程式"); return all; };
const plist = (f: string) => new Map([...read(f).matchAll(/<key>([^<]+)<\/key>\s*(?:<string>([^<]*)<\/string>|<(true|false)\/>)/g)].map((m) => [m[1]!, m[2] ?? m[3]!]));

test("視窗：最小 360x560，名字固定是 main", () => {
  const { app } = conf();
  assert.equal(app.windows.length, 1);
  const w = app.windows[0];
  assert.deepEqual([w.label, w.minWidth, w.minHeight, w.create], ["main", 360, 560, false], "視窗要由程式建立，才能先裝好網址檢查");
  assert.equal(w.devtools ?? false, false);
});
test("內容安全：本機頁面不連外、不跑別人的程式；網頁權限只由程式照自己的網址給", () => {
  const { app } = conf(), s = app.security;
  assert.equal(typeof s.csp, "string");
  assert.match(s.csp, /default-src 'self'/);
  assert.doesNotMatch(s.csp, /unsafe-eval|script-src[^;]*unsafe-inline|\*|https?:(?!\/\/ipc\.localhost)/);
  assert.equal(s.freezePrototype, true);
  assert.ok(!s.dangerousDisableAssetCspModification && !s.dangerousRemoteDomainIpcAccess && !s.assetProtocol?.enable);
  assert.deepEqual(s.capabilities, [], "權限寫在程式裡，才不會有人加了檔案就多開一個網址");
  assert.equal(app.withGlobalTauri, true);
  assert.ok(!existsSync(`${APP}/capabilities`) || readdirSync(`${APP}/capabilities`).length === 0);
});
test("Mac：說明為什麼要麥克風，只要麥克風；macOS 26 起；辨識程式一起打包", () => {
  const info = plist(`${APP}/Info.plist`), rights = plist(`${APP}/Entitlements.plist`);
  assert.match(info.get("NSMicrophoneUsageDescription") ?? "", /[一-鿿]{8,}/, "要用中文說清楚");
  assert.match(info.get("NSMicrophoneUsageDescription")!, /不(會)?(保存|儲存|存)[^。]*(錄音|聲音|音檔)/);
  for (const k of info.keys()) assert.doesNotMatch(k, /Camera|ScreenCapture|Location|Contacts|Photo|AppleEvents/, k);
  assert.equal(rights.get("com.apple.security.device.audio-input"), "true");
  for (const k of rights.keys()) assert.doesNotMatch(k, /camera|disable-library-validation|get-task-allow|allow-unsigned|disable-executable|allow-dyld/, k);
  const { bundle, identifier } = conf();
  assert.ok(Number.parseFloat(bundle.macOS.minimumSystemVersion) >= 26, "共用辨識需要 macOS 26");
  assert.ok(Object.keys(bundle.macOS.files ?? {}).includes("MacOS/interview-transcriber"), "辨識的小程式要放在主程式旁邊");
  assert.match(bundle.macOS.entitlements, /Entitlements\.plist$/);
  assert.match(identifier, /^[a-z0-9.-]+$/);
});
test("平台分開：規則那一半不碰 Tauri，也不碰任何作業系統專用的東西", () => {
  const live = read(`${ROOT}/live/Cargo.toml`);
  assert.doesNotMatch(live, /tauri|objc|cocoa|core-foundation|security-framework|windows/i);
  for (const [f, s] of rust(`${ROOT}/live/src`)) {
    assert.doesNotMatch(s, /target_os/, `${f}：分平台的東西放到 app`);
    assert.doesNotMatch(s, /std::os::(?:macos|unix)(?![\s\S]*cfg\(unix\)|[^;]*;)/, f);
  }
  assert.match(read(`${ROOT}/Cargo.toml`), /interview-audio\s*=\s*\{[^}]*github\.com\/sean0407\/interview-audio[^}]*rev\s*=\s*"[0-9a-f]{40}"/, "共用聲音元件要釘在一個版本");
  assert.ok(existsSync(`${ROOT}/Cargo.lock`));
});
test("不留聲音、不開後門：沒有錄音套件、沒有 devtools、沒有多餘的外掛", () => {
  const lock = [...read(`${ROOT}/Cargo.lock`).matchAll(/^name = "([^"]+)"/gm)].map((m) => m[1]!);
  for (const bad of ["hound", "symphonia", "rodio", "opus", "flac-bound", "tauri-plugin-shell", "tauri-plugin-fs", "tauri-plugin-http", "tauri-plugin-process", "tauri-plugin-clipboard-manager", "tauri-plugin-upload"]) assert.ok(!lock.includes(bad), bad);
  for (const f of ["app", "live"]) assert.doesNotMatch(read(`${ROOT}/${f}/Cargo.toml`), /devtools|macos-private-api/);
  for (const [f, s] of rust()) {
    assert.doesNotMatch(s, /open_devtools|dangerous_|disable_verification|danger_accept/, f);
    assert.doesNotMatch(s, /\b(?:e?print(?:ln)?|dbg|(?:log|tracing)::\w+|error|warn|info|debug|trace)!\s*\([^;]*\b(?:token|cookie|verifier|text|partial|code)\b/, `${f}：紀錄裡可能有憑證或說話內容`);
  }
});
test("要給網頁看的位址只有一個來源，而且真的有檢查網址", () => {
  const all = rust(`${APP}/src`).map(([, s]) => s).join("\n");
  assert.match(all, /OPENSAID_SITE/);
  assert.match(all, /on_navigation/);
  assert.match(all, /on_new_window/);
  assert.match(all, /on_download/);
  // 憑證只放系統的鑰匙圈
  assert.match(all, /keyring/);
});
test("真裝置清單還在，而且沒有寫成已經通過", () => {
  const s = read(`${ROOT}/REAL-DEVICE.md`);
  for (const need of ["3 秒", "30 分鐘", "90%", "10%", "睡眠", "拔掉", "撤回", "線上會議", "耳機", "喇叭", "靜音", "5%", "Google Meet"]) assert.ok(s.includes(need), need);
});
test("線上會議：平台的差別只在最外層；叫人開的是電腦聲音那一頁，不是麥克風", () => {
  for (const [f, s] of rust(`${ROOT}/live/src`)) assert.doesNotMatch(s, /x-apple|ms-settings|ScreenCapture|Privacy_|WASAPI/i, f);
  const all = rust(`${APP}/src`), where = all.filter(([, s]) => /Privacy_ScreenCapture/.test(s)).map(([f]) => f);
  assert.equal(where.length, 1, "電腦聲音的設定頁只寫在一個地方");
  assert.match(where[0]!, /system\.rs$/);
  assert.match(all.find(([f]) => f === where[0])![1], /Device::SystemSound\s*=>\s*"[^"]*Privacy_ScreenCapture/, "問電腦的聲音就要開那一頁");
  // 只收聲音：不碰畫面
  for (const [f, s] of rust()) assert.doesNotMatch(s, /CGDisplay|CGWindowListCreateImage|SCScreenshot|SCStreamOutputType::Screen/, f);
});
