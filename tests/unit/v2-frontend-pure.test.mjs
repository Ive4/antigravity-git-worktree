import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import {
  buildPanelAppBundle,
  PANEL_APP_MODULES,
} from '../../sidecars/panel/public-bundle.mjs';
import {
  ICON_SVG_SPECS,
  createIcon,
} from '../../sidecars/panel/public/modules/icons.js';
import {
  FILE_CATEGORIES,
  resolveFileCategory,
  createFileIcon,
} from '../../sidecars/panel/public/modules/file-icons.js';
import {
  DEFAULT_UI_FONT_STACK,
  DEFAULT_MONO_FONT_STACK,
  sanitizeCssFontList,
} from '../../sidecars/panel/public/modules/theme.js';
import {
  MESSAGES,
  createTranslator,
  translateApiError,
} from '../../sidecars/panel/public/modules/i18n.js';
import { createApiClient } from '../../sidecars/panel/public/modules/api-client.js';
import {
  SWIMLANE_HEIGHT,
  SWIMLANE_WIDTH,
  INCOMING_CHANGES_ID,
  OUTGOING_CHANGES_ID,
  buildRefColorMap,
  toHistoryItemViewModels,
  computeHistoryItemGraph,
  computeCommitFilesPlaceholder,
} from '../../sidecars/panel/public/modules/graph-layout.js';
import { describeHeaderState } from '../../sidecars/panel/public/modules/header-view.js';
import { describeConflictBanner } from '../../sidecars/panel/public/modules/conflict-banner.js';
import {
  describeWorktreeSummaryBar,
  describeWorktreeRow,
} from '../../sidecars/panel/public/modules/worktrees-view.js';
import {
  filterBranches,
  resolveRemoteCheckoutAction,
} from '../../sidecars/panel/public/modules/branches-view.js';
import {
  describeBranchPickerItems,
  aggregateBatchBranchOptions,
} from '../../sidecars/panel/public/modules/branch-picker.js';
import { describeReposDock } from '../../sidecars/panel/public/modules/repos-dock.js';
import { buildIgnorePatternOptions } from '../../sidecars/panel/public/modules/ignore-popover.js';
import { describeComposerContext } from '../../sidecars/panel/public/modules/changes-view.js';
import { resolveRefsForBadge } from '../../sidecars/panel/public/modules/graph-view.js';
import { createPeriodicAutoFetchController } from '../../sidecars/panel/public/app.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const ALLOWED_SVG_TAGS = new Set(['path', 'circle', 'rect', 'line', 'polyline', 'polygon']);

const createMockDocument = () => ({
  createElementNS(ns, tag) {
    const attrs = new Map();
    const children = [];
    const node = {
      namespaceURI: ns,
      tagName: tag,
      attributes: attrs,
      children,
      setAttribute(name, value) {
        attrs.set(name, String(value));
      },
      getAttribute(name) {
        return attrs.get(name) ?? null;
      },
      append(...nodes) {
        children.push(...nodes);
      },
    };
    Object.defineProperty(node, 'innerHTML', {
      set() {
        throw new Error('innerHTML is forbidden when building SVG icons');
      },
      get() {
        return '';
      },
    });
    return node;
  },
});

const extractPlaceholders = (template) =>
  [...new Set([...template.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]))].sort();

const collectBoundarySockets = (shapes) => {
  const top = new Map();
  const bottom = new Map();
  for (const shape of shapes) {
    if (shape.type !== 'path') continue;
    const tokens = shape.d.trim().split(/\s+/);
    let x = 0;
    let y = 0;
    for (let i = 0; i < tokens.length;) {
      const cmd = tokens[i];
      if (cmd === 'M') {
        x = Number(tokens[i + 1]);
        y = Number(tokens[i + 2]);
        i += 3;
      } else if (cmd === 'V') {
        y = Number(tokens[i + 1]);
        i += 2;
      } else if (cmd === 'H') {
        x = Number(tokens[i + 1]);
        i += 2;
      } else if (cmd === 'A') {
        x = Number(tokens[i + 6]);
        y = Number(tokens[i + 7]);
        i += 8;
      } else {
        throw new Error(`Unexpected path command ${cmd} in ${shape.d}`);
      }
      if (y === 0) top.set(x, shape.color);
      if (y === SWIMLANE_HEIGHT) bottom.set(x, shape.color);
    }
  }
  return { top, bottom };
};

test('icons: all specs use 24x24 viewBox, stroke-width 1.5, valid SVG tags, and createIcon is safe', () => {
  const requiredNames = [
    'repo', 'gitBranch', 'branch', 'gitCommit', 'worktree', 'sync', 'refresh',
    'arrowUp', 'arrowDown', 'merge', 'cherryPick', 'sparkles', 'check', 'x',
    'plus', 'minus', 'trash', 'undo', 'lock', 'search', 'settings',
    'chevronDown', 'chevronRight', 'ellipsis', 'externalLink', 'target',
    'cloud', 'cloudUpload', 'tag', 'info', 'copy', 'clock', 'user',
    'alertTriangle', 'error', 'folder', 'file', 'cornerUpLeft', 'prune',
  ];
  for (const name of requiredNames) {
    assert.ok(Object.hasOwn(ICON_SVG_SPECS, name), `Missing required icon spec: ${name}`);
  }

  const doc = createMockDocument();
  for (const [name, spec] of Object.entries(ICON_SVG_SPECS)) {
    assert.equal(spec.viewBox, '0 0 24 24', `Icon ${name} must use 24x24 viewBox`);
    assert.equal(spec.strokeWidth, '1.5', `Icon ${name} must use stroke-width 1.5`);
    assert.ok(Array.isArray(spec.elements) && spec.elements.length > 0, `Icon ${name} must have elements`);
    for (const el of spec.elements) {
      assert.ok(ALLOWED_SVG_TAGS.has(el.tag), `Icon ${name} uses disallowed tag ${el.tag}`);
      assert.ok(el.attrs && typeof el.attrs === 'object', `Icon ${name} element missing attrs`);
    }

    const svg = createIcon(doc, name, 'custom-cls');
    assert.equal(svg.namespaceURI, SVG_NS);
    assert.equal(svg.tagName, 'svg');
    assert.equal(svg.getAttribute('viewBox'), '0 0 24 24');
    assert.equal(svg.getAttribute('fill'), 'none');
    assert.equal(svg.getAttribute('stroke'), 'currentColor');
    assert.equal(svg.getAttribute('stroke-width'), '1.5');
    assert.equal(svg.getAttribute('stroke-linecap'), 'round');
    assert.equal(svg.getAttribute('stroke-linejoin'), 'round');
    assert.equal(svg.getAttribute('aria-hidden'), 'true');
    assert.equal(svg.getAttribute('class'), 'gw-icon custom-cls');
    assert.equal(svg.children.length, spec.elements.length);
  }

  for (const badName of ['doesNotExist', 'constructor', '__proto__', 'toString', '']) {
    const svg = createIcon(doc, badName);
    assert.equal(svg.tagName, 'svg');
    assert.equal(svg.getAttribute('viewBox'), '0 0 24 24');
    assert.equal(svg.getAttribute('stroke-width'), '1.5');
    assert.ok(svg.children.length > 0);
  }
});

