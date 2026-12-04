#!/usr/bin/env bash
# handoff（工作记忆）自测 —— 上下文将满时，最贵的信息不是"还剩几项"。
#
# 守四件事：
#   1. **读回**：full 档注入最新一份 handoff 的前 25 行，其余只给路径；
#   2. **不越权**：light 档只给路径不给内容（强模型自己找，但要知道它存在）；
#   3. **不膨胀**：没有 handoff 时只提一句，不编内容；
#   4. **不是状态源**：与 state.json 冲突以 state.json 为准（文案里明说）。
#
# 用法：bash test/handoff.test.sh     全部通过退出 0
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

new_root() {
  local d
  d="$(mktemp -d)"
  mkdir -p "$d/.ai/tasks/demo"
  # 判档需要配置：claude-* → light，其它 → full。
  cp "$HERE/harness.config.json" "$d/harness.config.json"
  cat > "$d/.ai/tasks/demo/state.json" <<'EOF'
{"meta":{"task":"demo"},"stage":"impl","todos":[{"id":"T1","status":"doing"}],"blockers":[]}
EOF
  printf '%s' "$d"
}
# 账本写到临时目录：session_start 的心跳默认落在 REPO_ROOT，测试不该污染真仓库。
# 模型档位用 `HARNESS_MODEL=… ss <root>` 传：函数内不再改它，只覆盖 ROOT 与账本目录。
ss() {
  ( cd "$1" && HARNESS_ROOT="$PWD" HARNESS_LEDGER_DIR="$PWD/.ai/ledger" node "$HERE/hooks/session_start.mjs" </dev/null 2>/dev/null )
}

echo "== 1. full 档：注入最新 handoff 的前 25 行（带 | 前缀，与 harness 自己的话区分）=="
R="$(new_root)"
cat > "$R/.ai/tasks/demo/handoff.md" <<'EOF'
# demo 交接笔记

## 已确认事实
- 后端单测全绿
EOF
out="$(HARNESS_MODEL=qwen-9 ss "$R")"
check "给出文件路径与行数" ok "$(printf '%s' "$out" | grep -q '工作记忆 handoff：.ai/tasks/demo/handoff.md' && echo ok || echo missing)"
check "注入正文" ok "$(printf '%s' "$out" | grep -q '^  | ## 已确认事实' && echo ok || echo missing)"
check "声明它不是状态源" ok "$(printf '%s' "$out" | grep -q '以 state.json 为准' && echo ok || echo missing)"
rm -rf "$R"

echo "== 2. handoff 过长：截断并说清还有多少行（不把开场变成第二份文档）=="
R="$(new_root)"
{ echo "# 长笔记"; i=1; while [ "$i" -le 40 ]; do echo "- 第 $i 条事实"; i=$((i + 1)); done; } > "$R/.ai/tasks/demo/handoff.md"
out="$(HARNESS_MODEL=qwen-9 ss "$R")"
check "只注入 25 行正文（省略行不计）" 25 "$(printf '%s' "$out" | grep '^  | ' | grep -vc '^  | …')"
check "提示剩余行数" ok "$(printf '%s' "$out" | grep -q '还有 16 行，读原文' && echo ok || echo missing)"
rm -rf "$R"

echo "== 3. full 档没有 handoff：只说一句，不编内容 =="
R="$(new_root)"
out="$(HARNESS_MODEL=qwen-9 ss "$R")"
check "提示去写 handoff" ok "$(printf '%s' "$out" | grep -q '没有 handoff.md' && echo ok || echo missing)"
check "不出现注入前缀" none "$(printf '%s' "$out" | grep -q '^  | ' && echo has || echo none)"
rm -rf "$R"

echo "== 4. light 档：只给路径，不注入内容（强模型自己找，但要知道它存在）=="
R="$(new_root)"
printf '# note\n## 已确认事实\n- x\n' > "$R/.ai/tasks/demo/handoff.md"
out="$(HARNESS_MODEL=claude-test ss "$R")"
check "给出手off路径" ok "$(printf '%s' "$out" | grep -q '.ai/tasks/demo/handoff.md' && echo ok || echo missing)"
check "不注入正文" none "$(printf '%s' "$out" | grep -q '^  | ' && echo has || echo none)"
check "不列任务清单（light 的既有约定没被这次改动破坏）" none "$(printf '%s' "$out" | grep -q '进行中的任务' && echo has || echo none)"
rm -rf "$R"

