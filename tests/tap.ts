// 讀 node --test 印出來的 TAP，給 tests/remote-verify.ts 用。
/** 沒過的每一條一行。超過整條時限的（node 算成「取消」）寫明幾秒，才不會以為是規則壞了。 */
export function failed(tap: string): string[] {
  const all = tap.split("\n");
  return all.flatMap((l, i) => {
    if (!/^\s*not ok \d+/.test(l) && !/^\s*ok \d+ .* # (SKIP|TODO)/i.test(l)) return [];
    const rest = all.slice(i + 1), stop = rest.findIndex((x) => /^\s*(\.\.\.|(not )?ok \d+.*)$/.test(x)), late = /test timed out after (\d+)ms/.exec(rest.slice(0, stop < 0 ? undefined : stop).join("\n"));
    return [`${l.trim()}${late ? `（超過時限 ${Number(late[1]) / 1000} 秒，沒跑完）` : ""}`];
  });
}
