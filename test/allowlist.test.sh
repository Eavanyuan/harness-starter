#!/usr/bin/env bash
# 授权链检查（scripts/check-allowlist.mjs）自测。
#
# 全部在临时 git 仓库里造历史，不读本仓当前状态：本仓的放行条有自己的生命周期
# （到期自动失效、有人合法登记新行），拿活文件当基线会让用例随别人的改动随机变绿变红。
#
# 只测"判红"不够——脚本崩了也是红的。所以负向用例都要命中具体文案，
# 正向用例必须确认真的放行，notice 类用例必须看到那句 notice。
#
# 用法：bash test/allowlist.test.sh
set -uo pipefail

# 别继承父进程的 CI 标记：GitHub Actions / 多数 CI 都会导出 CI=true，而本套用例里
# 「本地降级」这一路正是靠"没有 CI"才走得通。不清理的话，本地全绿、CI 全红——
# 第一次推上去就撞上了（用例 8 两断言）。测试必须自己声明环境，不能靠外面发生了什么。
unset CI GITHUB_ACTIONS CONTINUOUS_INTEGRATION BUILD_NUMBER

HERE="$(cd "$(dirname "$0")/.." && pwd)"
SCRIPT="$HERE/scripts/check-allowlist.mjs"

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

REPO="$TMP/repo"
mkdir -p "$REPO/hooks" "$REPO/templates" "$REPO/docs"
# 用本仓真实配置：判据读的就是它。抄一份假配置只能证明"我自己写的配置我自己能读"，
# 配置键改名（writeGuards.protected）时这套用例会照样绿。
cp "$HERE/harness.config.json" "$REPO/harness.config.json"
printf 'seed\n' > "$REPO/hooks/guard_state.mjs"
printf 'seed\n' > "$REPO/templates/a.md"
printf 'seed\n' > "$REPO/docs/a.md"
# 放行条的基线内容必须是"只有注释"：非注释行会先被判成畸形行，notice 里多一条噪音，
# 于是"未见畸形行"这类断言失去意义。
printf '# 放行条（自测基线，无条目）\n' > "$REPO/hooks/write-allowlist.txt"

# 默认分支特意不叫 main/master：基线候选里有这两个名字，若仓库自带 main，
# "取不到基线"的两个用例就会悄悄取到 main 然后判绿，等于没测。
git -c init.defaultBranch=work init -q "$REPO"
G() { git -C "$REPO" -c user.email=selftest@example.com -c user.name=selftest "$@"; }
G add -A >/dev/null 2>&1
G commit -qm base >/dev/null 2>&1
BASE="$(G rev-parse HEAD)"

ALLOW="$REPO/hooks/write-allowlist.txt"

# 不能靠 date：`-v+1d` 是 BSD，`-d` 是 GNU，busybox 两个都不支持，而日期落成空串
# 不会让脚本停下——放行条静默失效，用例变红。同 test/writes.test.sh 的处理。
FUTURE="$(node -e 'console.log(new Date(Date.now() + 864e5).toISOString().slice(0, 10))')"
EXPIRED="2020-01-01"

pass=0
fail=0
OUT=""
LAST=0

check() {
  if [ "$2" = "$3" ]; then
    printf "  \033[32m✓\033[0m %s\n" "$1"
    pass=$((pass + 1))
  else
    printf "  \033[31m✗\033[0m %s  (期望 %s，实际 %s)\n" "$1" "$2" "$3"
    fail=$((fail + 1))
  fi
}

expect_out() {
  if printf '%s' "$OUT" | grep -q -- "$2"; then
    printf "  \033[32m✓\033[0m %s\n" "$1"
    pass=$((pass + 1))
  else
    printf "  \033[31m✗\033[0m %s  (输出里没有「%s」)\n" "$1" "$2"
    fail=$((fail + 1))
  fi
}

# 每个用例从 BASE 拉一个干净分支。`-f` 是必须的：上一条用例往放行条里追加过行，
# 不强制丢弃的话 checkout 会因"本地修改会被覆盖"直接失败，后续用例连锁变红。
new_case() {
  G checkout -q -f -B "$1" "$BASE"
}

