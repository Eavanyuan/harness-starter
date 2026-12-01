#!/usr/bin/env node
/**
 * harness-cli —— 把本仓库作为模板装进目标项目（harness-builder v1）。
 * 方案：docs/plans/2026-10-30-harness-builder-final.md
 *
 * 本文件是薄入口：只做参数解析与子命令分发。实现按域拆在 scripts/lib/cli/：
 *   check / detect / analyze / init / remove / verify / resume(+decisions) / abandon / review-packet / feishu
 * 共享工具（die / usage / safeTarget / 原子写 / manifest / preflight / survey）在
 * scripts/lib/cli/shared.mjs。init 的安全内核说明见 scripts/lib/cli/init.mjs 头注。
 */
import { usage, safeTarget } from './lib/cli/shared.mjs';
import { cmdCheck } from './lib/cli/check.mjs';
import { cmdDetect } from './lib/cli/detect.mjs';
import { cmdAnalyze } from './lib/cli/analyze.mjs';
import { cmdInit } from './lib/cli/init.mjs';
import { cmdRemove } from './lib/cli/remove.mjs';
import { cmdVerify } from './lib/cli/verify.mjs';
import { cmdResume } from './lib/cli/resume.mjs';
import { cmdAbandon } from './lib/cli/abandon.mjs';
import { cmdReviewPacket } from './lib/cli/review-packet.mjs';
import { cmdRuntime } from './lib/cli/runtime.mjs';
import { cmdClose } from './lib/cli/close.mjs';
import { cmdWorktree } from './lib/cli/worktree.mjs';
import { cmdState } from './lib/cli/state.mjs';
import { cmdFeishu, IntakeError } from './feishu-intake.mjs';

const args = process.argv.slice(2);
const cmd = args[0];
/**
 * `state` 在通用解析之前分流：它的动词是两段式（todo add / wbs gen），flag 按动词不同
 * （--text 只属于 todo add），塞进下面那张扁平表只能得到"要么全放行、要么全拒"。
 * 解析与校验都在 scripts/lib/cli/state.mjs 内完成，那边同样拒未知 flag。
 */
if (cmd === 'state') {
  process.exit(cmdState(safeTarget('.', true), args.slice(1)));
}
// 每个动词显式声明自己接受的 flag：拼错/不支持的 flag 直接 usage，
// 不能让它被当成 positional 静默吞掉（--stack-dir svc-a 就曾这样把目录当参数丢掉）。
const VALUE_FLAGS = { analyze: ['--out', '--max-edges'], init: ['--agents', '--stack-dir'], resume: ['--by', '--from', '--except', '--ack-strikes'], verify: ['--mode', '--file'], abandon: ['--reason', '--by'], runtime: ['--spawn_agents', '--shell', '--ask_user', '--by'], close: ['--by', '--allow-outside'], worktree: ['--project', '--root'], feishu: ['--confirm', '--by', '--slug', '--tier', '--baseline'] };
const BOOL_FLAGS = { detect: ['--json'], analyze: ['--in-project', '--full-edges'], init: ['--dry-run'], remove: ['--dry-run', '--yes', '--force'], resume: ['--advance', '--accept-suggested'], 'review-packet': ['--first'], verify: ['--json'], runtime: ['--reset'], worktree: ['--dry-run', '--json', '--force'] };
const valueFlags = new Set(VALUE_FLAGS[cmd] || []);
const boolFlags = new Set(BOOL_FLAGS[cmd] || []);
const flags = new Set();
const values = {};
const positional = [];
/** --decide / --resolve 都可重复（一次给多条），因此单独收集，不能走"一个 flag 一个值"的 values。 */
const decides = [];
const resolves = [];
for (let i = 1; i < args.length; i++) {
  const a = args[i];
  if (a === '--decide' || a === '--resolve') {
    if (cmd !== 'resume') { console.error(`[harness] ${a} 只用于 resume`); usage(); }
    const v = args[++i];
    if (v === undefined || v.startsWith('--')) { console.error(`[harness] ${a} 需要 <id>=<内容>`); usage(); }
    (a === '--decide' ? decides : resolves).push(v);
  } else if (valueFlags.has(a)) {
    // 下一个 token 是另一个 flag 说明这个开关漏了值：`init t --stack-dir --dry-run`
    // 会把 --dry-run 当成目录名吞掉，dry-run 于是静默失效——与拼错 flag 同型。
    const v = args[++i];
    if (v === undefined || v.startsWith('--')) {
      console.error(`[harness] ${a} 需要一个值`);
      usage();
    }
    values[a] = v;
  } else if (a.startsWith('--')) {
    if (!boolFlags.has(a)) { console.error(`[harness] 未知或不适用当前子命令的 flag：${a}`); usage(); }
    flags.add(a);
  } else positional.push(a);
}

