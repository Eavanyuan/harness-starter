#!/usr/bin/env bash
# 一任务一工作树自测（scripts/lib/cli/worktree.mjs，方案 R1）。
#
# 这套测试的重点不是"能建树"，而是三件容易做错的事：
#   1. 去重：两个 project id 共用一个 dir 时必须只建一棵树（按 id 建等于同分支签出两次，git 会拒）；
#   2. 归属：脏文件不在 todos[].files 里要报出来，但 .ai/ 下的不算越界（状态本来就随时可写）；
#   3. 收尾：drop 只删自己算得出名字的那条，绝不碰主工作树，且不删分支。
#
# 用法：bash test/worktree.test.sh
set -uo pipefail

HERE="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

ROOT="$TMP/proj"    # 假装这是装了 harness 的仓库（配置家）
REPO="$TMP/repo"    # 两个 project id 共用它
OTHER="$TMP/other"  # 第二个仓库

mkdir -p "$ROOT"

mkrepo() {
  git -c init.defaultBranch=main init -q "$1"
  printf 'x\n' > "$1/README.md"
  git -C "$1" add -A
  git -C "$1" -c user.email=t@example.com -c user.name=t commit -q -m init
}
mkrepo "$REPO"
mkrepo "$OTHER"

cat > "$ROOT/harness.config.json" <<'EOF'
{
  "worktrees": { "enabled": true, "root": "../wt", "branchPrefix": "task/" },
  "projects": [
    { "id": "backend", "dir": "../repo" },
    { "id": "frontend", "dir": "../repo" },
    { "id": "api", "dir": "../other" }
  ]
}
EOF

# CLI 的 worktree 动词固定按当前目录找配置，所以每次都要在 ROOT 里跑。
hw() { ( cd "$ROOT" && node "$HERE/scripts/harness-cli.mjs" worktree "$@" ); }

pass=0
fail=0
check() {
  if [ "$2" = "$3" ]; then
    printf "  \033[32m✓\033[0m %s\n" "$1"; pass=$((pass + 1))
  else
    printf "  \033[31m✗\033[0m %s  (期望 %s，实际 %s)\n" "$1" "$2" "$3"; fail=$((fail + 1))
  fi
}
exists() { if [ -d "$1" ]; then echo yes; else echo no; fi; }
isfile() { if [ -f "$1" ]; then echo yes; else echo no; fi; }

echo "== 1. 建树：按 dir 去重，两个 id 共用一个 dir 只建一棵 =="
OUT="$(hw ensure task-a 2>&1)"; RC=$?
check "ensure 成功" 0 "$RC"
check "共用 dir 的树已建立" yes "$(exists "$TMP/wt/task-a-repo")"
check "第二仓库的树已建立" yes "$(exists "$TMP/wt/task-a-other")"
check "树的数量 = 2（不是 3）" 2 "$(find "$TMP/wt" -maxdepth 1 -mindepth 1 -type d | wc -l | tr -d ' ')"
check "分支名按 prefix 派生" "task/task-a" "$(git -C "$TMP/wt/task-a-repo" rev-parse --abbrev-ref HEAD)"

echo "== 2. 幂等：再跑一次不该建第二棵 =="
OUT="$(hw ensure task-a 2>&1)"; RC=$?
check "重复 ensure 成功" 0 "$RC"
check "输出说明已存在" "yes" "$(echo "$OUT" | grep -q '已存在' && echo yes || echo no)"
check "树的数量仍是 2" 2 "$(find "$TMP/wt" -maxdepth 1 -mindepth 1 -type d | wc -l | tr -d ' ')"

echo "== 3. 干净树 → status 过 =="
check "干净工作树退出 0" 0 "$(hw status task-a >/dev/null 2>&1; echo $?)"

echo "== 4. 越界改动 → status 报出来并退 1 =="
printf 'y\n' > "$TMP/wt/task-a-repo/orphan.txt"
OUT="$(hw status task-a 2>&1)"; RC=$?
check "有越界改动退 1" 1 "$RC"
check "列出了越界文件" "yes" "$(echo "$OUT" | grep -q 'orphan.txt' && echo yes || echo no)"