echo "== 5. light 档没有 handoff：不追加提示（light 档不啰嗦）=="
R="$(new_root)"
out="$(HARNESS_MODEL=claude-test ss "$R")"
check "不提 handoff" none "$(printf '%s' "$out" | grep -q 'handoff' && echo has || echo none)"
rm -rf "$R"

echo "== 6. 空 handoff 当作没有（写了一半就放弃的文件不该被当成笔记）=="
R="$(new_root)"
: > "$R/.ai/tasks/demo/handoff.md"
out="$(HARNESS_MODEL=qwen-9 ss "$R")"
check "回落到「没有 handoff」的提示" ok "$(printf '%s' "$out" | grep -q '没有 handoff.md' && echo ok || echo missing)"
rm -rf "$R"

echo "== 7. 多个任务都有 handoff：只注入最新一份，其余给路径 =="
R="$(new_root)"
mkdir -p "$R/.ai/tasks/other"
cat > "$R/.ai/tasks/other/state.json" <<'EOF'
{"meta":{"task":"other"},"stage":"impl","todos":[{"id":"T1","status":"doing"}],"blockers":[]}
EOF
printf '# old\n' > "$R/.ai/tasks/other/handoff.md"
sleep 0.05
printf '# new\n## 下一步\n- 接 T2\n' > "$R/.ai/tasks/demo/handoff.md"
out="$(HARNESS_MODEL=qwen-9 ss "$R")"
check "注入的是较新的那份" ok "$(printf '%s' "$out" | grep -q '^  | ## 下一步' && echo ok || echo missing)"
check "另一份只给路径" ok "$(printf '%s' "$out" | grep -q '另有 handoff：.ai/tasks/other/handoff.md' && echo ok || echo missing)"
rm -rf "$R"

echo "== 8. todo done：还剩未完成项时提醒更新 handoff，收尾时不再啰嗦 =="
R="$(new_root)"
mkdir -p "$R/.ai/verify"
printf '# cmd: true\n# exit_code: 0\n# commit: unknown\n' > "$R/.ai/verify/T1.log"
printf '# cmd: true\n# exit_code: 0\n# commit: unknown\n' > "$R/.ai/verify/T2.log"
cat > "$R/.ai/tasks/demo/state.json" <<'EOF'
{"stage":"impl","meta":{"schema_version":3,"task":"demo","task_type":"feature","acceptance_required":true,"created_at":"2026-12-04T00:00:00Z","flow_tier":"M","risk_tier":"MEDIUM","status":"active"},"todos":[{"id":"T1","status":"pending","text":"a","acceptance":"a","ooda_stage":"observe","files":[],"required_skills":[],"audit":{},"verify":null},{"id":"T2","status":"pending","text":"b","acceptance":"b","ooda_stage":"observe","files":[],"required_skills":[],"audit":{},"verify":null}],"known_issues":[],"deviations":[],"blockers":[],"gate_result":{"stage":null,"last_check":null,"checks":[]},"artifacts":{},"stage_history":[]}
EOF
out1="$( cd "$R" && node "$HERE/scripts/harness-cli.mjs" state todo done T1 --verify-log .ai/verify/T1.log --tests pass --ooda audit --compile --feature-complete --quality-clean --task demo 2>&1 )"
check "还有 1 项 → 提醒写 handoff" ok "$(printf '%s' "$out1" | grep -q '还剩 1 项' && echo ok || echo missing)"
out2="$( cd "$R" && node "$HERE/scripts/harness-cli.mjs" state todo done T2 --verify-log .ai/verify/T2.log --tests pass --ooda audit --compile --feature-complete --quality-clean --task demo 2>&1 )"
check "全部完成 → 不再提醒" none "$(printf '%s' "$out2" | grep -q '还剩' && echo has || echo none)"
rm -rf "$R"

echo
if [ "$fail" -eq 0 ]; then
  printf "\033[32m全部通过\033[0m：%s 项\n" "$pass"
  exit 0
fi
printf "\033[31m失败 %s 项\033[0m（通过 %s）\n" "$fail" "$pass"
exit 1