test('file-icons: 12 categories, accurate resolution, prototype safety, and inline SVG creation', () => {
  assert.deepEqual(FILE_CATEGORIES, [
    'code', 'script', 'style', 'doc', 'config', 'shell',
    'test', 'image', 'git', 'binary', 'folder', 'file',
  ]);

  const cases = [
    ['app.ts', 'code'],
    ['src/Main.GO', 'code'],
    ['lib.rs', 'code'],
    ['index.mjs', 'script'],
    ['src/util.JS', 'script'],
    ['styles.css', 'style'],
    ['theme.scss', 'style'],
    ['README.md', 'doc'],
    ['notes.TXT', 'doc'],
    ['LICENSE', 'doc'],
    ['package.json', 'config'],
    ['.env.local', 'config'],
    ['.env.test', 'config'],
    ['Dockerfile.prod', 'config'],
    ['compose.dev.yml', 'config'],
    ['install.sh', 'shell'],
    ['install.ps1', 'shell'],
    ['foo.test.mjs', 'test'],
    ['src/auth.spec.ts', 'test'],
    ['pkg/auth_test.go', 'test'],
    ['tests/test_app.py', 'test'],
    ['logo.png', 'image'],
    ['assets/icon.SVG', 'image'],
    ['.gitignore', 'git'],
    ['.gitattributes', 'git'],
    ['font.woff2', 'binary'],
    ['a.zip', 'binary'],
    ['module.wasm', 'binary'],
    ['tests/', 'folder'],
    ['src\\nested\\', 'folder'],
    ['unknown.zzq', 'file'],
    ['constructor', 'file'],
    ['toString', 'file'],
    ['__proto__', 'file'],
    ['hasOwnProperty', 'file'],
    ['', 'file'],
  ];

  for (const [relPath, expected] of cases) {
    assert.equal(resolveFileCategory(relPath), expected, `Expected ${relPath} -> ${expected}`);
  }

  const doc = createMockDocument();
  const sampleByCategory = [
    ['app.ts', 'code'],
    ['index.mjs', 'script'],
    ['styles.css', 'style'],
    ['README.md', 'doc'],
    ['package.json', 'config'],
    ['install.sh', 'shell'],
    ['foo.test.mjs', 'test'],
    ['logo.png', 'image'],
    ['.gitignore', 'git'],
    ['a.zip', 'binary'],
    ['tests/', 'folder'],
    ['unknown.zzq', 'file'],
  ];
  for (const [relPath, category] of sampleByCategory) {
    const svg = createFileIcon(doc, relPath, 'extra-file-cls');
    assert.equal(svg.namespaceURI, SVG_NS);
    assert.equal(svg.tagName, 'svg');
    assert.equal(svg.getAttribute('viewBox'), '0 0 24 24');
    assert.equal(svg.getAttribute('stroke-width'), '1.5');
    assert.equal(svg.getAttribute('stroke-linecap'), 'round');
    assert.equal(svg.getAttribute('stroke-linejoin'), 'round');
    assert.equal(svg.getAttribute('data-file-category'), category);
    assert.equal(svg.getAttribute('class'), `gw-file-icon gw-file-icon--${category} extra-file-cls`);
    assert.ok(svg.children.length > 0);
  }
});

test('theme: V2 UI and mono font stacks contain modern bilingual defaults and stay injection-safe', () => {
  for (const token of ['"Inter"', '"PingFang SC"', '"Segoe UI Variable"', '"Segoe UI"', '"Microsoft YaHei UI"', '"Microsoft YaHei"']) {
    assert.ok(DEFAULT_UI_FONT_STACK.includes(token), `DEFAULT_UI_FONT_STACK missing ${token}`);
  }
  for (const token of ['"JetBrains Mono"', '"Cascadia Mono"', '"SF Mono"']) {
    assert.ok(DEFAULT_MONO_FONT_STACK.includes(token), `DEFAULT_MONO_FONT_STACK missing ${token}`);
  }
  assert.equal(sanitizeCssFontList('var(--evil)'), DEFAULT_UI_FONT_STACK);
  assert.equal(sanitizeCssFontList('Foo; url(https://x.test/a.woff2)', DEFAULT_MONO_FONT_STACK, DEFAULT_MONO_FONT_STACK), DEFAULT_MONO_FONT_STACK);
});

test('i18n: V2 keys and placeholders are symmetric across zh-CN/en and cover all 4 new error codes', () => {
  const zhDict = MESSAGES['zh-CN'];
  const enDict = MESSAGES.en;
  assert.deepEqual(Object.keys(zhDict).sort(), Object.keys(enDict).sort());

  for (const key of Object.keys(zhDict)) {
    assert.ok(zhDict[key].length > 0, `Empty zh-CN value for ${key}`);
    assert.ok(enDict[key].length > 0, `Empty en value for ${key}`);
    assert.deepEqual(
      extractPlaceholders(zhDict[key]),
      extractPlaceholders(enDict[key]),
      `Placeholder mismatch for ${key}`,
    );
  }

  const newErrors = [
    'BRANCH_IN_OTHER_WORKTREE',
    'BRANCH_NOT_MERGED',
    'WORKTREE_NOT_CLEAN',
    'NO_CONFLICT_IN_PROGRESS',
  ];
  for (const code of newErrors) {
    assert.ok(zhDict[`error.${code}`], `Missing zh-CN error.${code}`);
    assert.ok(enDict[`error.${code}`], `Missing en error.${code}`);
    assert.equal(translateApiError({ code }, 'zh-CN'), zhDict[`error.${code}`]);
    assert.equal(translateApiError({ code }, 'en'), enDict[`error.${code}`]);
  }

  const requiredV2Keys = [
    'header.roleMain',
    'header.roleConversation',
    'header.roleViewing',
    'header.returnToConversation',
    'header.update',
    'header.strategyMerge',
    'header.strategyRebase',
    'header.strategyFfOnly',
    'header.autoStashToggle',
    'header.autoFetchOff',
    'header.autoFetch1m',
    'header.autoFetch3m',
    'header.autoFetch5m',
    'header.autoFetch10m',
    'conflict.aiResolve',
    'conflict.continue',
    'conflict.abort',
    'conflict.dismiss',
    'conflict.markResolved',
    'worktrees.title',
    'worktrees.prune',
    'worktrees.status.prunable',
    'worktrees.status.conflicted',
    'worktrees.status.main',
    'worktrees.status.active_dirty',
    'worktrees.status.unmerged',
    'worktrees.status.unpushed',
    'worktrees.status.safe_to_clean',
    'worktrees.status.clean_active',
    'tabs.changes',
    'tabs.graph',
    'tabs.branches',
    'branches.newBranch',
    'branches.actionCheckoutRemote',
    'branches.actionDelete',
    'branches.actionMerge',
    'cherryPick.action',
  ];
  for (const key of requiredV2Keys) {
    assert.ok(Object.hasOwn(zhDict, key), `Missing V2 i18n key: ${key}`);
  }
});

