#!/usr/bin/env bash
# 已知环境问题登记处自测（scripts/known-issues.mjs，方案 R9）。
#
# 核心判据只有一条，但它是这套东西成不成立的关键：
#   **同一个用例换了错法，不能因为卷子眼熟就放过。**
# 所以每个"命中"用例都必须同时验证反向——签名不符时必须按新失败处理。
# 另外钉子两条：缺指纹的登记不参与匹配、同一 (project,test) 不许长出重复条目。
#
# 用法：bash test/known-issues.test.sh
set -uo pipefail

HERE="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
W="$TMP/work"
mkdir -p "$W/.ai"
cd "$W" || exit 1

ki() { node "$HERE/scripts/known-issues.mjs" "$@"; }
jq_get() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const o=JSON.parse(s);const v=process.argv[1].split(".").reduce((a,k)=>a==null?a:a[k],o);console.log(Array.isArray(v)?v.length:v)})' "$1"; }

pass=0
fail=0
check() {
  if [ "$2" = "$3" ]; then
    printf "  \033[32m✓\033[0m %s\n" "$1"; pass=$((pass + 1))
  else
    printf "  \033[31m✗\033[0m %s  (期望 %s，实际 %s)\n" "$1" "$2" "$3"; fail=$((fail + 1))
  fi
}
has() { if echo "$2" | grep -q "$3"; then echo yes; else echo no; fi; }

echo "== 1. 空登记处：不报错，也不假装有结论 =="
OUT="$(ki list 2>&1)"; RC=$?
check "list 空表退 0" 0 "$RC"
check "提示首次怎么用" "yes" "$(has x "$OUT" '首次遇到')"

echo "== 2. 没登记过的失败 → 按真失败处理（退 1，可直接写进 if）=="
RC=0; OUT="$(ki match --test TransactionTest 2>&1)" || RC=$?
check "未命中退 1" 1 "$RC"
check "说明是新失败" "yes" "$(has x "$OUT" '新失败')"

echo "== 3. 登记（带指纹）=="
ki add --project backend --test TransactionTest --verdict order_dependent \
  --sig "TransactionSystemException: nested transaction not supported" >/dev/null
check "台账文件已生成" "yes" "$([ -f .ai/known-env-issues.json ] && echo yes || echo no)"
check "首条 id = ENV-001" "ENV-001" "$(node -e 'const d=require("./.ai/known-env-issues.json");console.log(d.issues[0].id)')"

echo "== 4. 同一失败命中（用证据日志推签名）=="
printf '# cmd: x\n# exit_code: 1\norg.springframework.transaction.TransactionSystemException: nested transaction not supported at Foo.java:42\n' > fail.log
RC=0; OUT="$(ki match --test TransactionTest --log fail.log 2>&1)" || RC=$?
check "命中退 0" 0 "$RC"
check "报出条目 id" "yes" "$(has x "$OUT" 'ENV-001')"
check "提示记账" "yes" "$(has x "$OUT" 'hit ENV-001')"

echo "== 5. 同一个用例、不同的错法 → 必须按新失败处理 =="
RC=0; OUT="$(ki match --test TransactionTest --sig "java.lang.NullPointerException: xyz" 2>&1)" || RC=$?
check "签名不符退 1" 1 "$RC"
check "说明签名不符" "yes" "$(has x "$OUT" '错误签名不符')"

echo "== 6. 只给测试名不给签名 → 判不了，不猜 =="
RC=0; OUT="$(ki match --test TransactionTest 2>&1)" || RC=$?
check "无法区分时退 1" 1 "$RC"
check "要人补签名" "yes" "$(has x "$OUT" '无法区分')"

echo "== 7. 只给测试名不给签名的登记：不参与匹配 =="
ki add --project backend --test FlakyOneTest --verdict flaky >/dev/null
RC=0; OUT="$(ki match --test FlakyOneTest 2>&1)" || RC=$?
check "缺指纹的条目不算命中" 1 "$RC"
check "明确说是缺指纹" "yes" "$(has x "$OUT" '缺指纹')"

