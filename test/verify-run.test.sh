#!/usr/bin/env bash
# verify-run.sh 自测 —— 它是 #16（日志头）/#17（计数对账）全部判据的**输入源**。
#
# 这个脚本出错的后果不是"少一条提示"，而是让整个证据链判在错误的数据上：
# 头部写错 → exit_code 读不到 → 合规任务被判无证据；
# 计数写错 → audit.tests 对账永远对不上 → 人对这条规则失去信任后直接关掉它。
#
# 所以这里测的都是**输入本身**对不对，不是"脚本没崩"。
#
# 用法：bash test/verify-run.test.sh     全部通过退出 0
set -uo pipefail

HERE="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

mkdir -p "$TMP/scripts"
cp "$HERE/scripts/verify-run.sh" "$TMP/scripts/"
cd "$TMP"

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

head_of() { head -5 ".ai/verify/$1.log" 2>/dev/null; }

echo "== 1. # cmd 必须是真实命令，不能被测试计数覆盖（实测过的 bug）=="
# 旧实现：统计计数时 `set -- $parsed` 覆盖了位置参数，后面 echo "# cmd: $*"
# 打出来的是 "7 0 0 0"——越是有 surefire 报告的运行越必然踩中。
bash scripts/verify-run.sh T1 -- bash -c 'mkdir -p m/target/surefire-reports; printf "Tests run: 7, Failures: 0, Errors: 0, Skipped: 0\n" > m/target/surefire-reports/r.txt' >/dev/null 2>&1
cmd_line="$(grep -m1 '^# cmd:' .ai/verify/T1.log)"
# 头部用 printf %q 存命令：参数边界不会被空格抹平（可直接粘回 shell 复现），
# 所以这里断言的是"命令主体在、且不是计数"。
case "$cmd_line" in
  *"mkdir"*"surefire-reports"*"printf"*) r=ok ;;
  *) r="BAD: $cmd_line" ;;
esac
check "cmd 行保留完整命令（参数边界未被空格抹平）" ok "$r"
case "$cmd_line" in
  *"0 0 0"*|*"7 0"*) r=bad ;;
  *) r=ok ;;
esac
check "cmd 行没有变成测试计数" ok "$r"

echo "== 2. 多模块 surefire 报告要相加，不是取一份 =="
# 报告必须由**本次运行**生成：脚本只统计比基准点新的报告（跨次运行不重复计数），
# 事先摆好的报告会被正确忽略——所以这里让命令自己产出。
bash scripts/verify-run.sh T2 -- bash -c '
  for spec in a:7 b:5; do
    d="${spec%%:*}/target/surefire-reports"; mkdir -p "$d"
    printf "Tests run: %s, Failures: 0, Errors: 0, Skipped: 0\n" "${spec##*:}" > "$d/r.txt"
  done' >/dev/null 2>&1
t="$(grep -m1 '^# tests:' .ai/verify/T2.log | sed -n 's/.*total=\([0-9]*\).*/\1/p')"
check "两份报告 7+5 聚合为 12" 12 "$t"
grep -q '^# exit_code: 0$' .ai/verify/T2.log && r=0 || r=1
check "exit_code 头存在且为 0" 0 "$r"

echo "== 3. 没有报告时**不写** # tests 行（不伪造 total=0）=="
# 写 total=0 等于替这次运行编一条"跑了 0 个用例"的结论，
# 而 checkAuditTestsMatch 会拿它去对账，把"没统计到"变成"对不上"，制造假红灯。
rm -rf a b
bash scripts/verify-run.sh T3 -- bash -c 'true' >/dev/null 2>&1
grep -q '^# tests:' .ai/verify/T3.log && r=1 || r=0
check "无报告 → 没有 # tests 行" 0 "$r"

echo "== 4. 跨次运行不重复计数 =="
# 第一次跑出的报告不该被第二次算进去，否则 total 会随运行次数膨胀。
rm -rf c
bash scripts/verify-run.sh T4 -- bash -c 'mkdir -p c/target/surefire-reports; printf "Tests run: 3, Failures: 0, Errors: 0, Skipped: 0\n" > c/target/surefire-reports/r.txt' >/dev/null 2>&1
t1="$(grep -m1 '^# tests:' .ai/verify/T4.log | sed -n 's/.*total=\([0-9]*\).*/\1/p')"
bash scripts/verify-run.sh T4 -- bash -c 'true' >/dev/null 2>&1
t2="$(grep -m1 '^# tests:' .ai/verify/T4.log | sed -n 's/.*total=\([0-9]*\).*/\1/p')"
check "首次计入本次新报告" 3 "$t1"
check "同一批报告不重复计入（第二次没有新报告 → 无计数行）" "" "$t2"

