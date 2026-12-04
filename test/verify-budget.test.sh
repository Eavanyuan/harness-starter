#!/usr/bin/env bash
# 预期耗时声明（P1）自测 —— 它决定"跑得比预期慢"这条提示是真信号还是噪音。
#
# 这个套件守四件事：
#   1. **超预算不改判定**：exit_code 只来自命令本身，预算超线只提示；
#   2. **声明可以来自两处**：命令行 --expected-ms，或 state.json 里该 TODO 的 expected_ms；
#   3. **不声明就不出现**：没有声明时不写 # budget 行，旧日志形态一分不变；
#   4. **头部窗口不被挤**：exit_code 仍是第 4 行（parseExitCode 只扫前 5 行）。
#
# 用法：bash test/verify-budget.test.sh     全部通过退出 0
set -uo pipefail

HERE="$(cd "$(dirname "$0")/.." && pwd)"
pass=0
fail=0
check() {
  if [ "$2" = "$3" ]; then
    printf "  \033[32m✓\033[0m %s\n" "$1"
    pass=$((pass + 1))
  else
    printf "  \033[31m✗\033[0m %s  (期望 %s，实际 %s)\n" "$1" "$2" "$3"
    fail=$((fail + 1))
  fi
}

new_env() {
  local d
  d="$(mktemp -d)"
  mkdir -p "$d/scripts"
  cp "$HERE/scripts/verify-run.sh" "$d/scripts/"
  printf '%s' "$d"
}
# 预算只读日志头与 stderr；stdout 的 [verify] PASS/FAIL 与判定无关。
vr() {
  ( cd "$1" && shift && bash scripts/verify-run.sh "$@" ) >/dev/null 2>"$1/err.txt"
}

echo "== 1. 超预算：提示但不改 exit_code（预算不是短路器）=="
D="$(new_env)"
vr "$D" --expected-ms 100 T1 -- sleep 0.35
check "命令成功 → 仍 exit 0" 0 "$?"
check "日志头写出声明与实际" ok "$(grep -q '^# budget: declared=100ms actual=[0-9]*ms ratio=[0-9]*% verdict=over' "$D/.ai/verify/T1.log" && echo ok || echo missing)"
check "stderr 给出可行动的下一步（区分变重 / 命令写宽）" ok "$(grep -q '命令写宽' "$D/err.txt" && echo ok || echo missing)"
check "exit_code 仍是第 4 行（头部窗口未被挤）" "# exit_code: 0" "$(sed -n '4p' "$D/.ai/verify/T1.log")"
check "budget 行在 5 行窗口之外" none "$(head -5 "$D/.ai/verify/T1.log" | grep -q '^# budget:' && echo in-window || echo none)"
rm -rf "$D"

echo "== 2. 命令失败时预算照记，但 exit_code 不被改写 =="
D="$(new_env)"
vr "$D" --expected-ms 100 T1 -- bash -c 'sleep 0.3; exit 7'
check "命令的 7 原样传出" 7 "$?"
check "日志头 exit_code 是 7（预算不覆盖它）" "# exit_code: 7" "$(sed -n '4p' "$D/.ai/verify/T1.log")"
check "预算结论照样写" ok "$(grep -q 'verdict=over' "$D/.ai/verify/T1.log" && echo ok || echo missing)"
rm -rf "$D"

echo "== 3. 未超预算：verdict=within，且不打扰（stderr 无 budget 告警）=="
D="$(new_env)"
vr "$D" --expected-ms 60000 T1 -- bash -c 'sleep 0.05'
check "日志头 verdict=within" ok "$(grep -q 'verdict=within' "$D/.ai/verify/T1.log" && echo ok || echo missing)"
# 不用 `grep -c | grep -q`：本脚本开着 pipefail，无匹配时 grep -c 的退出码 1 会让整条管道失败，
# 于是"零条告警"被误判成 noisy（这正是它第一次跑出来的样子）。
check "没超线就不该告警" none "$(grep -q '\[budget\]' "$D/err.txt" 2>/dev/null && echo noisy || echo none)"
rm -rf "$D"

echo "== 4. 没声明：不写 # budget 行（旧日志形态不变）=="
D="$(new_env)"
vr "$D" T1 -- bash -c 'sleep 0.05'
check "日志里没有 budget 行" none "$(grep -q '^# budget:' "$D/.ai/verify/T1.log" && echo has || echo none)"
check "exit_code 不受影响" "# exit_code: 0" "$(sed -n '4p' "$D/.ai/verify/T1.log")"
rm -rf "$D"

echo "== 5. 声明来自 state.json：--task 时读该 TODO 的 expected_ms =="
D="$(new_env)"
mkdir -p "$D/.ai/tasks/demo"
cat > "$D/.ai/tasks/demo/state.json" <<'EOF'
{"stage":"impl","meta":{"task":"demo"},"todos":[{"id":"T1","status":"pending","expected_ms":100},{"id":"T2","status":"pending"}]}
EOF
vr "$D" --task demo T1 -- sleep 0.3
check "按 T1 的声明判（100ms）" ok "$(grep -q 'declared=100ms' "$D/.ai/verify/demo/T1.log" && echo ok || echo missing)"
check "日志绑定任务（嵌套目录）" ok "$(grep -q '^# task: demo' "$D/.ai/verify/demo/T1.log" && echo ok || echo missing)"
vr "$D" --task demo T2 -- sleep 0.3
check "没声明 expected_ms 的 TODO 不套用别人的值" none "$(grep -q '^# budget:' "$D/.ai/verify/demo/T2.log" && echo has || echo none)"
rm -rf "$D"

