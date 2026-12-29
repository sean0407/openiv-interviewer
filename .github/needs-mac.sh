#!/usr/bin/env bash
# 這次的改動要不要在 Mac 上測？把 mac=true 或 mac=false 寫進 $GITHUB_OUTPUT。
# 改到的全部都在下面的清單裡，或合併後和測過的完全一樣，才不用；拿不準就要。
# 比的是這個分支和它要併入的分支之間的全部差異，不是最後一次推送。
# 推送之後才開 PR，或 PR 改了要併入的分支，不會重新判斷：合併前用「Re-run all jobs」。
# 這支程式與清單由 .github/test-needs-mac.py 檢查。

# Mac 的編譯與測試都不讀的檔案：網站、資料庫、文件。
# desktop/ 裡只有 PACKAGES.md 不讀；REAL-DEVICE.md 會被測試讀，不能放進來。
UNRELATED=(
  'app/*' 'components/*' 'core/*' 'db/*' 'docs/*' 'public/*' 'scripts/*' 'tests/*'
  AGENTS.md CLAUDE.md CONTRACT.md .env.example instrumentation.ts next-env.d.ts next.config.mjs
  package.json package-lock.json proxy.ts tsconfig.json desktop/PACKAGES.md
)
# 清單裡的檔案若有這些字，Mac 還是要測；現在沒有。
WORDS=

# test.yml 裡在 Mac 上跑的工作，全部。
MACS=(desktop-mac)

set -uo pipefail
export LC_ALL=C

work=$(mktemp -d) || exit 1
answer=
# 不管怎麼結束都要有答案；沒有理由不測，就測。
finish() {
  [ -n "$answer" ] || { answer=true; echo "要在 Mac 上測：這支程式提早結束"; }
  echo "mac=$answer" >> "$GITHUB_OUTPUT" || exit 1
  rm -rf "$work"
  exit 0
}
trap finish EXIT
runs() {
  answer=true
  printf '要在 Mac 上測：%s' "$1"
  [ $# = 1 ] || printf ' (%q)' "$2"
  echo
  exit
}

# 連結與子模組指向別處。全是 0 代表之前或之後沒有這個檔案。
regular() {
  case $1 in 100644 | 100755 | 000000) return 0 ;; esac
  return 1
}

# 清單怎麼寫都一樣要測的。
always() {
  case $1 in
    .github/* | *.sh | Cargo.toml | */Cargo.toml | Cargo.lock | */Cargo.lock | build.rs | */build.rs) return 0 ;;
  esac
  return 1
}

listed() {
  local pattern
  for pattern in "${UNRELATED[@]}"; do
    # shellcheck disable=SC2053 # 這是樣式，* 也包含 /
    [[ $1 == $pattern ]] && return 0
  done
  return 1
}

# 舊的和新的內容都沒有那些字。
clean() {
  [ -n "$WORDS" ] || return 0
  [[ $1 =~ ^0+$ ]] && return 0
  git cat-file blob "$1" > "$work/blob" || return 1
  grep -aqiE -- "$WORDS" "$work/blob"
  [ $? = 1 ]
}

# 兩個分支分開以後的全部改動。不認改名：新舊兩個名字都算。
compare() {
  local base=$1 common meta path was is old new rest some=
  git rev-parse --verify --quiet "refs/remotes/origin/$base^{commit}" > /dev/null || runs "沒有這個分支" "$base"
  common=$(git merge-base --all "refs/remotes/origin/$base" HEAD) || runs "沒有共同的起點" "$base"
  [[ $common =~ ^[0-9a-f]+$ ]] || runs "共同的起點不是剛好一個" "$base"
  printf '和 %q 比：%s..%s\n' "$base" "$common" "$GITHUB_SHA"
  git diff-tree -r -z --raw --full-index --no-renames "$common" HEAD > "$work/changes" || runs "列不出改動"
  while IFS= read -r -d '' meta; do
    IFS= read -r -d '' path || runs "看不懂的改動清單"
    read -r was is old new rest <<< "${meta#:}"
    { [ -n "$path" ] && [ -n "$rest" ]; } || runs "看不懂的改動清單"
    always "$path" && runs "改到這個一律要測" "$path"
    listed "$path" || runs "這個可能有關" "$path"
    { regular "$was" && regular "$is"; } || runs "不是一般檔案" "$path"
    { clean "$old" && clean "$new"; } || runs "有測試會找的字" "$path"
    some=1
  done < "$work/changes"
  [ -n "$some" ] || runs "沒有差別" "$base"
}

