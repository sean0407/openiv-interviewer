// tests/quota-kit.ts 的 inside(pick)：埠被佔走就換一個、有次數上限；別的原因不重試；失敗不留暫存資料夾。
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { connect, createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import postgres from "postgres";
import { inside } from "./quota-kit.ts";

// 別的測試也在開 iv-quota-*：用自己的暫存資料夾，才看得出有沒有留下東西（tmpdir() 每次呼叫都讀 TMPDIR）
const before = process.env.TMPDIR, mine = mkdtempSync(join(tmpdir(), "quota-kit-test-"));
process.env.TMPDIR = mine;
after(() => {
  if (before === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = before;
  rmSync(mine, { recursive: true, force: true });
});
const left = () => readdirSync(mine).filter((f) => f.startsWith("iv-quota-"));
const T = { timeout: 60000 };

const listen = async () => {
  const x = createServer((socket) => socket.end("佔住了")).listen(0, "127.0.0.1");
  await once(x, "listening");
  return { server: x, port: (x.address() as AddressInfo).port };
};
/** 佔住一個埠，測完放掉。 */
const taken = async (t: TestContext) => {
  const held = await listen();
  t.after(() => { held.server.close(); });
  return held;
};
const vacant = async () => {
  const { server, port } = await listen();
  await once(server.close(), "close");
  return port;
};

test("第一個埠被佔走：換第二個開起來，close() 之後不留暫存資料夾", T, async (t) => {
  const held = await taken(t);
  let calls = 0, given = 0;
  const on = await inside(async () => (given = ++calls === 1 ? held.port : await vacant()));
  try {
    assert.ok(calls >= 2);
    assert.equal(on.port, given);
    assert.notEqual(on.port, held.port);
    assert.equal(left().length, 1);
    const sql = postgres({ host: on.host, port: on.port, username: on.user, password: on.secret(on.user), database: "postgres", onnotice: () => {} });
    try {
      assert.equal((await sql`select 1 as n`)[0]!.n, 1);
    } finally {
      await sql.end({ timeout: 1 });
    }
  } finally {
    await on.close();
  }
  assert.deepEqual(left(), []);
  assert.equal(String((await once(connect(held.port, "127.0.0.1"), "data"))[0]), "佔住了");
});

test("一直拿到被佔走的埠：試 5 次就丟錯，不卡住", T, async (t) => {
  const held = await taken(t);
  let calls = 0;
  // 超過上限就給空的埠：沒有上限的寫法會開成功而被抓到，不會一直重試下去
  await assert.rejects(async () => {
    const on = await inside(async () => (++calls <= 8 ? held.port : vacant()));
    await on.close();
  }, /could not bind/);
  assert.equal(calls, 5);
  assert.deepEqual(left(), []);
});

test("不是埠被佔用：只試一次，錯誤裡有 Postgres 講的原因", T, async () => {
  let calls = 0;
  await assert.rejects(async () => {
    const on = await inside(async () => (++calls === 1 ? 99999 : vacant()));
    await on.close();
  }, /99999 is outside the valid range for parameter "port"/);
  assert.equal(calls, 1);
  assert.deepEqual(left(), []);
});