echo "== 6. 命令行优先于 state.json（临时放宽不该改状态文件）=="
D="$(new_env)"
mkdir -p "$D/.ai/tasks/demo"
cat > "$D/.ai/tasks/demo/state.json" <<'EOF'
{"stage":"impl","meta":{"task":"demo"},"todos":[{"id":"T1","status":"pending","expected_ms":50}]}
EOF
vr "$D" --task demo --expected-ms 60000 T1 -- bash -c 'sleep 0.05'
check "用命令行的 60000ms，而不是 state 里的 50ms" ok "$(grep -q 'declared=60000ms' "$D/.ai/verify/demo/T1.log" && echo ok || echo missing)"
rm -rf "$D"

echo "== 7. 非法 --expected-ms 必须报错，不能被静默忽略 =="
D="$(new_env)"
( cd "$D" && bash scripts/verify-run.sh --expected-ms 90s T1 -- true ) >/dev/null 2>&1
check "带单位的 90s → exit 64" 64 "$?"
( cd "$D" && bash scripts/verify-run.sh --expected-ms 0 T1 -- true ) >/dev/null 2>&1
check "0 不是合法预算 → exit 64" 64 "$?"
rm -rf "$D"

echo "== 8. usage 账本：每次产证追加一条，字段是亲眼看到的事实 =="
D="$(new_env)"
export HARNESS_PROFILE=lean
vr "$D" --expected-ms 100 T1 -- bash -c 'mkdir -p m/target/surefire-reports; printf "Tests run: 5, Failures: 0, Errors: 0, Skipped: 0\n" > m/target/surefire-reports/r.txt'
unset HARNESS_PROFILE
usage_line="$(tail -1 "$D/.ai/ledger/usage.jsonl" 2>/dev/null)"
check "写入了 usage 行" ok "$([ -n "$usage_line" ] && echo ok || echo missing)"
check "profile 取自 HARNESS_PROFILE" lean "$(printf '%s' "$usage_line" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(JSON.parse(s).profile)}catch{console.log("bad")}})')"
check "duration_ms 是数字" number "$(printf '%s' "$usage_line" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const v=JSON.parse(s).duration_ms;console.log(Number.isFinite(v)?"number":"bad")})')"
check "expected_ms 记录声明值" 100 "$(printf '%s' "$usage_line" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{console.log(JSON.parse(s).expected_ms)})')"
check "tests_total 取自 surefire（不是 stdout）" 5 "$(printf '%s' "$usage_line" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{console.log(JSON.parse(s).tests_total)})')"
check "脏树时 commit 记 null（不伪造可复现性）" null "$(printf '%s' "$usage_line" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{console.log(JSON.parse(s).commit)})')"
rm -rf "$D"

echo "== 8b. usage 账本：非 Maven 套件也必须有 tests_total（否则「用例数不降」是空守卫）=="
# 实测过的坑：只认 surefire 时，retro 5 个任务 10 份产证的 tests_total 全 null，
# ledger-report --compare 那列恒 0，等于守卫从来没跑过。
D="$(new_env)"
vr "$D" T2 -- bash -c 'printf "结果：12 通过，0 失败\n"'
line2="$(tail -1 "$D/.ai/ledger/usage.jsonl" 2>/dev/null)"
check "stdout 结论行的用例数进了账本" 12 "$(printf '%s' "$line2" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{console.log(JSON.parse(s).tests_total)})')"
check "头里说清来源是 stdout 而非 surefire" ok "$(grep -q '来源 stdout 结论行 1 条' "$D/.ai/verify/T2.log" && echo ok || echo missing)"
check "无结论行时仍是 null（不编 0）" null "$( printf '%s' "$(vr "$D" T3 -- true; tail -1 "$D/.ai/ledger/usage.jsonl")" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{console.log(JSON.parse(s).tests_total)})')"
rm -rf "$D"

echo "== 9. HARNESS_LEDGER=off：证据照出，账本不写（观测可关，判定不受影响）=="
D="$(new_env)"
export HARNESS_LEDGER=off
vr "$D" T1 -- true
unset HARNESS_LEDGER
check "证据日志仍然产出" ok "$([ -f "$D/.ai/verify/T1.log" ] && echo ok || echo missing)"
check "账本没有新增" none "$([ -f "$D/.ai/ledger/usage.jsonl" ] && echo has || echo none)"
rm -rf "$D"

echo
if [ "$fail" -eq 0 ]; then
  printf "\033[32m全部通过\033[0m：%s 项\n" "$pass"
  exit 0
fi
printf "\033[31m失败 %s 项\033[0m（通过 %s）\n" "$fail" "$pass"
exit 1
