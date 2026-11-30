#!/usr/bin/env bash
# blocker 阶段锚点（R5）自测：blocks_phase 让"收尾前必须定、但不挡评审"有合法表达。
#
# 为什么需要这个字段：blockers[] 以前只有 resolved 布尔，一条"必须定、但可以晚点定"的问题
# 没有表达方式——它要么立刻卡住当前阶段，要么只能不登记。实测代价：许可证问题登记在案、
# TODO 全完，却没有可推迟的锚点，流程卡在 impl 等人。
#
# 三条最容易做错的地方，各有一条断言守着：
#   1. 迁移不能改判定 —— 老条目补 impl（"现在就挡"），行为必须与 v1 完全等价；
#   2. 非法值不能静默放行 —— 拼错阶段名若按 `>` 比较会得到 false，等于永久免检；
#   3. done 不是免检通道 —— blocks_phase 只决定从哪一阶段开始挡，链尾之后没有下一阶段。
#
# 本测试只调纯函数（migrate / blocksAt / checkStage / checkStageExit），不建 git 仓库：
# 这几条判据都不读磁盘。checkStageExit 传 repo=null，跳过 S 档折叠那条需要仓内文件的检查。
set -uo pipefail
HERE="$(cd "$(dirname "$0")/.." && pwd)"
cd "$HERE" || exit 1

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

# 求值一段 ESM 表达式并打印结果。统一从这里进，避免每条断言各写一套 node 调用。
V() { node --input-type=module -e "import {migrate,blocksAt,checkStage,checkStageExit} from './hooks/lib/verify.mjs'; $1" 2>&1; }

echo "== 1. 迁移：v2 → v3 只补默认值，不改判定 =="
check "schema 版本升到 3" "3" "$(V 'const {to}=migrate({meta:{schema_version:2}}); console.log(to);')"
# 迁移**故意不写** blocks_phase：写了 impl 就等于宣布 rs/adr/fs_review/wbs 上登记的老
# blocker 都不必再挡（impl 排在那四个之后），存量集体免检。缺省语义是"无条件挡"。
check "迁移不写 blocks_phase（缺省=无条件挡）" "undefined" \
  "$(V 'const {state}=migrate({meta:{schema_version:2},blockers:[{id:"B1",resolved:false}]}); console.log(String(state.blockers[0].blocks_phase));')"
check "已写 done 的不被覆盖" "done" \
  "$(V 'const {state}=migrate({meta:{schema_version:2},blockers:[{id:"B1",blocks_phase:"done",resolved:false}]}); console.log(state.blockers[0].blocks_phase);')"
check "已 resolve 的原样保留" "true/undefined" \
  "$(V 'const {state}=migrate({meta:{schema_version:2},blockers:[{id:"B1",resolved:true}]}); console.log(state.blockers[0].resolved+"/"+String(state.blockers[0].blocks_phase));')"
check "无 blockers 不炸" "0" \
  "$(V 'const {state}=migrate({meta:{schema_version:2}}); console.log((state.blockers||[]).length);')"

echo
echo "== 2. blocksAt：从锚点阶段起往后都挡 =="
check "缺省：impl 阶段挡" "true" "$(V 'console.log(blocksAt({id:"B1",resolved:false}, "impl"));')"
check "缺省：wbs 阶段也挡（无条件，不借用链上某阶段）" "true" "$(V 'console.log(blocksAt({id:"B1",resolved:false}, "wbs"));')"
check "缺省：done 阶段挡" "true" "$(V 'console.log(blocksAt({id:"B1",resolved:false}, "done"));')"
check "done 锚点：impl 不挡" "false" "$(V 'console.log(blocksAt({id:"B1",blocks_phase:"done",resolved:false}, "impl"));')"
check "done 锚点：retro 也不挡" "false" "$(V 'console.log(blocksAt({id:"B1",blocks_phase:"done",resolved:false}, "retro"));')"
check "done 锚点：done 挡" "true" "$(V 'console.log(blocksAt({id:"B1",blocks_phase:"done",resolved:false}, "done"));')"
check "已 resolve 一律不挡" "false" "$(V 'console.log(blocksAt({id:"B1",blocks_phase:"impl",resolved:true}, "done"));')"
check "非法阶段名 → fail-closed 挡住" "true" "$(V 'console.log(blocksAt({id:"B1",blocks_phase:"dnone",resolved:false}, "wbs"));')"
check "空 blocker 不炸" "false" "$(V 'console.log(blocksAt(null, "done"));')"

echo
echo "== 3. checkStage：枚举闭合（拼错不能静默） =="
check "合法 blocks_phase 不报" "0" \
  "$(V 'console.log(checkStage({stage:"impl",blockers:[{id:"B1",blocks_phase:"done"}]}).length);')"
check "非法 blocks_phase 报 1 条" "1" \
  "$(V 'console.log(checkStage({stage:"impl",blockers:[{id:"B1",blocks_phase:"dnone"}]}).length);')"
check "报错信息点名字段与合法值" "yes" \
  "$(V 'const f=checkStage({stage:"impl",blockers:[{id:"B1",blocks_phase:"dnone"}]}); console.log(/blocks_phase 非法/.test(f[0].reason) && /impl/.test(f[0].reason) ? "yes":"no");')"
check "缺 blocks_phase 不报（存量迁移走这条）" "0" \
  "$(V 'console.log(checkStage({stage:"impl",blockers:[{id:"B1"}]}).length);')"

echo
echo "== 4. checkStageExit：done 收尾时未决必挡 =="
# 只断言"这条 reason 在不在"，不断言总失败数：done 收尾还有 retro/todo 等别的检查，
# 把总数当断言会让这条测试被无关规则牵着走。
check "done + 未决 done 锚点 → 出现未决提示" "yes" \
  "$(V 'const f=checkStageExit({meta:{task:"t"},stage:"done",todos:[],blockers:[{id:"B1",blocks_phase:"done",resolved:false}]},null); console.log(f.some(x=>/未决 blocker B1/.test(x.reason))?"yes":"no");')"
check "done + 未决 impl 锚点 → 也挡" "yes" \
  "$(V 'const f=checkStageExit({meta:{task:"t"},stage:"done",todos:[],blockers:[{id:"B1",resolved:false}]},null); console.log(f.some(x=>/未决 blocker B1/.test(x.reason))?"yes":"no");')"
check "done + 已 resolve → 不出现" "no" \
  "$(V 'const f=checkStageExit({meta:{task:"t"},stage:"done",todos:[],blockers:[{id:"B1",blocks_phase:"done",resolved:true}]},null); console.log(f.some(x=>/未决 blocker/.test(x.reason))?"yes":"no");')"
check "非 done 阶段不看这条（impl 阶段返空）" "0" \
  "$(V 'console.log(checkStageExit({meta:{task:"t"},stage:"impl",todos:[],blockers:[{id:"B1",resolved:false}]},null).length);')"

echo
echo "== 5. init 新档写 schema_version 3（新任务才走新判据） =="
check "init 写 3" "yes" \
  "$(grep -q 'schema_version: 3' scripts/init-harness.sh && echo yes || echo no)"
check "SCHEMA_VERSION 与 init 一致" "3" \
  "$(node --input-type=module -e "import {SCHEMA_VERSION} from './hooks/lib/verify.mjs'; console.log(SCHEMA_VERSION);")"

printf "\n结果：%d 通过，%d 失败\n" "$pass" "$fail"
[ "$fail" -eq 0 ] || exit 1