test('api-client: all 13 new V2 methods POST to expected routes and auto-forward workspaceUris', async () => {
  const calls = [];
  let uris = ['file:///repo-a'];

  const client = createApiClient({
    getLocale: () => 'en',
    getWorkspaceUris: () => uris,
    transport: async (url, init) => {
      calls.push({ url, method: init.method, body: JSON.parse(init.body) });
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, data: { ok: true } }),
      };
    },
  });

  const cases = [
    ['fetchBranches', '/api/branches', { worktreePath: '/repo-a' }],
    ['checkoutBranch', '/api/branch/checkout', { worktreePath: '/repo-a', branch: 'V1', isRemote: true, localName: 'V1', remoteRef: 'origin/V1' }],
    ['createBranch', '/api/branch/create', { worktreePath: '/repo-a', name: 'feat/x', checkout: true }],
    ['deleteBranch', '/api/branch/delete', { worktreePath: '/repo-a', name: 'feat/old', force: false }],
    ['mergeBranch', '/api/branch/merge', { worktreePath: '/repo-a', sourceRef: 'feat/x' }],
    ['cherryPickCommit', '/api/commit/cherry-pick', { worktreePath: '/repo-a', sha: 'abc1234' }],
    ['updateBranch', '/api/remote/update', { worktreePath: '/repo-a', strategy: 'merge', autoStash: true }],
    ['continueConflict', '/api/conflict/continue', { worktreePath: '/repo-a' }],
    ['abortConflict', '/api/conflict/abort', { worktreePath: '/repo-a' }],
    ['resolveConflictWithAi', '/api/conflict/ai-resolve', { worktreePath: '/repo-a', conversationId: 'conv-1', locale: 'en' }],
    ['dismissStashConflict', '/api/conflict/dismiss-stash', { worktreePath: '/repo-a' }],
    ['removeWorktree', '/api/worktree/remove', { worktreePath: '/repo-a', targetWorktreePath: '/repo-wt', deleteBranch: true }],
    ['pruneWorktrees', '/api/worktree/prune', { worktreePath: '/repo-a' }],
  ];

  for (const [methodName, expectedUrl, payload] of cases) {
    assert.equal(typeof client[methodName], 'function', `Missing api-client method ${methodName}`);
    await client[methodName](payload);
    const call = calls.at(-1);
    assert.equal(call.method, 'POST', `${methodName} must use POST`);
    assert.equal(call.url, expectedUrl, `${methodName} URL mismatch`);
    assert.deepEqual(call.body, { ...payload, workspaceUris: ['file:///repo-a'] }, `${methodName} should forward workspaceUris`);
  }

  // Verify explicit workspaceUris is not overwritten and empty workspaceUris is not injected
  await client.fetchBranches({ worktreePath: '/repo-a', workspaceUris: ['file:///explicit'] });
  assert.deepEqual(calls.at(-1).body.workspaceUris, ['file:///explicit']);
  uris = [];
  await client.pruneWorktrees({ worktreePath: '/repo-a' });
  assert.equal('workspaceUris' in calls.at(-1).body, false);

  // Verify V2 optional pass-through fields on existing endpoints
  await client.fetchSnapshot({ workspaceUris: ['file:///repo-a'], selectedWorktreePath: '/repo-wt' });
  assert.equal(calls.at(-1).body.selectedWorktreePath, '/repo-wt');
  await client.syncBranch({ worktreePath: '/repo-a', strategy: 'rebase', autoStash: false });
  assert.deepEqual(calls.at(-1).body, { worktreePath: '/repo-a', strategy: 'rebase', autoStash: false });
  await client.pullBranch({ worktreePath: '/repo-a', strategy: 'merge', autoStash: true });
  assert.deepEqual(calls.at(-1).body, { worktreePath: '/repo-a', strategy: 'merge', autoStash: true });
  await client.savePreferences({
    activeTab: 'graph',
    reposCollapsed: true,
    worktreesCollapsed: true,
    graphBranchesOpen: true,
    defaultUpdateStrategy: 'rebase',
    autoStashOnUpdate: false,
    autoFetchIntervalSec: 300,
  });
  assert.deepEqual(calls.at(-1).body, {
    activeTab: 'graph',
    reposCollapsed: true,
    worktreesCollapsed: true,
    graphBranchesOpen: true,
    defaultUpdateStrategy: 'rebase',
    autoStashOnUpdate: false,
    autoFetchIntervalSec: 300,
  });

  await client.batchCheckoutRepos({ branch: 'V1', worktreePaths: ['/repo-a', '/repo-b'] });
  assert.equal(calls.at(-1).url, '/api/repos/batch-checkout');
  assert.deepEqual(calls.at(-1).body, { branch: 'V1', worktreePaths: ['/repo-a', '/repo-b'] });

  await client.batchUpdateRepos({ strategy: 'rebase', autoStash: false, worktreePaths: ['/repo-a'] });
  assert.equal(calls.at(-1).url, '/api/repos/batch-update');
  assert.deepEqual(calls.at(-1).body, { strategy: 'rebase', autoStash: false, worktreePaths: ['/repo-a'] });
});

test('graph-layout: 26px swimlane height keeps midpoint 13 and continuous geometry across all shapes', () => {
  assert.equal(SWIMLANE_HEIGHT, 26);
  assert.equal(SWIMLANE_WIDTH, 11);

  const mainRef = { type: 'head', name: 'main', fullRef: 'refs/heads/main' };
  const originRef = { type: 'remote', name: 'origin/main', fullRef: 'refs/remotes/origin/main' };
  const commits = [
    { sha: 'm1', parents: ['h', 'side'], refs: [mainRef] },
    { sha: 'h', parents: ['b'] },
    { sha: 'side', parents: ['b'] },
    { sha: 'u', parents: ['b'], refs: [originRef] },
    { sha: 'b', parents: ['r'] },
    { sha: 'r', parents: [] },
  ];
  const viewModels = toHistoryItemViewModels(commits, {
    headSha: 'm1',
    currentRefId: mainRef.fullRef,
    remoteRefId: originRef.fullRef,
    colorMap: buildRefColorMap({
      currentRefId: mainRef.fullRef,
      remoteRefId: originRef.fullRef,
      scope: 'auto',
      commits,
    }),
    mergeBase: 'b',
  });

  // Check incoming/outgoing virtual rows are present and every row centers circles at y = 13
  assert.ok(viewModels.some((vm) => vm.commit.sha === OUTGOING_CHANGES_ID));
  assert.ok(viewModels.some((vm) => vm.commit.sha === INCOMING_CHANGES_ID));

  const graphs = viewModels.map((vm) => computeHistoryItemGraph(vm));
  for (let i = 0; i < viewModels.length; i += 1) {
    const circles = graphs[i].shapes.filter((s) => s.type === 'circle');
    for (const circle of circles) {
      assert.equal(circle.cy, 13, `Circle cy on row ${viewModels[i].commit.sha} must equal midpoint 13`);
    }
    const sockets = collectBoundarySockets(graphs[i].shapes);
    const expectedBottom = new Map(viewModels[i].outputSwimlanes.map((lane, idx) => [SWIMLANE_WIDTH * (idx + 1), lane.color]));
    assert.deepEqual(sockets.bottom, expectedBottom, `Bottom sockets mismatch on ${viewModels[i].commit.sha}`);
    if (i + 1 < viewModels.length) {
      const nextSockets = collectBoundarySockets(graphs[i + 1].shapes);
      assert.deepEqual(nextSockets.top, sockets.bottom, `Discontinuity between ${viewModels[i].commit.sha} and ${viewModels[i + 1].commit.sha}`);
    }
  }

  // Merge row curve reaches y = 26 via horizontal midY = 13
  const mergeVm = viewModels.find((vm) => vm.commit.sha === 'm1');
  const mergeGraph = computeHistoryItemGraph(mergeVm);
  assert.ok(
    mergeGraph.shapes.some((s) => s.type === 'path' && s.d.includes('M 11 13') && s.d.includes('V 26')),
    'Merge arc must start at midpoint y=13 and end cleanly at y=26',
  );

  // Expanded file placeholder spans full 26px height
  const placeholder = computeCommitFilesPlaceholder(mergeVm);
  assert.ok(placeholder.shapes.every((s) => s.d.endsWith('V 26')));
});

