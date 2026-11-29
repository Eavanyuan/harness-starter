/**
 * worktree —— 一任务一工作树（方案 R1，docs/plans/2026-11-29-loop-overhead-reduction.md）。
 *
 * 为什么需要它：复盘里最贵的几笔账，根子是同一个——**工作区是全仓共用的一份可变状态**。
 *   · 166 个与本任务无关的脏文件 → 按 diff 工作的技能对任务文件零命中；
 *   · `git rev-parse HEAD` 在有未提交改动时被记成 unknown → 证据无法寻址；
 *   · 后端点注释的改动让三份前端证据判过期 → 前端验证白跑两三次；
 *   · 需要旧版本代码时只能 stash → 贮藏脚本写错，50 分钟返工。
 * 这四条各自打补丁要四次；换成一任务一工作树，四条同时消失。
 *
 * 为什么按**仓库目录**而不是 project id 建树：
 *   TDasset 的 backend 与 frontend 是两个 project id、同一个 dir。按 id 建两棵树，
 *   等于把同一个分支签出两次，git 直接拒绝。所以按 resolve 后的 dir 去重，
 *   树名取目录 basename：<root>/<task>-<basename>。
 *
 * 不做的事（边界）：
 *   · 不 stash、不 reset、不 clean —— 本命令只增删"自己建的树"，不碰主工作树与别人的树；
 *   · 不自动删分支 —— 树删了分支还在，合没合由人判（`git branch -d` 会自己拒未合并的）；
 *   · 不写 state.json —— 状态的事实源只有一个，由 state 子命令（R4）负责。
 *
 * 退出码：0 正常 / 1 有越界改动或 remove 被拒 / 3 工作树不存在 / 64 用法错。
 */
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { die } from './shared.mjs';

/** 与 verify-run.sh 的 todo-id 同一套字符集：id 会变成路径，白名单比逐条拦可靠。 */
const TASK_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function git(cwd, args) {
  const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  return { code: r.status === null ? 1 : r.status, out: String(r.stdout || '').trim(), err: String(r.stderr || '').trim() };
}

function loadCfg(target) {
  const p = join(target, 'harness.config.json');
  if (!existsSync(p)) die(`找不到 ${p}`, 64);
  try {
    return JSON.parse(readFileSync(p, 'utf8'));
  } catch (e) {
    die(`harness.config.json 无法解析：${e.message}`, 64);
  }
}

/**
 * 仓库清单：按 dir 去重，保留命中该 dir 的所有 project id（用来解释"哪几个 project 共用这棵树"）。
 * --project 只做过滤，不改树名——同一个 dir 换个 id 过滤，路径必须还是同一条。
 */
function reposOf(cfg, target, only) {
  const projects = Array.isArray(cfg.projects) ? cfg.projects : [];
  if (!projects.length) die('harness.config.json 的 projects[] 为空——没有仓库可建树', 64);
  const picked = only ? projects.filter((p) => p.id === only) : projects;
  if (only && !picked.length) die(`没有 id 为 ${only} 的 project（现有：${projects.map((p) => p.id).join(', ')}）`, 64);
  const byDir = new Map();
  for (const p of picked) {
    const dir = resolve(target, p.dir);
    if (!byDir.has(dir)) byDir.set(dir, { dir, label: basename(dir), ids: [] });
    byDir.get(dir).ids.push(p.id);
  }
  return [...byDir.values()];
}

function worktreeRoot(cfg, target, override) {
  const raw = override || (cfg.worktrees && cfg.worktrees.root) || '../.worktrees';
  return resolve(target, raw);
}

function branchName(cfg, task) {
  return `${(cfg.worktrees && cfg.worktrees.branchPrefix) || 'task/'}${task}`;
}

function wtPath(root, task, label) {
  return join(root, `${task}-${label}`);
}

/** 已登记的树（porcelain 的第一行字段），用来区分"目录在"与"git 认它"。 */
function registeredTrees(dir) {
  const r = git(dir, ['worktree', 'list', '--porcelain']);
  if (r.code !== 0) return [];
  return r.out
    .split('\n')
    .filter((l) => l.startsWith('worktree '))
    .map((l) => resolve(l.slice('worktree '.length).trim()));
}

function readState(target, task) {
  const p = join(target, `.ai/tasks/${task}/state.json`);
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, 'utf8'));
  } catch {
    return { corrupt: true };
  }
}

/**
 * 越界判定：脏文件既不在本次任务的 todos[].files 里，也不在 .ai/ 下。
 * 这是"待确认清单"而不是"错误"——所以退出码 1 的语义是"需要你看一眼"，
 * 不是"流程坏了"。允许 .ai/ 是因为状态与证据本来就该随时可写。
 */