echo "== 4b. 同一路径被**重写**也要计数 =="
# mvn 重跑不会新建文件，它把 target/surefire-reports/TEST-Foo.txt 原地重写。
# 用"运行前后文件清单差集"判新旧时，路径没变 → 被判成没动过 → 计数整条丢失。
# fixture 必须走"同一路径改内容"这条路径，才算测到这个坑（前一组每次都是新文件，抓不住）。
rm -rf d
bash scripts/verify-run.sh T4b -- bash -c 'mkdir -p d/target/surefire-reports; printf "Tests run: 4, Failures: 0, Errors: 0, Skipped: 0\n" > d/target/surefire-reports/r.txt' >/dev/null 2>&1
r1="$(grep -m1 '^# tests:' .ai/verify/T4b.log | sed -n 's/.*total=\([0-9]*\).*/\1/p')"
bash scripts/verify-run.sh T4b -- bash -c 'printf "Tests run: 6, Failures: 0, Errors: 0, Skipped: 0\n" > d/target/surefire-reports/r.txt' >/dev/null 2>&1
r2="$(grep -m1 '^# tests:' .ai/verify/T4b.log | sed -n 's/.*total=\([0-9]*\).*/\1/p')"
check "首次 4" 4 "$r1"
check "同路径重写后按新内容计数 6（不是空）" 6 "$r2"

echo "== 5. 失败运行的 exit_code 要如实写，脚本退出码同步 =="
code=0
bash scripts/verify-run.sh T5 -- bash -c 'echo boom; exit 7' >/dev/null 2>&1 || code=$?
check "脚本退出码 = 被跑命令的退出码" 7 "$code"
grep -q '^# exit_code: 7$' .ai/verify/T5.log && r=0 || r=1
check "日志头 exit_code = 7" 0 "$r"

echo "== 6. verify.mjs 能从头部读到结论（两边口径一致）=="
node -e '
import("'"$HERE"'/hooks/lib/verify.mjs").then((v) => {
  const ok = v.parseExitCode(v.readHead(".ai/verify/T2.log"));
  const bad = v.parseExitCode(v.readHead(".ai/verify/T5.log"));
  process.stdout.write(`${ok}|${bad}`);
});' > "$TMP/parsed.txt" 2>&1
check "校验器读到的 exit_code 与脚本写的一致" "0|7" "$(cat "$TMP/parsed.txt")"

echo "== 7. 用法错误 → 64（不静默跑空）=="
code=0
bash scripts/verify-run.sh T9 bash -c true >/dev/null 2>&1 || code=$?
check "缺少 -- 分隔符 → 64" 64 "$code"

echo "== 7b. todo-id 不许把日志写出 .ai/verify =="
# id 直接拼进路径：`../escape` 会让"证据"落在 .ai/ 甚至仓库别处，
# 而门禁只看 .ai/verify/<id>.log 在不在——写到别处的日志等于没写，还不报错。
code=0; bash scripts/verify-run.sh ../escape -- bash -c 'true' >/dev/null 2>"$TMP/e7b" || code=$?
check "含 ../ 的 id → 64" 64 "$code"
if [ -f .ai/escape.log ] || [ -f scripts/escape.log ]; then r=yes; else r=no; fi
check "没有在 .ai/verify 之外落文件" no "$r"
code=0; bash scripts/verify-run.sh "a b" -- bash -c 'true' >/dev/null 2>&1 || code=$?
check "含空格的 id → 64" 64 "$code"

echo "== 8. 日志归属：分目录之后，撞名只可能发生在扁平日志上 =="
# R6 把 --task 的日志写进 .ai/verify/<task>/，两个任务都用 T1 也不再互撞——这是根治。
# 仍然存在的风险是**扁平日志**（不带 --task）：那是老日志的形态，一旦被覆盖，
# 两份证据同时变成"另一次运行的输出"，而门禁只看"有日志且 exit 0"，串台看不出来。
mkdir -p .ai/tasks/other
cat > .ai/tasks/other/state.json <<'EOF'
{ "meta": { "task": "other" },
  "todos": [ { "id": "T1", "verify": { "log_path": ".ai/verify/T1.log" } } ] }
EOF

code=0; bash scripts/verify-run.sh T1 -- bash -c 'true' >/dev/null 2>"$TMP/e8" || code=$?
check "扁平日志只被一个任务引用且未声明 --task → 放行（自己重跑）" 0 "$code"
check "但把占用者点名说出来" 1 "$(grep -c 'other' "$TMP/e8")"