test('header-view: describeHeaderState handles repo modes, role badges, sync chips, update disabling, publish, and fetch label', () => {
  const t = createTranslator('zh-CN');
  const nowMs = 1_800_000_000_000;
  const twoMinAgoMs = nowMs - 120_000;
  const baseRepo = {
    id: 'repo-a',
    name: 'my-app',
    worktreePath: '/repo/main',
    conversationWorktreePath: '/repo/main',
    isMainWorktree: true,
    isBare: false,
    isDetached: false,
    isUnborn: false,
    branch: 'main',
    headOid: '0123456789abcdef',
    upstream: 'origin/main',
    remotes: ['origin'],
    ahead: 2,
    behind: 3,
    inProgressOp: null,
    lastFetchedAt: twoMinAgoMs,
  };

  // Single repo, main + conversation worktree
  const single = describeHeaderState({
    repositories: [baseRepo],
    activeRepo: baseRepo,
    selectedWorktreePath: null,
    preferences: { defaultUpdateStrategy: 'rebase', autoStashOnUpdate: false, autoFetchIntervalSec: 300, locale: 'zh-CN' },
    isFetching: false,
    isSyncing: false,
    pendingOp: null,
    nowMs,
    t,
  });
  assert.equal(single.repoMode, 'single');
  assert.equal(single.showReturnToConversation, false);
  assert.equal(single.roleBadge, null);
  assert.equal(single.behindChip.count, 3);
  assert.equal(single.behindChip.disabled, false);
  assert.equal(single.aheadChip.count, 2);
  assert.equal(single.aheadChip.disabled, false);
  assert.equal(single.updateButton.disabled, false);
  assert.equal(single.updateButton.strategy, 'rebase');
  assert.equal(single.updateButton.autoStash, false);
  assert.equal(single.lastFetchedLabel, '2 分钟前');
  assert.equal(single.showPublish, false);
  assert.equal(single.autoFetchIntervalSec, 300);

  // Multi repo + inspecting another worktree + Unix seconds timestamp
  const inspecting = describeHeaderState({
    repositories: [baseRepo, { id: 'repo-b', name: 'other' }],
    activeRepo: { ...baseRepo, worktreePath: '/repo/wt-feat', isMainWorktree: false, lastFetchedAt: Math.floor(twoMinAgoMs / 1000) },
    selectedWorktreePath: '/repo/wt-feat',
    preferences: {},
    isFetching: true,
    isSyncing: false,
    pendingOp: null,
    nowMs,
    t,
  });
  assert.equal(inspecting.repoMode, 'multi');
  assert.equal(inspecting.roleBadge.kind, 'inspecting');
  assert.equal(inspecting.showReturnToConversation, true);
  assert.equal(inspecting.isFetching, true);
  assert.equal(inspecting.lastFetchedLabel, '2 分钟前');
  assert.equal(inspecting.updateButton.strategy, 'merge');
  assert.equal(inspecting.updateButton.autoStash, true);

  // Non-main conversation worktree (not inspecting)
  const convWt = describeHeaderState({
    repositories: [baseRepo],
    activeRepo: { ...baseRepo, worktreePath: '/repo/wt-chat', conversationWorktreePath: '/repo/wt-chat', isMainWorktree: false, lastFetchedAt: null },
    selectedWorktreePath: null,
    preferences: {},
    nowMs,
    t,
  });
  assert.equal(convWt.roleBadge, null);
  assert.equal(convWt.showReturnToConversation, false);
  assert.equal(convWt.lastFetchedLabel, t('header.lastFetchedNever'));

  // No upstream with remotes -> showPublish: true, update disabled
  const noUpstream = describeHeaderState({
    repositories: [baseRepo],
    activeRepo: { ...baseRepo, upstream: null, ahead: 0, behind: 0 },
    preferences: {},
    nowMs,
    t,
  });
  assert.equal(noUpstream.showPublish, true);
  assert.equal(noUpstream.publishDisabled, false);
  assert.equal(noUpstream.updateButton.disabled, true);
  assert.equal(noUpstream.behindChip, null);
  assert.equal(noUpstream.aheadChip, null);

  // Conflict disables update, chips, and publish
  const conflicted = describeHeaderState({
    repositories: [baseRepo],
    activeRepo: { ...baseRepo, inProgressOp: { type: 'merge' } },
    changes: { conflicted: [{ path: 'a.txt' }] },
    preferences: {},
    nowMs,
    t,
  });
  assert.equal(conflicted.updateButton.disabled, true);
  assert.equal(conflicted.updateButton.title, t('header.updateDisabledConflict'));
  assert.equal(conflicted.behindChip.disabled, true);
  assert.equal(conflicted.aheadChip.disabled, true);

  // Detached and unborn
  const detached = describeHeaderState({
    repositories: [baseRepo],
    activeRepo: { ...baseRepo, isDetached: true, branch: null },
    preferences: {},
    nowMs,
    t,
  });
  assert.equal(detached.branchLabel, '01234567');
  assert.equal(detached.branchIsDetached, true);
  assert.equal(detached.updateButton.disabled, true);
  assert.equal(detached.updateButton.title, t('header.updateDisabledDetached'));

  const unborn = describeHeaderState({
    repositories: [baseRepo],
    activeRepo: { ...baseRepo, isUnborn: true, upstream: null },
    preferences: {},
    nowMs,
    t,
  });
  assert.equal(unborn.updateButton.disabled, true);
  assert.equal(unborn.updateButton.title, t('header.updateDisabledUnborn'));
  assert.equal(unborn.showPublish, false);

  // None
  const none = describeHeaderState({ repositories: [], activeRepo: null, preferences: {}, nowMs, t });
  assert.equal(none.repoMode, 'none');
  assert.equal(none.roleBadge, null);
  assert.equal(none.updateButton.disabled, true);
});

