#!/usr/bin/env bash
# 测试选择器自测（scripts/test-select.mjs，方案 R3）。
#
# 这套测试钉的是"选择模型"本身，不是某个命令字符串：
#   · 配置类改动必须走 L0，且**不许**去算引用闭包（复盘里 368 个类就是这么冒出来的）；
#   · 行为改动只挑直接引用该符号的测试类；
#   · 超上限必须抽样且可复现（同一批改动两次跑出同一组类）；
#   · 不属于本项目的脏改动要先被裁掉，否则选择器在脏工作区里等于没用。
#
# 用法：bash test/test-select.test.sh
set -uo pipefail

HERE="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

ROOT="$TMP/proj"
REPO="$TMP/repo"
mkdir -p "$ROOT"

# ---- 夹具：一个 maven 布局的后端 + 一个前端目录 ----
mk() { mkdir -p "$(dirname "$1")"; printf '%s\n' "$2" > "$1"; }

mk "$REPO/mod/src/main/java/demo/config/TDAConfig.java" 'package demo.config; public class TDAConfig {}'
mk "$REPO/mod/src/main/java/demo/service/FooService.java" 'package demo.service; public class FooService { public void run() {} }'
mk "$REPO/mod/src/main/java/demo/util/Helper.java" 'package demo.util; public class Helper {}'
# 多行写法不是排版强迫症：签名判据看的是"行首 public"，
# 夹具写成一行 Java 会让判据永远不触发，测试于是验证了一个不存在的分支。
mk "$REPO/mod/src/main/java/demo/util/Calc.java" 'package demo.util;

public class Calc {
    public int add(int a, int b) {
        return a + b;
    }
}'
mk "$REPO/mod/src/main/resources/application.yml" 'server:
  port: 8080'
mk "$REPO/mod/src/test/java/demo/FooServiceTest.java" 'class FooServiceTest { @Test void a(){} } // FooService'
mk "$REPO/mod/src/test/java/demo/TDAConfigTest.java" 'class TDAConfigTest { @Test void a(){} } // TDAConfig'
mk "$REPO/mod/src/test/java/demo/ContextLoadsTest.java" '@SpringBootTest class ContextLoadsTest { @Test void c(){} }'
mk "$REPO/mod/src/test/java/demo/UnrelatedTest.java" 'class UnrelatedTest { @Test void u(){} }'
# Helper 被 5 个测试类引用：用来验证上限与抽样
for i in 1 2 3 4 5; do
  mk "$REPO/mod/src/test/java/demo/Helper${i}Test.java" "class Helper${i}Test { @Test void h(){} } // Helper"
done
mk "$REPO/web/src/components/Button.vue" '<template><button/></template>'
mk "$REPO/web/src/components/Button.spec.ts" "import { Button } from './Button'; it('renders', () => {});"
mk "$REPO/web/src/components/Other.spec.ts" "it('other', () => {});"

cat > "$ROOT/harness.config.json" <<'EOF'
{
  "gates": { "testSelection": { "maxClasses": 3, "maxCases": 100 } },
  "projects": [
    { "id": "be", "dir": "../repo", "srcGlob": "mod/src/main/java/**/*.java",
      "lint": "echo LINT", "test": "echo TESTALL", "testOne": "echo ONETEST <name>" },
    { "id": "fe", "dir": "../repo", "srcGlob": "web/src/**/*.{ts,vue}",
      "test": "echo FETEST", "testOne": "echo FE <file>" },
    { "id": "be2", "dir": "../repo", "srcGlob": "mod/src/main/java/**/*.java",
      "lint": "echo LINT", "testOne": "echo ONETEST <name>", "smoke": "echo SMOKE <name>" },
    { "id": "be3", "dir": "../repo", "srcGlob": "mod/src/main/java/**/*.java",
      "lint": "echo LINT", "smoke": "echo FIXED" }
  ]
}
EOF

# 基线提交：签名判据要 git diff，所以夹具得是个仓库
git -c init.defaultBranch=main init -q "$REPO"
git -C "$REPO" add -A
git -C "$REPO" -c user.email=t@example.com -c user.name=t commit -q -m base

ts() { ( cd "$ROOT" && node "$HERE/scripts/test-select.mjs" "$@" ); }
jq_get() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const o=JSON.parse(s);const v=process.argv[1].split(".").reduce((a,k)=>a==null?a:a[k],o);console.log(typeof v==="object"?JSON.stringify(v):String(v))})' "$1"; }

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

echo "== 1. 配置类改动 → L0，不算引用闭包 =="
OUT="$(ts --project be --json mod/src/main/java/demo/config/TDAConfig.java)"
check "level = L0" "L0" "$(echo "$OUT" | jq_get level)"
check "没有候选类（不跑闭包）" "0" "$(echo "$OUT" | jq_get candidates.length)"
check "evidenceHeader 表明 L0" "yes" "$(has x "$OUT" 'test-selection: L0')"