code=0; bash scripts/verify-run.sh --task mine T1 -- bash -c 'true' >/dev/null 2>&1 || code=$?
check "声明 --task 后写自己的目录，不再与扁平日志争用同一份文件" 0 "$code"
[ -f .ai/verify/mine/T1.log ] && r=0 || r=1
check "日志落在 .ai/verify/<task>/ 下（R6）" 0 "$r"
check "日志头仍写 # task: mine" 1 "$(grep -c '^# task: mine$' .ai/verify/mine/T1.log)"
[ -f .ai/verify/T1.log ] && r=0 || r=1
check "扁平日志没被这次嵌套写入动过" 0 "$r"

# 两个任务都引用同一份扁平日志：分不清是谁的，谁都不许覆盖
mkdir -p .ai/tasks/mine .ai/tasks/third
cat > .ai/tasks/mine/state.json <<'EOF'
{ "meta": { "task": "mine" },
  "todos": [ { "id": "T2", "verify": { "log_path": ".ai/verify/T9.log" } } ] }
EOF
cat > .ai/tasks/third/state.json <<'EOF'
{ "meta": { "task": "third" },
  "todos": [ { "id": "T9", "verify": { "log_path": ".ai/verify/T9.log" } } ] }
EOF
bash scripts/verify-run.sh T9 -- bash -c 'true' >/dev/null 2>&1
code=0; bash scripts/verify-run.sh T9 -- bash -c 'true' >/dev/null 2>"$TMP/e9" || code=$?
check "同一份扁平日志被两个任务引用 → 拒绝覆盖（exit 2）" 2 "$code"
check "拒绝时说明是谁的、怎么改" 1 "$(grep -c '拒绝覆盖' "$TMP/e9")"

code=0; bash scripts/verify-run.sh --task other T1 -- bash -c 'true' >/dev/null 2>&1 || code=$?
check "声明占用者自己的名字 → 允许重跑" 0 "$code"

echo "== 9. 管道不许把红的洗成绿的（| tail -1 的退出码）=="
# `false | tail -1` 的退出码是 tail 的 0。以前这条链会一路绿到底，日志写 exit_code: 0，
# 而真正的套件已经红了——证据链最贵的错误是"它说自己跑过了"。
code=0
bash scripts/verify-run.sh T6 -- bash -c 'false | tail -1' >/dev/null 2>&1 || code=$?
check "管道末段成功 ≠ 命令成功（pipefail 传到子 bash）" 1 "$code"
grep -q '^# exit_code: 1$' .ai/verify/T6.log && r=0 || r=1
check "日志头如实记 exit_code: 1" 0 "$r"
code=0
bash scripts/verify-run.sh T7 -- bash -c 'exit 0 | tail -1' >/dev/null 2>&1 || code=$?
check "真的成功仍然记 0（不是一律判死）" 0 "$code"

echo "== 10. 证据绑提交（P1-③后半）：日志头写产证时的 HEAD =="
# fixture 不是 git 仓库时 wrapper 写 unknown；这里建一个最小仓，验证真绑定路径。
git init -q . && git add -A && git -c user.email=t@t -c user.name=t commit -qm init
code=0
bash scripts/verify-run.sh T8 -- bash -c 'true' >/dev/null 2>&1 || code=$?
check "包装器正常跑完" 0 "$code"
grep -q "^# commit: $(git rev-parse --short=7 HEAD)" .ai/verify/T8.log && r=0 || r=1
check "日志头含当前 HEAD 的短 hash" 0 "$r"
grep -q '^# commit: [0-9a-f]\{7,40\}$' .ai/verify/T8.log && r=0 || r=1
check "commit 行格式合法（窗口内第 5 行）" 0 "$r"

echo "== 11. 套件结论摘要：不因截断而丢结论 =="
# 实测：npm run gate 全量上千行、十几个套件结论行，tail -n 200 里只剩 4 个。
# 那份入库证据于是只能证明 4 个套件真跑过，其余只剩零散 ✓ ——
# 正是 .ai/rules/verification.md 第 1 条禁止的"只有 OK 没有断言计数，属于自我声明"。
# 这里造一个 300 行、两个套件都带结论的输出，断言结论行一定留得住。
FAKE='
fmt() { printf "> fake@1.0.0 %s\n> node x.js\n" "$1"; i=0; while [ $i -lt 150 ]; do echo "noise line $i"; i=$((i+1)); done; printf "结果：5 通过，0 失败\n"; }
fmt test:alpha; fmt test:beta
'
bash scripts/verify-run.sh S1 -- bash -c "$FAKE" >/dev/null 2>&1
LINES1="$(wc -l < .ai/verify/S1.log | tr -d ' ')"
grep -q 'suite summary' .ai/verify/S1.log && r=有 || r=无
check "成功日志含摘要段" 有 "$r"
check "摘要里两个套件的结论行都在" 2 \
  "$(sed -n '/suite summary/,/^# ---- output/p' .ai/verify/S1.log | grep -c '5 通过，0 失败')"
