/// 自己的網站叫得動的指令。build.rs 與權限都用這兩張表；要加先改 CONTRACT.md 與 tests/shell.rs
pub const SITE: [&str; 12] = [
    "live_state", "live_check", "live_ask", "live_start", "live_stop", "live_end", "live_speaking", "live_fix", "live_lang", "desk_sign_in", "desk_settings", "desk_discard",
];
/// App 自己的本機頁叫得動的
pub const LOCAL: [&str; 3] = ["desk_open", "desk_sign_in", "desk_sign_out"];
pub const COMMANDS: [&str; 14] = [
    "live_state", "live_check", "live_ask", "live_start", "live_stop", "live_end", "live_speaking", "live_fix", "live_lang", "desk_sign_in", "desk_settings", "desk_open", "desk_sign_out", "desk_discard",
];
