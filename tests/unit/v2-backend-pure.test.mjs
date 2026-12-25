import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  AppError,
  ERROR_CODES,
  ERROR_HTTP_STATUS,
  getHttpStatusForErrorCode,
  runAgentApi,
} from '../../sidecars/panel/backend/git-runner.mjs';
import {
  ALLOWED_AUTO_FETCH_INTERVALS,
  ALLOWED_TABS,
  ALLOWED_UPDATE_STRATEGIES,
  DEFAULT_PREFERENCES,
  createPreferencesStore,
  validatePreferencesPatch,
} from '../../sidecars/panel/backend/preferences.mjs';
import {
  AUTO_STASH_MESSAGE,
  classifyWorktreeStatus,
  parseRemoteBranchName,
} from '../../sidecars/panel/backend/git-queries.mjs';

test('V2 新增 4 个错误码均映射为 HTTP 409', () => {
  const newCodes = [
    'BRANCH_IN_OTHER_WORKTREE',
    'BRANCH_NOT_MERGED',
    'WORKTREE_NOT_CLEAN',
    'NO_CONFLICT_IN_PROGRESS',
  ];
  for (const code of newCodes) {
    assert.equal(ERROR_CODES[code], code);
    assert.equal(ERROR_HTTP_STATUS[code], 409);
    assert.equal(getHttpStatusForErrorCode(code), 409);
  }
});

test('runAgentApi 使用无 shell 参数数组调用 agentapi 并在 ENOENT/超时/失败与非法参数时安全返回不抛出', async () => {
  let captured = null;
  const okResult = await runAgentApi(
    ['send-message', 'conv-1', '请解决以下冲突：\n- a.txt\n- b.txt'],
    {
      execFileFn: (file, args, options, callback) => {
        captured = { file, args, options };
        callback(null, 'sent ok', '');
      },
    },
  );
  assert.deepEqual(okResult, { ok: true, stdout: 'sent ok', stderr: '' });
  assert.equal(captured.file, 'agentapi');
  assert.deepEqual(captured.args, ['send-message', 'conv-1', '请解决以下冲突：\n- a.txt\n- b.txt']);
  assert.equal(captured.options.timeout, 10_000);
  assert.equal(captured.options.shell, false);
  assert.equal(captured.options.windowsHide, true);

  const enoentResult = await runAgentApi(['send-message', 'conv-1', 'hello'], {
    timeoutMs: 2_500,
    execFileFn: (file, args, options, callback) => {
      assert.equal(options.timeout, 2_500);
      const err = Object.assign(new Error('spawn agentapi ENOENT'), { code: 'ENOENT' });
      callback(err, '', '');
    },
  });
  assert.deepEqual(enoentResult, { ok: false, stdout: '', stderr: '', reason: 'ENOENT' });

  const syncThrowResult = await runAgentApi(['send-message', 'conv-1', 'hello'], {
    execFileFn: () => {
      throw Object.assign(new Error('sync ENOENT'), { code: 'ENOENT' });
    },
  });
  assert.equal(syncThrowResult.ok, false);
  assert.equal(syncThrowResult.reason, 'ENOENT');

  const timeoutResult = await runAgentApi(['send-message', 'conv-1', 'hello'], {
    execFileFn: (_file, _args, _options, callback) => {
      const err = Object.assign(new Error('Command timed out'), { killed: true, signal: 'SIGTERM' });
      callback(err, 'partial', 'timed out');
    },
  });
  assert.equal(timeoutResult.ok, false);
  assert.equal(timeoutResult.stdout, 'partial');
  assert.equal(timeoutResult.stderr, 'timed out');
  assert.equal(timeoutResult.reason, 'TIMEOUT');

  for (const badArgs of [
    [],
    null,
    ['send-message', 123],
    [''],
    ['send-message\n', 'conv-1', 'hello'],
    ['send-message', 'conv\nid', 'hello'],
    ['send-message', 'conv-1', 'bad\0byte'],
  ]) {
    const res = await runAgentApi(badArgs, {
      execFileFn: () => {
        throw new Error('should not invoke execFileFn for invalid args');
      },
    });
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'INVALID_REQUEST');
  }
});