echo "== 8. 同一 (project,test) 重复 add → 更新而不是新增 =="
ki add --project backend --test FlakyOneTest --verdict flaky --sig "TimeoutException: x" >/dev/null
check "条目数没有变多（2 条）" 2 "$(node -e 'console.log(require("./.ai/known-env-issues.json").issues.length)')"
RC=0; OUT="$(ki match --test FlakyOneTest --sig "TimeoutException: x" 2>&1)" || RC=$?
check "补上指纹后即可命中" 0 "$RC"

echo "== 9. 测试名归一化：带包名/带扩展名也算同一个 =="
RC=0; ki match --test "com.taosdata.TransactionTest" --sig "TransactionSystemException: nested transaction" >/dev/null 2>&1 || RC=$?
check "全限定名也能命中" 0 "$RC"
RC=0; ki match --test "TransactionTest.java" --sig "TransactionSystemException: nested transaction" >/dev/null 2>&1 || RC=$?
check "带 .java 也能命中" 0 "$RC"

echo "== 10. hit 记账 =="
OUT="$(ki hit ENV-001 2>&1)"
check "计数变成 1" 1 "$(node -e 'console.log(require("./.ai/known-env-issues.json").issues.find(i=>i.id==="ENV-001").hits)')"
check "提醒反复命中该去修" "yes" "$(has x "$OUT" '仓库层修')"

echo "== 11. stats 给出该修了的依据 =="
OUT="$(ki stats 2>&1)"
check "列出未关闭条数" "yes" "$(has x "$OUT" '未关闭 2 条')"
check "按 verdict 汇总" "yes" "$(has x "$OUT" 'order_dependent: 1')"

echo "== 12. --json 可机读（给后续门禁消费）=="
OUT="$(ki match --test TransactionTest --sig "TransactionSystemException: nested transaction" --json 2>&1)"
check "result = known" "known" "$(echo "$OUT" | jq_get result)"
OUT="$(ki list --json 2>&1)"
check "list --json 是数组（2 条）" 2 "$(echo "$OUT" | jq_get length)"

echo "== 13. backlog：凑不出症状的问题单列，不塞进 issues =="
node -e 'const f=".ai/known-env-issues.json";const d=require("./"+f);d.backlog=[{symptom:"TDengine 许可证过期",project:"backend",why_not_registered:"先于用例的启动问题"}];require("fs").writeFileSync(f,JSON.stringify(d,null,2))'
OUT="$(ki list 2>&1)"
check "backlog 被列出来" "yes" "$(has x "$OUT" 'TDengine 许可证过期')"
check "backlog 没混进 issues" 2 "$(node -e 'console.log(require("./.ai/known-env-issues.json").issues.length)')"

echo "== 14. 数据文件坏掉 → 显式失败，不当成空表 =="
cp .ai/known-env-issues.json ./bak.json
printf 'not json' > .ai/known-env-issues.json
RC=0; ki list >/dev/null 2>&1 || RC=$?
check "坏文件退 65" 65 "$RC"
cp ./bak.json .ai/known-env-issues.json

echo "== 15. 用法错误退 64 =="
RC=0; ki match >/dev/null 2>&1 || RC=$?
check "match 缺 --test 退 64" 64 "$RC"
RC=0; ki add --test X --verdict nope >/dev/null 2>&1 || RC=$?
check "非法 verdict 退 64" 64 "$RC"
RC=0; ki >/dev/null 2>&1 || RC=$?
check "无子命令退 64" 64 "$RC"

