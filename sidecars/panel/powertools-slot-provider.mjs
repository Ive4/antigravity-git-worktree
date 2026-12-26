import fs from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { discoverRepositories, isPathInside, toFileUri, toPathKey } from './backend/discovery.mjs';
import { commitChanges, fetchRepository, pushBranch } from './backend/git-mutations.mjs';
import { queryBranches, queryReposOverview } from './backend/git-queries.mjs';
import {
  batchCommitWorktrees,
  checkoutBranch,
  listDiscoveredWorktrees,
  updateBranch,
} from './backend/git-workbench-mutations.mjs';
import { resolveSharedHostFocusPath, writeHostFocusRequest } from './backend/host-focus.mjs';
import { DEFAULT_PREFERENCES, resolveSharedHostPrefsPath } from './backend/preferences.mjs';
import { createRustReadEngine } from './backend/rust-engine.mjs';

const VALID_STRATEGIES = new Set(['merge', 'rebase', 'ff-only']);
const PANEL_DIR = path.dirname(fileURLToPath(import.meta.url));
const INITIAL_CWD = process.cwd();

function isZhLanguage(lang) {
  return typeof lang !== 'string' || !lang.trim() || lang.trim().toLowerCase().startsWith('zh');
}

function formatBranchDisplay(item) {
  if (!item) return '';
  if (item.isDetached) {
    return item.headOid ? `detached @${String(item.headOid).slice(0, 7)}` : 'detached';
  }
  return item.branch || '';
}

function repoDisplayName(repo, overview) {
  if (overview?.isWorktree || repo?.isWorktree) {
    return path.basename(repo?.worktreePath || overview?.worktreePath || '') || overview?.name || repo?.name || 'worktree';
  }
  return overview?.name || repo?.name || path.basename(repo?.worktreePath || '') || 'repo';
}

function sanitizePrefs(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    ...DEFAULT_PREFERENCES,
    defaultUpdateStrategy: VALID_STRATEGIES.has(src.defaultUpdateStrategy)
      ? src.defaultUpdateStrategy
      : DEFAULT_PREFERENCES.defaultUpdateStrategy,
    autoStashOnUpdate: typeof src.autoStashOnUpdate === 'boolean'
      ? src.autoStashOnUpdate
      : DEFAULT_PREFERENCES.autoStashOnUpdate,
    hostOverviewEnabled: typeof src.hostOverviewEnabled === 'boolean'
      ? src.hostOverviewEnabled
      : DEFAULT_PREFERENCES.hostOverviewEnabled,
    hostComposerEnabled: typeof src.hostComposerEnabled === 'boolean'
      ? src.hostComposerEnabled
      : DEFAULT_PREFERENCES.hostComposerEnabled,
    hostQuickActionsEnabled: typeof src.hostQuickActionsEnabled === 'boolean'
      ? src.hostQuickActionsEnabled
      : DEFAULT_PREFERENCES.hostQuickActionsEnabled,
  };
}

async function readPrefsFromPaths(candidates) {
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      const rawText = await fs.readFile(candidate, 'utf8');
      return sanitizePrefs(JSON.parse(rawText));
    } catch {
      // Missing or invalid prefs falls back to next candidate / defaults.
    }
  }
  return sanitizePrefs(null);
}

