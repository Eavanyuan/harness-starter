#!/usr/bin/env bash
# 门禁作用域（R2）自测：一条 fail 到底挡不挡本次合入。
#
# 起因：旧口径只有 {name, pass}，于是"仓库里本来就有的问题"与"这次改动引入的问题"
# 长得一模一样——前者让清零永远不可能，人只好学会忽略整条门禁。判据被忽略之后，
# 它连"抓新的"这件事也做不到了。
#
# 三条最容易做错的地方，各有用例守着：
#   1. 缺省必须**收紧**：老记录只有 pass，新判据不能把它们读成"不阻断"；
#   2. scope 不是 diff 的 fail 不阻断，但仍要**记下来**（否则就是静默丢问题）；
#   3. known / advisory 不阻断，但不能把"记账"变成"通过"——stageGate 要能分别报出。
set -uo pipefail
HERE="$(cd "$(dirname "$0")/.." && pwd)"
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

V() { node --input-type=module -e "import {gateCheckBlocks,blockingGateChecks,stageGate} from '$HERE/hooks/lib/verify.mjs'; $1" 2>&1; }

echo "== 1. gateCheckBlocks：作用域 + 基线决定挡不挡 =="
check "旧形态 pass:false → 挡（缺省收紧）" "true" "$(V 'console.log(gateCheckBlocks({name:"x",pass:false}))')"
check "旧形态 pass:true → 不挡" "false" "$(V 'console.log(gateCheckBlocks({name:"x",pass:true}))')"
check "diff + fail → 挡" "true" "$(V 'console.log(gateCheckBlocks({verdict:"fail",scope:"diff"}))')"
check "diff + fail + blocking:false → 不挡" "false" "$(V 'console.log(gateCheckBlocks({verdict:"fail",scope:"diff",blocking:false}))')"
check "repo + fail → 不挡（旧账不拦本次）" "false" "$(V 'console.log(gateCheckBlocks({verdict:"fail",scope:"repo"}))')"
check "task + fail → 不挡" "false" "$(V 'console.log(gateCheckBlocks({verdict:"fail",scope:"task"}))')"
check "known（指纹命中）→ 不挡" "false" "$(V 'console.log(gateCheckBlocks({verdict:"known",scope:"diff"}))')"
check "advisory → 不挡" "false" "$(V 'console.log(gateCheckBlocks({verdict:"advisory",scope:"diff"}))')"
check "非法 scope 退回 diff（收紧，不是放行）" "true" "$(V 'console.log(gateCheckBlocks({verdict:"fail",scope:"whole-repo"}))')"
check "空条目 → 挡（读不懂的不能当通过）" "true" "$(V 'console.log(gateCheckBlocks(null))')"

echo
echo "== 2. stageGate：失败与「记账不阻断」必须分开报 =="
check "diff 上的 fail → failed 1" "1" \
  "$(V 'console.log(stageGate({stage:"impl",gate_result:{stage:"impl",checks:[{name:"cr",pass:false,verdict:"fail",scope:"diff"}]}}).failed.length)')"
check "理由里点名是哪一条" "yes" \
  "$(V 'const g=stageGate({stage:"impl",gate_result:{stage:"impl",checks:[{name:"cr",pass:false,verdict:"fail",scope:"diff"}]}}); console.log(/cr/.test(g.reason)?"yes":"no");')"
check "repo 上的 fail → failed 0（不拦推进）" "0" \
  "$(V 'console.log(stageGate({stage:"impl",gate_result:{stage:"impl",checks:[{name:"debt",pass:false,verdict:"fail",scope:"repo"}]}}).failed.length)')"
check "但 repo 上的 fail 进 noted（不静默）" "1" \
  "$(V 'console.log(stageGate({stage:"impl",gate_result:{stage:"impl",checks:[{name:"debt",pass:false,verdict:"fail",scope:"repo"}]}}).noted.length)')"
check "全是 pass → failed 0 且 reason 为 null" "0/null" \
  "$(V 'const g=stageGate({stage:"impl",gate_result:{stage:"impl",checks:[{name:"a",pass:true},{name:"b",pass:true,verdict:"pass"}]}}); console.log(g.failed.length+"/"+String(g.reason));')"
check "空 checks → 未评估（不是「通过」）" "false" \
  "$(V 'console.log(stageGate({stage:"impl",gate_result:{stage:"impl",checks:[]}}).evaluated)')"

echo
echo "== 3. 无基线的 fail 仍阻断（一放宽就全绿是这类改动的经典事故） =="
check "baseline none + diff + fail → 挡" "true" \
  "$(V 'console.log(gateCheckBlocks({verdict:"fail",scope:"diff",baseline:"none"}))')"
check "baseline known_issues 本身不解除阻断（要看是不是真命中）" "true" \
  "$(V 'console.log(gateCheckBlocks({verdict:"fail",scope:"diff",baseline:"known_issues"}))')"

printf "\n结果：%d 通过，%d 失败\n" "$pass" "$fail"
[ "$fail" -eq 0 ] || exit 1
