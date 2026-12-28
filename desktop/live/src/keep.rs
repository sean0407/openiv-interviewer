//! 還沒存到公司的句子放在這台電腦的一個加密檔。
use std::fs::{File, OpenOptions, remove_file, rename};
use std::io::Write;
use std::path::PathBuf;

use anyhow::anyhow;
use chacha20poly1305::{KeyInit, XChaCha20Poly1305, XNonce, aead::Aead};

use crate::Keep;

const NONCE: usize = 24;

pub struct FileKeep { path: PathBuf, new: PathBuf, cipher: XChaCha20Poly1305 }

impl FileKeep {
    pub fn new(path: impl Into<PathBuf>, key: [u8; 32]) -> FileKeep {
        let path = path.into();
        FileKeep { new: path.with_extension("new"), path, cipher: XChaCha20Poly1305::new(&key.into()) }
    }
    fn write(&self, bytes: &[u8]) -> anyhow::Result<()> {
        let mut nonce = [0; NONCE];
        getrandom::fill(&mut nonce).map_err(|e| anyhow!("{e}"))?;
        let sealed = self.cipher.encrypt(&XNonce::from(nonce), bytes).map_err(|_| anyhow!("加密失敗"))?;
        // 上次寫到一半的不能沿用，權限可能不對
        let _ = remove_file(&self.new);
        let mut f = private(&self.new)?;
        f.write_all(&nonce)?;
        f.write_all(&sealed)?;
        f.sync_all()?;
        Ok(rename(&self.new, &self.path)?)
    }
}

/// 拿不到金鑰：什麼都不寫，也不碰上次留下的檔案，下次拿得到金鑰還讀得出來；只有登出時刪
pub struct NoKey(PathBuf);
impl NoKey { pub fn new(path: impl Into<PathBuf>) -> NoKey { NoKey(path.into()) } }
impl Keep for NoKey {
    fn ready(&self) -> bool { false }
    fn load(&mut self) -> Option<Vec<u8>> { None }
    fn save(&mut self, _: &[u8]) -> anyhow::Result<()> { Err(anyhow!("no key")) }
    fn clear(&mut self) {}
    fn wipe(&mut self) { for f in [&self.0, &self.0.with_extension("new")] { let _ = remove_file(f); } }
}

/// 只有本人能讀
fn private(path: &PathBuf) -> std::io::Result<File> {
    let mut o = OpenOptions::new();
    o.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut o, 0o600);
    o.open(path)
}

impl Keep for FileKeep {
    fn load(&mut self) -> Option<Vec<u8>> {
        // 上次寫到一半就關掉的：沒有人會讀，不能留著
        let _ = remove_file(&self.new);
        let all = std::fs::read(&self.path).ok()?;
        let (nonce, sealed) = all.split_first_chunk::<NONCE>()?;
        self.cipher.decrypt(&XNonce::from(*nonce), sealed).ok()
    }
    fn save(&mut self, bytes: &[u8]) -> anyhow::Result<()> { self.write(bytes).inspect_err(|_| drop(remove_file(&self.new))) }
    fn clear(&mut self) { for f in [&self.path, &self.new] { let _ = remove_file(f); } }
}
