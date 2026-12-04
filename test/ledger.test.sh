#!/usr/bin/env bash
# 账本读取端自测 —— 观测面只写不读，等于没有观测面（失效点 §26）。
#
# 这里测的是"报告有没有把人需要判断的东西说出来"：
#   · 真实拦截与自测流量分开（混在一起，基线立刻失去意义）；
#   · 按规则聚合（只记 hook 名，问不出"哪条规则在拦"）；
#   · events 心跳（只有 deny 时，"没拦人"和"没接上"长得一样）。
#
# 用法：bash test/ledger.test.sh     全部通过退出 0
set -uo pipefail

HERE="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

export HARNESS_LEDGER_DIR="$TMP/ledger"
OUT="$TMP/out.txt"
JSONOUT="$TMP/out.json"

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

run() { node "$HERE/scripts/ledger-report.mjs" "$@" >"$OUT" 2>&1; }
# `--` 不可省：模式以 - 开头（如 '-27.9%'）时 grep 会把它当成选项。
has() { grep -q -- "$1" "$OUT" && echo ok || echo missing; }

echo "== 1. 没有账本时要说清"不是没拦过"和"没接上"的区别 =="
run
check "没有账本 → 不崩，exit 0" 0 "$?"
check "提示门禁可能没接上（不把空白当干净）" ok "$(has '门禁根本没接上')"

echo "== 2. 真实拦截与自测流量必须分开 =="
mkdir -p "$HARNESS_LEDGER_DIR"
NOW="$(node -e 'process.stdout.write(new Date().toISOString())')"
cat > "$HARNESS_LEDGER_DIR/deny.jsonl" <<EOF
{"ts":"$NOW","hook":"guard_command","rule":"rm -rf /","target":"rm -rf /tmp/x","source":"tool"}
{"ts":"$NOW","hook":"guard_command","rule":"rm -rf /","target":"rm -rf /tmp/y","source":"tool"}
{"ts":"$NOW","hook":"guard_write","rule":"block","target":".env","source":"selftest"}
EOF
run
check "真实 2 条、自测 1 条分开计" ok "$(has '3 条拦截（真实 2，自测 1）')"
check "按规则名聚合（不是只记 hook 名）" ok "$(has 'guard_command｜rm -rf /')"
check "自测流量不进真实基线" ok "$(has '按规则（真实拦截）')"

echo "== 3. 同一条规则反复拦 → 要提示回看原话 =="
for i in 1 2 3 4 5; do
  printf '{"ts":"%s","hook":"guard_command","rule":"skipTests","target":"mvn -DskipTests x","source":"tool"}\n' "$NOW" >> "$HARNESS_LEDGER_DIR/deny.jsonl"
done
run
check "≥5 次时提示核对是否规则写宽" ok "$(has '该回看被拦的原话')"

echo "== 4. 没有 events → 明确说无法证明门禁在线 =="
check "点名"没法证明在线"" ok "$(has '无法证明门禁在任意时段在线')"

echo "== 5. 有 events → 报在线条数、覆盖整点、最近一次 =="
cat > "$HARNESS_LEDGER_DIR/events.jsonl" <<EOF
{"ts":"$NOW","hook":"session_start","type":"session","detail":{}}
{"ts":"$NOW","hook":"session_start","type":"session","detail":{}}
EOF
run
check "报出在线条数与整点数" ok "$(has '门禁在线记录（events）：2 条，覆盖')"
check "说明它的用途是有分母" ok "$(has '拦截次数才有分母')"
check "有 events 后不再说'无法证明在线'" missing "$(has '无法证明门禁在任意时段在线')"

echo "== 6. 坏行不猜内容，也不崩 =="
printf 'not-json\n{"ts":"%s","hook":"guard_write","rule":"block","source":"tool"\n' "$NOW" >> "$HARNESS_LEDGER_DIR/deny.jsonl"
run
check "坏行后仍 exit 0" 0 "$?"
check "坏行计数提示" ok "$(has '行无法解析')"

echo "== 7. --json 里要有 events（给自动化用）=="
node "$HERE/scripts/ledger-report.mjs" --json >"$JSONOUT" 2>&1
node -e '
const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));
const ok = j.events && j.events.total === 2 && Array.isArray(j.events.by_type) && j.events.online_hours >= 1;
process.stdout.write(ok ? "ok" : JSON.stringify(j.events));
' "$JSONOUT" > "$TMP/j.txt" 2>&1
check "--json 里 events.total / by_type / online_hours 齐备" ok "$(cat "$TMP/j.txt")"