test('conflict-banner: describeConflictBanner covers merge, cherry-pick, rebase, stash-pop, stash-only, and clean states', () => {
  const t = createTranslator('zh-CN');

  const mergeConflict = describeConflictBanner({
    conflictedCount: 2,
    inProgressOp: { type: 'merge' },
    hasAutoStash: true,
    t,
  });
  assert.equal(mergeConflict.visible, true);
  assert.equal(mergeConflict.variant, 'conflict');
  assert.equal(mergeConflict.showAiResolve, true);
  assert.equal(mergeConflict.showContinue, true);
  assert.equal(mergeConflict.continueEnabled, false);
  assert.equal(mergeConflict.showAbort, true);
  assert.equal(mergeConflict.showDismiss, false);
  assert.ok(mergeConflict.message.includes('2'));
  assert.ok(mergeConflict.subMessage.includes('Stash'));

  for (const opType of ['merge', 'cherry-pick', 'rebase']) {
    const resolved = describeConflictBanner({
      conflictedCount: 0,
      inProgressOp: { type: opType },
      hasAutoStash: false,
      t,
    });
    assert.equal(resolved.visible, true);
    assert.equal(resolved.variant, 'resolved');
    assert.equal(resolved.showAiResolve, false);
    assert.equal(resolved.showContinue, true);
    assert.equal(resolved.continueEnabled, true);
    assert.equal(resolved.showAbort, true);
    assert.equal(resolved.showDismiss, false);
  }

  const stashPopConflict = describeConflictBanner({
    conflictedCount: 1,
    inProgressOp: { type: 'stash-pop' },
    hasAutoStash: true,
    t,
  });
  assert.equal(stashPopConflict.visible, true);
  assert.equal(stashPopConflict.variant, 'conflict');
  assert.equal(stashPopConflict.showAiResolve, true);
  assert.equal(stashPopConflict.showContinue, false);
  assert.equal(stashPopConflict.continueEnabled, false);
  assert.equal(stashPopConflict.showAbort, false);
  assert.equal(stashPopConflict.showDismiss, false);

  const stashPopResolved = describeConflictBanner({
    conflictedCount: 0,
    inProgressOp: { type: 'stash-pop' },
    hasAutoStash: true,
    t,
  });
  assert.equal(stashPopResolved.visible, true);
  assert.equal(stashPopResolved.variant, 'stash');
  assert.equal(stashPopResolved.showAiResolve, false);
  assert.equal(stashPopResolved.showContinue, false);
  assert.equal(stashPopResolved.showAbort, false);
  assert.equal(stashPopResolved.showDismiss, true);

  const stashPopResolvedNoStash = describeConflictBanner({
    conflictedCount: 0,
    inProgressOp: { type: 'stash-pop' },
    hasAutoStash: false,
    t,
  });
  assert.equal(stashPopResolvedNoStash.visible, true);
  assert.equal(stashPopResolvedNoStash.variant, 'stash');
  assert.equal(stashPopResolvedNoStash.message, t('conflict.stashPopResolved'));
  assert.equal(stashPopResolvedNoStash.message.includes('继续'), false);
  assert.equal(stashPopResolvedNoStash.showContinue, false);
  assert.equal(stashPopResolvedNoStash.showDismiss, true);

  const stashOnly = describeConflictBanner({
    conflictedCount: 0,
    inProgressOp: null,
    hasAutoStash: true,
    t,
  });
  assert.equal(stashOnly.visible, true);
  assert.equal(stashOnly.variant, 'stash');
  assert.equal(stashOnly.showAiResolve, false);
  assert.equal(stashOnly.showContinue, false);
  assert.equal(stashOnly.showAbort, false);
  assert.equal(stashOnly.showDismiss, true);

  const clean = describeConflictBanner({
    conflictedCount: 0,
    inProgressOp: null,
    hasAutoStash: false,
    t,
  });
  assert.equal(clean.visible, false);
  assert.equal(clean.showAiResolve, false);
  assert.equal(clean.showContinue, false);
  assert.equal(clean.showAbort, false);
  assert.equal(clean.showDismiss, false);
});

test('worktrees-view: describeWorktreeSummaryBar and describeWorktreeRow handle all 8 statuses and dirty unmerged supplement', () => {
  const t = createTranslator('zh-CN');

  const mainWt = {
    path: '/repo/main', name: 'main', branch: 'main', headOid: '11111111aaaa',
    isMain: true, isConversation: true, isSelected: true, isLocked: false, prunable: false,
    dirtyCount: 0, conflictedCount: 0, inProgressOp: null,
    upstream: 'origin/main', ahead: 0, behind: 0, unmergedCommits: 0, isMergedIntoBase: true,
    status: 'main', canRemove: false,
  };
  assert.equal(describeWorktreeSummaryBar([mainWt], t).visible, false);
  assert.equal(describeWorktreeSummaryBar([], t).visible, false);

  const dirtyUnmergedWt = {
    path: '/repo/wt-auth', name: 'wt-auth', branch: 'feat/auth', headOid: '22222222bbbb',
    isMain: false, isConversation: false, isSelected: false, isLocked: false, prunable: false,
    dirtyCount: 2, conflictedCount: 0, inProgressOp: null,
    upstream: 'origin/feat/auth', ahead: 1, behind: 2, unmergedCommits: 3, isMergedIntoBase: false,
    status: 'active_dirty', canRemove: false,
  };
  const cleanableWt = {
    path: '/repo/wt-gap', name: 'wt-gap', branch: 'fix/gap', headOid: '33333333cccc',
    isMain: false, isConversation: false, isSelected: false, isLocked: false, prunable: false,
    dirtyCount: 0, conflictedCount: 0, inProgressOp: null,
    upstream: 'origin/fix/gap', ahead: 0, behind: 0, unmergedCommits: 0, isMergedIntoBase: true,
    status: 'safe_to_clean', canRemove: true,
  };
  const prunableWt = {
    path: '/repo/wt-gone', name: 'wt-gone', branch: 'chore/old', headOid: '44444444dddd',
    isMain: false, isConversation: false, isSelected: false, isLocked: false, prunable: true,
    dirtyCount: 0, conflictedCount: 0, inProgressOp: null,
    upstream: null, ahead: 0, behind: 0, unmergedCommits: null, isMergedIntoBase: null,
    status: 'prunable', canRemove: false,
  };

  const summary = describeWorktreeSummaryBar([mainWt, dirtyUnmergedWt, cleanableWt, prunableWt], t);
  assert.equal(summary.visible, true);
  assert.equal(summary.total, 4);
  assert.equal(summary.unmergedCount, 1);
  assert.equal(summary.cleanableCount, 1);
  assert.equal(summary.prunableCount, 1);
  assert.ok(summary.summaryText.includes('Worktrees (4)'));
  assert.ok(summary.summaryText.includes('1 待合并'));
  assert.ok(summary.summaryText.includes('1 可清理'));
  assert.ok(summary.summaryText.includes('1 已失效'));

  // active_dirty with unmergedCommits: 3 shows primary active_dirty pill AND +3 supplement + merge button
  const dirtyRow = describeWorktreeRow(dirtyUnmergedWt, t);
  assert.equal(dirtyRow.statusPill.status, 'active_dirty');
  assert.equal(dirtyRow.unmergedSupplement, '+3 待合并');
  assert.equal(dirtyRow.showMergeBtn, true);
  assert.equal(dirtyRow.showCleanBtn, false);
  assert.equal(dirtyRow.upstreamLabel, '↓2 ↑1');
  assert.equal(dirtyRow.disabledRemoveReason, t('worktrees.cannotRemoveDirty'));

  // Selected or detached worktree hides merge button
  assert.equal(describeWorktreeRow({ ...dirtyUnmergedWt, isSelected: true }, t).showMergeBtn, false);
  const detachedRow = describeWorktreeRow({ ...dirtyUnmergedWt, branch: null, isDetached: true }, t);
  assert.equal(detachedRow.showMergeBtn, false);
  assert.equal(detachedRow.displayName, '22222222');

  // safe_to_clean
  const cleanRow = describeWorktreeRow(cleanableWt, t);
  assert.equal(cleanRow.statusPill.status, 'safe_to_clean');
  assert.equal(cleanRow.showCleanBtn, true);
  assert.equal(cleanRow.disabledRemoveReason, null);
  assert.equal(cleanRow.unmergedSupplement, null);

  // Check remaining statuses & disabledRemoveReason
  assert.equal(describeWorktreeRow(mainWt, t).disabledRemoveReason, t('worktrees.cannotRemoveMain'));
  assert.equal(describeWorktreeRow(prunableWt, t).statusPill.status, 'prunable');
  assert.equal(describeWorktreeRow(prunableWt, t).disabledRemoveReason, t('worktrees.cannotRemovePrunable'));
  assert.equal(describeWorktreeRow({ ...cleanableWt, canRemove: false, status: 'conflicted', conflictedCount: 1 }, t).statusPill.status, 'conflicted');
  assert.equal(describeWorktreeRow({ ...cleanableWt, canRemove: false, status: 'unmerged', unmergedCommits: 2, isMergedIntoBase: false }, t).statusPill.status, 'unmerged');
  assert.equal(describeWorktreeRow({ ...cleanableWt, canRemove: false, status: 'unmerged', unmergedCommits: 2, isMergedIntoBase: false }, t).unmergedSupplement, null);
  assert.equal(describeWorktreeRow({ ...cleanableWt, canRemove: false, status: 'unpushed', ahead: 4 }, t).statusPill.status, 'unpushed');
  assert.equal(describeWorktreeRow({ ...cleanableWt, canRemove: false, status: 'unpushed', ahead: 4 }, t).disabledRemoveReason, t('worktrees.cannotRemoveUnpushed'));
  assert.equal(describeWorktreeRow({ ...cleanableWt, canRemove: false, status: 'clean_active', isConversation: true }, t).disabledRemoveReason, t('worktrees.cannotRemoveConversation'));
  assert.equal(describeWorktreeRow({ ...cleanableWt, canRemove: false, status: 'clean_active', isLocked: true }, t).disabledRemoveReason, t('worktrees.cannotRemoveLocked'));
  assert.equal(describeWorktreeRow({ ...cleanableWt, canRemove: false, status: 'clean_active', unmergedCommits: null, isMergedIntoBase: null }, t).disabledRemoveReason, t('worktrees.cannotRemoveNoBase'));
});

