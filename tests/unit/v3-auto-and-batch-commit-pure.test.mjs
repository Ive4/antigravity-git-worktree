import assert from 'node:assert/strict';
import test from 'node:test';
import { synthesizeCommitMessage } from '../../sidecars/panel/backend/commit-message.mjs';
import { describeReposDock } from '../../sidecars/panel/public/modules/repos-dock.js';
import { describeWorktreeSummaryBar } from '../../sidecars/panel/public/modules/worktrees-view.js';
import { createTranslator } from '../../sidecars/panel/public/modules/i18n.js';

test('synthesizeCommitMessage covers types, verbs, scope, dedup, branch hint, rename, truncation, and empty', () => {
  assert.equal(synthesizeCommitMessage({ staged: [], unstaged: [] }), '');

  // Docs & test & ci & style & chore
  assert.equal(
    synthesizeCommitMessage({ unstaged: [{ path: 'docs/guide.md', status: 'M' }] }),
    'docs: update guide.md',
  );
  assert.equal(
    synthesizeCommitMessage({ unstaged: [{ path: 'docs/adr/0001.md', status: 'M' }] }),
    'docs(adr): update 0001.md',
  );
  assert.equal(
    synthesizeCommitMessage({ unstaged: [{ path: 'README.md', status: 'M' }] }),
    'docs: update README.md',
  );
  assert.equal(
    synthesizeCommitMessage({ unstaged: [{ path: 'tests/unit/foo.test.mjs', status: 'A', untracked: true }] }),
    'test(unit): add foo.test.mjs',
  );
  assert.equal(
    synthesizeCommitMessage({ unstaged: [{ path: '.github/workflows/ci.yml', status: 'M' }] }),
    'ci: update ci.yml',
  );
  assert.equal(
    synthesizeCommitMessage({ unstaged: [{ path: 'sidecars/panel/public/styles.css', status: 'M' }] }),
    'style: update styles.css',
  );
  assert.equal(
    synthesizeCommitMessage({ unstaged: [{ path: 'package.json', status: 'M' }] }),
    'chore: update package.json',
  );

  // Branch prefix hint overrides generic chore/feat on code edits
  assert.equal(
    synthesizeCommitMessage({
      unstaged: [{ path: 'src/auth/login.js', status: 'M' }],
      branch: 'fix/login-timeout',
    }),
    'fix(auth): update login.js',
  );
  assert.equal(
    synthesizeCommitMessage({
      unstaged: [{ path: 'src/auth/token.js', status: 'M' }],
      branch: 'feat/oauth',
    }),
    'feat(auth): update token.js',
  );

  // Docs still stay docs even on a fix/ branch
  assert.equal(
    synthesizeCommitMessage({
      unstaged: [{ path: 'docs/api.md', status: 'M' }],
      branch: 'fix/typo',
    }),
    'docs: update api.md',
  );

  // Staged preferred unless useAll=true
  assert.equal(
    synthesizeCommitMessage({
      staged: [{ path: 'src/core/a.js', status: 'A' }],
      unstaged: [{ path: 'docs/b.md', status: 'M' }],
      useAll: false,
    }),
    'feat(core): add a.js',
  );
  assert.equal(
    synthesizeCommitMessage({
      staged: [{ path: 'src/core/a.js', status: 'A' }],
      unstaged: [{ path: 'src/core/b.js', status: 'M' }],
      useAll: true,
    }),
    'feat(core): update a.js and b.js',
  );

  // Rename, delete, 5 files, dedup
  assert.equal(
    synthesizeCommitMessage({
      staged: [{ path: 'src/util/new-name.js', status: 'R', origPath: 'src/util/old-name.js' }],
    }),
    'refactor(util): rename old-name.js to new-name.js',
  );
  assert.equal(
    synthesizeCommitMessage({
      staged: [{ path: 'src/old/a.js', status: 'D' }],
    }),
    'chore(old): remove a.js',
  );
  assert.equal(
    synthesizeCommitMessage({
      unstaged: [
        { path: 'src/api/a.js', status: 'M' },
        { path: 'src/api/b.js', status: 'M' },
        { path: 'src/api/c.js', status: 'M' },
        { path: 'src/api/d.js', status: 'M' },
        { path: 'src/api/e.js', status: 'M' },
        { path: 'src/api/a.js', status: 'M' },
      ],
    }),
    'chore(api): update a.js, b.js (+3 files)',
  );

  // Truncation <= 72 chars
  const longName = `${'a'.repeat(90)}.js`;
  const truncated = synthesizeCommitMessage({
    unstaged: [{ path: `src/very-long-scope/${longName}`, status: 'A', untracked: true }],
  });
  assert.ok(truncated.length <= 72, `Expected <= 72 chars, got ${truncated.length}: ${truncated}`);
  assert.ok(truncated.endsWith('...'));
});