check "成功时仍然截断（不把 300 行原样入库）" ok \
  "$([ "$LINES1" -lt 300 ] && echo ok || echo "$LINES1 行")"

echo "== 11b. 同一脚本打多条结论行，不许只留最后一条 =="
# 实测：test:ledger 先打「13 通过」再打「42 通过」。旧配对规则遇到"当前套件已有结论"
# 就把后面那条丢掉，摘要于是少一个数——摘要的价值全在"一个都不少"，少一条就没人敢信它。
bash scripts/verify-run.sh S3 -- bash -c 'printf "> fake@1.0.0 test:multi\n> node x.js\n结果：13 通过，0 失败\n结果：42 通过，0 失败\n"' >/dev/null 2>&1
check "两条结论行都进摘要（聚合在同一行）" 1 \
  "$(grep -c '13 通过，0 失败 / 42 通过，0 失败' .ai/verify/S3.log)"

echo "== 11c. 非 npm 命令（没有套件标记）不编假套件名 =="
# `bash test/xxx.sh` 这类直跑只有一个结论行。编一个"(未命名)套件"是假指认：
# 名字既然是编的，"出错时该找谁"这个问题就答不出来。只要结论本身即可。
bash scripts/verify-run.sh S4 -- bash -c 'printf "结果：7 通过，0 失败\n"' >/dev/null 2>&1
check "不出现 (未命名) 假名" 0 "$(grep -c '未命名' .ai/verify/S4.log)"
check "结论本身仍写进摘要" 1 "$(grep -c '^# 结论：7 通过，0 失败$' .ai/verify/S4.log)"

echo "== 12. 失败时反而要全量（原因最可能在中间）=="
# 失败才是需要完整原因的场景：断言输出 2000 行堆栈时，尾部 200 只剩噪音。
# 这里用换行接 `exit 1` 而不是 `; exit 1`：$FAKE 本身以换行结尾，
# 拼上分号会得到 "\n; exit 1" —— bash 报语法错误退 2，测的就不再是退出码 1 那条路径。
bash scripts/verify-run.sh S2 -- bash -c "$FAKE
exit 1" >/dev/null 2>&1
LINES2="$(wc -l < .ai/verify/S2.log | tr -d ' ')"
check "失败日志保留全量输出" ok \
  "$([ "$LINES2" -ge 300 ] && echo ok || echo "$LINES2 行")"
check "exit_code 仍在前 5 行（机器口径不变）" 1 \
  "$(head -5 .ai/verify/S2.log | grep -c '^# exit_code: 1$')"
check "失败日志也有摘要段" 1 "$(grep -c 'suite summary' .ai/verify/S2.log)"
# 摘要与退出码打架时摘要必须自己声明：否则"判失败 0 + exit_code: 1"读起来像摘要算错，
# 而真实原因是失败发生在套件之外（这条用例里就是 exit 1 本身）。
check "整体失败但套件都没红 → 摘要显式说明失败在套件之外" 1 \
  "$(grep -c '失败发生在套件之外' .ai/verify/S2.log)"

echo "== 14. --select 把选测结论写进证据头（R3 接线）=="
# 这里用假选择器：测的是 verify-run 怎么**消费**结论，不是选择器算得对不对
# （后者在 test-select.test.sh，34 例）。真选择器的输出契约变了，这里应该跟着改。
cat > scripts/test-select.mjs <<'EOF'
const p = process.argv.indexOf('--project');
if (p < 0) { console.error('缺 --project'); process.exit(64); }
if (process.argv[p + 1] === 'boom') { console.error('故意炸'); process.exit(1); }
if (process.argv[p + 1] === 'small') {
  process.stdout.write(JSON.stringify({ level: 'L2', selected: ['A', 'B'], candidates: ['A', 'B'], capped: false }));
} else {
  process.stdout.write(JSON.stringify({ level: 'L1', selected: Array(40).fill('X'), candidates: Array(368).fill('Y'), capped: true }));
}
EOF
bash scripts/verify-run.sh --select backend S3 -- echo ok >/dev/null 2>&1
check "capped 形态写进头" "L1 capped 40/368" \
  "$(sed -n 's/^# test-selection: //p' .ai/verify/S3.log)"