test('branches-view: filterBranches and resolveRemoteCheckoutAction cover slash branches and all 4 action kinds', () => {
  const data = {
    local: [
      { name: 'main', upstream: 'origin/main', isCurrent: true, checkedOutWorktreePath: '/repo/main' },
      { name: 'V1', upstream: 'origin/V1', isCurrent: false, checkedOutWorktreePath: null },
      { name: 'feat/occupied', upstream: 'origin/feat/occupied', isCurrent: false, checkedOutWorktreePath: '/repo/wt-occ' },
      { name: 'release/2.0', upstream: 'other/release/2.0', isCurrent: false, checkedOutWorktreePath: null },
    ],
    remote: [
      { name: 'origin/feature/v1-auth', remote: 'origin', shortName: 'feature/v1-auth' },
      { name: 'origin/V1', remote: 'origin', shortName: 'V1' },
      { name: 'origin/feat/occupied', remote: 'origin', shortName: 'feat/occupied' },
      { name: 'upstream/release/2.0', remote: 'upstream', shortName: 'release/2.0' },
    ],
  };

  // Case-insensitive filtering
  const empty = filterBranches(data, '   ');
  assert.equal(empty.matchedCount, 8);
  assert.equal(empty.totalLocal, 4);
  assert.equal(empty.totalRemote, 4);

  const filtered = filterBranches(data, 'v1');
  assert.deepEqual(filtered.local.map((b) => b.name), ['V1']);
  assert.deepEqual(filtered.remote.map((b) => b.name), ['origin/feature/v1-auth', 'origin/V1']);
  assert.equal(filtered.totalLocal, 4);
  assert.equal(filtered.totalRemote, 4);
  assert.equal(filtered.matchedCount, 3);

  const none = filterBranches(data, 'nope-xyz');
  assert.equal(none.matchedCount, 0);
  assert.equal(none.totalLocal, 4);
  assert.equal(none.totalRemote, 4);

  // Review Focus #1: slash branches preserve full suffix after <remote>/
  assert.deepEqual(
    resolveRemoteCheckoutAction(data.remote[0], data.local),
    { kind: 'create_tracking', localName: 'feature/v1-auth', remoteRef: 'origin/feature/v1-auth' },
  );
  // Fallback when shortName omitted
  assert.deepEqual(
    resolveRemoteCheckoutAction({ name: 'upstream/release/2.0', remote: 'upstream' }, []),
    { kind: 'create_tracking', localName: 'release/2.0', remoteRef: 'upstream/release/2.0' },
  );
  // Existing local branch tracking same remote and not occupied
  assert.deepEqual(
    resolveRemoteCheckoutAction(data.remote[1], data.local),
    { kind: 'switch_existing', localName: 'V1', remoteRef: 'origin/V1' },
  );
  // Existing local branch occupied by another worktree
  assert.deepEqual(
    resolveRemoteCheckoutAction(data.remote[2], data.local),
    { kind: 'view_worktree', localName: 'feat/occupied', remoteRef: 'origin/feat/occupied', worktreePath: '/repo/wt-occ' },
  );
  // Existing local branch tracking a different remote / untracked
  assert.deepEqual(
    resolveRemoteCheckoutAction(data.remote[3], data.local),
    { kind: 'prompt_name', localName: 'release/2.0', remoteRef: 'upstream/release/2.0' },
  );
  assert.deepEqual(
    resolveRemoteCheckoutAction({ name: 'origin/V1', remote: 'origin', shortName: 'V1' }, [{ name: 'V1', upstream: null, isCurrent: false, checkedOutWorktreePath: null }]),
    { kind: 'prompt_name', localName: 'V1', remoteRef: 'origin/V1' },
  );
});

test('app: createPeriodicAutoFetchController handles 180s interval, 0 stop, hidden pause/resume, and busy skip/reschedule', async () => {
  let now = 0;
  let nextId = 1;
  const timers = new Map();
  const setTimeoutFn = (fn, ms) => {
    const id = nextId++;
    timers.set(id, { at: now + ms, fn, ms });
    return id;
  };
  const clearTimeoutFn = (id) => {
    timers.delete(id);
  };
  const advance = (ms) => {
    now += ms;
    while (true) {
      let dueId = null;
      let dueAt = Infinity;
      for (const [id, item] of timers.entries()) {
        if (item.at <= now && item.at < dueAt) {
          dueId = id;
          dueAt = item.at;
        }
      }
      if (dueId === null) break;
      const task = timers.get(dueId);
      timers.delete(dueId);
      task.fn();
    }
  };

  let intervalSec = 180;
  let visible = true;
  let busy = false;
  let fetchCalls = 0;

  const ctrl = createPeriodicAutoFetchController({
    getIntervalSec: () => intervalSec,
    isVisible: () => visible,
    isBusy: () => busy,
    triggerFetch: () => {
      fetchCalls += 1;
      return Promise.resolve();
    },
    setTimeoutFn,
    clearTimeoutFn,
  });

  // 180s periodic firing & no double scheduling
  ctrl.schedule();
  ctrl.schedule();
  assert.equal(timers.size, 1);
  advance(179_999);
  assert.equal(fetchCalls, 0);
  advance(1);
  assert.equal(fetchCalls, 1);
  assert.equal(timers.size, 1, 'Must reschedule next interval after firing');

  // Busy skips current tick and reschedules
  busy = true;
  advance(180_000);
  assert.equal(fetchCalls, 1, 'Must skip fetch while busy');
  assert.equal(timers.size, 1, 'Must reschedule after busy skip');
  busy = false;
  advance(180_000);
  assert.equal(fetchCalls, 2);

  // Hidden pauses, visible resumes via reschedule
  visible = false;
  ctrl.stop();
  assert.equal(timers.size, 0);
  ctrl.schedule();
  assert.equal(timers.size, 0, 'Must not schedule while hidden');
  advance(360_000);
  assert.equal(fetchCalls, 2);
  visible = true;
  ctrl.reschedule();
  assert.equal(timers.size, 1);
  advance(180_000);
  assert.equal(fetchCalls, 3);

  // Interval 0 stops immediately
  intervalSec = 0;
  ctrl.reschedule();
  assert.equal(timers.size, 0, 'Interval 0 must clear pending timer');
  advance(600_000);
  assert.equal(fetchCalls, 3);

  // Changing back to 60s resumes
  intervalSec = 60;
  ctrl.reschedule();
  advance(60_000);
  assert.equal(fetchCalls, 4);
  ctrl.stop();
  assert.equal(timers.size, 0);
});

