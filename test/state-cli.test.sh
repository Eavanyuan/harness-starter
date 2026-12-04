#!/usr/bin/env bash
# state 子命令（R4）自测：state.json 只由程序写。
#
# 为什么需要它：state.json 长期由 agent 用 Write/Edit 全量手改（复盘：60+ 次，锚点失效重试 5–6 次）。
# 手改的失败多半是静默的——锚点没命中就改到了别处，JSON 还能解析，判据照样绿。
# 这个套件守的是四件事：
#   1. 写入是**原子的**：中途不会有半份 state，并发两个写入不互相吃掉；
#   2. 键序是**稳定**的：fmt 两次结果一致，且只动顺序不动内容（stage_history 不许排序）；
#   3. 写前校验**与 hook 同源**：无证据 / 红日志 / 缺验收标准一律拒写，不是另立一套；
#   4. 门禁结论带**作用域**：diff 之外的问题记账但不阻断（否则"清零"只能靠撒谎达成）。
#
# 不依赖 git 仓库：所有用例都在 mktemp 出来的临时目录里跑（state 判据本身不要求 git）。
set -uo pipefail
HERE="$(cd "$(dirname "$0")/.." && pwd)"
CLI="$HERE/scripts/harness-cli.mjs"
# 父进程若是 CI，checkVerify 的 mode 仍按 local 走；这里只清掉会改变行为的标记，
# 与 test/allowlist.test.sh 同一处理（学到的教训：被 CI 环境改变的测试本地永远红不了）。
unset CI GITHUB_ACTIONS CONTINUOUS_INTEGRATION BUILD_NUMBER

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

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
cd "$TMP" || exit 1

# 一份键序被打乱、且带一个未知字段的 state：fmt 要把它排整齐，但不能吃掉未知字段。
new_task() {
  local name="$1" acceptance="${2:-false}"
  mkdir -p ".ai/tasks/$name" .ai/verify
  cat > ".ai/tasks/$name/state.json" <<EOF
{"stage":"impl","todos":[{"id":"V1","stack":"backend","status":"pending","text":"统一验证","acceptance":null,"ooda_stage":"observe","files":[],"required_skills":[],"audit":{},"verify":null}],"meta":{"schema_version":3,"task":"$name","task_type":"feature","acceptance_required":$acceptance,"created_at":"2026-11-30T00:00:00Z","flow_tier":"M","risk_tier":"MEDIUM","status":"active"},"zz_custom":{"keep":"me"},"known_issues":[],"deviations":[],"blockers":[],"gate_result":{"stage":null,"last_check":null,"checks":[]},"artifacts":{},"stage_history":[{"stage":"rs","exited_at":"2026-11-29T00:00:00Z"},{"stage":"adr","exited_at":"2026-11-30T00:00:00Z"}]}
EOF
  printf '# cmd: true\n# exit_code: 0\n# commit: unknown\n' > ".ai/verify/V1.log"
}

runstate() { node "$CLI" state "$@" 2>&1; }
rc_of() { node "$CLI" state "$@" >/dev/null 2>&1; echo $?; }
field() { node -e 'const s=require(process.argv[1]); console.log(eval(process.argv[2]))' "$TMP/.ai/tasks/$1/state.json" "$2"; }

echo "== 1. fmt：键序固定 + 幂等（只动顺序，不动内容） =="
new_task t-fmt
check "首次 fmt 成功" "0" "$(rc_of fmt --task t-fmt)"
check "meta 在最前" "meta" "$(node -e 'const s=require(process.argv[1]);console.log(Object.keys(s)[0])' "$TMP/.ai/tasks/t-fmt/state.json")"
check "未知字段没被吃掉" "me" "$(field t-fmt 's.zz_custom.keep')"
check "stage_history 不排序（rs 仍在 adr 前）" "rs" "$(field t-fmt 's.stage_history[0].stage')"
check "再次 fmt → 无改动（rc=3）" "3" "$(rc_of fmt --task t-fmt)"
check "fmt 幂等：文件字节不变" "same" "$(before=$(cat .ai/tasks/t-fmt/state.json); node "$CLI" state fmt --task t-fmt >/dev/null 2>&1; [ "$before" = "$(cat .ai/tasks/t-fmt/state.json)" ] && echo same || echo diff)"

echo
echo "== 2. 原子写：不留临时文件、并发写不互相吃掉 =="
new_task t-atomic
node "$CLI" state todo add T1 --task t-atomic --text "甲" >/dev/null 2>&1
check "目录里没有 *.harness-tmp-* 残留" "0" "$(ls -a .ai/tasks/t-atomic | grep -c 'harness-tmp' || true)"
# 两个写入者同时上：文件锁把它们串起来，两条都要落盘（丢一条 = 静默丢工作）
node "$CLI" state todo add T2 --task t-atomic --text "乙" >/dev/null 2>&1 &
node "$CLI" state todo add T3 --task t-atomic --text "丙" >/dev/null 2>&1 &
wait
check "并发两条 add 都在" "T1,T2,T3,V1" "$(field t-atomic "s.todos.map(t=>t.id).join(',')")"

