/**
 * Antigravity Git Graph 面板前端 POST JSON API 客户端模块。
 * 所有后端业务接口统一走 POST JSON，并优先使用宿主 window.sidecar.fetch 附带 X-Sidecar-Token。
 */

import { translateApiError } from './i18n.js';

/**
 * 后端 API 请求错误封装，携带规范化错误码、HTTP 状态码与本地化错误描述。
 */
export class ApiClientError extends Error {
  /**
   * 构造 API 客户端错误实例。
   *
   * @param {{
   *   code?: string,
   *   message: string,
   *   detail?: string,
   *   status?: number,
   *   serverMessage?: string
   * }} options 错误上下文信息
   */
  constructor(options) {
    super(options.message);
    this.name = 'ApiClientError';
    this.code = options.code || 'GIT_ERROR';
    this.detail = options.detail || '';
    this.status = Number.isFinite(options.status) ? options.status : 0;
    this.serverMessage = options.serverMessage || '';
  }
}

const resolveDefaultTransport = () => {
  const win = typeof window !== 'undefined' ? window : globalThis;
  if (win?.sidecar && typeof win.sidecar.fetch === 'function') {
    return win.sidecar.fetch.bind(win.sidecar);
  }
  if (typeof win?.fetch === 'function') {
    return win.fetch.bind(win);
  }
  throw new ApiClientError({
    code: 'GIT_ERROR',
    message: 'Fetch transport is unavailable in the current environment.',
  });
};

const resolveApiPath = (pathname) => {
  try {
    const search = globalThis.location?.search ?? '';
    if (search && new URLSearchParams(search).get('fixture') === 'mock') {
      return `${pathname}?fixture=mock`;
    }
  } catch {
    // 忽略受限文档环境对 location.search 的访问异常
  }
  return pathname;
};

const safeParseJson = async (response) => {
  try {
    return await response.json();
  } catch {
    return null;
  }
};

