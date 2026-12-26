import fs from 'node:fs/promises';
import path from 'node:path';
import {
  discoverRepositories,
  normalizeWorkspaceUri,
  parseWorktreeListPorcelainZ,
  toPathKey,
} from './discovery.mjs';
import {
  generateCommitMessageForWorktree,
} from './commit-message.mjs';
import {
  ALLOWED_IGNORE_TARGETS,
  addIgnorePattern,
  commitChanges,
  discardChanges,
  enableRepoFsmonitor,
  fetchRepository,
  pullBranch,
  pushBranch,
  removeIgnorePattern,
  stageChanges,
  syncBranch,
  unstageChanges,
} from './git-mutations.mjs';
import {
  DEFAULT_GRAPH_LIMIT,
  buildRepoOverviewFromStatus,
  detectBaseBranch,
  detectGitFsmonitorConfig,
  detectInProgressOp,
  discoverAndBuildSnapshotBase,
  hasAutoStashEntry,
  queryBranches,
  queryCommitDetail,
  queryCommitStats,
  queryReposOverview,
  queryWorktreeStatus,
  withHeadInfo,
} from './git-queries.mjs';
import {
  AppError,
  ERROR_CODES,
  hasPendingRepositoryWrite,
  runGitRead,
  toAppError,
} from './git-runner.mjs';
import {
  abortConflict,
  batchCheckoutRepos,
  batchCommitWorktrees,
  batchUpdateRepos,
  checkoutBranch,
  cherryPickCommit,
  continueConflict,
  createBranch,
  deleteBranch,
  listDiscoveredWorktrees,
  mergeBranch,
  pruneWorktrees,
  removeWorktree,
  resolveConflictWithAi,
  updateBranch,
} from './git-workbench-mutations.mjs';
import {
  ALLOWED_UPDATE_STRATEGIES,
} from './preferences.mjs';
import {
  createPowertoolsDetector,
  createUnavailablePowertoolsState,
} from './powertools-detect.mjs';
import {
  createPluginUpdater,
} from './plugin-updater.mjs';
import {
  readFreshHostFocusRequest,
  resolveHostFocusSelection,
} from './host-focus.mjs';

export const API_ROUTES = Object.freeze([
  '/api/snapshot',
  '/api/status',
  '/api/commit/detail',
  '/api/commit/stats',
  '/api/events/wait',
  '/api/changes/stage',
  '/api/changes/unstage',
  '/api/changes/discard',
  '/api/changes/ignore',
  '/api/changes/unignore',
  '/api/commit',
  '/api/commit/generate-message',
  '/api/remote/fetch',
  '/api/remote/pull',
  '/api/remote/push',
  '/api/remote/sync',
  '/api/preferences',
  '/api/branches',
  '/api/branch/checkout',
  '/api/branch/create',
  '/api/branch/delete',
  '/api/branch/merge',
  '/api/commit/cherry-pick',
  '/api/remote/update',
  '/api/conflict/continue',
  '/api/conflict/abort',
  '/api/conflict/ai-resolve',
  '/api/conflict/dismiss-stash',
  '/api/worktree/remove',
  '/api/worktree/prune',
  '/api/worktrees/batch-commit',
  '/api/repos/overview',
  '/api/repos/batch-checkout',
  '/api/repos/batch-commit',
  '/api/repos/batch-update',
  '/api/repo/optimize-git',
  '/api/integrations/powertools',
  '/api/plugin/update/check',
  '/api/plugin/update/apply',
]);

const SHA_PATTERN = /^[0-9a-f]{7,64}$/i;
const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/;
const MAX_AUTHORIZED_REPOS = 64;
const MAX_SNAPSHOT_CACHE_ENTRIES = 8;
const DEFAULT_SNAPSHOT_CACHE_TTL_MS = 15_000;
const MAX_DISCOVERY_CACHE_ENTRIES = 8;
const DEFAULT_DISCOVERY_CACHE_TTL_MS = 10_000;
const MAX_OVERVIEW_CACHE_ENTRIES = 64;
const DEFAULT_OVERVIEW_CACHE_TTL_MS = 4_000;
const MAX_WORKTREES_SUMMARY_CACHE_ENTRIES = 32;
const MAX_FETCH_COOLDOWN_ENTRIES = 64;
const DEFAULT_AUTO_FETCH_COOLDOWN_MS = 60_000;
const DEFAULT_AUTO_FETCH_TIMEOUT_MS = 15_000;

function buildDiscoveryCacheKey(effectiveUris) {
  return JSON.stringify(effectiveUris.map((uri) => {
    const fsPath = normalizeWorkspaceUri(uri, { resolveRealpath: false });
    return fsPath ? (toPathKey(fsPath, { resolveRealpath: false }) ?? fsPath) : uri.trim();
  }));
}

function buildSnapshotCacheKey({ effectiveUris, selectedRepoId, selectedWorktreePath, graphScope, graphLimit }) {
  const uriKeys = effectiveUris.map((uri) => {
    const fsPath = normalizeWorkspaceUri(uri, { resolveRealpath: false });
    return fsPath ? (toPathKey(fsPath, { resolveRealpath: false }) ?? fsPath) : uri.trim();
  });
  const selectedWtKey = selectedWorktreePath
    ? (toPathKey(selectedWorktreePath, { resolveRealpath: false }) ?? selectedWorktreePath)
    : '';
  return JSON.stringify([uriKeys, selectedRepoId ?? '', selectedWtKey, graphScope, graphLimit]);
}

function setLruMapEntry(map, key, value, maxEntries) {
  if (map.has(key)) {
    map.delete(key);
  }
  map.set(key, value);
  while (map.size > maxEntries) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function assertPlainObject(value, label = 'Request body') {
  if (!isPlainObject(value)) {
    throw new AppError(ERROR_CODES.INVALID_REQUEST, `${label} must be a JSON object.`);
  }
  return value;
}

function assertOptionalBoolean(value, fieldName) {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'boolean') {
    throw new AppError(ERROR_CODES.INVALID_REQUEST, `${fieldName} must be a boolean.`);
  }
  return value;
}

function assertOptionalNonEmptyString(value, fieldName) {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== 'string' || value.trim().length === 0 || CONTROL_CHAR_PATTERN.test(value)) {
    throw new AppError(ERROR_CODES.INVALID_REQUEST, `${fieldName} must be a valid non-empty string.`);
  }
  return value;
}

function assertRequiredNonEmptyString(value, fieldName) {
  if (typeof value !== 'string' || value.trim().length === 0 || CONTROL_CHAR_PATTERN.test(value)) {
    throw new AppError(ERROR_CODES.INVALID_REQUEST, `${fieldName} must be a non-empty string.`);
  }
  return value;
}

function assertOptionalUpdateStrategy(value) {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string' || !ALLOWED_UPDATE_STRATEGIES.includes(value)) {
    throw new AppError(
      ERROR_CODES.INVALID_REQUEST,
      `Invalid strategy "${String(value)}". Allowed: ${ALLOWED_UPDATE_STRATEGIES.join(', ')}.`,
    );
  }
  return value;
}

function assertOptionalStringArray(value, fieldName) {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    throw new AppError(ERROR_CODES.INVALID_REQUEST, `${fieldName} must be an array of strings.`);
  }
  for (const item of value) {
    if (typeof item !== 'string' || CONTROL_CHAR_PATTERN.test(item)) {
      throw new AppError(ERROR_CODES.INVALID_REQUEST, `${fieldName} contains invalid string entry.`);
    }
  }
  return value;
}

function assertRevision(value, fieldName) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new AppError(ERROR_CODES.INVALID_REQUEST, `${fieldName} must be a non-negative integer.`);
  }
  return value;
}

function assertWorkspaceUris(value) {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    throw new AppError(ERROR_CODES.INVALID_REQUEST, 'workspaceUris must be an array of strings.');
  }
  const clean = [];
  for (const item of value) {
    if (typeof item !== 'string' || CONTROL_CHAR_PATTERN.test(item)) {
      throw new AppError(ERROR_CODES.INVALID_REQUEST, 'workspaceUris entries must be valid strings.');
    }
    clean.push(item);
  }
  return clean;
}

async function queryWorktreesSummary(repo, branchInfo, summaryCache = null) {
  const worktreePath = repo?.worktreePath;
  if (!worktreePath) {
    return null;
  }
  const commonDir = repo?.gitCommonDir ?? null;
  const commonDirKey = commonDir ? (toPathKey(commonDir) ?? commonDir) : null;
  let worktreesMtimeMs = null;

  if (commonDir) {
    try {
      const stat = await fs.stat(path.join(commonDir, 'worktrees'));
      worktreesMtimeMs = stat.mtimeMs;
    } catch (error) {
      if (error?.code === 'ENOENT') {
        // 单工作树仓库不存在 .git/worktrees 目录，直接零子进程合成签名
        const wtKey = toPathKey(worktreePath) ?? worktreePath;
        const head = branchInfo?.isUnborn ? '0000000000000000000000000000000000000000' : (branchInfo?.headOid ?? '');
        const branch = branchInfo?.isDetached ? '' : (branchInfo?.branch ?? '');
        return {
          count: 1,
          prunableCount: 0,
          signature: `${wtKey}|${branch}|${head}|0|0`,
        };
      }
    }
  }

  const headOid = branchInfo?.headOid ?? '';
  const branch = branchInfo?.branch ?? '';
  if (summaryCache && commonDirKey && worktreesMtimeMs !== null) {
    const cached = summaryCache.get(commonDirKey);
    if (
      cached
      && cached.worktreesMtimeMs === worktreesMtimeMs
      && cached.headOid === headOid
      && cached.branch === branch
    ) {
      return cached.summary;
    }
  }

  try {
    const res = await runGitRead(['worktree', 'list', '--porcelain', '-z'], {
      cwd: worktreePath,
      allowNonZero: true,
    });
    if (res.exitCode !== 0) {
      return null;
    }
    const items = parseWorktreeListPorcelainZ(res.stdout).filter((wt) => !wt.isBare);
    const prunableCount = items.filter((wt) => wt.prunable).length;
    const signature = items
      .map((wt) => `${wt.pathKey ?? wt.path}|${wt.branch ?? ''}|${wt.head ?? ''}|${wt.isLocked ? 1 : 0}|${wt.prunable ? 1 : 0}`)
      .join('\n');
    const summary = {
      count: items.length,
      prunableCount,
      signature,
    };
    if (summaryCache && commonDirKey && worktreesMtimeMs !== null) {
      setLruMapEntry(summaryCache, commonDirKey, {
        worktreesMtimeMs,
        headOid,
        branch,
        summary,
      }, MAX_WORKTREES_SUMMARY_CACHE_ENTRIES);
    }
    return summary;
  } catch {
    return null;
  }
}

/**
 * 创建统一 API 路由调度器，负责全部 `POST /api/*` 端点入参白名单校验、
 * 多仓库与多 Worktree 上下文授权、Git 读写调用、三级缓存、`eventBus` 修订通知与错误 HTTP 状态映射。
 *
 * @param {{
 *   eventBus: import('./event-bus.mjs').EventBus,
 *   watcher: import('./watcher.mjs').RepositoryWatcher,
 *   preferencesStore: ReturnType<typeof import('./preferences.mjs').createPreferencesStore>,
 *   mockFixture: ReturnType<typeof import('./mock-fixture.mjs').createMockFixtureStore>,
 *   defaultWorkspaceUris?: string[],
 *   isStandalone?: boolean,
 *   snapshotCacheTtlMs?: number,
 *   discoveryCacheTtlMs?: number,
 *   overviewCacheTtlMs?: number,
 *   autoFetchCooldownMs?: number,
 *   autoFetchTimeoutMs?: number,
 *   nowFn?: () => number,
 *   discoverAndBuildSnapshot?: typeof discoverAndBuildSnapshotBase,
 *   fetchRepositoryFn?: typeof fetchRepository,
 *   hasPendingRepositoryWriteFn?: typeof hasPendingRepositoryWrite,
 *   runAgentApiFn?: typeof import('./git-runner.mjs').runAgentApi,
 *   pluginRootDir?: string,
 *   detectPowertoolsFn?: (options?: { forceRefresh?: boolean }) => Promise<object>,
 *   pluginUpdater?: object,
 *   onAfterPluginUpdateApplied?: (result: object) => Promise<void> | void,
 *   rustEngine?: object | null,
 * }} deps 后端核心组件依赖
 * @returns {{
 *   dispatch: (pathname: string, rawBody: unknown, context?: { fixture?: string | null, signal?: AbortSignal }) => Promise<{ statusCode: number, body: { ok: boolean, data?: unknown, error?: object } }>,
 *   resolveAffectedWorkspaceKeys: (info: object) => string[],
 *   invalidateCachesForWatcherEvent: (info: object) => void,
 * }} 路由分发控制器
 */