commit_paths() { G add -- "$@" >/dev/null 2>&1; G commit -qm case >/dev/null 2>&1; }

# 退出码放进 LAST 而不是 echo 出来：`$(run)` 在子 shell 里跑，OUT 传不回父 shell，
# 于是每一条 expect_out 都会对着空串断言、全部失败（第一版就踩了这个）。
run() {
  local code=0
  OUT="$(HARNESS_ROOT="$REPO" node "$SCRIPT" "$@" 2>&1)" || code=$?
  LAST=$code
}

run_ci() {
  local code=0
  OUT="$(CI=1 HARNESS_ROOT="$REPO" node "$SCRIPT" "$@" 2>&1)" || code=$?
  LAST=$code
}

echo "== 1. 改受保护文件 + 无放行条 → 红，并给出可复制的补登记行 =="
new_case c1
printf 'patched\n' >> "$REPO/hooks/guard_state.mjs"
commit_paths hooks/guard_state.mjs
run --base "$BASE"
check "受保护改动必红" 1 "$LAST"
expect_out "指出命中的规则" "hooks/\*\*"
expect_out "给出补登记模板" "hooks/guard_state.mjs | <为什么必须改> | <YYYY-MM-DD>"

echo "== 2. 同上 + 有效放行条 → 绿 =="
new_case c2
printf 'patched\n' >> "$REPO/hooks/guard_state.mjs"
commit_paths hooks/guard_state.mjs
echo "hooks/guard_state.mjs | 自测临时放行 | $FUTURE" >> "$ALLOW"
run --base "$BASE"
check "有效放行条放行" 0 "$LAST"

echo "== 2b. 基线存在 + 工作树改了受保护文件（未提交）→ 本地仍判红 =="
# 只判提交区间的话，开发期跑 `npm run gate` 永远绿（改动还没进 diff），
# 判据在最需要它的那一刻缺席——"提交之后才知道"等于没检查。
new_case c2b
printf 'patched\n' >> "$REPO/hooks/guard_state.mjs"
run --base "$BASE"
check "未提交的受保护改动也判红" 1 "$LAST"
expect_out "scope 里说明已并入工作树" "工作树未提交"

echo "== 2c. 只往放行条里加行 → 绿（账本不能自指）=="
# 放行条自己若也算受保护改动，就成了死循环：补一行 → 这行改动又缺一条 → 只能给自己发通行证。
new_case c2c
echo "docs/a.md | 无关条目 | $FUTURE" >> "$ALLOW"
run --base "$BASE"
check "补放行条本身不算缺口" 0 "$LAST"

echo "== 3. 放行条已过期 → 红，并说明到期日 =="
new_case c3
printf 'patched\n' >> "$REPO/hooks/guard_state.mjs"
commit_paths hooks/guard_state.mjs
echo "hooks/guard_state.mjs | 过期条 | $EXPIRED" >> "$ALLOW"
run --base "$BASE"
check "过期条不算授权" 1 "$LAST"
expect_out "说明该条已到期" "已于 $EXPIRED 到期"

echo "== 4. 放行条日期畸形（2026/12/11）→ 红，并报畸形行 =="
# 旧实现用字符串比较：'/'（0x2F）> '-'（0x2D），这条写错格式的放行条**永远有效**。
# 也就是"看起来有效的通行证"，比没有更危险。这条用例钉住它已改为无效。
new_case c4
printf 'patched\n' >> "$REPO/hooks/guard_state.mjs"
commit_paths hooks/guard_state.mjs
echo "hooks/guard_state.mjs | 手滑写成斜杠 | 2026/12/11" >> "$ALLOW"
run --base "$BASE"
check "畸形日期按无效处理" 1 "$LAST"
expect_out "报出畸形行" "到期日不是合法的 YYYY-MM-DD"

