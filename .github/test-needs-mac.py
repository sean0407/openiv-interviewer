#!/usr/bin/env python3
# 在假的專案裡檢查 needs-mac.sh，檢查清單和 Mac 會讀的檔案有沒有重疊，也檢查外面的流程。
import itertools
import json
import os
import re
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SCRIPT = ROOT / ".github/needs-mac.sh"
# 假專案的檔案：清單有的、清單沒有的、還有更多一定要測 Mac 的。
LISTED = "docs/a.md"
ALSO_LISTED = ["app/jobs/[id]/page.tsx", "core/db.ts", "db/1.sql", "tests/a.test.ts", "CONTRACT.md", "package.json", "desktop/PACKAGES.md"]
MAC = "desktop/app/src/main.rs"
MATTER = ["desktop/REAL-DEVICE.md", "desktop/new.md", "desktop/licenses.py", "desktop/app/ui/main.js", "app/Cargo.toml", "app/Cargo.lock", "tests/build.rs", "scripts/a.sh", ".github/a.md", "Cargo.toml", ".cargo/config.toml", "rust-toolchain.toml", "new.md"]
# 見那支程式的 WORDS。
WORDS = []
# 這個專案的檔案：清單裡的一個，和絕對不能進清單的。
REAL_LISTED = "desktop/PACKAGES.md"
NEVER = ["desktop/REAL-DEVICE.md", "desktop/licenses-upstream/objc2-LICENSE.md"]
# Mac 的程式在哪裡、其中一個檔案、它的套件。
MAC_FILES, NOT_MAC = ("desktop/",), ()
CODE_AT, PACKAGE = "desktop/app/src/lib.rs", "desktop/app"
# 看過、其實是別的東西的名字；以及誰用了幾次專案的資料夾。
FINE = []
FOLDER = {"desktop/app/tests/licenses.rs": 1}
MAC_JOBS = {"desktop-mac"}

# ANSWER 每一行是一次的答案，最後一行給之後的每一次。
GH = """#!/usr/bin/env bash
echo asked >> "$HOME/calls"
n=$(grep -c asked "$HOME/calls")
mapfile -t all <<< "${ANSWER:-}"
ANSWER=${all[n > ${#all[@]} ? ${#all[@]} - 1 : n - 1]}
[ "${ANSWER:-}" != fails ] || { echo '{"message":"no"}'; exit 1; }
[[ " $* " == *" repos/o/r/pulls "* && " $* " == *" state=open "* && " $* " == *" head=o:$BRANCH "* && " $* " == *" per_page=100 "* ]] || exit 1
while [ "$1" != --jq ]; do shift; done
[ "${ANSWER:-}" != cut ] || { printf '2\\no/r %s main\\n' "$BRANCH"; exit; }
printf %s "$ANSWER" | jq -r "$2"
"""


def pulls(*bases, head="work", repo="o/r"):
    return json.dumps([{"head": {"ref": head, "repo": {"full_name": repo}}, "base": {"ref": b}} for b in bases])