echo "== 2. L0 找到 @SpringBootTest 就用作 context-load 代理 =="
check "命令指向 ContextLoadsTest" "echo ONETEST ContextLoadsTest" "$(echo "$OUT" | jq_get commands.0)"
check "注明这是代理不是真起服务" "yes" "$(has x "$OUT" '不是真起服务')"

echo "== 3. resources 改动也是 L0；无 @SpringBootTest 时退成编译并如实说明 =="
OUT="$(ts --project be --json mod/src/main/resources/application.yml)"
check "level = L0" "L0" "$(echo "$OUT" | jq_get level)"
# 把唯一的 @SpringBootTest 摘掉，验证"没有代理"的分支
mv "$REPO/mod/src/test/java/demo/ContextLoadsTest.java" "$TMP/ctx.bak"
OUT="$(ts --project be --json mod/src/main/resources/application.yml)"
check "无代理时退成 lint" "echo LINT" "$(echo "$OUT" | jq_get commands.0)"
check "明写不等于验证过启动" "yes" "$(has x "$OUT" '不等于验证过启动')"
mv "$TMP/ctx.bak" "$REPO/mod/src/test/java/demo/ContextLoadsTest.java"

echo "== 4. Quarkus 仓库：按注解识别上下文测试，不写死 Spring =="
# TDasset 是 Quarkus（271 个 @QuarkusTest、0 个 @SpringBootTest）。第一版只认 Spring，
# 于是把"有代理"误判成"没有代理"，L0 退化成编译。这里把三种干扰项同时放进来：
# 被 @Tag 排除的、只有 @QuarkusTestResource 的 bean。
mv "$REPO/mod/src/test/java/demo/ContextLoadsTest.java" "$TMP/ctx.bak"
mk "$REPO/mod/src/test/java/demo/QuarkusSmokeTest.java" '@QuarkusTest
class QuarkusSmokeTest {
    @Test
    void boots() {}
}'
mk "$REPO/mod/src/test/java/demo/IntegrationOnlyTest.java" '@QuarkusTest
@Tag("integration")
class IntegrationOnlyTest {
    @Test
    void slow() {}
}'
mk "$REPO/mod/src/test/java/demo/TestSupport.java" '@QuarkusTestResource(Foo.class)
class TestSupport {}'
OUT="$(ts --project be --json mod/src/main/resources/application.yml)"
check "选中 Quarkus 上下文测试" "echo ONETEST QuarkusSmokeTest" "$(echo "$OUT" | jq_get commands.0)"
check "注明框架是 quarkus" "yes" "$(has x "$OUT" 'quarkus')"
check "不选被 @Tag(\"integration\") 排除的类" "no" "$(has x "$OUT" 'IntegrationOnlyTest')"
check "不选只有 @QuarkusTestResource 的 bean" "no" "$(has x "$OUT" 'TestSupport')"
check "明写 Quarkus 拦不住拼错的键" "yes" "$(has x "$OUT" '只发 WARN')"

# 唯一可跑的代理也拿掉：只剩"被排除的"与"没有用例的"，必须退成编译而不是跑个寂寞
rm "$REPO/mod/src/test/java/demo/QuarkusSmokeTest.java"
OUT="$(ts --project be --json mod/src/main/resources/application.yml)"
check "无可跑代理时退成 lint" "echo LINT" "$(echo "$OUT" | jq_get commands.0)"
check "仍然明写不等于验证过启动" "yes" "$(has x "$OUT" '不等于验证过启动')"

rm "$REPO/mod/src/test/java/demo/IntegrationOnlyTest.java" "$REPO/mod/src/test/java/demo/TestSupport.java"
mv "$TMP/ctx.bak" "$REPO/mod/src/test/java/demo/ContextLoadsTest.java"

echo "== 5. smoke 占位符：环境包装与选类解耦 =="
# 两种 smoke 形态：带 <name> 的只提供环境（类仍由仓库事实选），不带的是一条固定命令。
OUT="$(ts --project be2 --json mod/src/main/resources/application.yml)"
check "带 <name> 时用代理类填充" "echo SMOKE ContextLoadsTest" "$(echo "$OUT" | jq_get commands.0)"
check "注明命令含环境包装" "yes" "$(has x "$OUT" '环境包装')"
OUT="$(ts --project be3 --json mod/src/main/resources/application.yml)"
check "不带 <name> 时原样执行" "echo FIXED" "$(echo "$OUT" | jq_get commands.0)"
# 有包装但没有类可跑：不能拼出半条命令，只能退成编译并说明
mv "$REPO/mod/src/test/java/demo/ContextLoadsTest.java" "$TMP/ctx.bak"
OUT="$(ts --project be2 --json mod/src/main/resources/application.yml)"
check "有包装但无类 → 退成 lint" "echo LINT" "$(echo "$OUT" | jq_get commands.0)"
check "并说明为何退" "yes" "$(has x "$OUT" '不等于验证过启动')"
mv "$TMP/ctx.bak" "$REPO/mod/src/test/java/demo/ContextLoadsTest.java"

