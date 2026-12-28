// 套用工具與還原的補充檢查，其他的在 tests/migrate.test.ts、tests/ops-unbind.test.ts。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { address, migrate } from "../scripts/migrate.ts";
import { split, type Fact, type Journal } from "../scripts/restore-journal.ts";

test("網址：連到哪一台要看得出來；空的主機、好幾個主機、沒寫帳號或資料庫都不收", () => {
  for (const url of ["postgres:///x", "postgres://u:p@/x", "postgres://u:p@a.example.com,b.example.com/x", "postgres://u:p@%61.example.com/x", "postgres://a.example.com/x", "postgres://u:p@a.example.com", "postgres://u:p@a.example.com/x?sslmode=require&sslmode=Disable"]) assert.equal(address(url), null, url);
  const at = (host: string) => address(`postgresql://u:p@${host}/x?sslmode=require`)!;
  assert.deepEqual(at("DB.example.com"), { host: "db.example.com", port: 5432, pooler: false, server: "db.example.com:5432" });
  assert.equal(at("ep-1-pooler.a.neon.tech").pooler, true);
  assert.equal(at("ep-1-pooler.a.neon.tech.").server, at("ep-1.a.neon.tech").server);
  for (const host of ["[::1]", "127.0.0.1"]) assert.equal(at(`${host}:5432`).server, at("localhost").server);
  assert.notEqual(at("localhost:5433").server, at("localhost").server);
});

test("檔裡自己切交易：註解、字串、函式裡面的不算，外面的才算", async () => {
  const dir = mkdtempSync(join(tmpdir(), "iv-cuts-"));
  const code = async (text: string) => {
    writeFileSync(join(dir, "0001_a.sql"), text);
    const out: string[] = [];
    // 主機打錯，所以一定不會連線：檔案沒問題的停在 wrong_host
    assert.equal(await migrate(["--yes", "other.example.com"], { url: "postgres://u:p@db.example.com/x", folder: dir, say: (x) => { out.push(x); } }), 1);
    return /沒有做（(\w+)）/.exec(out.join())?.[1];
  };
  try {
    for (const ok of ["-- commit;\nselect 1;", "/* ;commit; */ select 1;", "select ';commit;', 'it''s;rollback;', \"x;commit;\" from t;", "select e'\\';commit;';", "do $$ begin perform 1; end $$;", "do $a$ begin execute $$;commit;$$; end $a$;"]) assert.equal(await code(ok), "wrong_host", ok);
    for (const bad of ["commit", "select 1; -- 好\n Commit work;", "select ';';rollback;", "do $$ begin end $$; commit;", "start transaction;", "/* 前 */ end;", "abort;"]) assert.equal(await code(bad), "bad_file", bad);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("還原：同一個人解除過兩次，開始壞之後的那一次仍然要有人決定", () => {
  const fact = (id: string, at: string): Fact & { on: boolean } => ({ kind: "unbound", id, at, seen: at, on: true });
  const changes = [fact("a:1", "2027-01-01T00:00:00.000000Z"), fact("a:2", "2027-01-03T00:00:00.000000Z")], r = split({ changes, facts: changes } as unknown as Journal, new Date("2027-01-02T00:00:00Z"));
  assert.deepEqual([r.sure.map((x) => x.id), r.ask.map((x) => x.id)], [["a:1"], ["a:2"]]);
});
