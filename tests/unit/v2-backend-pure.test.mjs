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
  resolveSharedHostPrefsPath,
  validatePreferencesPatch,
} from '../../sidecars/panel/backend/preferences.mjs';
import {
  AUTO_STASH_MESSAGE,
  buildRepoOverviewFromStatus,
  classifyWorktreeStatus,
  parseRemoteBranchName,
} from '../../sidecars/panel/backend/git-queries.mjs';
import {
  ALLOWED_IGNORE_TARGETS,
  appendIgnoreLineContent,
  normalizeIgnorePattern,
  removeIgnoreLineContent,
} from '../../sidecars/panel/backend/git-mutations.mjs';
import {
  MIN_COMPOSER_GIT_BAR_VERSION,
  POWERTOOLS_STATUSES,
  comparePowertoolsVersion,
  createPowertoolsDetector,
  detectPowertoolsIntegration,
  parsePowertoolsVersion,
} from '../../sidecars/panel/backend/powertools-detect.mjs';
import {
  HOST_FOCUS_TTL_MS,
  readFreshHostFocusRequest,
  resolveHostFocusSelection,
  resolveSharedHostFocusPath,
  writeHostFocusRequest,
} from '../../sidecars/panel/backend/host-focus.mjs';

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
  assert.deepEqual(ALLOWED_TABS, ['changes', 'graph']);
  assert.deepEqual(ALLOWED_UPDATE_STRATEGIES, ['merge', 'rebase', 'ff-only']);
  assert.deepEqual(ALLOWED_AUTO_FETCH_INTERVALS, [0, 60, 180, 300, 600]);
  assert.deepEqual(DEFAULT_PREFERENCES, {
    locale: 'auto',
    graphScope: 'auto',
    splitRatio: 0.42,
    activeTab: 'changes',
    reposCollapsed: false,
    worktreesCollapsed: false,
    graphBranchesOpen: false,
    defaultUpdateStrategy: 'merge',
    autoStashOnUpdate: true,
    autoFetchIntervalSec: 180,
    hostOverviewEnabled: true,
    hostComposerEnabled: false,
    hostQuickActionsEnabled: true,
  });

  const patch = validatePreferencesPatch({
    activeTab: 'graph',
    reposCollapsed: true,
    worktreesCollapsed: true,
    graphBranchesOpen: true,
    defaultUpdateStrategy: 'rebase',
    autoStashOnUpdate: false,
    autoFetchIntervalSec: 300,
    hostOverviewEnabled: false,
    hostComposerEnabled: true,
    hostQuickActionsEnabled: false,
  });
  assert.deepEqual(patch, {
    activeTab: 'graph',
    reposCollapsed: true,
    worktreesCollapsed: true,
    graphBranchesOpen: true,
    defaultUpdateStrategy: 'rebase',
    autoStashOnUpdate: false,
    autoFetchIntervalSec: 300,
    hostOverviewEnabled: false,
    hostComposerEnabled: true,
    hostQuickActionsEnabled: false,
  });

  assert.throws(() => validatePreferencesPatch({ hostOverviewEnabled: 'yes' }));
  assert.throws(() => validatePreferencesPatch({ hostComposerEnabled: 1 }));
  assert.throws(() => validatePreferencesPatch({ hostQuickActionsEnabled: null }));

  assert.equal(validatePreferencesPatch({ autoFetchIntervalSec: 0 }).autoFetchIntervalSec, 0);
  assert.equal(
    resolveSharedHostPrefsPath({ homeDir: '/home/demo' }),
    path.join('/home/demo', '.gemini', 'antigravity', 'plugin_data', 'antigravity-git-worktree', 'prefs.json'),
  );
  assert.equal(
    resolveSharedHostPrefsPath({ homeDir: '   ' }),
    path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'antigravity-git-worktree', 'prefs.json'),
  );

  for (const invalidPatch of [
    { activeTab: 'branches' },
    { activeTab: 'stash' },
    { reposCollapsed: 'yes' },
    { worktreesCollapsed: 'yes' },
    { graphBranchesOpen: 1 },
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

  // 旧版偏好文件缺失全部 V2/V2.1 字段时自动回填默认值
  fs.writeFileSync(prefsPath, JSON.stringify({ locale: 'en', graphScope: 'all', splitRatio: 0.5 }), 'utf8');
  const store = createPreferencesStore({ filePath: prefsPath });
  assert.deepEqual(await store.load(), {
    locale: 'en',
    graphScope: 'all',
    splitRatio: 0.5,
    activeTab: 'changes',
    reposCollapsed: false,
    worktreesCollapsed: false,
    graphBranchesOpen: false,
    defaultUpdateStrategy: 'merge',
    autoStashOnUpdate: true,
    autoFetchIntervalSec: 180,
    hostOverviewEnabled: true,
    hostComposerEnabled: false,
    hostQuickActionsEnabled: true,
  });

  // 旧版 activeTab: 'branches' 自动迁移为 'graph'
  fs.writeFileSync(prefsPath, JSON.stringify({ activeTab: 'branches' }), 'utf8');
  assert.deepEqual(await store.load(), {
    ...DEFAULT_PREFERENCES,
    activeTab: 'graph',
    reposCollapsed: false,
    graphBranchesOpen: false,
  });

  // 磁盘上存在非法 V2/V2.1 字段时回落为默认值
  fs.writeFileSync(
    prefsPath,
    JSON.stringify({
      activeTab: 'invalid',
      reposCollapsed: 'nope',
      worktreesCollapsed: 'nope',
      graphBranchesOpen: 'open',
      defaultUpdateStrategy: 'ff',
      autoStashOnUpdate: 'true',
      autoFetchIntervalSec: 99,
    }),
    'utf8',
  );
  assert.deepEqual(await store.load(), DEFAULT_PREFERENCES);

  const updated = await store.update({
    activeTab: 'graph',
    reposCollapsed: true,
    worktreesCollapsed: true,
    graphBranchesOpen: true,
    defaultUpdateStrategy: 'ff-only',
    autoStashOnUpdate: false,
    autoFetchIntervalSec: 60,
  });
  assert.deepEqual(updated, {
    ...DEFAULT_PREFERENCES,
    activeTab: 'graph',
    reposCollapsed: true,
    worktreesCollapsed: true,
    graphBranchesOpen: true,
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

test('powertools-detect: SemVer 解析与预发布版本比较', () => {
  assert.equal(MIN_COMPOSER_GIT_BAR_VERSION, '2.20.0-beta.14');
  assert.deepEqual(POWERTOOLS_STATUSES, [
    'active',
    'feature_disabled',
    'plugin_disabled',
    'unsupported_version',
    'not_installed',
    'unavailable',
  ]);
  assert.deepEqual(parsePowertoolsVersion('v2.20.0-beta.14+build.1'), {
    major: 2,
    minor: 20,
    patch: 0,
    prerelease: ['beta', '14'],
  });
  assert.equal(parsePowertoolsVersion('invalid'), null);
  assert.equal(comparePowertoolsVersion('2.20.0-beta.12', '2.20.0-beta.14'), -1);
  assert.equal(comparePowertoolsVersion('2.20.0-beta.14', '2.20.0-beta.14'), 0);
  assert.equal(comparePowertoolsVersion('2.20.0-beta.14', '2.20.0'), -1);
  assert.equal(comparePowertoolsVersion('2.20.0', '2.20.23'), -1);
  assert.equal(comparePowertoolsVersion('2.21.0', '2.20.23'), 1);
  assert.equal(comparePowertoolsVersion('unknown', '2.20.0'), null);
});

test('powertools-detect: 覆盖全部 6 种只读检测状态、损坏配置与 bundled 布局回退', async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pt-detect-unit-'));
  t.after(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  const makeDirs = (name) => {
    const pluginDir = path.join(tmpRoot, name, 'plugins', 'agy-powertools');
    const dataDir = path.join(tmpRoot, name, 'plugin_data', 'agy-powertools');
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    return { pluginDir, dataDir };
  };
  const write = (filePath, content) => {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, content, 'utf8');
  };

  // 1) not_installed
  const missingDirs = {
    pluginDir: path.join(tmpRoot, 'missing-plugin'),
    dataDir: path.join(tmpRoot, 'missing-data'),
  };
  const notInstalled = await detectPowertoolsIntegration({ ...missingDirs, nowFn: () => 100 });
  assert.deepEqual(notInstalled, {
    status: 'not_installed',
    installed: false,
    version: null,
    supportsComposerGitBar: false,
    supportsUiSlots: false,
    uiSlotsTrusted: false,
    uiOverviewEnabled: false,
    uiComposerEnabled: false,
    pluginEnabled: null,
    composerGitBarEnabled: false,
    settingsReadable: false,
    checkedAt: 100,
  });

  // 2) Wrong plugin name -> not_installed
  const wrongName = makeDirs('wrong-name');
  write(path.join(wrongName.pluginDir, 'plugin.json'), JSON.stringify({ name: 'other-plugin', version: '2.20.23' }));
  assert.equal((await detectPowertoolsIntegration({ pluginDir: wrongName.pluginDir, dataDir: wrongName.dataDir })).status, 'not_installed');

  // 3) Old settings.mjs without composerGitBar -> unsupported_version
  const oldSrc = makeDirs('old-src');
  write(path.join(oldSrc.pluginDir, 'plugin.json'), JSON.stringify({ name: 'agy-powertools', version: '2.19.5' }));
  write(path.join(oldSrc.pluginDir, 'lib', 'settings.mjs'), 'export const DEFAULT_SETTINGS = { enabled: true };\n');
  const oldRes = await detectPowertoolsIntegration({ pluginDir: oldSrc.pluginDir, dataDir: oldSrc.dataDir });
  assert.equal(oldRes.status, 'unsupported_version');
  assert.equal(oldRes.installed, true);
  assert.equal(oldRes.version, '2.19.5');
  assert.equal(oldRes.supportsComposerGitBar, false);

  // 4) Future version that removed composerGitBar from settings.mjs -> unsupported_version
  const removedFeature = makeDirs('removed-feature');
  write(path.join(removedFeature.pluginDir, 'plugin.json'), JSON.stringify({ name: 'agy-powertools', version: '3.0.0' }));
  write(path.join(removedFeature.pluginDir, 'lib', 'settings.mjs'), 'export const DEFAULT_SETTINGS = { enabled: true };\n');
  assert.equal((await detectPowertoolsIntegration({ pluginDir: removedFeature.pluginDir, dataDir: removedFeature.dataDir })).status, 'unsupported_version');

  // 5) Missing settings.json -> feature_disabled (defaults enabled:true, composerGitBar:false)
  const noSettings = makeDirs('no-settings');
  write(path.join(noSettings.pluginDir, 'plugin.json'), JSON.stringify({ name: 'agy-powertools', version: '2.20.23' }));
  write(path.join(noSettings.pluginDir, 'lib', 'settings.mjs'), 'export const DEFAULT_SETTINGS = { enabled: true, composerGitBar: false };\n');
  const noSettingsRes = await detectPowertoolsIntegration({ pluginDir: noSettings.pluginDir, dataDir: noSettings.dataDir });
  assert.equal(noSettingsRes.status, 'feature_disabled');
  assert.equal(noSettingsRes.pluginEnabled, true);
  assert.equal(noSettingsRes.composerGitBarEnabled, false);
  assert.equal(noSettingsRes.settingsReadable, false);

  // 6) composerGitBar: false -> feature_disabled
  const flagOff = makeDirs('flag-off');
  write(path.join(flagOff.pluginDir, 'plugin.json'), JSON.stringify({ name: 'agy-powertools', version: '2.20.23' }));
  write(path.join(flagOff.pluginDir, 'lib', 'settings.mjs'), 'export const DEFAULT_SETTINGS = { enabled: true, composerGitBar: false };\n');
  write(path.join(flagOff.dataDir, 'settings.json'), JSON.stringify({ enabled: true, composerGitBar: false }));
  const flagOffRes = await detectPowertoolsIntegration({ pluginDir: flagOff.pluginDir, dataDir: flagOff.dataDir });
  assert.equal(flagOffRes.status, 'feature_disabled');
  assert.equal(flagOffRes.settingsReadable, true);

  // 7) enabled: false -> plugin_disabled
  const pluginOff = makeDirs('plugin-off');
  write(path.join(pluginOff.pluginDir, 'plugin.json'), JSON.stringify({ name: 'agy-powertools', version: '2.20.23' }));
  write(path.join(pluginOff.pluginDir, 'lib', 'settings.mjs'), 'export const DEFAULT_SETTINGS = { composerGitBar: false };\n');
  write(path.join(pluginOff.dataDir, 'settings.json'), JSON.stringify({ enabled: false, composerGitBar: true }));
  const pluginOffRes = await detectPowertoolsIntegration({ pluginDir: pluginOff.pluginDir, dataDir: pluginOff.dataDir });
  assert.equal(pluginOffRes.status, 'plugin_disabled');
  assert.equal(pluginOffRes.pluginEnabled, false);
  assert.equal(pluginOffRes.composerGitBarEnabled, false);

  // 8) enabled: true, composerGitBar: true -> active
  const active = makeDirs('active');
  write(path.join(active.pluginDir, 'plugin.json'), JSON.stringify({ name: 'agy-powertools', version: '2.20.23' }));
  write(path.join(active.pluginDir, 'lib', 'settings.mjs'), 'export const DEFAULT_SETTINGS = { composerGitBar: false };\n');
  write(path.join(active.dataDir, 'settings.json'), JSON.stringify({ enabled: true, composerGitBar: true }));
  const activeRes = await detectPowertoolsIntegration({ pluginDir: active.pluginDir, dataDir: active.dataDir });
  assert.equal(activeRes.status, 'active');
  assert.equal(activeRes.pluginEnabled, true);
  assert.equal(activeRes.composerGitBarEnabled, true);
  assert.equal(activeRes.supportsComposerGitBar, true);
  assert.equal(activeRes.supportsUiSlots, false);
  assert.equal(activeRes.uiSlotsTrusted, false);
  assert.equal(activeRes.settingsReadable, true);

  // 8b) Companion UI Slots detected with per-slot disable respected
  const withSlots = makeDirs('with-slots');
  write(path.join(withSlots.pluginDir, 'plugin.json'), JSON.stringify({ name: 'agy-powertools', version: '2.21.0' }));
  write(path.join(withSlots.pluginDir, 'lib', 'settings.mjs'), 'export const DEFAULT_SETTINGS = { composerGitBar: false, trustedCompanionSlots: [] };\n');
  write(path.join(withSlots.pluginDir, 'lib', 'companion-slots-bridge.mjs'), 'export {};\n');
  write(path.join(withSlots.dataDir, 'settings.json'), JSON.stringify({
    enabled: true,
    composerGitBar: true,
    trustedCompanionSlots: ['antigravity-git-worktree'],
    disabledCompanionSlots: ['antigravity-git-worktree:composer'],
  }));
  const withSlotsRes = await detectPowertoolsIntegration({ pluginDir: withSlots.pluginDir, dataDir: withSlots.dataDir });
  assert.equal(withSlotsRes.supportsUiSlots, true);
  assert.equal(withSlotsRes.uiSlotsTrusted, true);
  assert.equal(withSlotsRes.uiOverviewEnabled, true);
  assert.equal(withSlotsRes.uiComposerEnabled, false);

  // 9) Corrupt plugin.json -> unavailable
  const badManifest = makeDirs('bad-manifest');
  write(path.join(badManifest.pluginDir, 'plugin.json'), '{not-json');
  const badManifestRes = await detectPowertoolsIntegration({ pluginDir: badManifest.pluginDir, dataDir: badManifest.dataDir });
  assert.equal(badManifestRes.status, 'unavailable');
  assert.equal(badManifestRes.installed, false);

  // 10) Corrupt settings.json -> unavailable (preserving installed + version)
  const badSettings = makeDirs('bad-settings');
  write(path.join(badSettings.pluginDir, 'plugin.json'), JSON.stringify({ name: 'agy-powertools', version: '2.20.23' }));
  write(path.join(badSettings.pluginDir, 'lib', 'git-context.mjs'), 'export {};\n');
  write(path.join(badSettings.dataDir, 'settings.json'), '[]');
  const badSettingsRes = await detectPowertoolsIntegration({ pluginDir: badSettings.pluginDir, dataDir: badSettings.dataDir });
  assert.equal(badSettingsRes.status, 'unavailable');
  assert.equal(badSettingsRes.installed, true);
  assert.equal(badSettingsRes.version, '2.20.23');
  assert.equal(badSettingsRes.supportsComposerGitBar, true);

  // 11) Bundled layout (no lib/) falls back to SemVer comparison
  const bundledOk = makeDirs('bundled-ok');
  write(path.join(bundledOk.pluginDir, 'plugin.json'), JSON.stringify({ name: 'agy-powertools', version: '2.20.0-beta.14' }));
  write(path.join(bundledOk.dataDir, 'settings.json'), JSON.stringify({ composerGitBar: true }));
  assert.equal((await detectPowertoolsIntegration({ pluginDir: bundledOk.pluginDir, dataDir: bundledOk.dataDir })).status, 'active');

  const bundledOld = makeDirs('bundled-old');
  write(path.join(bundledOld.pluginDir, 'plugin.json'), JSON.stringify({ name: 'agy-powertools', version: '2.20.0-beta.13' }));
  assert.equal((await detectPowertoolsIntegration({ pluginDir: bundledOld.pluginDir, dataDir: bundledOld.dataDir })).status, 'unsupported_version');
});

test('powertools-detect: createPowertoolsDetector 支持 TTL 缓存、forceRefresh 与并发去重', async () => {
  let now = 1_000;
  let calls = 0;
  const detector = createPowertoolsDetector({
    cacheTtlMs: 5_000,
    nowFn: () => now,
    detectFn: async () => {
      calls += 1;
      await new Promise((resolve) => setTimeout(resolve, 10));
      return {
        status: calls === 1 ? 'feature_disabled' : 'active',
        installed: true,
        version: '2.20.23',
        supportsComposerGitBar: true,
        pluginEnabled: true,
        composerGitBarEnabled: calls > 1,
        settingsReadable: true,
        checkedAt: now,
      };
    },
  });

  // Concurrent calls coalesce into one detectFn invocation
  const [first, second] = await Promise.all([detector.detect(), detector.detect()]);
  assert.equal(calls, 1);
  assert.equal(first.status, 'feature_disabled');
  assert.equal(second.status, 'feature_disabled');

  // Within TTL uses cache
  now = 3_000;
  const cached = await detector.detect();
  assert.equal(calls, 1);
  assert.equal(cached.status, 'feature_disabled');

  // forceRefresh bypasses TTL
  const forced = await detector.detect({ forceRefresh: true });
  assert.equal(calls, 2);
  assert.equal(forced.status, 'active');

  // After TTL expires refreshes again
  now = 10_000;
  const refreshed = await detector.detect();
  assert.equal(calls, 3);
  assert.equal(refreshed.status, 'active');
});

test('V2.2: buildRepoOverviewFromStatus deduplicates MM/conflict paths and caps previewFiles', () => {
  const repo = { id: 'repo-1', name: 'app', worktreePath: '/ws/app', branch: 'main' };
  const statusResult = {
    branchInfo: { branch: 'main', upstream: 'origin/main', ahead: 3, behind: 1, isDetached: false, headOid: 'abc1234' },
    changes: {
      conflicted: [{ path: 'shared.js', status: '!' }],
      staged: [{ path: 'shared.js', status: 'M' }, { path: 'mm.js', status: 'M' }],
      unstaged: [{ path: 'mm.js', status: 'M', untracked: false }, { path: 'tmp.log', status: 'U', untracked: true }],
      truncated: false,
    },
  };
  const ov = buildRepoOverviewFromStatus(repo, statusResult, { maxPreviewFiles: 2 });
  assert.equal(ov.dirtyCount, 3);
  assert.equal(ov.conflictedCount, 1);
  assert.equal(ov.stagedCount, 2);
  assert.equal(ov.unstagedCount, 2);
  assert.equal(ov.untrackedCount, 1);
  assert.equal(ov.ahead, 3);
  assert.equal(ov.behind, 1);
  assert.equal(ov.hasConflict, true);
  assert.equal(ov.previewFiles.length, 2);
  assert.equal(ov.previewTruncated, true);
  assert.equal(ov.previewFiles[0].path, 'shared.js');
  assert.equal(ov.previewFiles[0].group, 'conflicted');
  assert.equal(ov.previewFiles[1].path, 'mm.js');
  assert.equal(ov.previewFiles[1].group, 'staged');

  // Without upstream, ahead/behind forced to 0
  const noUp = buildRepoOverviewFromStatus(repo, {
    branchInfo: { branch: 'feat', upstream: null, ahead: 5, behind: 2 },
    changes: { conflicted: [], staged: [], unstaged: [] },
  });
  assert.equal(noUp.ahead, 0);
  assert.equal(noUp.behind, 0);
  assert.equal(noUp.dirtyCount, 0);
});

test('V2.2: normalizeIgnorePattern, appendIgnoreLineContent, and removeIgnoreLineContent enforce safety and idempotency', () => {
  assert.deepEqual(ALLOWED_IGNORE_TARGETS, ['.gitignore', '.git/info/exclude']);
  assert.equal(normalizeIgnorePattern('  .\\logs\\debug.log  '), 'logs/debug.log');
  assert.equal(normalizeIgnorePattern('*.tmp'), '*.tmp');
  assert.throws(() => normalizeIgnorePattern(''), /empty/i);
  assert.throws(() => normalizeIgnorePattern('   '), /empty/i);
  assert.throws(() => normalizeIgnorePattern('a\nb'), /single-line/i);
  assert.throws(() => normalizeIgnorePattern('a\rb'), /single-line/i);
  assert.throws(() => normalizeIgnorePattern('a\0b'), /single-line/i);
  assert.throws(() => normalizeIgnorePattern('x'.repeat(513)), /exceeds/i);

  // Append on empty / without trailing newline / CRLF / idempotent duplicate
  assert.deepEqual(appendIgnoreLineContent('', '*.log'), { content: '*.log\n', added: true, alreadyExists: false });
  assert.deepEqual(appendIgnoreLineContent('dist/', '*.log'), { content: 'dist/\n*.log\n', added: true, alreadyExists: false });
  assert.deepEqual(appendIgnoreLineContent('dist/\r\n', '*.log'), { content: 'dist/\r\n*.log\r\n', added: true, alreadyExists: false });
  assert.deepEqual(appendIgnoreLineContent('dist/\n  *.log  \n', '*.log'), { content: 'dist/\n  *.log  \n', added: false, alreadyExists: true });

  // Remove removes last matching entry preserving EOL and reports isEmpty
  assert.deepEqual(removeIgnoreLineContent('*.log\n', '*.log'), { content: '', removed: true, isEmpty: true });
  assert.deepEqual(removeIgnoreLineContent('a\r\n*.log\r\nb\r\n*.log\r\n', '*.log'), { content: 'a\r\n*.log\r\nb\r\n', removed: true, isEmpty: false });
  assert.deepEqual(removeIgnoreLineContent('dist/\n', '*.log'), { content: 'dist/\n', removed: false, isEmpty: false });
});

test('host-focus.mjs: resolves shared path, enforces atomic write/TTL/corrupt checks, and matches repos/worktrees/subdirectories', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agw-focus-unit-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const homePath = resolveSharedHostFocusPath({ homeDir: tmpDir });
  assert.equal(homePath, path.join(tmpDir, '.gemini', 'antigravity', 'plugin_data', 'antigravity-git-worktree', 'host-focus.json'));
  const customDataDir = path.join(tmpDir, 'custom-data');
  assert.equal(resolveSharedHostFocusPath({ dataDir: customDataDir }), path.join(customDataDir, 'host-focus.json'));

  const filePath = path.join(tmpDir, 'host-focus.json');
  assert.equal(await writeHostFocusRequest({}, { filePath }), null);

  const now = 1_700_000_000_000;
  const written = await writeHostFocusRequest(
    { repoId: 'id-b', worktreePath: path.join(tmpDir, 'repo-b'), gitCommonDir: path.join(tmpDir, 'repo-b', '.git') },
    { filePath, now },
  );
  assert.ok(written?.nonce);
  assert.equal(written.version, 1);

  const fresh = await readFreshHostFocusRequest({ filePath, now: now + 1000 });
  assert.equal(fresh?.nonce, written.nonce);
  assert.equal(fresh?.repoId, 'id-b');
  assert.equal(await readFreshHostFocusRequest({ filePath, now: now + HOST_FOCUS_TTL_MS + 1 }), null);
  assert.equal(await readFreshHostFocusRequest({ filePath, now: now - 6000 }), null);

  fs.writeFileSync(filePath, '{corrupt', 'utf8');
  assert.equal(await readFreshHostFocusRequest({ filePath, now }), null);
  assert.equal(await readFreshHostFocusRequest({ filePath: path.join(tmpDir, 'missing.json'), now }), null);

  const repoA = path.join(tmpDir, 'repo-a');
  const wtA = path.join(tmpDir, 'repo-a-wt');
  const repoB = path.join(tmpDir, 'repo-b');
  const repoC = path.join(tmpDir, 'repo-c');
  const discovered = [
    {
      id: 'id-a',
      worktreePath: repoA,
      conversationWorktreePath: repoA,
      gitCommonDir: path.join(repoA, '.git'),
      worktrees: [
        { path: repoA, pathKey: repoA.toLowerCase(), isMain: true, prunable: false },
        { path: wtA, pathKey: wtA.toLowerCase(), isMain: false, prunable: false },
      ],
    },
    {
      id: 'id-b',
      worktreePath: repoB,
      conversationWorktreePath: repoB,
      gitCommonDir: path.join(repoB, '.git'),
      worktrees: [
        { path: repoB, pathKey: repoB.toLowerCase(), isMain: true, prunable: false },
      ],
    },
  ];

  // Exact repo match
  assert.deepEqual(
    resolveHostFocusSelection({ worktreePath: repoB }, discovered),
    { repoId: 'id-b', selectedWorktreePath: null, worktreePath: repoB },
  );
  // Linked worktree match (distinct from conversationWorktreePath)
  assert.deepEqual(
    resolveHostFocusSelection({ worktreePath: wtA }, discovered),
    { repoId: 'id-a', selectedWorktreePath: wtA, worktreePath: wtA },
  );
  // Direct repoId match
  assert.deepEqual(
    resolveHostFocusSelection({ repoId: 'id-b' }, discovered),
    { repoId: 'id-b', selectedWorktreePath: null, worktreePath: repoB },
  );
  // Subdirectory containment match
  assert.deepEqual(
    resolveHostFocusSelection({ worktreePath: path.join(repoB, 'src', 'nested') }, discovered),
    { repoId: 'id-b', selectedWorktreePath: null, worktreePath: repoB },
  );
  // Unmatched workspace
  assert.equal(resolveHostFocusSelection({ repoId: 'id-c', worktreePath: repoC }, discovered), null);
});