echo "== 15b. 判定侧消费：命中已知只放行这一轮，换错法仍判红 =="
# 在此之前 known-issues 只有 CLI 和自测，判定侧从不读它——登记了也不会省下那半小时。
# 这组钉的是"接上了"以及三条保守边界：取不到测试名不猜、签名不符不放、测试名不同不放。
mkdir -p .ai/verify
log() { cat > ".ai/verify/$1.log"; }
log KE-hit <<'LOG'
# cmd: mvn -q test -Dtest=TransactionTest
# exit_code: 1
# ---- output ----
org.springframework.transaction.TransactionSystemException: nested transaction not supported
LOG
log KE-newsig <<'LOG'
# cmd: mvn -q test -Dtest=TransactionTest
# exit_code: 1
# ---- output ----
java.lang.AssertionError: expected 3 but was 4
LOG
log KE-notest <<'LOG'
# cmd: mvn -q test
# exit_code: 1
# ---- output ----
org.springframework.transaction.TransactionSystemException: nested transaction not supported
LOG
log KE-other <<'LOG'
# cmd: mvn -q test -Dtest=SomeOtherTest
# exit_code: 1
# ---- output ----
org.springframework.transaction.TransactionSystemException: nested transaction not supported
LOG

verify_on() {
  node --input-type=module -e '
    import { checkVerify } from "'"$HERE"'/hooks/lib/verify.mjs";
    const r = checkVerify({ verify: { log_path: ".ai/verify/'"$1"'.log" }, audit: {} }, process.cwd(), { config: {} });
    process.stdout.write(r.ok ? (r.known ? "known:" + r.known : "ok") : "red");
  ' 2>/dev/null
}
check "同测试名 + 同签名 → 放行并报出条目号" "yes" "$(has x "$(verify_on KE-hit)" '^known:ENV-')"
check "同测试名但换了错法 → 仍判红" "red" "$(verify_on KE-newsig)"
check "取不到测试名 → 不猜，判红" "red" "$(verify_on KE-notest)"
check "测试名不同 → 判红" "red" "$(verify_on KE-other)"

echo "== 15c. 从 Maven 日志取签名：不拿 [INFO] 里的用例标题当失败 =="
# 实测来源：TDasset 的 V1b.log（11774 个用例的全量日志）。用例显示名里写着
# "…抛 CommentException 而非 NPE"，旧实现按 /Exception/ 抓第一个命中行，抓到的就是
# 这行标题——每次改用例名就换一个签名，登记处永远匹配不上。三条判据钉住修正后的行为：
# 取断言行、不取 INFO 行、不取汇总行。
log KE-maven <<'LOG'
# cmd: mvn -pl tda-server -am test -DskipTests=false
# exit_code: 1
# ---- output ----
[INFO] Running VirtualTableServiceBugFixTest bug-vts-01 bugfix: enumType=null 抛 CommentException 而非 NPE
[INFO] Tests run: 3, Failures: 0, Errors: 0, Skipped: 0
[ERROR] Failures:
[ERROR]   TransactionTest$IndexTransactionTest.testReadIndex:163 expected: <1> but was: <2>
[ERROR] Tests run: 11774, Failures: 2, Errors: 0, Skipped: 7
LOG
sig_on() {
  node --input-type=module -e '
    import { sigFromText } from "'"$HERE"'/hooks/lib/known_env.mjs";
    import { readFileSync } from "node:fs";
    process.stdout.write(String(sigFromText(readFileSync(".ai/verify/'"$1"'.log", "utf8"))));
  '
}
SIG_MAVEN="$(sig_on KE-maven)"
check "不取 INFO 行里的 Exception 字样" "no" "$(has x "$SIG_MAVEN" 'commentexception')"
check "取到断言行" "yes" "$(has x "$SIG_MAVEN" 'but was')"
check "不把汇总行当签名" "no" "$(has x "$SIG_MAVEN" 'tests run')"

echo "== 16. fixed 的条目不参与匹配 =="
node -e 'const f=".ai/known-env-issues.json";const d=require("./"+f);d.issues.find(i=>i.id==="ENV-001").status="fixed";require("fs").writeFileSync(f,JSON.stringify(d,null,2))'
RC=0; ki match --test TransactionTest --sig "TransactionSystemException: nested transaction" >/dev/null 2>&1 || RC=$?
check "已修的条目不再算命中" 1 "$RC"

echo
printf "结果：%d 通过，%d 失败\n" "$pass" "$fail"
[ "$fail" -eq 0 ] || exit 1
