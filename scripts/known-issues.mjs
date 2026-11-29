#!/usr/bin/env node
/**
 * known-issues —— 跨任务的「已知环境问题」登记处。
 *
 * 存在的理由（2026-11-29 复盘，R9）：
 *   TDengine 许可证过期、TransactionTest 不幂等、某个用例结果与运行顺序相关、
 *   JaCoCo 在 JDK 23 下刷屏——这四件事每个任务都要重新定性一遍，约半小时/任务。
 *   零容忍规则把"环境坏了"和"我把代码改坏了"压成同一档，于是每轮都从零开始判。
 *
 * 判据的设计要点：
 *   · 指纹 = 测试名 + 错误签名。**只对测试名会把"同一个用例的新失败"误判成已知**——
 *     同一张卷子换了错法，不能因为卷子眼熟就放过。签名不符一律按新失败处理。
 *   · 没有指纹的登记不参与匹配（`needs_fingerprint`）。登记一堆不能自动判定的条目，
 *     等于把"我以为它记下了"当成"它记下了"；`list` 会把它们单列出来催补。
 *   · 命中要计数（hit）。反复命中的条目才是"该在仓库层修掉"的信号，
 *     没有计数的登记处会攒成一份没人读的许愿池。
 *
 * 用法：
 *   node scripts/known-issues.mjs list [--all] [--json]
 *   node scripts/known-issues.mjs match --test TransactionTest [--log .ai/verify/T1.log] [--json]
 *   node scripts/known-issues.mjs add --project backend --test TransactionTest --verdict order_dependent --sig "nested transaction"
 *   node scripts/known-issues.mjs hit ENV-001
 *   node scripts/known-issues.mjs stats
 *
 * 退出码：match 命中 0 / 未命中 1（可直接写在 if 里）；其余 0 成功、64 用法错、65 数据文件坏。
 */
import { existsSync, readFileSync, mkdirSync, writeFileSync, renameSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';

const ROOT = resolve(process.cwd());
const FILE = join(ROOT, '.ai/known-env-issues.json');
const VERDICTS = ['env', 'flaky', 'order_dependent', 'infra', 'unknown'];

function die(msg, code = 64) {
  console.error(`[known-issues] ${msg}`);
  process.exit(code);
}

function load() {
  if (!existsSync(FILE)) return { schema_version: 1, issues: [] };
  let data;
  try {
    data = JSON.parse(readFileSync(FILE, 'utf8'));
  } catch (e) {
    // 数据文件坏了必须显式失败：静默当成空表，下一个人会以为"没有已知问题"。
    die(`${FILE} 无法解析：${e.message}\n修好它，或明确删掉重建（删掉等于放弃已有的定性结论）`, 65);
  }
  if (!Array.isArray(data.issues)) die(`${FILE} 缺少 issues 数组`, 65);
  return data;
}

function save(data) {
  mkdirSync(dirname(FILE), { recursive: true });
  const tmp = `${FILE}.tmp-${process.pid}`;
  // 固定键序 + 稳定排序：这个文件会进 git，每次 add 都把顺序洗一遍会让 diff 无法阅读。
  const issues = [...data.issues]
    .sort((a, b) => String(a.id).localeCompare(String(b.id)))
    .map((i) => ({
      id: i.id,
      project: i.project || null,
      test: i.test,
      error_sig: i.error_sig || null,
      verdict: i.verdict || 'unknown',
      status: i.status || 'open',
      first_seen: i.first_seen || null,
      evidence: i.evidence || null,
      hits: Number(i.hits || 0),
      last_hit: i.last_hit || null,
    }));
  writeFileSync(tmp, `${JSON.stringify({ ...data, schema_version: data.schema_version || 1, issues }, null, 2)}\n`);
  renameSync(tmp, FILE);
}

/* --------------------------- 规范化 --------------------------- */

/** 测试名统一成"不带包名、不带扩展名"的形态：TDAConfigTest / a.b.TDAConfigTest.java 归一。 */
function normTest(s) {
  // 顺序不能反：先按 `\.\w+$` 剥扩展名，会把 `com.taosdata.TransactionTest` 剥成 `com.taosdata`
  // （最后一个点之后被当成扩展名），全限定名于是永远匹配不上。只剥已知的源码扩展名。
  return String(s || '')
    .trim()
    .replace(/\.(java|class|ts|tsx|js|jsx|vue)$/i, '')
    .split(/[./]/)
    .pop()
    .toLowerCase();
}

/** 错误签名：去掉行号与时间戳这类每次都变的部分，否则同一种失败永远匹配不上。 */
function normSig(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/\d{4}-\d{2}-\d{2}[t\s][\d:.]+/g, ' ')
    .replace(/:\d+(:\d+)?/g, ':N')
    .replace(/\b0x[0-9a-f]+\b/g, '0xADDR')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240);
}