check "选测行没有把 exit_code 挤出前 5 行" 1 "$(head -5 .ai/verify/S3.log | grep -c '^# exit_code: 0$')"

bash scripts/verify-run.sh --select small S3b -- echo ok >/dev/null 2>&1
check "未截断时写类数" "L2 2 类" "$(sed -n 's/^# test-selection: //p' .ai/verify/S3b.log)"

if bash scripts/verify-run.sh --select boom S4 -- echo ok >/dev/null 2>"$TMP/e4"; then rc=0; else rc=$?; fi
check "选择器自己报错不影响命令的退出码" 0 "$rc"
check "报错时不写半截结论" 0 "$(grep -c '^# test-selection:' .ai/verify/S4.log)"
check "说清为什么不写" 1 "$(grep -c '选测未产出结论' "$TMP/e4")"

bash scripts/verify-run.sh --task foo --select backend S5 -- echo ok >/dev/null 2>&1
check "task 与 select 可并用" 2 "$(grep -cE '^# (task|test-selection):' .ai/verify/foo/S5.log)"

bash scripts/verify-run.sh S6 -- echo ok >/dev/null 2>&1
check "未传 --select 不写该行（向后兼容）" 0 "$(grep -c '^# test-selection:' .ai/verify/S6.log)"

echo "== 15. 非 Maven 套件的用例数：stdout 结论行兜底（2026-12-04）=="
# 背景：聚合只认 surefire-reports，JS/bash 套件恒 0 → `# tests` 整条消失 →
# 账本 tests_total 全 null → ledger 的「用例数不降」守卫在本仓库从未生效。
# 兜底认 test/*.sh 的统一收尾行 `结果：N 通过，M 失败`。
tests_of() { sed -n 's/^# tests: total=\([0-9]*\) failures=\([0-9]*\).*/\1 \2/p' ".ai/verify/$1.log"; }
total_of() { sed -n 's/^# tests: total=\([0-9]*\).*/\1/p' ".ai/verify/$1.log"; }

bash scripts/verify-run.sh T10 -- bash -c 'printf "结果：12 通过，0 失败\n"' >/dev/null 2>&1
check "stdout 结论行取到总数" "12 0" "$(tests_of T10)"
check "标明来源不是 surefire" 1 "$(grep -c '来源 stdout 结论行 1 条，非 surefire' .ai/verify/T10.log)"
check "兜底行没把 exit_code 挤出前 5 行" 1 "$(head -5 .ai/verify/T10.log | grep -c '^# exit_code: 0$')"

bash scripts/verify-run.sh T11 -- bash -c 'printf "\033[32m结果：9 通过\033[0m\n"' >/dev/null 2>&1
check "ANSI 颜色码与省略「失败」段都能解析" "9 0" "$(tests_of T11)"

bash scripts/verify-run.sh T12 -- bash -c 'printf "结果：8 通过，3 失败\n"' >/dev/null 2>&1
check "失败数一并落进头（红也要留下计数）" "8 3" "$(tests_of T12)"

bash scripts/verify-run.sh T13 -- bash -c 'printf "结果：5 通过，0 失败\n结果：7 通过，0 失败\n"' >/dev/null 2>&1
check "串联多套件求和（不是取最后一条）" "12" "$(total_of T13)"

# 与 surefire 二选一：mvn 跑时 stdout 也可能有同样字样，相加就是双计。
bash scripts/verify-run.sh T14 -- bash -c '
  mkdir -p m/target/surefire-reports
  printf "Tests run: 7, Failures: 0, Errors: 0, Skipped: 0\n" > m/target/surefire-reports/r.txt
  printf "结果：9 通过，0 失败\n"' >/dev/null 2>&1
check "surefire 在场时不与 stdout 相加" "7" "$(total_of T14)"
check "来源仍标 surefire" 1 "$(grep -c '来源 surefire-reports，非 stdout' .ai/verify/T14.log)"

bash scripts/verify-run.sh T15 -- bash -c 'printf "通过 3，失败 0\n"' >/dev/null 2>&1
check "认不出计数就不写该行（不编 total=0）" 0 "$(grep -c '^# tests:' .ai/verify/T15.log)"

echo
printf "结果：%d 通过，%d 失败\n" "$pass" "$fail"
[ "$fail" -eq 0 ] || exit 1
