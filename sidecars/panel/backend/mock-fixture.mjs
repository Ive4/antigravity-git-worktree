import { createHash } from 'node:crypto';
import path from 'node:path';
import { AppError, ERROR_CODES } from './git-runner.mjs';
import { synthesizeCommitMessage } from './commit-message.mjs';
import { buildConflictResolvePrompt } from './git-workbench-mutations.mjs';

const SHA_PATTERN = /^[0-9a-f]{7,64}$/i;
const MAX_GRAPH_LIMIT = 2000;
const DEFAULT_GRAPH_LIMIT = 150;

function makeMockSha(seed) {
  return createHash('sha1').update(String(seed)).digest('hex');
}

function normalizeMockKey(p) {
  return typeof p === 'string'
    ? p.replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase()
    : '';
}

function buildMockFileUri(worktreePath, relPath) {
  const cleanRoot = worktreePath.replaceAll('\\', '/').replace(/\/+$/, '');
  const cleanRel = relPath.replace(/^\/+/, '');
  const encodedRel = cleanRel.split('/').map((seg) => encodeURIComponent(seg)).join('/');
  return `file:///${cleanRoot}/${encodedRel}`;
}

function validateMockRelativePath(relPath) {
  if (typeof relPath !== 'string' || relPath.length === 0 || /[\x00-\x1f\x7f]/.test(relPath)) {
    throw new AppError(ERROR_CODES.INVALID_REQUEST, 'Relative path must be a non-empty valid string.');
  }
  if (relPath.startsWith('/') || relPath.startsWith('\\') || /^[A-Za-z]:/.test(relPath)) {
    throw new AppError(ERROR_CODES.OUT_OF_WORKTREE, 'Absolute paths are not allowed inside worktree scope.');
  }
  const segments = relPath.split(/[\\/]+/);
  const clean = [];
  for (const segment of segments) {
    if (!segment || segment === '.') {
      continue;
    }
    if (segment === '..') {
      throw new AppError(ERROR_CODES.OUT_OF_WORKTREE, 'Path traversal ("..") outside worktree is forbidden.');
    }
    clean.push(segment);
  }
  if (clean.length === 0) {
    throw new AppError(ERROR_CODES.INVALID_REQUEST, 'Relative path must target a file.');
  }
  return clean.join('/');
}

const collectMockAncestors = (repo, sha) => {
  const commitBySha = new Map(repo.commits.map((commit) => [commit.sha, commit]));
  const ancestors = [];
  const seen = new Set();
  const queue = [sha];
  while (queue.length > 0) {
    const current = queue.shift();
    if (seen.has(current) || !commitBySha.has(current)) continue;
    seen.add(current);
    ancestors.push(commitBySha.get(current));
    queue.push(...commitBySha.get(current).parents);
  }
  return ancestors;
};

// 与上游一致或没有上游时为 null，同 git-queries 只在领先或落后时查询合并基
function findMockMergeBase(repo) {
  if (!repo.upstream || (repo.ahead === 0 && repo.behind === 0)) return null;
  const upstreamCommit = repo.commits.find((commit) => commit.refs.some((ref) => ref.type === 'remote' && ref.name === repo.upstream));
  if (!upstreamCommit || !repo.headOid) return null;
  const headAncestors = new Set(collectMockAncestors(repo, repo.headOid).map((commit) => commit.sha));
  return collectMockAncestors(repo, upstreamCommit.sha).find((commit) => headAncestors.has(commit.sha))?.sha ?? null;
}

// 从 sha 可达、从 parentSha 不可达的提交改动的文件，同一路径只取最新一次
function collectMockRangeFiles(repo, sha, parentSha) {
  const excluded = new Set(collectMockAncestors(repo, parentSha).map((commit) => commit.sha));
  const filesByPath = new Map();
  for (const commit of collectMockAncestors(repo, sha)) {
    if (excluded.has(commit.sha)) continue;
    for (const file of commit.files) {
      if (!filesByPath.has(file.path)) filesByPath.set(file.path, file);
    }
  }
  return [...filesByPath.values()];
}

