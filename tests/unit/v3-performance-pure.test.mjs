import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  resolveAdaptiveReadConcurrency,
} from '../../sidecars/panel/backend/git-runner.mjs';
import {
  detectGitFsmonitorConfig,
  resolveRefsAndBaseBranchFromOutput,
} from '../../sidecars/panel/backend/git-queries.mjs';
import {
  resolveRustEngineBinaryPath,
} from '../../sidecars/panel/backend/rust-engine.mjs';
import {
  COMMIT_ROW_HEIGHT_PX,
  GRAPH_OVERSCAN_ROWS,
  computeGraphVirtualLayout,
  computeVirtualSlice,
} from '../../sidecars/panel/public/modules/graph-view.js';

test('resolveAdaptiveReadConcurrency 钳制在 [4, 12] 且容错异常输入', () => {
  assert.equal(resolveAdaptiveReadConcurrency(1), 4);
  assert.equal(resolveAdaptiveReadConcurrency(2), 4);
  assert.equal(resolveAdaptiveReadConcurrency(4), 4);
  assert.equal(resolveAdaptiveReadConcurrency(8), 8);
  assert.equal(resolveAdaptiveReadConcurrency(12), 12);
  assert.equal(resolveAdaptiveReadConcurrency(32), 12);
  assert.equal(resolveAdaptiveReadConcurrency(Number.NaN), 4);
  assert.equal(resolveAdaptiveReadConcurrency(0), 4);
});

test('computeGraphVirtualLayout 与 computeVirtualSlice 正确处理折叠行、展开多文件行与过扫描边界', () => {
  const viewModels = Array.from({ length: 120 }, (_, i) => ({
    commit: { sha: `sha-${i}` },
  }));
  const expanded = new Set(['sha-2', 'sha-50']);
  const layout = computeGraphVirtualLayout(viewModels, expanded, (vm) => (vm.commit.sha === 'sha-2' ? 4 : 1));

  assert.equal(layout.items.length, 120);
  // 120 折叠行 + sha-2 展开 4 行 + sha-50 展开 1 行 = 125 视觉行
  assert.equal(layout.totalVisualRows, 125);
  assert.equal(layout.totalHeight, 125 * COMMIT_ROW_HEIGHT_PX);
  assert.equal(layout.items[2].rows, 5);
  assert.equal(layout.items[2].height, 5 * COMMIT_ROW_HEIGHT_PX);
  assert.equal(layout.items[3].top, (2 + 5) * COMMIT_ROW_HEIGHT_PX);

  const topSlice = computeVirtualSlice(layout.items, 0, 260, GRAPH_OVERSCAN_ROWS);
  assert.equal(topSlice.start, 0);
  assert.ok(topSlice.end > 10 && topSlice.end < 40);

  const midTop = layout.items[60].top;
  const midSlice = computeVirtualSlice(layout.items, midTop, 260, 4);
  assert.ok(midSlice.start <= 56 && midSlice.start >= 52);
  assert.ok(midSlice.end >= 70 && midSlice.end <= 76);

  const bottomSlice = computeVirtualSlice(layout.items, layout.totalHeight, 260, 6);
  assert.equal(bottomSlice.end, 120);
  assert.ok(bottomSlice.start >= 100);

  assert.deepEqual(computeVirtualSlice([], 0, 260, 6), { start: 0, end: 0 });
});