echo
echo "== 3. todo add：重复 id 拒绝、依赖必须存在 =="
new_task t-add
check "add T1" "0" "$(rc_of todo add T1 --task t-add --text "解析参数" --stack backend)"
check "重复 id 被拒（rc=1）" "1" "$(rc_of todo add T1 --task t-add --text "又一条")"
check "重复时没写进文件" "1" "$(field t-add "s.todos.filter(t=>t.id==='T1').length")"
check "depends_on 指向不存在的 id 被拒" "1" "$(rc_of todo add T2 --task t-add --text "乙" --depends-on T9)"
check "未知 flag 被拒（rc=64）" "64" "$(rc_of todo add T2 --task t-add --text "乙" --tests pass)"
check "非法 id 被拒（会变成日志文件名）" "64" "$(rc_of todo add '../x' --task t-add --text "穿越")"
# 预期耗时是"声明"不是"上限"：只校验形态（正整数毫秒），不强制必填。
# 带单位（90s）、0、负数都拒——一个被静默忽略的预算等于没有预算。
node "$CLI" state todo add T3 --task t-add --text "跑后端单测" --expected-ms 90000 >/dev/null 2>&1
check "expected-ms 写入数值" "90000" "$(field t-add "s.todos.find(t=>t.id==='T3').expected_ms")"
check "带单位的 90s 被拒（rc=64）" "64" "$(rc_of todo add T4 --task t-add --text "丙" --expected-ms 90s)"
check "0 被拒（没声明的意思是空，不是零预算）" "64" "$(rc_of todo add T4 --task t-add --text "丙" --expected-ms 0)"
node "$CLI" state todo add T5 --task t-add --text "丁" >/dev/null 2>&1
check "未声明时不写这个字段（默认形态不变）" "false" "$(field t-add "Object.prototype.hasOwnProperty.call(s.todos.find(t=>t.id==='T5'),'expected_ms')")"

echo
echo "== 4. todo done：没有证据/红证据/缺验收标准一律拒写 =="
new_task t-done
node "$CLI" state todo add T1 --task t-done --text "实现" --acceptance "空参返回全量" >/dev/null 2>&1
check "日志不存在 → 拒（rc=1）" "1" "$(rc_of todo done T1 --task t-done --verify-log .ai/verify/NOPE.log --tests pass --ooda audit --compile --feature-complete --quality-clean)"
printf '# exit_code: 2\n' > .ai/verify/RED.log
check "红日志 → 拒（rc=1）" "1" "$(rc_of todo done T1 --task t-done --verify-log .ai/verify/RED.log --tests pass --ooda audit --compile --feature-complete --quality-clean)"
check "缺 --quality-clean → 用法错（rc=64）" "64" "$(rc_of todo done T1 --task t-done --verify-log .ai/verify/V1.log --tests pass --ooda audit --compile --feature-complete)"
check "日志在 .ai/verify 之外 → 拒（rc=64）" "64" "$(rc_of todo done T1 --task t-done --verify-log docs/x.log --tests pass --ooda audit --compile --feature-complete --quality-clean)"
check "正常完成" "0" "$(rc_of todo done T1 --task t-done --verify-log .ai/verify/V1.log --tests pass --ooda audit --compile --feature-complete --quality-clean)"
check "status 落成 completed" "completed" "$(field t-done "s.todos.find(t=>t.id==='T1').status")"
check "verify.exit_code 从日志头取（不是自报）" "0" "$(field t-done "s.todos.find(t=>t.id==='T1').verify.exit_code")"
check "已完成的不许再 done（rc=3）" "3" "$(rc_of todo done T1 --task t-done --verify-log .ai/verify/V1.log --tests pass --ooda audit --compile --feature-complete --quality-clean)"

# 同源判据：acceptance_required=true 时，手改 hook 会拦，CLI 也必须拦——
# 否则 agent 会学会"绕开 CLI 用编辑器写"（这正是 R4 要消灭的路径）。
new_task t-acc true
node "$CLI" state todo add T1 --task t-acc --text "实现" --no-acceptance >/dev/null 2>&1
check "缺验收标准 + acceptance_required → 拒（rc=1）" "1" "$(rc_of todo done T1 --task t-acc --verify-log .ai/verify/V1.log --tests pass --ooda audit --compile --feature-complete --quality-clean)"
check "拒写后状态仍是 pending" "pending" "$(field t-acc "s.todos.find(t=>t.id==='T1').status")"

