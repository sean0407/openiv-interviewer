// 本機頁：還沒登入、正在登入、連不上時才看得到。進得了網站時，App 會自己換到網站。
const { invoke } = window.__TAURI__.core;
const at = (id) => document.getElementById(id);
let timer;
function show(words, ...shown) {
  clearTimeout(timer);
  at("say").textContent = words;
  for (const id of ["check", "in", "again", "cancel", "out"]) at(id).hidden = !shown.includes(id);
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

const digits = /^\?wait=(\d{3})(\d{3})$/.exec(location.search);
if (digits) {
  at("check").textContent = `${digits[1]} ${digits[2]}`;
  show("瀏覽器已經打開。瀏覽器頁面上的數字要和這裡一樣，才按「數字一樣，允許登入」，再按「打開 OpenSaid」。", "check", "cancel");
  // 和 src/lib.rs 的 WAIT 一樣久
  timer = setTimeout(() => open("等太久了，這次登入已經取消。請再登入一次。"), 600_000);
} else open(location.search === "?failed" ? "這次登入沒有成功，連結可能過期了。請再登入一次。" : undefined);
