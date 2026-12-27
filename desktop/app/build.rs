//! 每個指令產生一條權限；沒有列在這裡的，網頁一律叫不動。
#[allow(dead_code)]
mod commands { include!("src/commands.rs"); }

fn main() {
    println!("cargo:rerun-if-changed=src/commands.rs");
    let manifest = tauri_build::AppManifest::new().commands(&commands::COMMANDS);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(manifest)).expect("tauri-build");
}