echo "== 5. 改动登记进 todos[].files → 不再算越界 =="
mkdir -p "$ROOT/.ai/tasks/task-a"
cat > "$ROOT/.ai/tasks/task-a/state.json" <<'EOF'
{ "todos": [ { "id": "T1", "status": "doing", "files": ["orphan.txt"] } ] }
EOF
check "登记后退 0" 0 "$(hw status task-a >/dev/null 2>&1; echo $?)"

echo "== 6. .ai/ 下的改动永远不算越界（状态与证据随时可写）=="
rm -f "$TMP/wt/task-a-repo/orphan.txt"
mkdir -p "$TMP/wt/task-a-repo/.ai"
printf 'z\n' > "$TMP/wt/task-a-repo/.ai/note"
check "state 目录下的改动放行" 0 "$(hw status task-a >/dev/null 2>&1; echo $?)"
rm -rf "$TMP/wt/task-a-repo/.ai"

echo "== 7. 已有同名分支 → 挂上去，不强建 =="
git -C "$REPO" branch task/task-b
RC=0; OUT="$(hw ensure task-b 2>&1)" || RC=$?
check "分支已存在仍能建树" 0 "$RC"
check "落在既有分支上" "task/task-b" "$(git -C "$TMP/wt/task-b-repo" rev-parse --abbrev-ref HEAD)"

echo "== 8. drop --dry-run：只说不动 =="
hw drop task-a --dry-run >/dev/null 2>&1
check "dry-run 后树还在" yes "$(exists "$TMP/wt/task-a-repo")"

echo "== 9. drop：删树、留分支、不碰主工作树 =="
hw drop task-a >/dev/null 2>&1
check "树已移除" no "$(exists "$TMP/wt/task-a-repo")"
check "分支保留（合没合由人判）" "yes" "$(git -C "$REPO" rev-parse --verify -q task/task-a >/dev/null && echo yes || echo no)"
check "主工作树完好" "yes" "$(git -C "$REPO" rev-parse --verify -q HEAD >/dev/null && echo yes || echo no)"
check "主工作树没有被当成任务树删掉" yes "$(isfile "$REPO/README.md")"

echo "== 10. 脏树拒绝移除（除非 --force）=="
printf 'dirty\n' > "$TMP/wt/task-b-repo/dirty.txt"
RC=0; hw drop task-b >/dev/null 2>&1 || RC=$?
check "脏树默认不移除" 1 "$RC"
check "树还在" yes "$(exists "$TMP/wt/task-b-repo")"
hw drop task-b --force >/dev/null 2>&1
check "--force 后移除" no "$(exists "$TMP/wt/task-b-repo")"

echo "== 11. 未建的树 → status 退 3 =="
check "未建立退 3" 3 "$(hw status task-zzz >/dev/null 2>&1; echo $?)"

echo "== 12. 任务名带路径穿越 → 拒（树名由任务名派生）=="
RC=0; hw ensure "../../evil" >/dev/null 2>&1 || RC=$?
check "穿越名退 64" 64 "$RC"

echo "== 13. --json 输出可机读（close 后续要消费它）=="
hw ensure task-c >/dev/null 2>&1
OUT="$(hw status task-c --json 2>&1)"
check "json 里有 ok 字段" "yes" "$(echo "$OUT" | grep -q '"ok"' && echo yes || echo no)"
check "json 里有 violations 字段" "yes" "$(echo "$OUT" | grep -q '"violations"' && echo yes || echo no)"

echo "== 14. list 只列根下的任务树 =="
OUT="$(hw list 2>&1)"
check "list 列出 task-c" "yes" "$(echo "$OUT" | grep -q 'task-c-repo' && echo yes || echo no)"

echo
printf "结果：%d 通过，%d 失败\n" "$pass" "$fail"
[ "$fail" -eq 0 ] || exit 1