function createInitialMockRepositories() {
  const mainWorktree = 'D:/mock-workspace/antigravity-git-worktree';
  const mainCommonDir = `${mainWorktree}/.git`;
  const authWorktree = 'D:/mock-workspace/antigravity-git-worktree-auth';
  const gapWorktree = 'D:/mock-workspace/antigravity-git-worktree-gap';

  const shaMerge = makeMockSha('mock-merge-head');
  const shaMainAhead = makeMockSha('mock-main-ahead');
  const shaFeat2 = makeMockSha('mock-feat-2');
  const shaFeat1 = makeMockSha('mock-feat-1');
  const shaOriginMain = makeMockSha('mock-origin-main');
  const shaRoot = makeMockSha('mock-root');
  const shaSideBranch = makeMockSha('mock-side-experiment');
  const shaAuth = makeMockSha('mock-auth-head');
  const shaV1 = makeMockSha('mock-origin-v1');
  const shaV1Auth = makeMockSha('mock-origin-v1-auth');
  const shaConflictDemo = makeMockSha('mock-conflict-demo');

  const mainCommits = [
    {
      sha: shaMerge,
      shortSha: shaMerge.slice(0, 7),
      parents: [shaMainAhead, shaFeat2],
      refs: [
        { type: 'head', name: 'main', fullRef: 'refs/heads/main' },
      ],
      authorName: 'Lynn-zy',
      authorEmail: 'lynn@example.com',
      timestamp: 1795251200,
      subject: 'merge: integrate feat/svg-graph into main',
      scopeTags: ['auto', 'all'],
      body: '合并 SVG 动态拓扑车道与双语悬浮详情卡实现。\n\n- 泳道算法移植自 VS Code 的 `scmHistory.ts`\n- 详情卡按 **Markdown** 渲染提交说明',
      insertions: 336,
      deletions: 78,
      coAuthors: [{ name: 'Antigravity Bot', email: 'noreply@antigravity.dev' }],
      files: [
        { status: 'M', path: 'sidecars/panel/public/modules/graph-layout.js', origPath: null, existsInWorktree: true },
        { status: 'A', path: 'docs/使用说明.md', origPath: null, existsInWorktree: true },
      ],
    },
    {
      sha: shaMainAhead,
      shortSha: shaMainAhead.slice(0, 7),
      parents: [shaOriginMain],
      refs: [],
      authorName: 'Lynn-zy',
      authorEmail: 'lynn@example.com',
      timestamp: 1795247600,
      subject: 'feat(backend): add watcher storm circuit breaker',
      scopeTags: ['auto', 'all'],
      body: '加入 Windows 自毁守卫与 200 次/秒事件风暴熔断恢复机制。',
      insertions: 42,
      deletions: 7,
      coAuthors: [],
      files: [
        { status: 'M', path: 'sidecars/panel/backend/watcher.mjs', origPath: null, existsInWorktree: true },
      ],
    },
    {
      sha: shaFeat2,
      shortSha: shaFeat2.slice(0, 7),
      parents: [shaFeat1],
      refs: [
        { type: 'branch', name: 'feat/svg-graph', fullRef: 'refs/heads/feat/svg-graph' },
      ],
      authorName: 'Alice',
      authorEmail: 'alice@example.com',
      timestamp: 1795244000,
      subject: 'feat(ui): compute minimal-occlusion commit popover',
      scopeTags: ['auto', 'all'],
      body: '',
      coAuthors: [],
      files: [
        { status: 'R', path: 'sidecars/panel/public/modules/popover.js', origPath: 'prototype/popover-draft.js', existsInWorktree: true },
      ],
    },
    {
      sha: shaFeat1,
      shortSha: shaFeat1.slice(0, 7),
      parents: [shaOriginMain],
      refs: [],
      authorName: 'Alice',
      authorEmail: 'alice@example.com',
      timestamp: 1795240400,
      subject: 'feat(ui): render bilingual labels and relative timestamps',
      scopeTags: ['auto', 'all'],
      body: '',
      coAuthors: [],
      files: [
        { status: 'D', path: 'prototype/legacy-draft.html', origPath: null, existsInWorktree: false },
      ],
    },
    {
      sha: shaOriginMain,
      shortSha: shaOriginMain.slice(0, 7),
      parents: [shaRoot],
      refs: [
        { type: 'remote', name: 'origin/main', fullRef: 'refs/remotes/origin/main' },
        { type: 'tag', name: 'v0.1.0', fullRef: 'refs/tags/v0.1.0' },
      ],
      authorName: 'Lynn-zy',
      authorEmail: 'lynn@example.com',
      timestamp: 1795236800,
      subject: 'docs: finalize V1 architecture spec',
      scopeTags: ['auto', 'all'],
      body: '定稿 V1 规格文档与双模式 HTTP 契约。',
      coAuthors: [],
      files: [
        { status: 'M', path: 'docs/spec.md', origPath: null, existsInWorktree: true },
      ],
    },
    {
      sha: shaRoot,
      shortSha: shaRoot.slice(0, 7),
      parents: [],
      refs: [],
      authorName: 'Lynn-zy',
      authorEmail: 'lynn@example.com',
      timestamp: 1795233200,
      subject: 'chore: initialize repository',
      scopeTags: ['auto', 'all'],
      body: '',
      coAuthors: [],
      files: [
        { status: 'A', path: 'README.md', origPath: null, existsInWorktree: true },
      ],
    },
  ];

  // 为 all 范围追加一条仅在其它分支出现的提交，体现 Auto / All 切换差异
  const sideBranchCommit = {
    sha: shaSideBranch,
    shortSha: shaSideBranch.slice(0, 7),
    parents: [shaOriginMain],
    refs: [
      { type: 'branch', name: 'chore/docs-cleanup', fullRef: 'refs/heads/chore/docs-cleanup' },
    ],
    authorName: 'Bob',
    authorEmail: 'bob@example.com',
    timestamp: 1795249000,
    subject: 'docs: polish glossary examples on side branch',
    scopeTags: ['all'],
    body: '独立分支上的术语表校对提交，仅在「全部」视图中可见。',
    coAuthors: [],
    files: [
      { status: 'M', path: 'GLOSSARY.md', origPath: null, existsInWorktree: true },
    ],
  };

  const mainChanges = {
    conflicted: [],
    staged: [
      {
        path: 'docs/使用说明.md',
        origPath: null,
        status: 'M',
        fileUri: buildMockFileUri(mainWorktree, 'docs/使用说明.md'),
      },
      {
        path: 'src/组件/中文面板.js',
        origPath: null,
        status: 'M',
        fileUri: buildMockFileUri(mainWorktree, 'src/组件/中文面板.js'),
      },
    ],
    unstaged: [
      {
        path: 'src/组件/中文面板.js',
        origPath: null,
        status: 'M',
        untracked: false,
        fileUri: buildMockFileUri(mainWorktree, 'src/组件/中文面板.js'),
      },
      {
        path: 'README.md',
        origPath: null,
        status: 'M',
        untracked: false,
        fileUri: buildMockFileUri(mainWorktree, 'README.md'),
      },
      {
        path: '临时草稿/新建笔记.txt',
        origPath: null,
        status: 'U',
        untracked: true,
        fileUri: buildMockFileUri(mainWorktree, '临时草稿/新建笔记.txt'),
      },
    ],
  };

  const authChanges = {
    conflicted: [],
    staged: [],
    unstaged: [
      {
        path: 'sidecars/panel/backend/auth.mjs',
        origPath: null,
        status: 'M',
        untracked: false,
        fileUri: buildMockFileUri(authWorktree, 'sidecars/panel/backend/auth.mjs'),
      },
      {
        path: 'tests/unit/auth.test.mjs',
        origPath: null,
        status: 'U',
        untracked: true,
        fileUri: buildMockFileUri(authWorktree, 'tests/unit/auth.test.mjs'),
      },
    ],
  };

  const repoMain = {
    id: 'd:/mock-workspace/antigravity-git-worktree/.git',
    name: 'antigravity-git-worktree',
    gitCommonDir: mainCommonDir,
    gitDir: mainCommonDir,
    worktreePath: mainWorktree,
    conversationWorktreePath: mainWorktree,
    isBare: false,
    isUnborn: false,
    isDetached: false,
    headOid: shaMerge,
    branch: 'main',
    upstream: 'origin/main',
    baseBranch: 'main',
    baseRef: 'refs/heads/main',
    ahead: 2,
    behind: 0,
    remotes: ['origin'],
    lastFetchedAt: 1795251000000,
    inProgressOp: null,
    hasAutoStash: false,
    changes: mainChanges,
    commits: [sideBranchCommit, ...mainCommits],
    worktrees: [
      {
        path: mainWorktree,
        gitDir: mainCommonDir,
        name: path.posix.basename(mainWorktree),
        branch: 'main',
        headOid: shaMerge,
        isDetached: false,
        isMain: true,
        isConversation: true,
        isLocked: false,
        prunable: false,
        lockReason: null,
        lastCommitSubject: 'merge: integrate feat/svg-graph into main',
        lastCommitTime: 1795251200,
        upstream: 'origin/main',
        ahead: 2,
        behind: 0,
        unmergedCommits: 0,
        isMergedIntoBase: true,
        inProgressOp: null,
        hasAutoStash: false,
        changes: mainChanges,
      },
      {
        path: authWorktree,
        gitDir: `${mainCommonDir}/worktrees/antigravity-git-worktree-auth`,
        name: path.posix.basename(authWorktree),
        branch: 'feat/auth',
        headOid: shaAuth,
        isDetached: false,
        isMain: false,
        isConversation: false,
        isLocked: false,
        prunable: false,
        lockReason: null,
        lastCommitSubject: 'feat(auth): wire session token check',
        lastCommitTime: 1795250900,
        upstream: 'origin/feature/v1-auth',
        ahead: 1,
        behind: 0,
        unmergedCommits: 2,
        isMergedIntoBase: false,
        inProgressOp: null,
        hasAutoStash: false,
        changes: authChanges,
      },
      {
        path: gapWorktree,
        gitDir: `${mainCommonDir}/worktrees/antigravity-git-worktree-gap`,
        name: path.posix.basename(gapWorktree),
        branch: 'fix/gap',
        headOid: shaOriginMain,
        isDetached: false,
        isMain: false,
        isConversation: false,
        isLocked: false,
        prunable: false,
        lockReason: null,
        lastCommitSubject: 'fix(layout): align row gap on narrow panes',
        lastCommitTime: 1795239000,
        upstream: null,
        ahead: 0,
        behind: 0,
        unmergedCommits: 0,
        isMergedIntoBase: true,
        inProgressOp: null,
        hasAutoStash: false,
        changes: { conflicted: [], staged: [], unstaged: [] },
      },
    ],
    localBranches: [
      {
        name: 'main',
        fullRef: 'refs/heads/main',
        oid: shaMerge,
        upstream: 'origin/main',
        ahead: 2,
        behind: 0,
        lastCommitSubject: 'merge: integrate feat/svg-graph into main',
        lastCommitTime: 1795251200,
        isMergedIntoBase: true,
      },
      {
        name: 'feat/auth',
        fullRef: 'refs/heads/feat/auth',
        oid: shaAuth,
        upstream: 'origin/feature/v1-auth',
        ahead: 1,
        behind: 0,
        lastCommitSubject: 'feat(auth): wire session token check',
        lastCommitTime: 1795250900,
        isMergedIntoBase: false,
      },
      {
        name: 'fix/gap',
        fullRef: 'refs/heads/fix/gap',
        oid: shaOriginMain,
        upstream: null,
        ahead: 0,
        behind: 0,
        lastCommitSubject: 'fix(layout): align row gap on narrow panes',
        lastCommitTime: 1795239000,
        isMergedIntoBase: true,
      },
      {
        name: 'feat/svg-graph',
        fullRef: 'refs/heads/feat/svg-graph',
        oid: shaFeat2,
        upstream: null,
        ahead: 0,
        behind: 0,
        lastCommitSubject: 'feat(ui): compute minimal-occlusion commit popover',
        lastCommitTime: 1795244000,
        isMergedIntoBase: true,
      },
      {
        name: 'chore/docs-cleanup',
        fullRef: 'refs/heads/chore/docs-cleanup',
        oid: shaSideBranch,
        upstream: null,
        ahead: 0,
        behind: 0,
        lastCommitSubject: 'docs: polish glossary examples on side branch',
        lastCommitTime: 1795249000,
        isMergedIntoBase: false,
      },
    ],
    remoteBranches: [
      {
        name: 'origin/main',
        remote: 'origin',
        shortName: 'main',
        fullRef: 'refs/remotes/origin/main',
        oid: shaOriginMain,
        lastCommitSubject: 'docs: finalize V1 architecture spec',
        lastCommitTime: 1795236800,
      },
      {
        name: 'origin/V1',
        remote: 'origin',
        shortName: 'V1',
        fullRef: 'refs/remotes/origin/V1',
        oid: shaV1,
        lastCommitSubject: 'release: V1 stable snapshot',
        lastCommitTime: 1795245000,
      },
      {
        name: 'origin/feature/v1-auth',
        remote: 'origin',
        shortName: 'feature/v1-auth',
        fullRef: 'refs/remotes/origin/feature/v1-auth',
        oid: shaV1Auth,
        lastCommitSubject: 'feat(auth): OAuth session flow',
        lastCommitTime: 1795248000,
      },
      {
        name: 'origin/conflict-demo',
        remote: 'origin',
        shortName: 'conflict-demo',
        fullRef: 'refs/remotes/origin/conflict-demo',
        oid: shaConflictDemo,
        lastCommitSubject: 'feat(demo): simulate merge conflict',
        lastCommitTime: 1795251100,
      },
    ],
  };

  const docsWorktree = 'D:/mock-workspace/docs-portal';
  const docsHeadSha = makeMockSha('mock-docs-head');
  const docsUpstreamSha = makeMockSha('mock-docs-upstream');

  const docsChanges = {
    conflicted: [],
    staged: [],
    unstaged: [
      {
        path: 'guide/getting-started.md',
        origPath: null,
        status: 'M',
        untracked: false,
        fileUri: buildMockFileUri(docsWorktree, 'guide/getting-started.md'),
      },
      {
        path: 'logs/preview.log',
        origPath: null,
        status: 'U',
        untracked: true,
        fileUri: buildMockFileUri(docsWorktree, 'logs/preview.log'),
      },
    ],
  };
  const repoDocs = {
    id: 'd:/mock-workspace/docs-portal/.git',
    name: 'docs-portal',
    gitCommonDir: `${docsWorktree}/.git`,
    gitDir: `${docsWorktree}/.git`,
    worktreePath: docsWorktree,
    conversationWorktreePath: docsWorktree,
    isBare: false,
    isUnborn: false,
    isDetached: false,
    headOid: docsHeadSha,
    branch: 'main',
    upstream: 'origin/main',
    baseBranch: 'main',
    baseRef: 'refs/heads/main',
    ahead: 0,
    behind: 1,
    remotes: ['origin'],
    lastFetchedAt: 1795250800000,
    inProgressOp: null,
    hasAutoStash: false,
    changes: docsChanges,
    worktrees: [
      {
        path: docsWorktree,
        gitDir: `${docsWorktree}/.git`,
        name: path.posix.basename(docsWorktree),
        branch: 'main',
        headOid: docsHeadSha,
        isDetached: false,
        isMain: true,
        isConversation: true,
        isLocked: false,
        prunable: false,
        lockReason: null,
        lastCommitSubject: 'docs: initialize portal pages',
        lastCommitTime: 1795240000,
        upstream: 'origin/main',
        ahead: 0,
        behind: 1,
        unmergedCommits: 0,
        isMergedIntoBase: true,
        inProgressOp: null,
        hasAutoStash: false,
        changes: docsChanges,
      },
    ],
    localBranches: [
      {
        name: 'main',
        fullRef: 'refs/heads/main',
        oid: docsHeadSha,
        upstream: 'origin/main',
        ahead: 0,
        behind: 1,
        lastCommitSubject: 'docs: initialize portal pages',
        lastCommitTime: 1795240000,
        isMergedIntoBase: true,
      },
    ],
    remoteBranches: [
      {
        name: 'origin/main',
        remote: 'origin',
        shortName: 'main',
        fullRef: 'refs/remotes/origin/main',
        oid: docsUpstreamSha,
        lastCommitSubject: 'docs: sync upstream changelog',
        lastCommitTime: 1795250800,
      },
      {
        name: 'origin/V1',
        remote: 'origin',
        shortName: 'V1',
        fullRef: 'refs/remotes/origin/V1',
        oid: docsHeadSha,
        lastCommitSubject: 'docs: V1 release baseline',
        lastCommitTime: 1795240000,
      },
    ],
    commits: [
      {
        sha: docsUpstreamSha,
        shortSha: docsUpstreamSha.slice(0, 7),
        parents: [docsHeadSha],
        refs: [{ type: 'remote', name: 'origin/main', fullRef: 'refs/remotes/origin/main' }],
        authorName: 'CI Bot',
        authorEmail: 'ci@example.com',
        timestamp: 1795250800,
        subject: 'docs: sync upstream changelog',
        scopeTags: ['auto', 'all'],
        body: '',
        coAuthors: [],
        files: [{ status: 'M', path: 'CHANGELOG.md', origPath: null, existsInWorktree: true }],
      },
      {
        sha: docsHeadSha,
        shortSha: docsHeadSha.slice(0, 7),
        parents: [],
        refs: [{ type: 'head', name: 'main', fullRef: 'refs/heads/main' }],
        authorName: 'Lynn-zy',
        authorEmail: 'lynn@example.com',
        timestamp: 1795240000,
        subject: 'docs: initialize portal pages',
        scopeTags: ['auto', 'all'],
        body: '',
        coAuthors: [],
        files: [{ status: 'A', path: 'index.md', origPath: null, existsInWorktree: true }],
      },
    ],
  };

  return [repoMain, repoDocs];
}