function violationsOf(dirtyPaths, state) {
  if (!state) return { violations: dirtyPaths, reason: '没有 state.json，无法判归属' };
  if (state.corrupt) return { violations: dirtyPaths, reason: 'state.json 无法解析，无法判归属' };
  const files = new Set();
  for (const t of state.todos || []) {
    for (const f of t.files || []) files.add(String(f).replace(/^\.\//, ''));
  }
  const allowed = (p) => files.has(p) || p.startsWith('.ai/');
  return { violations: dirtyPaths.filter((p) => !allowed(p)), reason: null };
}

function dirtyOf(path) {
  const r = git(path, ['status', '--porcelain']);
  if (r.code !== 0) return null;
  return r.out
    .split('\n')
    .filter(Boolean)
    // porcelain 是 "XY path"；重命名是 "XY old -> new"，取新路径
    .map((l) => l.slice(3).trim().replace(/^.* -> /, ''))
    .filter(Boolean);
}

function shortHead(path) {
  const r = git(path, ['rev-parse', '--short', 'HEAD']);
  return r.code === 0 ? r.out : null;
}

function doEnsure(target, task, opts, cfg, root) {
  const branch = branchName(cfg, task);
  const repos = reposOf(cfg, target, opts.project);
  const out = [];
  for (const repo of repos) {
    if (git(repo.dir, ['rev-parse', '--is-inside-work-tree']).out !== 'true') {
      die(`${repo.dir} 不是 git 工作树——旁挂仓必须先是个仓库，否则隔离无从谈起`, 1);
    }
    const path = wtPath(root, task, repo.label);
    const existing = existsSync(path);
    if (existing) {
      const reg = registeredTrees(repo.dir).includes(resolve(path));
      if (!reg) {
        die(
          `目录已存在但 git 不认它是工作树：${path}\n` +
            '这通常是上一次 worktree add 半途失败。先确认里面没有你的改动，再手工删掉它重跑 ensure。',
          1
        );
      }
      const cur = git(path, ['rev-parse', '--abbrev-ref', 'HEAD']).out;
      if (cur && cur !== branch) {
        die(`已存在的工作树在分支 ${cur} 上，期望 ${branch}——不自动切分支，先弄清它属于谁`, 1);
      }
      out.push({ id: repo.ids.join('/'), dir: repo.dir, path, branch, head: shortHead(path), action: 'kept' });
      continue;
    }
    mkdirSync(root, { recursive: true });
    if (opts.dryRun) {
      out.push({ id: repo.ids.join('/'), dir: repo.dir, path, branch, head: null, action: 'would-create' });
      continue;
    }
    let r = git(repo.dir, ['worktree', 'add', '-b', branch, path]);
    if (r.code !== 0 && /already exists/i.test(r.err)) {
      // 分支在（上一个任务用同名分支收尾没删）——挂上去，而不是强建。
      r = git(repo.dir, ['worktree', 'add', path, branch]);
    }
    if (r.code !== 0) die(`worktree add 失败：${r.err || r.out}`, 1);
    out.push({ id: repo.ids.join('/'), dir: repo.dir, path, branch, head: shortHead(path), action: 'created' });
  }
  return out;
}

function doStatus(target, task, opts, cfg, root) {
  const repos = reposOf(cfg, target, opts.project);
  const state = readState(target, task);
  const rows = [];
  let missing = 0;
  let bad = 0;
  for (const repo of repos) {
    const path = wtPath(root, task, repo.label);
    if (!existsSync(path)) {
      rows.push({ id: repo.ids.join('/'), path, exists: false });
      missing += 1;
      continue;
    }
    const dirty = dirtyOf(path);
    if (dirty === null) {
      rows.push({ id: repo.ids.join('/'), path, exists: true, error: 'git status 失败' });
      bad += 1;
      continue;
    }
    const { violations, reason } = violationsOf(dirty, state);
    if (violations.length) bad += 1;
    rows.push({
      id: repo.ids.join('/'),
      path,
      exists: true,
      branch: git(path, ['rev-parse', '--abbrev-ref', 'HEAD']).out,
      head: shortHead(path),
      dirty: dirty.length,
      violations,
      unable: reason,
    });
  }
  if (opts.json) {
    console.log(JSON.stringify({ task, root, rows, ok: missing === 0 && bad === 0 }, null, 2));
  } else {
    console.log(`[worktree] 任务 ${task}  @ ${root}`);
    for (const r of rows) {
      if (!r.exists) {
        console.log(`  ✗ ${r.id}: 未建立（先跑 worktree ensure ${task}）`);
        continue;
      }
      const mark = r.violations && r.violations.length ? '!' : '✓';
      console.log(`  ${mark} ${r.id}: ${r.branch} @ ${r.head || '(no commit)'}  脏文件 ${r.dirty ?? '?'}`);
      if (r.unable) console.log(`      ${r.unable}——下列改动无法归因：`);
      for (const v of r.violations || []) console.log(`      · ${v}`);
      if (r.violations && r.violations.length) {
        console.log('      处置：属于本任务就补进 todos[].files；不属于就还回去（这是共用工作区留下的旧账）。');
      }
    }
  }
  if (missing) return 3;
  return bad ? 1 : 0;
}

function doDrop(target, task, opts, cfg, root) {
  const repos = reposOf(cfg, target, opts.project);
  let rc = 0;
  for (const repo of repos) {
    const path = wtPath(root, task, repo.label);
    // 只删自己算得出名字的那一条：白名单式构造 + 归属校验，杜绝 "删 root 下所有东西"。
    const back = relative(resolve(root), resolve(path));
    if (back === '' || back.startsWith('..') || isAbsolute(back)) {
      die(`拒绝删除 ${path}：不在 worktree 根 ${root} 之下`, 64);
    }
    if (!existsSync(path)) {
      console.log(`[worktree] ${path} 不存在——无事可做`);
      continue;
    }
    const branch = branchName(cfg, task);
    if (opts.dryRun) {
      console.log(`[worktree] 将执行：git -C ${repo.dir} worktree remove ${path}${opts.force ? ' --force' : ''}`);
      console.log(`[worktree] 分支 ${branch} 保留（合没合由人判：git branch -d ${branch}）`);
      continue;
    }
    const r = git(repo.dir, ['worktree', 'remove', ...(opts.force ? ['--force'] : []), path]);
    if (r.code !== 0) {
      console.error(`[worktree] remove 被拒：${r.err || r.out}`);
      console.error('  树里有未提交改动时 git 会拒绝。先确认那些改动是该留还是该丢；确定要丢再加 --force。');
      rc = 1;
      continue;
    }
    console.log(`[worktree] 已移除 ${path}（分支 ${branch} 保留）`);
  }
  return rc;
}

function doList(target, opts, cfg, root) {
  const repos = reposOf(cfg, target, opts.project);
  const rows = [];
  for (const repo of repos) {
    for (const p of registeredTrees(repo.dir)) {
      if (p === resolve(repo.dir)) continue; // 主工作树不算任务树
      if (!p.startsWith(resolve(root))) continue;
      rows.push({ repo: repo.id ?? repo.ids.join('/'), path: p, branch: git(p, ['rev-parse', '--abbrev-ref', 'HEAD']).out, head: shortHead(p) });
    }
  }
  if (opts.json) {
    console.log(JSON.stringify({ root, worktrees: rows }, null, 2));
  } else if (!rows.length) {
    console.log(`[worktree] ${root} 下没有任务工作树`);
  } else {
    console.log(`[worktree] ${root}`);
    for (const r of rows) console.log(`  ${r.path}  ${r.branch} @ ${r.head || '(no commit)'}`);
  }
  return 0;
}

export function cmdWorktree(target, sub, task, opts = {}) {
  const cfg = loadCfg(target);
  if (cfg.worktrees && cfg.worktrees.enabled === false && sub !== 'list') {
    die('worktrees.enabled=false——本仓没开工作树隔离。要启用就把 harness.config.json 的 worktrees.enabled 改成 true', 64);
  }
  const root = worktreeRoot(cfg, target, opts.root);

  if (sub === 'list') return doList(target, opts, cfg, root);

  if (!task) die(`用法: harness worktree ${sub} <task> [--project <id>] [--dry-run]`, 64);
  if (!TASK_RE.test(task)) {
    die(`任务名只能用字母/数字/. _ -（字母或数字开头，≤64 位），收到：${task}\n树名由任务名派生，允许 ../ 等于允许写到仓库外`, 64);
  }

  if (sub === 'ensure') {
    const rows = doEnsure(target, task, opts, cfg, root);
    for (const r of rows) {
      console.log(`[worktree] ${r.action === 'created' ? '已建立' : '已存在'} ${r.path}（${r.branch} @ ${r.head || '空'}）← project ${r.id}`);
    }
    console.log('[worktree] 任务内所有验证请在树内跑；主工作树的脏文件不再影响证据。');
    return 0;
  }
  if (sub === 'status') return doStatus(target, task, opts, cfg, root);
  if (sub === 'drop') return doDrop(target, task, opts, cfg, root);
  return die(`未知子命令：${sub}（可用：ensure / status / drop / list）`, 64);
}