echo "== 4b. 日期形状对但日子不存在（2026-02-31）→ 也按无效 =="
# 只判正则的话 2026-02-31 能过，且字符串比较下它比任何真实日期都大 → 永久通行证。
new_case c4b
printf 'patched\n' >> "$REPO/hooks/guard_state.mjs"
commit_paths hooks/guard_state.mjs
echo "hooks/guard_state.mjs | 二月没有三十一天 | 2026-02-31" >> "$ALLOW"
run --base "$BASE"
check "不存在的日子不算授权" 1 "$LAST"

echo "== 5. 只改非受保护文件 → 绿 =="
new_case c5
printf 'patched\n' >> "$REPO/docs/a.md"
commit_paths docs/a.md
run --base "$BASE"
check "文档改动不判红" 0 "$LAST"
expect_out "说明未触及保护区" "未触及受保护区"

echo "== 6. 删除受保护文件 → 红（删判定器同样要签字）=="
new_case c6
G rm -q "$REPO/templates/a.md"
G commit -qm del >/dev/null 2>&1
run --base "$BASE"
check "删除也算受保护改动" 1 "$LAST"

echo "== 7. 取不到基线 + CI → 红（兜底不许空转）=="
new_case c7
printf 'patched\n' >> "$REPO/hooks/guard_state.mjs"
commit_paths hooks/guard_state.mjs
run_ci
check "CI 上基线缺失判红" 1 "$LAST"
expect_out "说清为什么不降级" "不降级"

echo "== 8. 取不到基线 + 本地 → 降级到工作树，并打 notice =="
new_case c8
printf 'patched\n' >> "$REPO/docs/a.md"
run
check "本地降级不判红" 0 "$LAST"
expect_out "打出口径降级 notice" "本地口径降级"

echo "== 8b. 本地降级后，工作树里改了受保护文件 → 仍然判红 =="
new_case c8b
printf 'patched\n' >> "$REPO/hooks/guard_state.mjs"
run
check "降级不等于放水" 1 "$LAST"

echo "== 9. 整目录放行条（hooks/**）→ 绿，但必须出现在日志里 =="
# 这是"把保护取消掉"的形状。不拦（批量重构偶尔真需要），可它不能是静默的。
new_case c9
printf 'patched\n' >> "$REPO/hooks/guard_state.mjs"
commit_paths hooks/guard_state.mjs
echo "hooks/** | 整目录放行 | $FUTURE" >> "$ALLOW"
run --base "$BASE"
check "整目录条可放行" 0 "$LAST"
expect_out "整目录条必须可见" "整目录 glob"

echo "== 9b. HARNESS_ALLOWLIST 指向副本 → 与 guard_write 读同一份 =="
# 本仓 allowlist 用 HARNESS_ALLOWLIST 指向副本（并行测试要避免改真文件）。
# 两道门禁若各读一处，会出现"hook 放行了、CI 说没有"。
new_case c9b
printf 'patched\n' >> "$REPO/hooks/guard_state.mjs"
commit_paths hooks/guard_state.mjs
COPY="$TMP/allow.copy"
cp "$ALLOW" "$COPY"
echo "hooks/guard_state.mjs | 副本放行 | $FUTURE" >> "$COPY"
code=0
OUT="$(HARNESS_ROOT="$REPO" HARNESS_ALLOWLIST="$COPY" node "$SCRIPT" --base "$BASE" 2>&1)" || code=$?
check "读副本放行条" 0 "$code"

echo "== 10. --base 指不存在的 ref → 64（用法错，不是判红）=="
new_case c10
run --base no-such-ref
check "--base 无法解析" 64 "$LAST"

echo "== 11. 未知参数 → 64（拼错的 flag 不许静默忽略）=="
run --bse "$BASE"
check "未知参数不静默" 64 "$LAST"

echo "== 12. 非 git 仓库 → 2（判不了 ≠ 没问题）=="
notrepo="$TMP/not-a-repo"
mkdir -p "$notrepo"
cp "$HERE/harness.config.json" "$notrepo/harness.config.json"
code=0
OUT="$(HARNESS_ROOT="$notrepo" node "$SCRIPT" 2>&1)" || code=$?
check "非 git 目录不假装通过" 2 "$code"

echo
printf "结果：%d 通过，%d 失败\n" "$pass" "$fail"
[ "$fail" -eq 0 ] || exit 1