echo
echo "== 5. gate：作用域决定挡不挡，同名重跑覆盖 =="
new_task t-gate
check "repo 上的 fail 不阻断" "true" "$(runstate gate old_debt --task t-gate --scope repo --verdict fail >/dev/null 2>&1; field t-gate "s.gate_result.checks.find(c=>c.name==='old_debt').pass")"
check "diff 上的 fail 阻断" "false" "$(runstate gate cr --task t-gate --scope diff --verdict fail >/dev/null 2>&1; field t-gate "s.gate_result.checks.find(c=>c.name==='cr').pass")"
check "同名重跑覆盖（不追加）" "1" "$(field t-gate "s.gate_result.checks.filter(c=>c.name==='cr').length")"
check "无 scope 的 fail 按 diff（收紧）" "false" "$(runstate gate bare --task t-gate --verdict fail >/dev/null 2>&1; field t-gate "s.gate_result.checks.find(c=>c.name==='bare').pass")"
check "非法 verdict 被拒（rc=64）" "64" "$(rc_of gate x --task t-gate --scope diff --verdict ok)"
node "$CLI" state issue add --task t-gate --fingerprint "unused-import|a.java|x1" --symptom "旧的" >/dev/null 2>&1
check "指纹命中 → known 且不阻断" "known,true" "$(runstate gate k --task t-gate --scope diff --item 'unused-import|a.java|x1' >/dev/null 2>&1; field t-gate "[s.gate_result.checks.find(c=>c.name==='k').verdict,s.gate_result.checks.find(c=>c.name==='k').pass].join(',')")"
check "指纹未命中 → fail 且阻断" "fail,false" "$(runstate gate m --task t-gate --scope diff --item 'new|b.java|y1' >/dev/null 2>&1; field t-gate "[s.gate_result.checks.find(c=>c.name==='m').verdict,s.gate_result.checks.find(c=>c.name==='m').pass].join(',')")"

echo
echo "== 6. blocker / issue：登记与决议都留痕 =="
new_task t-blk
check "blocker add" "0" "$(rc_of blocker add --task t-blk --question "许可证换不换" --options "换,续" --phase done)"
check "phase 落到 done（不挡评审）" "done" "$(field t-blk 's.blockers[0].blocks_phase')"
check "同一问题重复登记被拒" "1" "$(rc_of blocker add --task t-blk --question "许可证换不换")"
check "resolve 必须记名（rc=64）" "64" "$(rc_of blocker resolve 1 --task t-blk --decision "续")"
check "resolve 成功" "0" "$(rc_of blocker resolve 1 --task t-blk --decision "续" --by "张三")"
check "决议与人都落盘" "true/张三" "$(field t-blk 's.blockers[0].resolved+"/"+s.blockers[0].resolved_by')"
check "已决议的再 resolve（rc=3）" "3" "$(rc_of blocker resolve 1 --task t-blk --decision "换" --by "李四")"
node "$CLI" state issue add --task t-blk --fingerprint f1 --symptom a >/dev/null 2>&1
check "同一指纹重复登记被拒（rc=1）" "1" "$(rc_of issue add --task t-blk --fingerprint f1 --symptom b)"

echo
echo "== 7. wbs gen：模板 4 章节 + 必备列 + 幂等 =="
new_task t-wbs
node "$CLI" state todo add T1 --task t-wbs --text "解析参数" --stack backend --acceptance "空参返回全量" --spec-ref 'fs#§4.1@abc1234' >/dev/null 2>&1
node "$CLI" state todo add V1 --task t-wbs --text "统一验证：编译 + 定向测试" --stack backend --acceptance "全绿零警告" --spec-ref 'fs#§4.9@abc1234' >/dev/null 2>&1
check "生成成功" "0" "$(rc_of wbs gen --task t-wbs --out docs/02-features/t-wbs.wbs.md)"
check "4 个模板章节都在" "4" "$(grep -c '^## ' docs/02-features/t-wbs.wbs.md)"
check "必备列齐全" "yes" "$(head -20 docs/02-features/t-wbs.wbs.md | grep -q '| id | 栈 | 任务 | 验收标准 | spec_ref | depends_on |' && echo yes || echo no)"
check "TODO 行被投影进来" "yes" "$(grep -q '^| T1 |' docs/02-features/t-wbs.wbs.md && echo yes || echo no)"
check "第二次生成无改动（幂等）" "3" "$(node "$CLI" state wbs gen --task t-wbs --out docs/02-features/t-wbs.wbs.md >/dev/null 2>&1; echo $?)"
check "拒绝写到 docs/ 之外" "64" "$(rc_of wbs gen --task t-wbs --out scripts/x.wbs.md)"
check "拒绝非 .wbs.md 后缀" "64" "$(rc_of wbs gen --task t-wbs --out docs/02-features/x.md)"

echo
echo "== 8. 任务定位：多任务必须显式 --task =="
new_task t-a
new_task t-b
check "不给 --task 且有多个任务 → 用法错（rc=64）" "64" "$(rc_of fmt)"
check "--task 指定后正常" "0" "$(rc_of fmt --task t-a)"
check "不存在的任务 → rc=1" "1" "$(rc_of fmt --task nope)"
# `state --help` 是第一个 token 就是 flag 的形态：它走不到逐动词解析（那里才认 --help），
# 漏了这一步的帮助命令会报"不认识的动词：--help"——一个连怎么用都要猜的命令。
check "state --help 退出 0" "0" "$(node "$CLI" state --help >/dev/null 2>&1; echo $?)"
check "state --help 打了用法" "yes" "$(node "$CLI" state --help 2>&1 | grep -q 'state.json 只由程序写' && echo yes || echo no)"

printf "\n结果：%d 通过，%d 失败\n" "$pass" "$fail"
[ "$fail" -eq 0 ] || exit 1
