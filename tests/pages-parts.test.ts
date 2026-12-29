// 頁面檢查分成幾份同時跑：合起來一個檔都不能少，雲端每一份都要跑到、任何一份沒過就算沒過。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { split, which } from "../scripts/pages-parts.ts";

const root = join(import.meta.dirname, ".."), read = (path: string) => readFileSync(join(root, path), "utf8");
const real = readdirSync(join(root, "tests/pages")).filter((f) => f.endsWith(".ts")).sort();
const counts = [1, 2, 3, 4, 5, 6, real.length + 3];
/** 每個檔剛好一次，每一份照檔名排好。 */
function whole(files: string[], count: number) {
  const parts = split(files, count);
  assert.equal(parts.length, count);
  assert.deepEqual(parts.flat().sort(), [...files].sort(), `分成 ${count} 份`);
  for (const p of parts) assert.deepEqual(p, [...p].sort());
  return parts;
}

test("各份合起來就是全部，不重不漏；輸入順序不影響結果，也不被改動", () => {
  assert.ok(real.length >= 37);
  for (const count of counts) {
    const parts = whole(real, count);
    for (const other of [[...real].reverse(), [...real.slice(11), ...real.slice(0, 11)]]) {
      const given = Object.freeze([...other]) as string[];
      assert.deepEqual(split(given, count), parts);
      assert.deepEqual(given, other);
    }
  }
  assert.deepEqual(split([...real].reverse(), 1), [real]);
});
test("沒看過的新檔案剛好分到一份", () => {
  for (const count of counts) whole([...real, "zzz-new.ts", "000-new.ts"], count);
});
test("kit.ts 和 kit2.ts 在同一份且 kit.ts 緊接在前；少一個也可以", () => {
  assert.ok(real.includes("kit.ts") && real.includes("kit2.ts"));
  for (const count of counts) {
    const part = whole(real, count).find((p) => p.includes("kit.ts"))!;
    assert.equal(part[part.indexOf("kit.ts") + 1], "kit2.ts");
    for (const gone of ["kit.ts", "kit2.ts"]) whole(real.filter((f) => f !== gone), count);
  }
});
test("分得還算平均：沒有空的或特別少的一份", () => {
  for (const count of [1, 2, 3, 4, 5, 6]) assert.ok(split(real, count).every((p) => p.length > 0), `${count} 份有空的`);
  assert.ok(split(real, 3).every((p) => p.length >= real.length / 6));
  // 全是沒量過的檔案時，份量一樣，檔數最多差兩個（第一份另外有開頭的流程）
  const sizes = split(Array.from({ length: 30 }, (_, i) => `new${i}.ts`), 3).map((p) => p.length);
  assert.ok(Math.max(...sizes) - Math.min(...sizes) <= 2, `${sizes}`);
});

const bad = ["0/3", "4/3", "3", "", "a/b", "1/0", "0/0", "1/3/3", " 1/3", "1/3 ", "1/3\n", "01/3", "1/03", "1.5/3", "-1/3", "1/", "/3", "１/3"];
test("第幾份：沒給是全部；寫錯就丟錯，不能悄悄少跑", () => {
  assert.deepEqual(which(undefined), { part: 1, count: 1 });
  for (let count = 1; count <= 6; count += 1)
    for (let part = 1; part <= count; part += 1) assert.deepEqual(which(`${part}/${count}`), { part, count });
  for (const asked of bad) assert.throws(() => which(asked), /看不懂第幾份/, JSON.stringify(asked));
});