function countUniqueDirty(changes) {
  const seen = new Set();
  for (const item of changes.conflicted) seen.add(item.path);
  for (const item of changes.staged) seen.add(item.path);
  for (const item of changes.unstaged) seen.add(item.path);
  return seen.size;
}

function classifyMockWt(wt, baseBranch) {
  const dirtyCount = countUniqueDirty(wt.changes);
  const conflictedCount = wt.changes.conflicted.length;
  if (wt.prunable) return { status: 'prunable', canRemove: false, dirtyCount, conflictedCount };
  if (conflictedCount > 0 || wt.inProgressOp !== null) return { status: 'conflicted', canRemove: false, dirtyCount, conflictedCount };
  if (wt.isMain) return { status: 'main', canRemove: false, dirtyCount, conflictedCount };
  if (dirtyCount > 0) return { status: 'active_dirty', canRemove: false, dirtyCount, conflictedCount };
  if (baseBranch !== null && wt.unmergedCommits !== null && wt.unmergedCommits > 0) return { status: 'unmerged', canRemove: false, dirtyCount, conflictedCount };
  if (wt.upstream !== null && wt.ahead > 0) return { status: 'unpushed', canRemove: false, dirtyCount, conflictedCount };
  if (!wt.isMain && !wt.isConversation && !wt.isLocked && dirtyCount === 0 && baseBranch !== null && wt.isMergedIntoBase === true && wt.ahead === 0) {
    return { status: 'safe_to_clean', canRemove: true, dirtyCount, conflictedCount };
  }
  return { status: 'clean_active', canRemove: false, dirtyCount, conflictedCount };
}

function buildWorktreeSummaries(repo, selectedWorktreePath) {
  const selectedKey = normalizeMockKey(selectedWorktreePath);
  return repo.worktrees.map((wt) => {
    const { status, canRemove, dirtyCount, conflictedCount } = classifyMockWt(wt, repo.baseBranch);
    return {
      path: wt.path,
      gitDir: wt.gitDir,
      name: wt.name,
      branch: wt.branch,
      headOid: wt.headOid,
      isDetached: wt.isDetached,
      isMain: wt.isMain,
      isConversation: wt.isConversation,
      isSelected: normalizeMockKey(wt.path) === selectedKey,
      isLocked: wt.isLocked,
      prunable: wt.prunable,
      lockReason: wt.lockReason,
      lastCommitSubject: wt.lastCommitSubject,
      lastCommitTime: wt.lastCommitTime,
      dirtyCount,
      conflictedCount,
      inProgressOp: wt.inProgressOp,
      upstream: wt.upstream,
      ahead: wt.ahead,
      behind: wt.behind,
      unmergedCommits: wt.unmergedCommits,
      isMergedIntoBase: wt.isMergedIntoBase,
      status,
      canRemove,
    };
  });
}

function syncMainRepoMirror(repo, wt) {
  if (wt.isMain) {
    repo.branch = wt.branch;
    repo.headOid = wt.headOid;
    repo.upstream = wt.upstream;
    repo.ahead = wt.ahead;
    repo.behind = wt.behind;
    repo.changes = wt.changes;
    repo.inProgressOp = wt.inProgressOp;
    repo.hasAutoStash = wt.hasAutoStash;
  }
}

/**
 * 创建隔离的内存离线 Mock 演示状态机，供 `?fixture=mock` 与 `AG_GIT_FIXTURE=mock` 驱动无仓演示与回归测试。
 * 支持多 Worktree（`main` / `feat/auth` / `fix/gap`）、本地/远端分支（含 `origin/V1` 与 `origin/feature/v1-auth`）、
 * Merge/Cherry-pick/Update/冲突态/AI 剪贴板降级/安全移除与 Prune。
 *
 * @param {{ eventBus?: import('./event-bus.mjs').EventBus }} [options] 可选共享事件总线
 * @returns {object} Mock 夹具控制器
 */
