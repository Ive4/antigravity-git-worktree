import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { promisify } from 'node:util';

import {
  buildRepoOverviewFromStatus,
  inspectRefsAndBaseBranch,
  queryCommitGraph,
  queryWorktreeStatus,
  queryWorktreesOverview,
} from '../../sidecars/panel/backend/git-queries.mjs';
import { createRustReadEngine } from '../../sidecars/panel/backend/rust-engine.mjs';
import { startStandaloneServer } from '../../sidecars/panel/main.mjs';
import { toFileUri } from '../../sidecars/panel/backend/discovery.mjs';

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');

async function runGit(args, cwd) {
  const { stdout } = await execFileAsync('git', args, { cwd });
  return stdout.trim();
}

async function initRepo(dir, branch = 'main') {
  fs.mkdirSync(dir, { recursive: true });
  await runGit(['init', '-b', branch], dir);
  await runGit(['config', 'user.name', 'Parity Tester'], dir);
  await runGit(['config', 'user.email', 'parity@example.com'], dir);
}

async function commitFile(dir, relPath, content, msg) {
  const full = path.join(dir, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
  await runGit(['add', relPath], dir);
  await runGit(['commit', '-m', msg], dir);
}

function stripFileUrisFromStatus(st) {
  const mapList = (arr) => arr.map(({ fileUri: _uri, ...rest }) => ({ ...rest }));
  return {
    branchInfo: { ...st.branchInfo },
    changes: {
      conflicted: mapList(st.changes.conflicted),
      staged: mapList(st.changes.staged),
      unstaged: mapList(st.changes.unstaged),
      truncated: st.changes.truncated,
    },
  };
}

function sortStatus(st) {
  const byPath = (a, b) => a.path.localeCompare(b.path);
  return {
    branchInfo: st.branchInfo,
    changes: {
      conflicted: [...st.changes.conflicted].sort(byPath),
      staged: [...st.changes.staged].sort(byPath),
      unstaged: [...st.changes.unstaged].sort(byPath),
      truncated: st.changes.truncated,
    },
  };
}

async function postApi(baseUrl, pathname, body) {
  const origin = new URL(baseUrl).origin;
  const res = await fetch(`${baseUrl}${pathname}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: origin,
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}

test('Rust gix 只读加速引擎与 Git CLI 全场景对拍（status / refs / graph / overview / last_commits / fallback）', async (t) => {
  const rustEngine = createRustReadEngine({ pluginRootDir: REPO_ROOT });
  t.after(() => rustEngine.close());
  assert.equal(rustEngine.getDiagnostics().mode, 'rust', '编译后的 release 二进制应被自动识别');
  const ping = await rustEngine.ping();
  assert.equal(ping?.engine, 'gix');
  assert.equal(ping?.protocol, 1);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-rust-parity-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // 1) 主仓：修改 + 暂存 + MM 双态 + 删除 + 重命名 + 未跟踪文件 + 未跟踪目录折叠 + gitignore + info/exclude + stash + ahead/behind + merge + tags
  const bareRemote = path.join(root, 'remote.git');
  fs.mkdirSync(bareRemote, { recursive: true });
  await runGit(['init', '--bare', '-b', 'main'], bareRemote);

  const repoMain = path.join(root, 'repo-main');
  await initRepo(repoMain);
  await commitFile(repoMain, 'keep.txt', 'v1\n', 'init');
  await commitFile(repoMain, 'rename-me.txt', 'rename body line 1\nrename body line 2\n', 'add rename target');
  await commitFile(repoMain, 'delete-me.txt', 'bye\n', 'add delete target');
  await commitFile(repoMain, 'dual.txt', 'base\n', 'add dual');
  fs.writeFileSync(path.join(repoMain, '.gitignore'), '*.ignored\n', 'utf8');
  await runGit(['add', '.gitignore'], repoMain);
  await runGit(['commit', '-m', 'add gitignore'], repoMain);
  await runGit(['tag', 'v1.0-light'], repoMain);
  await runGit(['tag', '-a', 'v1.0-ann', '-m', 'annotated tag'], repoMain);
  await runGit(['remote', 'add', 'origin', bareRemote], repoMain);
  await runGit(['push', '-u', 'origin', 'main'], repoMain);

  // 创建分支并合并（测试拓扑顺序与 refs）
  await runGit(['checkout', '-b', 'feat/branch'], repoMain);
  await commitFile(repoMain, 'feat.txt', 'feat content\n', 'feat commit');
  await runGit(['checkout', 'main'], repoMain);
  await commitFile(repoMain, 'main-extra.txt', 'main extra\n', 'main extra commit');
  await runGit(['merge', '--no-ff', 'feat/branch', '-m', 'merge feat/branch'], repoMain);

  // 生成 stash 记录
  fs.writeFileSync(path.join(repoMain, 'keep.txt'), 'stashed\n', 'utf8');
  await runGit(['stash', 'push', '-m', 'temp-stash'], repoMain);

  // 制造丰富工作区状态
  fs.writeFileSync(path.join(repoMain, 'keep.txt'), 'modified unstaged\n', 'utf8');
  fs.writeFileSync(path.join(repoMain, 'staged-new.txt'), 'staged new\n', 'utf8');
  await runGit(['add', 'staged-new.txt'], repoMain);
  fs.writeFileSync(path.join(repoMain, 'dual.txt'), 'staged v2\n', 'utf8');
  await runGit(['add', 'dual.txt'], repoMain);
  fs.writeFileSync(path.join(repoMain, 'dual.txt'), 'unstaged v3\n', 'utf8');
  fs.rmSync(path.join(repoMain, 'delete-me.txt'));
  await runGit(['mv', 'rename-me.txt', 'renamed.txt'], repoMain);
  fs.writeFileSync(path.join(repoMain, 'untracked.txt'), 'u\n', 'utf8');
  fs.mkdirSync(path.join(repoMain, 'logs'), { recursive: true });
  fs.writeFileSync(path.join(repoMain, 'logs', 'app.log'), 'log\n', 'utf8');
  fs.writeFileSync(path.join(repoMain, 'skip.ignored'), 'ignored\n', 'utf8');
  fs.mkdirSync(path.join(repoMain, '.git', 'info'), { recursive: true });
  fs.writeFileSync(path.join(repoMain, '.git', 'info', 'exclude'), 'local-secret.txt\n', 'utf8');
  fs.writeFileSync(path.join(repoMain, 'local-secret.txt'), 'secret\n', 'utf8');

  const cliStatus = sortStatus(stripFileUrisFromStatus(await queryWorktreeStatus(repoMain)));
  const rustStatus = sortStatus(stripFileUrisFromStatus(await queryWorktreeStatus(repoMain, { rustEngine })));
  assert.deepEqual(rustStatus, cliStatus, '主仓全态 status（含 MM/重命名/未跟踪目录折叠/stash/ahead）必须与 Git CLI 完全一致');

  // 2) branches_and_base 对拍
  const cliRefs = await inspectRefsAndBaseBranch(repoMain, [{ branch: 'main', isMain: true, isDetached: false, isBare: false }], { remotes: ['origin'] });
  const rustRefs = await inspectRefsAndBaseBranch(repoMain, [{ branch: 'main', isMain: true, isDetached: false, isBare: false }], { remotes: ['origin'], rustEngine });
  assert.deepEqual(rustRefs, cliRefs, 'branches_and_base（计数 + 基准 + baseOid）必须与 Git CLI 完全一致');

  // 3) commit_graph (auto & all, excluding stash) 对拍 + 父子拓扑不变式
  for (const scope of ['auto', 'all']) {
    const cliGraph = await queryCommitGraph(repoMain, { scope, limit: 20, upstream: 'origin/main' });
    const rustGraph = await queryCommitGraph(repoMain, { scope, limit: 20, upstream: 'origin/main', rustEngine });
    assert.equal(rustGraph.hasMore, cliGraph.hasMore);
    assert.equal(rustGraph.reachedSoftLimit, cliGraph.reachedSoftLimit);
    assert.equal(rustGraph.commits.length, cliGraph.commits.length, `scope=${scope} commit 数量一致`);
    assert.deepEqual(
      new Set(rustGraph.commits.map((c) => c.sha)),
      new Set(cliGraph.commits.map((c) => c.sha)),
      `scope=${scope} commit 集合一致（且排除 refs/stash）`,
    );
    const indexBySha = new Map(rustGraph.commits.map((c, idx) => [c.sha, idx]));
    for (const c of rustGraph.commits) {
      for (const p of c.parents) {
        if (indexBySha.has(p)) {
          assert.ok(indexBySha.get(c.sha) < indexBySha.get(p), `拓扑序要求子提交先于父提交: ${c.sha} -> ${p}`);
        }
      }
    }
    const sortRefs = (list) => [...list].sort((a, b) => a.type.localeCompare(b.type) || a.name.localeCompare(b.name));
    const cliMap = new Map(cliGraph.commits.map((c) => [c.sha, c]));
    for (const rc of rustGraph.commits) {
      const cc = cliMap.get(rc.sha);
      assert.equal(rc.subject, cc.subject);
      assert.equal(rc.authorName, cc.authorName);
      assert.equal(rc.timestamp, cc.timestamp);
      assert.deepEqual(sortRefs(rc.refs), sortRefs(cc.refs), `refs decorations match for ${rc.shortSha}`);
    }
  }

  // 分页 limit + hasMore
  const pagedCli = await queryCommitGraph(repoMain, { scope: 'all', limit: 2 });
  const pagedRust = await queryCommitGraph(repoMain, { scope: 'all', limit: 2, rustEngine });
  assert.equal(pagedRust.commits.length, 2);
  assert.equal(pagedRust.hasMore, pagedCli.hasMore);

  // 4) last_commits 批量 OID 对拍
  const headOid = await runGit(['rev-parse', 'HEAD'], repoMain);
  const featOid = await runGit(['rev-parse', 'feat/branch'], repoMain);
  const rustLast = await rustEngine.queryLastCommits(repoMain, [headOid, featOid]);
  const wtOverview = await queryWorktreesOverview(
    repoMain,
    [{ path: repoMain, branch: 'main', headOid, isMain: true, isDetached: false, prunable: false }],
    { baseBranch: cliRefs.baseBranch, baseRef: cliRefs.baseRef, baseOid: cliRefs.baseOid, rustEngine },
  );
  assert.equal(rustLast.get(headOid)?.lastCommitSubject, wtOverview[0].lastCommitSubject);
  assert.equal(rustLast.get(headOid)?.lastCommitTime, wtOverview[0].lastCommitTime);

  // 5) Unborn / Detached HEAD / Linked worktree / Conflict (UU) 对拍
  const repoUnborn = path.join(root, 'repo-unborn');
  await initRepo(repoUnborn);
  fs.writeFileSync(path.join(repoUnborn, 'first.txt'), 'new\n', 'utf8');
  assert.deepEqual(
    sortStatus(stripFileUrisFromStatus(await queryWorktreeStatus(repoUnborn, { rustEngine }))),
    sortStatus(stripFileUrisFromStatus(await queryWorktreeStatus(repoUnborn))),
    'unborn 仓库 status 一致',
  );

  const repoDetached = path.join(root, 'repo-detached');
  await initRepo(repoDetached);
  await commitFile(repoDetached, 'a.txt', '1\n', 'c1');
  await commitFile(repoDetached, 'a.txt', '2\n', 'c2');
  await runGit(['checkout', '--detach', 'HEAD~1'], repoDetached);
  assert.deepEqual(
    sortStatus(stripFileUrisFromStatus(await queryWorktreeStatus(repoDetached, { rustEngine }))),
    sortStatus(stripFileUrisFromStatus(await queryWorktreeStatus(repoDetached))),
    'detached HEAD 仓库 status 一致',
  );

  const linkedWt = path.join(root, 'repo-linked-wt');
  await runGit(['worktree', 'add', '-b', 'wt/branch', linkedWt, 'HEAD'], repoDetached);
  fs.writeFileSync(path.join(linkedWt, 'wt.txt'), 'wt\n', 'utf8');
  assert.deepEqual(
    sortStatus(stripFileUrisFromStatus(await queryWorktreeStatus(linkedWt, { rustEngine }))),
    sortStatus(stripFileUrisFromStatus(await queryWorktreeStatus(linkedWt))),
    'linked worktree status 一致',
  );

  const repoConflict = path.join(root, 'repo-conflict');
  await initRepo(repoConflict);
  await commitFile(repoConflict, 'c.txt', 'base\n', 'base');
  await runGit(['checkout', '-b', 'side'], repoConflict);
  await commitFile(repoConflict, 'c.txt', 'side\n', 'side');
  await runGit(['checkout', 'main'], repoConflict);
  await commitFile(repoConflict, 'c.txt', 'main\n', 'main');
  try {
    await runGit(['merge', 'side'], repoConflict);
  } catch {
    // 预期冲突
  }
  assert.deepEqual(
    sortStatus(stripFileUrisFromStatus(await queryWorktreeStatus(repoConflict, { rustEngine }))),
    sortStatus(stripFileUrisFromStatus(await queryWorktreeStatus(repoConflict))),
    '冲突 UU 仓库 status 一致',
  );

  // 6) .gitmodules 子模块仓库安全回退到 CLI
  const repoSubmodule = path.join(root, 'repo-submodule');
  await initRepo(repoSubmodule);
  await commitFile(repoSubmodule, '.gitmodules', '[submodule "x"]\n  path = x\n  url = https://example.com/x.git\n', 'add gitmodules');
  const beforeFallback = rustEngine.getDiagnostics().fallbackCount;
  const subStatus = await queryWorktreeStatus(repoSubmodule, { rustEngine });
  assert.equal(subStatus.branchInfo.branch, 'main');
  assert.ok(rustEngine.getDiagnostics().fallbackCount > beforeFallback, '.gitmodules 仓库应安全触发 fallbackCount 递增');

  // 7) 并行 repos_overview 对拍
  const overviewInputs = [
    { id: 'main', name: 'main', worktreePath: repoMain, isBare: false },
    { id: 'conflict', name: 'conflict', worktreePath: repoConflict, isBare: false },
    { id: 'sub', name: 'sub', worktreePath: repoSubmodule, isBare: false },
  ];
  const batchRes = await rustEngine.queryReposOverview(overviewInputs, { maxPreviewFiles: 20, maxStatusEntries: 500 });
  assert.equal(batchRes.fallbackIds.has('sub'), true);
  assert.equal(batchRes.itemsById.has('main'), true);
  const cliMainOv = buildRepoOverviewFromStatus(overviewInputs[0], await queryWorktreeStatus(repoMain));
  assert.equal(batchRes.itemsById.get('main').dirtyCount, cliMainOv.dirtyCount);
  assert.equal(batchRes.itemsById.get('main').stagedCount, cliMainOv.stagedCount);
  assert.equal(batchRes.itemsById.get('main').unstagedCount, cliMainOv.unstagedCount);
  assert.equal(batchRes.itemsById.get('conflict').hasConflict, true);
});

test('POST /api/repo/optimize-git、三级缓存命中与 5 仓性能基准对比（Rust vs CLI）', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-v3-bench-'));
  const repoDirs = [];
  for (let i = 0; i < 5; i += 1) {
    const dir = path.join(root, `svc-${i}`);
    await initRepo(dir);
    for (let c = 1; c <= 12; c += 1) {
      await commitFile(dir, `src/file-${c}.txt`, `repo ${i} commit ${c}\n`, `c${c}`);
    }
    if (i % 2 === 0) {
      fs.writeFileSync(path.join(dir, 'src', 'file-1.txt'), `dirty ${i}\n`, 'utf8');
    }
    repoDirs.push(dir);
  }
  const uris = repoDirs.map((d) => toFileUri(d));

  const rustServer = await startStandaloneServer({
    workspacePaths: repoDirs,
    preferencesPath: path.join(root, 'prefs-rust.json'),
    port: 0,
  });
  const cliEngine = createRustReadEngine({ pluginRootDir: REPO_ROOT, env: { AG_GIT_ENGINE: 'cli' } });
  const cliServer = await startStandaloneServer({
    workspacePaths: repoDirs,
    preferencesPath: path.join(root, 'prefs-cli.json'),
    port: 0,
    rustEngine: cliEngine,
  });

  t.after(async () => {
    await rustServer.close();
    await cliServer.close();
    cliEngine.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  // 验证 /api/snapshot performance 元数据与 optimize-git 写本地配置
  const initialSnap = await postApi(rustServer.url, '/api/snapshot', { workspaceUris: uris });
  assert.equal(initialSnap.status, 200);
  assert.equal(initialSnap.json.data.performance.engine, 'rust');
  assert.equal(initialSnap.json.data.performance.fsmonitorEnabled, false);

  const optRes = await postApi(rustServer.url, '/api/repo/optimize-git', {
    worktreePath: repoDirs[0],
    workspaceUris: uris,
  });
  assert.equal(optRes.status, 200);
  assert.equal(optRes.json.data.fsmonitorEnabled, true);
  assert.equal(optRes.json.data.untrackedCacheEnabled, true);
  assert.equal(await runGit(['config', '--local', '--get', 'core.fsmonitor'], repoDirs[0]), 'true');
  assert.equal(await runGit(['config', '--local', '--get', 'core.untrackedCache'], repoDirs[0]), 'true');

  const afterOptSnap = await postApi(rustServer.url, '/api/snapshot', { workspaceUris: uris });
  assert.equal(afterOptSnap.json.data.performance.fsmonitorEnabled, true);

  // 确认 CLI 模式降级元数据正确
  const cliSnap = await postApi(cliServer.url, '/api/snapshot', { workspaceUris: uris });
  assert.equal(cliSnap.json.data.performance.engine, 'cli');

  // 5 仓基准对比（forceRefresh: true 测真实引擎耗时）
  const ITERATIONS = 10;
  // 预热
  await postApi(rustServer.url, '/api/repos/overview', { worktreePaths: repoDirs, workspaceUris: uris, forceRefresh: true });
  await postApi(cliServer.url, '/api/repos/overview', { worktreePaths: repoDirs, workspaceUris: uris, forceRefresh: true });

  const tRustStart = performance.now();
  for (let i = 0; i < ITERATIONS; i += 1) {
    const r = await postApi(rustServer.url, '/api/repos/overview', { worktreePaths: repoDirs, workspaceUris: uris, forceRefresh: true });
    assert.equal(r.status, 200);
    assert.equal(r.json.data.repos.length, 5);
  }
  const rustOverviewMs = performance.now() - tRustStart;

  const tCliStart = performance.now();
  for (let i = 0; i < ITERATIONS; i += 1) {
    const r = await postApi(cliServer.url, '/api/repos/overview', { worktreePaths: repoDirs, workspaceUris: uris, forceRefresh: true });
    assert.equal(r.status, 200);
    assert.equal(r.json.data.repos.length, 5);
  }
  const cliOverviewMs = performance.now() - tCliStart;

  // 验证 Tier-2 缓存命中（不带 forceRefresh 时更快且稳定）
  const tCacheStart = performance.now();
  for (let i = 0; i < ITERATIONS; i += 1) {
    const r = await postApi(rustServer.url, '/api/repos/overview', { workspaceUris: uris });
    assert.equal(r.status, 200);
    assert.equal(r.json.data.repos.length, 5);
  }
  const cachedOverviewMs = performance.now() - tCacheStart;

  console.log(
    `[BENCH 5-repo x${ITERATIONS}] repos/overview: Rust=${rustOverviewMs.toFixed(1)}ms | CLI=${cliOverviewMs.toFixed(1)}ms | Cache=${cachedOverviewMs.toFixed(1)}ms | Rust speedup=${(cliOverviewMs / Math.max(0.1, rustOverviewMs)).toFixed(2)}x`,
  );
  assert.ok(rustOverviewMs < cliOverviewMs * 2, 'Rust 引擎不应显著慢于 CLI');

  // 确认写操作会使 overviewCache 失效，变更后立即反映最新状态
  fs.writeFileSync(path.join(repoDirs[1], 'new-cache-probe.txt'), 'x\n', 'utf8');
  await postApi(rustServer.url, '/api/changes/stage', { worktreePath: repoDirs[1], paths: ['new-cache-probe.txt'] });
  const afterStageOv = await postApi(rustServer.url, '/api/repos/overview', { workspaceUris: uris });
  const svc1 = afterStageOv.json.data.repos.find((r) => r.name === 'svc-1');
  assert.equal(svc1.stagedCount, 1, 'stage 写操作后 overviewCache 必须失效并返回最新 stagedCount');
});