test('resolveRustEngineBinaryPath 严格遵循禁用开关、显式覆盖、平台命名与开发态回退顺序', () => {
  const root = '/plugin/root';
  const expectedLinux = path.join(root, 'sidecars', 'panel', 'bin', 'ag-git-engine-linux-x64');
  const expectedWin = path.join(root, 'sidecars', 'panel', 'bin', 'ag-git-engine-win32-x64.exe');
  const expectedGeneric = path.join(root, 'sidecars', 'panel', 'bin', 'ag-git-engine');
  const expectedDev = path.join(root, 'native', 'git-read-engine', 'target', 'release', 'ag-git-engine');

  assert.equal(
    resolveRustEngineBinaryPath({
      pluginRootDir: root,
      env: { AG_GIT_ENGINE: 'cli' },
      fileExists: () => true,
    }),
    null,
  );

  assert.equal(
    resolveRustEngineBinaryPath({
      pluginRootDir: root,
      env: { AG_GIT_ENGINE_BIN: '/custom/ag-git-engine' },
      fileExists: (p) => p === '/custom/ag-git-engine',
    }),
    '/custom/ag-git-engine',
  );

  assert.equal(
    resolveRustEngineBinaryPath({
      pluginRootDir: root,
      env: {},
      platform: 'linux',
      arch: 'x64',
      fileExists: (p) => p === expectedLinux || p === expectedGeneric,
    }),
    expectedLinux,
  );

  assert.equal(
    resolveRustEngineBinaryPath({
      pluginRootDir: root,
      env: {},
      platform: 'win32',
      arch: 'x64',
      fileExists: (p) => p === expectedWin,
    }),
    expectedWin,
  );

  assert.equal(
    resolveRustEngineBinaryPath({
      pluginRootDir: root,
      env: {},
      platform: 'linux',
      arch: 'x64',
      fileExists: (p) => p === expectedDev,
    }),
    expectedDev,
  );

  assert.equal(
    resolveRustEngineBinaryPath({
      pluginRootDir: root,
      env: {},
      platform: 'darwin',
      arch: 'arm64',
      fileExists: () => false,
    }),
    null,
  );
});

test('detectGitFsmonitorConfig 正确解析 true/false/hook 路径/注释/大小写与缺失文件', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-fsmon-test-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  assert.deepEqual(await detectGitFsmonitorConfig(tmpDir), {
    fsmonitorEnabled: false,
    untrackedCacheEnabled: false,
  });

  fs.writeFileSync(
    path.join(tmpDir, 'config'),
    [
      '[core]',
      '  # comment line',
      '  fsMonitor = true',
      '  untrackedCache = true',
      '[remote "origin"]',
      '  fsmonitor = false',
    ].join('\n'),
    'utf8',
  );
  assert.deepEqual(await detectGitFsmonitorConfig(tmpDir), {
    fsmonitorEnabled: true,
    untrackedCacheEnabled: true,
  });

  fs.writeFileSync(
    path.join(tmpDir, 'config'),
    ['[CORE]', '  fsmonitor = /usr/local/bin/fsmon-watchman', '  untrackedcache = false'].join('\n'),
    'utf8',
  );
  assert.deepEqual(await detectGitFsmonitorConfig(tmpDir), {
    fsmonitorEnabled: true,
    untrackedCacheEnabled: false,
  });

  fs.writeFileSync(
    path.join(tmpDir, 'config'),
    ['[core]', '  fsmonitor = false', '  untrackedCache = 1'].join('\n'),
    'utf8',
  );
  assert.deepEqual(await detectGitFsmonitorConfig(tmpDir), {
    fsmonitorEnabled: false,
    untrackedCacheEnabled: true,
  });
});

test('resolveRefsAndBaseBranchFromOutput 单次解析同时返回分支计数与 6 步基准 OID', () => {
  const raw = [
    'refs/heads/main\x1f\x1f1111111111111111111111111111111111111111',
    'refs/heads/feat/v3\x1f\x1f2222222222222222222222222222222222222222',
    'refs/remotes/origin/HEAD\x1frefs/remotes/origin/main\x1f1111111111111111111111111111111111111111',
    'refs/remotes/origin/main\x1f\x1f1111111111111111111111111111111111111111',
    'refs/remotes/origin/develop\x1f\x1f3333333333333333333333333333333333333333',
  ].join('\n');

  const res = resolveRefsAndBaseBranchFromOutput(
    raw,
    [{ branch: 'feat/v3', isMain: true, isDetached: false, isBare: false }],
    ['origin'],
  );

  assert.deepEqual(res, {
    branchCounts: { local: 2, remote: 2 },
    baseBranch: 'main',
    baseRef: 'refs/heads/main',
    baseOid: '1111111111111111111111111111111111111111',
  });
});
