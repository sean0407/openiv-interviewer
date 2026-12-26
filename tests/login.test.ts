import assert from "node:assert/strict";
import { test } from "node:test";
import { readIdToken } from "../core/google.ts";
import { open, seal } from "../core/token.ts";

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