export function createApiRouter(deps) {
  const {
    eventBus,
    watcher,
    preferencesStore,
    mockFixture,
    defaultWorkspaceUris = [],
    isStandalone = false,
    snapshotCacheTtlMs = DEFAULT_SNAPSHOT_CACHE_TTL_MS,
    discoveryCacheTtlMs = DEFAULT_DISCOVERY_CACHE_TTL_MS,
    overviewCacheTtlMs = DEFAULT_OVERVIEW_CACHE_TTL_MS,
    autoFetchCooldownMs = DEFAULT_AUTO_FETCH_COOLDOWN_MS,
    autoFetchTimeoutMs = DEFAULT_AUTO_FETCH_TIMEOUT_MS,
    nowFn = Date.now,
    discoverAndBuildSnapshot = discoverAndBuildSnapshotBase,
    fetchRepositoryFn = fetchRepository,
    hasPendingRepositoryWriteFn = hasPendingRepositoryWrite,
    runAgentApiFn,
    pluginRootDir,
    detectPowertoolsFn,
    pluginUpdater: injectedPluginUpdater,
    onAfterPluginUpdateApplied,
    rustEngine = null,
    hostFocusPath = '',
    readHostFocusFn = null,
  } = deps;
  const hasCustomSnapshotBuilder = typeof deps.discoverAndBuildSnapshot === 'function';

  const readPendingHostFocus = async (lastHostFocusNonce) => {
    if (!hostFocusPath && typeof readHostFocusFn !== 'function') {
      return null;
    }
    const focusReq = typeof readHostFocusFn === 'function'
      ? await readHostFocusFn()
      : await readFreshHostFocusRequest({ filePath: hostFocusPath, now: nowFn() });
    if (!focusReq || (lastHostFocusNonce && focusReq.nonce === lastHostFocusNonce)) {
      return null;
    }
    return focusReq;
  };

  const powertoolsDetector = createPowertoolsDetector({
    pluginRootDir,
    nowFn,
  });
  const pluginUpdater = injectedPluginUpdater ?? (pluginRootDir
    ? createPluginUpdater({
        pluginRootDir,
        nowFn,
        isStandalone,
        onBeforeReplaceNativeBinary: async () => {
          rustEngine?.close?.();
        },
        onAfterUpdateApplied: onAfterPluginUpdateApplied,
      })
    : null);
  const runDetectPowertools = typeof detectPowertoolsFn === 'function'
    ? detectPowertoolsFn
    : (opts) => powertoolsDetector.detect(opts);

  const safeDetectPowertools = async ({ forceRefresh = false } = {}) => {
    try {
      const result = await runDetectPowertools({ forceRefresh });
      if (result && typeof result === 'object' && !Array.isArray(result) && typeof result.status === 'string') {
        return result;
      }
      return createUnavailablePowertoolsState(nowFn());
    } catch {
      return createUnavailablePowertoolsState(nowFn());
    }
  };

  let currentActiveRepo = null;
  let lastWorkspaceUris = [...defaultWorkspaceUris];
  let lastDiscoveredSummaries = [];
  let snapshotSeq = 0;
  const knownWorkspaces = new Map();
  const snapshotCache = new Map();
  const discoveryCache = new Map();
  const overviewCache = new Map();
  const worktreesSummaryCache = new Map();
  const lastFetchAtByRepo = new Map();
  const lastFetchedAtByRepo = new Map();
  const stashPopWorktreeKeys = new Set();
  const dismissedAutoStashKeys = new Set();
  const inFlightFetchCounts = new Map();
  const authorizedEntries = new Map();
  const authorizedById = new Map();
  const authorizedByWorktreeKey = new Map();
  const authorizedByCommonDirKey = new Map();

  const writeOverviewCache = (repo, entry) => {
    const wtKey = repo?.worktreePath ? toPathKey(repo.worktreePath) : null;
    if (!wtKey || !entry || entry.error) {
      return;
    }
    setLruMapEntry(overviewCache, wtKey, {
      cachedAt: nowFn(),
      entry,
    }, MAX_OVERVIEW_CACHE_ENTRIES);
  };

  const readValidOverviewCache = (repo) => {
    const wtKey = repo?.worktreePath ? toPathKey(repo.worktreePath) : null;
    if (!wtKey) {
      return null;
    }
    const cached = overviewCache.get(wtKey);
    if (!cached) {
      return null;
    }
    if (nowFn() - cached.cachedAt > overviewCacheTtlMs) {
      overviewCache.delete(wtKey);
      return null;
    }
    return cached.entry;
  };

  const invalidateOverviewCacheForRepo = (repo, { repositoryWide = false } = {}) => {
    if (!repo) {
      return;
    }
    if (repositoryWide) {
      const commonKey = repo.gitCommonDir ? toPathKey(repo.gitCommonDir) : null;
      if (commonKey) {
        for (const [wtKey, cached] of overviewCache.entries()) {
          if (cached?.entry?.id === commonKey || cached?.entry?.id === repo.id) {
            overviewCache.delete(wtKey);
          }
        }
      } else {
        overviewCache.clear();
      }
      return;
    }
    const wtKey = repo.worktreePath ? toPathKey(repo.worktreePath) : null;
    if (wtKey) {
      overviewCache.delete(wtKey);
    }
  };

  const invalidateCachesForWatcherEvent = (info) => {
    const target = info?.target;
    if (info?.channel === 'metadata') {
      discoveryCache.clear();
      snapshotCache.clear();
      if (target?.gitCommonDir) {
        const commonKey = toPathKey(target.gitCommonDir);
        if (commonKey) {
          worktreesSummaryCache.delete(commonKey);
        }
      }
      invalidateOverviewCacheForRepo(target, { repositoryWide: true });
    } else if (target) {
      invalidateOverviewCacheForRepo(target, { repositoryWide: false });
    }
  };

  const recordWorkspaceSession = (workspaceKey, repoTarget) => {
    if (!workspaceKey) {
      return;
    }
    setLruMapEntry(knownWorkspaces, workspaceKey, {
      repoTarget: repoTarget ?? null,
      gitCommonDirKey: repoTarget?.gitCommonDir ? toPathKey(repoTarget.gitCommonDir) : null,
      worktreeKey: repoTarget?.worktreePath ? toPathKey(repoTarget.worktreePath) : null,
    }, MAX_AUTHORIZED_REPOS);
  };

  const resolveAffectedWorkspaceKeys = (info) => {
    const target = info?.target;
    if (!target?.gitCommonDir || knownWorkspaces.size === 0) {
      return [];
    }
    const targetCommonKey = toPathKey(target.gitCommonDir);
    const targetWtKey = target.worktreePath ? toPathKey(target.worktreePath) : null;
    if (!targetCommonKey) {
      return [];
    }
    const matchRepositoryWide = info?.channel === 'metadata' || Boolean(target.isBare);
    const affected = [];
    for (const [workspaceKey, session] of knownWorkspaces.entries()) {
      if (session.gitCommonDirKey !== targetCommonKey) {
        continue;
      }
      if (matchRepositoryWide || session.worktreeKey === targetWtKey) {
        affected.push(workspaceKey);
      }
    }
    return affected;
  };

  const bumpRepoRevision = (repo, { repositoryWide = false } = {}) => {
    if (repositoryWide) {
      snapshotCache.clear();
      discoveryCache.clear();
      if (repo?.gitCommonDir) {
        const commonKey = toPathKey(repo.gitCommonDir);
        if (commonKey) {
          worktreesSummaryCache.delete(commonKey);
        }
      }
    }
    invalidateOverviewCacheForRepo(repo, { repositoryWide });
    const scopeKeys = resolveAffectedWorkspaceKeys({
      channel: repositoryWide ? 'metadata' : 'worktree',
      target: repo,
    });
    return eventBus.bumpRevision({
      scopeKeys: scopeKeys.length > 0 ? scopeKeys : undefined,
      refresh: repositoryWide ? 'full' : 'status',
    });
  };

  const evictOldestAuthorizedEntry = () => {
    const oldestKey = authorizedEntries.keys().next().value;
    if (oldestKey === undefined) {
      return;
    }
    const entry = authorizedEntries.get(oldestKey);
    authorizedEntries.delete(oldestKey);
    if (!entry) {
      return;
    }
    if (entry.wtKey && authorizedByWorktreeKey.get(entry.wtKey) === entry.repo) {
      authorizedByWorktreeKey.delete(entry.wtKey);
    }
    if (entry.commonKey && authorizedByCommonDirKey.get(entry.commonKey) === entry.repo) {
      authorizedByCommonDirKey.delete(entry.commonKey);
    }
    if (entry.repo.id && authorizedById.get(entry.repo.id) === entry.repo) {
      authorizedById.delete(entry.repo.id);
    }
  };

  const cacheRepoRecord = (repo) => {
    if (!repo || !repo.id) {
      return;
    }
    const wtKey = repo.worktreePath ? toPathKey(repo.worktreePath) : null;
    const commonKey = repo.gitCommonDir ? toPathKey(repo.gitCommonDir) : null;
    // 以工作树路径键区分同一 Repository 下的多个 Worktree，避免多会话共享 Sidecar 时互相覆盖
    const entryKey = wtKey ? `wt:${wtKey}` : `repo:${commonKey ?? repo.id}`;

    if (authorizedEntries.has(entryKey)) {
      authorizedEntries.delete(entryKey);
    }
    authorizedEntries.set(entryKey, { repo, wtKey, commonKey });
    authorizedById.set(repo.id, repo);
    if (wtKey) {
      authorizedByWorktreeKey.set(wtKey, repo);
    }
    if (commonKey) {
      authorizedByCommonDirKey.set(commonKey, repo);
    }
    while (authorizedEntries.size > MAX_AUTHORIZED_REPOS) {
      evictOldestAuthorizedEntry();
    }
  };

  const cacheDiscoveredRepos = (repos) => {
    if (!Array.isArray(repos)) {
      return;
    }
    for (const repo of repos) {
      cacheRepoRecord(repo);
      if (!repo?.isBare && Array.isArray(repo?.worktrees)) {
        // 授权同仓全部非裸、非 prunable 的 sibling worktree（仍严格拒绝不在 git worktree list 中的外部路径）
        for (const wt of repo.worktrees) {
          if (!wt || wt.prunable || !wt.path || wt.gitDir === null) {
            continue;
          }
          cacheRepoRecord({
            ...repo,
            worktreePath: wt.path,
            gitDir: wt.gitDir,
            branch: wt.branch,
            headOid: wt.headOid,
            isDetached: wt.isDetached,
            conversationWorktreePath: repo.conversationWorktreePath ?? repo.worktreePath,
          });
        }
      }
    }
  };

  const refreshAuthorizedDiscovery = async (uris, { allowCached = false } = {}) => {
    if (!Array.isArray(uris) || uris.length === 0) {
      return [];
    }
    const discoveryKey = buildDiscoveryCacheKey(uris);
    if (allowCached && discoveryKey) {
      const cached = discoveryCache.get(discoveryKey);
      if (cached && nowFn() - cached.cachedAt <= discoveryCacheTtlMs) {
        cacheDiscoveredRepos(cached.repos);
        return cached.repos;
      }
      if (cached) {
        discoveryCache.delete(discoveryKey);
      }
    }
    const discovered = await discoverRepositories(uris);
    cacheDiscoveredRepos(discovered);
    if (discoveryKey && discovered.length > 0) {
      setLruMapEntry(discoveryCache, discoveryKey, {
        cachedAt: nowFn(),
        repos: discovered,
      }, MAX_DISCOVERY_CACHE_ENTRIES);
    }
    return discovered;
  };

  const lookupAuthorizedRepo = (targetWtKey, repoId, allowBare) => {
    let matched = null;
    if (targetWtKey) {
      matched = authorizedByWorktreeKey.get(targetWtKey) ?? null;
      if (!matched && allowBare) {
        matched = authorizedByCommonDirKey.get(targetWtKey) ?? null;
      }
    }
    if (!matched && repoId) {
      matched = authorizedById.get(repoId) ?? null;
    }
    return matched;
  };

  const resolveAuthorizedRepo = async ({ worktreePath, repoId, workspaceUris, allowBare = false }) => {
    if (!worktreePath && !repoId) {
      if (allowBare && currentActiveRepo?.isBare) {
        return currentActiveRepo;
      }
      throw new AppError(ERROR_CODES.INVALID_REQUEST, 'worktreePath or repoId is required.');
    }

    const targetWtKey = worktreePath ? toPathKey(worktreePath) : null;
    if (worktreePath && !targetWtKey) {
      throw new AppError(ERROR_CODES.INVALID_REQUEST, 'Invalid worktreePath.');
    }

    let matched = lookupAuthorizedRepo(targetWtKey, repoId, allowBare);

    if (!matched && Array.isArray(workspaceUris) && workspaceUris.length > 0) {
      // Sidecar 重启或缓存淘汰后，基于调用方当前会话工作区 URI 按需重新验证并补录授权
      await refreshAuthorizedDiscovery(workspaceUris);
      matched = lookupAuthorizedRepo(targetWtKey, repoId, allowBare);
    }

    // 多仓或直连调用时若命中已知摘要或冷启动尚无缓存，则按最近工作区上下文补全探测
    const knownInSummaries = !matched && lastDiscoveredSummaries.some((item) => (
      (targetWtKey && item.worktreePath && toPathKey(item.worktreePath) === targetWtKey) ||
      (repoId && item.id === repoId)
    ));
    const shouldBootstrapFromDefault = !matched && authorizedEntries.size === 0 && lastWorkspaceUris.length > 0;

    if (knownInSummaries || shouldBootstrapFromDefault) {
      await refreshAuthorizedDiscovery(lastWorkspaceUris);
      matched = lookupAuthorizedRepo(targetWtKey, repoId, allowBare);
    }

    if (!matched) {
      throw new AppError(
        ERROR_CODES.NO_REPOSITORY,
        '目标仓库或工作树不在当前已发现的 Workspace 范围内。',
      );
    }

    if (matched.isBare && !allowBare) {
      throw new AppError(
        ERROR_CODES.NO_REPOSITORY,
        '裸仓库（bare）不支持工作区修改或分支推送拉取操作。',
      );
    }

    return matched;
  };

  const resolveCommonDirKey = (repo) => (repo.gitCommonDir ? (toPathKey(repo.gitCommonDir) ?? repo.id) : repo.id);

  const applyActiveRepoRuntimeFlags = (activeRepo) => {
    if (!activeRepo || activeRepo.isBare) {
      return activeRepo;
    }
    const commonDirKey = resolveCommonDirKey(activeRepo);
    const wtKey = activeRepo.worktreePath ? toPathKey(activeRepo.worktreePath) : null;
    const latestFetched = lastFetchedAtByRepo.get(commonDirKey) ?? activeRepo.lastFetchedAt ?? null;
    const hideAutoStash = Boolean(wtKey && dismissedAutoStashKeys.has(wtKey) && !stashPopWorktreeKeys.has(wtKey));
    return {
      ...activeRepo,
      lastFetchedAt: latestFetched,
      hasAutoStash: hideAutoStash ? false : Boolean(activeRepo.hasAutoStash),
    };
  };

  const syncStashTrackingAfterOp = (worktreePath, result) => {
    const wtKey = worktreePath ? toPathKey(worktreePath) : null;
    if (!wtKey) {
      return;
    }
    if (result?.outcome === 'conflict') {
      if (result.autoStashed) {
        dismissedAutoStashKeys.delete(wtKey);
      }
      if (result.operation === 'stash-pop') {
        stashPopWorktreeKeys.add(wtKey);
      } else {
        stashPopWorktreeKeys.delete(wtKey);
      }
      return;
    }
    stashPopWorktreeKeys.delete(wtKey);
  };

  const clearStashPopForWorktree = (worktreePath) => {
    const wtKey = worktreePath ? toPathKey(worktreePath) : null;
    if (wtKey) {
      stashPopWorktreeKeys.delete(wtKey);
    }
  };

  const hasPendingWatcherChange = (repoTarget) => (
    typeof watcher.hasPendingChange === 'function' && watcher.hasPendingChange(repoTarget)
  );

  const readValidCachedSnapshot = (cacheKey) => {
    const entry = snapshotCache.get(cacheKey);
    if (!entry) {
      return null;
    }
    if (nowFn() - entry.cachedAt > snapshotCacheTtlMs) {
      snapshotCache.delete(cacheKey);
      return null;
    }
    if (typeof watcher.touchTarget === 'function' && !watcher.touchTarget(entry.activeRepo)) {
      snapshotCache.delete(cacheKey);
      return null;
    }
    const watchState = watcher.getWatchState(entry.activeRepo);
    if (!watchState.active || watchState.degraded || hasPendingWatcherChange(entry.activeRepo)) {
      snapshotCache.delete(cacheKey);
      return null;
    }
    if (
      eventBus.getRevision(entry.workspaceKey) !== entry.revision ||
      eventBus.pendingRefresh(entry.workspaceKey, entry.revision) !== 'none'
    ) {
      snapshotCache.delete(cacheKey);
      return null;
    }
    // 命中时刷新 LRU 位置，避免活跃会话被淘汰
    snapshotCache.delete(cacheKey);
    snapshotCache.set(cacheKey, entry);
    return { entry, watchState };
  };

  const writeCachedSnapshot = (cacheKey, entry) => {
    setLruMapEntry(snapshotCache, cacheKey, entry, MAX_SNAPSHOT_CACHE_ENTRIES);
  };

  const handleSnapshot = async (rawBody, context) => {
    const body = assertPlainObject(rawBody);
    const providedUris = assertWorkspaceUris(body.workspaceUris);
    const selectedRepoId = assertOptionalNonEmptyString(body.selectedRepoId, 'selectedRepoId');
    const selectedWorktreePath = assertOptionalNonEmptyString(body.selectedWorktreePath, 'selectedWorktreePath');
    const lastHostFocusNonce = assertOptionalNonEmptyString(body.lastHostFocusNonce, 'lastHostFocusNonce');
    const forceRefresh = assertOptionalBoolean(body.forceRefresh, 'forceRefresh') ?? false;
    const allowCached = assertOptionalBoolean(body.allowCached, 'allowCached') ?? false;

    if (body.graphScope !== undefined && body.graphScope !== 'auto' && body.graphScope !== 'all') {
      throw new AppError(ERROR_CODES.INVALID_REQUEST, `Invalid graphScope: ${String(body.graphScope)}`);
    }
    if (body.graphLimit !== undefined && (typeof body.graphLimit !== 'number' || !Number.isFinite(body.graphLimit) || body.graphLimit < 1)) {
      throw new AppError(ERROR_CODES.INVALID_REQUEST, 'graphLimit must be a positive number.');
    }

    const preferences = await preferencesStore.load();
    const graphScope = body.graphScope ?? preferences.graphScope ?? 'auto';
    const graphLimit = body.graphLimit ?? DEFAULT_GRAPH_LIMIT;

    if (context?.fixture === 'mock') {
      const mockSnapshot = mockFixture.getSnapshot(
        {
          selectedRepoId,
          selectedWorktreePath,
          graphScope,
          graphLimit,
        },
        preferences,
      );
      recordWorkspaceSession(mockSnapshot.workspaceKey, null);
      return mockSnapshot;
    }

    let effectiveUris;
    if (providedUris === undefined) {
      effectiveUris = [...defaultWorkspaceUris];
    } else if (providedUris.length === 0 && isStandalone) {
      effectiveUris = [...defaultWorkspaceUris];
    } else {
      effectiveUris = providedUris;
    }

    snapshotSeq += 1;
    const reqSeq = snapshotSeq;

    const discoveryKey = effectiveUris.length > 0 ? buildDiscoveryCacheKey(effectiveUris) : null;
    if (forceRefresh && discoveryKey) {
      discoveryCache.delete(discoveryKey);
    }
    let preDiscoveredRepos = null;
    if (!forceRefresh && !hasCustomSnapshotBuilder && discoveryKey) {
      const cachedDiscovery = discoveryCache.get(discoveryKey);
      if (cachedDiscovery && nowFn() - cachedDiscovery.cachedAt <= discoveryCacheTtlMs) {
        preDiscoveredRepos = cachedDiscovery.repos;
      } else if (cachedDiscovery) {
        discoveryCache.delete(discoveryKey);
      }
    }

    let effectiveSelectedRepoId = selectedRepoId;
    let effectiveSelectedWorktreePath = selectedWorktreePath;
    let hostFocusNonce = null;
    let hostFocusApplied = null;
    if (effectiveUris.length > 0) {
      const pendingFocus = await readPendingHostFocus(lastHostFocusNonce);
      if (pendingFocus) {
        hostFocusNonce = pendingFocus.nonce;
        if (!preDiscoveredRepos && !hasCustomSnapshotBuilder) {
          preDiscoveredRepos = await discoverRepositories(effectiveUris, { rustEngine });
          if (discoveryKey && preDiscoveredRepos.length > 0) {
            setLruMapEntry(discoveryCache, discoveryKey, {
              cachedAt: nowFn(),
              repos: preDiscoveredRepos,
            }, MAX_DISCOVERY_CACHE_ENTRIES);
          }
        }
        if (Array.isArray(preDiscoveredRepos) && preDiscoveredRepos.length > 0) {
          const focusMatch = resolveHostFocusSelection(pendingFocus, preDiscoveredRepos);
          if (focusMatch) {
            effectiveSelectedRepoId = focusMatch.repoId;
            effectiveSelectedWorktreePath = focusMatch.selectedWorktreePath;
            hostFocusApplied = {
              nonce: pendingFocus.nonce,
              repoId: focusMatch.repoId,
              selectedWorktreePath: focusMatch.selectedWorktreePath,
              worktreePath: focusMatch.worktreePath,
            };
          }
        }
      }
    }

    const cacheKey = effectiveUris.length > 0
      ? buildSnapshotCacheKey({
          effectiveUris,
          selectedRepoId: effectiveSelectedRepoId,
          selectedWorktreePath: effectiveSelectedWorktreePath,
          graphScope,
          graphLimit,
        })
      : null;

    if (allowCached && !forceRefresh && cacheKey) {
      const cached = readValidCachedSnapshot(cacheKey);
      if (cached) {
        const { entry, watchState } = cached;
        cacheDiscoveredRepos(entry.discoveredRepos);
        cacheRepoRecord(entry.activeRepo);
        recordWorkspaceSession(entry.workspaceKey, entry.activeRepo);
        if (reqSeq === snapshotSeq) {
          lastWorkspaceUris = [...effectiveUris];
          lastDiscoveredSummaries = entry.snapshotData.repositories;
          currentActiveRepo = entry.activeRepo;
        }
        const fsCfg = entry.activeRepo?.gitCommonDir
          ? await detectGitFsmonitorConfig(entry.activeRepo.gitCommonDir)
          : { fsmonitorEnabled: false };
        return {
          ...entry.snapshotData,
          activeRepo: applyActiveRepoRuntimeFlags(entry.snapshotData.activeRepo),
          watchState,
          performance: {
            engine: rustEngine?.getDiagnostics?.()?.mode ?? 'cli',
            fsmonitorEnabled: entry.activeRepo?.gitCommonDir ? fsCfg.fsmonitorEnabled : null,
          },
          powertools: await safeDetectPowertools({ forceRefresh: false }),
          preferences,
          ...(hostFocusNonce ? { hostFocusNonce } : {}),
          ...(hostFocusApplied ? { hostFocusApplied } : {}),
        };
      }
    }

    // 在启动只读 Git 查询前锁定基准 revision，并在发现目标仓库后、执行 git status 前立即挂载 watcher，
    // 防止冷启动/切仓期间 git status 与 watcher 挂载之间的盲区漏掉文件变更。
    const snapshotStartRevision = eventBus.revision;
    let discoveredForCache = [];
    const powertoolsPromise = safeDetectPowertools({ forceRefresh });
    const snapshotBase = await discoverAndBuildSnapshot({
      workspaceUris: effectiveUris,
      selectedRepoId: effectiveSelectedRepoId,
      selectedWorktreePath: effectiveSelectedWorktreePath,
      lastFetchedAtByRepo,
      stashPopWorktreeKeys,
      graphScope,
      graphLimit,
      rustEngine,
      preDiscoveredRepos,
      onActiveRepoDiscovered: (activeDiscovery, discoveredRepos) => {
        discoveredForCache = Array.isArray(discoveredRepos) ? discoveredRepos : [];
        cacheDiscoveredRepos(discoveredForCache);
        if (activeDiscovery || reqSeq === snapshotSeq) {
          watcher.setTarget(activeDiscovery, { forceRefresh });
        }
      },
    });
    const powertools = await powertoolsPromise;

    if (!hasCustomSnapshotBuilder && discoveryKey && discoveredForCache.length > 0 && !preDiscoveredRepos) {
      setLruMapEntry(discoveryCache, discoveryKey, {
        cachedAt: nowFn(),
        repos: discoveredForCache,
      }, MAX_DISCOVERY_CACHE_ENTRIES);
    }

    const normalizedActiveRepo = applyActiveRepoRuntimeFlags(snapshotBase.activeRepo);
    const fsCfg = normalizedActiveRepo?.gitCommonDir
      ? await detectGitFsmonitorConfig(normalizedActiveRepo.gitCommonDir)
      : { fsmonitorEnabled: false };

    if (normalizedActiveRepo) {
      cacheRepoRecord(normalizedActiveRepo);
      recordWorkspaceSession(snapshotBase.workspaceKey, normalizedActiveRepo);
      watcher.applyStatusBudget(snapshotBase.changes, normalizedActiveRepo);
      if (!normalizedActiveRepo.isBare && normalizedActiveRepo.worktreePath) {
        writeOverviewCache(
          normalizedActiveRepo,
          buildRepoOverviewFromStatus(normalizedActiveRepo, {
            branchInfo: normalizedActiveRepo,
            changes: snapshotBase.changes,
          }),
        );
      }
    }

    // 仅最新快照更新默认回退上下文，避免并发乱序覆盖
    if (reqSeq === snapshotSeq) {
      lastWorkspaceUris = [...effectiveUris];
      lastDiscoveredSummaries = snapshotBase.repositories;
      currentActiveRepo = normalizedActiveRepo;
    }

    const watchState = normalizedActiveRepo
      ? watcher.getWatchState(normalizedActiveRepo)
      : { active: false, degraded: false, reason: null };

    const scopedRevision = snapshotBase.workspaceKey
      ? eventBus.getRevision(snapshotBase.workspaceKey)
      : eventBus.revision;
    const changedDuringQuery = scopedRevision > snapshotStartRevision;
    const snapshotRevision = changedDuringQuery ? snapshotStartRevision : scopedRevision;

    const snapshotData = {
      workspaceKey: snapshotBase.workspaceKey,
      revision: snapshotRevision,
      repositories: snapshotBase.repositories,
      activeRepo: normalizedActiveRepo,
      worktrees: snapshotBase.worktrees ?? [],
      changes: snapshotBase.changes,
      graph: snapshotBase.graph,
    };

    if (cacheKey) {
      if (
        normalizedActiveRepo &&
        snapshotBase.workspaceKey &&
        !changedDuringQuery &&
        watchState.active &&
        !watchState.degraded &&
        !hasPendingWatcherChange(normalizedActiveRepo)
      ) {
        writeCachedSnapshot(cacheKey, {
          cachedAt: nowFn(),
          workspaceKey: snapshotBase.workspaceKey,
          revision: snapshotRevision,
          activeRepo: normalizedActiveRepo,
          discoveredRepos: discoveredForCache,
          snapshotData,
        });
      } else {
        snapshotCache.delete(cacheKey);
      }
    }

    return {
      ...snapshotData,
      watchState,
      performance: {
        engine: rustEngine?.getDiagnostics?.()?.mode ?? 'cli',
        fsmonitorEnabled: normalizedActiveRepo?.gitCommonDir ? fsCfg.fsmonitorEnabled : null,
      },
      powertools,
      preferences,
      ...(hostFocusNonce ? { hostFocusNonce } : {}),
      ...(hostFocusApplied ? { hostFocusApplied } : {}),
    };
  };

  // 工作区文件变化只需刷新上区：沿用上次快照记录的仓库，只跑 status（优先常驻 Rust 引擎），不再重跑仓库发现、log 与 remote
  const handleStatus = async (rawBody) => {
    const body = assertPlainObject(rawBody);
    const workspaceKey = assertRequiredNonEmptyString(body.workspaceKey, 'workspaceKey');
    const sinceRevision = assertRevision(body.sinceRevision, 'sinceRevision');
    const repo = knownWorkspaces.get(workspaceKey)?.repoTarget;
    if (!repo?.worktreePath) {
      throw new AppError(ERROR_CODES.NO_REPOSITORY, '工作区会话已失效，需要重新加载完整快照。');
    }

    // 版本号在 git status 之前锁定，之后到达的变更由下一轮长轮询补上；
    // 若客户端还有未处理的 full 级变更，则不推进版本号，让下一轮长轮询立即返回 full。
    const revision = eventBus.pendingRefresh(workspaceKey, sinceRevision) === 'full'
      ? sinceRevision
      : eventBus.getRevision(workspaceKey);
    watcher.setTarget(repo);
    const [{ branchInfo, changes }, detectedOp] = await Promise.all([
      queryWorktreeStatus(repo.worktreePath, { rustEngine }),
      detectInProgressOp(repo.gitDir),
    ]);
    const [stashFound, worktreesSummary] = await Promise.all([
      hasAutoStashEntry(repo.worktreePath, {
        gitCommonDir: repo.gitCommonDir,
        stashCount: branchInfo.stashCount,
      }),
      queryWorktreesSummary(repo, branchInfo, worktreesSummaryCache),
    ]);
    const watchState = watcher.applyStatusBudget(changes, repo);
    const wtKey = toPathKey(repo.worktreePath);
    const hasStashPop = Boolean(wtKey && stashPopWorktreeKeys.has(wtKey));
    const inProgressOp = detectedOp ?? (hasStashPop ? { type: 'stash-pop', targetSha: null } : null);
    const hideAutoStash = Boolean(wtKey && dismissedAutoStashKeys.has(wtKey) && !hasStashPop);
    const hasAutoStash = hideAutoStash ? false : Boolean(stashFound || hasStashPop);
    const lastFetchedAt = lastFetchedAtByRepo.get(resolveCommonDirKey(repo)) ?? null;

    writeOverviewCache(repo, buildRepoOverviewFromStatus(repo, { branchInfo, changes }));

    return {
      workspaceKey,
      revision,
      activeRepo: {
        ...withHeadInfo(repo, branchInfo),
        inProgressOp,
        hasAutoStash,
        lastFetchedAt,
      },
      changes,
      watchState,
      worktreesSummary,
    };
  };

  const parseCommitRequest = (rawBody) => {
    const body = assertPlainObject(rawBody);
    const worktreePath = body.worktreePath == null ? null : assertRequiredNonEmptyString(body.worktreePath, 'worktreePath');
    const repoId = assertOptionalNonEmptyString(body.repoId, 'repoId');
    const workspaceUris = assertWorkspaceUris(body.workspaceUris);
    const sha = assertRequiredNonEmptyString(body.sha, 'sha');
    const parentSha = assertOptionalNonEmptyString(body.parentSha, 'parentSha');

    if (!SHA_PATTERN.test(sha) || (parentSha && !SHA_PATTERN.test(parentSha))) {
      throw new AppError(ERROR_CODES.INVALID_REQUEST, 'sha and parentSha must be 7-64 character hexadecimal strings.');
    }
    return { worktreePath, repoId, workspaceUris, sha, parentSha };
  };

  const handleCommitDetail = async (rawBody, context) => {
    const { worktreePath, repoId, workspaceUris, sha, parentSha } = parseCommitRequest(rawBody);
    if (context?.fixture === 'mock') {
      return mockFixture.getCommitDetail({ worktreePath, repoId, sha, parentSha });
    }

    const repo = await resolveAuthorizedRepo({ worktreePath, repoId, workspaceUris, allowBare: true });
    const repoCwd = repo.isBare ? repo.gitCommonDir : repo.worktreePath;
    return queryCommitDetail(repoCwd, sha, {
      parentSha,
      worktreePath: repo.worktreePath,
      isBare: repo.isBare,
    });
  };

  const handleCommitStats = async (rawBody, context) => {
    const { worktreePath, repoId, workspaceUris, sha } = parseCommitRequest(rawBody);
    if (context?.fixture === 'mock') {
      return mockFixture.getCommitStats({ worktreePath, repoId, sha });
    }

    const repo = await resolveAuthorizedRepo({ worktreePath, repoId, workspaceUris, allowBare: true });
    return queryCommitStats(repo.isBare ? repo.gitCommonDir : repo.worktreePath, sha);
  };

  const handleEventsWait = async (rawBody, context) => {
    const body = assertPlainObject(rawBody);
    const workspaceKey = body.workspaceKey === undefined || body.workspaceKey === null
      ? null
      : assertRequiredNonEmptyString(body.workspaceKey, 'workspaceKey');

    const sinceRevision = assertRevision(body.sinceRevision, 'sinceRevision');
    const lastHostFocusNonce = assertOptionalNonEmptyString(body.lastHostFocusNonce, 'lastHostFocusNonce');

    let timeoutMs;
    if (body.timeoutMs !== undefined) {
      if (typeof body.timeoutMs !== 'number' || !Number.isFinite(body.timeoutMs)) {
        throw new AppError(ERROR_CODES.INVALID_REQUEST, 'timeoutMs must be a finite number.');
      }
      timeoutMs = body.timeoutMs;
    }

    const pendingFocus = await readPendingHostFocus(lastHostFocusNonce);
    if (pendingFocus) {
      return {
        revision: eventBus.getRevision(workspaceKey),
        refresh: 'full',
      };
    }

    // Sidecar 重启、监听目标已被 LRU 淘汰或客户端版本号高于内存版本时立即唤醒重拉快照，
    // 确保已挂载前端面板自动恢复监听与授权上下文；多会话活跃期间通过 workspaceKey 隔离互不干扰。
    const session = workspaceKey ? knownWorkspaces.get(workspaceKey) : null;
    const watcherEvicted = Boolean(
      session?.repoTarget &&
      typeof watcher.touchTarget === 'function' &&
      !watcher.touchTarget(session.repoTarget),
    );
    if ((workspaceKey && !session) || watcherEvicted || sinceRevision > eventBus.revision) {
      return {
        revision: eventBus.getRevision(workspaceKey),
        refresh: 'full',
      };
    }

    return eventBus.waitForEvent({
      sinceRevision,
      timeoutMs,
      signal: context?.signal,
      scopeKey: workspaceKey,
    });
  };

  const handleStage = async (rawBody, context) => {
    const body = assertPlainObject(rawBody);
    const worktreePath = assertRequiredNonEmptyString(body.worktreePath, 'worktreePath');
    const workspaceUris = assertWorkspaceUris(body.workspaceUris);
    const all = assertOptionalBoolean(body.all, 'all') ?? false;
    const paths = assertOptionalStringArray(body.paths, 'paths');

    if (context?.fixture === 'mock') {
      return mockFixture.stage({ worktreePath, all, paths });
    }

    const repo = await resolveAuthorizedRepo({ worktreePath, workspaceUris });
    await stageChanges({
      worktreePath: repo.worktreePath,
      gitCommonDir: repo.gitCommonDir,
      all,
      paths,
    });
    const { revision } = bumpRepoRevision(repo, { repositoryWide: false });
    return { revision };
  };

  const handleUnstage = async (rawBody, context) => {
    const body = assertPlainObject(rawBody);
    const worktreePath = assertRequiredNonEmptyString(body.worktreePath, 'worktreePath');
    const workspaceUris = assertWorkspaceUris(body.workspaceUris);
    const all = assertOptionalBoolean(body.all, 'all') ?? false;
    const paths = assertOptionalStringArray(body.paths, 'paths');

    if (context?.fixture === 'mock') {
      return mockFixture.unstage({ worktreePath, all, paths });
    }

    const repo = await resolveAuthorizedRepo({ worktreePath, workspaceUris });
    await unstageChanges({
      worktreePath: repo.worktreePath,
      gitCommonDir: repo.gitCommonDir,
      all,
      paths,
    });
    const { revision } = bumpRepoRevision(repo, { repositoryWide: false });
    return { revision };
  };

  const handleDiscard = async (rawBody, context) => {
    const body = assertPlainObject(rawBody);
    const worktreePath = assertRequiredNonEmptyString(body.worktreePath, 'worktreePath');
    const workspaceUris = assertWorkspaceUris(body.workspaceUris);
    const allTracked = assertOptionalBoolean(body.allTracked, 'allTracked') ?? false;
    const untracked = assertOptionalBoolean(body.untracked, 'untracked') ?? false;
    const paths = assertOptionalStringArray(body.paths, 'paths');

    if (context?.fixture === 'mock') {
      return mockFixture.discard({ worktreePath, allTracked, paths, untracked });
    }

    const repo = await resolveAuthorizedRepo({ worktreePath, workspaceUris });
    await discardChanges({
      worktreePath: repo.worktreePath,
      gitCommonDir: repo.gitCommonDir,
      allTracked,
      paths,
      untracked,
    });
    const { revision } = bumpRepoRevision(repo, { repositoryWide: false });
    return { revision };
  };

  const handleCommit = async (rawBody, context) => {
    const body = assertPlainObject(rawBody);
    const worktreePath = assertRequiredNonEmptyString(body.worktreePath, 'worktreePath');
    const workspaceUris = assertWorkspaceUris(body.workspaceUris);
    if (typeof body.message !== 'string') {
      throw new AppError(ERROR_CODES.INVALID_REQUEST, 'message must be a string.');
    }
    const autoStageAll = assertOptionalBoolean(body.autoStageAll, 'autoStageAll') ?? false;
    const autoGenerateMessage = assertOptionalBoolean(body.autoGenerateMessage, 'autoGenerateMessage') ?? false;

    if (context?.fixture === 'mock') {
      return mockFixture.commit({
        worktreePath,
        message: body.message,
        autoStageAll,
        autoGenerateMessage,
      });
    }

    if (body.message.trim().length === 0 && !autoGenerateMessage) {
      throw new AppError(ERROR_CODES.EMPTY_COMMIT_MESSAGE, '提交说明不能为空。');
    }

    const repo = await resolveAuthorizedRepo({ worktreePath, workspaceUris });
    const result = await commitChanges({
      worktreePath: repo.worktreePath,
      gitCommonDir: repo.gitCommonDir,
      message: body.message,
      autoStageAll,
      autoGenerateMessage,
    });
    clearStashPopForWorktree(repo.worktreePath);
    const { revision } = bumpRepoRevision(repo, { repositoryWide: true });
    return {
      revision,
      sha: result.sha,
      message: result.message,
      generatedMessage: Boolean(result.generatedMessage),
    };
  };

  const getRepoRevision = (repo) => {
    const scopeKeys = resolveAffectedWorkspaceKeys({ channel: 'metadata', target: repo });
    if (scopeKeys.length === 0) {
      return eventBus.revision;
    }
    let latest = 0;
    for (const key of scopeKeys) {
      latest = Math.max(latest, eventBus.getRevision(key));
    }
    return latest;
  };

  const recordFetchAttempt = (commonDirKey, timestamp) => {
    setLruMapEntry(lastFetchAtByRepo, commonDirKey, timestamp, MAX_FETCH_COOLDOWN_ENTRIES);
  };

  const recordSuccessfulFetch = (commonDirKey, timestamp) => {
    recordFetchAttempt(commonDirKey, timestamp);
    setLruMapEntry(lastFetchedAtByRepo, commonDirKey, timestamp, MAX_FETCH_COOLDOWN_ENTRIES);
  };

  const trackInFlightFetch = async (commonDirKey, task) => {
    inFlightFetchCounts.set(commonDirKey, (inFlightFetchCounts.get(commonDirKey) ?? 0) + 1);
    try {
      return await task();
    } finally {
      const next = (inFlightFetchCounts.get(commonDirKey) ?? 0) - 1;
      if (next <= 0) {
        inFlightFetchCounts.delete(commonDirKey);
      } else {
        inFlightFetchCounts.set(commonDirKey, next);
      }
    }
  };

  const runBackgroundFetch = async ({ worktreePath, repoId, workspaceUris }) => {
    let repo;
    try {
      repo = await resolveAuthorizedRepo({ worktreePath, repoId, workspaceUris, allowBare: true });
    } catch (error) {
      const appError = toAppError(error);
      return {
        fetched: false,
        updated: false,
        skipped: 'error',
        errorCode: appError.code,
        revision: null,
      };
    }

    const commonDirKey = resolveCommonDirKey(repo);
    const baseRevision = getRepoRevision(repo);

    if ((inFlightFetchCounts.get(commonDirKey) ?? 0) > 0) {
      return { fetched: false, updated: false, skipped: 'in_flight', revision: baseRevision };
    }

    const lastAttemptAt = lastFetchAtByRepo.get(commonDirKey);
    if (lastAttemptAt !== undefined && nowFn() - lastAttemptAt < autoFetchCooldownMs) {
      return { fetched: false, updated: false, skipped: 'cooldown', revision: baseRevision };
    }

    if (hasPendingRepositoryWriteFn(repo.gitCommonDir)) {
      return { fetched: false, updated: false, skipped: 'busy', revision: baseRevision };
    }

    return trackInFlightFetch(commonDirKey, async () => {
      try {
        const { updated } = await fetchRepositoryFn({
          worktreePath: repo.worktreePath,
          gitCommonDir: repo.gitCommonDir,
          timeoutMs: autoFetchTimeoutMs,
          detectChanges: true,
        });
        const fetchedAt = nowFn();
        recordSuccessfulFetch(commonDirKey, fetchedAt);
        if (!updated) {
          return { fetched: true, updated: false, skipped: null, revision: getRepoRevision(repo), lastFetchedAt: fetchedAt };
        }
        const { revision } = bumpRepoRevision(repo, { repositoryWide: true });
        return { fetched: true, updated: true, skipped: null, revision, lastFetchedAt: fetchedAt };
      } catch (error) {
        recordFetchAttempt(commonDirKey, nowFn());
        const appError = toAppError(error);
        return {
          fetched: false,
          updated: false,
          skipped: 'error',
          errorCode: appError.code,
          revision: getRepoRevision(repo),
        };
      }
    });
  };

  const handleRemoteFetch = async (rawBody, context) => {
    const body = assertPlainObject(rawBody);
    const worktreePath = body.worktreePath == null ? null : assertRequiredNonEmptyString(body.worktreePath, 'worktreePath');
    const repoId = assertOptionalNonEmptyString(body.repoId, 'repoId');
    const workspaceUris = assertWorkspaceUris(body.workspaceUris);
    const background = assertOptionalBoolean(body.background, 'background') ?? false;

    if (context?.fixture === 'mock') {
      if (background) {
        return { fetched: false, updated: false, skipped: 'mock', revision: null };
      }
      return mockFixture.fetch({ worktreePath, repoId });
    }

    if (background) {
      return runBackgroundFetch({ worktreePath, repoId, workspaceUris });
    }

    const repo = await resolveAuthorizedRepo({ worktreePath, repoId, workspaceUris, allowBare: true });
    const commonDirKey = resolveCommonDirKey(repo);
    let lastFetchedAt = null;
    await trackInFlightFetch(commonDirKey, async () => {
      await fetchRepositoryFn({
        worktreePath: repo.worktreePath,
        gitCommonDir: repo.gitCommonDir,
      });
      lastFetchedAt = nowFn();
      recordSuccessfulFetch(commonDirKey, lastFetchedAt);
    });
    const { revision } = bumpRepoRevision(repo, { repositoryWide: true });
    return { revision, lastFetchedAt };
  };

  const handleRemotePull = async (rawBody, context) => {
    const body = assertPlainObject(rawBody);
    const worktreePath = assertRequiredNonEmptyString(body.worktreePath, 'worktreePath');
    const workspaceUris = assertWorkspaceUris(body.workspaceUris);
    const strategy = assertOptionalUpdateStrategy(body.strategy);
    const autoStash = assertOptionalBoolean(body.autoStash, 'autoStash');

    if (context?.fixture === 'mock') {
      return mockFixture.pull({ worktreePath, strategy, autoStash });
    }

    const repo = await resolveAuthorizedRepo({ worktreePath, workspaceUris });
    const result = await pullBranch({
      worktreePath: repo.worktreePath,
      gitCommonDir: repo.gitCommonDir,
      gitDir: repo.gitDir,
      strategy,
      autoStash,
    });
    syncStashTrackingAfterOp(repo.worktreePath, result);
    const { revision } = bumpRepoRevision(repo, { repositoryWide: true });
    return { ...result, revision };
  };

  const handleRemotePush = async (rawBody, context) => {
    const body = assertPlainObject(rawBody);
    if (body.force || body.forceWithLease) {
      throw new AppError(ERROR_CODES.INVALID_REQUEST, 'V1 禁用 --force 与 --force-with-lease 强制推送。');
    }
    const worktreePath = assertRequiredNonEmptyString(body.worktreePath, 'worktreePath');
    const remote = assertOptionalNonEmptyString(body.remote, 'remote');
    const workspaceUris = assertWorkspaceUris(body.workspaceUris);

    if (context?.fixture === 'mock') {
      return mockFixture.push({ worktreePath, remote });
    }

    const repo = await resolveAuthorizedRepo({ worktreePath, workspaceUris });
    await pushBranch({
      worktreePath: repo.worktreePath,
      gitCommonDir: repo.gitCommonDir,
      remote: remote ?? undefined,
    });
    const { revision } = bumpRepoRevision(repo, { repositoryWide: true });
    return { revision };
  };

  const handleRemoteSync = async (rawBody, context) => {
    const body = assertPlainObject(rawBody);
    const worktreePath = assertRequiredNonEmptyString(body.worktreePath, 'worktreePath');
    const workspaceUris = assertWorkspaceUris(body.workspaceUris);
    const prefs = await preferencesStore.load();
    const strategy = assertOptionalUpdateStrategy(body.strategy) ?? prefs.defaultUpdateStrategy ?? 'merge';
    const autoStash = assertOptionalBoolean(body.autoStash, 'autoStash') ?? prefs.autoStashOnUpdate ?? true;

    if (context?.fixture === 'mock') {
      return mockFixture.sync({ worktreePath, strategy, autoStash });
    }

    const repo = await resolveAuthorizedRepo({ worktreePath, workspaceUris });
    const result = await syncBranch({
      worktreePath: repo.worktreePath,
      gitCommonDir: repo.gitCommonDir,
      gitDir: repo.gitDir,
      strategy,
      autoStash,
    });
    syncStashTrackingAfterOp(repo.worktreePath, result);
    const { revision } = bumpRepoRevision(repo, { repositoryWide: true });
    return { ...result, revision };
  };

  const handleRemoteUpdate = async (rawBody, context) => {
    const body = assertPlainObject(rawBody);
    const worktreePath = assertRequiredNonEmptyString(body.worktreePath, 'worktreePath');
    const workspaceUris = assertWorkspaceUris(body.workspaceUris);
    const prefs = await preferencesStore.load();
    const strategy = assertOptionalUpdateStrategy(body.strategy) ?? prefs.defaultUpdateStrategy ?? 'merge';
    const autoStash = assertOptionalBoolean(body.autoStash, 'autoStash') ?? prefs.autoStashOnUpdate ?? true;

    if (context?.fixture === 'mock') {
      return mockFixture.update({ worktreePath, strategy, autoStash });
    }

    const repo = await resolveAuthorizedRepo({ worktreePath, workspaceUris });
    const result = await updateBranch({
      worktreePath: repo.worktreePath,
      gitCommonDir: repo.gitCommonDir,
      gitDir: repo.gitDir,
      strategy,
      autoStash,
    });
    syncStashTrackingAfterOp(repo.worktreePath, result);
    const { revision } = bumpRepoRevision(repo, { repositoryWide: true });
    return { ...result, revision };
  };

  const handleBranches = async (rawBody, context) => {
    const body = assertPlainObject(rawBody);
    const worktreePath = body.worktreePath == null ? null : assertRequiredNonEmptyString(body.worktreePath, 'worktreePath');
    const repoId = assertOptionalNonEmptyString(body.repoId, 'repoId');
    const workspaceUris = assertWorkspaceUris(body.workspaceUris);

    if (context?.fixture === 'mock') {
      return mockFixture.getBranches({ worktreePath, repoId });
    }

    const repo = await resolveAuthorizedRepo({ worktreePath, repoId, workspaceUris, allowBare: true });
    const repoCwd = repo.isBare ? repo.gitCommonDir : repo.worktreePath;
    const discoveredWorktrees = repo.isBare
      ? []
      : await listDiscoveredWorktrees(repoCwd, repo.gitCommonDir);
    const baseInfo = repo.isBare
      ? { baseBranch: null, baseRef: null }
      : await detectBaseBranch(repoCwd, discoveredWorktrees);
    return queryBranches(repoCwd, discoveredWorktrees, {
      baseBranch: baseInfo.baseBranch,
      baseRef: baseInfo.baseRef,
    });
  };

  const handleBranchCheckout = async (rawBody, context) => {
    const body = assertPlainObject(rawBody);
    const worktreePath = assertRequiredNonEmptyString(body.worktreePath, 'worktreePath');
    const workspaceUris = assertWorkspaceUris(body.workspaceUris);
    const isRemote = assertOptionalBoolean(body.isRemote, 'isRemote') ?? false;
    const branch = assertOptionalNonEmptyString(body.branch, 'branch');
    const localName = assertOptionalNonEmptyString(body.localName, 'localName');
    const remoteRef = assertOptionalNonEmptyString(body.remoteRef, 'remoteRef');

    if (context?.fixture === 'mock') {
      return mockFixture.checkoutBranch({
        worktreePath,
        isRemote,
        branch: branch ?? undefined,
        localName: localName ?? undefined,
        remoteRef: remoteRef ?? undefined,
      });
    }

    const repo = await resolveAuthorizedRepo({ worktreePath, workspaceUris });
    const result = await checkoutBranch({
      worktreePath: repo.worktreePath,
      gitCommonDir: repo.gitCommonDir,
      gitDir: repo.gitDir,
      isRemote,
      branch: branch ?? undefined,
      localName: localName ?? undefined,
      remoteRef: remoteRef ?? undefined,
    });
    clearStashPopForWorktree(repo.worktreePath);
    const { revision } = bumpRepoRevision(repo, { repositoryWide: true });
    return { ...result, revision };
  };

  const handleBranchCreate = async (rawBody, context) => {
    const body = assertPlainObject(rawBody);
    const worktreePath = assertRequiredNonEmptyString(body.worktreePath, 'worktreePath');
    const workspaceUris = assertWorkspaceUris(body.workspaceUris);
    const name = assertRequiredNonEmptyString(body.name, 'name');
    const startPoint = assertOptionalNonEmptyString(body.startPoint, 'startPoint');
    const checkout = assertOptionalBoolean(body.checkout, 'checkout') ?? true;

    if (context?.fixture === 'mock') {
      return mockFixture.createBranch({ worktreePath, name, startPoint, checkout });
    }

    const repo = await resolveAuthorizedRepo({ worktreePath, workspaceUris });
    const result = await createBranch({
      worktreePath: repo.worktreePath,
      gitCommonDir: repo.gitCommonDir,
      name,
      startPoint,
      checkout,
    });
    const { revision } = bumpRepoRevision(repo, { repositoryWide: true });
    return { ...result, revision };
  };

  const handleBranchDelete = async (rawBody, context) => {
    const body = assertPlainObject(rawBody);
    const worktreePath = assertRequiredNonEmptyString(body.worktreePath, 'worktreePath');
    const workspaceUris = assertWorkspaceUris(body.workspaceUris);
    const name = assertRequiredNonEmptyString(body.name, 'name');
    const force = assertOptionalBoolean(body.force, 'force') ?? false;

    if (context?.fixture === 'mock') {
      return mockFixture.deleteBranch({ worktreePath, name, force });
    }

    const repo = await resolveAuthorizedRepo({ worktreePath, workspaceUris });
    const result = await deleteBranch({
      worktreePath: repo.worktreePath,
      gitCommonDir: repo.gitCommonDir,
      name,
      force,
    });
    const { revision } = bumpRepoRevision(repo, { repositoryWide: true });
    return { ...result, revision };
  };

  const handleBranchMerge = async (rawBody, context) => {
    const body = assertPlainObject(rawBody);
    const worktreePath = assertRequiredNonEmptyString(body.worktreePath, 'worktreePath');
    const workspaceUris = assertWorkspaceUris(body.workspaceUris);
    const sourceRef = assertRequiredNonEmptyString(body.sourceRef, 'sourceRef');
    const noFf = assertOptionalBoolean(body.noFf, 'noFf') ?? false;

    if (context?.fixture === 'mock') {
      return mockFixture.mergeBranch({ worktreePath, sourceRef, noFf });
    }

    const repo = await resolveAuthorizedRepo({ worktreePath, workspaceUris });
    const result = await mergeBranch({
      worktreePath: repo.worktreePath,
      gitCommonDir: repo.gitCommonDir,
      gitDir: repo.gitDir,
      sourceRef,
      noFf,
    });
    syncStashTrackingAfterOp(repo.worktreePath, result);
    const { revision } = bumpRepoRevision(repo, { repositoryWide: true });
    return { ...result, revision };
  };

  const handleCherryPick = async (rawBody, context) => {
    const body = assertPlainObject(rawBody);
    const worktreePath = assertRequiredNonEmptyString(body.worktreePath, 'worktreePath');
    const workspaceUris = assertWorkspaceUris(body.workspaceUris);
    const sha = assertRequiredNonEmptyString(body.sha, 'sha');
    if (!SHA_PATTERN.test(sha)) {
      throw new AppError(ERROR_CODES.INVALID_REQUEST, 'sha must be a 7-64 character hexadecimal string.');
    }

    if (context?.fixture === 'mock') {
      return mockFixture.cherryPickCommit({ worktreePath, sha });
    }

    const repo = await resolveAuthorizedRepo({ worktreePath, workspaceUris });
    const result = await cherryPickCommit({
      worktreePath: repo.worktreePath,
      gitCommonDir: repo.gitCommonDir,
      gitDir: repo.gitDir,
      sha,
    });
    syncStashTrackingAfterOp(repo.worktreePath, result);
    const { revision } = bumpRepoRevision(repo, { repositoryWide: true });
    return { ...result, revision };
  };

  const handleConflictContinue = async (rawBody, context) => {
    const body = assertPlainObject(rawBody);
    const worktreePath = assertRequiredNonEmptyString(body.worktreePath, 'worktreePath');
    const workspaceUris = assertWorkspaceUris(body.workspaceUris);

    if (context?.fixture === 'mock') {
      return mockFixture.continueConflict({ worktreePath });
    }

    const repo = await resolveAuthorizedRepo({ worktreePath, workspaceUris });
    const wtKey = toPathKey(repo.worktreePath);
    const result = await continueConflict({
      worktreePath: repo.worktreePath,
      gitCommonDir: repo.gitCommonDir,
      gitDir: repo.gitDir,
      isStashPop: Boolean(wtKey && stashPopWorktreeKeys.has(wtKey)),
    });
    syncStashTrackingAfterOp(repo.worktreePath, result);
    const { revision } = bumpRepoRevision(repo, { repositoryWide: true });
    return { ...result, revision };
  };

  const handleConflictAbort = async (rawBody, context) => {
    const body = assertPlainObject(rawBody);
    const worktreePath = assertRequiredNonEmptyString(body.worktreePath, 'worktreePath');
    const workspaceUris = assertWorkspaceUris(body.workspaceUris);

    if (context?.fixture === 'mock') {
      return mockFixture.abortConflict({ worktreePath });
    }

    const repo = await resolveAuthorizedRepo({ worktreePath, workspaceUris });
    const wtKey = toPathKey(repo.worktreePath);
    const result = await abortConflict({
      worktreePath: repo.worktreePath,
      gitCommonDir: repo.gitCommonDir,
      gitDir: repo.gitDir,
      isStashPop: Boolean(wtKey && stashPopWorktreeKeys.has(wtKey)),
    });
    clearStashPopForWorktree(repo.worktreePath);
    const { revision } = bumpRepoRevision(repo, { repositoryWide: true });
    return { ...result, revision };
  };

  const handleConflictAiResolve = async (rawBody, context) => {
    const body = assertPlainObject(rawBody);
    const worktreePath = assertRequiredNonEmptyString(body.worktreePath, 'worktreePath');
    const workspaceUris = assertWorkspaceUris(body.workspaceUris);
    const conversationId = body.conversationId === undefined || body.conversationId === null
      ? undefined
      : (typeof body.conversationId === 'string' ? body.conversationId : undefined);
    const localeRaw = assertOptionalNonEmptyString(body.locale, 'locale');
    if (localeRaw !== null && localeRaw !== 'zh-CN' && localeRaw !== 'en') {
      throw new AppError(ERROR_CODES.INVALID_REQUEST, 'locale must be "zh-CN" or "en".');
    }
    const prefs = await preferencesStore.load();
    const locale = localeRaw ?? (prefs.locale === 'en' ? 'en' : 'zh-CN');

    if (context?.fixture === 'mock') {
      return mockFixture.resolveConflictWithAi({ worktreePath, conversationId, locale });
    }

    const repo = await resolveAuthorizedRepo({ worktreePath, workspaceUris });
    const wtKey = toPathKey(repo.worktreePath);
    return resolveConflictWithAi({
      worktreePath: repo.worktreePath,
      gitDir: repo.gitDir,
      conversationId,
      locale,
      isStandalone,
      inProgressOp: wtKey && stashPopWorktreeKeys.has(wtKey) ? { type: 'stash-pop' } : null,
      runAgentApiFn,
    });
  };

  const handleConflictDismissStash = async (rawBody, context) => {
    const body = assertPlainObject(rawBody);
    const worktreePath = assertRequiredNonEmptyString(body.worktreePath, 'worktreePath');
    const workspaceUris = assertWorkspaceUris(body.workspaceUris);

    if (context?.fixture === 'mock') {
      return mockFixture.dismissStash({ worktreePath });
    }

    const repo = await resolveAuthorizedRepo({ worktreePath, workspaceUris });
    const wtKey = toPathKey(repo.worktreePath);
    if (wtKey) {
      stashPopWorktreeKeys.delete(wtKey);
      dismissedAutoStashKeys.add(wtKey);
    }
    const { revision } = bumpRepoRevision(repo, { repositoryWide: true });
    return { revision, dismissed: true };
  };

  const handleWorktreeRemove = async (rawBody, context) => {
    const body = assertPlainObject(rawBody);
    const worktreePath = assertRequiredNonEmptyString(body.worktreePath, 'worktreePath');
    const targetWorktreePath = assertRequiredNonEmptyString(body.targetWorktreePath, 'targetWorktreePath');
    const deleteBranchFlag = assertOptionalBoolean(body.deleteBranch, 'deleteBranch') ?? false;
    const workspaceUris = assertWorkspaceUris(body.workspaceUris);

    if (context?.fixture === 'mock') {
      return mockFixture.removeWorktree({ worktreePath, targetWorktreePath, deleteBranch: deleteBranchFlag });
    }

    const repo = await resolveAuthorizedRepo({ worktreePath, workspaceUris });
    const result = await removeWorktree({
      worktreePath: repo.worktreePath,
      gitCommonDir: repo.gitCommonDir,
      targetWorktreePath,
      conversationWorktreePath: repo.conversationWorktreePath ?? repo.worktreePath,
      deleteBranch: deleteBranchFlag,
    });
    const removedKey = toPathKey(result.removedPath);
    if (removedKey) {
      stashPopWorktreeKeys.delete(removedKey);
      dismissedAutoStashKeys.delete(removedKey);
      authorizedByWorktreeKey.delete(removedKey);
      authorizedEntries.delete(`wt:${removedKey}`);
    }
    const { revision } = bumpRepoRevision(repo, { repositoryWide: true });
    return { ...result, revision };
  };

  const handleWorktreePrune = async (rawBody, context) => {
    const body = assertPlainObject(rawBody);
    const worktreePath = assertRequiredNonEmptyString(body.worktreePath, 'worktreePath');
    const workspaceUris = assertWorkspaceUris(body.workspaceUris);

    if (context?.fixture === 'mock') {
      return mockFixture.pruneWorktrees({ worktreePath });
    }

    const repo = await resolveAuthorizedRepo({ worktreePath, workspaceUris });
    const result = await pruneWorktrees({
      worktreePath: repo.worktreePath,
      gitCommonDir: repo.gitCommonDir,
    });
    const { revision } = bumpRepoRevision(repo, { repositoryWide: true });
    return { ...result, revision };
  };

  const handlePreferences = async (rawBody) => {
    const body = assertPlainObject(rawBody);
    const allowedPatch = {};
    for (const key of [
      'locale',
      'graphScope',
      'splitRatio',
      'activeTab',
      'reposCollapsed',
      'worktreesCollapsed',
      'graphBranchesOpen',
      'defaultUpdateStrategy',
      'autoStashOnUpdate',
      'autoFetchIntervalSec',
    ]) {
      if (body[key] !== undefined) {
        allowedPatch[key] = body[key];
      }
    }
    return preferencesStore.update(allowedPatch);
  };

  const resolveAuthorizedBatchRepos = async ({ worktreePaths, workspaceUris, allowCachedDiscovery = false }) => {
    const seenIds = new Set();
    const targets = [];

    if (Array.isArray(worktreePaths) && worktreePaths.length > 0) {
      for (const wtPath of worktreePaths) {
        const repo = await resolveAuthorizedRepo({
          worktreePath: wtPath,
          workspaceUris,
          allowBare: true,
        });
        if (seenIds.has(repo.id)) continue;
        seenIds.add(repo.id);
        targets.push(repo);
      }
      return targets;
    }

    const uris = Array.isArray(workspaceUris) && workspaceUris.length > 0
      ? workspaceUris
      : lastWorkspaceUris;
    const discovered = uris.length > 0
      ? await refreshAuthorizedDiscovery(uris, { allowCached: allowCachedDiscovery })
      : [];
    for (const repo of discovered) {
      if (!repo?.id || seenIds.has(repo.id)) continue;
      seenIds.add(repo.id);
      targets.push(repo);
    }
    if (targets.length === 0) {
      for (const summary of lastDiscoveredSummaries) {
        const repo = await resolveAuthorizedRepo({
          worktreePath: summary.worktreePath ?? undefined,
          repoId: summary.id,
          workspaceUris: uris,
          allowBare: true,
        }).catch(() => null);
        if (!repo || seenIds.has(repo.id)) continue;
        seenIds.add(repo.id);
        targets.push(repo);
      }
    }
    return targets;
  };

  const handleReposBatchCheckout = async (rawBody, context) => {
    const body = assertPlainObject(rawBody);
    const branch = assertRequiredNonEmptyString(body.branch, 'branch');
    const worktreePaths = assertOptionalStringArray(body.worktreePaths, 'worktreePaths');
    const workspaceUris = assertWorkspaceUris(body.workspaceUris);

    if (context?.fixture === 'mock') {
      return mockFixture.batchCheckout({ branch, worktreePaths });
    }

    const repos = await resolveAuthorizedBatchRepos({ worktreePaths, workspaceUris });
    const result = await batchCheckoutRepos({ repos, branch });
    let lastRevision = eventBus.revision;
    let mutated = false;
    for (const item of result.results) {
      if (item.outcome === 'switched') {
        const matched = repos.find((r) => r.id === item.repoId);
        if (matched) {
          mutated = true;
          lastRevision = bumpRepoRevision(matched, { repositoryWide: true }).revision;
        }
      }
    }
    if (mutated) {
      snapshotCache.clear();
    }
    return { ...result, revision: lastRevision };
  };

  const handleReposBatchUpdate = async (rawBody, context) => {
    const body = assertPlainObject(rawBody);
    const worktreePaths = assertOptionalStringArray(body.worktreePaths, 'worktreePaths');
    const workspaceUris = assertWorkspaceUris(body.workspaceUris);
    const prefs = await preferencesStore.load();
    const strategy = assertOptionalUpdateStrategy(body.strategy) ?? prefs.defaultUpdateStrategy ?? 'merge';
    const autoStash = assertOptionalBoolean(body.autoStash, 'autoStash') ?? prefs.autoStashOnUpdate ?? true;

    if (context?.fixture === 'mock') {
      return mockFixture.batchUpdate({ strategy, autoStash, worktreePaths });
    }

    const repos = await resolveAuthorizedBatchRepos({ worktreePaths, workspaceUris });
    const result = await batchUpdateRepos({ repos, strategy, autoStash });
    let lastRevision = eventBus.revision;
    let mutated = false;
    for (const item of result.results) {
      if (item.outcome === 'updated' || item.outcome === 'conflict') {
        syncStashTrackingAfterOp(item.worktreePath, item);
        const matched = repos.find((r) => r.id === item.repoId);
        if (matched) {
          mutated = true;
          lastRevision = bumpRepoRevision(matched, { repositoryWide: true }).revision;
        }
      }
    }
    if (mutated) {
      snapshotCache.clear();
    }
    return { ...result, revision: lastRevision };
  };

  const handlePowertoolsStatus = async (rawBody, context) => {
    const body = assertPlainObject(rawBody);
    const forceRefresh = assertOptionalBoolean(body.forceRefresh, 'forceRefresh') ?? false;

    if (context?.fixture === 'mock') {
      return mockFixture.getPowertoolsStatus();
    }

    return safeDetectPowertools({ forceRefresh });
  };

  const handlePluginUpdateCheck = async (rawBody, context) => {
    const body = assertPlainObject(rawBody);
    const forceRefresh = assertOptionalBoolean(body.forceRefresh, 'forceRefresh') ?? false;

    if (context?.fixture === 'mock') {
      return mockFixture.getPluginUpdateStatus();
    }

    if (!pluginUpdater) {
      return {
        status: 'unconfigured',
        currentVersion: '0.0.0',
        latestVersion: null,
        releaseTag: null,
        releaseUrl: null,
        releaseNotes: '',
        publishedAt: null,
        repo: null,
        isLinkedInstall: false,
        canInstall: false,
        installBlockedReason: null,
        bundleAsset: null,
        checksumUrl: null,
        nativeAsset: null,
        errorMessage: null,
        bootId: 'unavailable',
        checkedAt: nowFn(),
      };
    }

    return pluginUpdater.checkForUpdate({
      forceRefresh,
      signal: context?.signal,
    });
  };

  const handlePluginUpdateApply = async (rawBody, context) => {
    const body = assertPlainObject(rawBody);
    let expectedVersion;
    if (body.expectedVersion !== undefined && body.expectedVersion !== null) {
      if (typeof body.expectedVersion !== 'string') {
        throw new AppError(ERROR_CODES.INVALID_REQUEST, 'expectedVersion must be a string.');
      }
      const trimmed = body.expectedVersion.trim();
      if (trimmed.length > 64 || CONTROL_CHAR_PATTERN.test(trimmed)) {
        throw new AppError(ERROR_CODES.INVALID_REQUEST, 'Invalid expectedVersion.');
      }
      expectedVersion = trimmed || undefined;
    }

    if (context?.fixture === 'mock') {
      return mockFixture.applyPluginUpdate({ expectedVersion });
    }

    if (!pluginUpdater) {
      throw new AppError(ERROR_CODES.INVALID_REQUEST, 'Plugin updater is unavailable in this environment.', {
        statusCode: 409,
      });
    }

    return pluginUpdater.applyUpdate({
      expectedVersion,
      signal: context?.signal,
    });
  };

  const assertIgnoreTarget = (rawTarget) => {
    if (rawTarget === undefined) {
      return '.gitignore';
    }
    if (typeof rawTarget !== 'string' || !ALLOWED_IGNORE_TARGETS.includes(rawTarget)) {
      throw new AppError(
        ERROR_CODES.INVALID_REQUEST,
        `Invalid target "${String(rawTarget)}". Allowed: ${ALLOWED_IGNORE_TARGETS.join(', ')}.`,
      );
    }
    return rawTarget;
  };

  const handleChangesIgnore = async (rawBody, context) => {
    const body = assertPlainObject(rawBody);
    const worktreePath = assertRequiredNonEmptyString(body.worktreePath, 'worktreePath');
    const pattern = assertRequiredNonEmptyString(body.pattern, 'pattern');
    const target = assertIgnoreTarget(body.target);
    const untrackPaths = assertOptionalStringArray(body.untrackPaths, 'untrackPaths');
    const workspaceUris = assertWorkspaceUris(body.workspaceUris);

    if (context?.fixture === 'mock') {
      return mockFixture.ignorePattern({
        worktreePath,
        pattern,
        target,
        untrackPaths,
      });
    }

    const repo = await resolveAuthorizedRepo({ worktreePath, workspaceUris });
    const result = await addIgnorePattern({
      worktreePath: repo.worktreePath,
      gitCommonDir: repo.gitCommonDir,
      pattern,
      target,
      untrackPaths,
    });
    const { revision } = bumpRepoRevision(repo, { repositoryWide: target === '.git/info/exclude' });
    return { ...result, revision };
  };

  const handleChangesUnignore = async (rawBody, context) => {
    const body = assertPlainObject(rawBody);
    const worktreePath = assertRequiredNonEmptyString(body.worktreePath, 'worktreePath');
    const pattern = assertRequiredNonEmptyString(body.pattern, 'pattern');
    const target = assertIgnoreTarget(body.target);
    const removeEmptyFile = assertOptionalBoolean(body.removeEmptyFile, 'removeEmptyFile') ?? false;
    const retrackPaths = assertOptionalStringArray(body.retrackPaths, 'retrackPaths');
    const workspaceUris = assertWorkspaceUris(body.workspaceUris);

    if (context?.fixture === 'mock') {
      return mockFixture.unignorePattern({
        worktreePath,
        pattern,
        target,
        removeEmptyFile,
        retrackPaths,
      });
    }

    const repo = await resolveAuthorizedRepo({ worktreePath, workspaceUris });
    const result = await removeIgnorePattern({
      worktreePath: repo.worktreePath,
      gitCommonDir: repo.gitCommonDir,
      pattern,
      target,
      removeEmptyFile,
      retrackPaths,
    });
    const { revision } = bumpRepoRevision(repo, { repositoryWide: target === '.git/info/exclude' });
    return { ...result, revision };
  };

  const handleReposOverview = async (rawBody, context) => {
    const body = assertPlainObject(rawBody);
    const worktreePaths = assertOptionalStringArray(body.worktreePaths, 'worktreePaths');
    const workspaceUris = assertWorkspaceUris(body.workspaceUris);
    const forceRefresh = assertOptionalBoolean(body.forceRefresh, 'forceRefresh') ?? false;
    let maxPreviewFiles = 20;
    if (body.maxPreviewFiles !== undefined) {
      if (typeof body.maxPreviewFiles !== 'number' || !Number.isInteger(body.maxPreviewFiles) || body.maxPreviewFiles < 1) {
        throw new AppError(ERROR_CODES.INVALID_REQUEST, 'maxPreviewFiles must be a positive integer.');
      }
      maxPreviewFiles = Math.min(50, body.maxPreviewFiles);
    }

    if (context?.fixture === 'mock') {
      return mockFixture.getReposOverview({ worktreePaths, maxPreviewFiles });
    }

    const repos = await resolveAuthorizedBatchRepos({
      worktreePaths,
      workspaceUris,
      allowCachedDiscovery: !forceRefresh,
    });
    const preloadedById = new Map();
    if (!forceRefresh) {
      for (const repo of repos) {
        if (!repo || repo.isBare || !repo.worktreePath) continue;
        const cached = readValidOverviewCache(repo);
        if (cached && (!cached.previewTruncated || (cached.previewFiles?.length ?? 0) >= maxPreviewFiles)) {
          preloadedById.set(
            repo.id,
            cached.previewFiles && cached.previewFiles.length > maxPreviewFiles
              ? { ...cached, previewFiles: cached.previewFiles.slice(0, maxPreviewFiles), previewTruncated: true }
              : cached,
          );
        }
      }
    }

    const result = await queryReposOverview({
      repos,
      maxPreviewFiles,
      preloadedById,
      rustEngine,
    });
    const repoById = new Map(repos.map((repo) => [repo.id, repo]));
    for (const item of result.repos) {
      if (!item || item.isBare || item.error || preloadedById.has(item.id)) continue;
      const sourceRepo = repoById.get(item.id);
      if (sourceRepo) {
        writeOverviewCache(sourceRepo, item);
      }
    }
    return result;
  };

  const handleRepoOptimizeGit = async (rawBody, context) => {
    const body = assertPlainObject(rawBody);
    const worktreePath = assertRequiredNonEmptyString(body.worktreePath, 'worktreePath');
    const workspaceUris = assertWorkspaceUris(body.workspaceUris);

    if (context?.fixture === 'mock') {
      return mockFixture.optimizeGitRepo({ worktreePath });
    }

    const repo = await resolveAuthorizedRepo({ worktreePath, workspaceUris });
    const result = await enableRepoFsmonitor({
      worktreePath: repo.worktreePath,
      gitCommonDir: repo.gitCommonDir,
    });
    const { revision } = bumpRepoRevision(repo, { repositoryWide: true });
    return { ...result, revision };
  };

  const handleGenerateCommitMessage = async (rawBody, context) => {
    const body = assertPlainObject(rawBody);
    const worktreePath = assertRequiredNonEmptyString(body.worktreePath, 'worktreePath');
    const autoStageAll = assertOptionalBoolean(body.autoStageAll, 'autoStageAll') ?? false;
    const workspaceUris = assertWorkspaceUris(body.workspaceUris);

    if (context?.fixture === 'mock') {
      return mockFixture.generateCommitMessage({ worktreePath, autoStageAll });
    }

    const repo = await resolveAuthorizedRepo({ worktreePath, workspaceUris });
    return generateCommitMessageForWorktree({
      worktreePath: repo.worktreePath,
      autoStageAll,
      rustEngine,
    });
  };

  const assertOptionalCommitMessage = (rawMessage) => {
    if (rawMessage === undefined) return '';
    if (typeof rawMessage !== 'string') {
      throw new AppError(ERROR_CODES.INVALID_REQUEST, 'message must be a string.');
    }
    return rawMessage;
  };

  const handleReposBatchCommit = async (rawBody, context) => {
    const body = assertPlainObject(rawBody);
    const worktreePaths = assertOptionalStringArray(body.worktreePaths, 'worktreePaths');
    const workspaceUris = assertWorkspaceUris(body.workspaceUris);
    const message = assertOptionalCommitMessage(body.message);
    const autoGenerateMessage = assertOptionalBoolean(body.autoGenerateMessage, 'autoGenerateMessage') ?? true;
    const push = assertOptionalBoolean(body.push, 'push') ?? false;

    if (context?.fixture === 'mock') {
      return mockFixture.batchCommitRepos({
        worktreePaths,
        message,
        autoGenerateMessage,
        push,
      });
    }

    const repos = await resolveAuthorizedBatchRepos({
      worktreePaths,
      workspaceUris,
      allowCachedDiscovery: true,
    });
    const result = await batchCommitWorktrees({
      targets: repos.map((repo) => ({
        id: repo.id,
        repoId: repo.id,
        name: repo.name || repo.id,
        worktreePath: repo.worktreePath,
        gitCommonDir: repo.gitCommonDir,
        gitDir: repo.gitDir,
        isBare: Boolean(repo.isBare),
      })),
      message,
      autoGenerateMessage,
      push,
      rustEngine,
    });

    let lastRevision = eventBus.revision;
    let mutated = false;
    for (const item of result.results) {
      if (item.outcome === 'committed') {
        clearStashPopForWorktree(item.worktreePath);
        const matched = repos.find((r) => r.id === item.repoId);
        if (matched) {
          mutated = true;
          lastRevision = bumpRepoRevision(matched, { repositoryWide: true }).revision;
        }
      }
    }
    if (mutated) {
      snapshotCache.clear();
    }
    return { ...result, revision: lastRevision };
  };

  const handleWorktreesBatchCommit = async (rawBody, context) => {
    const body = assertPlainObject(rawBody);
    const worktreePath = assertRequiredNonEmptyString(body.worktreePath, 'worktreePath');
    const worktreePaths = assertOptionalStringArray(body.worktreePaths, 'worktreePaths');
    const workspaceUris = assertWorkspaceUris(body.workspaceUris);
    const message = assertOptionalCommitMessage(body.message);
    const autoGenerateMessage = assertOptionalBoolean(body.autoGenerateMessage, 'autoGenerateMessage') ?? true;
    const push = assertOptionalBoolean(body.push, 'push') ?? false;

    if (context?.fixture === 'mock') {
      return mockFixture.batchCommitWorktrees({
        worktreePath,
        worktreePaths,
        message,
        autoGenerateMessage,
        push,
      });
    }

    const repo = await resolveAuthorizedRepo({ worktreePath, workspaceUris });
    const discoveredWorktrees = await listDiscoveredWorktrees(repo.worktreePath, repo.gitCommonDir);
    let selectedWorktrees = discoveredWorktrees;
    if (Array.isArray(worktreePaths) && worktreePaths.length > 0) {
      const byKey = new Map();
      for (const wt of discoveredWorktrees) {
        if (wt?.path) byKey.set(toPathKey(wt.path), wt);
      }
      selectedWorktrees = [];
      const seenKeys = new Set();
      for (const rawWt of worktreePaths) {
        const key = toPathKey(rawWt);
        const matched = key ? byKey.get(key) : null;
        if (!matched) {
          throw new AppError(ERROR_CODES.NO_REPOSITORY, `Worktree not found in repository: ${rawWt}`);
        }
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
        selectedWorktrees.push(matched);
      }
    }

    const result = await batchCommitWorktrees({
      targets: selectedWorktrees.map((wt) => ({
        id: wt.path,
        repoId: repo.id,
        name: wt.branch || path.basename(wt.path),
        worktreePath: wt.path,
        gitCommonDir: repo.gitCommonDir,
        gitDir: wt.gitDir ?? null,
        isBare: Boolean(wt.isBare),
        prunable: Boolean(wt.prunable),
      })),
      message,
      autoGenerateMessage,
      push,
      rustEngine,
    });

    let lastRevision = eventBus.revision;
    if (result.summary.committed > 0) {
      for (const item of result.results) {
        if (item.outcome === 'committed') {
          clearStashPopForWorktree(item.worktreePath);
        }
      }
      lastRevision = bumpRepoRevision(repo, { repositoryWide: true }).revision;
      snapshotCache.clear();
    }
    return { ...result, revision: lastRevision };
  };

  const routeMap = new Map([
    ['/api/snapshot', handleSnapshot],
    ['/api/status', handleStatus],
    ['/api/commit/detail', handleCommitDetail],
    ['/api/commit/stats', handleCommitStats],
    ['/api/events/wait', handleEventsWait],
    ['/api/changes/stage', handleStage],
    ['/api/changes/unstage', handleUnstage],
    ['/api/changes/discard', handleDiscard],
    ['/api/changes/ignore', handleChangesIgnore],
    ['/api/changes/unignore', handleChangesUnignore],
    ['/api/commit', handleCommit],
    ['/api/commit/generate-message', handleGenerateCommitMessage],
    ['/api/remote/fetch', handleRemoteFetch],
    ['/api/remote/pull', handleRemotePull],
    ['/api/remote/push', handleRemotePush],
    ['/api/remote/sync', handleRemoteSync],
    ['/api/preferences', handlePreferences],
    ['/api/branches', handleBranches],
    ['/api/branch/checkout', handleBranchCheckout],
    ['/api/branch/create', handleBranchCreate],
    ['/api/branch/delete', handleBranchDelete],
    ['/api/branch/merge', handleBranchMerge],
    ['/api/commit/cherry-pick', handleCherryPick],
    ['/api/remote/update', handleRemoteUpdate],
    ['/api/conflict/continue', handleConflictContinue],
    ['/api/conflict/abort', handleConflictAbort],
    ['/api/conflict/ai-resolve', handleConflictAiResolve],
    ['/api/conflict/dismiss-stash', handleConflictDismissStash],
    ['/api/worktree/remove', handleWorktreeRemove],
    ['/api/worktree/prune', handleWorktreePrune],
    ['/api/worktrees/batch-commit', handleWorktreesBatchCommit],
    ['/api/repos/overview', handleReposOverview],
    ['/api/repos/batch-checkout', handleReposBatchCheckout],
    ['/api/repos/batch-commit', handleReposBatchCommit],
    ['/api/repos/batch-update', handleReposBatchUpdate],
    ['/api/repo/optimize-git', handleRepoOptimizeGit],
    ['/api/integrations/powertools', handlePowertoolsStatus],
    ['/api/plugin/update/check', handlePluginUpdateCheck],
    ['/api/plugin/update/apply', handlePluginUpdateApply],
  ]);

  const dispatch = async (pathname, rawBody, context = {}) => {
    const handler = routeMap.get(pathname);
    if (!handler) {
      const notFound = new AppError(ERROR_CODES.INVALID_REQUEST, `Unknown API route: ${pathname}`, {
        statusCode: 404,
      });
      return { statusCode: 404, body: notFound.toJSON() };
    }

    try {
      const data = await handler(rawBody, context);
      return {
        statusCode: 200,
        body: { ok: true, data },
      };
    } catch (error) {
      const appError = toAppError(error);
      return {
        statusCode: appError.statusCode,
        body: appError.toJSON(),
      };
    }
  };

  return {
    dispatch,
    resolveAffectedWorkspaceKeys,
    invalidateCachesForWatcherEvent,
  };
}