test('public-bundle: registers V2 modules, excludes retired modules, and compiles cleanly', () => {
  for (const mod of [
    'modules/icons.js',
    'modules/ignore-popover.js',
    'modules/file-icons.js',
    'modules/header-view.js',
    'modules/repos-dock.js',
    'modules/conflict-banner.js',
    'modules/worktrees-view.js',
    'modules/branches-view.js',
    'modules/branch-picker.js',
    'modules/changes-view.js',
    'modules/graph-view.js',
    'modules/progress-bar.js',
    'modules/toast.js',
    'app.js',
  ]) {
    assert.ok(PANEL_APP_MODULES.includes(mod), `Missing ${mod} in PANEL_APP_MODULES`);
  }
  for (const retired of [
    'modules/repos-view.js',
    'modules/codicons.js',
    'modules/file-icon-map.js',
  ]) {
    assert.ok(!PANEL_APP_MODULES.includes(retired), `Retired module ${retired} must not be in PANEL_APP_MODULES`);
  }
  const publicDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../sidecars/panel/public');
  const bundle = buildPanelAppBundle(publicDir);
  assert.doesNotThrow(() => new vm.Script(bundle, { filename: 'v2-app.classic.js' }));
});

test('header-view: describeHeaderState normalizes all 6 Powertools statuses, malformed fallback, and checking flag', () => {
  const tZh = createTranslator('zh-CN');
  const tEn = createTranslator('en');
  const baseRepo = {
    id: 'repo-1',
    name: 'demo',
    worktreePath: '/tmp/demo',
    conversationWorktreePath: '/tmp/demo',
    isMainWorktree: true,
    branch: 'main',
    remotes: ['origin'],
  };

  const expectedCases = [
    ['active', 'success', 'success', 'v2.20.23', tZh('powertools.settingsTitleActive')],
    ['feature_disabled', 'info', 'info', 'v2.20.23', tZh('powertools.settingsTitleAvailable')],
    ['plugin_disabled', 'warning', null, 'v2.20.23', tZh('header.settings')],
    ['unsupported_version', 'warning', null, 'v2.19.0', tZh('header.settings')],
    ['not_installed', 'neutral', null, '', tZh('header.settings')],
    ['unavailable', 'warning', null, '', tZh('header.settings')],
  ];

  for (const [status, tone, badgeTone, expectedVer, expectedTitle] of expectedCases) {
    const version = expectedVer ? expectedVer.slice(1) : null;
    const desc = describeHeaderState({
      repositories: [baseRepo],
      activeRepo: baseRepo,
      powertools: { status, version },
      t: tZh,
    });
    assert.equal(desc.powertoolsCard.status, status);
    assert.equal(desc.powertoolsCard.tone, tone);
    assert.equal(desc.powertoolsCard.settingsBadgeTone, badgeTone);
    assert.equal(desc.powertoolsCard.versionLabel, expectedVer);
    assert.equal(desc.powertoolsCard.settingsTitle, expectedTitle);
    assert.equal(desc.powertoolsCard.statusLabel, tZh(`powertools.status.${status}`));
    assert.equal(desc.powertoolsCard.hintText, tZh(`powertools.hint.${status}`));
    assert.equal(desc.powertoolsCard.checking, false);
  }

  // Missing/malformed input degrades cleanly to not_installed without throwing
  const malformedDesc = describeHeaderState({
    repositories: [],
    activeRepo: null,
    powertools: { status: 'bogus_state', version: '  v2.20.23  ' },
    powertoolsChecking: true,
    t: tEn,
  });
  assert.equal(malformedDesc.powertoolsCard.status, 'not_installed');
  assert.equal(malformedDesc.powertoolsCard.tone, 'neutral');
  assert.equal(malformedDesc.powertoolsCard.versionLabel, 'v2.20.23');
  assert.equal(malformedDesc.powertoolsCard.settingsBadgeTone, null);
  assert.equal(malformedDesc.powertoolsCard.checking, true);
  assert.equal(malformedDesc.powertoolsCard.statusLabel, tEn('powertools.status.not_installed'));

  const nullDesc = describeHeaderState({
    repositories: [baseRepo],
    activeRepo: baseRepo,
    powertools: null,
    t: tEn,
  });
  assert.equal(nullDesc.powertoolsCard.status, 'not_installed');
  assert.equal(nullDesc.powertoolsCard.versionLabel, '');
});

test('repos-dock: describeReposDock hides on single-repo and limits sync counts to active repo only', () => {
  const tZh = createTranslator('zh-CN');
  const repoA = {
    id: 'repo-a',
    name: 'alpha',
    worktreePath: '/ws/alpha',
    isBare: false,
    branch: 'main',
    upstream: 'origin/main',
    ahead: 2,
    behind: 3,
  };
  const repoB = {
    id: 'repo-b',
    name: 'beta',
    worktreePath: '/ws/beta',
    isBare: false,
    branch: 'dev',
    upstream: 'origin/dev',
    ahead: 9,
    behind: 7,
  };
  const repoBare = {
    id: 'repo-bare',
    name: 'bare.git',
    worktreePath: null,
    isBare: true,
    branch: null,
  };

  assert.equal(describeReposDock({ repositories: [], activeRepo: null, t: tZh }).visible, false);
  assert.equal(describeReposDock({ repositories: [repoA], activeRepo: repoA, t: tZh }).visible, false);

  const multi = describeReposDock({
    repositories: [repoA, repoB, repoBare],
    activeRepo: repoA,
    selectedRepoId: 'repo-a',
    collapsed: false,
    pendingOp: null,
    t: tZh,
  });
  assert.equal(multi.visible, true);
  assert.equal(multi.count, 3);
  assert.equal(multi.titleText, tZh('repos.summary', { count: 3 }));
  assert.equal(multi.batchDisabled, false);
  assert.equal(multi.rows[0].behindCount, 3);
  assert.equal(multi.rows[0].aheadCount, 2);
  assert.equal(multi.rows[0].canSelectBranch, true);
  assert.ok(multi.rows[0].branchSelectTitle.includes('main'), 'active repo branchSelectTitle should include full branch name');
  // Non-active repo must NOT show stale sync counts
  assert.equal(multi.rows[1].behindCount, 0);
  assert.equal(multi.rows[1].aheadCount, 0);
  assert.equal(multi.rows[1].branchLabel, 'dev');
  assert.equal(multi.rows[1].canSelectBranch, true);
  assert.ok(multi.rows[1].branchSelectTitle.includes('dev'), 'non-active repo branchSelectTitle should include full branch name');
  // Bare repo disables inline branch selector
  assert.equal(multi.rows[2].isBare, true);
  assert.equal(multi.rows[2].canSelectBranch, false);
});

test('branch-picker: describeBranchPickerItems and aggregateBatchBranchOptions deduplicate and sort', () => {
  const filtered = describeBranchPickerItems({
    local: [{ name: 'main' }, { name: 'feat/auth' }],
    remote: [{ name: 'origin/main', shortName: 'main' }, { name: 'origin/V1', shortName: 'V1' }],
  }, '  v1 ');
  assert.equal(filtered.hasQuery, true);
  assert.deepEqual(filtered.local, []);
  assert.deepEqual(filtered.remote.map((r) => r.name), ['origin/V1']);

  const emptyQ = describeBranchPickerItems({
    local: [{ name: 'main' }],
    remote: [{ name: 'origin/V1', shortName: 'V1' }],
  }, '');
  assert.equal(emptyQ.hasQuery, false);
  assert.equal(emptyQ.matchedCount, 2);

  const aggregated = aggregateBatchBranchOptions([
    {
      repoId: 'r1',
      branches: {
        local: [{ name: 'main' }, { name: 'V1' }],
        remote: [{ name: 'origin/V1', shortName: 'V1' }, { name: 'origin/alpha', shortName: 'alpha' }],
      },
    },
    {
      repoId: 'r2',
      branches: {
        local: [{ name: 'main' }, { name: 'beta' }],
        remote: [{ name: 'origin/V1', shortName: 'V1' }, { name: 'origin/main', shortName: 'main' }],
      },
    },
    {
      repoId: 'r3',
      branches: null,
    },
  ]);
  assert.deepEqual(aggregated, [
    { name: 'main', hitCount: 2, totalRepos: 3 },
    { name: 'V1', hitCount: 2, totalRepos: 3 },
    { name: 'alpha', hitCount: 1, totalRepos: 3 },
    { name: 'beta', hitCount: 1, totalRepos: 3 },
  ]);
});