switch (cmd) {
  case 'check': process.exit(cmdCheck(safeTarget(positional[0], true))); break;
  case 'detect': cmdDetect(safeTarget(positional[0], true), flags.has('--json')); break;
  case 'analyze': cmdAnalyze(safeTarget(positional[0], true), values['--out'], flags.has('--in-project'), flags.has('--full-edges') ? 0 : (values['--max-edges'] !== undefined ? Number(values['--max-edges']) : undefined)); break;
  case 'init': cmdInit(safeTarget(positional[0]), { dryRun: flags.has('--dry-run'), agentsMode: values['--agents'] || 'full', stackDir: values['--stack-dir'] || null }); break;
  case 'remove': cmdRemove(safeTarget(positional[0]), { dryRun: flags.has('--dry-run'), yes: flags.has('--yes'), force: flags.has('--force') }); break;
  case 'resume': {
    // 决策必须记名：无记名决策事后无法追责，也无法区分"人拍的板"和"模型自己认的"。
    const writing = decides.length || resolves.length || values['--from'] || flags.has('--accept-suggested');
    if (writing && !values['--by']) {
      console.error('[harness] 回填决策/阻断必须带 --by <决策人>：无记名记录等于没有记录');
      usage();
    }
    if (writing && !values['--by'].trim()) {
      console.error('[harness] --by 不能为空');
      usage();
    }
    process.exit(
      cmdResume(safeTarget(positional[0], true), positional[1] || null, {
        decide: decides,
        resolve: resolves,
        by: (values['--by'] || '').trim(),
        advance: flags.has('--advance'),
        from: values['--from'] || null,
        ackStrikes: (values['--ack-strikes'] || '').trim(),
        acceptSuggested: flags.has('--accept-suggested'),
        except: (values['--except'] || '').split(',').map((s) => s.trim()).filter(Boolean),
      })
    );
    break;
  }
  case 'verify': {
    // 口径在这里也要闭合一次：ci-verify 自己会拒未知值，但参数解析层先拦，
    // 才能在**启动子进程之前**给出 usage，而不是把一个半截命令传下去。
    const mode = values['--mode'] || 'ci';
    if (mode !== 'ci' && mode !== 'local') {
      console.error(`[harness] --mode 只接受 ci|local，收到：${mode}`);
      usage();
    }
    process.exit(cmdVerify(safeTarget(positional[0], true), { mode, json: flags.has('--json'), file: values['--file'] || null }));
    break;
  }
  case 'review-packet': {
    process.exit(cmdReviewPacket(safeTarget(positional[0], true), positional[1] || null, { first: flags.has('--first') }));
    break;
  }
  case 'abandon': {
    process.exit(
      cmdAbandon(safeTarget(positional[0], true), positional[1] || null, {
        reason: values['--reason'] || '',
        by: values['--by'] || '',
      })
    );
    break;
  }
  case 'close': {
    // U4/U5/U7：S 档收尾一键化（bootstrap 自指困境在命令内解决）
    process.exit(
      cmdClose(safeTarget(positional[0], true), positional[1] || '', {
        by: (values['--by'] || '').trim(),
        allowOutside: (values['--allow-outside'] || '').trim(),
      })
    );
  }
  case 'runtime': {
    // P3-⑤：宿主能力自检结论写回 config。值域与键白名单在 runtime.mjs 里唯一处校验。
    process.exit(
      cmdRuntime(safeTarget(positional[0], true), {
        spawn_agents: values['--spawn_agents'] || '',
        shell: values['--shell'] || '',
        ask_user: values['--ask_user'] || '',
      }, { reset: flags.has('--reset'), by: (values['--by'] || '').trim() })
    );
    break;
  }
  case 'worktree': {
    // R1：一任务一工作树。target 固定取当前目录——这条命令在任务开头与收尾各跑一次，
    // 每多打一个路径参数，就多一次"跑错仓库"的机会（而它删的是树）。
    process.exit(
      cmdWorktree(safeTarget('.', true), positional[0] || '', positional[1] || '', {
        project: values['--project'] || '',
        root: values['--root'] || '',
        dryRun: flags.has('--dry-run'),
        json: flags.has('--json'),
        force: flags.has('--force'),
      })
    );
    break;
  }
  case 'feishu': {
    // 第一个位置参数是工作项 ID 或链接时，目标仓库取当前目录；否则它是仓库路径，第二个才是工作项。
    const isRef = (s) => /^\d{1,20}$/.test(s) || /^https?:\/\//i.test(s);
    const first = positional[0];
    const refIsFirst = first !== undefined && isRef(first);
    const ref = refIsFirst ? first : positional[1];
    const target = refIsFirst ? '.' : first;
    if (ref === undefined) {
      console.error('[harness] feishu 需要工作项 ID 或链接');
      usage();
    }
    // 这个子命令要连飞书，是异步的；错误在这里统一成「一句人话 + 退出码」。
    cmdFeishu(target, ref, {
      confirm: values['--confirm'],
      by: values['--by'],
      slug: values['--slug'],
      tier: values['--tier'],
      baseline: values['--baseline'],
    }).then(
      (code) => process.exit(code),
      (e) => {
        console.error(`[harness] ${e.message}`);
        process.exit(e instanceof IntakeError ? e.code : 1);
      },
    );
    break;
  }
  default:
    // 顶层 help 文本在 shared.mjs 的 usage() 里，那份文件不在本次放行范围内；
    // 与其让它漏掉一个新动词（"命令能用、help 里没有"是最常见的一类文档债），
    // 在这里补一行指针。state 自己的 8 个动词用法在 `state --help`。
    console.log('  node scripts/harness-cli.mjs state <todo|gate|blocker|issue|wbs|fmt> …  （state.json 只由程序写）');
    console.log('      详细用法：node scripts/harness-cli.mjs state --help');
    usage();}
