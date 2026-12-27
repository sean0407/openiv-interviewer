// 本機頁：還沒登入、正在登入、連不上時才看得到。進得了網站時，App 會自己換到網站。
const { invoke } = window.__TAURI__.core;
const at = (id) => document.getElementById(id);
let timer;
function show(words, ...shown) {
  clearTimeout(timer);
  at("say").textContent = words;
  for (const id of ["check", "in", "again", "cancel", "out", "anyway"]) at(id).hidden = !shown.includes(id);
  // 只在離開也不會打斷事情的畫面放：等登入、登出到一半都不放
  at("licenses").hidden = !shown.includes("in") && !shown.includes("again");
}
/** 進網站。正在等登入時，這也會取消那一次 */
async function open(signedOut = "請先登入。會打開瀏覽器，在那裡按「數字一樣，允許登入」，再回到這裡。") {
  show("正在連線…");
  try {
    await invoke("desk_open");
  } catch (e) {
    if (e === "signed_out") show(signedOut, "in");
    else show("現在連不上 OpenSaid。請檢查網路，再試一次。還沒存的句子留在這台電腦，連上後會自動補送。", "again", "out");
  }
}
at("in").onclick = () => invoke("desk_sign_in");
at("again").onclick = at("cancel").onclick = () => open();
at("out").onclick = () => invoke("desk_sign_out");
at("anyway").onclick = () => invoke("desk_sign_out", { anyway: true });

const page = new URLSearchParams(location.search);
const digits = /^\?wait=(\d{3})(\d{3})$/.exec(location.search);
if (digits) {
  at("check").textContent = `${digits[1]} ${digits[2]}`;
  show("瀏覽器已經打開。瀏覽器頁面上的數字要和這裡一樣，才按「數字一樣，允許登入」，再按「打開 OpenSaid」。", "check", "cancel");
  // 和 src/lib.rs 的 WAIT 一樣久
  timer = setTimeout(() => open("等太久了，這次登入已經取消。請再登入一次。"), 600_000);
} else if (page.has("leaving")) show("正在登出，先把最後幾句存好…");
else if (page.has("unsent")) {
  const said = { unsent: ["", " 句沒有存到公司"], ending: ["", " 場的「結束面試」還沒送出"], others: ["另一個帳號或公司的 ", " 句還沒送出"], others_ending: ["另一個帳號或公司 ", " 場的「結束面試」還沒送出"] };
  const left = Object.entries(said).map(([name, [a, b]]) => [a, Number(page.get(name)), b]).filter((s) => s[1] > 0).map((s) => s.join(""));
  show([
    ...(page.has("closing") ? ["最後幾句還沒收完，現在還不能登出，請等一下再按。"] : []),
    ...(left.length ? [`還有${left.join("、").replace(/^\d/, " $&")}。登出會把它們從這台電腦刪掉，救不回來。`] : []),
    ...(Number(page.get("ending")) + Number(page.get("others_ending")) > 0 ? ["刪掉後，那幾場會一直顯示「進行中」，要再進那一場按「結束面試」。"] : [])
  ].join(""), "cancel", "anyway");
}
else if (page.has("out")) {
  const left = page.get("out"), why = [];
  const untold = left === "token" || left === "both";
  if (untold) why.push("網站上的那張憑證最晚 30 天到期。不放心的話，請公司管理員在「成員」先停用這個帳號，停用後馬上不能用。到期前重新啟用的話，那張又能用，所以要停到到期為止。");
  if (left === "both") why.push("這個視窗裡的網頁登入也清不掉，最晚 12 小時到期；請先關掉 OpenSaid，再打開確認要重新登入。");
  if (left === "cookie") why.push("這個視窗裡的網頁登入清不掉，但是已經失效，不能再用。");
  show([untold ? "已在這台電腦登出，但沒能通知公司網站。" : "已經登出這台電腦。", ...why].join(""), "in");
} else open(location.search === "?failed" ? "這次登入沒有成功，連結可能過期了。請再登入一次。" : undefined);