test('V2 preferences 常量、白名单校验、非法值拒绝与旧文件默认值回填', async (t) => {
  assert.deepEqual(ALLOWED_TABS, ['changes', 'graph', 'branches']);
  assert.deepEqual(ALLOWED_UPDATE_STRATEGIES, ['merge', 'rebase', 'ff-only']);
  assert.deepEqual(ALLOWED_AUTO_FETCH_INTERVALS, [0, 60, 180, 300, 600]);
  assert.deepEqual(DEFAULT_PREFERENCES, {
    locale: 'auto',
    graphScope: 'auto',
    splitRatio: 0.42,
    activeTab: 'changes',
    worktreesCollapsed: false,
    defaultUpdateStrategy: 'merge',
    autoStashOnUpdate: true,
    autoFetchIntervalSec: 180,
  });

  const patch = validatePreferencesPatch({
    activeTab: 'branches',
    worktreesCollapsed: true,
    defaultUpdateStrategy: 'rebase',
    autoStashOnUpdate: false,
    autoFetchIntervalSec: 300,
  });
  assert.deepEqual(patch, {
    activeTab: 'branches',
    worktreesCollapsed: true,
    defaultUpdateStrategy: 'rebase',
    autoStashOnUpdate: false,
    autoFetchIntervalSec: 300,
  });

  assert.equal(validatePreferencesPatch({ autoFetchIntervalSec: 0 }).autoFetchIntervalSec, 0);

  for (const invalidPatch of [
    { activeTab: 'stash' },
    { worktreesCollapsed: 'yes' },
    { defaultUpdateStrategy: 'squash' },
    { autoStashOnUpdate: 1 },
    { autoFetchIntervalSec: 45 },
    { autoFetchIntervalSec: '180' },
  ]) {
    assert.throws(
      () => validatePreferencesPatch(invalidPatch),
      (err) => err instanceof AppError && err.code === ERROR_CODES.INVALID_REQUEST && err.statusCode === 400,
      `Expected INVALID_REQUEST for ${JSON.stringify(invalidPatch)}`,
    );
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-prefs-'));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  const prefsPath = path.join(tempDir, 'prefs.json');

  // 旧版偏好文件缺失全部 V2 字段时自动回填默认值
  fs.writeFileSync(prefsPath, JSON.stringify({ locale: 'en', graphScope: 'all', splitRatio: 0.5 }), 'utf8');
  const store = createPreferencesStore({ filePath: prefsPath });
  assert.deepEqual(await store.load(), {
    locale: 'en',
    graphScope: 'all',
    splitRatio: 0.5,
    activeTab: 'changes',
    worktreesCollapsed: false,
    defaultUpdateStrategy: 'merge',
    autoStashOnUpdate: true,
    autoFetchIntervalSec: 180,
  });

  // 磁盘上存在非法 V2 字段时回落为默认值
  fs.writeFileSync(
    prefsPath,
    JSON.stringify({
      activeTab: 'invalid',
      worktreesCollapsed: 'nope',
      defaultUpdateStrategy: 'ff',
      autoStashOnUpdate: 'true',
      autoFetchIntervalSec: 99,
    }),
    'utf8',
  );
  assert.deepEqual(await store.load(), DEFAULT_PREFERENCES);

  const updated = await store.update({
    activeTab: 'graph',
    worktreesCollapsed: true,
    defaultUpdateStrategy: 'ff-only',
    autoStashOnUpdate: false,
    autoFetchIntervalSec: 60,
  });
  assert.deepEqual(updated, {
    ...DEFAULT_PREFERENCES,
    activeTab: 'graph',
    worktreesCollapsed: true,
    defaultUpdateStrategy: 'ff-only',
    autoStashOnUpdate: false,
    autoFetchIntervalSec: 60,
  });
});

test('AUTO_STASH_MESSAGE 常量与规格一致', () => {
  assert.equal(AUTO_STASH_MESSAGE, 'antigravity-update-autostash');
});

test('classifyWorktreeStatus 严格遵守 8 级优先级与安全清理守卫', () => {
  const base = {
    prunable: false,
    conflictedCount: 0,
    inProgressOp: null,
    isMain: false,
    isConversation: false,
    isLocked: false,
    dirtyCount: 0,
    baseBranch: 'main',
    unmergedCommits: 0,
    isMergedIntoBase: true,
    upstream: null,
    ahead: 0,
  };

  // 1. prunable 优先级最高
  assert.deepEqual(
    classifyWorktreeStatus({
      ...base,
      prunable: true,
      conflictedCount: 2,
      inProgressOp: { type: 'merge' },
      isMain: true,
      dirtyCount: 3,
      unmergedCommits: 4,
      ahead: 5,
    }),
    { status: 'prunable', canRemove: false },
  );

  // 2. conflicted（conflictedCount > 0 或 inProgressOp !== null）优于 main
  assert.deepEqual(
    classifyWorktreeStatus({ ...base, conflictedCount: 1, isMain: true, dirtyCount: 2 }),
    { status: 'conflicted', canRemove: false },
  );
  assert.deepEqual(
    classifyWorktreeStatus({ ...base, inProgressOp: { type: 'rebase' }, isMain: true }),
    { status: 'conflicted', canRemove: false },
  );

  // 3. main 优于 active_dirty / unmerged / unpushed
  assert.deepEqual(
    classifyWorktreeStatus({ ...base, isMain: true, dirtyCount: 5, unmergedCommits: 2, upstream: 'origin/main', ahead: 3 }),
    { status: 'main', canRemove: false },
  );

  // 4. active_dirty 优于 unmerged / unpushed，即使同时是 conversation / locked
  assert.deepEqual(
    classifyWorktreeStatus({ ...base, isConversation: true, isLocked: true, dirtyCount: 2, unmergedCommits: 3, upstream: 'origin/feat', ahead: 1 }),
    { status: 'active_dirty', canRemove: false },
  );

  // 5. unmerged 优于 unpushed
  assert.deepEqual(
    classifyWorktreeStatus({ ...base, unmergedCommits: 2, isMergedIntoBase: false, upstream: 'origin/feat', ahead: 4 }),
    { status: 'unmerged', canRemove: false },
  );

  // 6. unpushed 仅在 upstream !== null && ahead > 0 命中
  assert.deepEqual(
    classifyWorktreeStatus({ ...base, upstream: 'origin/feat', ahead: 2 }),
    { status: 'unpushed', canRemove: false },
  );

  // 7. safe_to_clean 全条件满足
  assert.deepEqual(classifyWorktreeStatus(base), { status: 'safe_to_clean', canRemove: true });

  // 守卫：isConversation / isLocked / baseBranch === null / ahead > 0 / isMergedIntoBase !== true 均不得返回 safe_to_clean
  assert.deepEqual(classifyWorktreeStatus({ ...base, isConversation: true }), { status: 'clean_active', canRemove: false });
  assert.deepEqual(classifyWorktreeStatus({ ...base, isLocked: true }), { status: 'clean_active', canRemove: false });
  assert.deepEqual(classifyWorktreeStatus({ ...base, baseBranch: null }), { status: 'clean_active', canRemove: false });
  assert.deepEqual(classifyWorktreeStatus({ ...base, upstream: null, ahead: 1 }), { status: 'clean_active', canRemove: false });
  assert.deepEqual(classifyWorktreeStatus({ ...base, isMergedIntoBase: false }), { status: 'clean_active', canRemove: false });
  assert.deepEqual(classifyWorktreeStatus({ ...base, isMergedIntoBase: null }), { status: 'clean_active', canRemove: false });
});

test('parseRemoteBranchName 按最长远端前缀精确剥离并兼容含斜杠分支与非 origin 远端', () => {
  assert.deepEqual(parseRemoteBranchName('origin/V1', ['origin']), { remote: 'origin', shortName: 'V1' });
  assert.deepEqual(
    parseRemoteBranchName('origin/feature/v1-auth', ['origin', 'upstream']),
    { remote: 'origin', shortName: 'feature/v1-auth' },
  );
  assert.deepEqual(
    parseRemoteBranchName('upstream/release/2.0', ['origin', 'upstream']),
    { remote: 'upstream', shortName: 'release/2.0' },
  );
  assert.deepEqual(
    parseRemoteBranchName('team/fork/feature/login', ['team', 'team/fork']),
    { remote: 'team/fork', shortName: 'feature/login' },
  );
  // remotes 未传时按首个斜杠回退
  assert.deepEqual(
    parseRemoteBranchName('origin/feature/nested/branch', []),
    { remote: 'origin', shortName: 'feature/nested/branch' },
  );
});