class Decides(unittest.TestCase):
    """在自己的假專案裡跑那支程式，`gh` 也是假的。"""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        top = Path(self.tmp.name)
        (top / "bin").mkdir()
        (top / "bin/gh").write_text(GH)
        (top / "bin/gh").chmod(0o755)
        # 不會真的等。
        (top / "bin/sleep").write_text('#!/bin/sh\necho "slept $*" >> "$HOME/calls"\n')
        (top / "bin/sleep").chmod(0o755)
        self.top, self.dir = top, top / "repo"
        self.env = {"PATH": f"{top}/bin:{os.environ['PATH']}", "HOME": str(top), "GIT_CONFIG_NOSYSTEM": "1",
                    "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@example.com", "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@example.com"}
        self.dir.mkdir()
        self.count = 0
        self.git("init", "-q", "-b", "work")
        for f in (LISTED, MAC, "Cargo.toml"):
            self.write(f, f"{f} at first\n" * 20)
        self.commit()
        self.target("main")

    def git(self, *args):
        return subprocess.run(["git", *args], cwd=self.dir, env=self.env, check=True, capture_output=True, text=True).stdout.strip()

    def write(self, path, text="new\n"):
        p = self.dir / path
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(text if isinstance(text, bytes) else text.encode())

    def commit(self):
        self.git("add", "-A")
        self.git("commit", "-q", "--allow-empty", "-m", "x")

    def change(self, *paths):
        for p in paths:
            self.count += 1
            self.write(p, f"changed {self.count}\n")
        self.commit()

    def target(self, name, at="HEAD"):
        self.git("update-ref", f"refs/remotes/origin/{name}", at)

    def answer(self, script=SCRIPT, **more):
        out = self.top / "out"
        out.write_text("")
        (self.top / "calls").write_text("")
        env = {**self.env, "GITHUB_OUTPUT": str(out), "GITHUB_EVENT_NAME": "push", "GITHUB_REF": "refs/heads/work", "GITHUB_REPOSITORY": "o/r",
               "GITHUB_RUN_ATTEMPT": "1", "GITHUB_SHA": self.git("rev-parse", "HEAD"), "DEFAULT_BRANCH": "main", "ANSWER": "[]", "BRANCH": "work", **more}
        r = subprocess.run([str(script)], cwd=self.dir, env={k: v for k, v in env.items() if v is not None}, capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.said = r.stdout + r.stderr
        self.calls = (self.top / "calls").read_text().splitlines()
        self.assertIn(out.read_text(), ("mac=true\n", "mac=false\n"), self.said)
        return out.read_text() == "mac=true\n"

    def runs(self, **more):
        self.assertTrue(self.answer(**more), self.said)

    def skips(self, **more):
        self.assertFalse(self.answer(**more), self.said)

    def test_only_listed_files(self):
        self.change(LISTED, *ALSO_LISTED)
        self.skips()
        self.assertRegex(self.said, rf"main.*{self.git('rev-parse', 'HEAD~1')}\.\.{self.git('rev-parse', 'HEAD')}")

    def test_a_mac_file(self):
        self.change(LISTED, MAC)
        self.runs()

    def test_each_file_that_matters(self):
        start = self.git("rev-parse", "HEAD")
        for f in MATTER:
            with self.subTest(f):
                self.git("reset", "-q", "--hard", start)
                self.change(LISTED, f)
                self.runs()

    def test_some_need_it_whatever_the_list_says(self):
        wide = self.top / "wide.sh"
        wide.write_text(SCRIPT.read_text().replace("\nWORDS=", "\nUNRELATED=('*')\nWORDS=", 1))
        wide.chmod(0o755)
        self.change("x/y.rs")
        self.skips(script=wide)
        start = self.git("rev-parse", "HEAD")
        for f in ("Cargo.toml", "a/Cargo.toml", "Cargo.lock", "a/Cargo.lock", "build.rs", "a/build.rs", "a/b.sh", "b.sh", ".github/a/b.md"):
            with self.subTest(f):
                self.git("reset", "-q", "--hard", start)
                self.change(f)
                self.runs(script=wide)

    def test_a_mac_change_and_then_a_document(self):
        self.change(MAC)
        self.runs()
        self.change(LISTED)
        self.runs()

    def test_the_target_of_the_pull_request_counts(self):
        self.change(MAC)
        self.target("next")
        self.change(LISTED)
        self.runs()
        self.skips(ANSWER=pulls("next"))
        # 每一個 PR 都同意才算。
        self.runs(ANSWER=pulls("next", "main"))
        self.runs(ANSWER=pulls("main", "next"))

    def test_a_pull_request_that_comes_later(self):
        self.change(MAC)
        self.target("next")
        self.change(LISTED)
        again = ["slept 10", "asked"]
        self.skips(ANSWER="[]\n[]\n" + pulls("next"))
        self.assertEqual(self.calls, ["asked"] + again * 2)
        # 一次就有：不用等。
        self.skips(ANSWER=pulls("next"))
        self.assertEqual(self.calls, ["asked"])
        # 一直沒有：一分鐘後用預設分支。
        self.runs()
        self.assertEqual(self.calls, ["asked"] + again * 6)
        self.target("main", "origin/next")
        self.skips()
        self.assertEqual(self.calls, ["asked"] + again * 6)
        for bad in ("fails", "cut", "{}"):
            self.runs(ANSWER=f"[]\n{bad}\n[]")
            self.assertEqual(self.calls, ["asked"] + again, bad)

    def test_nothing_against_the_default_branch_but_against_the_target(self):
        """為什麼這時候也要等。"""
        old = self.git("rev-parse", "HEAD")
        self.change(MAC)
        self.target("next")
        # 把目標分支的改動還原。
        self.git("checkout", "-q", "origin/main", "--", MAC)
        self.change(LISTED)
        self.skips()
        self.runs(ANSWER="[]\n" + pulls("next"))
        # 帶進預設分支有、目標分支沒有的改動。
        self.target("next", old)
        self.git("checkout", "-q", "--detach", old)
        self.change(MAC)
        self.target("main")
        self.change(LISTED)
        self.skips()
        self.runs(ANSWER="[]\n" + pulls("next"))

    def test_no_waiting_where_it_cant_matter(self):
        self.change(LISTED)
        self.runs(GITHUB_REF="refs/heads/main", BRANCH="main")
        self.assertEqual(self.calls, [])
        self.runs(GITHUB_RUN_ATTEMPT="2")
        self.assertEqual(self.calls, [])

    def test_the_target_went_on(self):
        self.change(LISTED)
        here = self.git("rev-parse", "HEAD")
        self.git("checkout", "-q", "--detach", "origin/main")
        self.change(MAC)
        self.target("main")
        self.git("checkout", "-q", "--detach", here)
        self.skips()
        self.git("merge", "-q", "-m", "x", "origin/main")
        self.skips()

    def test_the_default_branch_and_other_events(self):
        self.change(LISTED)
        self.runs(GITHUB_REF="refs/heads/main", BRANCH="main")
        self.runs(GITHUB_REF="refs/tags/v1", BRANCH="refs/tags/v1")
        self.runs(GITHUB_EVENT_NAME="workflow_dispatch")

    def test_run_again(self):
        self.change(LISTED)
        self.runs(GITHUB_RUN_ATTEMPT="2")
        self.runs(GITHUB_RUN_ATTEMPT="")

    def test_odd_answers(self):
        self.change(LISTED)
        self.skips(ANSWER=pulls("main"))
        for a in ("fails", "cut", "", "null", "{}", '{"message":"no"}', "[", "[{}]", pulls("gone"), pulls("main", head="other"),
                  pulls("main", repo="other/r"), pulls("main", ""), pulls(*["main"] * 100)):
            with self.subTest(a[:60]):
                self.runs(ANSWER=a)
        self.runs(DEFAULT_BRANCH="")
        self.runs(DEFAULT_BRANCH="gone")
        self.runs(GITHUB_SHA="0" * 40)

    def test_an_early_end(self):
        self.change(LISTED)
        self.runs(GITHUB_REPOSITORY=None)

    def test_no_change(self):
        self.runs()

    def test_odd_histories(self):
        self.change(LISTED)
        here = self.git("rev-parse", "HEAD")
        # 互相合併過：分開的點有兩個。
        self.git("checkout", "-q", "--detach", "origin/main")
        self.change(ALSO_LISTED[0])
        other = self.git("rev-parse", "HEAD")
        self.git("merge", "-q", "-m", "x", here)
        self.target("main")
        self.git("checkout", "-q", "--detach", here)
        self.git("merge", "-q", "-m", "x", other)
        self.change(LISTED)
        self.runs()
        self.git("checkout", "-q", "--orphan", "alone")
        self.change(LISTED)
        self.runs()

    def test_a_cut_history(self):
        self.change(LISTED)
        self.skips()
        (self.dir / ".git/shallow").write_text(self.git("rev-parse", "HEAD~1") + "\n")
        self.runs()

    def test_file_names(self):
        folder, kind = LISTED.rsplit("/", 1)[0], Path(LISTED).suffix
        self.change(*(f"{folder}/{n}{kind}" for n in ("two words", " a ", "two\nlines", "文件é", "-n", 'q"uo\'te', "$(touch pwned)`touch pwned`", "a\\b", "*", "\tt")))
        self.skips()
        self.assertFalse(list(self.dir.glob("**/pwned*")))
        start = self.git("rev-parse", "HEAD")
        for f in (f"src x\n{LISTED}", f"檔案/{LISTED}", f" {LISTED}"):
            with self.subTest(f):
                self.git("reset", "-q", "--hard", start)
                self.change(f)
                self.runs()

    def test_deleted_and_renamed(self):
        start = self.git("rev-parse", "HEAD")
        self.git("rm", "-q", LISTED)
        self.commit()
        self.skips()
        self.git("reset", "-q", "--hard", start)
        self.git("rm", "-q", MAC)
        self.commit()
        self.runs()
        self.git("reset", "-q", "--hard", start)
        (self.dir / ALSO_LISTED[0]).parent.mkdir(parents=True, exist_ok=True)
        self.git("mv", LISTED, ALSO_LISTED[0])
        self.commit()
        self.skips()
        for a, b in ((MAC, LISTED), (LISTED, MAC)):
            self.git("reset", "-q", "--hard", start)
            self.git("mv", "-f", a, b)
            self.commit()
            self.runs()

    def test_links(self):
        (self.dir / LISTED).unlink()
        (self.dir / LISTED).symlink_to("/etc/hosts")
        self.commit()
        self.runs()
        self.target("main")
        (self.dir / LISTED).unlink()
        self.change(LISTED)
        self.runs()

    @unittest.skipUnless(WORDS, "這裡沒有要找的字")
    def test_words_the_tests_look_for(self):
        start = self.git("rev-parse", "HEAD")
        for w in WORDS:
            for content in (f"a\nsee x{w}y\n", f"a\n{w.upper()}".encode() + b"\xff\n"):
                with self.subTest(w):
                    self.git("reset", "-q", "--hard", start)
                    self.target("main")
                    self.write(LISTED, content)
                    self.commit()
                    self.runs()
                    # 又拿掉了：之前有過。
                    self.target("main")
                    self.change(LISTED)
                    self.runs()

    def test_branch_names(self):
        self.change(LISTED)
        for name in ("a/b", "x$(touch${IFS}pwned)", "a;b'c\"d", "分支", "-n"):
            with self.subTest(name):
                self.skips(GITHUB_REF=f"refs/heads/{name}", BRANCH=name, ANSWER=pulls("main", head=name))
                self.target(name)
                self.runs(ANSWER=pulls(name))
        self.assertFalse(list(self.dir.glob("**/pwned*")))

    def test_a_pull_request_of_a_fork(self):
        self.change(MAC)
        self.target("next")
        self.change(LISTED)
        theirs = self.git("rev-parse", "HEAD")
        self.git("checkout", "-q", "--detach", "origin/next")
        self.git("merge", "-q", "--no-ff", "-m", "x", theirs)
        fork = {"GITHUB_EVENT_NAME": "pull_request", "GITHUB_REF": "refs/pull/1/merge", "ANSWER": "fails"}
        self.skips(GITHUB_BASE_REF="next", **fork)
        self.runs(GITHUB_BASE_REF="main", **fork)
        self.runs(GITHUB_BASE_REF="", **fork)


def code(text):
    """去掉 `//` 註解；可能在字串裡的留著。"""
    out = []
    for line in text.splitlines():
        for m in re.finditer(r"(?:^|(?<=\s))//", line):
            if re.sub(r"\\.|'\"'", "", line[:m.start()]).count('"') % 2 == 0:
                line = line[:m.start()]
                break
        out.append(line)
    return "\n".join(out)


class Listed(unittest.TestCase):
    """清單可以放什麼。"""

    def setUp(self):
        self.files = [f for f in subprocess.run(["git", "ls-files", "-z"], cwd=ROOT, check=True, capture_output=True, text=True).stdout.split("\0") if f]
        # 直接用那支程式裡的清單，比法也一樣。
        ask = 'source <(sed "/^set -uo/,\\$d" "$1"); while IFS= read -r -d "" f; do for p in "${UNRELATED[@]}"; do [[ $f != $p ]] || { printf "%s\\0" "$f"; break; }; done; done'
        r = subprocess.run(["bash", "-c", ask, "-", str(SCRIPT)], input="".join(f + "\0" for f in self.files), check=True, capture_output=True, text=True)
        self.listed = {f for f in r.stdout.split("\0") if f}

    def test_the_list(self):
        self.assertIn(REAL_LISTED, self.listed)
        self.assertFalse(self.listed & set(NEVER), "Mac 會讀這些")

    def reads(self, files, listed, text):
        """Mac 會讀的檔案裡，哪些地方提到 `listed`：從檔案自己的資料夾、套件的資料夾算，或只寫檔名。
        程式自己拼出來的路徑看不出來，見 test_who_goes_through_folders。"""
        packages = {str(Path(f).parent) for f in files if Path(f).name == "Cargo.toml"}
        folders = {str(p) for f in listed for p in Path(f).parents if str(p) != "."}
        names = {}
        for f in listed:
            names.setdefault(Path(f).name, set()).add(Path(f).parent.name)
        found = []
        for f in files:
            if f in listed or not f.startswith(MAC_FILES) or f.startswith(NOT_MAC) or Path(f).suffix not in (".rs", ".swift", ".toml", ".json", ".sh", ".py", ".plist", ".yml", ".html", ".js"):
                continue
            now = "\n".join(l for l in text(f).splitlines() if not re.match(r"\s*(//|#(?!\[)|<!--)", l))
            if f.endswith((".rs", ".swift", ".js")):
                now = code(now)
            near = [str(Path(f).parent)] + [p for p in packages if p == "." or f.startswith(p + "/")]
            quoted = set(re.findall(r'"([^"\n]+)"', now))
            parts = {p for q in quoted for p in q.split("/")} | ({".."} if re.search(r"\.(parent|ancestors|pop)\(\)", now) else set())
            for word in quoted | set(re.findall(r"[^\s\"'`=:,;(){}<>|&]+", now)):
                word = word.removeprefix("$PWD/")
                if word.startswith("/") or word == "." or len(word) > 300:
                    continue
                for at in near:
                    to = os.path.normpath(os.path.join(at, word))
                    if to in listed or to in folders and word in quoted:
                        found.append(f"{f}: {word}")
                # 只有檔名時，程式裡也要有它資料夾的名字，或有往上層走，才算。
                if word in quoted and word in names and (names[word] | {".."}) & parts:
                    found.append(f"{f}: {word}")
        return sorted(set(found))

    def test_nothing_on_the_mac_reads_them(self):
        text = lambda f: (ROOT / f).read_text(errors="replace")
        found = [x for x in self.reads(self.files, self.listed, text) if x not in FINE]
        self.assertEqual(found, [], "每一行是「檔案: 名字」。那個檔案真的會讀清單裡的它，就把它移出 needs-mac.sh 的 UNRELATED；其實是別的東西，就把這一行加進 FINE")

    def test_the_search_finds_them(self):
        at = CODE_AT.rsplit("/", 1)[0]
        up = os.path.relpath(REAL_LISTED, at)
        package = os.path.relpath(REAL_LISTED, PACKAGE)
        folder, name = package.rsplit("/", 1) if "/" in package else (".", package)
        for says in (f'include_str!("{up}")', f'Path::new(env!("CARGO_MANIFEST_DIR")).join("{package}")', f'read(root.join("{Path(REAL_LISTED).parent.name}").join("{name}"))', f'read(here.parent().join("{name}"))', f'fs::read_dir(root.join("{folder}/"))' if folder != "." else f'include_bytes!("{up}")'):
            with self.subTest(says):
                files = [CODE_AT, REAL_LISTED, f"{PACKAGE}/Cargo.toml".removeprefix("./")]
                self.assertTrue(self.reads(files, {REAL_LISTED}, lambda f: says if f == CODE_AT else ""))
                for quiet in (f"// {says}", f"    let a = 1; // {says}"):
                    self.assertFalse(self.reads(files, {REAL_LISTED}, lambda f: quiet if f == CODE_AT else ""))
        self.assertFalse(self.reads(files, {REAL_LISTED}, lambda f: f'dir.join("{name}")' if f == CODE_AT else ""))

    def test_what_a_comment_is(self):
        for text, left in (("a() // b", "a() "), ("// b", ""), ('x("https://a") // b', 'x("https://a") '), ('x(" // b")', 'x(" // b")'), ('x("\\" // b")', 'x("\\" // b")'), ("x('\"') // b", "x('\"') ")):
            self.assertEqual(code(text), left)

    def test_who_goes_through_folders(self):
        """拿專案資料夾來用、後面沒接固定名稱的，什麼都可能讀到。"""
        found = {}
        for f in self.files:
            if f.startswith(MAC_FILES) and f.endswith(".rs"):
                n = len(re.findall(r'env!\("CARGO_MANIFEST_DIR"\)\)?(?!\)?\s*\.join\(")', code((ROOT / f).read_text())))
                if n:
                    found[f] = n
        self.assertEqual(found, FOLDER, "有檔案用 CARGO_MANIFEST_DIR 的次數變了。去看那裡：可能讀到 needs-mac.sh 清單裡的檔案，就把它移出 UNRELATED；再把新的次數寫進 FOLDER")


class Workflow(unittest.TestCase):
    """主機不一定有讀 YAML 的套件，所以照寫法看。"""

    def setUp(self):
        self.text = (ROOT / ".github/workflows/test.yml").read_text()
        parts = re.split(r"(?m)^  ([\w-]+):.*\n", self.text.split("\njobs:\n")[1])
        self.jobs = dict(zip(parts[1::2], parts[2::2]))

    def test_when_each_job_runs(self):
        """`all` 少了 always()，前面有工作失敗時它會被略過，而 GitHub 把略過當成通過。"""
        event = "github.event_name == 'push' || github.event.pull_request.head.repo.full_name != github.repository"
        for j, t in self.jobs.items():
            want = "needs.decide.outputs.mac == 'true'" if j in MAC_JOBS else f"always() && ({event})" if j == "all" else event
            self.assertEqual(re.findall(r"(?m)^    if: (.*)$", t), [want], f"test.yml 的工作 `{j}` 的 `if` 要剛好是這樣；規則真的改了才兩邊一起改")
        self.assertEqual(self.jobs["all"].count("if:"), 1, "`all` 的步驟不能略過：把步驟的 `if` 拿掉")
        for line in ("      mac: ${{ steps.mac.outputs.mac }}\n", "      - id: mac\n", "        run: .github/needs-mac.sh\n"):
            self.assertIn(line, self.jobs["decide"], "needs-mac.sh 的答案要從 `decide` 傳出來")

    def test_who_waits_for_the_answer(self):
        macs = {j for j, t in self.jobs.items() if "runs-on: macos" in t}
        self.assertEqual(macs, MAC_JOBS, "在 Mac 上跑的工作多了或少了：改 MAC_JOBS，還有 `all` 的 `needs` 與 `case`")
        for j, t in self.jobs.items():
            if j in macs:
                self.assertIn("    needs: decide\n    if: needs.decide.outputs.mac == 'true'\n", t)
            elif j != "all":
                self.assertNotIn("needs", t.replace("needs-mac", ""), j)
        self.assertNotIn("continue-on-error", self.text)

    def test_all_passes_only_if_all_did(self):
        job = self.jobs["all"]
        others = [j for j in self.jobs if j != "all"]
        self.assertEqual(re.search(r"needs: \[(.*)\]", job)[1].split(", "), others, "`all` 要等其他每一個工作，順序也一樣：改它的 `needs`")
        env = dict(re.findall(r"(?m)^          (\w+): \$\{\{ needs\.([\w.-]+) \}\}$", job))
        run = re.sub("(?m)^          ", "", job.split("run: |\n")[1])
        rest = [j for j in others if j != "decide"]
        results = ("success", "failure", "cancelled", "skipped")
        passed = []
        for mac in ("true", "false", ""):
            for each in itertools.product(results, repeat=len(others)):
                now = {f"{j}.result": r for j, r in zip(others, each)} | {"decide.outputs.mac": mac}
                r = subprocess.run(["bash", "-e", "-c", run], env={"PATH": os.environ["PATH"], **{k: now[v] for k, v in env.items()}}, capture_output=True)
                if r.returncode == 0:
                    passed.append(now)
        good = {f"{j}.result": "success" for j in others}
        self.assertEqual(passed, [good | {"decide.outputs.mac": "true"}, good | {"decide.outputs.mac": "false"} | {f"{j}.result": "skipped" for j in rest if j in MAC_JOBS}], "看 `all` 的 `env` 與 `case`：只有這兩種情況可以通過")

    def test_main_ends_no_run(self):
        self.assertIn("\n  group: test-${{ github.ref == 'refs/heads/main' && github.run_id || github.ref }}\n  cancel-in-progress: true\n", self.text)


if __name__ == "__main__":
    unittest.main()
