#!/usr/bin/env bash
# 证据作用域（R6）自测：新鲜的判据从"时间"换成"有没有碰过同一片地"。
#
# 起因：旧口径是"日志要比所有相关源码新" + 72h 时效，而这两把尺子都是全局的。
# 实测误伤：改一个前端注释，昨天跑绿的后端证据立刻被判"早于最后一次源码修改"；
# 跨栈任务两边都改过时，任何一份单栈证据都必然过期——于是人开始不重跑就标完成。
#
# 这个套件守四件事：
#   1. scope 不相交 → 不判过期（哪怕别的栈刚改过）；
#   2. scope 相交 → 照旧严格（改了自己这片地就必须重跑）；
#   3. 没有 scope 行的老日志 → 行为一分不变（否则升级即全民转红）；
#   4. 扁/嵌两种日志布局互为兜底；有歧义时判失败而不是猜一份（猜错=借用别人的证据）。
set -uo pipefail
HERE="$(cd "$(dirname "$0")/.." && pwd)"
# 被 CI 环境改变的测试本地永远红不了：这里只跑纯本地的 mtime 判据。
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

# 一个真 git 仓库：新鲜度判据要读 git status，没有仓库就没有"改动"这个事实。
git init -q . && mkdir -p backend frontend .ai/verify
cat > harness.config.json <<'EOF'
{ "stacks": { "backend": { "srcGlob": "backend/**" }, "frontend": { "srcGlob": "frontend/**" } },
  "gates": { "verifyFreshnessHours": 0 } }
EOF
echo "class A {}" > backend/A.java
echo "const b = 1;" > frontend/B.js
git add -A && git -c user.email=t@t -c user.name=t commit -qm base

E() { node --input-type=module -e "import {parseLogScope,checkVerify,locateEvidence} from '$HERE/hooks/lib/verify.mjs'; $1" 2>&1; }

echo "== 1. parseLogScope：没有这一行就必须是 null（老日志不追溯） =="
check "无 scope 行 → null" "null" "$(E 'console.log(String(parseLogScope("# exit_code: 0\n# commit: unknown")));')"
check "有 scope 行 → 数组" "backend/**,frontend/**" "$(E 'console.log(parseLogScope("# scope: backend/**,frontend/**").join(","));')"
check "空 scope 行 → null（写了等于没写，不当作"全覆盖"）" "null" "$(E 'console.log(String(parseLogScope("# scope:")));')"
check "scope 在头部 10 行内仍能读到（排在 tests / test-selection 之后）" "ok" \
  "$(E 'const h=["# cmd: x","# started: s","# finished: f","# exit_code: 0","# commit: unknown","# task: t","# tests: total=1","# test-selection: L1","# scope: backend/**"].join("\n"); console.log(parseLogScope(h)?"ok":"no");')"

# 日志比源码旧 1 小时，源码随后被改：这是"没重跑就标完成"的典型形态。
mklog() {
  local path="$1" scope="$2"
  mkdir -p "$(dirname "$path")"
  { echo "# cmd: mvn test"; echo "# exit_code: 0"; echo "# commit: unknown"; } > "$path"
  [ -n "$scope" ] && echo "# scope: $scope" >> "$path"
  touch -t 202601010000 "$path"
}

V() { E "const todo={id:'T1',stack:'backend',files:['backend/A.java'],audit:{},ooda_stage:'audit',verify:{log_path:'$1'}};
  const r=checkVerify(todo, '$TMP', {mode:'local'}); console.log((r.ok?'ok':'no')+'|'+(r.reason||''));"; }

echo
echo "== 2. 有 scope：不相交不判过期，相交照旧严格 =="
mklog .ai/verify/T1.log "backend/**"
echo "const b = 2; // 只改前端" > frontend/B.js
check "只改前端 → 后端证据仍新鲜" "ok" "$(V .ai/verify/T1.log | cut -d'|' -f1)"
check "理由里说明是按 scope 判的（不是静默放过）" "yes" "$(V .ai/verify/T1.log | grep -q '不在证据 scope 内' && echo yes || echo no)"
echo "class A { int x; }" > backend/A.java
check "改了自己这片地 → 判过期" "no" "$(V .ai/verify/T1.log | cut -d'|' -f1)"

echo
echo "== 3. 没有 scope 的老日志：行为必须与旧版一致 =="
git checkout -q -- backend/A.java
mklog .ai/verify/T2.log ""
echo "const b = 3;" > frontend/B.js
check "老日志 + 前端改动 → 照旧判过期（全局口径）" "no" "$(V .ai/verify/T2.log | cut -d'|' -f1)"

echo
echo "== 4. 布局兜底：声明是扁的、文件在嵌套目录里，仍能找到 =="
mklog .ai/verify/task-x/T3.log "backend/**"
check "扁声明 + 嵌套文件 → 兜底命中" "true" "$(E "const r=locateEvidence('$TMP','.ai/verify/T3.log','task-x'); console.log(String(r.found));")"
check "兜底后 rel 指向真实位置" ".ai/verify/task-x/T3.log" "$(E "const r=locateEvidence('$TMP','.ai/verify/T3.log','task-x'); console.log(r.rel);")"
check "声明的路径存在时不动它（别处更新也不换）" ".ai/verify/T1.log" "$(E "const r=locateEvidence('$TMP','.ai/verify/T1.log','task-x'); console.log(r.rel);")"
mklog .ai/verify/task-x/T4.log "backend/**"
mklog .ai/verify/task-y/T4.log "frontend/**"
check "不知道任务 + 多份同名 → 判歧义（不猜）" "true" \
  "$(E "const r=locateEvidence('$TMP','.ai/verify/NOPE/T4.log'); console.log(String(!!r.ambiguous));")"

echo "== 5. listEvidenceLogs：扁/嵌两种布局都要扫到（R6 的读取端）=="
# 三个读取方（doctor 的性能预算、architect-check 的 F5、verify-rotate 的轮转）都靠这个
# 函数取样本。漏读的表现是"分母变小、结论照旧"——不会红，只会越来越不准。
E2() { node --input-type=module -e "import {listEvidenceLogs} from '$HERE/hooks/lib/verify.mjs'; $1" 2>&1; }
mkdir -p .ai/verify/task-z
printf '# started: 2026-12-01T00:00:00Z\n# finished: 2026-12-01T00:00:01Z\n' > .ai/verify/task-z/N1.log
check "嵌套（.ai/verify/<task>/x.log）被读到" "1" \
  "$(E2 "console.log(listEvidenceLogs('$TMP').filter(p=>p.includes('task-z')).length);")"
check "扁平老日志仍在清单里（升级不改变存量）" "true" \
  "$(E2 "console.log(String(listEvidenceLogs('$TMP').some(p=>p.endsWith('.ai/verify/T1.log'))));")"
mkdir -p .ai/verify/task-z/deeper
printf '# started: x\n' > .ai/verify/task-z/deeper/NO.log
check "只扫两层：更深的目录不当作证据" "0" \
  "$(E2 "console.log(listEvidenceLogs('$TMP').filter(p=>p.includes('deeper')).length);")"
mkdir -p .ai/verify/_tmp
printf 'not a log\n' > .ai/verify/_tmp/cache.json
check "非 .log 文件不进清单" "0" \
  "$(E2 "console.log(listEvidenceLogs('$TMP').filter(p=>p.endsWith('.json')).length);")"

printf "\n结果：%d 通过，%d 失败\n" "$pass" "$fail"
[ "$fail" -eq 0 ] || exit 1
