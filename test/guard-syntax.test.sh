#!/usr/bin/env bash
# 结构哨兵自测（hooks/guard_syntax.mjs，方案 R10）。
#
# 只测"拦得住"是不够的：拦截全绿可能只是脚本崩了。所以
#   · 每个负向用例要求命中**具体判据名**（json-parse / yaml-tab），不是随便非零；
#   · 每个正向用例必须确认放行——门禁最贵的失败是误拦，不是漏拦；
#   · indent-shift 必须"告警但放行"，因为整体重排是合法操作，拦了就会教人关 hook。
#
# 用法：bash test/guard-syntax.test.sh
set -uo pipefail

HERE="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

export HARNESS_ROOT="$TMP/root"
export HARNESS_LEDGER_DIR="$TMP/ledger"
export HARNESS_LEDGER_SOURCE=selftest
mkdir -p "$HARNESS_ROOT/conf" "$HARNESS_ROOT/src"

# 默认配置（与仓库里的 gates.syntaxGuard 同值）。禁用开关另有用例覆盖。
cat > "$HARNESS_ROOT/harness.config.json" <<'EOF'
{ "gates": { "syntaxGuard": { "enabled": true, "blockOn": ["json-parse", "yaml-tab"], "warnOn": ["indent-shift"] } } }
EOF

ERR="$TMP/stderr"
PAYLOAD="$TMP/payload.json"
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

check_err() {
  if grep -q "$2" "$ERR"; then
    printf "  \033[32m✓\033[0m %s\n" "$1"
    pass=$((pass + 1))
  else
    printf "  \033[31m✗\033[0m %s（stderr 未命中 %s）\n" "$1" "$2"
    fail=$((fail + 1))
  fi
}

# 载荷用 node 拼，避免手写 JSON 转义把换行/引号写坏（那正是本 hook 要拦的事，测试自己先犯就没意义）。
mkpayload() {
  node -e '
    const [t, p, e] = process.argv.slice(1);
    const inp = e ? JSON.parse(e) : {};
    process.stdout.write(JSON.stringify({ tool_name: t, tool_input: Object.assign({ file_path: p }, inp) }));
  ' "$1" "$2" "${3:-"{}"}" > "$PAYLOAD"
}

run_guard() {
  local code=0
  node "$HERE/hooks/guard_syntax.mjs" < "$PAYLOAD" >/dev/null 2>"$ERR" || code=$?
  echo "$code"
}

echo "== 1. 合法 JSON 整篇写入 → 放行 =="
mkpayload Write "conf/ok.json" '{"content":"{\"a\":1}"}'
check "合法 JSON 放行" 0 "$(run_guard)"

echo "== 2. 坏 JSON 整篇写入 → 拦，且报 json-parse =="
mkpayload Write "conf/bad.json" '{"content":"{\"a\":1,}"}'
check "坏 JSON 必拦" 2 "$(run_guard)"
check_err "判据是 json-parse" "json-parse"

echo "== 3. YAML 用 tab 缩进 → 拦，且报行号 =="
printf 'a:\n\tb: 1\n' > "$HARNESS_ROOT/conf/tab.yml"
mkpayload Write "conf/tab.yml" '{"content":"a:\n\tb: 1\n"}'
check "tab 缩进必拦" 2 "$(run_guard)"
check_err "判据是 yaml-tab" "yaml-tab"

echo "== 4. YAML 用空格缩进 → 放行（不许把正常写法当错）=="
mkpayload Write "conf/ok.yml" '{"content":"a:\n  b: 1\n  c: 2\n"}'
check "空格缩进放行" 0 "$(run_guard)"

echo "== 5. 只改缩进（内容一字未变）→ 告警但放行 =="
printf 'server:\n  port: 8080\n  host: localhost\n' > "$HARNESS_ROOT/conf/app.yml"
mkpayload Edit "conf/app.yml" '{"old_string":"  port: 8080\n  host: localhost","new_string":"    port: 8080\n    host: localhost"}'
check "缩进位移放行" 0 "$(run_guard)"
check_err "但必须留下告警" "WARN (indent-shift)"

echo "== 6. 改的是内容而不是缩进 → 不该告警（告警噪声会教人忽略告警）=="
mkpayload Edit "conf/app.yml" '{"old_string":"  port: 8080","new_string":"  port: 9090"}'
check "内容改动放行" 0 "$(run_guard)"
if grep -q "indent-shift" "$ERR"; then
  printf "  \033[31m✗\033[0m 内容改动误报缩进位移\n"; fail=$((fail + 1))
else
  printf "  \033[32m✓\033[0m 内容改动不误报\n"; pass=$((pass + 1))
fi

echo "== 7. YAML 里把 tab 塞进既有文件 → 拦（终极形态：改一笔整份坏掉）=="
printf 'a:\n  b: 1\n' > "$HARNESS_ROOT/conf/mix.yml"
mkpayload Edit "conf/mix.yml" '{"old_string":"  b: 1","new_string":"\tb: 1"}'
check "tab 混入必拦" 2 "$(run_guard)"

echo "== 8. JSON 改坏（删掉右括号）→ 拦 =="
printf '{"a": 1}\n' > "$HARNESS_ROOT/conf/edit.json"
mkpayload Edit "conf/edit.json" '{"old_string":"{\"a\": 1}","new_string":"{\"a\": 1"}'
check "改坏的 JSON 必拦" 2 "$(run_guard)"

echo "== 9. 非结构化文件（.java）改缩进 → 完全不干预 =="
printf 'class A {\n  void f() {}\n}\n' > "$HARNESS_ROOT/src/A.java"
mkpayload Edit "src/A.java" '{"old_string":"  void f() {}","new_string":"    void f() {}"}'
check "代码缩进重排不干预" 0 "$(run_guard)"
if grep -q "guard_syntax" "$ERR"; then
  printf "  \033[31m✗\033[0m 对 .java 输出了哨兵信息\n"; fail=$((fail + 1))
else
  printf "  \033[32m✓\033[0m 对 .java 静默\n"; pass=$((pass + 1))
fi

echo "== 10. 非写类工具 → 不干预 =="
mkpayload Read "conf/tab.yml"
check "Read 不判结构" 0 "$(run_guard)"

echo "== 11. 输入损坏 → fail-closed =="
printf 'not-json' > "$PAYLOAD"
check "坏输入按拦截处理" 2 "$(run_guard)"

echo "== 12. 开关：enabled=false → 整体停用 =="
cat > "$HARNESS_ROOT/harness.config.json" <<'EOF'
{ "gates": { "syntaxGuard": { "enabled": false } } }
EOF
mkpayload Write "conf/bad2.json" '{"content":"{bad"}'
check "停用后放行" 0 "$(run_guard)"

echo "== 13. 配置读不出来 → 用默认值，不因配置缺失把全仓写死 =="
rm -f "$HARNESS_ROOT/harness.config.json"
mkpayload Write "conf/bad3.json" '{"content":"{bad"}'
check "无配置仍按默认拦坏 JSON" 2 "$(run_guard)"

echo "== 14. 拒绝必须留账（误拦率基线靠它）=="
if [ -s "$HARNESS_LEDGER_DIR/deny.jsonl" ]; then
  printf "  \033[32m✓\033[0m deny 已入账\n"; pass=$((pass + 1))
else
  printf "  \033[31m✗\033[0m deny 未入账（ledger-report 会统计不到误拦率）\n"; fail=$((fail + 1))
fi

echo
printf "结果：%d 通过，%d 失败\n" "$pass" "$fail"
[ "$fail" -eq 0 ] || exit 1