# 這個分支開著的 PR，放進 `count` 與 `pulls`。
ask() {
  # 先寫有幾個，少了才看得出來。
  gh api --method GET "repos/$GITHUB_REPOSITORY/pulls" -f state=open -f "head=${GITHUB_REPOSITORY%%/*}:$branch" -f per_page=100 \
    --jq 'if type == "array" then length, (.[] | "\(.head.repo.full_name) \(.head.ref) \(.base.ref)") else error("no list") end' \
    > "$work/pulls" || runs "問不到 PR"
  { IFS= read -r count && mapfile -t pulls; } < "$work/pulls" || runs "看不懂的 PR 清單"
  { [[ $count =~ ^[0-9]{1,2}$ ]] && [ "$count" = "${#pulls[@]}" ]; } || runs "看不懂的 PR 清單"
}

# 合併後的內容和合併前測過的完全一樣，就不用再測一次。只有查得到那次每個 Mac 工作都
# 真的成功才算；沒有答案、答案怪怪的，都照平常判斷。
tested() {
  local tree parent parents id ids passed
  read -r -a parents <<< "$(git rev-list --parents -n 1 HEAD)"
  [ "${#parents[@]}" -ge 3 ] || return 1
  tree=$(git rev-parse --verify --quiet 'HEAD^{tree}') || return 1
  for parent in "${parents[@]:1}"; do
    [ "$(git rev-parse --verify --quiet "$parent^{tree}")" = "$tree" ] || continue
    ids=$(P=$parent gh api --method GET "repos/$GITHUB_REPOSITORY/actions/workflows/test.yml/runs" \
      -f "head_sha=$parent" -f event=push -f status=success -f per_page=100 \
      --jq '.workflow_runs[] | select(.head_sha == env.P and .event == "push" and .status == "completed" and .conclusion == "success"
        and .path == ".github/workflows/test.yml" and .head_repository.full_name == env.GITHUB_REPOSITORY) | .id') || continue
    for id in $ids; do
      [[ $id =~ ^[0-9]+$ ]] || continue
      # shellcheck disable=SC2016 # $all 與 $name 是 jq 的
      passed=$(M="${MACS[*]}" gh api --method GET "repos/$GITHUB_REPOSITORY/actions/runs/$id/jobs" -f filter=latest -f per_page=100 \
        --jq '.jobs as $all | .total_count == ($all | length) and (env.M | split(" ") | length > 0 and all(.[]; . as $name
          | [$all[] | select(.name == $name) | "\(.status) \(.conclusion)"] == ["completed success"]))') || continue
      [ "$passed" = true ] || continue
      printf '合併後的內容和 %s 完全一樣，它在第 %s 次執行已在 Mac 上測過\n' "$parent" "$id"
      return 0
    done
  done
  return 1
}

[ "${GITHUB_RUN_ATTEMPT:-}" = 1 ] || runs "人工整個重跑"
[ -n "${DEFAULT_BRANCH:-}" ] || runs "不知道預設分支"
[ "$(git rev-parse --is-shallow-repository)" = false ] || runs "歷史不完整"
[ "$(git rev-parse HEAD)" = "${GITHUB_SHA:-}" ] || runs "不是這次的提交"

bases=()
case ${GITHUB_EVENT_NAME:-} in
  pull_request)
    [ -n "${GITHUB_BASE_REF:-}" ] || runs "不知道要併入哪裡"
    bases=("$GITHUB_BASE_REF")
    ;;
  push)
    [[ ${GITHUB_REF:-} == refs/heads/?* ]] || runs "不是分支"
    branch=${GITHUB_REF#refs/heads/}
    [ "$branch" != "$DEFAULT_BRANCH" ] || runs "預設分支一律測"
    if tested; then answer=false; exit; fi
    # PR 常在推送後幾秒才開：最多問一分鐘。
    # 就算和預設分支比起來用不到 Mac，也不能省掉這段等待：它可能要併入別的分支，
    # 在那裡把 Mac 的改動還原，或帶進新的。
    for ((left = 6; ; left--)); do
      ask
      if [ "$count" != 0 ] || [ "$left" = 0 ]; then break; fi
      echo "還沒有 PR：10 秒後再問"
      sleep 10
    done
    for pull in "${pulls[@]}"; do
      read -r repo head base rest <<< "$pull"
      { [ "$repo" = "$GITHUB_REPOSITORY" ] && [ "$head" = "$branch" ] && [ -n "$base" ] && [ -z "$rest" ]; } || runs "看不懂的 PR"
      bases+=("$base")
    done
    [ "$count" != 0 ] || bases=("$DEFAULT_BRANCH")
    ;;
  *) runs "不是推送也不是 PR" ;;
esac

for base in "${bases[@]}"; do compare "$base"; done
answer=false
printf '不用 Mac：改到的都和它無關\n'
