#!/usr/bin/env python3
"""產生 app/ui/licenses.html（App 裡看得到的開源授權清單）。在任何地方執行：python3 desktop/licenses.py
只讀 Cargo.lock、cargo metadata 與本機已下載的原始碼，不連網；只用 Python 內建的東西。
授權全文照抄套件附的檔案；套件沒附的，用 licenses-upstream/ 裡從官方來源取回的（來源與提交記在 sources.json），
再沒有就寫明原因，不代寫。"""
import html
import json
import os
import re
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
OUT = HERE / "app/ui/licenses.html"
UPSTREAM = HERE / "licenses-upstream"
# 會出貨的平台；和 app/tests/licenses.rs 一樣
TARGETS = {
    "aarch64-apple-darwin": "Mac",
    "x86_64-apple-darwin": "Mac",
    "x86_64-pc-windows-msvc": "Windows",
    "aarch64-pc-windows-msvc": "Windows",
}
# 多選一時，排前面的先用
PREFER = ["MIT", "Apache-2.0", "Zlib", "ISC", "BSD-3-Clause", "0BSD", "Unicode-3.0", "Unlicense", "MIT-0", "CC0-1.0", "CDLA-Permissive-2.0", "MPL-2.0"]
# 檔名裡認得出是哪一種授權的
NAMED = {"MIT": r"(?<![0-9A-Z])MIT(?!-0)", "Apache-2.0": "APACHE", "Zlib": "ZLIB", "0BSD": "0BSD", "Unlicense": "UNLICENSE"}


def cargo(*args):
    exe = os.environ.get("CARGO") or str(Path.home() / ".cargo/bin/cargo")
    if not os.path.exists(exe):
        exe = "cargo"
    return subprocess.run([exe, *args, "--offline", "--locked"], cwd=HERE, check=True, capture_output=True, text=True).stdout


def choose(expression, prefer=PREFER):
    """回傳要採用的授權（AND 的每一段都要，OR 挑一個）。"""
    words = re.findall(r"\(|\)|[^\s()]+", expression.replace("/", " OR "))

    def either():
        picks = [both()]
        while words and words[0] == "OR":
            words.pop(0)
            picks.append(both())
        return min(picks, key=lambda p: max(prefer.index(i) for i in p))

    def both():
        got = one()
        while words and words[0] == "AND":
            words.pop(0)
            got += [i for i in one() if i not in got]
        return got

    def one():
        word = words.pop(0)
        if word == "(":
            inside = either()
            words.pop(0)
            return inside
        if word not in PREFER:
            sys.exit(f"沒看過的授權：{expression}。先確認能不能出貨，再加進 licenses.py 和 app/tests/licenses.rs")
        return [word]

    return either()


def shipped():
    """(名稱, 版本) → 平台。不含只在測試、編譯時用的（含 proc-macro）。"""
    found = {}
    for target, platform in TARGETS.items():
        out = cargo("tree", "-p", "opensaid-app", "--target", target, "-e", "normal,no-proc-macro", "--prefix", "none", "-f", "{p}")
        for line in out.splitlines():
            name, version = line.split()[:2]
            found.setdefault((name, version.lstrip("v")), set()).add(platform)
    return found


def texts_of(folder, chosen):
    """套件裡附的授權檔。多選一的只放採用的那一種，NOTICE、COPYRIGHT 一定放。"""
    files = []
    for root, dirs, names in os.walk(folder):
        dirs[:] = sorted(d for d in dirs if d not in {"target", "tests", "benches", "examples"})
        for name in sorted(names):
            if re.match(r"(licen[cs]e|copying|copyright|notice|unlicense)", name, re.I) and not name.endswith((".rs", ".spdx")):
                files.append(Path(root) / name)
    top = [f for f in files if f.parent == folder]
    ids = lambda f: {i for i, pattern in NAMED.items() if re.search(pattern, f.name.upper())}
    wanted = [f for f in top if ids(f) & set(chosen)]
    # 採用的每一種都找得到檔案，才拿掉沒採用的那幾份
    if set(chosen) <= {i for f in wanted for i in ids(f)}:
        files = [f for f in files if f not in top or f in wanted or not ids(f)]
    return [(f.relative_to(folder).as_posix(), f.read_text(encoding="utf-8", errors="replace").replace("\r\n", "\n").strip()) for f in files]


def upstream(name):
    return (UPSTREAM / name).read_text(encoding="utf-8").replace("\r\n", "\n").strip()