/** 从证据日志里取一行"最像失败原因"的内容：Exception / Caused by / FAILED / ✗ 优先级最高。 */
function sigFromLog(path) {
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    die(`读不到日志：${path}`);
  }
  const lines = text.split('\n');
  const prio = [
    /Caused by:/i,
    /\b\w*(Exception|Error)\b/,
    /FAILED|✗|AssertionError/i,
  ];
  for (const re of prio) {
    const hit = lines.find((l) => re.test(l) && l.trim() && !l.startsWith('#'));
    if (hit) return normSig(hit);
  }
  return null;
}

/* --------------------------- 匹配 --------------------------- */

/**
 * 命中条件：测试名相同 **且**（条目没有签名，或签名与本次失败签名互相包含）。
 * 只看测试名会把"同一个用例的新失败"当成已知——那是把登记处变成免责声明。
 */
function findMatch(issues, test, sig) {
  const t = normTest(test);
  const same = issues.filter((i) => normTest(i.test) === t && i.status !== 'fixed');
  if (!same.length) return { kind: 'none' };
  const withSig = same.filter((i) => i.error_sig);
  if (!withSig.length) return { kind: 'needs_fingerprint', candidates: same };
  if (!sig) return { kind: 'ambiguous', candidates: withSig };
  const s = normSig(sig);
  const hit = withSig.find((i) => s.includes(normSig(i.error_sig)) || normSig(i.error_sig).includes(s));
  if (hit) return { kind: 'known', issue: hit };
  return { kind: 'sig_mismatch', candidates: withSig };
}

/* --------------------------- 参数 --------------------------- */

const argv = process.argv.slice(2);
const sub = argv[0];
const flagged = {};
const positional = [];
for (let i = 1; i < argv.length; i += 1) {
  const a = argv[i];
  if (a.startsWith('--')) {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) flagged[a] = true;
    else { flagged[a] = v; i += 1; }
  } else positional.push(a);
}
const JSON_OUT = Boolean(flagged['--json']);

/* --------------------------- 动词 --------------------------- */

function cmdList() {
  const data = load();
  const all = flagged['--all'];
  const rows = data.issues.filter((i) => all || i.status !== 'fixed');
  if (JSON_OUT) {
    console.log(JSON.stringify(rows, null, 2));
    return 0;
  }
  if (!rows.length) {
    console.log('[known-issues] 没有登记。首次遇到环境性失败时用 add 记一条——但先把指纹确认下来。');
    return 0;
  }
  const ready = rows.filter((i) => i.error_sig);
  const pending = rows.filter((i) => !i.error_sig);
  console.log(`[known-issues] ${rows.length} 条（可自动判定 ${ready.length} / 待补指纹 ${pending.length}）`);
  for (const i of ready) {
    console.log(`  ${i.id}  ${i.verdict.padEnd(15)} ${i.test}   命中 ${i.hits} 次${i.last_hit ? `  最近 ${i.last_hit.slice(0, 10)}` : ''}`);
  }
  if (pending.length) {
    console.log('  以下条目没有指纹，不会参与匹配（补上 error_sig 才会生效）：');
    for (const i of pending) console.log(`  ${i.id}  ${i.test}  —— ${i.evidence ? '证据在 ' + i.evidence : '还没有证据日志'}`);
  }
  // backlog 是"知道有问题但凑不出可判定症状"的那一堆。塞进 issues 会让登记处变成许愿池，
  // 藏起来又等于没记——单列出来，每次 list 都被看见。
  const backlog = Array.isArray(data.backlog) ? data.backlog : [];
  if (backlog.length) {
    console.log('  未登记（缺可判定的症状，见 .ai/known-env-issues.json 的 backlog）：');
    for (const b of backlog) console.log(`  · ${b.symptom}  —— ${b.why_not_registered}`);
  }
  return 0;
}

function cmdMatch() {
  const test = flagged['--test'];
  if (!test || test === true) die('match 需要 --test <用例名>');
  const data = load();
  const sig = flagged['--sig'] && flagged['--sig'] !== true
    ? flagged['--sig']
    : (flagged['--log'] && flagged['--log'] !== true ? sigFromLog(flagged['--log']) : null);

  const r = findMatch(data.issues, test, sig);
  if (JSON_OUT) {
    console.log(JSON.stringify({ result: r.kind, matched: r.issue || null, candidates: r.candidates || null }, null, 2));
    return r.kind === 'known' ? 0 : 1;
  }
  if (r.kind === 'known') {
    console.log(`[known-issues] 已知：${r.issue.id}（${r.issue.verdict}）${r.issue.test}  首次 ${r.issue.first_seen || '未知'}`);
    console.log(`  处置：按既有结论处理，不要重新定性；确认后跑 known-issues hit ${r.issue.id} 记账`);
    return 0;
  }
  if (r.kind === 'needs_fingerprint') {
    console.log(`[known-issues] 有 ${r.candidates.length} 条同名登记但缺指纹，无法自动判定 → 按新失败处理`);
    console.log(`  补指纹：known-issues add --test ${test} --sig "<失败签名>"`);
    return 1;
  }
  if (r.kind === 'sig_mismatch') {
    console.log(`[known-issues] 测试名撞上 ${r.candidates.map((c) => c.id).join('/')}，但错误签名不符 → 按新失败处理`);
    console.log('  同一个用例换了错法，不能因为卷子眼熟就放过。');
    return 1;
  }
  if (r.kind === 'ambiguous') {
    console.log(`[known-issues] 测试名命中 ${r.candidates.length} 条，但没给错误签名，无法区分是不是同一个失败`);
    console.log('  加 --log <证据日志> 或 --sig "<签名>" 再判一次。');
    return 1;
  }
  console.log('[known-issues] 新失败（没有登记过）→ 按真失败处理；确认是环境问题后用 add 登记');
  return 1;
}