echo "== 8. 放宽口径（verdict=known）必须有读取端 =="
# R2 把"挡不挡"从"过没过"里拆出来后，known 成了唯一放宽通道，风险表要求它"被看到"。
# 这里钉三件事：能数出来、能指到是哪条检查、没放宽时也说得清（而不是静默空白）。
export HARNESS_TASKS_DIR="$TMP/tasks"
mkdir -p "$HARNESS_TASKS_DIR/t1"
cat > "$HARNESS_TASKS_DIR/t1/state.json" <<'EOF'
{"stage":"done","gate_result":{"stage":"done","checks":[
 {"name":"regression","pass":false,"verdict":"known","scope":"diff","items":[{"fingerprint":"TransactionTest$Index","verdict":"known"}]},
 {"name":"lint","pass":true,"verdict":"pass","scope":"diff"},
 {"name":"legacy","pass":true}
]}}
EOF
run --known
check "--known 退出 0" 0 "$?"
check "数到 1 条放宽（pass 与缺 verdict 的旧记录不算）" ok "$(has '共 1 次')"
check "报出是哪条检查" ok "$(has 'regression')"
check "报出命中的指纹" ok "$(has 'TransactionTest')"

mkdir -p "$TMP/empty"
HARNESS_TASKS_DIR="$TMP/empty" node "$HERE/scripts/ledger-report.mjs" --known >"$OUT" 2>&1
check "没有放宽记录时说清（不当成空白）" ok "$(has '一次没用过')"

echo "== 9. usage 账本：产证耗时 / 通过率的读取端（P0 最小版）=="
# 只读 verify-run 亲眼看到的事实：耗时、exit_code、用例数。token 与成本留空——
# 宿主不给就不编，否则"省了 49% 成本"这类结论没有分母。
export HARNESS_LEDGER_DIR="$TMP/ledger-usage"
mkdir -p "$HARNESS_LEDGER_DIR"
run --usage
check "没有 usage 时说明它由谁产出" ok "$(has '没有产证记录')"

node -e '
const fs = require("fs");
const now = new Date().toISOString();
const rows = [];
for (const ms of [42000, 44000, 41000, 45000]) {
  rows.push({ ts: now, kind: "verify", task: "t", id: "a", duration_ms: ms, exit_code: 0, tests_total: 100, profile: "full" });
}
[31000, 33000, 30000].forEach((ms, i) => {
  rows.push({ ts: now, kind: "verify", task: "t", id: "b" + i, duration_ms: ms, exit_code: i < 2 ? 0 : 1, tests_total: 100, profile: "lean" });
});
fs.writeFileSync(process.argv[1], rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
' "$HARNESS_LEDGER_DIR/usage.jsonl"

run --usage
check "--usage 退出 0" 0 "$?"
check "按 profile 分组" ok "$(has 'full')"
check "报出中位耗时" ok "$(has '43.0s')"
check "报出通过率（exit_code 口径）" ok "$(has '67%')"
check "说清为什么没有 token 列" ok "$(has '没有 token')"

run --compare full,lean
check "--compare 退出 0" 0 "$?"
check "给出中位耗时降幅" ok "$(has '-27.9%')"
check "给出通过率变化" ok "$(has '-33.3%')"
check "样本够时给判读口径（快但通过率掉 = 把成本挪给返工）" ok "$(has '把成本挪给了返工')"

run --compare full,nope
check "缺一组时不给结论，只说没有分母" ok "$(has '没有记录')"

export HARNESS_LEDGER_DIR="$TMP/ledger-small"
mkdir -p "$HARNESS_LEDGER_DIR"
printf '%s\n%s\n' \
  '{"ts":"2026-12-04T00:00:00Z","kind":"verify","id":"a","duration_ms":1000,"exit_code":0,"profile":"full"}' \
  '{"ts":"2026-12-04T00:00:00Z","kind":"verify","id":"b","duration_ms":900,"exit_code":0,"profile":"lean"}' \
  > "$HARNESS_LEDGER_DIR/usage.jsonl"
run --compare full,lean
check "样本 <3 时明确说不能当结论" ok "$(has '样本不足')"

echo
printf "结果：%d 通过，%d 失败\n" "$pass" "$fail"
[ "$fail" -eq 0 ] || exit 1