test('graph-view: resolveRefsForBadge maps single and collapsed badges back to commit.refs', () => {
  const commitRefs = [
    { type: 'head', name: 'main', fullRef: 'refs/heads/main' },
    { type: 'branch', name: 'feat/ui', fullRef: 'refs/heads/feat/ui' },
    { type: 'remote', name: 'origin/main', fullRef: 'refs/remotes/origin/main' },
    { type: 'tag', name: 'v1.0.0', fullRef: 'refs/tags/v1.0.0' },
  ];
  const vmRefs = [
    { id: 'refs/heads/main', name: 'main', icon: 'target', color: '#3794ff' },
    { id: 'refs/heads/feat/ui', name: 'feat/ui', icon: 'target', color: '#3794ff' },
    { id: 'refs/remotes/origin/main', name: 'origin/main', icon: 'cloud', color: '#89d185' },
    { id: 'refs/tags/v1.0.0', name: 'v1.0.0', icon: 'tag', color: '#cca700' },
  ];

  // Exact single match
  assert.deepEqual(
    resolveRefsForBadge({ color: '#3794ff', icon: 'target', count: 1, name: 'feat/ui' }, commitRefs, vmRefs),
    [{ type: 'branch', name: 'feat/ui', fullRef: 'refs/heads/feat/ui' }],
  );

  // Collapsed group match by color+icon
  assert.deepEqual(
    resolveRefsForBadge({ color: '#3794ff', icon: 'target', count: 2, name: null }, commitRefs, vmRefs),
    [
      { type: 'head', name: 'main', fullRef: 'refs/heads/main' },
      { type: 'branch', name: 'feat/ui', fullRef: 'refs/heads/feat/ui' },
    ],
  );

  // Unmatched badge returns []
  assert.deepEqual(
    resolveRefsForBadge({ color: '#ff0000', icon: 'tag', count: 1, name: 'missing' }, commitRefs, vmRefs),
    [],
  );
  assert.deepEqual(resolveRefsForBadge(null, commitRefs, vmRefs), []);
});

test('V2.2: buildIgnorePatternOptions, describeReposDock overview/onlyDirty/aggregate, describeComposerContext, and ban/filter icons', () => {
  const tZh = createTranslator('zh-CN');

  // 1) ban & filter icons exist and render without innerHTML
  const mockDoc = createMockDocument();
  assert.ok(ICON_SVG_SPECS.ban);
  assert.ok(ICON_SVG_SPECS.filter);
  const banSvg = createIcon(mockDoc, 'ban');
  const filterSvg = createIcon(mockDoc, 'filter');
  assert.equal(banSvg.attributes.get('data-icon'), 'ban');
  assert.equal(filterSvg.attributes.get('data-icon'), 'filter');

  // 2) buildIgnorePatternOptions handles nested file, dotfile, dir, and root file
  assert.deepEqual(
    buildIgnorePatternOptions('logs/debug.log', tZh).map((item) => item.pattern),
    ['logs/debug.log', '*.log', 'logs/'],
  );
  assert.deepEqual(
    buildIgnorePatternOptions('.env', tZh).map((item) => item.pattern),
    ['.env'],
  );
  assert.deepEqual(
    buildIgnorePatternOptions('dist/', tZh).map((item) => item.pattern),
    ['dist/'],
  );
  assert.deepEqual(
    buildIgnorePatternOptions('src\\tmp\\cache.json', tZh).map((item) => item.pattern),
    ['src/tmp/cache.json', '*.json', 'src/tmp/'],
  );

  // 3) describeReposDock aggregates health map, supports onlyDirty, and keeps active repo live
  const repoA = { id: 'repo-a', name: 'alpha', worktreePath: '/ws/a', isBare: false, branch: 'main', upstream: 'origin/main', ahead: 2, behind: 0 };
  const repoB = { id: 'repo-b', name: 'beta', worktreePath: '/ws/b', isBare: false, branch: 'dev' };
  const repoC = { id: 'repo-c', name: 'gamma', worktreePath: '/ws/c', isBare: false, branch: 'main' };
  const changesA = { conflicted: [], staged: [{ path: 'a.js' }], unstaged: [{ path: 'a.js' }, { path: 'b.js', untracked: true }] };
  const healthMap = new Map([
    ['repo-b', { id: 'repo-b', upstream: 'origin/dev', ahead: 0, behind: 1, conflictedCount: 1, dirtyCount: 3, previewFiles: [{ path: 'c.js', group: 'conflicted', status: '!' }], previewTruncated: false }],
    ['repo-c', { id: 'repo-c', upstream: 'origin/main', ahead: 0, behind: 0, conflictedCount: 0, dirtyCount: 0, previewFiles: [], previewTruncated: false }],
  ]);

  const dock = describeReposDock({
    repositories: [repoA, repoB, repoC],
    activeRepo: repoA,
    changes: changesA,
    repoHealthById: healthMap,
    onlyDirty: true,
    t: tZh,
  });
  assert.equal(dock.visible, true);
  assert.equal(dock.rows.length, 3);
  assert.equal(dock.visibleRows.length, 2, 'onlyDirty hides clean repo-c');
  assert.deepEqual(dock.visibleRows.map((r) => r.id), ['repo-a', 'repo-b']);
  assert.equal(dock.rows[0].dirtyCount, 2, 'MM file a.js deduplicated');
  assert.equal(dock.rows[1].conflictedCount, 1);
  assert.equal(dock.rows[1].behindCount, 1);
  assert.equal(dock.rows[1].statusTone, 'conflict');
  assert.deepEqual(dock.aggregate, {
    conflictedReposCount: 1,
    dirtyReposCount: 2,
    activeReposCount: 2,
    totalConflicted: 1,
    totalDirtyFiles: 5,
    totalBehind: 1,
    totalAhead: 2,
  });

  // 4) describeComposerContext reports staged ratio, sync counts, and otherActiveRepos
  const ctx = describeComposerContext({
    activeRepo: repoA,
    changes: changesA,
    repositories: [repoA, repoB, repoC],
    repoHealthById: healthMap,
    t: tZh,
  });
  assert.equal(ctx.visible, true);
  assert.equal(ctx.isMultiRepo, true);
  assert.equal(ctx.stagedCount, 1);
  assert.equal(ctx.totalDirtyCount, 2);
  assert.equal(ctx.ahead, 2);
  assert.equal(ctx.otherActiveRepos.length, 1);
  assert.equal(ctx.otherActiveRepos[0].id, 'repo-b');
  assert.equal(ctx.statusText, tZh('composer.stagedRatio', { staged: 1, total: 2 }));
  assert.equal(ctx.otherReposLabel, tZh('composer.otherReposActive', { count: 1 }));
});