export function createMockFixtureStore(options = {}) {
  let repositories = createInitialMockRepositories();
  let localRevision = 1;
  let commitCounter = 0;
  let mockIgnoreRules = new Map();
  let mockIgnoreUndo = new Map();
  let mockFsmonitorByRepo = new Map();

  const bump = () => {
    if (options.eventBus) {
      return options.eventBus.bumpRevision().revision;
    }
    localRevision += 1;
    return localRevision;
  };

  const currentRevision = () => (options.eventBus ? options.eventBus.revision : localRevision);

  const findRepoAndWorktree = (worktreePath, repoId) => {
    const targetKey = normalizeMockKey(worktreePath);
    for (const repo of repositories) {
      if (targetKey) {
        const matchedWt = repo.worktrees.find((wt) => !wt.prunable && normalizeMockKey(wt.path) === targetKey);
        if (matchedWt) {
          return { repo, wt: matchedWt };
        }
      }
      if (repoId && repo.id === repoId) {
        return { repo, wt: repo.worktrees[0] };
      }
    }
    throw new AppError(ERROR_CODES.NO_REPOSITORY, 'Mock repository not found for given worktreePath.');
  };

  const findRepoByWorktreeOrId = (worktreePath, repoId) => findRepoAndWorktree(worktreePath, repoId).repo;

  const reset = () => {
    repositories = createInitialMockRepositories();
    commitCounter = 0;
    mockIgnoreRules = new Map();
    mockIgnoreUndo = new Map();
    mockFsmonitorByRepo = new Map();
  };

  const getSnapshot = (params = {}, preferences = { locale: 'auto', graphScope: 'auto', splitRatio: 0.42 }) => {
    const selectedRepoId = params.selectedRepoId ?? null;
    const rawScope = params.graphScope ?? preferences.graphScope ?? 'auto';
    if (rawScope !== 'auto' && rawScope !== 'all') {
      throw new AppError(ERROR_CODES.INVALID_REQUEST, `Invalid graphScope: ${rawScope}`);
    }
    const rawLimit = params.graphLimit ?? DEFAULT_GRAPH_LIMIT;
    if (typeof rawLimit !== 'number' || !Number.isFinite(rawLimit) || rawLimit < 1) {
      throw new AppError(ERROR_CODES.INVALID_REQUEST, `Invalid graphLimit: ${rawLimit}`);
    }
    const limit = Math.min(Math.trunc(rawLimit), MAX_GRAPH_LIMIT);

    const active = (selectedRepoId ? repositories.find((r) => r.id === selectedRepoId) : null) ?? repositories[0];
    const requestedWtKey = normalizeMockKey(params.selectedWorktreePath);
    const activeWt = (requestedWtKey
      ? active.worktrees.find((wt) => !wt.prunable && normalizeMockKey(wt.path) === requestedWtKey)
      : null) ?? active.worktrees.find((wt) => wt.isConversation) ?? active.worktrees[0];

    const filteredCommits = active.commits.filter((c) => c.scopeTags.includes(rawScope));
    const hasMore = filteredCommits.length > limit;
    const slicedCommits = filteredCommits.slice(0, limit).map((c) => ({
      sha: c.sha,
      shortSha: c.shortSha,
      parents: [...c.parents],
      refs: c.refs.map((r) => ({ ...r })),
      authorName: c.authorName,
      authorEmail: c.authorEmail,
      timestamp: c.timestamp,
      subject: c.subject,
    }));

    const workspaceKey = createHash('sha256')
      .update(`${active.id}\0${normalizeMockKey(activeWt.path)}`)
      .digest('hex');

    const worktrees = buildWorktreeSummaries(active, activeWt.path);

    return {
      workspaceKey,
      revision: currentRevision(),
      repositories: repositories.map((r) => ({
        id: r.id,
        name: r.name,
        worktreePath: r.worktreePath,
        isBare: r.isBare,
        isDetached: r.isDetached,
        headOid: r.headOid,
        branch: r.branch,
      })),
      activeRepo: {
        id: active.id,
        name: active.name,
        gitCommonDir: active.gitCommonDir,
        gitDir: activeWt.gitDir,
        worktreePath: activeWt.path,
        isBare: active.isBare,
        isUnborn: active.isUnborn,
        isDetached: activeWt.isDetached,
        headOid: activeWt.headOid,
        branch: activeWt.branch,
        upstream: activeWt.upstream,
        ahead: activeWt.ahead,
        behind: activeWt.behind,
        remotes: [...active.remotes],
        baseBranch: active.baseBranch,
        baseRef: active.baseRef,
        isMainWorktree: activeWt.isMain,
        conversationWorktreePath: active.conversationWorktreePath,
        inProgressOp: activeWt.inProgressOp,
        hasAutoStash: Boolean(activeWt.hasAutoStash),
        lastFetchedAt: active.lastFetchedAt,
        branchCounts: {
          local: active.localBranches.length,
          remote: active.remoteBranches.length,
        },
      },
      worktrees,
      changes: {
        conflicted: activeWt.changes.conflicted.map((item) => ({ ...item })),
        staged: activeWt.changes.staged.map((item) => ({ ...item })),
        unstaged: activeWt.changes.unstaged.map((item) => ({ ...item })),
        truncated: false,
      },
      graph: {
        scope: rawScope,
        limit,
        hasMore,
        reachedSoftLimit: limit >= MAX_GRAPH_LIMIT,
        commits: slicedCommits,
        mergeBase: findMockMergeBase({ ...active, upstream: activeWt.upstream, ahead: activeWt.ahead, behind: activeWt.behind, headOid: activeWt.headOid }),
      },
      watchState: {
        active: true,
        degraded: false,
        reason: null,
      },
      performance: {
        engine: 'cli',
        fsmonitorEnabled: Boolean(mockFsmonitorByRepo.get(active.id)),
      },
      powertools: getPowertoolsStatus(),
      preferences,
    };
  };

  const findMockCommit = (params) => {
    const sha = params.sha;
    if (typeof sha !== 'string' || !SHA_PATTERN.test(sha)) {
      throw new AppError(ERROR_CODES.INVALID_REQUEST, 'Invalid commit SHA.');
    }
    const { repo, wt } = findRepoAndWorktree(params.worktreePath, params.repoId);
    const target = repo.commits.find((c) => c.sha === sha || c.sha.startsWith(sha));
    if (!target) {
      throw new AppError(ERROR_CODES.GIT_ERROR, `Commit "${sha}" not found in mock fixture.`);
    }
    return { repo, wt, target };
  };

  const getCommitStats = (params = {}) => {
    const { target } = findMockCommit(params);
    return { files: target.files.length, insertions: target.insertions ?? 0, deletions: target.deletions ?? 0 };
  };

  const getCommitDetail = (params = {}) => {
    const { repo, wt, target } = findMockCommit(params);
    const files = params.parentSha ? collectMockRangeFiles(repo, target.sha, params.parentSha) : target.files;
    return {
      sha: target.sha,
      subject: target.subject,
      body: target.body,
      coAuthors: target.coAuthors.map((item) => ({ ...item })),
      files: files.map((item) => {
        const canBuildFileUri = Boolean(wt.path) && !repo.isBare && item.existsInWorktree;
        return {
          status: item.status,
          path: item.path,
          origPath: item.origPath,
          existsInWorktree: canBuildFileUri,
          fileUri: canBuildFileUri ? buildMockFileUri(wt.path, item.path) : null,
        };
      }),
    };
  };

  const stage = (params = {}) => {
    const { repo, wt } = findRepoAndWorktree(params.worktreePath);
    const all = Boolean(params.all);
    const targets = all
      ? wt.changes.unstaged.map((item) => item.path)
      : (() => {
          if (!Array.isArray(params.paths) || params.paths.length === 0) {
            throw new AppError(ERROR_CODES.INVALID_REQUEST, 'paths must be a non-empty array.');
          }
          return params.paths.map(validateMockRelativePath);
        })();

    const targetSet = new Set(targets);
    wt.changes.conflicted = wt.changes.conflicted.filter((item) => {
      if (!targetSet.has(item.path)) return true;
      if (!wt.changes.staged.some((s) => s.path === item.path)) {
        wt.changes.staged.push({
          path: item.path,
          origPath: null,
          status: 'M',
          fileUri: item.fileUri,
        });
      }
      return false;
    });
    const remainingUnstaged = [];
    for (const item of wt.changes.unstaged) {
      if (!targetSet.has(item.path)) {
        remainingUnstaged.push(item);
        continue;
      }
      if (!wt.changes.staged.some((s) => s.path === item.path)) {
        wt.changes.staged.push({
          path: item.path,
          origPath: item.origPath,
          status: item.untracked ? 'A' : item.status,
          fileUri: item.fileUri,
        });
      }
    }
    wt.changes.unstaged = remainingUnstaged;
    syncMainRepoMirror(repo, wt);
    return { revision: bump() };
  };

  const unstage = (params = {}) => {
    const { repo, wt } = findRepoAndWorktree(params.worktreePath);
    const all = Boolean(params.all);
    const targets = all
      ? wt.changes.staged.map((item) => item.path)
      : (() => {
          if (!Array.isArray(params.paths) || params.paths.length === 0) {
            throw new AppError(ERROR_CODES.INVALID_REQUEST, 'paths must be a non-empty array.');
          }
          return params.paths.map(validateMockRelativePath);
        })();

    const targetSet = new Set(targets);
    const remainingStaged = [];
    for (const item of wt.changes.staged) {
      if (!targetSet.has(item.path)) {
        remainingStaged.push(item);
        continue;
      }
      if (!wt.changes.unstaged.some((u) => u.path === item.path)) {
        wt.changes.unstaged.push({
          path: item.path,
          origPath: null,
          status: item.status === 'A' ? 'U' : item.status,
          untracked: item.status === 'A',
          fileUri: item.fileUri,
        });
      }
    }
    wt.changes.staged = remainingStaged;
    syncMainRepoMirror(repo, wt);
    return { revision: bump() };
  };

  const discard = (params = {}) => {
    const { repo, wt } = findRepoAndWorktree(params.worktreePath);
    const allTracked = Boolean(params.allTracked);
    const untracked = Boolean(params.untracked);

    if (allTracked && untracked) {
      throw new AppError(ERROR_CODES.INVALID_REQUEST, 'allTracked and untracked cannot both be true.');
    }

    if (untracked) {
      if (!Array.isArray(params.paths) || params.paths.length !== 1) {
        throw new AppError(ERROR_CODES.INVALID_REQUEST, 'Deleting an untracked file requires paths.length === 1.');
      }
      const targetPath = validateMockRelativePath(params.paths[0]);
      const index = wt.changes.unstaged.findIndex((item) => item.untracked && item.path === targetPath);
      if (index === -1) {
        throw new AppError(ERROR_CODES.INVALID_REQUEST, `Target "${targetPath}" is not untracked.`);
      }
      wt.changes.unstaged.splice(index, 1);
      syncMainRepoMirror(repo, wt);
      return { revision: bump() };
    }

    if (allTracked) {
      if (wt.changes.conflicted.length > 0) {
        throw new AppError(ERROR_CODES.CONFLICT_BLOCKED, 'Conflicted files prevent discard.');
      }
      wt.changes.unstaged = wt.changes.unstaged.filter((item) => item.untracked);
      syncMainRepoMirror(repo, wt);
      return { revision: bump() };
    }

    if (!Array.isArray(params.paths) || params.paths.length === 0) {
      throw new AppError(ERROR_CODES.INVALID_REQUEST, 'paths must be a non-empty array.');
    }
    const targets = new Set(params.paths.map(validateMockRelativePath));
    for (const p of targets) {
      if (wt.changes.conflicted.some((c) => c.path === p)) {
        throw new AppError(ERROR_CODES.CONFLICT_BLOCKED, `File "${p}" is conflicted.`);
      }
    }
    wt.changes.unstaged = wt.changes.unstaged.filter(
      (item) => item.untracked || !targets.has(item.path),
    );
    syncMainRepoMirror(repo, wt);
    return { revision: bump() };
  };

  const generateCommitMessage = (params = {}) => {
    const { wt } = findRepoAndWorktree(params.worktreePath);
    const autoStageAll = Boolean(params.autoStageAll);
    if (wt.changes.conflicted.length > 0) {
      throw new AppError(ERROR_CODES.CONFLICT_BLOCKED, '存在未解决冲突，无法生成提交说明。');
    }
    const staged = wt.changes.staged ?? [];
    const unstaged = wt.changes.unstaged ?? [];
    const usedStagedOnly = !autoStageAll && staged.length > 0;
    const count = usedStagedOnly ? staged.length : (staged.length + unstaged.length);
    if (count === 0) {
      throw new AppError(ERROR_CODES.NOTHING_TO_COMMIT, '没有可提交的更改。');
    }
    const message = synthesizeCommitMessage({
      staged,
      unstaged,
      branch: wt.branch ?? null,
      useAll: !usedStagedOnly,
    });
    return { message, fileCount: count, usedStagedOnly };
  };

  const commit = (params = {}) => {
    const { repo, wt } = findRepoAndWorktree(params.worktreePath);
    const rawMessage = params.message;
    const autoStageAll = Boolean(params.autoStageAll);
    const autoGenerateMessage = Boolean(params.autoGenerateMessage);

    if (typeof rawMessage !== 'string') {
      throw new AppError(ERROR_CODES.INVALID_REQUEST, 'Commit message must be a string.');
    }
    if (rawMessage.trim().length === 0 && !autoGenerateMessage) {
      throw new AppError(ERROR_CODES.EMPTY_COMMIT_MESSAGE, '提交说明不能为空。');
    }
    if (wt.changes.conflicted.length > 0) {
      throw new AppError(ERROR_CODES.CONFLICT_BLOCKED, '存在未解决冲突，无法提交。');
    }

    let message = rawMessage;
    let generatedMessage = false;
    if (rawMessage.trim().length === 0 && autoGenerateMessage) {
      message = synthesizeCommitMessage({
        staged: wt.changes.staged,
        unstaged: wt.changes.unstaged,
        branch: wt.branch ?? null,
        useAll: autoStageAll,
      });
      if (!message) {
        throw new AppError(ERROR_CODES.NOTHING_TO_COMMIT, '没有可提交的更改。');
      }
      generatedMessage = true;
    }

    if (autoStageAll) {
      if (wt.changes.staged.length === 0 && wt.changes.unstaged.length === 0) {
        throw new AppError(ERROR_CODES.NOTHING_TO_COMMIT, '没有可提交的更改。');
      }
      stage({ worktreePath: wt.path, all: true });
    } else if (wt.changes.staged.length === 0) {
      throw new AppError(ERROR_CODES.NOTHING_TO_COMMIT, '暂存区为空。');
    }

    commitCounter += 1;
    const newSha = makeMockSha(`mock-new-commit-${commitCounter}-${message}`);
    const lines = message.replaceAll('\r\n', '\n').split('\n');
    const subject = lines[0].trim();
    const body = lines.slice(1).join('\n').trim();

    for (const existing of repo.commits) {
      existing.refs = existing.refs.filter((r) => r.type !== 'head');
    }

    const committedFiles = wt.changes.staged.map((item) => ({
      status: item.status,
      path: item.path,
      origPath: item.origPath,
      existsInWorktree: item.status !== 'D',
    }));

    const newCommit = {
      sha: newSha,
      shortSha: newSha.slice(0, 7),
      parents: wt.headOid ? [wt.headOid] : [],
      refs: [{ type: 'head', name: wt.branch ?? 'HEAD', fullRef: wt.branch ? `refs/heads/${wt.branch}` : 'HEAD' }],
      authorName: 'Developer',
      authorEmail: 'dev@example.com',
      timestamp: 1795251200 + commitCounter * 60,
      subject,
      scopeTags: ['auto', 'all'],
      body,
      coAuthors: [],
      files: committedFiles,
    };

    repo.commits.unshift(newCommit);
    wt.headOid = newSha;
    wt.lastCommitSubject = subject;
    wt.lastCommitTime = newCommit.timestamp;
    repo.isUnborn = false;
    wt.changes.staged = [];
    if (wt.upstream) {
      wt.ahead += 1;
    }
    syncMainRepoMirror(repo, wt);

    return {
      revision: bump(),
      sha: newSha,
      message,
      generatedMessage,
    };
  };

  const fetch = (params = {}) => {
    const repo = findRepoByWorktreeOrId(params.worktreePath, params.repoId);
    if (repo.remotes.length === 0) {
      throw new AppError(ERROR_CODES.NO_REMOTE, 'No remote configured.');
    }
    repo.lastFetchedAt = Date.now();
    return { revision: bump(), lastFetchedAt: repo.lastFetchedAt };
  };

  const update = (params = {}) => {
    const { repo, wt } = findRepoAndWorktree(params.worktreePath);
    const strategy = params.strategy ?? 'merge';
    if (repo.remotes.length === 0) {
      throw new AppError(ERROR_CODES.NO_REMOTE, 'No remote configured.');
    }
    if (wt.changes.conflicted.length > 0 || wt.inProgressOp !== null) {
      throw new AppError(ERROR_CODES.CONFLICT_BLOCKED, 'Conflict in progress.');
    }
    if (repo.isUnborn || wt.isDetached || !wt.upstream) {
      throw new AppError(ERROR_CODES.INVALID_REQUEST, 'Branch cannot update without upstream.');
    }
    if (strategy === 'ff-only' && wt.ahead > 0 && wt.behind > 0) {
      throw new AppError(ERROR_CODES.NON_FAST_FORWARD, 'Cannot fast-forward diverged mock branch.');
    }
    const hadBehind = wt.behind > 0;
    if (wt.behind > 0) {
      const upstreamRefName = wt.upstream;
      const upstreamCommit = repo.commits.find((c) =>
        c.refs.some((r) => r.type === 'remote' && r.name === upstreamRefName),
      );
      if (upstreamCommit) {
        for (const existing of repo.commits) {
          existing.refs = existing.refs.filter((r) => r.type !== 'head');
        }
        upstreamCommit.refs.unshift({
          type: 'head',
          name: wt.branch,
          fullRef: `refs/heads/${wt.branch}`,
        });
        wt.headOid = upstreamCommit.sha;
      }
      wt.behind = 0;
    }
    syncMainRepoMirror(repo, wt);
    return {
      revision: bump(),
      outcome: hadBehind ? 'updated' : 'up-to-date',
      strategy,
      autoStashed: false,
    };
  };

  const pull = (params = {}) => {
    if (params.strategy !== undefined || params.autoStash !== undefined) {
      return update(params);
    }
    const res = update({ ...params, strategy: 'ff-only' });
    return { revision: res.revision };
  };

  const push = (params = {}) => {
    if (params.force || params.forceWithLease) {
      throw new AppError(ERROR_CODES.INVALID_REQUEST, 'Force push is disabled.');
    }
    const { repo, wt } = findRepoAndWorktree(params.worktreePath);
    if (repo.remotes.length === 0) {
      throw new AppError(ERROR_CODES.NO_REMOTE, 'No remote configured.');
    }
    if (repo.isUnborn || wt.isDetached || !wt.branch) {
      throw new AppError(ERROR_CODES.INVALID_REQUEST, 'Cannot push unborn or detached HEAD.');
    }

    const remoteName = wt.upstream
      ? wt.upstream.split('/')[0]
      : params.remote;

    if (!remoteName || !repo.remotes.includes(remoteName)) {
      throw new AppError(ERROR_CODES.INVALID_REQUEST, 'Valid remote is required to publish branch.');
    }

    if (!wt.upstream) {
      wt.upstream = `${remoteName}/${wt.branch}`;
    }

    const remoteFullName = `${remoteName}/${wt.branch}`;
    for (const c of repo.commits) {
      c.refs = c.refs.filter((r) => !(r.type === 'remote' && r.name === remoteFullName));
    }
    const headCommit = repo.commits.find((c) => c.sha === wt.headOid);
    if (headCommit) {
      headCommit.refs.push({
        type: 'remote',
        name: remoteFullName,
        fullRef: `refs/remotes/${remoteFullName}`,
      });
    }
    wt.ahead = 0;
    syncMainRepoMirror(repo, wt);
    return { revision: bump() };
  };

  const sync = (params = {}) => {
    const updateRes = update(params);
    if (updateRes.outcome === 'conflict') {
      return { ...updateRes, pushed: false };
    }
    const { wt } = findRepoAndWorktree(params.worktreePath);
    if (wt.ahead > 0) {
      const pushRes = push(params);
      return { ...updateRes, revision: pushRes.revision, pushed: true };
    }
    return { ...updateRes, pushed: false };
  };

  const getBranches = (params = {}) => {
    const { repo, wt } = findRepoAndWorktree(params.worktreePath, params.repoId);
    const worktreeByBranch = new Map();
    for (const item of repo.worktrees) {
      if (!item.prunable && !item.isDetached && item.branch) {
        worktreeByBranch.set(item.branch, item.path);
      }
    }
    const localNames = new Set(repo.localBranches.map((b) => b.name));
    return {
      baseBranch: repo.baseBranch,
      local: repo.localBranches.map((b) => ({
        ...b,
        isCurrent: b.name === wt.branch,
        checkedOutWorktreePath: worktreeByBranch.get(b.name) ?? null,
      })),
      remote: repo.remoteBranches.map((b) => ({
        ...b,
        matchingLocalBranch: localNames.has(b.shortName) ? b.shortName : null,
      })),
    };
  };

  const checkoutBranch = (params = {}) => {
    const { repo, wt } = findRepoAndWorktree(params.worktreePath);
    if (wt.changes.conflicted.length > 0 || wt.inProgressOp !== null) {
      throw new AppError(ERROR_CODES.CONFLICT_BLOCKED, 'Conflict in progress.');
    }
    if (params.isRemote) {
      const remoteRef = params.remoteRef ?? params.branch;
      const remoteObj = repo.remoteBranches.find((b) => b.name === remoteRef);
      if (!remoteObj) {
        throw new AppError(ERROR_CODES.INVALID_REQUEST, `Remote branch "${remoteRef}" not found.`);
      }
      const localName = params.localName ?? remoteObj.shortName;
      const occupier = repo.worktrees.find(
        (item) => !item.prunable && item.branch === localName && normalizeMockKey(item.path) !== normalizeMockKey(wt.path),
      );
      if (occupier) {
        throw new AppError(ERROR_CODES.BRANCH_IN_OTHER_WORKTREE, `Branch "${localName}" occupied.`, { detail: occupier.path });
      }
      let existingLocal = repo.localBranches.find((b) => b.name === localName);
      let createdTracking = false;
      if (existingLocal) {
        if (existingLocal.upstream !== remoteRef) {
          throw new AppError(ERROR_CODES.INVALID_REQUEST, `Local branch "${localName}" does not track "${remoteRef}".`);
        }
      } else {
        existingLocal = {
          name: localName,
          fullRef: `refs/heads/${localName}`,
          oid: remoteObj.oid,
          upstream: remoteRef,
          ahead: 0,
          behind: 0,
          lastCommitSubject: remoteObj.lastCommitSubject,
          lastCommitTime: remoteObj.lastCommitTime,
          isMergedIntoBase: false,
        };
        repo.localBranches.push(existingLocal);
        createdTracking = true;
      }
      wt.branch = localName;
      wt.headOid = existingLocal.oid;
      wt.upstream = remoteRef;
      wt.ahead = existingLocal.ahead;
      wt.behind = existingLocal.behind;
      syncMainRepoMirror(repo, wt);
      return { revision: bump(), branch: localName, createdTracking, remoteRef };
    }

    const branchName = params.branch;
    const localObj = repo.localBranches.find((b) => b.name === branchName);
    if (!localObj) {
      throw new AppError(ERROR_CODES.INVALID_REQUEST, `Branch "${branchName}" not found.`);
    }
    const occupier = repo.worktrees.find(
      (item) => !item.prunable && item.branch === branchName && normalizeMockKey(item.path) !== normalizeMockKey(wt.path),
    );
    if (occupier) {
      throw new AppError(ERROR_CODES.BRANCH_IN_OTHER_WORKTREE, `Branch "${branchName}" occupied.`, { detail: occupier.path });
    }
    wt.branch = localObj.name;
    wt.headOid = localObj.oid;
    wt.upstream = localObj.upstream;
    wt.ahead = localObj.ahead;
    wt.behind = localObj.behind;
    syncMainRepoMirror(repo, wt);
    return { revision: bump(), branch: branchName, createdTracking: false, remoteRef: null };
  };

  const createBranch = (params = {}) => {
    const { repo, wt } = findRepoAndWorktree(params.worktreePath);
    const name = params.name;
    if (typeof name !== 'string' || !name.trim() || name.startsWith('-') || /\s|\.\./.test(name)) {
      throw new AppError(ERROR_CODES.INVALID_REQUEST, `Invalid branch name "${name}".`);
    }
    if (repo.localBranches.some((b) => b.name === name)) {
      throw new AppError(ERROR_CODES.INVALID_REQUEST, `Branch "${name}" already exists.`);
    }
    const checkout = params.checkout ?? true;
    repo.localBranches.push({
      name,
      fullRef: `refs/heads/${name}`,
      oid: wt.headOid,
      upstream: null,
      ahead: 0,
      behind: 0,
      lastCommitSubject: wt.lastCommitSubject,
      lastCommitTime: wt.lastCommitTime,
      isMergedIntoBase: true,
    });
    if (checkout) {
      wt.branch = name;
      wt.upstream = null;
      wt.ahead = 0;
      wt.behind = 0;
      syncMainRepoMirror(repo, wt);
    }
    return { revision: bump(), branch: name, checkedOut: checkout };
  };

  const deleteBranch = (params = {}) => {
    const { repo, wt } = findRepoAndWorktree(params.worktreePath);
    const name = params.name;
    const force = Boolean(params.force);
    if (wt.branch === name) {
      throw new AppError(ERROR_CODES.INVALID_REQUEST, 'Cannot delete current branch.');
    }
    const occupier = repo.worktrees.find((item) => !item.prunable && item.branch === name);
    if (occupier) {
      throw new AppError(ERROR_CODES.BRANCH_IN_OTHER_WORKTREE, 'Branch is checked out in another worktree.', { detail: occupier.path });
    }
    const idx = repo.localBranches.findIndex((b) => b.name === name);
    if (idx === -1) {
      throw new AppError(ERROR_CODES.INVALID_REQUEST, `Branch "${name}" not found.`);
    }
    if (!force && !repo.localBranches[idx].isMergedIntoBase) {
      throw new AppError(ERROR_CODES.BRANCH_NOT_MERGED, `Branch "${name}" is not fully merged.`);
    }
    repo.localBranches.splice(idx, 1);
    return { revision: bump(), deleted: name, forced: force };
  };

  const mergeBranch = (params = {}) => {
    const { repo, wt } = findRepoAndWorktree(params.worktreePath);
    if (wt.changes.conflicted.length > 0 || wt.inProgressOp !== null) {
      throw new AppError(ERROR_CODES.CONFLICT_BLOCKED, 'Conflict in progress.');
    }
    const sourceRef = params.sourceRef;
    if (typeof sourceRef !== 'string' || !sourceRef.trim()) {
      throw new AppError(ERROR_CODES.INVALID_REQUEST, 'sourceRef is required.');
    }
    if (sourceRef.includes('conflict')) {
      const conflictPath = 'src/组件/中文面板.js';
      wt.changes.conflicted = [
        {
          path: conflictPath,
          origPath: null,
          status: 'UU',
          fileUri: buildMockFileUri(wt.path, conflictPath),
        },
      ];
      wt.inProgressOp = { type: 'merge', targetSha: makeMockSha('mock-conflict-demo') };
      syncMainRepoMirror(repo, wt);
      return {
        revision: bump(),
        outcome: 'conflict',
        operation: 'merge',
        conflictedFiles: [conflictPath],
      };
    }
    return {
      revision: bump(),
      outcome: params.noFf ? 'merged' : 'fast-forward',
    };
  };

  const cherryPickCommit = (params = {}) => {
    const { repo, wt, target } = findMockCommit(params);
    if (wt.changes.conflicted.length > 0 || wt.inProgressOp !== null) {
      throw new AppError(ERROR_CODES.CONFLICT_BLOCKED, 'Conflict in progress.');
    }
    if (target.parents.length > 1) {
      throw new AppError(ERROR_CODES.INVALID_REQUEST, 'Merge commits cannot be cherry-picked.');
    }
    syncMainRepoMirror(repo, wt);
    return { revision: bump(), outcome: 'applied' };
  };

  const continueConflict = (params = {}) => {
    const { repo, wt } = findRepoAndWorktree(params.worktreePath);
    if (wt.inProgressOp?.type === 'stash-pop') {
      throw new AppError(ERROR_CODES.INVALID_REQUEST, 'stash-pop cannot be continued.');
    }
    if (!wt.inProgressOp) {
      throw new AppError(ERROR_CODES.NO_CONFLICT_IN_PROGRESS, 'No conflict in progress.');
    }
    if (wt.changes.conflicted.length > 0) {
      throw new AppError(ERROR_CODES.CONFLICT_BLOCKED, 'Unresolved conflicts remain.');
    }
    const op = wt.inProgressOp.type;
    wt.inProgressOp = null;
    syncMainRepoMirror(repo, wt);
    return { revision: bump(), outcome: 'completed', operation: op };
  };

  const abortConflict = (params = {}) => {
    const { repo, wt } = findRepoAndWorktree(params.worktreePath);
    if (wt.inProgressOp?.type === 'stash-pop') {
      throw new AppError(ERROR_CODES.INVALID_REQUEST, 'stash-pop cannot be aborted.');
    }
    if (!wt.inProgressOp) {
      throw new AppError(ERROR_CODES.NO_CONFLICT_IN_PROGRESS, 'No conflict in progress.');
    }
    const op = wt.inProgressOp.type;
    wt.changes.conflicted = [];
    wt.inProgressOp = null;
    syncMainRepoMirror(repo, wt);
    return { revision: bump(), outcome: 'aborted', operation: op };
  };

  const resolveConflictWithAi = (params = {}) => {
    const { wt } = findRepoAndWorktree(params.worktreePath);
    const conflictedFiles = wt.changes.conflicted.map((c) => c.path);
    if (conflictedFiles.length === 0 && !wt.inProgressOp) {
      throw new AppError(ERROR_CODES.NO_CONFLICT_IN_PROGRESS, 'No conflict in progress.');
    }
    const prompt = buildConflictResolvePrompt({
      worktreePath: wt.path,
      branch: wt.branch,
      operation: wt.inProgressOp?.type ?? 'conflict',
      conflictedFiles,
      locale: params.locale ?? 'zh-CN',
    });
    return {
      mode: 'clipboard_fallback',
      prompt,
      reason: 'MOCK_FIXTURE',
    };
  };

  const dismissStash = (params = {}) => {
    const { repo, wt } = findRepoAndWorktree(params.worktreePath);
    if (wt.inProgressOp?.type === 'stash-pop') {
      wt.inProgressOp = null;
    }
    wt.hasAutoStash = false;
    syncMainRepoMirror(repo, wt);
    return { revision: bump(), dismissed: true };
  };

  const removeWorktree = (params = {}) => {
    const { repo } = findRepoAndWorktree(params.worktreePath);
    const targetKey = normalizeMockKey(params.targetWorktreePath);
    const idx = repo.worktrees.findIndex((item) => normalizeMockKey(item.path) === targetKey);
    if (idx === -1) {
      throw new AppError(ERROR_CODES.NO_REPOSITORY, 'Worktree not found.');
    }
    const target = repo.worktrees[idx];
    const classified = classifyMockWt(target, repo.baseBranch);
    if (!classified.canRemove) {
      throw new AppError(
        classified.dirtyCount > 0 || classified.conflictedCount > 0
          ? ERROR_CODES.WORKTREE_NOT_CLEAN
          : ERROR_CODES.INVALID_REQUEST,
        'Worktree cannot be safely removed.',
      );
    }
    repo.worktrees.splice(idx, 1);
    let deletedBranch = null;
    const warnings = [];
    if (params.deleteBranch && target.branch && target.branch !== repo.baseBranch) {
      const bIdx = repo.localBranches.findIndex((b) => b.name === target.branch);
      if (bIdx !== -1 && repo.localBranches[bIdx].isMergedIntoBase) {
        repo.localBranches.splice(bIdx, 1);
        deletedBranch = target.branch;
      } else {
        warnings.push(`Branch "${target.branch}" could not be safely deleted.`);
      }
    }
    return {
      revision: bump(),
      removedPath: target.path,
      deletedBranch,
      warnings,
    };
  };

  const pruneWorktrees = (params = {}) => {
    const { repo } = findRepoAndWorktree(params.worktreePath);
    repo.worktrees = repo.worktrees.filter((item) => !item.prunable);
    return { revision: bump(), pruned: true };
  };

  const getPowertoolsStatus = () => ({
    status: 'not_installed',
    installed: false,
    version: null,
    supportsComposerGitBar: false,
    pluginEnabled: null,
    composerGitBarEnabled: false,
    settingsReadable: false,
    checkedAt: 1795251200000,
  });

  const getPluginUpdateStatus = () => ({
    status: 'current',
    currentVersion: '0.1.0',
    latestVersion: '0.1.0',
    releaseTag: 'v0.1.0',
    releaseUrl: 'https://github.com/Ive4/antigravity-git-worktree/releases/tag/v0.1.0',
    releaseNotes: '',
    publishedAt: null,
    repo: 'Ive4/antigravity-git-worktree',
    isLinkedInstall: false,
    canInstall: false,
    installBlockedReason: null,
    bundleAsset: null,
    checksumUrl: null,
    nativeAsset: null,
    errorMessage: null,
    bootId: 'mock-boot-id',
    checkedAt: 1795251200000,
  });

  const applyPluginUpdate = () => {
    throw new AppError(ERROR_CODES.INVALID_REQUEST, 'Plugin self-update is disabled in mock fixture mode.', {
      statusCode: 409,
    });
  };

  const batchCheckout = (params = {}) => {
    const branch = typeof params.branch === 'string' ? params.branch.trim() : '';
    if (!branch) {
      throw new AppError(ERROR_CODES.INVALID_REQUEST, 'branch must be a non-empty string.');
    }
    const targetPaths = Array.isArray(params.worktreePaths) && params.worktreePaths.length > 0
      ? new Set(params.worktreePaths.map(normalizeMockKey))
      : null;

    const targetRepos = targetPaths
      ? repositories.filter((r) => targetPaths.has(normalizeMockKey(r.worktreePath)))
      : repositories;

    const results = [];
    const summary = { switched: 0, already: 0, skipped: 0, failed: 0 };

    for (const repo of targetRepos) {
      if (repo.isBare) {
        results.push({ repoId: repo.id, repoName: repo.name, worktreePath: repo.worktreePath, outcome: 'skipped', reason: 'bare' });
        summary.skipped += 1;
        continue;
      }
      const convWt = repo.worktrees.find((wt) => wt.isConversation) ?? repo.worktrees[0];
      if (convWt && (convWt.changes.conflicted.length > 0 || convWt.inProgressOp !== null)) {
        results.push({
          repoId: repo.id,
          repoName: repo.name,
          worktreePath: repo.worktreePath,
          outcome: 'failed',
          code: ERROR_CODES.CONFLICT_BLOCKED,
          message: 'Conflict in progress.',
        });
        summary.failed += 1;
        continue;
      }
      try {
        const localMatch = repo.localBranches.find((b) => b.name === branch);
        if (localMatch) {
          if (repo.branch === branch) {
            results.push({ repoId: repo.id, repoName: repo.name, worktreePath: repo.worktreePath, outcome: 'already' });
            summary.already += 1;
            continue;
          }
          const occupied = repo.worktrees.some((wt) => !wt.prunable && wt.branch === branch && normalizeMockKey(wt.path) !== normalizeMockKey(repo.worktreePath));
          if (occupied) {
            results.push({ repoId: repo.id, repoName: repo.name, worktreePath: repo.worktreePath, outcome: 'skipped', reason: 'occupied_in_worktree' });
            summary.skipped += 1;
            continue;
          }
          checkoutBranch({ worktreePath: repo.worktreePath, branch, isRemote: false });
          results.push({ repoId: repo.id, repoName: repo.name, worktreePath: repo.worktreePath, outcome: 'switched' });
          summary.switched += 1;
          continue;
        }
        const remoteMatch = repo.remoteBranches.find((r) => r.shortName === branch);
        if (!remoteMatch) {
          results.push({ repoId: repo.id, repoName: repo.name, worktreePath: repo.worktreePath, outcome: 'skipped', reason: 'not_found' });
          summary.skipped += 1;
          continue;
        }
        checkoutBranch({
          worktreePath: repo.worktreePath,
          isRemote: true,
          localName: branch,
          remoteRef: remoteMatch.name,
        });
        results.push({ repoId: repo.id, repoName: repo.name, worktreePath: repo.worktreePath, outcome: 'switched', fromRemote: remoteMatch.name });
        summary.switched += 1;
      } catch (error) {
        const code = error instanceof AppError ? error.code : ERROR_CODES.UNKNOWN_ERROR;
        const message = error instanceof Error ? error.message : String(error);
        results.push({
          repoId: repo.id,
          repoName: repo.name,
          worktreePath: repo.worktreePath,
          outcome: 'failed',
          code,
          message,
        });
        summary.failed += 1;
      }
    }

    return { branch, results, summary, revision: currentRevision() };
  };

  const batchUpdate = (params = {}) => {
    const strategy = params.strategy ?? 'merge';
    const autoStash = params.autoStash !== false;
    const targetPaths = Array.isArray(params.worktreePaths) && params.worktreePaths.length > 0
      ? new Set(params.worktreePaths.map(normalizeMockKey))
      : null;

    const targetRepos = targetPaths
      ? repositories.filter((r) => targetPaths.has(normalizeMockKey(r.worktreePath)))
      : repositories;

    const results = [];
    const summary = { updated: 0, upToDate: 0, conflict: 0, skipped: 0, failed: 0 };

    for (const repo of targetRepos) {
      if (repo.isBare) {
        results.push({ repoId: repo.id, repoName: repo.name, worktreePath: repo.worktreePath, outcome: 'skipped', reason: 'bare' });
        summary.skipped += 1;
        continue;
      }
      const convWt = repo.worktrees.find((wt) => wt.isConversation) ?? repo.worktrees[0];
      if (convWt && (convWt.changes.conflicted.length > 0 || convWt.inProgressOp !== null)) {
        results.push({ repoId: repo.id, repoName: repo.name, worktreePath: repo.worktreePath, outcome: 'skipped', reason: 'conflict' });
        summary.skipped += 1;
        continue;
      }
      if (!convWt?.upstream) {
        results.push({ repoId: repo.id, repoName: repo.name, worktreePath: repo.worktreePath, outcome: 'skipped', reason: 'no_upstream' });
        summary.skipped += 1;
        continue;
      }
      try {
        const res = update({ worktreePath: convWt.path, strategy, autoStash });
        if (res.outcome === 'conflict') summary.conflict += 1;
        else if (res.outcome === 'updated') summary.updated += 1;
        else summary.upToDate += 1;
        results.push({
          repoId: repo.id,
          repoName: repo.name,
          worktreePath: repo.worktreePath,
          outcome: res.outcome,
          autoStashed: Boolean(res.autoStashed),
          ...(res.operation ? { operation: res.operation } : {}),
        });
      } catch (error) {
        const code = error instanceof AppError ? error.code : ERROR_CODES.UNKNOWN_ERROR;
        const message = error instanceof Error ? error.message : String(error);
        results.push({
          repoId: repo.id,
          repoName: repo.name,
          worktreePath: repo.worktreePath,
          outcome: 'failed',
          code,
          message,
        });
        summary.failed += 1;
      }
    }

    return { results, summary, revision: currentRevision() };
  };

  const escapeMockRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  const matchesMockIgnorePattern = (filePath, pattern) => {
    const cleanPath = String(filePath ?? '').replaceAll('\\', '/');
    if (!pattern) return false;
    if (pattern.endsWith('/')) {
      return cleanPath.startsWith(pattern);
    }
    if (pattern.startsWith('*.')) {
      return cleanPath.toLowerCase().endsWith(pattern.slice(1).toLowerCase());
    }
    const regex = new RegExp(`^${escapeMockRegex(pattern).replace(/\\\*/g, '.*')}$`);
    return regex.test(cleanPath) || cleanPath.endsWith(`/${pattern}`);
  };

  const normalizeMockIgnorePattern = (rawPattern) => {
    if (typeof rawPattern !== 'string' || /[\x00-\x1f\x7f\r\n]/.test(rawPattern)) {
      throw new AppError(ERROR_CODES.INVALID_REQUEST, 'Ignore pattern must be a single-line string without control characters.');
    }
    const trimmed = rawPattern.trim();
    if (!trimmed) {
      throw new AppError(ERROR_CODES.INVALID_REQUEST, 'Ignore pattern cannot be empty.');
    }
    let normalized = trimmed.replaceAll('\\', '/');
    if (normalized.length > 2 && normalized.startsWith('./')) {
      normalized = normalized.slice(2);
    }
    return normalized;
  };

  const buildMockRepoOverview = (repo, maxPreviewFiles) => {
    if (repo.isBare) {
      return {
        id: repo.id,
        name: repo.name,
        worktreePath: repo.worktreePath,
        isBare: true,
        branch: repo.branch,
        isDetached: repo.isDetached,
        headOid: repo.headOid,
        upstream: null,
        ahead: 0,
        behind: 0,
        conflictedCount: 0,
        stagedCount: 0,
        unstagedCount: 0,
        untrackedCount: 0,
        dirtyCount: 0,
        hasConflict: false,
        truncated: false,
        previewFiles: [],
        previewTruncated: false,
        error: null,
      };
    }

    const wt = repo.worktrees.find((item) => item.isConversation) ?? repo.worktrees[0];
    const changes = wt?.changes ?? { conflicted: [], staged: [], unstaged: [] };
    const uniqueByPath = new Map();
    const pushEntry = (item, group, priority) => {
      if (!item?.path) return;
      const untracked = group === 'unstaged' && Boolean(item.untracked);
      const entry = {
        path: item.path,
        origPath: item.origPath ?? null,
        status: group === 'conflicted' ? '!' : (untracked ? 'U' : (item.status || 'M')),
        group,
        untracked,
        tracked: !untracked,
        fileUri: item.fileUri ?? null,
        priority,
      };
      const existing = uniqueByPath.get(item.path);
      if (!existing || priority < existing.priority) {
        uniqueByPath.set(item.path, entry);
      }
    };
    for (const item of changes.conflicted) pushEntry(item, 'conflicted', 0);
    for (const item of changes.staged) pushEntry(item, 'staged', 1);
    for (const item of changes.unstaged) pushEntry(item, 'unstaged', 2);

    const uniqueFiles = [...uniqueByPath.values()].map(({ priority: _priority, ...rest }) => rest);
    const previewFiles = uniqueFiles.slice(0, maxPreviewFiles);
    const upstream = wt?.upstream ?? null;
    return {
      id: repo.id,
      name: repo.name,
      worktreePath: repo.worktreePath,
      isBare: false,
      branch: wt?.branch ?? repo.branch,
      isDetached: Boolean(wt?.isDetached ?? repo.isDetached),
      headOid: wt?.headOid ?? repo.headOid,
      upstream,
      ahead: upstream ? Math.max(0, Number(wt?.ahead ?? 0) || 0) : 0,
      behind: upstream ? Math.max(0, Number(wt?.behind ?? 0) || 0) : 0,
      conflictedCount: changes.conflicted.length,
      stagedCount: changes.staged.length,
      unstagedCount: changes.unstaged.length,
      untrackedCount: changes.unstaged.filter((item) => Boolean(item.untracked)).length,
      dirtyCount: uniqueFiles.length,
      hasConflict: changes.conflicted.length > 0,
      truncated: false,
      previewFiles,
      previewTruncated: uniqueFiles.length > maxPreviewFiles,
      error: null,
    };
  };

  const getReposOverview = (params = {}) => {
    const rawLimit = params.maxPreviewFiles ?? 20;
    const maxPreviewFiles = Number.isInteger(rawLimit) && rawLimit > 0 ? Math.min(50, rawLimit) : 20;
    const targetPaths = Array.isArray(params.worktreePaths) && params.worktreePaths.length > 0
      ? new Set(params.worktreePaths.map(normalizeMockKey))
      : null;
    const selected = targetPaths
      ? repositories.filter((repo) => targetPaths.has(normalizeMockKey(repo.worktreePath)))
      : repositories;
    return {
      repos: selected.map((repo) => buildMockRepoOverview(repo, maxPreviewFiles)),
      fetchedAt: Date.now(),
    };
  };

  const getRepoIgnoreSet = (repoId, target) => {
    const key = `${repoId}|${target}`;
    let rules = mockIgnoreRules.get(key);
    if (!rules) {
      rules = new Set();
      mockIgnoreRules.set(key, rules);
    }
    return rules;
  };

  const ignorePattern = (params = {}) => {
    const { repo, wt } = findRepoAndWorktree(params.worktreePath);
    const pattern = normalizeMockIgnorePattern(params.pattern);
    const target = params.target ?? '.gitignore';
    if (target !== '.gitignore' && target !== '.git/info/exclude') {
      throw new AppError(ERROR_CODES.INVALID_REQUEST, `Invalid ignore target "${String(target)}".`);
    }
    const untrackPaths = Array.isArray(params.untrackPaths)
      ? params.untrackPaths.map(validateMockRelativePath)
      : [];

    for (const relPath of untrackPaths) {
      if (wt.changes.conflicted.some((item) => item.path === relPath)) {
        throw new AppError(ERROR_CODES.CONFLICT_BLOCKED, '存在未解决冲突的文件，无法忽略并停止跟踪。');
      }
    }

    const rules = getRepoIgnoreSet(repo.id, target);
    const createdFile = rules.size === 0;
    const alreadyExists = rules.has(pattern);
    if (!alreadyExists) {
      rules.add(pattern);
    }

    const untrackSet = new Set(untrackPaths);
    const removedStaged = [];
    const removedUnstaged = [];
    const untrackedPaths = [];

    for (const item of wt.changes.staged) {
      if (untrackSet.has(item.path) || matchesMockIgnorePattern(item.path, pattern)) {
        if (untrackSet.has(item.path)) {
          removedStaged.push({ ...item });
          if (!untrackedPaths.includes(item.path)) untrackedPaths.push(item.path);
        }
      }
    }
    wt.changes.staged = wt.changes.staged.filter((item) => !removedStaged.some((r) => r.path === item.path));

    for (const item of wt.changes.unstaged) {
      const hitRule = matchesMockIgnorePattern(item.path, pattern);
      const hitUntrack = untrackSet.has(item.path);
      if ((item.untracked && hitRule) || (!item.untracked && hitUntrack)) {
        removedUnstaged.push({ ...item });
        if (!item.untracked && !untrackedPaths.includes(item.path)) {
          untrackedPaths.push(item.path);
        }
      }
    }
    wt.changes.unstaged = wt.changes.unstaged.filter((item) => !removedUnstaged.some((r) => r.path === item.path));

    for (const relPath of untrackPaths) {
      const existsInCommit = repo.commits.some((commit) => commit.files.some((f) => f.path === relPath));
      if (existsInCommit && !untrackedPaths.includes(relPath)) {
        untrackedPaths.push(relPath);
      }
    }

    const undoKey = `${repo.id}|${target}|${pattern}`;
    mockIgnoreUndo.set(undoKey, {
      wtPath: wt.path,
      staged: removedStaged,
      unstaged: removedUnstaged,
    });
    syncMainRepoMirror(repo, wt);
    return {
      pattern,
      target,
      added: !alreadyExists,
      alreadyExists,
      createdFile: !alreadyExists && createdFile,
      untrackedPaths,
      revision: bump(),
    };
  };

  const unignorePattern = (params = {}) => {
    const { repo, wt } = findRepoAndWorktree(params.worktreePath);
    const pattern = normalizeMockIgnorePattern(params.pattern);
    const target = params.target ?? '.gitignore';
    if (target !== '.gitignore' && target !== '.git/info/exclude') {
      throw new AppError(ERROR_CODES.INVALID_REQUEST, `Invalid ignore target "${String(target)}".`);
    }
    const retrackPaths = Array.isArray(params.retrackPaths)
      ? params.retrackPaths.map(validateMockRelativePath)
      : [];

    const rules = getRepoIgnoreSet(repo.id, target);
    const removed = rules.delete(pattern);

    const undoKey = `${repo.id}|${target}|${pattern}`;
    const saved = mockIgnoreUndo.get(undoKey);
    if (saved) {
      for (const item of saved.staged) {
        if (!wt.changes.staged.some((existing) => existing.path === item.path)) {
          wt.changes.staged.push(item);
        }
      }
      for (const item of saved.unstaged) {
        if (!wt.changes.unstaged.some((existing) => existing.path === item.path)) {
          wt.changes.unstaged.push(item);
        }
      }
      mockIgnoreUndo.delete(undoKey);
    }
    syncMainRepoMirror(repo, wt);
    return {
      pattern,
      target,
      removed,
      retrackedPaths: retrackPaths,
      revision: bump(),
    };
  };

  const runMockBatchCommit = ({ targets, message = '', autoGenerateMessage = true, push = false }) => {
    if (typeof message !== 'string') {
      throw new AppError(ERROR_CODES.INVALID_REQUEST, 'message must be a string.');
    }
    if (!message.trim() && !autoGenerateMessage) {
      throw new AppError(ERROR_CODES.EMPTY_COMMIT_MESSAGE, '提交说明不能为空。');
    }

    const results = [];
    const summary = {
      committed: 0,
      pushed: 0,
      pushFailed: 0,
      pushSkipped: 0,
      clean: 0,
      skipped: 0,
      failed: 0,
    };

    for (const target of targets) {
      const { repo, wt, id, name } = target;
      if (!repo || repo.isBare) {
        results.push({ id, repoId: repo?.id ?? id, name, worktreePath: null, outcome: 'skipped', reason: 'bare' });
        summary.skipped += 1;
        continue;
      }
      if (!wt || wt.prunable) {
        results.push({ id, repoId: repo.id, name, worktreePath: wt?.path ?? null, outcome: 'skipped', reason: 'prunable' });
        summary.skipped += 1;
        continue;
      }
      if ((wt.changes?.conflicted?.length ?? 0) > 0 || wt.inProgressOp !== null) {
        results.push({ id, repoId: repo.id, name, worktreePath: wt.path, outcome: 'skipped', reason: 'conflict' });
        summary.skipped += 1;
        continue;
      }
      if (wt.isDetached) {
        results.push({ id, repoId: repo.id, name, worktreePath: wt.path, outcome: 'skipped', reason: 'detached' });
        summary.skipped += 1;
        continue;
      }
      if ((wt.changes?.staged?.length ?? 0) === 0 && (wt.changes?.unstaged?.length ?? 0) === 0) {
        results.push({ id, repoId: repo.id, name, worktreePath: wt.path, outcome: 'skipped', reason: 'clean' });
        summary.clean += 1;
        summary.skipped += 1;
        continue;
      }

      const customMsg = message.trim();
      const res = commit({
        worktreePath: wt.path,
        message: customMsg,
        autoStageAll: true,
        autoGenerateMessage: !customMsg,
      });
      summary.committed += 1;
      const entry = {
        id,
        repoId: repo.id,
        name,
        branch: wt.branch ?? null,
        worktreePath: wt.path,
        outcome: 'committed',
        sha: res.sha,
        message: res.message,
        generatedMessage: Boolean(res.generatedMessage),
      };
      if (push) {
        if (wt.upstream || repo.remotes.length === 1) {
          if (!wt.upstream && repo.remotes.length === 1) {
            wt.upstream = `${repo.remotes[0]}/${wt.branch}`;
            entry.published = true;
          } else {
            entry.published = false;
          }
          wt.ahead = 0;
          syncMainRepoMirror(repo, wt);
          entry.pushed = true;
          summary.pushed += 1;
        } else {
          entry.pushed = false;
          entry.pushSkippedReason = repo.remotes.length === 0 ? 'no_remote' : 'multiple_remotes';
          summary.pushSkipped += 1;
        }
      }
      results.push(entry);
    }

    return { results, summary, revision: currentRevision() };
  };

  const batchCommitRepos = (params = {}) => {
    const requestedPaths = Array.isArray(params.worktreePaths) && params.worktreePaths.length > 0
      ? new Set(params.worktreePaths.map(normalizeMockKey))
      : null;
    const targets = state.repositories
      .filter((repo) => !requestedPaths || (repo.worktreePath && requestedPaths.has(normalizeMockKey(repo.worktreePath))))
      .map((repo) => ({
        repo,
        wt: repo.worktrees?.find((item) => item.isConversation) ?? repo.worktrees?.[0] ?? null,
        id: repo.id,
        name: repo.name || repo.id,
      }));
    return runMockBatchCommit({
      targets,
      message: params.message ?? '',
      autoGenerateMessage: params.autoGenerateMessage ?? true,
      push: Boolean(params.push),
    });
  };

  const batchCommitWorktrees = (params = {}) => {
    const { repo } = findRepoAndWorktree(params.worktreePath);
    const requestedPaths = Array.isArray(params.worktreePaths) && params.worktreePaths.length > 0
      ? new Set(params.worktreePaths.map(normalizeMockKey))
      : null;
    const targets = (repo.worktrees ?? [])
      .filter((wt) => !requestedPaths || (wt.path && requestedPaths.has(normalizeMockKey(wt.path))))
      .map((wt) => ({
        repo,
        wt,
        id: wt.path,
        name: wt.branch || path.basename(wt.path),
      }));
    return runMockBatchCommit({
      targets,
      message: params.message ?? '',
      autoGenerateMessage: params.autoGenerateMessage ?? true,
      push: Boolean(params.push),
    });
  };

  const optimizeGitRepo = (params = {}) => {
    const { repo } = findRepoAndWorktree(params.worktreePath, params.repoId);
    mockFsmonitorByRepo.set(repo.id, true);
    return {
      fsmonitorEnabled: true,
      untrackedCacheEnabled: true,
      revision: bump(),
    };
  };

  return {
    reset,
    getSnapshot,
    getCommitDetail,
    getCommitStats,
    stage,
    unstage,
    discard,
    generateCommitMessage,
    commit,
    fetch,
    pull,
    push,
    sync,
    update,
    getBranches,
    checkoutBranch,
    createBranch,
    deleteBranch,
    mergeBranch,
    cherryPickCommit,
    continueConflict,
    abortConflict,
    resolveConflictWithAi,
    dismissStash,
    removeWorktree,
    pruneWorktrees,
    getReposOverview,
    ignorePattern,
    unignorePattern,
    batchCheckout,
    batchCommitRepos,
    batchCommitWorktrees,
    batchUpdate,
    getPowertoolsStatus,
    getPluginUpdateStatus,
    applyPluginUpdate,
    optimizeGitRepo,
  };
}