test('describeReposDock computes committableDirtyReposCount excluding conflicted, detached, bare, and in-progress repos', () => {
  const t = createTranslator('zh-CN');
  const repos = [
    { id: 'r-active', name: 'r-active', worktreePath: '/r-active', branch: 'main' },
    { id: 'r-dirty', name: 'r-dirty', worktreePath: '/r-dirty', branch: 'feat/x' },
    { id: 'r-conflict', name: 'r-conflict', worktreePath: '/r-conflict', branch: 'main' },
    { id: 'r-detached', name: 'r-detached', worktreePath: '/r-detached', isDetached: true, headOid: '12345678' },
    { id: 'r-op', name: 'r-op', worktreePath: '/r-op', branch: 'main' },
    { id: 'r-bare', name: 'r-bare', isBare: true },
    { id: 'r-clean', name: 'r-clean', worktreePath: '/r-clean', branch: 'main' },
  ];
  const healthMap = new Map([
    ['r-dirty', { dirtyCount: 2, conflictedCount: 0, isDetached: false }],
    ['r-conflict', { dirtyCount: 1, conflictedCount: 1, isDetached: false }],
    ['r-detached', { dirtyCount: 3, conflictedCount: 0, isDetached: true }],
    ['r-op', { dirtyCount: 1, conflictedCount: 0, isDetached: false, inProgressOp: { type: 'rebase' } }],
    ['r-clean', { dirtyCount: 0, conflictedCount: 0, isDetached: false }],
  ]);

  const dock = describeReposDock({
    repositories: repos,
    activeRepo: repos[0],
    selectedRepoId: 'r-active',
    changes: { conflicted: [], staged: [{ path: 'a.js' }], unstaged: [] },
    repoHealthById: healthMap,
    t,
  });

  assert.equal(dock.visible, true);
  assert.equal(dock.committableDirtyReposCount, 2);
  assert.equal(dock.aggregate.dirtyReposCount, 5);
  assert.equal(Object.prototype.hasOwnProperty.call(dock.aggregate, 'committableDirtyReposCount'), false);
});

test('describeWorktreeSummaryBar computes committableDirtyCount accurately', () => {
  const t = createTranslator('zh-CN');
  const summary = describeWorktreeSummaryBar([
    { path: '/repo', status: 'active_dirty', dirtyCount: 2, conflictedCount: 0, isDetached: false },
    { path: '/wt-feat', status: 'active_dirty', dirtyCount: 1, conflictedCount: 0, isDetached: false },
    { path: '/wt-clean', status: 'safe_to_clean', dirtyCount: 0, conflictedCount: 0, isDetached: false },
    { path: '/wt-conflict', status: 'conflicted', dirtyCount: 2, conflictedCount: 1, isDetached: false },
    { path: '/wt-detached', status: 'active_dirty', dirtyCount: 3, conflictedCount: 0, isDetached: true },
    { path: '/wt-prunable', status: 'prunable', prunable: true, dirtyCount: 1, conflictedCount: 0, isDetached: false },
    { path: '/wt-op', status: 'active_dirty', dirtyCount: 1, conflictedCount: 0, isDetached: false, inProgressOp: { type: 'rebase' } },
  ], t);

  assert.equal(summary.visible, true);
  assert.equal(summary.total, 7);
  assert.equal(summary.prunableCount, 1);
  assert.equal(summary.committableDirtyCount, 2);
});
