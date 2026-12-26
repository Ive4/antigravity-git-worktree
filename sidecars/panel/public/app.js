/**
 * Antigravity Git & Worktree 紧凑工作台（V2）前端主协调入口。
 * 负责宿主主题同步、Workspace 被动跟随、挂起式长轮询、定时后台 Fetch、
 * 多 Worktree 视角切换（含失效回退）、三标签工作区总装、模态弹窗与轻提示系统。
 */

import { initThemeSync } from './modules/theme.js';
import {
  createTranslator,
  resolveLocale,
  translateApiError,
} from './modules/i18n.js';
import { createApiClient, ApiClientError } from './modules/api-client.js';
import { createIcon } from './modules/icons.js';
import { createIgnorePopover } from './modules/ignore-popover.js';
import { createHeaderView } from './modules/header-view.js';
import { createConflictBanner } from './modules/conflict-banner.js';
import { createReposDock } from './modules/repos-dock.js';
import { createWorktreesView } from './modules/worktrees-view.js';
import { createBranchesView } from './modules/branches-view.js';
import {
  aggregateBatchBranchOptions,
  createBranchPickerPopover,
} from './modules/branch-picker.js';
import { createChangesView } from './modules/changes-view.js';
import { createGraphView } from './modules/graph-view.js';
import { createProgressBar } from './modules/progress-bar.js';
import { createToastController } from './modules/toast.js';

const INITIAL_GRAPH_LIMIT = 150;
const GRAPH_PAGE_STEP = 200;
const GRAPH_SOFT_LIMIT = 2000;
const EVENTS_WAIT_TIMEOUT_MS = 20000;
const WORKSPACE_BOOTSTRAP_TIMEOUT_MS = 1200;
const EMPTY_WORKSPACE_DEFER_MS = 180;
const DEFAULT_AUTO_FETCH_INTERVAL_SEC = 180;
const TAB_ORDER = ['changes', 'graph'];
const VALID_TABS = new Set(TAB_ORDER);
const VALID_STRATEGIES = new Set(['merge', 'rebase', 'ff-only']);
const VALID_INTERVALS = new Set([0, 60, 180, 300, 600]);
const PREFS_STORAGE_KEY = 'ag-git-graph:prefs';

const normalizeComparePath = (rawPath) => {
  if (typeof rawPath !== 'string') return '';
  const trimmed = rawPath.trim().replaceAll('\\', '/');
  if (!trimmed) return '';
  const noTrailing = trimmed.length > 1 ? trimmed.replace(/\/+$/, '') : trimmed;
  if (/^[a-zA-Z]:(?:\/|$)/.test(noTrailing)) {
    return noTrailing.toLowerCase();
  }
  return noTrailing;
};