echo "== 6. 行为改动 → 只挑直接引用的测试类 =="
OUT="$(ts --project be --json mod/src/main/java/demo/service/FooService.java)"
check "level = L1" "L1" "$(echo "$OUT" | jq_get level)"
check "候选只有 FooServiceTest" "1" "$(echo "$OUT" | jq_get candidates.length)"
check "选中类名正确" "yes" "$(has x "$OUT" 'FooServiceTest')"
check "命令用 testOne 的 <name> 占位符" "yes" "$(has x "$OUT" 'echo ONETEST FooServiceTest')"
check "不把无关测试拉进来" "no" "$(has x "$OUT" 'UnrelatedTest')"

echo "== 7. 超上限（5 个引用类，maxClasses=3）→ 抽样并留痕 =="
OUT="$(ts --project be --json mod/src/main/java/demo/util/Helper.java)"
check "候选 5 个" "5" "$(echo "$OUT" | jq_get candidates.length)"
check "选中 3 个" "3" "$(echo "$OUT" | jq_get selected.length)"
check "capped = true" "true" "$(echo "$OUT" | jq_get capped)"
check "证据头写明 capped 3/5" "yes" "$(has x "$OUT" 'capped 3/5')"

echo "== 8. 抽样可复现：同一批改动两次跑出同一组 =="
A="$(ts --project be --json mod/src/main/java/demo/util/Helper.java | jq_get selected)"
B="$(ts --project be --json mod/src/main/java/demo/util/Helper.java | jq_get selected)"
check "两次结果一致" "$A" "$B"

echo "== 9. 签名变更：提示但不自动升全量（编译期先红）=="
sed -i '' 's/public int add(int a, int b)/public long add(long a, long b)/' "$REPO/mod/src/main/java/demo/util/Calc.java" 2>/dev/null || \
  perl -pi -e 's/public int add\(int a, int b\)/public long add(long a, long b)/' "$REPO/mod/src/main/java/demo/util/Calc.java"
OUT="$(ts --project be --json mod/src/main/java/demo/util/Calc.java)"
check "signatureChange = true" "true" "$(echo "$OUT" | jq_get signatureChange)"
check "仍停在 L1" "L1" "$(echo "$OUT" | jq_get level)"
check "给出 --full 的提示" "yes" "$(has x "$OUT" '\-\-full')"

echo "== 10. --full 显式全量 =="
OUT="$(ts --project be --json --full mod/src/main/java/demo/util/Calc.java)"
check "level = L2" "L2" "$(echo "$OUT" | jq_get level)"
check "用全量命令" "echo TESTALL" "$(echo "$OUT" | jq_get commands.0)"

echo "== 11. 前端：按命名找同名 spec =="
OUT="$(ts --project fe --json web/src/components/Button.vue)"
check "level = L1" "L1" "$(echo "$OUT" | jq_get level)"
check "选中 Button.spec.ts" "yes" "$(has x "$OUT" 'Button.spec.ts')"
check "不拉 Other.spec.ts" "no" "$(has x "$OUT" 'Other.spec.ts')"

echo "== 12. 不属于本项目的改动被丢弃（脏工作区）=="
OUT="$(ts --project be --json mod/src/main/java/demo/service/FooService.java ../../unrelated/x.md)"
check "level 仍是 L1" "L1" "$(echo "$OUT" | jq_get level)"
check "丢弃计数 = 1" "1" "$(echo "$OUT" | jq_get droppedOutsideProject)"

echo "== 13. 全是无关改动 → none，且说明原因 =="
OUT="$(ts --project be --json ../../unrelated/x.md)"
check "level = none" "none" "$(echo "$OUT" | jq_get level)"
check "原因提到落在项目之外" "yes" "$(has x "$OUT" '项目之外')"

echo "== 14. 参数错误一律 64（不猜你想跑什么）=="
RC=0; ts --project be >/dev/null 2>&1 || RC=$?
check "缺文件也缺 --diff 退 64" 64 "$RC"
RC=0; ts --diff >/dev/null 2>&1 || RC=$?
check "缺 --project 退 64" 64 "$RC"
RC=0; ts --project nope --diff >/dev/null 2>&1 || RC=$?
check "未知 project 退 64" 64 "$RC"

echo "== 15. --diff 在干净树上给 none =="
# 上一条用例改过 Calc.java，先还原——否则测的是"改过东西的树"，不是空 diff。
git -C "$REPO" checkout -- . 2>/dev/null
OUT="$( ( cd "$ROOT" && node "$HERE/scripts/test-select.mjs" --project be --diff --json ) )"
check "--diff 无改动 → none" "none" "$(echo "$OUT" | jq_get level)"

echo
printf "结果：%d 通过，%d 失败\n" "$pass" "$fail"
[ "$fail" -eq 0 ] || exit 1