function summarizeOverviews(overviews) {
  let conflictedFiles = 0;
  let dirtyFiles = 0;
  let dirtyRepos = 0;
  let ahead = 0;
  let behind = 0;
  let aheadRepos = 0;
  let behindRepos = 0;
  let unpublishedRepos = 0;
  let cleanRepos = 0;
  let pullableRepos = 0;
  let pushableRepos = 0;
  let committableRepos = 0;

  for (const ov of overviews) {
    if (!ov || ov.isBare) continue;
    const c = Math.max(0, Number(ov.conflictedCount) || 0);
    const d = Math.max(0, Number(ov.dirtyCount) || 0);
    const hasUpstream = Boolean(ov.upstream);
    const ah = hasUpstream ? Math.max(0, Number(ov.ahead) || 0) : 0;
    const bh = hasUpstream ? Math.max(0, Number(ov.behind) || 0) : 0;

    conflictedFiles += c;
    dirtyFiles += d;
    if (d > 0) dirtyRepos += 1;
    if (d > 0 && c === 0) committableRepos += 1;
    ahead += ah;
    behind += bh;
    if (ah > 0) aheadRepos += 1;
    if (bh > 0) behindRepos += 1;
    if (!ov.isDetached && !hasUpstream) unpublishedRepos += 1;
    if (hasUpstream && c === 0) pullableRepos += 1;
    if (!ov.isDetached && c === 0 && (ah > 0 || !hasUpstream)) pushableRepos += 1;
    if (c === 0 && d === 0 && hasUpstream && ah === 0 && bh === 0) cleanRepos += 1;
  }

  return {
    totalRepos: overviews.length,
    conflictedFiles,
    dirtyFiles,
    dirtyRepos,
    committableRepos,
    ahead,
    behind,
    aheadRepos,
    behindRepos,
    unpublishedRepos,
    pullableRepos,
    pushableRepos,
    cleanRepos,
  };
}

function buildHeaderSummaryBadge(summary, isZh) {
  if (summary.conflictedFiles > 0) {
    return {
      badge: isZh ? `冲突 ${summary.conflictedFiles}` : `${summary.conflictedFiles} conflict`,
      badgeTone: 'critical',
    };
  }
  if (summary.dirtyFiles > 0) {
    return {
      badge: isZh
        ? (summary.dirtyRepos > 1 ? `未提交 ${summary.dirtyFiles} (${summary.dirtyRepos}仓)` : `未提交 ${summary.dirtyFiles}`)
        : `${summary.dirtyFiles} dirty`,
      badgeTone: 'warning',
    };
  }
  if (summary.ahead > 0 || summary.behind > 0) {
    const bits = [];
    if (summary.ahead > 0) bits.push(`↑${summary.ahead}`);
    if (summary.behind > 0) bits.push(`↓${summary.behind}`);
    return { badge: bits.join(' '), badgeTone: 'active' };
  }
  if (summary.unpublishedRepos > 0) {
    return { badge: isZh ? '未发布' : 'Unpublished', badgeTone: 'neutral' };
  }
  return {
    badge: isZh ? '已同步' : 'Synced',
    badgeTone: 'ok',
  };
}

function computeRowStatus(ov, isWorktree, isZh) {
  const parts = [];
  if (isWorktree) {
    parts.push(isZh ? '工作树' : 'Worktree');
  }
  if (ov.error) {
    parts.push(isZh ? `读取失败: ${String(ov.error)}` : `Error: ${String(ov.error)}`);
    return { iconTone: 'error', statusText: parts.join(' / ') };
  }
  const conflicted = Math.max(0, Number(ov.conflictedCount) || 0);
  const dirty = Math.max(0, Number(ov.dirtyCount) || 0);
  const staged = Math.max(0, Number(ov.stagedCount) || 0);
  const unstaged = Math.max(0, Number(ov.unstagedCount) || 0);
  const untracked = Math.max(0, Number(ov.untrackedCount) || 0);
  const hasUpstream = Boolean(ov.upstream);
  const ahead = hasUpstream ? Math.max(0, Number(ov.ahead) || 0) : 0;
  const behind = hasUpstream ? Math.max(0, Number(ov.behind) || 0) : 0;

  if (conflicted > 0) {
    parts.push(isZh ? `冲突 ${conflicted}` : `${conflicted} conflict`);
  }
  if (dirty > 0) {
    const detail = isZh
      ? `已暂存 ${staged} / 未暂存 ${unstaged} / 未跟踪 ${untracked}`
      : `Staged ${staged} / Unstaged ${unstaged} / Untracked ${untracked}`;
    parts.push(isZh ? `未提交 ${dirty} (${detail})` : `${dirty} dirty (${detail})`);
  }
  if (ahead > 0) {
    parts.push(isZh ? `未推 ↑${ahead}` : `↑${ahead}`);
  }
  if (behind > 0) {
    parts.push(isZh ? `待同步 ↓${behind}` : `↓${behind}`);
  }
  if (!ov.isDetached && !hasUpstream) {
    parts.push(isZh ? '未发布' : 'Unpublished');
  }
  if (conflicted === 0 && dirty === 0 && hasUpstream && ahead === 0 && behind === 0) {
    parts.push(isZh ? '已同步' : 'Synced');
  }

  let iconTone = 'neutral';
  if (conflicted > 0) {
    iconTone = 'error';
  } else if (dirty > 0) {
    iconTone = 'warn';
  } else if (ahead > 0 || behind > 0) {
    iconTone = 'info';
  } else if (hasUpstream) {
    iconTone = 'ok';
  }

  return { iconTone, statusText: parts.join(' / ') };
}