/**
 * 创建绑定语言解析器、工作区上下文与网络传输器的后端 API 客户端实例。
 *
 * @param {{
 *   getLocale?: () => string,
 *   getWorkspaceUris?: () => string[],
 *   transport?: (input: string, init?: RequestInit) => Promise<Response>
 * }} [options] 可选语言/工作区读取回调与自定义 fetch 传输器
 * @returns {{
 *   postJson: (pathname: string, body?: Record<string, unknown>, signal?: AbortSignal) => Promise<any>,
 *   fetchSnapshot: (params: { workspaceUris?: string[], selectedRepoId?: string | null, selectedWorktreePath?: string | null, graphScope?: string, graphLimit?: number }, signal?: AbortSignal) => Promise<any>,
 *   fetchStatus: (params: { workspaceKey: string, sinceRevision: number }, signal?: AbortSignal) => Promise<any>,
 *   fetchCommitDetail: (params: { worktreePath?: string | null, repoId?: string | null, sha: string, parentSha?: string, workspaceUris?: string[] }, signal?: AbortSignal) => Promise<any>,
 *   fetchCommitStats: (params: { worktreePath?: string | null, repoId?: string | null, sha: string, workspaceUris?: string[] }, signal?: AbortSignal) => Promise<{ files: number, insertions: number, deletions: number }>,
 *   waitEvents: (params: { workspaceKey: string, sinceRevision: number, timeoutMs?: number }, signal?: AbortSignal) => Promise<any>,
 *   stageChanges: (params: { worktreePath: string, all?: boolean, paths?: string[], workspaceUris?: string[] }) => Promise<any>,
 *   unstageChanges: (params: { worktreePath: string, all?: boolean, paths?: string[], workspaceUris?: string[] }) => Promise<any>,
 *   discardChanges: (params: { worktreePath: string, allTracked?: boolean, paths?: string[], untracked?: boolean, workspaceUris?: string[] }) => Promise<any>,
 *   commitChanges: (params: { worktreePath: string, message: string, autoStageAll?: boolean, workspaceUris?: string[] }) => Promise<any>,
 *   fetchRemotes: (params: { worktreePath?: string | null, repoId?: string | null, background?: boolean, workspaceUris?: string[] }, signal?: AbortSignal) => Promise<any>,
 *   pullBranch: (params: { worktreePath: string, strategy?: 'merge' | 'rebase' | 'ff-only', autoStash?: boolean, workspaceUris?: string[] }) => Promise<any>,
 *   pushBranch: (params: { worktreePath: string, remote?: string, workspaceUris?: string[] }) => Promise<any>,
 *   syncBranch: (params: { worktreePath: string, strategy?: 'merge' | 'rebase' | 'ff-only', autoStash?: boolean, workspaceUris?: string[] }) => Promise<any>,
 *   fetchBranches: (params: { worktreePath: string, repoId?: string | null, workspaceUris?: string[] }, signal?: AbortSignal) => Promise<any>,
 *   checkoutBranch: (params: { worktreePath: string, branch?: string, isRemote?: boolean, localName?: string, remoteRef?: string, workspaceUris?: string[] }) => Promise<any>,
 *   createBranch: (params: { worktreePath: string, name: string, startPoint?: string, checkout?: boolean, workspaceUris?: string[] }) => Promise<any>,
 *   deleteBranch: (params: { worktreePath: string, name: string, force?: boolean, workspaceUris?: string[] }) => Promise<any>,
 *   mergeBranch: (params: { worktreePath: string, sourceRef: string, noFf?: boolean, workspaceUris?: string[] }) => Promise<any>,
 *   cherryPickCommit: (params: { worktreePath: string, sha: string, workspaceUris?: string[] }) => Promise<any>,
 *   updateBranch: (params: { worktreePath: string, strategy?: 'merge' | 'rebase' | 'ff-only', autoStash?: boolean, workspaceUris?: string[] }) => Promise<any>,
 *   continueConflict: (params: { worktreePath: string, workspaceUris?: string[] }) => Promise<any>,
 *   abortConflict: (params: { worktreePath: string, workspaceUris?: string[] }) => Promise<any>,
 *   resolveConflictWithAi: (params: { worktreePath: string, conversationId?: string, locale?: 'zh-CN' | 'en', workspaceUris?: string[] }) => Promise<any>,
 *   dismissStashConflict: (params: { worktreePath: string, workspaceUris?: string[] }) => Promise<any>,
 *   removeWorktree: (params: { worktreePath: string, targetWorktreePath: string, deleteBranch?: boolean, workspaceUris?: string[] }) => Promise<any>,
 *   pruneWorktrees: (params: { worktreePath: string, workspaceUris?: string[] }) => Promise<any>,
 *   savePreferences: (params: { locale?: string, graphScope?: string, splitRatio?: number, activeTab?: 'changes' | 'graph', reposCollapsed?: boolean, worktreesCollapsed?: boolean, graphBranchesOpen?: boolean, defaultUpdateStrategy?: 'merge' | 'rebase' | 'ff-only', autoStashOnUpdate?: boolean, autoFetchIntervalSec?: 0 | 60 | 180 | 300 | 600 }) => Promise<any>,
 *   batchCheckoutRepos: (params: { branch: string, worktreePaths?: string[], workspaceUris?: string[] }) => Promise<any>,
 *   batchUpdateRepos: (params?: { strategy?: 'merge' | 'rebase' | 'ff-only', autoStash?: boolean, worktreePaths?: string[], workspaceUris?: string[] }) => Promise<any>,
 *   fetchPowertoolsStatus: (params?: { forceRefresh?: boolean }, signal?: AbortSignal) => Promise<any>
 * }} API 客户端方法集合（发起网络请求存在 I/O 副作用）
 */