function cmdAdd() {
  const test = flagged['--test'];
  if (!test || test === true) die('add 需要 --test <用例名>');
  const verdict = flagged['--verdict'] || 'unknown';
  if (!VERDICTS.includes(verdict)) die(`--verdict 只接受 ${VERDICTS.join(' | ')}，收到：${verdict}`);
  const data = load();
  const test0 = normTest(test);
  const sig = flagged['--sig'] && flagged['--sig'] !== true ? normSig(flagged['--sig']) : null;

  // 同 (project, test) 已有条目就是"更新指纹/结论"，不是新开一条——否则登记处会长出重复项，
  // 而重复项会让 hit 计数分散到两条上，统计彻底失真。
  const existing = data.issues.find(
    (i) => normTest(i.test) === test0 && (i.project || null) === (flagged['--project'] || null)
  );
  if (existing) {
    if (sig) existing.error_sig = sig;
    existing.verdict = verdict;
    existing.status = 'open';
    if (flagged['--evidence'] && flagged['--evidence'] !== true) existing.evidence = flagged['--evidence'];
    save(data);
    console.log(`[known-issues] 已更新 ${existing.id}（${existing.test} → ${verdict}${sig ? '，指纹已补' : '，仍缺指纹'}）`);
    return 0;
  }

  const next = data.issues
    .map((i) => Number(String(i.id).replace(/\D/g, '')) || 0)
    .reduce((a, b) => Math.max(a, b), 0) + 1;
  const id = `ENV-${String(next).padStart(3, '0')}`;
  data.issues.push({
    id,
    project: flagged['--project'] || null,
    test,
    error_sig: sig,
    verdict,
    status: 'open',
    first_seen: new Date().toISOString().slice(0, 10),
    evidence: flagged['--evidence'] || null,
    hits: 0,
    last_hit: null,
  });
  save(data);
  console.log(`[known-issues] 已登记 ${id}：${test}（${verdict}）${sig ? '' : '  ⚠ 没有指纹，暂不参与匹配'}`);
  return 0;
}

function cmdHit() {
  const id = positional[0];
  if (!id) die('hit 需要 <id>，例如 known-issues hit ENV-001');
  const data = load();
  const it = data.issues.find((i) => i.id === id);
  if (!it) die(`没有 ${id}`);
  it.hits = Number(it.hits || 0) + 1;
  it.last_hit = new Date().toISOString();
  save(data);
  console.log(`[known-issues] ${id} 命中计数 → ${it.hits}（反复命中说明该在仓库层修了，而不是继续登记）`);
  return 0;
}

function cmdStats() {
  const data = load();
  const open = data.issues.filter((i) => i.status !== 'fixed');
  const byHits = [...open].sort((a, b) => Number(b.hits || 0) - Number(a.hits || 0));
  if (JSON_OUT) {
    console.log(JSON.stringify({ total: open.length, by_verdict: tally(open, 'verdict'), top: byHits.slice(0, 10) }, null, 2));
    return 0;
  }
  console.log(`[known-issues] 未关闭 ${open.length} 条`);
  for (const [k, v] of Object.entries(tally(open, 'verdict'))) console.log(`  ${k}: ${v}`);
  if (byHits.length && Number(byHits[0].hits) > 0) {
    console.log('  命中最多：');
    for (const i of byHits.slice(0, 5)) console.log(`    ${i.id} ${i.test} ${i.hits} 次`);
    console.log('  命中 ≥3 次的条目：修掉它比继续登记便宜。');
  }
  return 0;
}

function tally(list, key) {
  const out = {};
  for (const i of list) out[i[key] || 'unknown'] = (out[i[key] || 'unknown'] || 0) + 1;
  return out;
}

switch (sub) {
  case 'list': process.exit(cmdList());
  case 'match': process.exit(cmdMatch());
  case 'add': process.exit(cmdAdd());
  case 'hit': process.exit(cmdHit());
  case 'stats': process.exit(cmdStats());
  default:
    console.error(`用法:
  node scripts/known-issues.mjs list [--all] [--json]
  node scripts/known-issues.mjs match --test <用例名> [--log <证据日志> | --sig "<签名>"] [--json]
  node scripts/known-issues.mjs add --test <用例名> --verdict ${VERDICTS.join('|')} [--project <id>] [--sig "<签名>"] [--evidence <路径>]
  node scripts/known-issues.mjs hit <ENV-xxx>
  node scripts/known-issues.mjs stats [--json]`);
    process.exit(64);
}