function buildRowActions(ov, prefs, isZh) {
  if (!prefs.hostQuickActionsEnabled || !ov || ov.isBare || ov.error) return [];
  const actions = [];
  const conflicted = Math.max(0, Number(ov.conflictedCount) || 0);
  const dirty = Math.max(0, Number(ov.dirtyCount) || 0);
  const hasUpstream = Boolean(ov.upstream);
  const ahead = hasUpstream ? Math.max(0, Number(ov.ahead) || 0) : 0;
  const behind = hasUpstream ? Math.max(0, Number(ov.behind) || 0) : 0;

  if (dirty > 0 && conflicted === 0) {
    actions.push({
      id: 'commit',
      label: '',
      icon: 'commit',
      tone: 'active',
      tooltip: isZh ? '一键提交（暂存全部改动并自动生成说明）' : 'Stage all & commit with auto-generated message',
    });
  }
  if (hasUpstream && behind > 0 && conflicted === 0) {
    actions.push({
      id: 'pull',
      label: '',
      icon: 'pull',
      tone: 'info',
      tooltip: isZh ? `拉取 ${behind} 个远端更新 (${ov.upstream})` : `Pull ${behind} updates from ${ov.upstream}`,
    });
  }
  if (!ov.isDetached && conflicted === 0 && (ahead > 0 || !hasUpstream)) {
    actions.push({
      id: 'push',
      label: '',
      icon: 'push',
      tone: ahead > 0 ? 'info' : 'neutral',
      tooltip: hasUpstream
        ? (isZh ? `推送 ${ahead} 个提交到 ${ov.upstream}` : `Push ${ahead} commits to ${ov.upstream}`)
        : (isZh ? '发布分支并推送到远端' : 'Publish branch and push to remote'),
    });
  }
  return actions;
}

function buildHeaderActions(summary, prefs, isZh, { includeRefresh = true } = {}) {
  const actions = [];
  if (prefs.hostQuickActionsEnabled) {
    if (summary.committableRepos > 0) {
      actions.push({
        id: 'batch-commit',
        label: isZh
          ? (summary.committableRepos > 1 ? `一键提交 (${summary.committableRepos})` : '一键提交')
          : (summary.committableRepos > 1 ? `Commit all (${summary.committableRepos})` : 'Commit'),
        icon: 'commit',
        tone: 'active',
        tooltip: isZh ? '暂存所有变动仓库并自动生成提交说明' : 'Stage and commit all dirty repos with auto-generated messages',
      });
    }
    if (summary.behindRepos > 1) {
      actions.push({
        id: 'pull-all',
        label: isZh ? '全部拉取' : 'Pull all',
        icon: 'pull',
        tooltip: isZh ? '拉取所有落后于远端的仓库' : 'Pull all repositories behind upstream',
      });
    }
    if (summary.pushableRepos > 1) {
      actions.push({
        id: 'push-all',
        label: isZh ? '全部推送' : 'Push all',
        icon: 'push',
        tooltip: isZh ? '推送所有存在待提交或未发布分支的仓库' : 'Push all ahead or unpublished repositories',
      });
    }
  }
  if (includeRefresh) {
    actions.push({
      id: 'open-panel',
      label: isZh ? '打开面板' : 'Open Panel',
      icon: 'panel',
      tooltip: isZh ? '在侧边栏打开 Git Graph 插件' : 'Open Git Graph sidebar plugin',
    });
    actions.push({
      id: 'refresh',
      label: '',
      icon: 'refresh',
      tooltip: isZh ? '刷新并拉取远端状态' : 'Refresh & fetch remote status',
    });
  }
  return actions;
}

