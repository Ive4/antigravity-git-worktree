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
    activeTab: 'branches',
    worktreesCollapsed: true,
    defaultUpdateStrategy: 'rebase',
    autoStashOnUpdate: false,
    autoFetchIntervalSec: 300,
  });
  assert.deepEqual(calls.at(-1).body, {
    activeTab: 'branches',
    worktreesCollapsed: true,
    defaultUpdateStrategy: 'rebase',
    autoStashOnUpdate: false,
    autoFetchIntervalSec: 300,
  });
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

test('public-bundle: registers icons.js, removes file-icon-map.js, and compiles cleanly as classic script', () => {
  assert.ok(PANEL_APP_MODULES.includes('modules/icons.js'));
  assert.ok(!PANEL_APP_MODULES.includes('modules/file-icon-map.js'));
  const publicDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../sidecars/panel/public');
  const bundle = buildPanelAppBundle(publicDir);
  assert.doesNotThrow(() => new vm.Script(bundle, { filename: 'v2-app.classic.js' }));
});