def main():
    sources = json.loads(upstream("sources.json"))
    meta = json.loads(cargo("metadata", "--format-version", "1"))
    packages = {(p["name"], p["version"]): p for p in meta["packages"]}
    sysroot = Path(subprocess.run([str(Path.home() / ".cargo/bin/rustc") if (Path.home() / ".cargo/bin/rustc").exists() else "rustc", "--print", "sysroot"], check=True, capture_output=True, text=True).stdout.strip())
    apache = (sysroot / "share/doc/rust/licenses/Apache-2.0.txt").read_text(encoding="utf-8").replace("\r\n", "\n").strip()

    texts, used_by = [], []

    def text_id(text, who):
        if text not in texts:
            texts.append(text)
            used_by.append([])
        n = texts.index(text)
        if who not in used_by[n]:
            used_by[n].append(who)
        return n + 1

    def link(url):
        return f'<a href="{html.escape(url)}">{html.escape(url)}</a>'

    def refs(files, who):
        return "、".join(f'<a href="#t{text_id(t, who)}">{html.escape(f)}</a>' for f, t in files)

    entries, missing, anonymous, mpl = [], [], [], []
    for (name, version), platforms in sorted(shipped().items()):
        p = packages[(name, version)]
        source = p["source"]
        if source is None:  # 我們自己的
            continue
        if not p["license"]:
            sys.exit(f"{name} {version} 沒有寫授權")
        chosen = choose(p["license"])
        who = f"{name} {version}"
        if source.startswith("registry+"):
            url = p["repository"] or f"https://crates.io/crates/{name}/{version}"
        else:
            url, commit = source.removeprefix("git+").split("#")
            url = f"{url.split('?')[0].removesuffix('.git')}/tree/{commit}"
        files = texts_of(Path(p["manifest_path"]).parent, chosen)
        if not files:  # 沒附授權檔的，能選 Apache-2.0 就選它：條款本身是固定的，不必知道版權人
            chosen = choose(p["license"], ["Apache-2.0", *(i for i in PREFER if i != "Apache-2.0")])
        lines = [f"授權：{html.escape(p['license'])}"]
        if p["license"] != " AND ".join(chosen):
            lines.append(f"採用：{' AND '.join(chosen)}")
        lines.append(f"平台：{'、'.join(sorted(platforms))}")
        lines.append(f"原始碼：{link(url)}")
        if "MPL-2.0" in chosen:
            if not source.startswith("registry+"):
                sys.exit(f"{who} 是 MPL-2.0 又不是從 crates.io 來的：改過沒有要人工確認")
            lines.append(f"這個版本的原始碼可從這裡取得：{link(f'https://crates.io/api/v1/crates/{name}/{version}/download')}。我們沒有修改過它，用的是 crates.io 發佈的原樣。")
            mpl.append(who)
        if files:
            lines.append(f"授權全文：{refs(files, who)}")
        else:
            src = sources.get(who)
            if not src:
                sys.exit(f"{who} 沒附授權檔：到官方庫取對應版本的授權檔，放進 licenses-upstream/ 並記在 sources.json")
            where = f"取自官方庫 {link(src['url'])}（{src['fetched']} 取得）"
            if src["full"]:
                lines.append(f"套件沒附授權檔，{where}。")
                lines.append(f"授權全文：{refs([(src['file'], upstream(src['file']))], who)}")
            else:
                lines.append(f"套件沒附授權檔。官方庫的授權說明：{refs([(src['file'], upstream(src['file']))], who)}，{where}。")
                if "Apache-2.0" in chosen:
                    lines.append(f"授權全文：{refs([('Apache-2.0', apache)], who)}（Apache-2.0 標準條款；{src['reason']}）")
                    anonymous.append(who)
                else:
                    lines.append(f"沒有全文：{src['reason']}。")
                    # 只多附聲明，不代表已經符合授權：仍然算沒有全文的
                    if not (src.get("later") and src.get("before")):
                        sys.exit(f"{who} 沒有全文：先查官方庫後來有沒有補、有沒有前身專案，記在 sources.json")
                    late = src["later"]
                    lines.append(f"官方庫後來補上的全文（我們用的版本發布時沒有附）：{refs([(late['file'], upstream(late['file']))], who)}，取自 {link(late['url'])}（{late['fetched']} 取得）。")
                    for old in src["before"]:
                        lines.append(f"改自前身專案 {link(old['project'])}" + (f"，它的授權聲明：{refs([(old['file'], upstream(old['file']))], who)}，取自 {link(old['url'])}（{old['fetched']} 取得）。" if "file" in old else f"；它最後發布的 {html.escape(old['checked'])} 是 MIT，套件裡沒有附授權檔。"))
                    lines.append(f"前身是哪些，依官方庫的說明 {link(src['before_from'])}。")
                    missing.append(who)
        entries.append((who, p["license"], " AND ".join(chosen), lines))

    # 不在 Cargo.lock 裡、但也包進 App 的
    extra = [
        ("Rust 標準函式庫", ["授權：MIT OR Apache-2.0", "採用：Apache-2.0", "平台：Mac、Windows", f"原始碼：{link('https://github.com/rust-lang/rust')}", f"授權全文：{refs([('Apache-2.0', apache)], 'Rust 標準函式庫')}"]),
    ]
    if any(n == "webview2-com-sys" for n, _ in shipped()):
        src = sources["Microsoft WebView2 Loader"]
        if src["for"] not in {f"{n} {v}" for n, v in shipped()}:
            sys.exit("webview2-com-sys 換版本了：查它用的 WebView2 SDK 版本，更新 licenses-upstream/")
        extra.append(("Microsoft WebView2 Loader", ["授權：BSD-3-Clause", f"版本：{src['version']}", "平台：Windows", "由 webview2-com-sys 附的二進位檔連進程式。", f"取自微軟的官方套件 {link(src['url'])}（{src['fetched']} 取得）", f"授權全文：{refs([('LICENSE', upstream(src['file']))], 'Microsoft WebView2 Loader')}"]))

    def item(title, attrs, lines):
        return f"<li{attrs}><h3>{html.escape(title)}</h3>" + "".join(f"<p>{line}</p>" for line in lines) + "</li>"

    out = [
        "<!doctype html>",
        '<html lang="zh-Hant">',
        '<meta charset="utf-8">',
        '<meta name="viewport" content="width=device-width">',
        "<title>開放原始碼授權 — OpenSaid</title>",
        '<link rel="stylesheet" href="style.css">',
        '<body class="licenses">',
        "<main>",
        "<!-- 由 desktop/licenses.py 產生，不要手改 -->",
        '<p><a href="index.html">← 返回</a></p>',
        '<section id="mic" role="status" hidden><strong>正在收音</strong><a id="stop" class="button" href="stop" draggable="false">停止收音</a></section>',
        "<h1>開放原始碼授權</h1>",
        "<p>這個 App 用了下列開放原始碼軟體。授權全文在頁面下半部。</p>",
        "<p>語音辨識用的是 macOS 內建的 Speech 框架；App 沒有附任何語音模型或第三方語音函式庫。收音與呼叫辨識的程式是 interview-audio（見清單）。</p>",
        f"<p>MPL-2.0 的套件：{'、'.join(mpl) or '無'}。</p>",
        f"<p>發布時沒有附授權全文的套件（{len(missing)} 個，原因見清單）：{'、'.join(missing) or '無'}。</p>",
        f"<p>只有標準條款、官方來源沒有寫版權人的套件（{len(anonymous)} 個）：{'、'.join(anonymous) or '無'}。</p>",
        "<h2>套件</h2>",
        "<ul>",
        *[item(who, f' data-crate="{who}" data-license="{html.escape(lic)}" data-chosen="{chosen}"', lines) for who, lic, chosen, lines in entries],
        *[item(title, "", lines) for title, lines in extra],
        "</ul>",
        "<h2>授權全文</h2>",
    ]
    for n, (text, who) in enumerate(zip(texts, used_by), 1):
        out.append(f'<section id="t{n}"><h3>全文 {n}</h3><p>用於：{html.escape("、".join(who))}</p><pre>{html.escape(text)}</pre></section>')
    out += ["</main>", '<script src="mic.js"></script>', "</body>", "</html>", ""]
    OUT.write_text("\n".join(out), encoding="utf-8", newline="\n")
    print(f"{OUT.relative_to(HERE.parent)}：{len(entries)} 個套件、{len(texts)} 份全文、{len(missing)} 個沒有全文、{len(anonymous)} 個沒有版權人、MPL：{'、'.join(mpl)}、{OUT.stat().st_size // 1024} KB")


if __name__ == "__main__":
    main()