export const createApiClient = (options = {}) => {
  const getLocale = typeof options.getLocale === 'function' ? options.getLocale : () => 'en';
  const getWorkspaceUris = typeof options.getWorkspaceUris === 'function' ? options.getWorkspaceUris : null;

  const postJson = async (pathname, body = {}, signal) => {
    const transport = typeof options.transport === 'function'
      ? options.transport
      : resolveDefaultTransport();
    const requestUrl = resolveApiPath(pathname);

    let response;
    try {
      response = await transport(requestUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
        signal,
      });
    } catch (err) {
      if (err?.name === 'AbortError' || signal?.aborted) {
        throw err;
      }
      const locale = getLocale();
      throw new ApiClientError({
        code: 'GIT_ERROR',
        message: translateApiError({ message: err?.message }, locale),
        detail: typeof err?.message === 'string' ? err.message : '',
      });
    }

    const payload = await safeParseJson(response);
    if (!response.ok || !payload?.ok) {
      const locale = getLocale();
      const rawError = payload?.error;
      const fallbackCode = response.status === 401 ? 'INVALID_REQUEST' : 'GIT_ERROR';
      const hasStringError = typeof rawError === 'string' && rawError.trim().length > 0;
      const errorObj = rawError && typeof rawError === 'object'
        ? rawError
        : {
            code: hasStringError ? '' : fallbackCode,
            message: hasStringError ? rawError.trim() : `HTTP ${response.status}`,
          };
      throw new ApiClientError({
        code: (typeof errorObj.code === 'string' && errorObj.code.trim()) || fallbackCode,
        message: translateApiError(errorObj, locale),
        detail: typeof errorObj.detail === 'string' ? errorObj.detail : '',
        status: response.status,
        serverMessage: typeof errorObj.message === 'string' ? errorObj.message : '',
      });
    }

    return payload.data;
  };

  const postRepoJson = (pathname, params = {}, signal) => {
    if (params?.workspaceUris === undefined && getWorkspaceUris) {
      const workspaceUris = getWorkspaceUris();
      if (Array.isArray(workspaceUris) && workspaceUris.length > 0) {
        return postJson(pathname, { ...params, workspaceUris }, signal);
      }
    }
    return postJson(pathname, params, signal);
  };

  return {
    postJson,
    fetchSnapshot: (params, signal) => postJson('/api/snapshot', params, signal),
    fetchStatus: (params, signal) => postJson('/api/status', params, signal),
    fetchCommitDetail: (params, signal) => postRepoJson('/api/commit/detail', params, signal),
    fetchCommitStats: (params, signal) => postRepoJson('/api/commit/stats', params, signal),
    waitEvents: (params, signal) => postJson('/api/events/wait', params, signal),
    stageChanges: (params) => postRepoJson('/api/changes/stage', params),
    unstageChanges: (params) => postRepoJson('/api/changes/unstage', params),
    discardChanges: (params) => postRepoJson('/api/changes/discard', params),
    commitChanges: (params) => postRepoJson('/api/commit', params),
    generateCommitMessage: (params) => postRepoJson('/api/commit/generate-message', params),
    fetchRemotes: (params, signal) => postRepoJson('/api/remote/fetch', params, signal),
    pullBranch: (params) => postRepoJson('/api/remote/pull', params),
    pushBranch: (params) => postRepoJson('/api/remote/push', params),
    syncBranch: (params) => postRepoJson('/api/remote/sync', params),
    fetchBranches: (params, signal) => postRepoJson('/api/branches', params, signal),
    checkoutBranch: (params) => postRepoJson('/api/branch/checkout', params),
    createBranch: (params) => postRepoJson('/api/branch/create', params),
    deleteBranch: (params) => postRepoJson('/api/branch/delete', params),
    mergeBranch: (params) => postRepoJson('/api/branch/merge', params),
    cherryPickCommit: (params) => postRepoJson('/api/commit/cherry-pick', params),
    updateBranch: (params) => postRepoJson('/api/remote/update', params),
    continueConflict: (params) => postRepoJson('/api/conflict/continue', params),
    abortConflict: (params) => postRepoJson('/api/conflict/abort', params),
    resolveConflictWithAi: (params) => postRepoJson('/api/conflict/ai-resolve', params),
    dismissStashConflict: (params) => postRepoJson('/api/conflict/dismiss-stash', params),
    removeWorktree: (params) => postRepoJson('/api/worktree/remove', params),
    pruneWorktrees: (params) => postRepoJson('/api/worktree/prune', params),
    batchCommitWorktrees: (params) => postRepoJson('/api/worktrees/batch-commit', params),
    batchCheckoutRepos: (params) => postRepoJson('/api/repos/batch-checkout', params),
    batchCommitRepos: (params = {}) => postRepoJson('/api/repos/batch-commit', params),
    batchUpdateRepos: (params = {}) => postRepoJson('/api/repos/batch-update', params),
    fetchReposOverview: (params = {}, signal) => postRepoJson('/api/repos/overview', params, signal),
    ignorePattern: (params) => postRepoJson('/api/changes/ignore', params),
    unignorePattern: (params) => postRepoJson('/api/changes/unignore', params),
    optimizeGitRepo: (params) => postRepoJson('/api/repo/optimize-git', params),
    savePreferences: (params) => postJson('/api/preferences', params),
    fetchPowertoolsStatus: (params = {}, signal) => postJson('/api/integrations/powertools', params, signal),
    checkPluginUpdate: (params = {}, signal) => postJson('/api/plugin/update/check', params, signal),
    applyPluginUpdate: (params = {}) => postJson('/api/plugin/update/apply', params),
  };
};
