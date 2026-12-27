// App 會叫：麥克風開著或正在關。停止收音是連結，App 看到就停，不會真的換頁
function listening(on) { document.getElementById("mic").hidden = !on; }