test("scripts/pages.ts：先看懂第幾份，主流程只在第一份，檔案照 split 分", () => {
  const code = read("scripts/pages.ts");
  assert.match(code, /^const \{ part, count \} = which\(process\.argv\[2\]\);$/m);
  assert.ok(code.indexOf("which(process.argv[2])") < code.indexOf("await openPages()"));
  assert.match(code, /^const files = split\(readdirSync\(folder\)\.filter\(\(f\) => f\.endsWith\("\.ts"\)\)\.sort\(\), count\)\[part - 1\]!;$/m);
  assert.match(code, /^ {2}if \(part === 1\) await flow\(\);\n {2}for \(const file of files\) \{$/m);
  assert.equal(code.match(/\bflow\(/g)!.length, 2, "只有定義和一次呼叫");
  assert.match(code, /^assert\.deepEqual\(\[\.\.\.new Set\(problems\)\], \[\]\);$/m, "有問題要失敗");
});
test("寫錯第幾份：什麼都還沒開就失敗", () => {
  // 先確認上面兩件事，不然子程序可能真的開網站
  assert.throws(() => which("4/3"));
  const code = read("scripts/pages.ts");
  assert.ok(code.indexOf("= which(process.argv[2])") >= 0 && code.indexOf("= which(process.argv[2])") < code.indexOf("await openPages()"));
  // 兩種跑法：直接跑，和雲端用的 npm run（確認「4/3」有傳進去）
  for (const [cmd, args] of [["node", ["scripts/pages.ts", "4/3"]], ["npm", ["run", "test:pages", "4/3"]]] as const) {
    const done = spawnSync(cmd, args, { cwd: root, encoding: "utf8", timeout: 20_000 });
    assert.equal(done.signal, null, `${cmd} 沒有很快結束`);
    assert.notEqual(done.status, 0);
    assert.match(done.stderr, /看不懂第幾份：4\/3/);
  }
});

// 沒有 YAML 套件，照現在的寫法用正規式讀；寫法變了就在這裡失敗
const workflow = read(".github/workflows/test.yml").replace(/^ *#.*\n/gm, "");
const one = (text: string, shape: RegExp) => {
  const found = shape.exec(text);
  assert.ok(found, `test.yml 的寫法變了：${shape}`);
  return found[1]!;
};
const job = (name: string) => one(`${workflow}\n`, new RegExp(`^  ${name}:\\n((?: {4}.*\\n|\\n)+)`, "m"));
const part = job("part"), steps = part.split(/^ {6}- /m).slice(1);
// matrix 只能有 run 一項：include／exclude 會偷偷加減
const entries = one(part, /^ {6}matrix:\n {8}run: \[(.*)\]\n {4}steps:$/m).split(", ").map((e) => e.replace(/^"(.*)"$/, "$1"));
const pages = entries.filter((e) => e.startsWith("test:pages"));
const step = (has: string) => {
  const found = steps.filter((s) => s.includes(has));
  assert.equal(found.length, 1, `步驟「${has}」應該剛好一個`);
  return found[0]!;
};
/** 只懂這裡用到的寫法；看到別的就失敗。 */
function runs(of: string, run: string): boolean {
  const when = /^(?: {8})?if: (.*)$/m.exec(of)?.[1];
  if (when === undefined) return true;
  return when.split(" || ").some((any) => any.split(" && ").map((term) => {
    if (term === "always()") return true;
    const starts = /^startsWith\(matrix\.run, '([^']*)'\)$/.exec(term), is = /^matrix\.run == '([^']*)'$/.exec(term);
    assert.ok(starts || is, `看不懂的條件：${term}`);
    return starts ? run.startsWith(starts[1]!) : run === is![1];
  }).every(Boolean));
}

test("雲端把每一份都跑到，其他檢查還在", () => {
  const count = Number(one(pages[0] ?? "", /^test:pages [1-9]\d*\/([1-9]\d*)$/));
  assert.ok(count >= 1);
  assert.deepEqual([...pages].sort(), Array.from({ length: count }, (_, i) => `test:pages ${i + 1}/${count}`).sort());
  for (const e of pages) assert.equal(which(e.split(" ")[1]).count, count);
  assert.deepEqual(entries.filter((e) => !pages.includes(e)).sort(), ["test", "test:csp", "typecheck"]);
  assert.equal(workflow.match(/test:pages [1-9]/g)!.length, count, "別處不另外跑");
});
test("每一份都裝瀏覽器、不准略過、各自上傳截圖", () => {
  const install = step("playwright install"), skipped = step('run: "! grep 略過 out.txt"'), upload = step("actions/upload-artifact@"), main = step("npm run ");
  for (const e of pages) for (const s of [install, skipped, upload, main]) assert.ok(runs(s, e), `${e} 沒跑到：${s}`);
  assert.ok(runs(skipped, "test:csp") && runs(install, "test:csp"));
  assert.match(upload, /^(?: {8})?if: always\(\) && /m, "沒過也要有截圖");
  assert.match(upload, /^ {10}path: shots$/m);
  const name = one(upload, /^ {10}name: (.*?)(?: +#.*)?$/m);
  // matrix.run 有「/」，不能拿來當檔名
  const names = pages.map((e) => name.replaceAll("${{ strategy.job-index }}", String(entries.indexOf(e))));
  assert.equal(new Set(names).size, pages.length, `截圖包名稱重複：${names}`);
  for (const n of names) assert.match(n, /^[\w.-]+$/);
});
test("瀏覽器映像和 package-lock.json 的 playwright 同一版，而且固定 digest", () => {
  const locked = JSON.parse(read("package-lock.json")).packages["node_modules/playwright"].version as string;
  // digest 對不對離線查不出來：Docker 只認 digest，升級時版本和 digest 要一起換
  assert.equal(one(part, /mcr\.microsoft\.com\/playwright:v([\d.]+)-\w+@sha256:[0-9a-f]{64}'/), locked);
});
test("任何一份沒過，整次就沒過", () => {
  // shell: bash 才有 pipefail，不然 tee 會把失敗吃掉
  assert.match(step("npm run "), /^run: npm run \$\{\{ matrix\.run \}\} \| tee out\.txt\n {8}shell: bash$/m);
  assert.doesNotMatch(workflow, /continue-on-error/);
  assert.match(part, /^ {4}timeout-minutes: 20$/m);
  assert.match(part, /^ {6}fail-fast: false$/m);
  const all = job("all");
  assert.match(all, /^ {4}needs: \[(?:[\w-]+, )*part(?:, [\w-]+)*\]$/m);
  assert.match(all, /^ {10}PART: \$\{\{ needs\.part\.result \}\}$/m);
  // matrix 任何一項沒過，needs.part.result 就不是 success；把 all 的指令真的跑一次
  const script = one(all, /^ {8}run: \|\n((?: {10}.*\n)+)/m);
  for (const [mac, macResult] of [["true", "success"], ["false", "skipped"]])
    for (const result of ["success", "failure", "cancelled", "skipped", ""]) {
      const env = { PATH: process.env.PATH, DECIDED: "success", NEEDED: mac, PART: result, MAC: macResult, WINDOWS: "success" };
      const done = spawnSync("bash", ["-eo", "pipefail", "-c", script], { env: env as unknown as NodeJS.ProcessEnv });
      assert.equal(done.status, result === "success" ? 0 : 1, `PART=${result}`);
    }
});
