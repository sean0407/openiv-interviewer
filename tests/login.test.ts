import assert from "node:assert/strict";
import { test } from "node:test";
import { readIdToken } from "../core/google.ts";
import { remote } from "../core/db.ts";
import { devAllowed, open, seal } from "../core/token.ts";

const key = "k".repeat(32);
test("a session can't be forged, changed or kept past its time", () => {
  const s = { me: "m", tenant: "t", exp: 2000 };
  const token = seal(s, key);
  assert.deepEqual(open(token, key, 1000), s);
  assert.equal(open(token, key, 2000), null);
  assert.equal(open(token, "x".repeat(32), 1000), null);
  const other = Buffer.from(JSON.stringify({ ...s, me: "admin" })).toString("base64url");
  for (const bad of [`${other}.${token.split(".")[1]}`, `${other}.`, other, `${token}.x`, "", undefined]) assert.equal(open(bad, key, 1000), null);
});
test("only a verified Google address made for this site counts", () => {
  const good = { iss: "https://accounts.google.com", aud: "me", exp: 2, email_verified: true, email: "A@B.test", sub: "1" };
  const read = (c: object) => readIdToken(`x.${Buffer.from(JSON.stringify(c)).toString("base64url")}.y`, "me", 1000);
  assert.deepEqual(read(good), { email: "a@b.test", sub: "1" });
  for (const bad of [{ iss: "https://evil.test" }, { aud: "other" }, { exp: 1 }, { email_verified: false }, { email_verified: "true" }, { email: "" }, { sub: "" }]) assert.equal(read({ ...good, ...bad }), null);
  assert.equal(readIdToken("junk", "me"), null);
});
test("the certificate is always checked, whatever the address says", () => {
  const r = remote("postgres://u:p@ep-x.neon.tech/db?sslmode=require&channel_binding=require");
  assert.deepEqual(r, { url: "postgres://u:p@ep-x.neon.tech/db", ssl: "verify-full" });
  assert.equal(remote("postgres://u:p@localhost.evil.test/db?sslmode=disable").ssl, "verify-full");
});
test("the test sign-in needs local development, no real database and a local address", () => {
  const env = { NODE_ENV: "development", DEV_LOGIN: "1" };
  assert.ok(devAllowed(env, "127.0.0.1:3210"));
  assert.ok(!devAllowed({ ...env, NODE_ENV: "production" }, "127.0.0.1:3210"));
  assert.ok(!devAllowed({ ...env, DATABASE_URL: "postgres://x" }, "127.0.0.1:3210"));
  assert.ok(!devAllowed({ NODE_ENV: "development" }, "localhost"));
  for (const host of ["192.168.1.5:3210", "localhost.evil.test", "", null]) assert.ok(!devAllowed(env, host));
});