function formatErrorMessage(err, fallback) {
  const msg = typeof err?.message === 'string' ? err.message.trim() : '';
  return msg || fallback;
}

/**
 * 创建纯 Node.js ESM 的 Powertools UI Slots 处理器（无 CDP、无宿主注入）。
 *
 * @param {object} [deps={}] 可选依赖注入（供集成测试替身使用）
 * @returns {(req: object) => Promise<object>} 请求处理函数
 */
export function createSlotProviderHandler(deps = {}) {
  const discoverFn = deps.discoverRepositories ?? discoverRepositories;
  const queryOverviewFn = deps.queryReposOverview ?? queryReposOverview;
  const queryBranchesFn = deps.queryBranches ?? queryBranches;
  const listWorktreesFn = deps.listDiscoveredWorktrees ?? listDiscoveredWorktrees;
  const checkoutBranchFn = deps.checkoutBranch ?? checkoutBranch;
  const commitChangesFn = deps.commitChanges ?? commitChanges;
  const fetchRepositoryFn = deps.fetchRepository ?? fetchRepository;
  const pullUpdateFn = deps.updateBranch ?? updateBranch;
  const pushBranchFn = deps.pushBranch ?? pushBranch;
  const batchCommitFn = deps.batchCommitWorktrees ?? batchCommitWorktrees;
  const writeHostFocusFn = deps.writeHostFocusRequest ?? writeHostFocusRequest;

  let rustEngine = deps.rustEngine ?? null;
  let rustInitAttempted = deps.rustEngine !== undefined;
  const getRustEngine = () => {
    if (!rustInitAttempted) {
      rustInitAttempted = true;
      try {
        rustEngine = createRustReadEngine({ pluginRootDir: path.resolve(PANEL_DIR, '..', '..') });
      } catch {
        rustEngine = null;
      }
    }
    return rustEngine;
  };

  const loadPrefs = async (req) => {
    if (typeof deps.loadPrefs === 'function') {
      return sanitizePrefs(await deps.loadPrefs(req));
    }
    const candidates = [];
    if (deps.prefsPath) candidates.push(deps.prefsPath);
    if (typeof req?.dataDir === 'string' && req.dataDir.trim()) {
      candidates.push(path.join(req.dataDir.trim(), 'prefs.json'));
    }
    candidates.push(resolveSharedHostPrefsPath());
    return readPrefsFromPaths(candidates);
  };

  const resolveActiveRepos = async (workspacePaths) => {
    const cleanPaths = (Array.isArray(workspacePaths) ? workspacePaths : [])
      .map((p) => (typeof p === 'string' ? p.trim() : ''))
      .filter(Boolean);
    if (cleanPaths.length === 0) return [];
    const uris = cleanPaths.map((p) => (p.startsWith('file://') ? p : toFileUri(p)));
    const discovered = await discoverFn(uris, { rustEngine: getRustEngine() });
    const list = Array.isArray(discovered)
      ? discovered
      : (Array.isArray(discovered?.repositories) ? discovered.repositories : []);
    return list.filter((r) => r && !r.isBare && r.worktreePath);
  };

  const findRepoByRowId = (repos, rowId) => {
    const targetKey = toPathKey(typeof rowId === 'string' ? rowId.trim() : '');
    if (!targetKey) return null;
    return repos.find((r) => toPathKey(r.worktreePath) === targetKey) || null;
  };

  const resolveOpenPanelTarget = (repos, rowId) => {
    const rawRowId = typeof rowId === 'string' ? rowId.trim() : '';
    const targetKey = toPathKey(rawRowId);
    if (!rawRowId || !targetKey) return null;

    for (const r of repos) {
      if (r?.worktreePath && toPathKey(r.worktreePath) === targetKey) {
        return { repo: r, worktreePath: r.worktreePath };
      }
    }

    for (const r of repos) {
      const worktrees = Array.isArray(r?.worktrees) ? r.worktrees : [];
      for (const wt of worktrees) {
        if (!wt || wt.prunable || !wt.path) continue;
        const wtKey = wt.pathKey || toPathKey(wt.path);
        if (wtKey && wtKey === targetKey) {
          return { repo: r, worktreePath: wt.path };
        }
      }
    }

    let bestMatch = null;
    let bestLen = -1;
    const consider = (repo, candidatePath) => {
      if (!repo || !candidatePath) return;
      if (!isPathInside(candidatePath, rawRowId)) return;
      const candKey = toPathKey(candidatePath);
      if (!candKey || candKey.length <= bestLen) return;
      bestLen = candKey.length;
      bestMatch = { repo, worktreePath: candidatePath };
    };
    for (const r of repos) {
      if (r?.worktreePath) consider(r, r.worktreePath);
      const worktrees = Array.isArray(r?.worktrees) ? r.worktrees : [];
      for (const wt of worktrees) {
        if (!wt || wt.prunable || !wt.path) continue;
        consider(r, wt.path);
      }
    }
    return bestMatch;
  };

  const buildRowsAndSummary = async (repos, prefs, isZh) => {
    const ovResult = await queryOverviewFn({ repos, rustEngine: getRustEngine() });
    const ovById = new Map((ovResult?.repos || []).map((o) => [o.id, o]));
    const overviews = [];
    const rows = [];

    for (const repo of repos) {
      const ov = ovById.get(repo.id) || {
        id: repo.id,
        name: repo.name || path.basename(repo.worktreePath),
        worktreePath: repo.worktreePath,
        isBare: false,
        branch: repo.branch ?? null,
        isDetached: Boolean(repo.isDetached),
        headOid: repo.headOid ?? null,
        upstream: null,
        ahead: 0,
        behind: 0,
        conflictedCount: 0,
        stagedCount: 0,
        unstagedCount: 0,
        untrackedCount: 0,
        dirtyCount: 0,
        hasConflict: false,
        error: null,
      };
      overviews.push(ov);
      const isWorktree = Boolean(repo.isWorktree || (repo.gitDir && repo.gitCommonDir && toPathKey(repo.gitDir) !== toPathKey(repo.gitCommonDir)));
      const branchLabel = formatBranchDisplay(ov);
      const status = computeRowStatus(ov, isWorktree, isZh);
      rows.push({
        id: repo.worktreePath,
        title: repoDisplayName(repo, ov),
        icon: isWorktree ? 'worktree' : 'folder',
        ...(status.iconTone !== 'neutral' ? { iconTone: status.iconTone } : {}),
        titleActionId: 'open-panel',
        tooltip: `${status.statusText}\n${repo.worktreePath}\n${isZh ? '点击打开 Git Graph 侧边栏' : 'Click to open Git Graph sidebar'}`,
        badges: [],
        picker: branchLabel
          ? {
              id: 'branch',
              actionId: 'switch-branch',
              label: branchLabel,
              title: ov.upstream ? `${branchLabel} -> ${ov.upstream}` : branchLabel,
              disabled: Boolean(repo.isBare),
            }
          : null,
        actions: buildRowActions(ov, prefs, isZh),
      });
    }

    const summary = summarizeOverviews(overviews);
    return { rows, overviews, summary };
  };

  return async function handleSlotRequest(req = {}) {
    const id = req.id;
    const op = req.op;
    const slot = req.slot === 'composer' ? 'composer' : 'overview';
    const isZh = isZhLanguage(req.language);
    const prefs = await loadPrefs(req);

    try {
      if (op === 'render') {
        if (slot !== 'overview' || !prefs.hostOverviewEnabled) {
          return { id, ok: true, hidden: true };
        }

        const repos = await resolveActiveRepos(req.workspacePaths);
        if (repos.length === 0) {
          return { id, ok: true, hidden: true };
        }

        const { rows, summary } = await buildRowsAndSummary(repos, prefs, isZh);
        const { badge, badgeTone } = buildHeaderSummaryBadge(summary, isZh);
        const headerActions = buildHeaderActions(summary, prefs, isZh, { includeRefresh: true });

        return {
          id,
          ok: true,
          hidden: false,
          title: isZh ? '仓库与分支' : 'Repositories',
          badge,
          badgeTone,
          defaultOpen: true,
          headerActions,
          rows,
          emptyText: isZh ? '未检测到 Git 仓库' : 'No Git repositories detected',
        };
      }

      if (op === 'picker') {
        if (req.pickerId !== 'branch') {
          return { id, ok: false, options: [], error: `Unsupported picker: ${String(req.pickerId || '')}` };
        }
        const repos = await resolveActiveRepos(req.workspacePaths);
        const repo = findRepoByRowId(repos, req.rowId);
        if (!repo) {
          return { id, ok: false, options: [], error: isZh ? '未在当前工作区找到该仓库' : 'Repository not in active workspace' };
        }
        const worktrees = await listWorktreesFn(repo.worktreePath, repo.gitCommonDir);
        const branchResult = await queryBranchesFn(repo.worktreePath, worktrees);
        const options = [];
        for (const b of branchResult?.local || []) {
          const occupied = Boolean(b.checkedOutWorktreePath && !b.isCurrent);
          options.push({
            id: `local:${b.name}`,
            label: b.name,
            sublabel: occupied
              ? (isZh ? `已在其他工作树检出: ${b.checkedOutWorktreePath}` : `Checked out in ${b.checkedOutWorktreePath}`)
              : (b.upstream ? `-> ${b.upstream}` : ''),
            group: isZh ? '本地分支' : 'Local',
            current: Boolean(b.isCurrent),
            disabled: occupied,
          });
        }
        for (const r of branchResult?.remote || []) {
          if (r.matchingLocalBranch) continue;
          options.push({
            id: `remote:${r.name}`,
            label: r.name,
            sublabel: isZh ? `检出并跟踪 ${r.shortName}` : `Track as ${r.shortName}`,
            group: isZh ? '远端分支' : 'Remote',
            current: false,
            disabled: false,
          });
        }
        return { id, ok: true, options };
      }

      if (op === 'action') {
        const actionId = typeof req.actionId === 'string' ? req.actionId.trim() : '';
        const repos = await resolveActiveRepos(req.workspacePaths);

        if (actionId === 'refresh') {
          await Promise.allSettled(
            repos.map((r) => fetchRepositoryFn({ worktreePath: r.worktreePath, gitCommonDir: r.gitCommonDir, timeoutMs: 12_000 })),
          );
          return {
            id,
            ok: true,
            message: isZh ? '已刷新仓库状态' : 'Refreshed repositories',
            refresh: true,
          };
        }

        if (actionId === 'batch-commit') {
          const targets = repos.map((r) => ({
            repoId: r.id,
            id: r.id,
            name: r.name || path.basename(r.worktreePath),
            worktreePath: r.worktreePath,
            gitCommonDir: r.gitCommonDir,
            gitDir: r.gitDir,
            isBare: Boolean(r.isBare),
          }));
          const res = await batchCommitFn({
            targets,
            message: '',
            autoGenerateMessage: true,
            push: false,
            rustEngine: getRustEngine(),
          });
          const s = res?.summary || {};
          const parts = [];
          if (s.committed > 0) parts.push(isZh ? `已提交 ${s.committed}` : `Committed ${s.committed}`);
          if (s.clean > 0) parts.push(isZh ? `无改动 ${s.clean}` : `Clean ${s.clean}`);
          if (s.skipped > 0) parts.push(isZh ? `跳过 ${s.skipped}` : `Skipped ${s.skipped}`);
          if (s.failed > 0) parts.push(isZh ? `失败 ${s.failed}` : `Failed ${s.failed}`);
          return {
            id,
            ok: (s.failed || 0) === 0,
            message: parts.join(' / ') || (isZh ? '没有可提交的仓库' : 'Nothing to commit'),
            error: (s.failed || 0) > 0 ? parts.join(' / ') : '',
            refresh: true,
          };
        }

        if (actionId === 'pull-all' || actionId === 'push-all') {
          const { overviews } = await buildRowsAndSummary(repos, prefs, isZh);
          const ovById = new Map(overviews.map((o) => [o.id, o]));
          let succeeded = 0;
          let failed = 0;
          let conflicted = 0;

          for (const repo of repos) {
            const ov = ovById.get(repo.id);
            if (!ov || ov.isBare || ov.hasConflict) continue;
            if (actionId === 'pull-all') {
              if (!ov.upstream || (ov.behind || 0) <= 0) continue;
              try {
                const res = await pullUpdateFn({
                  worktreePath: repo.worktreePath,
                  gitCommonDir: repo.gitCommonDir,
                  gitDir: repo.gitDir,
                  strategy: prefs.defaultUpdateStrategy,
                  autoStash: prefs.autoStashOnUpdate,
                });
                if (res?.outcome === 'conflict') conflicted += 1;
                else succeeded += 1;
              } catch {
                failed += 1;
              }
            } else {
              if (ov.isDetached || ((ov.ahead || 0) <= 0 && ov.upstream)) continue;
              try {
                await pushBranchFn({ worktreePath: repo.worktreePath, gitCommonDir: repo.gitCommonDir });
                succeeded += 1;
              } catch {
                failed += 1;
              }
            }
          }

          const verb = actionId === 'pull-all' ? (isZh ? '已拉取' : 'Pulled') : (isZh ? '已推送' : 'Pushed');
          const parts = [`${verb} ${succeeded}`];
          if (conflicted > 0) parts.push(isZh ? `冲突 ${conflicted}` : `Conflict ${conflicted}`);
          if (failed > 0) parts.push(isZh ? `失败 ${failed}` : `Failed ${failed}`);
          const ok = failed === 0 && conflicted === 0;
          return {
            id,
            ok,
            message: ok ? parts.join(' / ') : '',
            error: ok ? '' : parts.join(' / '),
            refresh: true,
          };
        }

        if (actionId === 'open-panel') {
          if (typeof req.rowId === 'string' && req.rowId.trim()) {
            const matched = resolveOpenPanelTarget(repos, req.rowId);
            if (!matched) {
              return {
                id,
                ok: false,
                error: isZh ? '未在当前工作区找到该仓库' : 'Repository not in active workspace',
                refresh: false,
              };
            }
            const focusFilePath = deps.focusFilePath || resolveSharedHostFocusPath({ dataDir: req.dataDir });
            if (focusFilePath) {
              await writeHostFocusFn(
                {
                  repoId: matched.repo.id,
                  worktreePath: matched.worktreePath,
                  gitCommonDir: matched.repo.gitCommonDir,
                },
                { filePath: focusFilePath },
              ).catch(() => {});
            }
          }
          return {
            id,
            ok: true,
            openSidecar: { title: 'Git Graph', sidecarId: 'panel' },
            refresh: false,
          };
        }

        const repo = findRepoByRowId(repos, req.rowId);
        if (!repo) {
          return {
            id,
            ok: false,
            error: isZh ? '未在当前工作区找到该仓库' : 'Repository not in active workspace',
            refresh: false,
          };
        }

        if (actionId === 'switch-branch') {
          const rawVal = typeof req.value === 'string' ? req.value.trim() : '';
          const isRemote = rawVal.startsWith('remote:');
          const branchRef = isRemote
            ? rawVal.slice('remote:'.length)
            : (rawVal.startsWith('local:') ? rawVal.slice('local:'.length) : rawVal);
          if (!branchRef) {
            return { id, ok: false, error: isZh ? '未指定目标分支' : 'Missing branch name', refresh: false };
          }
          const res = await checkoutBranchFn({
            worktreePath: repo.worktreePath,
            gitCommonDir: repo.gitCommonDir,
            gitDir: repo.gitDir,
            branch: isRemote ? undefined : branchRef,
            isRemote,
            remoteRef: isRemote ? branchRef : undefined,
          });
          return {
            id,
            ok: true,
            message: isZh
              ? (res?.createdTracking ? `已跟踪并切换到 ${res.branch}` : `已切换到 ${res?.branch || branchRef}`)
              : (res?.createdTracking ? `Tracking and switched to ${res.branch}` : `Switched to ${res?.branch || branchRef}`),
            refresh: true,
          };
        }

        if (actionId === 'commit') {
          const res = await commitChangesFn({
            worktreePath: repo.worktreePath,
            gitCommonDir: repo.gitCommonDir,
            message: '',
            autoStageAll: true,
            autoGenerateMessage: true,
          });
          return {
            id,
            ok: true,
            message: isZh ? `已提交: ${res.message}` : `Committed: ${res.message}`,
            refresh: true,
          };
        }

        if (actionId === 'pull') {
          const res = await pullUpdateFn({
            worktreePath: repo.worktreePath,
            gitCommonDir: repo.gitCommonDir,
            gitDir: repo.gitDir,
            strategy: prefs.defaultUpdateStrategy,
            autoStash: prefs.autoStashOnUpdate,
          });
          if (res?.outcome === 'conflict') {
            return {
              id,
              ok: false,
              error: isZh ? '拉取产生冲突，请在 Git Graph 面板处理' : 'Pull resulted in conflicts; resolve in Git Graph',
              refresh: true,
            };
          }
          return {
            id,
            ok: true,
            message: res?.outcome === 'up-to-date'
              ? (isZh ? '已是最新' : 'Already up to date')
              : (isZh ? '拉取完成' : 'Pulled updates'),
            refresh: true,
          };
        }

        if (actionId === 'push') {
          const res = await pushBranchFn({
            worktreePath: repo.worktreePath,
            gitCommonDir: repo.gitCommonDir,
          });
          return {
            id,
            ok: true,
            message: res?.published
              ? (isZh ? `已发布并推送 ${res.branch}` : `Published and pushed ${res.branch}`)
              : (isZh ? `已推送 ${res?.branch || ''}`.trim() : `Pushed ${res?.branch || ''}`.trim()),
            refresh: true,
          };
        }

        return { id, ok: false, error: `Unsupported action: ${actionId}`, refresh: false };
      }

      return { id, ok: false, error: `Unsupported op: ${String(op || '')}` };
    } catch (error) {
      return {
        id,
        ok: false,
        error: formatErrorMessage(error, isZh ? '操作失败' : 'Operation failed'),
        refresh: op === 'action',
      };
    }
  };
}

function isDirectInvocation() {
  const entryArg = process.argv[1];
  if (!entryArg) return false;
  const entryKey = toPathKey(path.resolve(INITIAL_CWD, entryArg));
  const selfKey = toPathKey(fileURLToPath(import.meta.url));
  return Boolean(entryKey && selfKey && entryKey === selfKey);
}

if (isDirectInvocation()) {
  const handler = createSlotProviderHandler();
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let req;
    try {
      req = JSON.parse(trimmed);
    } catch {
      return;
    }
    const response = await handler(req);
    process.stdout.write(`${JSON.stringify(response)}\n`);
  });
}