const copyTextWithFallback = async (text) => {
  try {
    if (navigator?.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // sandbox iframe 下 Clipboard API 可能受限，回退到临时 textarea 复制
  }
  try {
    const helper = document.createElement('textarea');
    helper.value = text;
    helper.setAttribute('readonly', 'true');
    helper.style.position = 'fixed';
    helper.style.opacity = '0';
    helper.style.pointerEvents = 'none';
    document.body.append(helper);
    helper.select();
    const ok = document.execCommand('copy');
    helper.remove();
    return Boolean(ok);
  } catch {
    return false;
  }
};

/**
 * 将相对文件路径拆分为「文件名 + 目录」双段结构，在窄栏下优先压缩目录保留文件名完整可见。
 *
 * @param {string} filePath 文件相对路径；以 `/` 结尾的文件夹路径显示文件夹名与其上级目录
 * @param {string | null} [origPath=null] 重命名或复制时的源路径
 * @returns {HTMLElement} 拆分路径 DOM 容器（无全局副作用）
 */
export const createSplitPath = (filePath, origPath = null) => {
  const rawPath = typeof filePath === 'string' ? filePath : '';
  const safePath = rawPath.endsWith('/') ? rawPath.slice(0, -1) : rawPath;
  const lastSlash = safePath.lastIndexOf('/');
  const fileName = lastSlash >= 0 ? safePath.slice(lastSlash + 1) : safePath;
  const dirPart = lastSlash > 0 ? safePath.slice(0, lastSlash) : '';

  const wrapper = document.createElement('span');
  wrapper.className = 'gw-split-path';

  const nameSpan = document.createElement('span');
  nameSpan.className = 'gw-file-name';
  nameSpan.textContent = fileName || safePath;
  wrapper.append(nameSpan);

  const dirDisplay = origPath
    ? (dirPart ? `${dirPart} ← ${origPath}` : `← ${origPath}`)
    : dirPart;

  if (dirDisplay) {
    const dirSpan = document.createElement('span');
    dirSpan.className = 'gw-file-dir';
    dirSpan.textContent = dirDisplay;
    wrapper.append(dirSpan);
  }

  return wrapper;
};

const readQueryParam = (key) => {
  try {
    return new URLSearchParams(window.location.search).get(key);
  } catch {
    return null;
  }
};

const safeReadLocalPrefs = () => {
  try {
    const raw = window.localStorage?.getItem(PREFS_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
};

const safeWriteLocalPrefs = (prefs) => {
  try {
    window.localStorage?.setItem(PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // sandbox="allow-scripts" 隔离 iframe 下禁止访问 localStorage 时静默跳过
  }
};

/**
 * 将宿主传入的工作区 URI 规范化为编码无关的比较键，消除 `%3A` 与 `:`、Windows 盘符/路径大小写及非根末尾斜杠差异。
 *
 * @param {string} uri 宿主传递的工作区 URI
 * @returns {string} 规范化比较键，非字符串或空白返回空字符串
 */
export const normalizeWorkspaceUriKey = (uri) => {
  if (typeof uri !== 'string') return '';
  const trimmed = uri.trim();
  if (!trimmed) return '';
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return trimmed;
  }
  if (parsed.protocol !== 'file:') {
    return trimmed;
  }
  let decodedPath = parsed.pathname;
  try {
    decodedPath = decodeURIComponent(decodedPath);
  } catch {
    // 保留无法解码的原始百分号片段
  }
  decodedPath = decodedPath.replaceAll('\\', '/');
  const host = parsed.host ? parsed.host.toLowerCase() : '';
  if (!host && /^\/[a-zA-Z]:(?:\/|$)/.test(decodedPath)) {
    const lowered = decodedPath.toLowerCase();
    const cleanPath = lowered.length > 4
      ? lowered.replace(/\/+$/, '')
      : (lowered.length === 3 ? `${lowered}/` : lowered);
    return `file://${cleanPath}`;
  }
  const cleanPath = decodedPath.length > 1 ? decodedPath.replace(/\/+$/, '') : decodedPath;
  return `file://${host}${cleanPath}`;
};

/**
 * 按规范化比较键逐项判断两组工作区 URI 列表是否等价（保留顺序，因为默认仓库与工作树按传入顺序命中）。
 *
 * @param {string[]} a 工作区 URI 列表 A
 * @param {string[]} b 工作区 URI 列表 B
 * @returns {boolean} 两者是否指向相同顺序的工作区集合
 */
export const areWorkspaceUriListsEqual = (a, b) => {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (normalizeWorkspaceUriKey(a[i]) !== normalizeWorkspaceUriKey(b[i])) return false;
  }
  return true;
};

/**
 * 协调宿主工作区首屏拉取、`onWorkspaceChange` 事件流与过渡性空列表防抖。
 *
 * @param {{
 *   hasHostBridge?: boolean,
 *   deferEmptyMs?: number,
 *   bootstrapTimeoutMs?: number,
 *   getWorkspaceUris?: (() => Promise<string[]>) | null,
 *   onLoadWorkspace: (uris: string[]) => void,
 *   scheduleTimer?: (fn: () => void, ms: number) => unknown,
 *   clearTimer?: (id: unknown) => void
 * }} options 宿主能力、防抖时长、时钟与快照加载回调
 * @returns {{
 *   handleWorkspaceChange: (nextUris: unknown) => void,
 *   boot: () => Promise<void>,
 *   dispose: () => void
 * }} 工作区启动与跟随控制器
 */
export const createWorkspaceBootstrapController = ({
  hasHostBridge = false,
  deferEmptyMs = EMPTY_WORKSPACE_DEFER_MS,
  bootstrapTimeoutMs = WORKSPACE_BOOTSTRAP_TIMEOUT_MS,
  getWorkspaceUris = null,
  onLoadWorkspace,
  scheduleTimer = (fn, ms) => window.setTimeout(fn, ms),
  clearTimer = (id) => window.clearTimeout(id),
}) => {
  let disposed = false;
  let workspaceEventHandled = false;
  let hasCommittedLoad = false;
  let committedUris = [];
  let pendingEmptyTimer = null;

  const clearPendingEmpty = () => {
    if (pendingEmptyTimer !== null) {
      clearTimer(pendingEmptyTimer);
      pendingEmptyTimer = null;
    }
  };

  const filterValidUris = (raw) => (
    Array.isArray(raw)
      ? raw.filter((item) => typeof item === 'string' && item.trim())
      : []
  );

  const commitLoad = (uris) => {
    if (disposed) return;
    clearPendingEmpty();
    if (hasCommittedLoad && areWorkspaceUriListsEqual(committedUris, uris)) {
      return;
    }
    hasCommittedLoad = true;
    committedUris = uris;
    onLoadWorkspace(uris);
  };

  const applyUris = (rawUris, { allowDeferEmpty = hasHostBridge } = {}) => {
    if (disposed) return;
    const normalized = filterValidUris(rawUris);
    if (normalized.length > 0) {
      commitLoad(normalized);
      return;
    }
    if (hasCommittedLoad && committedUris.length === 0) {
      clearPendingEmpty();
      return;
    }
    if (!allowDeferEmpty || deferEmptyMs <= 0) {
      commitLoad([]);
      return;
    }
    if (pendingEmptyTimer !== null) {
      return;
    }
    pendingEmptyTimer = scheduleTimer(() => {
      pendingEmptyTimer = null;
      commitLoad([]);
    }, deferEmptyMs);
  };

  const handleWorkspaceChange = (nextUris) => {
    workspaceEventHandled = true;
    applyUris(nextUris, { allowDeferEmpty: hasHostBridge });
  };

  const boot = async () => {
    if (typeof getWorkspaceUris !== 'function') {
      applyUris([], { allowDeferEmpty: false });
      return;
    }

    let timeoutId = null;
    const initialUris = await Promise.race([
      Promise.resolve().then(() => getWorkspaceUris()).catch(() => []),
      new Promise((resolve) => {
        timeoutId = scheduleTimer(() => {
          timeoutId = null;
          resolve(null);
        }, bootstrapTimeoutMs);
      }),
    ]);
    if (timeoutId !== null) {
      clearTimer(timeoutId);
      timeoutId = null;
    }
    if (disposed || workspaceEventHandled) {
      return;
    }
    if (Array.isArray(initialUris)) {
      applyUris(initialUris, { allowDeferEmpty: hasHostBridge });
      return;
    }
    applyUris([], { allowDeferEmpty: false });
  };

  const dispose = () => {
    disposed = true;
    clearPendingEmpty();
  };

  return {
    handleWorkspaceChange,
    boot,
    dispose,
  };
};

/**
 * 协调首屏打开、切仓与切回窗口时的后台静默 `fetch` 触发与同仓并发去重。
 *
 * @param {{
 *   fetchRemotes: (params: { worktreePath?: string | null, repoId?: string | null, background: boolean }) => Promise<any>,
 *   onRemoteUpdated?: (result: { revision?: number, lastFetchedAt?: number | null }, repo: object) => void,
 *   onFetchStateChange?: (isFetching: boolean) => void,
 *   isBusy?: () => boolean,
 *   isHidden?: () => boolean,
 *   isDisabled?: () => boolean,
 *   getActiveRepo?: () => object | null
 * }} options 远端提取接口、状态检查回调与更新通知回调
 * @returns {{
 *   trigger: (repo: object | null | undefined) => Promise<{ fetched?: boolean, updated?: boolean, lastFetchedAt?: number | null, skipped?: string | null, errorCode?: string, revision?: number | null } | null>
 * }} 自动提取控制器
 */
export const createAutoFetchController = ({
  fetchRemotes,
  onRemoteUpdated = null,
  onFetchStateChange = null,
  isBusy = () => false,
  isHidden = () => false,
  isDisabled = () => false,
  getActiveRepo = () => null,
}) => {
  const inFlightKeys = new Set();

  const trigger = async (repo) => {
    if (isDisabled() || isHidden() || isBusy()) {
      return null;
    }
    if (!repo || !Array.isArray(repo.remotes) || repo.remotes.length === 0) {
      return null;
    }
    const repoKey = repo.id || repo.worktreePath;
    if (!repoKey || inFlightKeys.has(repoKey)) {
      return null;
    }

    inFlightKeys.add(repoKey);
    onFetchStateChange?.(inFlightKeys.size > 0);
    try {
      const result = await fetchRemotes({
        worktreePath: repo.worktreePath ?? null,
        repoId: repo.id ?? null,
        background: true,
      });
      if (!isHidden() && !isBusy()) {
        const currentRepo = getActiveRepo();
        if (currentRepo && currentRepo.id === repo.id && (result?.updated || result?.lastFetchedAt)) {
          onRemoteUpdated?.(result, repo);
        }
      }
      return result ?? null;
    } catch {
      return null;
    } finally {
      inFlightKeys.delete(repoKey);
      onFetchStateChange?.(inFlightKeys.size > 0);
    }
  };

  return { trigger };
};

/**
 * 定时后台静默 Fetch 调度器（GitToolBox 风格）。
 * 间隔为 `0` 或页面不可见时停止调度；忙碌期间跳过当次触发并按周期顺延。
 *
 * @param {{
 *   getIntervalSec: () => number,
 *   isVisible: () => boolean,
 *   isBusy: () => boolean,
 *   triggerFetch: () => unknown,
 *   setTimeoutFn?: (fn: () => void, ms: number) => unknown,
 *   clearTimeoutFn?: (id: unknown) => void
 * }} options 周期读取、可见性与忙碌检查、触发函数及可注入定时器
 * @returns {{ schedule: () => void, stop: () => void, reschedule: () => void }} 定时调度控制接口
 */
export const createPeriodicAutoFetchController = ({
  getIntervalSec,
  isVisible,
  isBusy,
  triggerFetch,
  setTimeoutFn = (fn, ms) => window.setTimeout(fn, ms),
  clearTimeoutFn = (id) => window.clearTimeout(id),
}) => {
  let timerId = null;

  const stop = () => {
    if (timerId !== null) {
      clearTimeoutFn(timerId);
      timerId = null;
    }
  };

  const schedule = () => {
    stop();
    const intervalSec = Number(getIntervalSec?.() ?? 0);
    if (!Number.isFinite(intervalSec) || intervalSec <= 0) {
      return;
    }
    if (!isVisible?.()) {
      return;
    }
    timerId = setTimeoutFn(() => {
      timerId = null;
      const currentIntervalSec = Number(getIntervalSec?.() ?? 0);
      if (!Number.isFinite(currentIntervalSec) || currentIntervalSec <= 0 || !isVisible?.()) {
        return;
      }
      if (!isBusy?.()) {
        try {
          const maybePromise = triggerFetch?.();
          if (maybePromise && typeof maybePromise.catch === 'function') {
            maybePromise.catch(() => {});
          }
        } catch {
          // 后台定时 Fetch 失败时静默忽略并在下一周期继续调度
        }
      }
      schedule();
    }, intervalSec * 1000);
  };

  const reschedule = () => {
    schedule();
  };

  return { schedule, stop, reschedule };
};

const bootstrapPanel = () => {
  const appEl = document.getElementById('app');
  if (!appEl || window.__agGitGraphPanelInstalled) {
    return;
  }
  window.__agGitGraphPanelInstalled = true;

  const queryTheme = readQueryParam('theme');
  if (queryTheme === 'dark' || queryTheme === 'light') {
    document.documentElement.setAttribute('data-theme-mode', queryTheme);
  }

  // 文件图标为内联线性 SVG（跟随 CSS 变量着色），不再需要在主题变化时重赋 <img src>
  initThemeSync({
    root: document.documentElement,
    win: window,
  });

  const headerBarEl = document.getElementById('header-bar');
  const headerMenuEl = document.getElementById('header-menu');
  const branchPickerMenuEl = document.getElementById('branch-picker-menu');
  const ignorePopoverEl = document.getElementById('ignore-popover');
  const graphRefMenuEl = document.getElementById('graph-ref-menu');
  const conflictBannerEl = document.getElementById('conflict-banner');
  const reposSectionEl = document.getElementById('section-repos');
  const reposToggleBtnEl = document.getElementById('repos-toggle-btn');
  const reposChevronEl = document.getElementById('repos-chevron');
  const reposTitleEl = document.getElementById('repos-summary-text');
  const reposCollapsedSummaryEl = document.getElementById('repos-collapsed-summary');
  const reposOnlyDirtyBtnEl = document.getElementById('repos-only-dirty-btn');
  const reposBatchCheckoutBtnEl = document.getElementById('repos-batch-checkout-btn');
  const reposBatchCommitBtnEl = document.getElementById('repos-batch-commit-btn');
  const reposBatchUpdateBtnEl = document.getElementById('repos-batch-update-btn');
  const reposBodyEl = document.getElementById('section-repos-body');
  const worktreesSectionEl = document.getElementById('section-worktrees');
  const worktreesToggleBtnEl = document.getElementById('worktrees-toggle-btn');
  const worktreesChevronEl = document.getElementById('worktrees-chevron');
  const worktreesTitleEl = document.getElementById('worktrees-summary-text');
  const worktreesBatchCommitBtnEl = document.getElementById('worktrees-batch-commit-btn');
  const worktreesPruneBtnEl = document.getElementById('worktrees-prune-btn');
  const worktreesBodyEl = document.getElementById('section-worktrees-body');

  const globalBannersEl = document.getElementById('global-banners');
  const loadingStateEl = document.getElementById('loading-state');
  const loadingStateTextEl = document.getElementById('loading-state-text');
  const emptyStateEl = document.getElementById('empty-state');
  const emptyStateIconEl = document.getElementById('empty-state-icon');
  const emptyStateTitleEl = document.getElementById('empty-state-title');
  const emptyStateDescEl = document.getElementById('empty-state-desc');

  const workbenchEl = document.getElementById('workbench');
  const tabsEl = document.getElementById('workbench-tabs');
  const tabChangesBtnEl = document.getElementById('tab-changes');
  const tabChangesLabelEl = document.getElementById('tab-changes-label');
  const tabChangesCountEl = document.getElementById('tab-changes-count');
  const tabGraphBtnEl = document.getElementById('tab-graph');
  const tabGraphLabelEl = document.getElementById('tab-graph-label');

  const tabPanelChangesEl = document.getElementById('tab-panel-changes');
  const tabPanelGraphEl = document.getElementById('tab-panel-graph');
  const graphBranchesDrawerEl = document.getElementById('graph-branches-drawer');

  const changesBodyEl = document.getElementById('section-changes-body');
  const graphHeaderEl = document.getElementById('graph-section-header');
  const graphToolbarEl = document.getElementById('graph-toolbar-actions');
  const graphSearchBarEl = document.getElementById('graph-search-bar');
  const graphBodyEl = document.getElementById('section-graph-body');
  const branchesBodyEl = document.getElementById('section-branches-body');

  const moreMenuEl = document.getElementById('graph-more-menu');
  const popoverEl = document.getElementById('commit-popover');
  const modalOverlayEl = document.getElementById('modal-overlay');
  const modalDialogEl = document.getElementById('modal-dialog');
  const toastContainerEl = document.getElementById('toast-container');

  emptyStateIconEl.replaceChildren(createIcon(document, 'gitBranch'));

  // 顶栏底边 2px 进度条：仅在用户主动发起的写操作、手动刷新与切仓/切 Worktree 时显示（结束后留存 300ms）
  const headerProgress = createProgressBar(headerBarEl, { hideDelayMs: 300 });

  const localPrefs = safeReadLocalPrefs();
  const initialActiveTab = localPrefs?.activeTab === 'branches'
    ? 'graph'
    : (VALID_TABS.has(localPrefs?.activeTab) ? localPrefs.activeTab : 'changes');
  const state = {
    workspaceUris: [],
    selectedRepoId: null,
    selectedWorktreePath: null,
    lastHostFocusNonce: null,
    worktreeSwitchPending: false,
    graphScope: null,
    graphLimit: INITIAL_GRAPH_LIMIT,
    prefLocale: localPrefs?.locale ?? 'auto',
    effectiveLocale: resolveLocale(localPrefs?.locale ?? 'auto'),
    activeTab: initialActiveTab,
    reposCollapsed: Boolean(localPrefs?.reposCollapsed),
    reposOnlyDirty: false,
    peekRepoId: null,
    repoHealthById: new Map(),
    overviewRequestSeq: 0,
    changesDirty: false,
    graphDirty: false,
    branchesDirty: false,
    hasRenderedGraphOnce: false,
    lastMetadataSignature: null,
    lastWindowResumeAt: 0,
    worktreesCollapsed: Boolean(localPrefs?.worktreesCollapsed),
    graphBranchesOpen: Boolean(localPrefs?.graphBranchesOpen),
    defaultUpdateStrategy: VALID_STRATEGIES.has(localPrefs?.defaultUpdateStrategy)
      ? localPrefs.defaultUpdateStrategy
      : 'merge',
    autoStashOnUpdate: localPrefs?.autoStashOnUpdate !== false,
    autoFetchIntervalSec: VALID_INTERVALS.has(localPrefs?.autoFetchIntervalSec)
      ? localPrefs.autoFetchIntervalSec
      : DEFAULT_AUTO_FETCH_INTERVAL_SEC,
    batchCommitPush: Boolean(localPrefs?.batchCommitPush),
    hostOverviewEnabled: localPrefs?.hostOverviewEnabled !== false,
    hostComposerEnabled: Boolean(localPrefs?.hostComposerEnabled),
    hostQuickActionsEnabled: localPrefs?.hostQuickActionsEnabled !== false,
    snapshot: null,
    powertools: null,
    powertoolsChecking: false,
    pluginUpdate: null,
    pluginUpdateChecking: false,
    pluginUpdating: false,
    pluginUpdateNotifiedVersion: null,
    pluginUpdateCheckScheduled: false,
    worktreesSummarySignature: null,
    branchesData: null,
    branchesCacheKey: null,
    branchesLoading: false,
    branchesRequestSeq: 0,
    repoBranchesCache: new Map(),
    pickerRequestSeq: 0,
    activePickerRepoId: null,
    revision: 0,
    pendingOp: null,
    isFetching: false,
    loadingMore: false,
    hasLoadedInitial: false,
    hasSyncedInitialPrefs: false,
    userOverrodeScope: false,
    userOverrodeLocale: false,
    userOverrodeTab: false,
    userOverrodeReposCollapsed: false,
    userOverrodeWorktreesCollapsed: false,
    userOverrodeGraphBranchesOpen: false,
    userOverrodeStrategy: false,
    userOverrodeAutoStash: false,
    userOverrodeAutoFetch: false,
    userOverrodeHostOverview: false,
    userOverrodeHostComposer: false,
    userOverrodeHostQuickActions: false,
  };

  document.documentElement.lang = state.effectiveLocale;
  const getT = () => createTranslator(state.effectiveLocale);

  const apiClient = createApiClient({
    getLocale: () => state.effectiveLocale,
    getWorkspaceUris: () => state.workspaceUris,
  });

  const getPreferencesObj = () => ({
    locale: state.prefLocale,
    graphScope: state.graphScope ?? 'auto',
    activeTab: state.activeTab,
    reposCollapsed: state.reposCollapsed,
    worktreesCollapsed: state.worktreesCollapsed,
    graphBranchesOpen: state.graphBranchesOpen,
    defaultUpdateStrategy: state.defaultUpdateStrategy,
    autoStashOnUpdate: state.autoStashOnUpdate,
    autoFetchIntervalSec: state.autoFetchIntervalSec,
    batchCommitPush: state.batchCommitPush,
    hostOverviewEnabled: state.hostOverviewEnabled,
    hostComposerEnabled: state.hostComposerEnabled,
    hostQuickActionsEnabled: state.hostQuickActionsEnabled,
  });

  // --- Toast 轻提示 ---
  const createBoundIcon = (name, className = '') => createIcon(document, name, className);
  const { show: showToast } = createToastController({ layerEl: toastContainerEl, createIcon: createBoundIcon });

  // --- 界面内 DOM 对话框（严禁使用 window.confirm / alert / prompt） ---
  let activeModalCleanup = null;

  const closeModal = () => {
    if (activeModalCleanup) {
      activeModalCleanup();
      activeModalCleanup = null;
    }
    modalOverlayEl.classList.add('hidden');
    modalDialogEl.className = 'gw-modal';
    modalDialogEl.replaceChildren();
  };

  const openModal = ({
    title,
    body,
    listItems = null,
    warningText = '',
    confirmLabel,
    cancelLabel,
    variant = 'default',
    selectOptions = null,
    textInput = null,
    secondaryTextInput = null,
    checkbox = null,
    onConfirm,
  }) => {
    closeModal();
    const prevFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    modalDialogEl.className = variant === 'danger' ? 'gw-modal is-danger' : 'gw-modal';

    const headerEl = document.createElement('div');
    headerEl.className = 'gw-modal-header';

    const iconEl = document.createElement('span');
    iconEl.className = 'gw-modal-icon';
    iconEl.setAttribute('aria-hidden', 'true');
    iconEl.append(createIcon(document, variant === 'danger' ? 'warning' : 'info'));

    const titleEl = document.createElement('h3');
    titleEl.id = 'modal-title';
    titleEl.className = 'gw-modal-title';
    titleEl.textContent = title;
    headerEl.append(iconEl, titleEl);

    const children = [headerEl];

    if (body) {
      const bodyEl = document.createElement('p');
      bodyEl.className = 'gw-modal-body';
      bodyEl.textContent = body;
      children.push(bodyEl);
    }

    if (Array.isArray(listItems) && listItems.length > 0) {
      const listEl = document.createElement('ul');
      listEl.className = 'gw-modal-list';
      listEl.dataset.testid = 'modal-target-list';
      for (const item of listItems) {
        if (!item) continue;
        const liEl = document.createElement('li');
        liEl.className = item.tone === 'skipped'
          ? 'gw-modal-list-item is-skipped'
          : 'gw-modal-list-item';

        const mainEl = document.createElement('div');
        mainEl.className = 'gw-modal-list-main';

        const primaryEl = document.createElement('span');
        primaryEl.className = 'gw-modal-list-primary';
        primaryEl.textContent = String(item.primary ?? '');
        if (item.primary) {
          primaryEl.title = String(item.primary);
        }
        mainEl.append(primaryEl);

        if (item.secondary) {
          const secondaryEl = document.createElement('span');
          secondaryEl.className = 'gw-modal-list-secondary';
          secondaryEl.textContent = String(item.secondary);
          secondaryEl.title = String(item.secondary);
          mainEl.append(secondaryEl);
        }

        liEl.append(mainEl);

        if (item.badge) {
          const badgeEl = document.createElement('span');
          const toneClass = item.tone === 'conflict'
            ? ' is-conflict'
            : (item.tone === 'skipped' ? ' is-skipped' : ' is-dirty');
          badgeEl.className = `gw-modal-list-badge${toneClass}`;
          badgeEl.textContent = String(item.badge);
          liEl.append(badgeEl);
        }

        listEl.append(liEl);
      }
      children.push(listEl);
    }

    if (warningText) {
      const warnEl = document.createElement('div');
      warnEl.className = 'gw-modal-warning';
      warnEl.dataset.testid = 'modal-warning';
      warnEl.textContent = warningText;
      children.push(warnEl);
    }

    let selectEl = null;
    if (Array.isArray(selectOptions) && selectOptions.length > 0) {
      selectEl = document.createElement('select');
      selectEl.className = 'gw-modal-select';
      selectEl.dataset.testid = 'modal-select';
      for (const opt of selectOptions) {
        const optionEl = document.createElement('option');
        optionEl.value = opt.value;
        optionEl.textContent = opt.label;
        selectEl.append(optionEl);
      }
      children.push(selectEl);
    }

    const createInputField = (cfg, testid) => {
      const fieldWrap = document.createElement('div');
      fieldWrap.className = 'gw-modal-field';
      const inputId = `${testid}-field`;
      if (cfg.label) {
        const labelEl = document.createElement('label');
        labelEl.className = 'gw-modal-label';
        labelEl.htmlFor = inputId;
        labelEl.textContent = cfg.label;
        fieldWrap.append(labelEl);
      }
      const inputEl = document.createElement('input');
      inputEl.type = 'text';
      inputEl.id = inputId;
      inputEl.className = 'gw-modal-input';
      inputEl.dataset.testid = testid;
      inputEl.placeholder = cfg.placeholder || '';
      inputEl.value = cfg.value || '';
      inputEl.autocomplete = 'off';
      inputEl.spellcheck = false;
      fieldWrap.append(inputEl);
      return { fieldWrap, inputEl };
    };

    let primaryInputEl = null;
    let secondaryInputEl = null;
    let errorEl = null;

    if (textInput) {
      const { fieldWrap, inputEl } = createInputField(textInput, 'modal-input');
      primaryInputEl = inputEl;
      children.push(fieldWrap);
    }
    if (secondaryTextInput) {
      const { fieldWrap, inputEl } = createInputField(secondaryTextInput, 'modal-secondary-input');
      secondaryInputEl = inputEl;
      children.push(fieldWrap);
    }
    if (textInput) {
      errorEl = document.createElement('p');
      errorEl.className = 'gw-modal-error hidden';
      errorEl.dataset.testid = 'modal-error';
      errorEl.setAttribute('role', 'alert');
      children.push(errorEl);
    }

    let checkboxEl = null;
    if (checkbox) {
      const checkLabel = document.createElement('label');
      checkLabel.className = 'gw-modal-checkbox';
      checkboxEl = document.createElement('input');
      checkboxEl.type = 'checkbox';
      checkboxEl.dataset.testid = 'modal-checkbox';
      checkboxEl.checked = Boolean(checkbox.checked);
      const checkText = document.createElement('span');
      checkText.textContent = checkbox.label;
      checkLabel.append(checkboxEl, checkText);
      children.push(checkLabel);
    }

    const actionsEl = document.createElement('div');
    actionsEl.className = 'gw-modal-actions';

    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'gw-btn-secondary';
    cancelBtn.dataset.testid = 'modal-cancel-btn';
    cancelBtn.textContent = cancelLabel;
    cancelBtn.addEventListener('click', closeModal);

    const confirmBtn = document.createElement('button');
    confirmBtn.type = 'button';
    confirmBtn.className = variant === 'danger' ? 'gw-btn-confirm is-danger' : 'gw-btn-confirm';
    confirmBtn.dataset.testid = 'modal-confirm-btn';
    confirmBtn.textContent = confirmLabel;

    const submitModal = () => {
      if (textInput && primaryInputEl) {
        const val = primaryInputEl.value.trim();
        const errMsg = typeof textInput.validate === 'function' ? textInput.validate(val) : '';
        if (errMsg) {
          errorEl.textContent = errMsg;
          errorEl.classList.remove('hidden');
          primaryInputEl.focus();
          return;
        }
      }
      const selectVal = selectEl ? selectEl.value : undefined;
      const inputVal = primaryInputEl ? primaryInputEl.value.trim() : undefined;
      const secondaryVal = secondaryInputEl ? secondaryInputEl.value.trim() : undefined;
      const checkedVal = checkboxEl ? checkboxEl.checked : undefined;
      closeModal();
      if (selectEl) {
        onConfirm?.(selectVal);
      } else if (primaryInputEl || checkboxEl) {
        onConfirm?.({ value: inputVal, secondaryValue: secondaryVal, checked: checkedVal });
      } else {
        onConfirm?.();
      }
    };

    confirmBtn.addEventListener('click', submitModal);

    const attachEnterSubmit = (inputEl) => {
      inputEl?.addEventListener('keydown', (event) => {
        if (event.isComposing || event.keyCode === 229) return;
        if (event.key === 'Enter') {
          event.preventDefault();
          submitModal();
        }
      });
    };
    attachEnterSubmit(primaryInputEl);
    attachEnterSubmit(secondaryInputEl);

    actionsEl.append(cancelBtn, confirmBtn);
    children.push(actionsEl);
    modalDialogEl.replaceChildren(...children);
    modalOverlayEl.classList.remove('hidden');

    const handleOverlayClick = (event) => {
      if (event.target === modalOverlayEl) {
        closeModal();
      }
    };
    const handleKeydown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        closeModal();
        return;
      }
      if (event.key === 'Tab') {
        const focusables = [...modalDialogEl.querySelectorAll('button:not(:disabled), select:not(:disabled), input:not(:disabled), [tabindex]:not([tabindex="-1"])')];
        if (focusables.length === 0) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }
    };

    modalOverlayEl.addEventListener('click', handleOverlayClick);
    document.addEventListener('keydown', handleKeydown);

    activeModalCleanup = () => {
      modalOverlayEl.removeEventListener('click', handleOverlayClick);
      document.removeEventListener('keydown', handleKeydown);
      if (prevFocused && prevFocused.isConnected) {
        prevFocused.focus({ preventScroll: true });
      }
    };

    if (primaryInputEl) {
      primaryInputEl.focus();
      primaryInputEl.select?.();
    } else if (selectEl) {
      selectEl.focus();
    } else if (variant === 'danger') {
      cancelBtn.focus();
    } else {
      confirmBtn.focus();
    }
  };

  // --- 局部重渲染键盘保焦 ---
  const captureFocus = (container) => {
    const activeEl = document.activeElement;
    if (!activeEl || !container.contains(activeEl)) return null;
    let wasFocusVisible = false;
    try {
      wasFocusVisible = activeEl.matches(':focus-visible');
    } catch {
      wasFocusVisible = false;
    }
    if (!wasFocusVisible) return null;

    const focusId = activeEl.getAttribute('data-focus-id');
    const rowEl = activeEl.closest('[data-focus-group]');
    return {
      focusId,
      wasFocusVisible: true,
      group: rowEl?.getAttribute('data-focus-group') ?? null,
      index: rowEl ? Number(rowEl.getAttribute('data-focus-index')) : null,
    };
  };

  const restoreFocus = (container, savedFocus) => {
    if (!savedFocus?.wasFocusVisible) return;
    let target = null;

    if (savedFocus.focusId) {
      const candidates = container.querySelectorAll('[data-focus-id]');
      for (const candidate of candidates) {
        if (candidate.getAttribute('data-focus-id') === savedFocus.focusId) {
          target = candidate;
          break;
        }
      }
    }
    const foundById = target !== null;

    if (!target && savedFocus.group && Number.isFinite(savedFocus.index)) {
      const groupRows = [...container.querySelectorAll(`.gw-file-row[data-focus-group="${savedFocus.group}"]`)];
      if (groupRows.length > 0) {
        target = groupRows.find((row) => Number(row.dataset.focusIndex) === savedFocus.index) ?? groupRows.at(-1);
      } else {
        target = container.querySelector(`[data-testid="group-toggle-${savedFocus.group}"]`)
          ?? container.querySelector('.gw-file-row, .gw-group-toggle');
      }
    }

    if (target instanceof HTMLElement && !target.hasAttribute('disabled')) {
      if (target.getClientRects().length === 0) {
        const revealer = target.parentElement?.closest('[data-focus-id]')
          ?? target.closest('.gw-group-header')?.querySelector('[data-focus-id]');
        revealer?.focus({ preventScroll: true });
      }
      target.focus({ preventScroll: true });
      if (!foundById) target.scrollIntoView({ block: 'nearest' });
    }
  };

  // --- 偏好防抖持久化 ---
  let pendingPrefsPatch = {};
  let prefsDebounceTimer = null;

  const scheduleSavePreferences = (patch, delayMs = 180) => {
    pendingPrefsPatch = { ...pendingPrefsPatch, ...patch };
    safeWriteLocalPrefs(getPreferencesObj());
    if (prefsDebounceTimer !== null) {
      window.clearTimeout(prefsDebounceTimer);
    }
    prefsDebounceTimer = window.setTimeout(() => {
      const payload = pendingPrefsPatch;
      pendingPrefsPatch = {};
      prefsDebounceTimer = null;
      void apiClient.savePreferences(payload).catch(() => {
        // 偏好写入失败不打断用户当前工作流
      });
    }, delayMs);
  };

  const applyPreferenceChanges = (patch) => {
    if (!patch || typeof patch !== 'object') return;
    let shouldRescheduleFetch = false;
    const toSave = {};

    if (typeof patch.locale === 'string') {
      state.userOverrodeLocale = true;
      state.prefLocale = patch.locale;
      state.effectiveLocale = resolveLocale(patch.locale);
      document.documentElement.lang = state.effectiveLocale;
      toSave.locale = patch.locale;
    }
    if (VALID_STRATEGIES.has(patch.defaultUpdateStrategy)) {
      state.userOverrodeStrategy = true;
      state.defaultUpdateStrategy = patch.defaultUpdateStrategy;
      toSave.defaultUpdateStrategy = patch.defaultUpdateStrategy;
    }
    if (typeof patch.autoStashOnUpdate === 'boolean') {
      state.userOverrodeAutoStash = true;
      state.autoStashOnUpdate = patch.autoStashOnUpdate;
      toSave.autoStashOnUpdate = patch.autoStashOnUpdate;
    }
    if (VALID_INTERVALS.has(patch.autoFetchIntervalSec)) {
      state.userOverrodeAutoFetch = true;
      state.autoFetchIntervalSec = patch.autoFetchIntervalSec;
      toSave.autoFetchIntervalSec = patch.autoFetchIntervalSec;
      shouldRescheduleFetch = true;
    }
    if (typeof patch.hostOverviewEnabled === 'boolean') {
      state.userOverrodeHostOverview = true;
      state.hostOverviewEnabled = patch.hostOverviewEnabled;
      toSave.hostOverviewEnabled = patch.hostOverviewEnabled;
    }
    if (typeof patch.hostComposerEnabled === 'boolean') {
      state.userOverrodeHostComposer = true;
      state.hostComposerEnabled = patch.hostComposerEnabled;
      toSave.hostComposerEnabled = patch.hostComposerEnabled;
    }
    if (typeof patch.hostQuickActionsEnabled === 'boolean') {
      state.userOverrodeHostQuickActions = true;
      state.hostQuickActionsEnabled = patch.hostQuickActionsEnabled;
      toSave.hostQuickActionsEnabled = patch.hostQuickActionsEnabled;
    }

    if (Object.keys(toSave).length > 0) {
      scheduleSavePreferences(toSave, 80);
    }
    if (shouldRescheduleFetch) {
      periodicAutoFetchController.reschedule();
    }
    renderAll();
  };

  // --- 宿主文件打开 ---
  const openFileInHost = (file, anchorEl) => {
    if (!file || file.existsInWorktree === false) return;
    const t = getT();
    if (typeof window.sidecar?.ui?.toggleAuxPane === 'function' && file.fileUri) {
      window.sidecar.ui.toggleAuxPane({ tabType: 'fileView', uri: file.fileUri });
      return;
    }
    showToast(t('graph.standaloneFilePreviewNotice'), 'info', { anchor: anchorEl });
  };

  // --- 业务请求与状态刷新 ---
  let snapshotAbortController = null;
  let snapshotRequestSeq = 0;
  let eventsAbortController = null;
  let eventsLoopToken = 0;
  let eventsLoopActive = false;
  let eventsRestartTimer = null;
  let eventsBackoffMs = 1200;

  const isSwitchPending = () =>
    state.worktreeSwitchPending
    || (Boolean(state.snapshot?.activeRepo) && state.selectedRepoId !== state.snapshot.activeRepo.id);

  const abortEventsWait = () => {
    eventsLoopToken += 1;
    eventsLoopActive = false;
    if (eventsRestartTimer !== null) {
      window.clearTimeout(eventsRestartTimer);
      eventsRestartTimer = null;
    }
    if (eventsAbortController) {
      eventsAbortController.abort();
      eventsAbortController = null;
    }
  };

  const handleApiError = (err, anchor = null) => {
    if (err?.name === 'AbortError') return;
    if (err instanceof ApiClientError) {
      showToast(err.message, 'error', { detail: err.detail, anchor });
      return;
    }
    const t = getT();
    showToast(translateApiError({ message: err?.message }, t.locale), 'error', { anchor });
  };

  const runMutation = async (opName, fn, anchor, { onError = null, onSuccess = null } = {}) => {
    if (state.pendingOp) return null;
    state.pendingOp = opName;
    const endProgress = headerProgress.begin();
    abortEventsWait();
    renderAll();
    let ranSnapshot = false;
    try {
      const result = await fn();
      if (onSuccess) {
        await onSuccess(result);
      }
      ranSnapshot = true;
      await loadSnapshot({ forceRefresh: false, toastAnchor: anchor });
      return result ?? true;
    } catch (err) {
      if (typeof onError === 'function' && onError(err)) {
        if (!ranSnapshot) restartEventsWaitLoop();
        return null;
      }
      handleApiError(err, anchor);
      if (!ranSnapshot) {
        restartEventsWaitLoop();
      }
      return null;
    } finally {
      endProgress();
      state.pendingOp = null;
      renderAll();
    }
  };

  const notifyUpdateOutcome = (result, anchor) => {
    const t = getT();
    if (result?.outcome === 'conflict') {
      const msg = result.operation === 'stash-pop'
        ? t('update.stashPopConflictToast')
        : t('update.conflictToast');
      const detail = result.autoStashed && result.operation !== 'stash-pop'
        ? t('conflict.autoStashAfterConflict')
        : '';
      showToast(msg, 'warning', { detail, anchor });
      return;
    }
    if (result?.outcome === 'up-to-date') {
      showToast(t('update.upToDateToast'), 'info', { anchor });
      return;
    }
    if (result?.outcome === 'updated') {
      showToast(t('update.updatedToast'), 'success', { anchor });
    }
  };

  const notifyMergeOutcome = (sourceRef, result, anchor) => {
    const t = getT();
    if (result?.outcome === 'conflict') {
      showToast(t('update.conflictToast'), 'warning', { anchor });
      return;
    }
    if (result?.outcome === 'fast-forward') {
      showToast(t('branches.mergedFfToast', { source: sourceRef }), 'success', { anchor });
      return;
    }
    if (result?.outcome === 'already-up-to-date') {
      showToast(t('branches.alreadyUpToDateToast'), 'info', { anchor });
      return;
    }
    showToast(t('branches.mergedToast', { source: sourceRef }), 'success', { anchor });
  };

  const runPushOrPublish = (repo, anchor, explicitRemote = null) => {
    const t = getT();
    const remotes = Array.isArray(repo?.remotes) ? repo.remotes : [];
    if (remotes.length === 0) {
      showToast(translateApiError({ code: 'NO_REMOTE' }, t.locale), 'error', { anchor });
      return;
    }

    const isPublish = !repo.upstream;
    if (isPublish && !explicitRemote && remotes.length >= 2) {
      openModal({
        title: t('modal.chooseRemote.title'),
        body: t('modal.chooseRemote.body', { branch: repo.branch || '' }),
        confirmLabel: t('modal.chooseRemote.confirm'),
        cancelLabel: t('modal.cancel'),
        selectOptions: remotes.map((remoteName) => ({ value: remoteName, label: remoteName })),
        onConfirm: (selectedRemote) => {
          if (selectedRemote) {
            runPushOrPublish(repo, anchor, selectedRemote);
          }
        },
      });
      return;
    }

    const targetRemote = isPublish ? (explicitRemote || remotes[0]) : undefined;
    void runMutation(isPublish ? 'publish' : 'push', async () => {
      const payload = targetRemote
        ? { worktreePath: repo.worktreePath, remote: targetRemote }
        : { worktreePath: repo.worktreePath };
      return apiClient.pushBranch(payload);
    }, anchor);
  };

  const runUpdate = ({ strategy, autoStash } = {}, anchor = headerBarEl) => {
    const activeRepo = state.snapshot?.activeRepo;
    if (!activeRepo?.worktreePath) return;
    const effectiveStrategy = VALID_STRATEGIES.has(strategy) ? strategy : state.defaultUpdateStrategy;
    const effectiveAutoStash = typeof autoStash === 'boolean' ? autoStash : state.autoStashOnUpdate;
    void runMutation(
      'update',
      () => apiClient.updateBranch({
        worktreePath: activeRepo.worktreePath,
        strategy: effectiveStrategy,
        autoStash: effectiveAutoStash,
      }),
      anchor,
      {
        onSuccess: (result) => {
          notifyUpdateOutcome(result, anchor);
        },
      },
    );
  };

  const runSync = (repo, anchor) => {
    if (!repo?.worktreePath) return;
    void runMutation(
      'sync',
      () => apiClient.syncBranch({
        worktreePath: repo.worktreePath,
        strategy: state.defaultUpdateStrategy,
        autoStash: state.autoStashOnUpdate,
      }),
      anchor,
      {
        onSuccess: (result) => {
          notifyUpdateOutcome(result, anchor);
        },
      },
    );
  };

  const runManualFetch = async (repo, anchor = headerBarEl) => {
    if (!repo || state.pendingOp || state.isFetching) return;
    state.isFetching = true;
    renderHeader();
    try {
      await runMutation(
        'fetch',
        () => apiClient.fetchRemotes({
          worktreePath: repo.worktreePath ?? null,
          repoId: repo.id ?? null,
        }),
        anchor,
      );
    } finally {
      state.isFetching = false;
      renderHeader();
    }
  };

  const runMerge = (sourceRef, anchor) => {
    const activeRepo = state.snapshot?.activeRepo;
    if (!activeRepo?.worktreePath || !sourceRef) return;
    void runMutation(
      'merge',
      () => apiClient.mergeBranch({
        worktreePath: activeRepo.worktreePath,
        sourceRef,
      }),
      anchor,
      {
        onSuccess: (result) => {
          notifyMergeOutcome(sourceRef, result, anchor);
        },
      },
    );
  };

  const openMergeConfirmModal = (sourceRef, { isRemote = false, dirtyCount = 0, anchor = headerBarEl } = {}) => {
    const t = getT();
    const targetBranch = state.snapshot?.activeRepo?.branch || 'HEAD';
    let warningText = '';
    if (dirtyCount > 0) {
      warningText = t('worktrees.modalMergeDirtyWarning', { count: dirtyCount });
    } else if (isRemote) {
      warningText = t('branches.modalMergeRemoteHint');
    }
    openModal({
      title: isRemote || dirtyCount === 0 ? t('branches.modalMergeTitle') : t('worktrees.modalMergeTitle'),
      body: isRemote || dirtyCount === 0
        ? t('branches.modalMergeBody', { source: sourceRef, target: targetBranch })
        : t('worktrees.modalMergeBody', { source: sourceRef, target: targetBranch }),
      warningText,
      confirmLabel: t('branches.modalMergeConfirm'),
      cancelLabel: t('modal.cancel'),
      onConfirm: () => runMerge(sourceRef, anchor),
    });
  };

  const openCherryPickModal = (commit) => {
    const activeRepo = state.snapshot?.activeRepo;
    if (!activeRepo?.worktreePath || !commit?.sha) return;
    const t = getT();
    const shortSha = commit.shortSha || commit.sha.slice(0, 7);
    openModal({
      title: t('cherryPick.modalTitle'),
      body: t('cherryPick.modalBody', {
        sha: shortSha,
        subject: commit.subject || '',
        branch: activeRepo.branch || 'HEAD',
      }),
      confirmLabel: t('cherryPick.modalConfirm'),
      cancelLabel: t('modal.cancel'),
      onConfirm: () => {
        void runMutation(
          'cherry-pick',
          () => apiClient.cherryPickCommit({
            worktreePath: activeRepo.worktreePath,
            sha: commit.sha,
          }),
          graphHeaderEl,
          {
            onSuccess: (result) => {
              if (result?.outcome === 'conflict') {
                showToast(t('cherryPick.conflictToast'), 'warning', { anchor: headerBarEl });
              } else {
                showToast(t('cherryPick.appliedToast', { sha: shortSha }), 'success', { anchor: headerBarEl });
              }
            },
          },
        );
      },
    });
  };

  const getBranchToastAnchor = () => null;

  const openDeleteBranchModal = (branch, { force = false } = {}) => {
    const activeRepo = state.snapshot?.activeRepo;
    if (!activeRepo?.worktreePath || !branch?.name) return;
    const t = getT();
    const anchor = getBranchToastAnchor();
    openModal({
      title: force ? t('branches.modalForceDeleteTitle') : t('branches.modalDeleteTitle'),
      body: force
        ? t('branches.modalForceDeleteBody', { branch: branch.name })
        : t('branches.modalDeleteBody', { branch: branch.name }),
      confirmLabel: force ? t('branches.modalForceDeleteConfirm') : t('branches.modalDeleteConfirm'),
      cancelLabel: t('modal.cancel'),
      variant: force ? 'danger' : 'default',
      onConfirm: () => {
        void runMutation(
          'branch-delete',
          () => apiClient.deleteBranch({
            worktreePath: activeRepo.worktreePath,
            name: branch.name,
            force,
          }),
          anchor,
          {
            onSuccess: () => {
              state.repoBranchesCache.delete(activeRepo.id);
              showToast(t('branches.deletedToast', { branch: branch.name }), 'success', { anchor });
            },
            onError: (err) => {
              if (!force && err instanceof ApiClientError && err.code === 'BRANCH_NOT_MERGED') {
                window.setTimeout(() => openDeleteBranchModal(branch, { force: true }), 0);
                return true;
              }
              return false;
            },
          },
        );
      },
    });
  };

  const openCreateBranchModal = (defaultStartPoint = '') => {
    const activeRepo = state.snapshot?.activeRepo;
    if (!activeRepo?.worktreePath) return;
    const t = getT();
    const initialStart = typeof defaultStartPoint === 'string' ? defaultStartPoint.trim() : '';
    openModal({
      title: t('branches.modalCreateTitle'),
      confirmLabel: t('branches.modalCreateConfirm'),
      cancelLabel: t('modal.cancel'),
      textInput: {
        label: t('branches.modalCreateNameLabel'),
        placeholder: t('branches.modalCreateNamePlaceholder'),
        validate: (val) => (val ? '' : t('branches.modalCreateInvalidName')),
      },
      secondaryTextInput: {
        label: t('branches.modalCreateStartPointLabel'),
        placeholder: 'HEAD',
        value: initialStart,
      },
      checkbox: {
        label: t('branches.modalCreateCheckoutLabel'),
        checked: true,
      },
      onConfirm: ({ value, secondaryValue, checked }) => {
        const payload = {
          worktreePath: activeRepo.worktreePath,
          name: value,
          checkout: Boolean(checked),
        };
        if (secondaryValue) {
          payload.startPoint = secondaryValue;
        }
        const toastAnchor = null;
        void runMutation(
          'branch-create',
          () => apiClient.createBranch(payload),
          toastAnchor,
          {
            onSuccess: () => {
              state.repoBranchesCache.delete(activeRepo.id);
              showToast(t('branches.createdToast', { branch: value }), 'success', { anchor: toastAnchor });
            },
          },
        );
      },
    });
  };

  const handleCheckoutRemote = (_remoteBranch, action) => {
    const activeRepo = state.snapshot?.activeRepo;
    if (!activeRepo?.worktreePath || !action) return;
    const t = getT();
    const anchor = getBranchToastAnchor();

    if (action.kind === 'view_worktree' && action.worktreePath) {
      switchWorktree(action.worktreePath);
      return;
    }

    if (action.kind === 'prompt_name') {
      openModal({
        title: t('branches.modalRemoteNameTitle'),
        body: t('branches.modalRemoteNameBody', {
          existing: action.localName,
          remoteRef: action.remoteRef,
        }),
        confirmLabel: t('branches.modalRemoteNameConfirm'),
        cancelLabel: t('modal.cancel'),
        textInput: {
          label: t('branches.modalRemoteNameLabel'),
          placeholder: `${action.localName}-track`,
          validate: (val) => (val ? '' : t('branches.modalCreateInvalidName')),
        },
        onConfirm: ({ value }) => {
          void runMutation(
            'checkout',
            () => apiClient.checkoutBranch({
              worktreePath: activeRepo.worktreePath,
              isRemote: true,
              localName: value,
              remoteRef: action.remoteRef,
            }),
            anchor,
            {
              onSuccess: () => {
                state.repoBranchesCache.delete(activeRepo.id);
                showToast(t('branches.switchedToast', { branch: value }), 'success', { anchor });
              },
            },
          );
        },
      });
      return;
    }

    // create_tracking / switch_existing
    void runMutation(
      'checkout',
      () => apiClient.checkoutBranch({
        worktreePath: activeRepo.worktreePath,
        isRemote: true,
        localName: action.localName,
        remoteRef: action.remoteRef,
      }),
      anchor,
      {
        onSuccess: () => {
          state.repoBranchesCache.delete(activeRepo.id);
          showToast(t('branches.switchedToast', { branch: action.localName }), 'success', { anchor });
        },
      },
    );
  };

  const handleAiResolveConflict = async () => {
    const activeRepo = state.snapshot?.activeRepo;
    if (!activeRepo?.worktreePath || state.pendingOp) return;
    const t = getT();
    const endProgress = headerProgress.begin();
    state.pendingOp = 'ai-resolve';
    renderAll();
    try {
      const payload = {
        worktreePath: activeRepo.worktreePath,
        locale: state.effectiveLocale,
      };
      const convId = typeof window.sidecar?.conversationId === 'string'
        ? window.sidecar.conversationId.trim()
        : '';
      if (convId) {
        payload.conversationId = convId;
      }
      const result = await apiClient.resolveConflictWithAi(payload);
      if (result?.mode === 'sent') {
        showToast(t('conflict.aiSentToast'), 'success', { anchor: conflictBannerEl });
      } else {
        const copied = await copyTextWithFallback(result?.prompt || '');
        showToast(
          copied ? t('conflict.aiCopiedToast') : t('conflict.aiCopyFailedToast'),
          copied ? 'info' : 'warning',
          { anchor: conflictBannerEl },
        );
      }
    } catch (err) {
      handleApiError(err, conflictBannerEl);
    } finally {
      endProgress();
      state.pendingOp = null;
      renderAll();
    }
  };

  const handleAbortConflict = () => {
    const activeRepo = state.snapshot?.activeRepo;
    if (!activeRepo?.worktreePath) return;
    const t = getT();
    const opType = activeRepo.inProgressOp?.type;
    const opLabel = opType === 'merge'
      ? t('conflict.opMerge')
      : opType === 'cherry-pick'
        ? t('conflict.opCherryPick')
        : opType === 'rebase'
          ? t('conflict.opRebase')
          : t('conflict.opGeneric');
    openModal({
      title: t('conflict.modalAbortTitle', { op: opLabel }),
      body: t('conflict.modalAbortBody', { op: opLabel }),
      confirmLabel: t('conflict.modalAbortConfirm'),
      cancelLabel: t('modal.cancel'),
      variant: 'danger',
      onConfirm: () => {
        void runMutation(
          'conflict-abort',
          () => apiClient.abortConflict({ worktreePath: activeRepo.worktreePath }),
          conflictBannerEl,
        );
      },
    });
  };

  const handleRemoveWorktree = (wt) => {
    const activeRepo = state.snapshot?.activeRepo;
    if (!activeRepo?.worktreePath || !wt?.path) return;
    const t = getT();
    const hasDeletableBranch = Boolean(wt.branch && !wt.isDetached);
    openModal({
      title: t('worktrees.modalCleanTitle'),
      body: t('worktrees.modalCleanBody', { name: wt.name || wt.branch || wt.path, path: wt.path }),
      confirmLabel: t('worktrees.modalCleanConfirm'),
      cancelLabel: t('modal.cancel'),
      checkbox: hasDeletableBranch
        ? {
          label: t('worktrees.modalCleanDeleteBranch', { branch: wt.branch }),
          checked: true,
        }
        : null,
      onConfirm: (result) => {
        const deleteBranch = Boolean(hasDeletableBranch && result?.checked);
        void runMutation(
          'worktree-remove',
          () => apiClient.removeWorktree({
            worktreePath: activeRepo.worktreePath,
            targetWorktreePath: wt.path,
            deleteBranch,
          }),
          worktreesSectionEl,
          {
            onSuccess: (res) => {
              const removedPath = res?.removedPath || wt.path;
              if (
                state.selectedWorktreePath
                && normalizeComparePath(state.selectedWorktreePath) === normalizeComparePath(removedPath)
              ) {
                state.selectedWorktreePath = null;
              }
              showToast(
                t('worktrees.cleanedToast', { name: wt.name || wt.branch || removedPath }),
                'success',
                { anchor: worktreesSectionEl },
              );
              if (Array.isArray(res?.warnings) && res.warnings.length > 0) {
                showToast(
                  t('worktrees.cleanBranchWarningToast', { warning: res.warnings.join('; ') }),
                  'warning',
                  { anchor: worktreesSectionEl },
                );
              }
            },
          },
        );
      },
    });
  };

  // --- 多仓库态势汇总与忽略规则浮层协调 ---
  let ignorePopover = null;
  let overviewAbortController = null;
  let overviewDebounceTimer = null;

  const closeIgnorePopover = () => {
    ignorePopover?.close();
  };

  const renderChangesPanel = () => {
    const snapshot = state.snapshot;
    if (!snapshot?.activeRepo) return;
    if (state.activeTab !== 'changes') {
      state.changesDirty = true;
      return;
    }
    state.changesDirty = false;
    changesView.render({
      activeRepo: snapshot.activeRepo,
      changes: snapshot.changes,
      repositories: Array.isArray(snapshot.repositories) ? snapshot.repositories : [],
      repoHealthById: state.repoHealthById,
      pendingOp: state.pendingOp,
      t: getT(),
    });
  };

  const refreshReposOverview = async () => {
    if (overviewDebounceTimer !== null) {
      window.clearTimeout(overviewDebounceTimer);
      overviewDebounceTimer = null;
    }
    const repositories = Array.isArray(state.snapshot?.repositories) ? state.snapshot.repositories : [];
    if (repositories.length <= 1) {
      if (state.repoHealthById.size > 0 || state.peekRepoId !== null) {
        state.repoHealthById = new Map();
        state.peekRepoId = null;
        renderReposDock();
        renderChangesPanel();
      }
      return false;
    }

    state.overviewRequestSeq += 1;
    const reqSeq = state.overviewRequestSeq;
    overviewAbortController?.abort();
    const controller = new AbortController();
    overviewAbortController = controller;

    try {
      const data = await apiClient.fetchReposOverview(
        { workspaceUris: state.workspaceUris },
        controller.signal,
      );
      if (reqSeq !== state.overviewRequestSeq) return false;
      const nextMap = new Map();
      for (const item of Array.isArray(data?.repos) ? data.repos : []) {
        if (item?.id) nextMap.set(item.id, item);
      }
      state.repoHealthById = nextMap;
      if (state.peekRepoId) {
        const peekEntry = nextMap.get(state.peekRepoId);
        if (!peekEntry || (peekEntry.dirtyCount === 0 && peekEntry.conflictedCount === 0)) {
          state.peekRepoId = null;
        }
      }
      renderHeader();
      renderReposDock();
      renderChangesPanel();
      return true;
    } catch {
      return false;
    } finally {
      if (overviewAbortController === controller) {
        overviewAbortController = null;
      }
    }
  };

  const scheduleReposOverviewRefresh = (delayMs = 150) => {
    if (overviewDebounceTimer !== null) {
      window.clearTimeout(overviewDebounceTimer);
    }
    overviewDebounceTimer = window.setTimeout(() => {
      overviewDebounceTimer = null;
      void refreshReposOverview();
    }, delayMs);
  };

  const handleToggleOnlyDirty = (nextValue) => {
    state.reposOnlyDirty = Boolean(nextValue);
    renderReposDock();
  };

  const handleTogglePeekRepo = (repoId) => {
    if (!repoId) return;
    if (state.snapshot?.activeRepo?.id === repoId) {
      if (state.activeTab !== 'changes') {
        switchTab('changes');
      }
      return;
    }
    state.peekRepoId = state.peekRepoId === repoId ? null : repoId;
    renderReposDock();
  };

  const handleJumpToDirtyRepos = () => {
    if (state.reposCollapsed) {
      state.reposCollapsed = false;
      state.userOverrodeReposCollapsed = true;
      scheduleSavePreferences({ reposCollapsed: false }, 80);
    }
    const repositories = Array.isArray(state.snapshot?.repositories) ? state.snapshot.repositories : [];
    const activeId = state.snapshot?.activeRepo?.id ?? null;
    const hasOtherClean = repositories.some((repo) => {
      if (repo.id === activeId || repo.isBare) return false;
      const h = state.repoHealthById.get(repo.id);
      return !h || (h.dirtyCount === 0 && h.conflictedCount === 0 && h.behind === 0 && h.ahead === 0);
    });
    if (hasOtherClean) {
      state.reposOnlyDirty = true;
    }
    renderReposDock();
    reposSectionEl?.scrollIntoView?.({ block: 'nearest' });
  };

  // --- 仓库与 Worktree 视角切换 ---
  const switchRepo = (repoId) => {
    if (!repoId || repoId === state.selectedRepoId) return;
    state.selectedRepoId = repoId;
    state.selectedWorktreePath = null;
    state.peekRepoId = null;
    state.branchesData = null;
    state.branchesCacheKey = null;
    headerView.closeMenus();
    branchPicker.close();
    closeIgnorePopover();
    graphView.closeOverlays();
    void loadSnapshot({ forceRefresh: false, allowCached: true, toastAnchor: headerBarEl });
  };

  const switchWorktree = (wtPath) => {
    const targetPath = wtPath || null;
    const currentWtPath = state.snapshot?.activeRepo?.worktreePath || null;
    if (targetPath === null && state.selectedWorktreePath === null) return;
    if (
      targetPath !== null
      && state.selectedWorktreePath !== null
      && normalizeComparePath(targetPath) === normalizeComparePath(state.selectedWorktreePath)
    ) {
      return;
    }
    if (
      targetPath !== null
      && state.selectedWorktreePath === null
      && currentWtPath
      && normalizeComparePath(targetPath) === normalizeComparePath(currentWtPath)
    ) {
      return;
    }
    state.selectedWorktreePath = targetPath;
    state.worktreeSwitchPending = true;
    state.branchesData = null;
    state.branchesCacheKey = null;
    headerView.closeMenus();
    branchPicker.close();
    closeIgnorePopover();
    graphView.closeOverlays();
    void loadSnapshot({ forceRefresh: false, allowCached: true, toastAnchor: headerBarEl });
  };

  // --- 分支信息按需加载 ---
  const buildBranchesCacheKey = (activeRepo) =>
    activeRepo ? `${activeRepo.id ?? ''}\0${activeRepo.worktreePath ?? ''}\0${state.revision}` : null;

  const ensureBranchesLoaded = async ({ force = false } = {}) => {
    const activeRepo = state.snapshot?.activeRepo;
    if (!activeRepo) return;
    const key = buildBranchesCacheKey(activeRepo);
    if (!force && key && state.branchesCacheKey === key && state.branchesData) {
      return;
    }
    state.branchesRequestSeq += 1;
    const reqSeq = state.branchesRequestSeq;
    const reqRepoId = activeRepo.id;
    const reqWtPath = activeRepo.worktreePath ?? null;
    state.branchesLoading = true;
    renderBranches();
    try {
      const data = await apiClient.fetchBranches({
        worktreePath: reqWtPath,
        repoId: reqRepoId ?? null,
      });
      if (reqSeq !== state.branchesRequestSeq) return;
      const latestRepo = state.snapshot?.activeRepo;
      if (!latestRepo || latestRepo.id !== reqRepoId || (latestRepo.worktreePath ?? null) !== reqWtPath) {
        return;
      }
      state.branchesData = data;
      state.branchesCacheKey = buildBranchesCacheKey(latestRepo);
      state.repoBranchesCache.set(reqRepoId, data);
    } catch (err) {
      if (reqSeq === state.branchesRequestSeq) {
        handleApiError(err, graphHeaderEl);
      }
    } finally {
      if (reqSeq === state.branchesRequestSeq) {
        state.branchesLoading = false;
        renderBranches();
        renderGraph();
      }
    }
  };

  // --- 双标签切换（变更 | 图谱） ---
  const renderTabs = () => {
    const t = getT();
    const snapshot = state.snapshot;
    const changes = snapshot?.changes;

    tabsEl.setAttribute('aria-label', t('tabs.ariaLabel'));
    tabChangesLabelEl.textContent = t('tabs.changes');
    tabGraphLabelEl.textContent = t('tabs.graph');

    const changesCount = (changes?.conflicted?.length ?? 0)
      + (changes?.staged?.length ?? 0)
      + (changes?.unstaged?.length ?? 0);
    tabChangesCountEl.textContent = String(changesCount);
    tabChangesCountEl.classList.toggle('hidden', changesCount <= 0);

    const tabEntries = [
      ['changes', tabChangesBtnEl, tabPanelChangesEl],
      ['graph', tabGraphBtnEl, tabPanelGraphEl],
    ];
    for (const [tabName, btnEl, panelEl] of tabEntries) {
      const selected = state.activeTab === tabName;
      btnEl.classList.toggle('is-active', selected);
      btnEl.setAttribute('aria-selected', String(selected));
      btnEl.tabIndex = selected ? 0 : -1;
      panelEl.classList.toggle('hidden', !selected);
    }
  };

  const switchTab = (nextTab, { focusTabButton = false, persist = true } = {}) => {
    const normalizedTab = nextTab === 'branches' ? 'graph' : nextTab;
    if (!VALID_TABS.has(normalizedTab)) return;
    headerView.closeMenus();
    branchPicker.close();
    closeIgnorePopover();
    graphView.closeOverlays();
    state.activeTab = normalizedTab;
    if (persist) {
      state.userOverrodeTab = true;
      scheduleSavePreferences({ activeTab: normalizedTab }, 80);
    }
    renderTabs();
    if (normalizedTab === 'changes' && state.changesDirty && state.snapshot?.activeRepo) {
      renderChangesPanel();
    } else if (normalizedTab === 'graph') {
      if (state.graphDirty && state.snapshot?.activeRepo) {
        state.graphDirty = false;
        renderGraph();
      }
      graphView.syncViewport?.();
      if (state.graphBranchesOpen) {
        if (state.branchesDirty && state.snapshot?.activeRepo) {
          state.branchesDirty = false;
          renderBranches();
        }
        void ensureBranchesLoaded();
      }
    }
    if (focusTabButton) {
      const btnMap = {
        changes: tabChangesBtnEl,
        graph: tabGraphBtnEl,
      };
      btnMap[normalizedTab]?.focus();
    }
  };

  const toggleGraphBranchesDrawer = () => {
    state.graphBranchesOpen = !state.graphBranchesOpen;
    state.userOverrodeGraphBranchesOpen = true;
    scheduleSavePreferences({ graphBranchesOpen: state.graphBranchesOpen }, 80);
    renderBranches();
    renderGraph();
    if (state.graphBranchesOpen) {
      void ensureBranchesLoaded();
      window.setTimeout(() => branchesView.focusSearch(), 0);
    }
  };

  tabsEl.addEventListener('click', (event) => {
    const tabBtn = event.target instanceof Element ? event.target.closest('[data-tab]') : null;
    if (!tabBtn) return;
    switchTab(tabBtn.dataset.tab);
  });

  tabsEl.addEventListener('keydown', (event) => {
    const idx = TAB_ORDER.indexOf(state.activeTab);
    if (idx === -1) return;
    let nextIdx = -1;
    if (event.key === 'ArrowRight') nextIdx = (idx + 1) % TAB_ORDER.length;
    else if (event.key === 'ArrowLeft') nextIdx = (idx - 1 + TAB_ORDER.length) % TAB_ORDER.length;
    else if (event.key === 'Home') nextIdx = 0;
    else if (event.key === 'End') nextIdx = TAB_ORDER.length - 1;
    if (nextIdx === -1) return;
    event.preventDefault();
    switchTab(TAB_ORDER[nextIdx], { focusTabButton: true });
  });

  // --- 行内分支选择器 & 多仓库批量操作（方案 2） ---
  const branchPicker = createBranchPickerPopover(branchPickerMenuEl, {
    onClose: () => {
      if (state.activePickerRepoId !== null) {
        state.activePickerRepoId = null;
        renderReposDock();
      }
    },
  });

  const checkoutRepoLocalBranch = (repo, branch) => {
    if (!repo?.worktreePath || !branch?.name) return;
    const t = getT();
    const isActiveRepo = Boolean(state.snapshot?.activeRepo && state.snapshot.activeRepo.id === repo.id);
    const anchor = null;
    void runMutation(
      'checkout',
      () => apiClient.checkoutBranch({
        worktreePath: repo.worktreePath,
        branch: branch.name,
      }),
      anchor,
      {
        onSuccess: () => {
          state.repoBranchesCache.delete(repo.id);
          showToast(
            isActiveRepo
              ? t('branches.switchedToast', { branch: branch.name })
              : t('branchPicker.repoSwitchedToast', { repo: repo.name || repo.id, branch: branch.name }),
            'success',
            { anchor },
          );
        },
      },
    );
  };

  const checkoutRepoRemoteBranch = (repo, _remoteBranch, action) => {
    if (!repo?.worktreePath || !action) return;
    const t = getT();
    const isActiveRepo = Boolean(state.snapshot?.activeRepo && state.snapshot.activeRepo.id === repo.id);
    const anchor = null;

    if (action.kind === 'view_worktree' && action.worktreePath) {
      if (isActiveRepo) {
        switchWorktree(action.worktreePath);
      } else {
        switchRepo(repo.id);
      }
      return;
    }

    if (action.kind === 'prompt_name') {
      openModal({
        title: t('branches.modalRemoteNameTitle'),
        body: t('branches.modalRemoteNameBody', {
          existing: action.localName,
          remoteRef: action.remoteRef,
        }),
        confirmLabel: t('branches.modalRemoteNameConfirm'),
        cancelLabel: t('modal.cancel'),
        textInput: {
          label: t('branches.modalRemoteNameLabel'),
          placeholder: `${action.localName}-track`,
          validate: (val) => (val ? '' : t('branches.modalCreateInvalidName')),
        },
        onConfirm: ({ value }) => {
          void runMutation(
            'checkout',
            () => apiClient.checkoutBranch({
              worktreePath: repo.worktreePath,
              isRemote: true,
              localName: value,
              remoteRef: action.remoteRef,
            }),
            anchor,
            {
              onSuccess: () => {
                state.repoBranchesCache.delete(repo.id);
                showToast(
                  isActiveRepo
                    ? t('branches.switchedToast', { branch: value })
                    : t('branchPicker.repoSwitchedToast', { repo: repo.name || repo.id, branch: value }),
                  'success',
                  { anchor },
                );
              },
            },
          );
        },
      });
      return;
    }

    void runMutation(
      'checkout',
      () => apiClient.checkoutBranch({
        worktreePath: repo.worktreePath,
        isRemote: true,
        localName: action.localName,
        remoteRef: action.remoteRef,
      }),
      anchor,
      {
        onSuccess: () => {
          state.repoBranchesCache.delete(repo.id);
          showToast(
            isActiveRepo
              ? t('branches.switchedToast', { branch: action.localName })
              : t('branchPicker.repoSwitchedToast', { repo: repo.name || repo.id, branch: action.localName }),
            'success',
            { anchor },
          );
        },
      },
    );
  };

  const openRepoBranchPicker = (repo, anchorEl) => {
    if (!repo || repo.isBare || !repo.worktreePath) return;
    if (branchPicker.isOpen() && branchPicker.getContext()?.mode === 'repo' && branchPicker.getContext()?.anchorEl === anchorEl) {
      branchPicker.close();
      return;
    }
    headerView.closeMenus();
    closeIgnorePopover();
    graphView.closeOverlays();

    const t = getT();
    const isActiveRepo = Boolean(state.snapshot?.activeRepo && state.snapshot.activeRepo.id === repo.id);
    const activeRepo = isActiveRepo ? state.snapshot.activeRepo : repo;
    const hasConflict = isActiveRepo
      ? ((state.snapshot?.changes?.conflicted?.length ?? 0) > 0 || Boolean(activeRepo.inProgressOp))
      : false;
    const cached = isActiveRepo
      ? (state.branchesData ?? state.repoBranchesCache.get(repo.id) ?? null)
      : (state.repoBranchesCache.get(repo.id) ?? null);

    state.activePickerRepoId = repo.id;
    state.pickerRequestSeq += 1;
    const reqSeq = state.pickerRequestSeq;

    branchPicker.openForRepo({
      anchorEl,
      repo: activeRepo,
      branchesData: cached,
      loading: !cached,
      error: '',
      hasConflict,
      busy: Boolean(state.pendingOp),
      t,
      onCheckoutLocal: checkoutRepoLocalBranch,
      onCheckoutRemote: checkoutRepoRemoteBranch,
      onViewWorktree: (wtPath) => {
        if (isActiveRepo) switchWorktree(wtPath);
        else switchRepo(repo.id);
      },
    });
    renderReposDock();

    void apiClient.fetchBranches({
      worktreePath: repo.worktreePath,
      repoId: repo.id,
    }).then((data) => {
      state.repoBranchesCache.set(repo.id, data);
      if (isActiveRepo) {
        state.branchesData = data;
        state.branchesCacheKey = buildBranchesCacheKey(state.snapshot?.activeRepo);
        renderBranches();
        renderGraph();
      }
      if (reqSeq !== state.pickerRequestSeq) return;
      branchPicker.updateRepoData({
        repoId: repo.id,
        branchesData: data,
        loading: false,
        error: '',
      });
    }).catch((err) => {
      if (reqSeq !== state.pickerRequestSeq) return;
      branchPicker.updateRepoData({
        repoId: repo.id,
        loading: false,
        error: err?.message || 'Error',
      });
    });
  };

  const openBatchBranchPicker = (anchorEl) => {
    if (branchPicker.isOpen() && branchPicker.getContext()?.mode === 'batch') {
      branchPicker.close();
      return;
    }
    headerView.closeMenus();
    closeIgnorePopover();
    graphView.closeOverlays();

    const t = getT();
    const repositories = (Array.isArray(state.snapshot?.repositories) ? state.snapshot.repositories : [])
      .filter((r) => !r.isBare && r.worktreePath);
    if (repositories.length === 0) return;

    state.activePickerRepoId = null;
    state.pickerRequestSeq += 1;
    const reqSeq = state.pickerRequestSeq;

    const cachedEntries = repositories
      .map((r) => ({ repoId: r.id, repoName: r.name, branches: state.repoBranchesCache.get(r.id) ?? null }))
      .filter((item) => item.branches !== null);
    const initialOptions = cachedEntries.length > 0
      ? aggregateBatchBranchOptions(
        repositories.map((r) => ({ repoId: r.id, repoName: r.name, branches: state.repoBranchesCache.get(r.id) ?? null })),
      )
      : [];

    branchPicker.openForBatchSync({
      anchorEl,
      options: initialOptions,
      loading: cachedEntries.length < repositories.length,
      totalRepos: repositories.length,
      busy: Boolean(state.pendingOp),
      t,
      onSelectBranch: (branchName) => {
        void runMutation(
          'batch-checkout',
          () => apiClient.batchCheckoutRepos({
            branch: branchName,
            worktreePaths: repositories.map((r) => r.worktreePath),
          }),
          reposSectionEl,
          {
            onSuccess: (res) => {
              state.repoBranchesCache.clear();
              const summary = res?.summary ?? { switched: 0, already: 0, skipped: 0, failed: 0 };
              let msg = t('repos.batchCheckoutToast', {
                branch: branchName,
                switched: summary.switched ?? 0,
                already: summary.already ?? 0,
                skipped: summary.skipped ?? 0,
              });
              if ((summary.failed ?? 0) > 0) {
                msg += t('repos.batchCheckoutFailedSuffix', { failed: summary.failed });
              }
              showToast(msg, (summary.failed ?? 0) > 0 ? 'warning' : 'success', { anchor: reposSectionEl });
            },
          },
        );
      },
    });
    renderReposDock();

    void Promise.all(
      repositories.map((repo) =>
        apiClient.fetchBranches({ worktreePath: repo.worktreePath, repoId: repo.id })
          .then((data) => {
            state.repoBranchesCache.set(repo.id, data);
            return { repoId: repo.id, repoName: repo.name, branches: data };
          })
          .catch(() => ({ repoId: repo.id, repoName: repo.name, branches: null })),
      ),
    ).then((entries) => {
      if (reqSeq !== state.pickerRequestSeq) return;
      branchPicker.updateBatchData({
        options: aggregateBatchBranchOptions(entries),
        loading: false,
        totalRepos: repositories.length,
      });
    });
  };

  const handleBatchUpdate = () => {
    const t = getT();
    const repositories = (Array.isArray(state.snapshot?.repositories) ? state.snapshot.repositories : [])
      .filter((r) => !r.isBare && r.worktreePath);
    if (repositories.length === 0) return;

    void runMutation(
      'batch-update',
      () => apiClient.batchUpdateRepos({
        strategy: state.defaultUpdateStrategy,
        autoStash: state.autoStashOnUpdate,
        worktreePaths: repositories.map((r) => r.worktreePath),
      }),
      reposSectionEl,
      {
        onSuccess: (res) => {
          const summary = res?.summary ?? { updated: 0, upToDate: 0, conflict: 0, skipped: 0, failed: 0 };
          let msg = t('repos.batchUpdateToast', {
            updated: summary.updated ?? 0,
            upToDate: summary.upToDate ?? 0,
            skipped: summary.skipped ?? 0,
          });
          if ((summary.conflict ?? 0) > 0) {
            msg += t('repos.batchUpdateConflictSuffix', { conflict: summary.conflict });
          }
          if ((summary.failed ?? 0) > 0) {
            msg += t('repos.batchUpdateFailedSuffix', { failed: summary.failed });
          }
          const tone = ((summary.conflict ?? 0) > 0 || (summary.failed ?? 0) > 0) ? 'warning' : 'success';
          showToast(msg, tone, { anchor: reposSectionEl });
        },
      },
    );
  };

  const formatBatchCommitToast = (summary, t) => {
    let msg = t('batchCommit.toastSummary', { committed: summary?.committed ?? 0 });
    if ((summary?.pushed ?? 0) > 0) {
      msg += t('batchCommit.toastPushedSuffix', { pushed: summary.pushed });
    }
    if ((summary?.pushFailed ?? 0) > 0) {
      msg += t('batchCommit.toastPushFailedSuffix', { pushFailed: summary.pushFailed });
    }
    if ((summary?.skipped ?? 0) > 0) {
      msg += t('batchCommit.toastSkippedSuffix', { skipped: summary.skipped });
    }
    if ((summary?.failed ?? 0) > 0) {
      msg += t('batchCommit.toastFailedSuffix', { failed: summary.failed });
    }
    return msg;
  };

  const resolveBatchSkipBadge = (reason, t) => {
    switch (reason) {
      case 'conflict': return t('modal.batchCommit.skipConflict');
      case 'detached': return t('modal.batchCommit.skipDetached');
      case 'bare': return t('modal.batchCommit.skipBare');
      case 'prunable': return t('modal.batchCommit.skipPrunable');
      default: return t('modal.batchCommit.skipClean');
    }
  };

  const openBatchCommitModal = ({ title, targets, skippedItems, anchor, onExecute }) => {
    const t = getT();
    const listItems = [
      ...targets.map((item) => ({
        primary: item.primary,
        secondary: item.secondary,
        badge: t('modal.batchCommit.filesCount', { count: item.dirtyCount }),
        tone: 'dirty',
      })),
      ...skippedItems.map((item) => ({
        primary: item.primary,
        secondary: item.secondary,
        badge: resolveBatchSkipBadge(item.reason, t),
        tone: item.reason === 'conflict' ? 'conflict' : 'skipped',
      })),
    ];

    openModal({
      title,
      body: t('modal.batchCommit.body'),
      listItems,
      confirmLabel: t('modal.batchCommit.confirm'),
      cancelLabel: t('modal.cancel'),
      textInput: {
        label: t('modal.batchCommit.messageLabel'),
        placeholder: t('modal.batchCommit.messagePlaceholder'),
      },
      checkbox: {
        label: t('modal.batchCommit.pushCheckbox'),
        checked: state.batchCommitPush,
      },
      onConfirm: ({ value, checked }) => {
        const nextPush = Boolean(checked);
        state.batchCommitPush = nextPush;
        safeWriteLocalPrefs(getPreferencesObj());
        onExecute({
          message: typeof value === 'string' ? value.trim() : '',
          push: nextPush,
          anchor,
        });
      },
    });
  };

  const handleBatchCommitRepos = async (anchor = reposSectionEl) => {
    if (state.pendingOp) return;
    const t = getT();
    const repositories = Array.isArray(state.snapshot?.repositories) ? state.snapshot.repositories : [];
    if (repositories.length === 0) return;

    if (repositories.length > 1 && state.repoHealthById.size === 0) {
      await refreshReposOverview();
    }

    const activeRepo = state.snapshot?.activeRepo ?? null;
    const activeChanges = state.snapshot?.changes ?? null;
    const targets = [];
    const skippedItems = [];

    for (const repo of repositories) {
      const label = repo.name || repo.id;
      if (repo.isBare || !repo.worktreePath) {
        skippedItems.push({ primary: label, secondary: '', reason: 'bare' });
        continue;
      }

      const isActive = Boolean(activeRepo && activeRepo.id === repo.id);
      const health = state.repoHealthById.get(repo.id) ?? null;
      const branch = (isActive ? activeRepo.branch : null) ?? health?.branch ?? repo.branch ?? '';
      const isDetached = Boolean(isActive ? activeRepo.isDetached : (health?.isDetached ?? repo.isDetached));
      const conflictedCount = isActive && activeChanges
        ? (activeChanges.conflicted?.length ?? 0)
        : Number(health?.conflictedCount ?? 0);
      const hasOp = Boolean(isActive ? activeRepo.inProgressOp : health?.inProgressOp);
      const dirtyCount = isActive && activeChanges
        ? new Set([
          ...(activeChanges.staged ?? []).map((file) => file?.path),
          ...(activeChanges.unstaged ?? []).map((file) => file?.path),
        ].filter(Boolean)).size
        : Number(health?.dirtyCount ?? 0);

      if (conflictedCount > 0 || hasOp) {
        skippedItems.push({ primary: label, secondary: branch, reason: 'conflict' });
      } else if (isDetached) {
        skippedItems.push({ primary: label, secondary: branch, reason: 'detached' });
      } else if (dirtyCount === 0) {
        skippedItems.push({ primary: label, secondary: branch, reason: 'clean' });
      } else {
        targets.push({
          worktreePath: repo.worktreePath,
          primary: label,
          secondary: branch,
          dirtyCount,
        });
      }
    }

    if (targets.length === 0) {
      showToast(t('repos.batchCommitEmpty'), 'info', { anchor });
      return;
    }

    openBatchCommitModal({
      title: t('modal.batchCommitRepos.title', { count: targets.length }),
      targets,
      skippedItems,
      anchor,
      onExecute: ({ message, push }) => {
        void runMutation(
          'batch-commit',
          () => apiClient.batchCommitRepos({
            worktreePaths: targets.map((item) => item.worktreePath),
            message,
            autoGenerateMessage: message.length === 0,
            push,
          }),
          anchor,
          {
            onSuccess: (res) => {
              const summary = res?.summary ?? {};
              const tone = ((summary.pushFailed ?? 0) > 0 || (summary.failed ?? 0) > 0) ? 'warning' : 'success';
              showToast(formatBatchCommitToast(summary, t), tone, { anchor });
              if ((state.snapshot?.repositories?.length ?? 0) > 1) {
                scheduleReposOverviewRefresh(80);
              }
            },
          },
        );
      },
    });
  };

  const handleBatchCommitWorktrees = (anchor = worktreesSectionEl) => {
    if (state.pendingOp) return;
    const t = getT();
    const activeRepo = state.snapshot?.activeRepo ?? null;
    const worktrees = Array.isArray(state.snapshot?.worktrees) ? state.snapshot.worktrees : [];
    if (!activeRepo?.worktreePath || worktrees.length === 0) return;

    const targets = [];
    const skippedItems = [];

    for (const wt of worktrees) {
      const primary = wt.branch || wt.name || wt.path;
      const secondary = wt.name && wt.name !== primary ? wt.name : '';
      if (wt.isBare) {
        skippedItems.push({ primary, secondary, reason: 'bare' });
      } else if (wt.prunable || wt.status === 'prunable' || !wt.path) {
        skippedItems.push({ primary, secondary, reason: 'prunable' });
      } else if (wt.status === 'conflicted' || Boolean(wt.inProgressOp) || Number(wt.conflictedCount ?? 0) > 0) {
        skippedItems.push({ primary, secondary, reason: 'conflict' });
      } else if (wt.isDetached) {
        skippedItems.push({ primary, secondary, reason: 'detached' });
      } else if (Number(wt.dirtyCount ?? 0) === 0) {
        skippedItems.push({ primary, secondary, reason: 'clean' });
      } else {
        targets.push({
          worktreePath: wt.path,
          primary,
          secondary,
          dirtyCount: Number(wt.dirtyCount ?? 0),
        });
      }
    }

    if (targets.length === 0) {
      showToast(t('worktrees.batchCommitEmpty'), 'info', { anchor });
      return;
    }

    openBatchCommitModal({
      title: t('modal.batchCommitWorktrees.title', { count: targets.length }),
      targets,
      skippedItems,
      anchor,
      onExecute: ({ message, push }) => {
        void runMutation(
          'batch-commit-worktrees',
          () => apiClient.batchCommitWorktrees({
            worktreePath: activeRepo.worktreePath,
            worktreePaths: targets.map((item) => item.worktreePath),
            message,
            autoGenerateMessage: message.length === 0,
            push,
          }),
          anchor,
          {
            onSuccess: (res) => {
              const summary = res?.summary ?? {};
              const tone = ((summary.pushFailed ?? 0) > 0 || (summary.failed ?? 0) > 0) ? 'warning' : 'success';
              showToast(formatBatchCommitToast(summary, t), tone, { anchor });
              if ((state.snapshot?.repositories?.length ?? 0) > 1) {
                scheduleReposOverviewRefresh(80);
              }
            },
          },
        );
      },
    });
  };

  // --- 可选伴生插件（Agy Powertools）只读复检 ---
  const handleRecheckPowertools = async () => {
    if (state.powertoolsChecking) return;
    state.powertoolsChecking = true;
    renderHeader();
    try {
      const nextStatus = await apiClient.fetchPowertoolsStatus({ forceRefresh: true });
      state.powertools = nextStatus;
      if (state.snapshot) {
        state.snapshot = { ...state.snapshot, powertools: nextStatus };
      }
    } catch {
      state.powertools = {
        status: 'unavailable',
        installed: false,
        version: null,
        supportsComposerGitBar: false,
        pluginEnabled: null,
        composerGitBarEnabled: false,
        settingsReadable: false,
        checkedAt: Date.now(),
      };
    } finally {
      state.powertoolsChecking = false;
      renderHeader();
    }
  };

  // --- 插件自身更新检查与一键应用（GitHub Releases） ---
  const pollAndReloadAfterUpdate = (prevBootId, targetVersion) => {
    const t = getT();
    const deadline = Date.now() + 15_000;
    const tick = async () => {
      if (Date.now() > deadline) {
        showToast(t('pluginUpdate.reloadTimeoutToast'), 'warning', { anchor: null });
        return;
      }
      try {
        const res = await apiClient.checkPluginUpdate({ forceRefresh: false });
        if (
          res
          && (
            (prevBootId && res.bootId && res.bootId !== prevBootId)
            || (targetVersion && res.currentVersion === targetVersion)
          )
        ) {
          window.location.reload();
          return;
        }
      } catch {
        // Sidecar 正在重启期间请求短暂失败属正常现象，继续轮询
      }
      window.setTimeout(() => { void tick(); }, 600);
    };
    window.setTimeout(() => { void tick(); }, 600);
  };

  const handleRequestPluginUpdate = () => {
    const update = state.pluginUpdate;
    if (!update || update.status !== 'available' || !update.canInstall || state.pluginUpdating) {
      return;
    }
    const t = getT();
    const versionTag = update.releaseTag || (update.latestVersion ? `v${update.latestVersion}` : '');
    const repoLabel = update.repo || 'GitHub';
    const noteLines = typeof update.releaseNotes === 'string'
      ? update.releaseNotes
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean)
          .slice(0, 8)
      : [];
    const listItems = noteLines.length > 0
      ? noteLines.map((line) => ({ primary: line }))
      : null;

    openModal({
      title: t('pluginUpdate.confirmTitle', { version: versionTag }),
      body: t('pluginUpdate.confirmBody', { version: versionTag, repo: repoLabel }),
      listItems,
      confirmLabel: t('pluginUpdate.confirmBtn'),
      cancelLabel: t('common.cancel'),
      onConfirm: async () => {
        if (state.pluginUpdating) return;
        state.pluginUpdating = true;
        renderHeader();
        try {
          const prevBootId = update.bootId || null;
          const result = await apiClient.applyPluginUpdate({
            expectedVersion: update.latestVersion,
          });
          const appliedTag = result?.releaseTag || (result?.toVersion ? `v${result.toVersion}` : versionTag);
          if (result?.restartScheduled) {
            periodicAutoFetchController.stop();
            abortEventsWait();
            showToast(t('pluginUpdate.updatedRestartToast', { version: appliedTag }), 'success', {
              anchor: null,
            });
            pollAndReloadAfterUpdate(prevBootId, result.toVersion);
          } else {
            state.pluginUpdate = {
              ...update,
              status: 'current',
              currentVersion: result?.toVersion || update.latestVersion,
              canInstall: false,
            };
            showToast(t('pluginUpdate.updatedManualToast', { version: appliedTag }), 'success', {
              anchor: null,
            });
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          showToast(t('pluginUpdate.applyFailedToast', { message }), 'error', { anchor: null });
        } finally {
          state.pluginUpdating = false;
          renderHeader();
        }
      },
    });
  };

  const handleCheckPluginUpdate = async ({ forceRefresh = true, silent = false } = {}) => {
    if (state.pluginUpdateChecking || state.pluginUpdating) return;
    const t = getT();
    state.pluginUpdateChecking = true;
    renderHeader();
    try {
      const nextUpdate = await apiClient.checkPluginUpdate({ forceRefresh });
      state.pluginUpdate = nextUpdate;
      if (nextUpdate?.status === 'available' && nextUpdate.latestVersion) {
        const versionTag = nextUpdate.releaseTag || `v${nextUpdate.latestVersion}`;
        const shouldToast = !silent || (
          nextUpdate.canInstall
          && state.pluginUpdateNotifiedVersion !== nextUpdate.latestVersion
        );
        if (shouldToast) {
          state.pluginUpdateNotifiedVersion = nextUpdate.latestVersion;
          showToast(t('pluginUpdate.availableToast', { version: versionTag }), 'info', {
            anchor: null,
            action: nextUpdate.canInstall
              ? {
                  label: t('pluginUpdate.confirmBtn'),
                  testid: 'toast-plugin-update-btn',
                  onClick: () => handleRequestPluginUpdate(),
                }
              : undefined,
          });
        }
      } else if (!silent) {
        if (nextUpdate?.status === 'current') {
          const curTag = nextUpdate.currentVersion ? `v${nextUpdate.currentVersion}` : '';
          showToast(t('pluginUpdate.currentToast', { version: curTag }), 'success', { anchor: null });
        } else if (nextUpdate?.status === 'no-release') {
          showToast(t('pluginUpdate.noReleaseToast', { repo: nextUpdate.repo || 'GitHub' }), 'info', { anchor: null });
        } else if (nextUpdate?.status === 'rate-limited') {
          showToast(t('pluginUpdate.rateLimitedToast'), 'warning', { anchor: null });
        } else if (nextUpdate?.status === 'error') {
          showToast(t('pluginUpdate.errorToast', { message: nextUpdate.errorMessage || 'Unknown error' }), 'error', { anchor: null });
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      state.pluginUpdate = {
        ...(state.pluginUpdate ?? {}),
        status: 'error',
        errorMessage: message,
        canInstall: false,
        checkedAt: Date.now(),
      };
      if (!silent) {
        showToast(t('pluginUpdate.errorToast', { message }), 'error', { anchor: null });
      }
    } finally {
      state.pluginUpdateChecking = false;
      renderHeader();
    }
  };

  // --- 忽略规则（.gitignore / info/exclude）与撤销流程 ---
  const handleUndoIgnore = async ({ worktreePath, repoName, pattern, target, createdFile, untrackedPaths }) => {
    const t = getT();
    await runMutation(
      'unignore',
      () => apiClient.unignorePattern({
        worktreePath,
        pattern,
        target,
        removeEmptyFile: Boolean(createdFile),
        retrackPaths: Array.isArray(untrackedPaths) ? untrackedPaths : [],
      }),
      null,
      {
        onSuccess: () => {
          showToast(t('ignore.undoneToast', { pattern }), 'info', { anchor: null });
        },
      },
    );
  };

  const handleSubmitIgnore = async ({ repoName, worktreePath, filePath, pattern, target, untrack }) => {
    if (!worktreePath || !pattern) return;
    const t = getT();
    ignorePopover.setSubmitting(true);
    let succeeded = false;
    const result = await runMutation(
      'ignore',
      () => apiClient.ignorePattern({
        worktreePath,
        pattern,
        target,
        untrackPaths: untrack ? [filePath] : [],
      }),
      null,
      {
        onSuccess: (res) => {
          succeeded = true;
          ignorePopover.close();
          const untrackedCount = Array.isArray(res?.untrackedPaths) ? res.untrackedPaths.length : 0;
          if (!res?.added && untrackedCount === 0) {
            showToast(
              t('ignore.alreadyExistsToast', { repo: repoName, target: res?.target ?? target, pattern: res?.pattern ?? pattern }),
              'info',
              { anchor: null },
            );
            return;
          }
          const msg = untrackedCount > 0
            ? t('ignore.addedUntrackedToast', {
              pattern: res.pattern,
              repo: repoName,
              target: res.target,
              count: untrackedCount,
            })
            : t('ignore.addedToast', {
              pattern: res.pattern,
              repo: repoName,
              target: res.target,
            });
          showToast(msg, 'success', {
            anchor: null,
            action: {
              label: t('ignore.undo'),
              testid: 'toast-undo-ignore-btn',
              onClick: () => handleUndoIgnore({
                worktreePath,
                repoName,
                pattern: res.pattern,
                target: res.target,
                createdFile: Boolean(res.createdFile),
                untrackedPaths: res.untrackedPaths ?? [],
              }),
            },
          });
        },
      },
    );
    if (!succeeded && !result) {
      ignorePopover.setSubmitting(false);
    }
  };

  ignorePopover = createIgnorePopover(ignorePopoverEl, {
    onSubmit: handleSubmitIgnore,
  });

  const handleRequestIgnore = ({ repo, filePath, tracked, source, anchorEl = null, clientX = null, clientY = null }) => {
    if (!repo || repo.isBare || !repo.worktreePath || !filePath) return;
    headerView.closeMenus();
    branchPicker.close();
    graphView.closeOverlays();
    ignorePopover.open({
      repoId: repo.id,
      repoName: repo.name || repo.id,
      worktreePath: repo.worktreePath,
      filePath,
      tracked: Boolean(tracked),
      source: source || 'changes',
      anchorEl,
      clientX,
      clientY,
      t: getT(),
    });
  };

  // --- 视图组件实例化 ---
  const headerView = createHeaderView(
    {
      headerEl: headerBarEl,
      menuEl: headerMenuEl,
    },
    {
      onSelectRepo: switchRepo,
      onReturnToConversation: () => switchWorktree(null),
      onUpdate: (options) => runUpdate(options, headerBarEl),
      onPush: () => {
        if (state.snapshot?.activeRepo) runPushOrPublish(state.snapshot.activeRepo, headerBarEl);
      },
      onPublish: () => {
        if (state.snapshot?.activeRepo) runPushOrPublish(state.snapshot.activeRepo, headerBarEl);
      },
      onFetch: () => {
        if (state.snapshot?.activeRepo) void runManualFetch(state.snapshot.activeRepo, headerBarEl);
      },
      onOpenBranchPicker: (anchorEl) => {
        if (state.snapshot?.activeRepo) openRepoBranchPicker(state.snapshot.activeRepo, anchorEl);
      },
      onChangePreferences: applyPreferenceChanges,
      onRecheckPowertools: () => {
        void handleRecheckPowertools();
      },
      onCheckPluginUpdate: () => {
        void handleCheckPluginUpdate({ forceRefresh: true, silent: false });
      },
      onApplyPluginUpdate: () => {
        handleRequestPluginUpdate();
      },
    },
  );

  const reposDock = createReposDock(
    {
      sectionEl: reposSectionEl,
      collapseBtnEl: reposToggleBtnEl,
      chevronEl: reposChevronEl,
      titleEl: reposTitleEl,
      collapsedSummaryEl: reposCollapsedSummaryEl,
      onlyDirtyBtnEl: reposOnlyDirtyBtnEl,
      batchCheckoutBtnEl: reposBatchCheckoutBtnEl,
      batchCommitBtnEl: reposBatchCommitBtnEl,
      batchUpdateBtnEl: reposBatchUpdateBtnEl,
      bodyEl: reposBodyEl,
    },
    {
      createSplitPath,
      onSelectRepo: switchRepo,
      onOpenRepoBranchPicker: openRepoBranchPicker,
      onOpenBatchCheckout: openBatchBranchPicker,
      onBatchCommit: (anchorEl) => {
        void handleBatchCommitRepos(anchorEl || reposSectionEl);
      },
      onBatchUpdate: handleBatchUpdate,
      onToggleCollapse: (collapsed) => {
        state.reposCollapsed = collapsed;
        state.userOverrodeReposCollapsed = true;
        scheduleSavePreferences({ reposCollapsed: collapsed }, 80);
        renderReposDock();
      },
      onToggleOnlyDirty: handleToggleOnlyDirty,
      onTogglePeekRepo: handleTogglePeekRepo,
      onOpenFile: openFileInHost,
      onRequestIgnore: handleRequestIgnore,
    },
  );

  const conflictBannerView = createConflictBanner(conflictBannerEl, {
    onAiResolve: () => {
      void handleAiResolveConflict();
    },
    onContinue: () => {
      const activeRepo = state.snapshot?.activeRepo;
      if (!activeRepo?.worktreePath) return;
      const t = getT();
      void runMutation(
        'conflict-continue',
        () => apiClient.continueConflict({ worktreePath: activeRepo.worktreePath }),
        conflictBannerEl,
        {
          onSuccess: (result) => {
            if (result?.outcome === 'conflict') {
              showToast(t('update.conflictToast'), 'warning', { anchor: conflictBannerEl });
            }
          },
        },
      );
    },
    onAbort: handleAbortConflict,
    onDismiss: () => {
      const activeRepo = state.snapshot?.activeRepo;
      if (!activeRepo?.worktreePath) return;
      void runMutation(
        'dismiss-stash',
        () => apiClient.dismissStashConflict({ worktreePath: activeRepo.worktreePath }),
        conflictBannerEl,
      );
    },
  });

  const worktreesView = createWorktreesView(
    {
      sectionEl: worktreesSectionEl,
      collapseBtnEl: worktreesToggleBtnEl,
      chevronEl: worktreesChevronEl,
      titleEl: worktreesTitleEl,
      batchCommitBtnEl: worktreesBatchCommitBtnEl,
      pruneBtnEl: worktreesPruneBtnEl,
      bodyEl: worktreesBodyEl,
    },
    {
      onSelect: switchWorktree,
      onBatchCommit: (anchorEl) => {
        handleBatchCommitWorktrees(anchorEl || worktreesSectionEl);
      },
      onMerge: (wt) => {
        if (!wt?.branch) return;
        openMergeConfirmModal(wt.branch, {
          isRemote: false,
          dirtyCount: Math.max(0, Number(wt.dirtyCount ?? 0) || 0),
          anchor: worktreesSectionEl,
        });
      },
      onRemove: handleRemoveWorktree,
      onPrune: () => {
        const activeRepo = state.snapshot?.activeRepo;
        if (!activeRepo?.worktreePath) return;
        const t = getT();
        void runMutation(
          'worktree-prune',
          () => apiClient.pruneWorktrees({ worktreePath: activeRepo.worktreePath }),
          worktreesSectionEl,
          {
            onSuccess: () => {
              showToast(t('worktrees.prunedToast'), 'success', { anchor: worktreesSectionEl });
            },
          },
        );
      },
      onToggleCollapse: (collapsed) => {
        state.worktreesCollapsed = collapsed;
        state.userOverrodeWorktreesCollapsed = true;
        scheduleSavePreferences({ worktreesCollapsed: collapsed }, 80);
      },
    },
  );

  const branchesView = createBranchesView(branchesBodyEl, {
    onCreateBranch: openCreateBranchModal,
    onCheckoutLocal: (branch) => {
      const activeRepo = state.snapshot?.activeRepo;
      if (!activeRepo?.worktreePath || !branch?.name) return;
      const t = getT();
      const anchor = getBranchToastAnchor();
      void runMutation(
        'checkout',
        () => apiClient.checkoutBranch({
          worktreePath: activeRepo.worktreePath,
          branch: branch.name,
        }),
        anchor,
        {
          onSuccess: () => {
            state.repoBranchesCache.delete(activeRepo.id);
            showToast(t('branches.switchedToast', { branch: branch.name }), 'success', { anchor });
          },
        },
      );
    },
    onCheckoutRemote: handleCheckoutRemote,
    onViewWorktree: switchWorktree,
    onMerge: (sourceRef, { isRemote }) => {
      openMergeConfirmModal(sourceRef, { isRemote, anchor: getBranchToastAnchor() });
    },
    onDelete: (branch) => openDeleteBranchModal(branch, { force: false }),
  });

  const changesView = createChangesView(
    { bodyEl: changesBodyEl },
    {
      createSplitPath,
      captureFocus,
      restoreFocus,
      openModal,
      onOpenFile: openFileInHost,
      onRequestIgnore: handleRequestIgnore,
      onJumpToDirtyRepos: handleJumpToDirtyRepos,
      onStage: async ({ worktreePath, all, paths }) => {
        await runMutation('stage', async () => {
          const payload = all ? { worktreePath, all: true } : { worktreePath, all: false, paths };
          return apiClient.stageChanges(payload);
        }, commitButtonEl);
      },
      onUnstage: async ({ worktreePath, all, paths }) => {
        await runMutation('unstage', async () => {
          const payload = all ? { worktreePath, all: true } : { worktreePath, all: false, paths };
          return apiClient.unstageChanges(payload);
        }, commitButtonEl);
      },
      onDiscard: async ({ worktreePath, allTracked, paths, untracked }) => {
        await runMutation('discard', async () => {
          const payload = allTracked
            ? { worktreePath, allTracked: true, untracked: false }
            : { worktreePath, allTracked: false, paths, untracked };
          return apiClient.discardChanges(payload);
        }, commitButtonEl);
      },
      onGenerateCommitMessage: async ({ worktreePath, autoStageAll }) => {
        try {
          return await apiClient.generateCommitMessage({ worktreePath, autoStageAll });
        } catch (err) {
          handleApiError(err, commitButtonEl);
          return null;
        }
      },
      onCommit: async ({ worktreePath, message, autoStageAll, autoGenerateMessage }) => {
        const t = getT();
        const res = await runMutation('commit', async () => {
          const committed = await apiClient.commitChanges({
            worktreePath,
            message,
            autoStageAll,
            autoGenerateMessage: Boolean(autoGenerateMessage),
          });
          changesView.clearDraft();
          return committed;
        }, commitButtonEl, {
          onSuccess: (committed) => {
            if (committed?.generatedMessage && committed?.message) {
              showToast(
                t('commit.autoCommittedToast', { message: committed.message }),
                'info',
                { anchor: commitButtonEl },
              );
            }
          },
        });
        return Boolean(res);
      },
      onPublish: (repo) => runPushOrPublish(repo, commitButtonEl),
      onSync: (repo) => runSync(repo, commitButtonEl),
    },
  );
  const commitButtonEl = document.getElementById('commit-primary-btn');

  const handleManualRefresh = async (anchor = headerBarEl) => {
    if (state.pendingOp) return;
    graphView.clearDetailCache();
    const endProgress = headerProgress.begin();
    try {
      await loadSnapshot({ forceRefresh: true, toastAnchor: anchor });
    } finally {
      endProgress();
    }
  };

  const graphView = createGraphView(
    {
      headerEl: graphHeaderEl,
      toolbarActionsEl: graphToolbarEl,
      searchBarEl: graphSearchBarEl,
      bodyEl: graphBodyEl,
      moreMenuEl,
      refMenuEl: graphRefMenuEl,
      popoverEl,
    },
    {
      createSplitPath,
      captureFocus,
      restoreFocus,
      showToast,
      onOpenFile: openFileInHost,
      onRequestIgnore: handleRequestIgnore,
      onCherryPick: openCherryPickModal,
      onToggleBranchesDrawer: toggleGraphBranchesDrawer,
      onRefCheckoutLocal: (branch) => {
        if (state.snapshot?.activeRepo) checkoutRepoLocalBranch(state.snapshot.activeRepo, branch);
      },
      onRefCheckoutRemote: (remoteBranch, action) => {
        if (state.snapshot?.activeRepo) checkoutRepoRemoteBranch(state.snapshot.activeRepo, remoteBranch, action);
      },
      onRefViewWorktree: switchWorktree,
      onRefMerge: (sourceRef, { isRemote }) => {
        openMergeConfirmModal(sourceRef, { isRemote, anchor: null });
      },
      onRefCreateBranch: (startPoint) => {
        openCreateBranchModal(startPoint);
      },
      onRefDeleteBranch: (branch) => {
        openDeleteBranchModal(branch, { force: false });
      },
      onToggleScope: (nextScope) => {
        state.userOverrodeScope = true;
        state.graphScope = nextScope;
        state.graphLimit = INITIAL_GRAPH_LIMIT;
        scheduleSavePreferences({ graphScope: nextScope }, 80);
        void loadSnapshot({ forceRefresh: false, toastAnchor: graphHeaderEl });
      },
      onFetch: (repo) => void runManualFetch(repo, graphHeaderEl),
      onPull: () => runUpdate({
        strategy: state.defaultUpdateStrategy,
        autoStash: state.autoStashOnUpdate,
      }, graphHeaderEl),
      onPushOrPublish: (repo) => runPushOrPublish(repo, graphHeaderEl),
      onRefresh: () => handleManualRefresh(graphHeaderEl),
      onLoadMore: async () => {
        if (state.loadingMore) return false;
        state.loadingMore = true;
        renderAll();
        try {
          state.graphLimit = Math.min(GRAPH_SOFT_LIMIT, state.graphLimit + GRAPH_PAGE_STEP);
          return await loadSnapshot({ forceRefresh: false });
        } finally {
          state.loadingMore = false;
          renderAll();
        }
      },
      onSwitchLanguage: () => {
        const nextLocale = state.effectiveLocale === 'zh-CN' ? 'en' : 'zh-CN';
        applyPreferenceChanges({ locale: nextLocale });
      },
      onOptimizeGit: async (repo) => {
        if (!repo?.worktreePath || state.pendingOp) return;
        await runMutation(
          'optimize-git',
          () => apiClient.optimizeGitRepo({ worktreePath: repo.worktreePath }),
          graphHeaderEl,
          {
            onSuccess: () => {
              showToast(getT()('optimizeGit.successToast'), 'success', { anchor: graphHeaderEl });
            },
          },
        );
      },
      onLoadCommitDetail: (params) => apiClient.fetchCommitDetail(params),
      onLoadCommitStats: async (worktreePath, sha, repoId) =>
        apiClient.fetchCommitStats({ worktreePath, repoId, sha }),
    },
  );

  // --- 分区渲染 ---
  const renderHeader = () => {
    const snapshot = state.snapshot;
    headerView.render({
      repositories: Array.isArray(snapshot?.repositories) ? snapshot.repositories : [],
      activeRepo: snapshot?.activeRepo ?? null,
      selectedWorktreePath: state.selectedWorktreePath,
      changes: snapshot?.changes ?? null,
      repoHealthById: state.repoHealthById,
      preferences: getPreferencesObj(),
      powertools: state.powertools ?? snapshot?.powertools ?? null,
      powertoolsChecking: state.powertoolsChecking,
      pluginUpdate: state.pluginUpdate,
      pluginUpdateChecking: state.pluginUpdateChecking,
      pluginUpdating: state.pluginUpdating,
      isFetching: state.isFetching,
      isSyncing: state.pendingOp === 'sync' || state.pendingOp === 'update',
      pendingOp: state.pendingOp,
      locale: state.effectiveLocale,
      t: getT(),
    });
  };

  const renderConflictBanner = () => {
    const snapshot = state.snapshot;
    conflictBannerView.render({
      activeRepo: snapshot?.activeRepo ?? null,
      changes: snapshot?.changes ?? null,
      pendingOp: state.pendingOp,
      t: getT(),
    });
  };

  const renderReposDock = () => {
    const snapshot = state.snapshot;
    reposDock.render({
      repositories: Array.isArray(snapshot?.repositories) ? snapshot.repositories : [],
      activeRepo: snapshot?.activeRepo ?? null,
      selectedRepoId: state.selectedRepoId,
      changes: snapshot?.changes ?? null,
      repoHealthById: state.repoHealthById,
      onlyDirty: state.reposOnlyDirty,
      peekRepoId: state.peekRepoId,
      collapsed: state.reposCollapsed,
      activePickerRepoId: state.activePickerRepoId,
      pendingOp: state.pendingOp,
      t: getT(),
    });
  };

  const renderWorktrees = () => {
    const snapshot = state.snapshot;
    worktreesView.render({
      worktrees: Array.isArray(snapshot?.worktrees) ? snapshot.worktrees : [],
      collapsed: state.worktreesCollapsed,
      pendingOp: state.pendingOp,
      locale: state.effectiveLocale,
      t: getT(),
    });
  };

  const renderBranches = () => {
    const snapshot = state.snapshot;
    graphBranchesDrawerEl.classList.toggle('hidden', !state.graphBranchesOpen);
    branchesView.render({
      activeRepo: snapshot?.activeRepo ?? null,
      branches: state.branchesData,
      changes: snapshot?.changes ?? null,
      loading: state.branchesLoading,
      pendingOp: state.pendingOp,
      t: getT(),
    });
  };

  const buildActiveRepoMetadataSignature = (snapshot) => {
    const repo = snapshot?.activeRepo;
    if (!repo) return null;
    return [
      repo.id ?? '',
      repo.worktreePath ?? '',
      repo.headOid ?? '',
      repo.branch ?? '',
      repo.upstream ?? '',
      repo.ahead ?? 0,
      repo.behind ?? 0,
      repo.isDetached ? 1 : 0,
      repo.isUnborn ? 1 : 0,
      repo.isBare ? 1 : 0,
      repo.inProgressOp?.type ?? '',
      snapshot?.graph?.scope ?? '',
      state.effectiveLocale ?? '',
    ].join('|');
  };

  const renderGraph = () => {
    const snapshot = state.snapshot;
    const activeRepo = snapshot?.activeRepo ?? null;
    if (activeRepo) {
      state.hasRenderedGraphOnce = true;
    }
    const branchesCount = state.branchesData
      ? (state.branchesData.local?.length ?? 0) + (state.branchesData.remote?.length ?? 0)
      : (activeRepo?.branchCounts?.local ?? 0) + (activeRepo?.branchCounts?.remote ?? 0);
    graphView.render({
      activeRepo,
      changes: snapshot?.changes ?? null,
      graph: snapshot?.graph ?? null,
      graphScope: state.graphScope ?? snapshot?.graph?.scope ?? 'auto',
      branchesOpen: state.graphBranchesOpen,
      branchesCount,
      branchesData: state.branchesData,
      performance: snapshot?.performance ?? null,
      pendingOp: state.pendingOp,
      loadingMore: state.loadingMore,
      locale: state.effectiveLocale,
      t: getT(),
    });
  };

  const renderGlobalBanners = (snapshot, t) => {
    if (!snapshot?.watchState?.degraded) {
      globalBannersEl.classList.add('hidden');
      globalBannersEl.replaceChildren();
      return;
    }

    const savedFocus = captureFocus(globalBannersEl);

    const bannerEl = document.createElement('div');
    bannerEl.className = 'gw-banner is-warning';
    bannerEl.dataset.testid = 'watch-degraded-banner';
    bannerEl.setAttribute('role', 'status');

    const iconWrap = document.createElement('span');
    iconWrap.className = 'gw-banner-icon';
    iconWrap.setAttribute('aria-hidden', 'true');
    iconWrap.append(createIcon(document, 'warning'));

    const textEl = document.createElement('span');
    textEl.className = 'gw-banner-text';
    if (snapshot.watchState.reason === 'too_many_changes') {
      const changes = snapshot.changes;
      const shownCount = (changes?.conflicted?.length ?? 0) + (changes?.staged?.length ?? 0) + (changes?.unstaged?.length ?? 0);
      textEl.textContent = t('watch.tooManyChangesBanner', { count: shownCount.toLocaleString(t.locale) });
    } else {
      textEl.textContent = t('watch.errorBanner');
    }

    const refreshBtn = document.createElement('button');
    refreshBtn.type = 'button';
    refreshBtn.className = 'gw-banner-action gw-clip-focus';
    refreshBtn.dataset.testid = 'watch-degraded-refresh-btn';
    refreshBtn.dataset.focusId = 'watch-degraded-refresh';
    refreshBtn.title = t('graph.action.refreshTitle');
    refreshBtn.setAttribute('aria-label', t('graph.action.refreshTitle'));
    refreshBtn.disabled = Boolean(state.pendingOp);
    refreshBtn.append(createIcon(document, 'refresh'));
    const refreshLabel = document.createElement('span');
    refreshLabel.textContent = t('graph.action.refresh');
    refreshBtn.append(refreshLabel);
    refreshBtn.addEventListener('click', () => {
      void handleManualRefresh(globalBannersEl);
    });

    bannerEl.append(iconWrap, textEl, refreshBtn);
    globalBannersEl.replaceChildren(bannerEl);
    globalBannersEl.classList.remove('hidden');
    restoreFocus(globalBannersEl, savedFocus);
  };

  const renderAll = () => {
    const t = getT();
    const snapshot = state.snapshot;
    const repositories = Array.isArray(snapshot?.repositories) ? snapshot.repositories : [];

    renderHeader();
    renderGlobalBanners(snapshot, t);

    if (!state.hasLoadedInitial) {
      conflictBannerEl.classList.add('hidden');
      reposSectionEl.classList.add('hidden');
      worktreesSectionEl.classList.add('hidden');
      if (loadingStateTextEl) {
        loadingStateTextEl.textContent = t('loading.repository');
      }
      loadingStateEl?.classList.remove('hidden');
      emptyStateEl.classList.add('hidden');
      workbenchEl.classList.add('hidden');
      return;
    }

    loadingStateEl?.classList.add('hidden');

    if (repositories.length === 0 || !snapshot?.activeRepo) {
      state.lastMetadataSignature = null;
      conflictBannerEl.classList.add('hidden');
      reposSectionEl.classList.add('hidden');
      worktreesSectionEl.classList.add('hidden');
      workbenchEl.classList.add('hidden');
      emptyStateEl.classList.remove('hidden');
      emptyStateTitleEl.textContent = t('empty.noRepo.title');
      emptyStateDescEl.textContent = t('empty.noRepo.description');
      return;
    }

    emptyStateEl.classList.add('hidden');
    workbenchEl.classList.remove('hidden');

    renderConflictBanner();
    renderReposDock();
    renderWorktrees();
    renderTabs();

    const nextMetadataSignature = buildActiveRepoMetadataSignature(snapshot);
    const metadataChanged = nextMetadataSignature !== state.lastMetadataSignature;
    state.lastMetadataSignature = nextMetadataSignature;

    if (state.activeTab === 'changes') {
      state.changesDirty = false;
      changesView.render({
        activeRepo: snapshot.activeRepo,
        changes: snapshot.changes,
        repositories,
        repoHealthById: state.repoHealthById,
        pendingOp: state.pendingOp,
        t,
      });
      if (metadataChanged && state.hasRenderedGraphOnce) {
        state.graphDirty = false;
        renderGraph();
      } else {
        state.graphDirty = true;
      }
      if (state.graphBranchesOpen) {
        state.branchesDirty = true;
      }
    } else {
      state.graphDirty = false;
      renderGraph();
      if (state.graphBranchesOpen) {
        state.branchesDirty = false;
        renderBranches();
      } else {
        graphBranchesDrawerEl.classList.add('hidden');
        state.branchesDirty = true;
      }
      if (metadataChanged) {
        state.changesDirty = false;
        changesView.render({
          activeRepo: snapshot.activeRepo,
          changes: snapshot.changes,
          repositories,
          repoHealthById: state.repoHealthById,
          pendingOp: state.pendingOp,
          t,
        });
      } else {
        state.changesDirty = true;
      }
    }
  };

  // --- 快照加载与挂起式长轮询 ---
  const scheduleEventsWaitRestart = () => {
    if (document.hidden || !state.snapshot?.workspaceKey || eventsLoopActive || eventsRestartTimer !== null) {
      return;
    }
    const delayMs = eventsBackoffMs;
    eventsBackoffMs = Math.min(5000, eventsBackoffMs * 2);
    eventsRestartTimer = window.setTimeout(() => {
      eventsRestartTimer = null;
      if (!document.hidden && state.snapshot?.workspaceKey && !snapshotAbortController) {
        restartEventsWaitLoop();
      }
    }, delayMs);
  };

  const restartEventsWaitLoop = () => {
    abortEventsWait();
    if (document.hidden || !state.snapshot?.workspaceKey) {
      return;
    }

    const token = eventsLoopToken;
    eventsLoopActive = true;
    const poll = async () => {
      try {
        while (token === eventsLoopToken && !document.hidden && state.snapshot?.workspaceKey) {
          const controller = new AbortController();
          eventsAbortController = controller;
          try {
            const eventRes = await apiClient.waitEvents(
              {
                workspaceKey: state.snapshot.workspaceKey,
                sinceRevision: state.revision,
                timeoutMs: EVENTS_WAIT_TIMEOUT_MS,
                ...(state.lastHostFocusNonce ? { lastHostFocusNonce: state.lastHostFocusNonce } : {}),
              },
              controller.signal,
            );
            eventsBackoffMs = 1200;
            if (token !== eventsLoopToken || document.hidden) return;

            const refresh = eventRes?.refresh ?? 'none';
            if (refresh === 'none') continue;
            if (refresh === 'status' && state.snapshot?.activeRepo?.worktreePath && await refreshStatus()) {
              continue;
            }
            if (token !== eventsLoopToken || document.hidden) return;
            await loadSnapshot({ forceRefresh: false });
            return;
          } catch (err) {
            if (controller.signal.aborted || token !== eventsLoopToken || document.hidden) {
              return;
            }
            await new Promise((resolve) => window.setTimeout(resolve, eventsBackoffMs));
            eventsBackoffMs = Math.min(5000, eventsBackoffMs * 2);
          } finally {
            if (eventsAbortController === controller) {
              eventsAbortController = null;
            }
          }
        }
      } finally {
        if (token === eventsLoopToken) {
          eventsLoopActive = false;
        }
      }
    };

    void poll();
  };

  const refreshStatus = async () => {
    if (isSwitchPending()) return false;
    snapshotRequestSeq += 1;
    const reqSeq = snapshotRequestSeq;
    snapshotAbortController?.abort();
    const controller = new AbortController();
    snapshotAbortController = controller;
    const workspaceKey = state.snapshot?.workspaceKey;

    let result;
    try {
      result = await apiClient.fetchStatus({ workspaceKey, sinceRevision: state.revision }, controller.signal);
    } catch {
      return false;
    } finally {
      if (snapshotAbortController === controller) {
        snapshotAbortController = null;
      }
    }

    if (reqSeq !== snapshotRequestSeq || state.snapshot?.workspaceKey !== result.workspaceKey) return false;

    const current = state.snapshot;
    // 若同仓 Worktree 集合或数量变化，回退完整快照刷新态势条
    if (result.worktreesSummary) {
      const nextSig = result.worktreesSummary.signature ?? null;
      const prevLen = Array.isArray(current.worktrees) ? current.worktrees.length : 0;
      if (
        (state.worktreesSummarySignature !== null && nextSig !== state.worktreesSummarySignature)
        || result.worktreesSummary.count !== prevLen
      ) {
        return false;
      }
      state.worktreesSummarySignature = nextSig;
    }

    state.revision = Number(result.revision ?? state.revision);
    const mergedActiveRepo = current.activeRepo
      ? { ...current.activeRepo, ...result.activeRepo }
      : result.activeRepo;

    if (JSON.stringify([mergedActiveRepo, result.changes, result.watchState])
      === JSON.stringify([current.activeRepo, current.changes, current.watchState])) {
      return true;
    }

    state.snapshot = {
      ...state.snapshot,
      activeRepo: mergedActiveRepo,
      changes: result.changes,
      watchState: result.watchState,
    };
    renderAll();
    return true;
  };

  const loadSnapshot = async ({ forceRefresh = false, allowCached = false, toastAnchor = null, autoFetch = false } = {}) => {
    snapshotRequestSeq += 1;
    const reqSeq = snapshotRequestSeq;
    abortEventsWait();

    if (snapshotAbortController) {
      snapshotAbortController.abort();
    }
    const controller = new AbortController();
    snapshotAbortController = controller;

    const switchPending = isSwitchPending();
    const endSwitchProgress = switchPending ? [headerProgress.begin()] : [];
    const requestedWorktreePath = state.selectedWorktreePath;
    const payload = {
      workspaceUris: state.workspaceUris,
      graphLimit: switchPending ? INITIAL_GRAPH_LIMIT : state.graphLimit,
      forceRefresh,
    };
    if (!forceRefresh && (allowCached || !state.hasLoadedInitial)) {
      payload.allowCached = true;
    }
    if (state.selectedRepoId) {
      payload.selectedRepoId = state.selectedRepoId;
    }
    if (requestedWorktreePath) {
      payload.selectedWorktreePath = requestedWorktreePath;
    }
    if (state.graphScope) {
      payload.graphScope = state.graphScope;
    }
    if (state.lastHostFocusNonce) {
      payload.lastHostFocusNonce = state.lastHostFocusNonce;
    }

    let nextSnapshot;
    try {
      nextSnapshot = await apiClient.fetchSnapshot(payload, controller.signal);
    } catch (err) {
      if (reqSeq === snapshotRequestSeq) {
        state.selectedRepoId = state.snapshot?.activeRepo?.id ?? null;
        state.worktreeSwitchPending = false;
        const failed = !controller.signal.aborted && err?.name !== 'AbortError';
        if (failed) state.hasLoadedInitial = true;
        renderAll();
        if (failed) handleApiError(err, toastAnchor);
        scheduleEventsWaitRestart();
      }
      return false;
    } finally {
      if (snapshotAbortController === controller) {
        snapshotAbortController = null;
      }
      for (const end of endSwitchProgress) end();
    }

    if (reqSeq !== snapshotRequestSeq) return false;

    if (typeof nextSnapshot?.hostFocusNonce === 'string' && nextSnapshot.hostFocusNonce) {
      state.lastHostFocusNonce = nextSnapshot.hostFocusNonce;
    }
    const hostFocusApplied = nextSnapshot?.hostFocusApplied && typeof nextSnapshot.hostFocusApplied === 'object'
      ? nextSnapshot.hostFocusApplied
      : null;
    if (hostFocusApplied) {
      state.selectedWorktreePath = hostFocusApplied.selectedWorktreePath ?? null;
      state.peekRepoId = null;
      state.reposOnlyDirty = false;
      headerView.closeMenus();
      branchPicker.close();
      closeIgnorePopover();
      graphView.closeOverlays();
    }

    const prevRepo = state.snapshot?.activeRepo;
    const nextRepo = nextSnapshot?.activeRepo;
    const nextRepoId = nextRepo?.id ?? null;
    const prevRevision = state.revision;

    // Review Focus #5: 若请求的 selectedWorktreePath 已失效，后端回退至对话 Worktree，前端同步清空避免死循环
    if (
      !hostFocusApplied
      && requestedWorktreePath
      && nextRepo?.worktreePath
      && normalizeComparePath(requestedWorktreePath) !== normalizeComparePath(nextRepo.worktreePath)
      && state.selectedWorktreePath === requestedWorktreePath
    ) {
      state.selectedWorktreePath = null;
      showToast(getT()('worktrees.staleFallbackToast'), 'info', { anchor: headerBarEl });
    }

    const repoOrWorktreeChanged = prevRepo?.id !== nextRepo?.id || prevRepo?.worktreePath !== nextRepo?.worktreePath;
    const shouldAutoFetch = !forceRefresh && (autoFetch || (Boolean(nextRepo) && repoOrWorktreeChanged));
    if (repoOrWorktreeChanged) {
      graphView.handleWorktreeSwitch();
      changesView.handleWorktreeSwitch();
      state.graphLimit = INITIAL_GRAPH_LIMIT;
      state.branchesData = null;
      state.branchesCacheKey = null;
    }

    state.snapshot = nextSnapshot;
    state.powertools = nextSnapshot?.powertools ?? state.powertools;
    state.revision = Number(nextSnapshot?.revision ?? 0);
    state.selectedRepoId = nextRepoId;
    state.worktreeSwitchPending = false;
    state.hasLoadedInitial = true;
    // 由首次 /api/status 采纳后端原始 signature 作为基线，避免前后端字段格式不一致导致快速刷新路径失效
    state.worktreesSummarySignature = null;
    eventsBackoffMs = 1200;

    if (!state.hasSyncedInitialPrefs) {
      state.hasSyncedInitialPrefs = true;
      const prefs = nextSnapshot?.preferences;
      if (!state.userOverrodeLocale && prefs?.locale) {
        state.prefLocale = prefs.locale;
        state.effectiveLocale = resolveLocale(state.prefLocale);
        document.documentElement.lang = state.effectiveLocale;
      }
      if (!state.userOverrodeTab && prefs?.activeTab) {
        const migratedTab = prefs.activeTab === 'branches' ? 'graph' : prefs.activeTab;
        if (VALID_TABS.has(migratedTab)) state.activeTab = migratedTab;
      }
      if (!state.userOverrodeReposCollapsed && typeof prefs?.reposCollapsed === 'boolean') {
        state.reposCollapsed = prefs.reposCollapsed;
      }
      if (!state.userOverrodeWorktreesCollapsed && typeof prefs?.worktreesCollapsed === 'boolean') {
        state.worktreesCollapsed = prefs.worktreesCollapsed;
      }
      if (!state.userOverrodeGraphBranchesOpen && typeof prefs?.graphBranchesOpen === 'boolean') {
        state.graphBranchesOpen = prefs.graphBranchesOpen;
      }
      if (!state.userOverrodeStrategy && VALID_STRATEGIES.has(prefs?.defaultUpdateStrategy)) {
        state.defaultUpdateStrategy = prefs.defaultUpdateStrategy;
      }
      if (!state.userOverrodeAutoStash && typeof prefs?.autoStashOnUpdate === 'boolean') {
        state.autoStashOnUpdate = prefs.autoStashOnUpdate;
      }
      if (!state.userOverrodeAutoFetch && VALID_INTERVALS.has(prefs?.autoFetchIntervalSec)) {
        state.autoFetchIntervalSec = prefs.autoFetchIntervalSec;
      }
      if (!state.userOverrodeHostOverview && typeof prefs?.hostOverviewEnabled === 'boolean') {
        state.hostOverviewEnabled = prefs.hostOverviewEnabled;
      }
      if (!state.userOverrodeHostComposer && typeof prefs?.hostComposerEnabled === 'boolean') {
        state.hostComposerEnabled = prefs.hostComposerEnabled;
      }
      if (!state.userOverrodeHostQuickActions && typeof prefs?.hostQuickActionsEnabled === 'boolean') {
        state.hostQuickActionsEnabled = prefs.hostQuickActionsEnabled;
      }
      if (!state.userOverrodeScope) {
        const persistedScope = prefs?.graphScope;
        const returnedScope = nextSnapshot?.graph?.scope;
        state.graphScope = returnedScope || persistedScope || 'auto';
        if (persistedScope && returnedScope && persistedScope !== returnedScope) {
          state.graphScope = persistedScope;
          renderAll();
          periodicAutoFetchController.reschedule();
          void loadSnapshot({ forceRefresh: false, autoFetch: shouldAutoFetch });
          return true;
        }
      }
      periodicAutoFetchController.reschedule();
    } else if (!state.graphScope && nextSnapshot?.graph?.scope) {
      state.graphScope = nextSnapshot.graph.scope;
    }

    renderAll();
    if (hostFocusApplied) {
      reposSectionEl?.querySelector?.('.gw-repo-dock-row.is-selected')?.scrollIntoView?.({ block: 'nearest' });
    }
    restartEventsWaitLoop();

    if (Array.isArray(nextSnapshot?.repositories) && nextSnapshot.repositories.length > 1) {
      void refreshReposOverview();
    } else if (state.repoHealthById.size > 0 || state.peekRepoId !== null) {
      state.repoHealthById = new Map();
      state.peekRepoId = null;
      renderReposDock();
      renderChangesPanel();
    }

    if (
      state.activeTab === 'graph'
      && state.graphBranchesOpen
      && (repoOrWorktreeChanged || state.revision !== prevRevision || !state.branchesData)
    ) {
      void ensureBranchesLoaded({ force: repoOrWorktreeChanged || state.revision !== prevRevision });
    }
    if (shouldAutoFetch && nextRepo) {
      void autoFetchController.trigger(nextRepo);
    }
    if (!state.pluginUpdateCheckScheduled && readQueryParam('fixture') !== 'mock') {
      state.pluginUpdateCheckScheduled = true;
      const updateTimer = window.setTimeout(() => {
        if (!document.hidden) {
          void handleCheckPluginUpdate({ forceRefresh: false, silent: true });
        }
      }, 2000);
      void updateTimer;
    }
    return true;
  };

  const autoFetchController = createAutoFetchController({
    fetchRemotes: (params) => apiClient.fetchRemotes(params),
    isBusy: () => Boolean(state.pendingOp) || isSwitchPending(),
    isHidden: () => document.hidden,
    isDisabled: () => readQueryParam('fixture') === 'mock',
    getActiveRepo: () => state.snapshot?.activeRepo ?? null,
    onFetchStateChange: (fetching) => {
      if (state.isFetching !== fetching) {
        state.isFetching = fetching;
        renderHeader();
      }
    },
    onRemoteUpdated: (result, repo) => {
      if (result?.lastFetchedAt && state.snapshot?.activeRepo?.id === repo.id) {
        state.snapshot = {
          ...state.snapshot,
          activeRepo: {
            ...state.snapshot.activeRepo,
            lastFetchedAt: result.lastFetchedAt,
          },
        };
        renderHeader();
      }
      const nextRevision = Number(result?.revision ?? 0);
      if (
        result?.updated
        && Number.isFinite(nextRevision)
        && nextRevision > state.revision
        && !eventsLoopActive
        && !snapshotAbortController
      ) {
        void loadSnapshot({ forceRefresh: false });
      }
    },
  });

  const periodicAutoFetchController = createPeriodicAutoFetchController({
    getIntervalSec: () => (readQueryParam('fixture') === 'mock' ? 0 : state.autoFetchIntervalSec),
    isVisible: () => !document.hidden,
    isBusy: () => Boolean(state.pendingOp) || isSwitchPending() || state.isFetching,
    triggerFetch: () => autoFetchController.trigger(state.snapshot?.activeRepo ?? null),
  });

  // --- 宿主工作区跟随与页面可见性联动 ---
  const hasHostWorkspaceBridge = typeof window.sidecar?.onWorkspaceChange === 'function';
  const workspaceController = createWorkspaceBootstrapController({
    hasHostBridge: hasHostWorkspaceBridge,
    getWorkspaceUris: typeof window.sidecar?.getWorkspaceUris === 'function'
      ? () => window.sidecar.getWorkspaceUris()
      : null,
    onLoadWorkspace: (uris) => {
      state.workspaceUris = uris;
      state.selectedRepoId = null;
      state.selectedWorktreePath = null;
      state.peekRepoId = null;
      state.repoHealthById = new Map();
      state.branchesData = null;
      state.branchesCacheKey = null;
      state.repoBranchesCache.clear();
      branchPicker.close();
      closeIgnorePopover();
      state.graphLimit = INITIAL_GRAPH_LIMIT;
      void loadSnapshot({ forceRefresh: false });
    },
  });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      abortEventsWait();
      periodicAutoFetchController.stop();
    } else if (state.hasLoadedInitial) {
      state.lastWindowResumeAt = Date.now();
      periodicAutoFetchController.reschedule();
      void loadSnapshot({ forceRefresh: false, allowCached: true, autoFetch: true });
    }
  });

  window.addEventListener('focus', () => {
    if (document.hidden || !state.hasLoadedInitial) {
      return;
    }
    if (
      state.snapshot?.workspaceKey
      && !eventsLoopActive
      && !snapshotAbortController
      && eventsRestartTimer === null
    ) {
      restartEventsWaitLoop();
    }
    if (Date.now() - state.lastWindowResumeAt < 400) {
      return;
    }
    state.lastWindowResumeAt = Date.now();
    if (!snapshotAbortController && state.snapshot?.activeRepo && !isSwitchPending()) {
      void autoFetchController.trigger(state.snapshot.activeRepo);
      if (Array.isArray(state.snapshot?.repositories) && state.snapshot.repositories.length > 1) {
        scheduleReposOverviewRefresh(150);
      }
    }
  });

  window.addEventListener('beforeunload', () => {
    workspaceController.dispose();
    periodicAutoFetchController.stop();
    abortEventsWait();
    snapshotAbortController?.abort();
    overviewAbortController?.abort();
  });

  if (hasHostWorkspaceBridge) {
    window.sidecar.onWorkspaceChange(workspaceController.handleWorkspaceChange);
  }

  if (loadingStateTextEl) {
    loadingStateTextEl.textContent = getT()('loading.repository');
  }
  renderTabs();
  void workspaceController.boot();
};

const safeBootstrapPanel = () => {
  try {
    bootstrapPanel();
  } catch (error) {
    const loadingEl = document.getElementById('loading-state');
    const emptyEl = document.getElementById('empty-state');
    const titleEl = document.getElementById('empty-state-title');
    const descEl = document.getElementById('empty-state-desc');
    loadingEl?.classList.add('hidden');
    if (emptyEl && titleEl && descEl) {
      const t = createTranslator(resolveLocale('auto'));
      titleEl.textContent = t('error.bootFailed');
      descEl.textContent = error instanceof Error ? error.message : String(error);
      emptyEl.classList.remove('hidden');
    }
    console.error('[antigravity-git-worktree] Failed to bootstrap panel:', error);
  }
};

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', safeBootstrapPanel, { once: true });
  } else {
    safeBootstrapPanel();
  }
}
