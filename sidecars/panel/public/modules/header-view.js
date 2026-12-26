/**
 * V2 紧凑双行顶栏视图组件。
 * 第 1 行：Repository 选择器、跨 Worktree 查看时的「查看中」徽标与「↩ 回对话」、GitToolBox `↓N / ↑M` 胶囊、分体「更新 ▾」按钮。
 * 第 2 行：当前分支速切胶囊、手动/自动 Fetch 状态按钮、无上游发布快捷入口、`⚙` 偏好设置菜单。
 * 严格零 innerHTML，仅允许顶层具名 import/export 以兼容 public-bundle.mjs 经典脚本装配。
 */

import { formatRelativeTime } from './i18n.js';
import { createIcon } from './icons.js';

const AUTO_FETCH_INTERVALS = Object.freeze([
  { value: 60, labelKey: 'header.autoFetch1m' },
  { value: 180, labelKey: 'header.autoFetch3m' },
  { value: 300, labelKey: 'header.autoFetch5m' },
  { value: 600, labelKey: 'header.autoFetch10m' },
  { value: 0, labelKey: 'header.autoFetchOff' },
]);

const UPDATE_STRATEGIES = Object.freeze([
  { value: 'merge', labelKey: 'header.strategyMerge' },
  { value: 'rebase', labelKey: 'header.strategyRebase' },
  { value: 'ff-only', labelKey: 'header.strategyFfOnly' },
]);

const LOCALE_OPTIONS = Object.freeze([
  { value: 'auto', labelKey: 'header.langAuto' },
  { value: 'zh-CN', labelKey: 'header.langZh' },
  { value: 'en', labelKey: 'header.langEn' },
]);

const VALID_INTERVAL_SET = new Set(AUTO_FETCH_INTERVALS.map((item) => item.value));
const VALID_STRATEGY_SET = new Set(UPDATE_STRATEGIES.map((item) => item.value));
const VALID_LOCALE_SET = new Set(LOCALE_OPTIONS.map((item) => item.value));
const SYNC_OPS = new Set(['sync', 'push', 'pull', 'publish', 'update']);
const POWERTOOLS_STATUS_TONES = Object.freeze({
  active: 'success',
  feature_disabled: 'info',
  plugin_disabled: 'warning',
  unsupported_version: 'warning',
  not_installed: 'neutral',
  unavailable: 'warning',
});

const buildPowertoolsCardDesc = (powertools, powertoolsChecking, t) => {
  const rawStatus = typeof powertools?.status === 'string' ? powertools.status : '';
  const status = Object.hasOwn(POWERTOOLS_STATUS_TONES, rawStatus) ? rawStatus : 'not_installed';
  const tone = POWERTOOLS_STATUS_TONES[status];
  const rawVersion = typeof powertools?.version === 'string' ? powertools.version.trim() : '';
  const versionLabel = rawVersion
    ? (rawVersion.startsWith('v') ? rawVersion : `v${rawVersion}`)
    : '';
  const settingsBadgeTone = status === 'active'
    ? 'success'
    : (status === 'feature_disabled' ? 'info' : null);
  const settingsTitle = status === 'active'
    ? t('powertools.settingsTitleActive')
    : (status === 'feature_disabled' ? t('powertools.settingsTitleAvailable') : t('header.settings'));

  const supportsUiSlots = Boolean(powertools?.supportsUiSlots);
  const uiSlotsTrusted = Boolean(supportsUiSlots && powertools?.uiSlotsTrusted);
  const uiOverviewEnabled = Boolean(uiSlotsTrusted && powertools?.uiOverviewEnabled);
  const uiComposerEnabled = Boolean(uiSlotsTrusted && powertools?.uiComposerEnabled);
  const slotsHintText = uiSlotsTrusted
    ? t('powertools.slotsHintActive', {
      overview: uiOverviewEnabled ? t('powertools.slotsStateOn') : t('powertools.slotsStateOff'),
      composer: uiComposerEnabled ? t('powertools.slotsStateOn') : t('powertools.slotsStateOff'),
    })
    : (supportsUiSlots ? t('powertools.slotsHintReady') : '');

  return {
    status,
    tone,
    versionLabel,
    statusLabel: t(`powertools.status.${status}`),
    hintText: t(`powertools.hint.${status}`),
    slotsHintText,
    supportsUiSlots,
    uiSlotsTrusted,
    uiOverviewEnabled,
    uiComposerEnabled,
    checking: Boolean(powertoolsChecking),
    settingsBadgeTone,
    settingsTitle,
  };
};

const PLUGIN_UPDATE_STATUS_TONES = Object.freeze({
  idle: 'neutral',
  checking: 'info',
  updating: 'info',
  current: 'success',
  available: 'info',
  'no-release': 'neutral',
  'unsupported-release': 'warning',
  'rate-limited': 'warning',
  unconfigured: 'neutral',
  error: 'warning',
});

const formatVersionTag = (raw) => {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed) return '';
  return trimmed.startsWith('v') ? trimmed : `v${trimmed}`;
};

const buildPluginUpdateCardDesc = (pluginUpdate, pluginUpdateChecking, pluginUpdating, t) => {
  const checking = Boolean(pluginUpdateChecking);
  const updating = Boolean(pluginUpdating);
  const rawStatus = typeof pluginUpdate?.status === 'string' ? pluginUpdate.status : '';
  const baseStatus = Object.hasOwn(PLUGIN_UPDATE_STATUS_TONES, rawStatus) ? rawStatus : 'idle';
  const status = updating ? 'updating' : (checking ? 'checking' : baseStatus);
  const tone = PLUGIN_UPDATE_STATUS_TONES[status];
  const currentVer = formatVersionTag(pluginUpdate?.currentVersion);
  const latestVer = formatVersionTag(pluginUpdate?.latestVersion);
  const repoLabel = typeof pluginUpdate?.repo === 'string' && pluginUpdate.repo.trim()
    ? pluginUpdate.repo.trim()
    : 'GitHub';
  const blockedReason = pluginUpdate?.installBlockedReason ?? null;
  const canInstall = Boolean(
    !checking
    && !updating
    && baseStatus === 'available'
    && pluginUpdate?.canInstall
    && latestVer,
  );

  let versionLabel = currentVer;
  if (baseStatus === 'available' && currentVer && latestVer) {
    versionLabel = `${currentVer} → ${latestVer}`;
  } else if (baseStatus === 'available' && latestVer) {
    versionLabel = latestVer;
  }

  let hintText;
  if (status === 'checking') {
    hintText = t('pluginUpdate.hint.checking', { repo: repoLabel });
  } else if (status === 'updating') {
    hintText = t('pluginUpdate.hint.updating');
  } else if (baseStatus === 'available' && blockedReason === 'linked-install') {
    hintText = t('pluginUpdate.hint.linkedInstall');
  } else if (baseStatus === 'available' && blockedReason === 'missing-bundle') {
    hintText = t('pluginUpdate.hint.missingBundle');
  } else if (baseStatus === 'error') {
    hintText = t('pluginUpdate.hint.error', {
      message: String(pluginUpdate?.errorMessage || 'Unknown error'),
    });
  } else {
    hintText = t(`pluginUpdate.hint.${baseStatus}`, { repo: repoLabel });
  }

  return {
    status,
    baseStatus,
    tone,
    versionLabel,
    latestVersion: latestVer,
    statusLabel: t(`pluginUpdate.status.${status}`),
    hintText,
    repoLabel,
    checking,
    updating,
    canInstall,
    hasUpdate: baseStatus === 'available',
    settingsTitle: baseStatus === 'available' && latestVer
      ? t('pluginUpdate.settingsTitleAvailable', { version: latestVer })
      : '',
  };
};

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

const toTimestampSec = (raw) => {
  if (!Number.isFinite(raw) || raw <= 0) return null;
  return raw >= 1e12 ? Math.floor(raw / 1000) : Math.floor(raw);
};

const strategyLabelOf = (strategy, t) => {
  if (strategy === 'rebase') return t('header.strategyRebase');
  if (strategy === 'ff-only') return t('header.strategyFfOnly');
  return t('header.strategyMerge');
};

/**
 * 纯函数：计算双行紧凑顶栏的全部展示状态与禁用语义。
 *
 * @param {{
 *   repositories?: Array<Record<string, any>>,
 *   activeRepo?: Record<string, any> | null,
 *   selectedWorktreePath?: string | null,
 *   changes?: { conflicted?: any[] } | null,
 *   preferences?: Record<string, any>,
 *   powertools?: Record<string, any> | null,
 *   powertoolsChecking?: boolean,
 *   isFetching?: boolean,
 *   isSyncing?: boolean,
 *   pendingOp?: string | null,
 *   locale?: string,
 *   nowMs?: number,
 *   t: (key: string, params?: Record<string, unknown>) => string
 * }} params 当前状态与翻译函数
 * @returns {{
 *   repoMode: 'none' | 'single' | 'multi',
 *   repositories: Array<Record<string, any>>,
 *   activeRepoName: string,
 *   roleBadge: { kind: 'inspecting', label: string } | null,
 *   showReturnToConversation: boolean,
 *   behindChip: { visible: boolean, count: number, label: string, title: string, disabled: boolean } | null,
 *   aheadChip: { visible: boolean, count: number, label: string, title: string, disabled: boolean } | null,
 *   updateButton: { label: string, title: string, disabled: boolean, spinning: boolean, strategy: 'merge' | 'rebase' | 'ff-only', autoStash: boolean },
 *   branchLabel: string,
 *   branchIsDetached: boolean,
 *   lastFetchedLabel: string,
 *   lastFetchedTitle: string,
 *   isFetching: boolean,
 *   showPublish: boolean,
 *   publishDisabled: boolean,
 *   autoFetchIntervalSec: 0 | 60 | 180 | 300 | 600,
 *   locale: 'auto' | 'zh-CN' | 'en',
 *   powertoolsCard: {
 *     status: 'active' | 'feature_disabled' | 'plugin_disabled' | 'unsupported_version' | 'not_installed' | 'unavailable',
 *     tone: 'success' | 'info' | 'warning' | 'neutral',
 *     versionLabel: string,
 *     statusLabel: string,
 *     hintText: string,
 *     checking: boolean,
 *     settingsBadgeTone: 'success' | 'info' | null,
 *     settingsTitle: string
 *   }
 * }} 顶栏渲染描述对象（无副作用）
 */
export const describeHeaderState = ({
  repositories = [],
  activeRepo = null,
  selectedWorktreePath = null,
  changes = null,
  preferences = {},
  powertools = null,
  powertoolsChecking = false,
  pluginUpdate = null,
  pluginUpdateChecking = false,
  pluginUpdating = false,
  isFetching = false,
  isSyncing = false,
  pendingOp = null,
  locale,
  nowMs = Date.now(),
  t,
}) => {
  const repoList = Array.isArray(repositories) ? repositories : [];
  const repoMode = repoList.length === 0 ? 'none' : (repoList.length > 1 ? 'multi' : 'single');

  const strategy = VALID_STRATEGY_SET.has(preferences?.defaultUpdateStrategy)
    ? preferences.defaultUpdateStrategy
    : 'merge';
  const autoStash = preferences?.autoStashOnUpdate !== false;
  const autoFetchIntervalSec = VALID_INTERVAL_SET.has(preferences?.autoFetchIntervalSec)
    ? preferences.autoFetchIntervalSec
    : 180;
  const prefLocale = VALID_LOCALE_SET.has(preferences?.locale) ? preferences.locale : 'auto';
  const effectiveLocale = locale ?? t.locale ?? 'en';
  const powertoolsCard = buildPowertoolsCardDesc(powertools, powertoolsChecking, t);
  const pluginUpdateCard = buildPluginUpdateCardDesc(
    pluginUpdate,
    pluginUpdateChecking,
    pluginUpdating,
    t,
  );

  const busy = Boolean(pendingOp || isSyncing);
  const spinning = Boolean(isSyncing || (pendingOp && SYNC_OPS.has(pendingOp)));

  if (!activeRepo) {
    return {
      repoMode,
      repositories: repoList,
      activeRepoName: '',
      roleBadge: null,
      showReturnToConversation: false,
      behindChip: null,
      aheadChip: null,
      updateButton: {
        label: t('header.update'),
        title: t('header.updateDisabledNoUpstream'),
        disabled: true,
        spinning,
        strategy,
        autoStash,
      },
      branchLabel: '',
      branchIsDetached: false,
      lastFetchedLabel: t('header.lastFetchedNever'),
      lastFetchedTitle: t('header.fetchNowTitle'),
      isFetching: Boolean(isFetching),
      showPublish: false,
      publishDisabled: true,
      autoFetchIntervalSec,
      locale: prefLocale,
      hostDisplay: {
        overview: preferences?.hostOverviewEnabled !== false,
        composer: preferences?.hostComposerEnabled !== false,
        quickActions: preferences?.hostQuickActionsEnabled !== false,
      },
      powertoolsCard,
      pluginUpdateCard,
    };
  }

  const convKey = normalizeComparePath(activeRepo.conversationWorktreePath);
  const viewingKey = normalizeComparePath(selectedWorktreePath || activeRepo.worktreePath);
  const isInspecting = Boolean(convKey && viewingKey && convKey !== viewingKey);
  const roleBadge = isInspecting
    ? { kind: 'inspecting', label: t('header.roleViewing') }
    : null;

  const conflictedCount = Math.max(
    Number(changes?.conflicted?.length ?? 0),
    Number(activeRepo.conflictedCount ?? 0),
  );
  const hasConflict = conflictedCount > 0 || Boolean(activeRepo.inProgressOp);
  const isBare = Boolean(activeRepo.isBare);
  const isDetached = Boolean(activeRepo.isDetached);
  const isUnborn = Boolean(activeRepo.isUnborn);
  const hasUpstream = Boolean(activeRepo.upstream);
  const remotes = Array.isArray(activeRepo.remotes) ? activeRepo.remotes : [];
  const behind = Math.max(0, Number(activeRepo.behind ?? 0) || 0);
  const ahead = Math.max(0, Number(activeRepo.ahead ?? 0) || 0);
  const canRemoteWrite = !isBare && !isDetached && !isUnborn && !hasConflict;

  const behindChip = hasUpstream && behind > 0
    ? {
      visible: true,
      count: behind,
      label: t('header.behindChip', { count: behind }),
      title: t('header.behindChipTitle', { count: behind }),
      disabled: busy || !canRemoteWrite,
    }
    : null;

  const aheadChip = hasUpstream && ahead > 0
    ? {
      visible: true,
      count: ahead,
      label: t('header.aheadChip', { count: ahead }),
      title: t('header.aheadChipTitle', { count: ahead }),
      disabled: busy || !canRemoteWrite,
    }
    : null;

  let updateDisabled = false;
  let updateTitle = `${t('header.update')} · ${strategyLabelOf(strategy, t)}`;
  if (isBare) {
    updateDisabled = true;
    updateTitle = t('header.updateDisabledNoUpstream');
  } else if (hasConflict) {
    updateDisabled = true;
    updateTitle = t('header.updateDisabledConflict');
  } else if (isDetached) {
    updateDisabled = true;
    updateTitle = t('header.updateDisabledDetached');
  } else if (isUnborn) {
    updateDisabled = true;
    updateTitle = t('header.updateDisabledUnborn');
  } else if (!hasUpstream) {
    updateDisabled = true;
    updateTitle = t('header.updateDisabledNoUpstream');
  } else if (busy) {
    updateDisabled = true;
    updateTitle = spinning ? t('header.updating') : t('header.update');
  }

  const branchLabel = isDetached
    ? (activeRepo.headOid ? String(activeRepo.headOid).slice(0, 8) : '')
    : (activeRepo.branch || '');

  const lastFetchedSec = toTimestampSec(activeRepo.lastFetchedAt);
  const relFetched = lastFetchedSec !== null ? formatRelativeTime(lastFetchedSec, effectiveLocale, nowMs) : '';
  const lastFetchedLabel = relFetched || t('header.lastFetchedNever');
  const lastFetchedTitle = isFetching
    ? t('header.fetching')
    : (relFetched
      ? `${t('header.lastFetchedLabel', { time: relFetched })} · ${t('header.fetchNowTitle')}`
      : t('header.fetchNowTitle'));

  const showPublish = !isBare && !isDetached && !isUnborn && !hasUpstream && remotes.length > 0;

  return {
    repoMode,
    repositories: repoList,
    activeRepoName: activeRepo.name || '',
    roleBadge,
    showReturnToConversation: isInspecting,
    behindChip,
    aheadChip,
    updateButton: {
      label: spinning ? t('header.updating') : t('header.update'),
      title: updateTitle,
      disabled: updateDisabled,
      spinning,
      strategy,
      autoStash,
    },
    branchLabel,
    branchIsDetached: isDetached,
    lastFetchedLabel,
    lastFetchedTitle,
    isFetching: Boolean(isFetching),
    showPublish,
    publishDisabled: busy || hasConflict,
    autoFetchIntervalSec,
    locale: prefLocale,
    hostDisplay: {
      overview: preferences?.hostOverviewEnabled !== false,
      composer: preferences?.hostComposerEnabled !== false,
      quickActions: preferences?.hostQuickActionsEnabled !== false,
    },
    powertoolsCard,
    pluginUpdateCard,
  };
};

/**
 * 创建 V2 紧凑双行顶栏视图控制器。
 *
 * @param {{ headerEl: HTMLElement, menuEl?: HTMLElement }} elements 顶栏容器与可选浮动菜单层
 * @param {{
 *   onSelectRepo?: (repoId: string) => void,
 *   onReturnToConversation?: () => void,
 *   onUpdate?: (options: { strategy: string, autoStash: boolean }) => void,
 *   onPush?: () => void,
 *   onPublish?: () => void,
 *   onFetch?: () => void,
 *   onOpenBranches?: () => void,
 *   onChangePreferences?: (patch: Record<string, any>) => void,
 *   onRecheckPowertools?: () => void,
 *   onCheckPluginUpdate?: () => void,
 *   onApplyPluginUpdate?: () => void
 * }} [deps={}] 顶栏交互回调
 * @returns {{ render: (state: Record<string, any>) => void, closeMenus: () => void }} 顶栏控制接口
 */
export const createHeaderView = (elements, deps = {}) => {
  const { headerEl } = elements;
  const doc = headerEl.ownerDocument;
  const win = doc.defaultView;
  const ownMenu = !elements.menuEl;
  const menuEl = elements.menuEl ?? (() => {
    const el = doc.createElement('div');
    el.className = 'gw-popover-menu hidden';
    el.setAttribute('role', 'menu');
    headerEl.after(el);
    return el;
  })();

  let openMenuName = null;
  let latestState = null;
  let latestDesc = null;

  const setExpandedState = () => {
    for (const [menuName, testId] of [
      ['repo', 'header-repo-btn'],
      ['update', 'header-update-menu-btn'],
      ['settings', 'header-settings-btn'],
    ]) {
      const btn = headerEl.querySelector(`[data-testid="${testId}"]`);
      if (btn) btn.setAttribute('aria-expanded', String(openMenuName === menuName));
    }
  };

  const closeMenus = () => {
    if (!openMenuName && menuEl.classList.contains('hidden')) return;
    openMenuName = null;
    menuEl.classList.add('hidden');
    menuEl.replaceChildren();
    setExpandedState();
  };

  const positionMenu = (anchorEl) => {
    const rect = anchorEl.getBoundingClientRect();
    const vpWidth = win?.innerWidth ?? 360;
    const vpHeight = win?.innerHeight ?? 600;
    const width = menuEl.offsetWidth || 210;
    const height = menuEl.offsetHeight || 160;
    const left = Math.max(8, Math.min(rect.right - width, vpWidth - width - 8));
    const top = Math.max(8, Math.min(rect.bottom + 4, vpHeight - height - 8));
    menuEl.style.left = `${left}px`;
    menuEl.style.top = `${top}px`;
  };

  const positionMenuLeft = (anchorEl) => {
    const rect = anchorEl.getBoundingClientRect();
    const vpWidth = win?.innerWidth ?? 360;
    const vpHeight = win?.innerHeight ?? 600;
    const width = menuEl.offsetWidth || 200;
    const height = menuEl.offsetHeight || 140;
    const left = Math.max(8, Math.min(rect.left, vpWidth - width - 8));
    const top = Math.max(8, Math.min(rect.bottom + 4, vpHeight - height - 8));
    menuEl.style.left = `${left}px`;
    menuEl.style.top = `${top}px`;
  };

  const createMenuItem = ({ label, selected = false, role = 'menuitemradio', testid, description = '', onSelect }) => {
    const itemBtn = doc.createElement('button');
    itemBtn.type = 'button';
    itemBtn.className = selected ? 'gw-menu-item is-selected' : 'gw-menu-item';
    itemBtn.setAttribute('role', role);
    itemBtn.setAttribute('aria-checked', String(selected));
    if (testid) itemBtn.dataset.testid = testid;
    if (description) itemBtn.title = description;

    const checkSlot = doc.createElement('span');
    checkSlot.className = 'gw-menu-item-check';
    checkSlot.setAttribute('aria-hidden', 'true');
    if (selected) checkSlot.append(createIcon(doc, 'check'));

    const textSpan = doc.createElement('span');
    textSpan.className = 'gw-menu-item-label';
    textSpan.textContent = label;

    itemBtn.append(checkSlot, textSpan);
    itemBtn.addEventListener('click', () => {
      onSelect();
    });
    return itemBtn;
  };

  const createMenuSectionLabel = (label) => {
    const labelEl = doc.createElement('div');
    labelEl.className = 'gw-menu-section-label';
    labelEl.textContent = label;
    return labelEl;
  };

  const createMenuDivider = () => {
    const divider = doc.createElement('div');
    divider.className = 'gw-menu-divider';
    divider.setAttribute('role', 'separator');
    return divider;
  };

  const lookupHealth = (repoHealthById, repoId) => {
    if (!repoHealthById || !repoId) return null;
    if (repoHealthById instanceof Map) return repoHealthById.get(repoId) ?? null;
    return typeof repoHealthById === 'object' && Object.hasOwn(repoHealthById, repoId)
      ? repoHealthById[repoId] ?? null
      : null;
  };

  const countUniqueActiveChanges = (changes) => {
    const seen = new Set();
    for (const item of changes?.conflicted ?? []) if (item?.path) seen.add(item.path);
    for (const item of changes?.staged ?? []) if (item?.path) seen.add(item.path);
    for (const item of changes?.unstaged ?? []) if (item?.path) seen.add(item.path);
    return seen.size;
  };

  const buildRepoMenuMetaEl = (repo, activeRepo, changes, repoHealthById) => {
    const isActive = Boolean(activeRepo && repo.id === activeRepo.id);
    const health = lookupHealth(repoHealthById, repo.id);
    let conflicted = 0;
    let dirty = 0;
    let behind = 0;
    let ahead = 0;
    if (isActive && !repo.isBare) {
      if (changes && typeof changes === 'object') {
        conflicted = Math.max(0, Number(changes.conflicted?.length ?? 0) || 0);
        dirty = countUniqueActiveChanges(changes);
      }
      if (activeRepo.upstream) {
        behind = Math.max(0, Number(activeRepo.behind ?? 0) || 0);
        ahead = Math.max(0, Number(activeRepo.ahead ?? 0) || 0);
      }
    } else if (health && !repo.isBare) {
      conflicted = Math.max(0, Number(health.conflictedCount ?? 0) || 0);
      dirty = Math.max(0, Number(health.dirtyCount ?? 0) || 0);
      if (health.upstream) {
        behind = Math.max(0, Number(health.behind ?? 0) || 0);
        ahead = Math.max(0, Number(health.ahead ?? 0) || 0);
      }
    }

    const parts = [];
    const appendBadge = (className, text) => {
      const span = doc.createElement('span');
      span.className = className;
      span.textContent = text;
      parts.push(span);
    };
    if (conflicted > 0) appendBadge('gw-repo-mini-badge is-conflict', `!${conflicted}`);
    else if (dirty > 0) appendBadge('gw-repo-mini-badge is-dirty', `●${dirty}`);
    if (behind > 0) appendBadge('gw-repo-mini-badge is-behind', `↓${behind}`);
    if (ahead > 0) appendBadge('gw-repo-mini-badge is-ahead', `↑${ahead}`);

    const branchText = (isActive ? activeRepo?.branch : (repo.branch || health?.branch)) || '';
    if (parts.length === 0 && !branchText) return null;

    const metaEl = doc.createElement('span');
    metaEl.className = 'gw-menu-item-meta';
    metaEl.append(...parts);
    if (branchText) {
      const branchSpan = doc.createElement('span');
      branchSpan.className = 'gw-menu-item-branch';
      branchSpan.textContent = branchText;
      branchSpan.title = branchText;
      metaEl.append(branchSpan);
    }
    return metaEl;
  };

  const openRepoMenu = (anchorEl) => {
    if (!latestState || !latestDesc) return;
    const { activeRepo, changes = null, repoHealthById = null } = latestState;
    const fragment = doc.createDocumentFragment();
    for (const repo of latestDesc.repositories) {
      const selected = repo.id === activeRepo?.id;
      const health = lookupHealth(repoHealthById, repo.id);
      const branchText = (selected ? activeRepo?.branch : (repo.branch || health?.branch)) || '';
      const itemEl = createMenuItem({
        label: repo.name || repo.id,
        selected,
        testid: `header-repo-option-${repo.id}`,
        description: [branchText, repo.worktreePath].filter(Boolean).join(' · '),
        onSelect: () => {
          closeMenus();
          if (!selected) deps.onSelectRepo?.(repo.id);
        },
      });
      const metaEl = buildRepoMenuMetaEl(repo, activeRepo, changes, repoHealthById);
      if (metaEl) itemEl.append(metaEl);
      fragment.append(itemEl);
    }
    menuEl.replaceChildren(fragment);
    menuEl.classList.remove('hidden');
    menuEl.dataset.menu = 'repo';
    positionMenuLeft(anchorEl);
  };

  const openUpdateMenu = (anchorEl) => {
    if (!latestState || !latestDesc) return;
    const { t } = latestState;
    const fragment = doc.createDocumentFragment();
    fragment.append(createMenuSectionLabel(t('header.defaultStrategyLabel')));
    for (const option of UPDATE_STRATEGIES) {
      fragment.append(createMenuItem({
        label: t(option.labelKey),
        selected: latestDesc.updateButton.strategy === option.value,
        testid: `header-strategy-${option.value}`,
        onSelect: () => {
          closeMenus();
          deps.onChangePreferences?.({ defaultUpdateStrategy: option.value });
        },
      }));
    }
    fragment.append(createMenuDivider());
    fragment.append(createMenuItem({
      label: t('header.autoStashToggle'),
      selected: latestDesc.updateButton.autoStash,
      role: 'menuitemcheckbox',
      testid: 'header-autostash-toggle',
      description: t('header.autoStashDesc'),
      onSelect: () => {
        closeMenus();
        deps.onChangePreferences?.({ autoStashOnUpdate: !latestDesc.updateButton.autoStash });
      },
    }));
    menuEl.replaceChildren(fragment);
    menuEl.classList.remove('hidden');
    menuEl.dataset.menu = 'update';
    positionMenu(anchorEl);
  };

  const populateSettingsMenu = () => {
    if (!latestState || !latestDesc) return;
    const { t } = latestState;
    const fragment = doc.createDocumentFragment();

    fragment.append(createMenuSectionLabel(t('header.autoFetchLabel')));
    for (const option of AUTO_FETCH_INTERVALS) {
      fragment.append(createMenuItem({
        label: t(option.labelKey),
        selected: latestDesc.autoFetchIntervalSec === option.value,
        testid: `header-autofetch-${option.value}`,
        onSelect: () => {
          closeMenus();
          deps.onChangePreferences?.({ autoFetchIntervalSec: option.value });
        },
      }));
    }

    fragment.append(createMenuDivider());
    fragment.append(createMenuSectionLabel(t('header.defaultStrategyLabel')));
    for (const option of UPDATE_STRATEGIES) {
      fragment.append(createMenuItem({
        label: t(option.labelKey),
        selected: latestDesc.updateButton.strategy === option.value,
        testid: `header-settings-strategy-${option.value}`,
        onSelect: () => {
          closeMenus();
          deps.onChangePreferences?.({ defaultUpdateStrategy: option.value });
        },
      }));
    }
    fragment.append(createMenuItem({
      label: t('header.autoStashToggle'),
      selected: latestDesc.updateButton.autoStash,
      role: 'menuitemcheckbox',
      testid: 'header-settings-autostash-toggle',
      description: t('header.autoStashDesc'),
      onSelect: () => {
        closeMenus();
        deps.onChangePreferences?.({ autoStashOnUpdate: !latestDesc.updateButton.autoStash });
      },
    }));

    fragment.append(createMenuDivider());
    fragment.append(createMenuSectionLabel(t('header.languageLabel')));
    for (const option of LOCALE_OPTIONS) {
      fragment.append(createMenuItem({
        label: t(option.labelKey),
        selected: latestDesc.locale === option.value,
        testid: `header-locale-${option.value}`,
        onSelect: () => {
          closeMenus();
          deps.onChangePreferences?.({ locale: option.value });
        },
      }));
    }

    fragment.append(createMenuDivider());
    fragment.append(createMenuSectionLabel(t('powertools.sectionLabel')));
    const card = latestDesc.powertoolsCard;
    const cardEl = doc.createElement('div');
    cardEl.className = 'gw-menu-integration-card';
    cardEl.dataset.testid = 'header-powertools-card';
    cardEl.dataset.status = card.status;
    cardEl.setAttribute('role', 'group');
    cardEl.setAttribute('aria-label', t('powertools.sectionLabel'));

    const cardHead = doc.createElement('div');
    cardHead.className = 'gw-menu-integration-head';

    const dotEl = doc.createElement('span');
    dotEl.className = `gw-menu-integration-dot is-${card.tone}`;
    dotEl.setAttribute('aria-hidden', 'true');

    const statusEl = doc.createElement('span');
    statusEl.className = 'gw-menu-integration-status';
    statusEl.textContent = card.statusLabel;

    cardHead.append(dotEl, statusEl);
    if (card.versionLabel) {
      const verEl = doc.createElement('span');
      verEl.className = 'gw-menu-integration-ver';
      verEl.textContent = card.versionLabel;
      cardHead.append(verEl);
    }

    const hintEl = doc.createElement('p');
    hintEl.className = 'gw-menu-integration-hint';
    hintEl.textContent = card.hintText;

    const actionsEl = doc.createElement('div');
    actionsEl.className = 'gw-menu-integration-actions';

    const recheckBtn = doc.createElement('button');
    recheckBtn.type = 'button';
    recheckBtn.className = 'gw-menu-integration-recheck';
    recheckBtn.dataset.testid = 'header-powertools-recheck-btn';
    recheckBtn.title = t('powertools.recheckTitle');
    recheckBtn.disabled = card.checking;
    const recheckLabel = doc.createElement('span');
    recheckLabel.textContent = card.checking ? t('powertools.rechecking') : t('powertools.recheck');
    recheckBtn.append(
      createIcon(doc, 'refresh', card.checking ? 'is-spinning' : ''),
      recheckLabel,
    );
    recheckBtn.addEventListener('click', () => {
      deps.onRecheckPowertools?.();
    });
    actionsEl.append(recheckBtn);

    cardEl.append(cardHead, hintEl);
    if (card.slotsHintText) {
      const slotsHintEl = doc.createElement('p');
      slotsHintEl.className = 'gw-menu-integration-hint';
      slotsHintEl.dataset.testid = 'header-powertools-slots-hint';
      slotsHintEl.textContent = card.slotsHintText;
      cardEl.append(slotsHintEl);
    }
    cardEl.append(actionsEl);
    fragment.append(cardEl);

    fragment.append(createMenuSectionLabel(t('powertools.hostDisplayLabel')));
    const hostDisplay = latestDesc.hostDisplay ?? { overview: true, composer: true, quickActions: true };
    fragment.append(createMenuItem({
      label: t('powertools.hostOverviewToggle'),
      selected: hostDisplay.overview,
      role: 'menuitemcheckbox',
      testid: 'header-host-overview-toggle',
      description: t('powertools.hostOverviewDesc'),
      onSelect: () => {
        closeMenus();
        deps.onChangePreferences?.({ hostOverviewEnabled: !hostDisplay.overview });
      },
    }));
    fragment.append(createMenuItem({
      label: t('powertools.hostComposerToggle'),
      selected: hostDisplay.composer,
      role: 'menuitemcheckbox',
      testid: 'header-host-composer-toggle',
      description: t('powertools.hostComposerDesc'),
      onSelect: () => {
        closeMenus();
        deps.onChangePreferences?.({ hostComposerEnabled: !hostDisplay.composer });
      },
    }));
    fragment.append(createMenuItem({
      label: t('powertools.hostQuickActionsToggle'),
      selected: hostDisplay.quickActions,
      role: 'menuitemcheckbox',
      testid: 'header-host-quick-actions-toggle',
      description: t('powertools.hostQuickActionsDesc'),
      onSelect: () => {
        closeMenus();
        deps.onChangePreferences?.({ hostQuickActionsEnabled: !hostDisplay.quickActions });
      },
    }));

    fragment.append(createMenuDivider());
    fragment.append(createMenuSectionLabel(t('pluginUpdate.sectionLabel')));
    const uCard = latestDesc.pluginUpdateCard;
    const uCardEl = doc.createElement('div');
    uCardEl.className = 'gw-menu-integration-card';
    uCardEl.dataset.testid = 'header-plugin-update-card';
    uCardEl.dataset.status = uCard.status;
    uCardEl.setAttribute('role', 'group');
    uCardEl.setAttribute('aria-label', t('pluginUpdate.sectionLabel'));

    const uHead = doc.createElement('div');
    uHead.className = 'gw-menu-integration-head';

    const uDot = doc.createElement('span');
    uDot.className = `gw-menu-integration-dot is-${uCard.tone}`;
    uDot.setAttribute('aria-hidden', 'true');

    const uStatus = doc.createElement('span');
    uStatus.className = 'gw-menu-integration-status';
    uStatus.textContent = uCard.statusLabel;

    uHead.append(uDot, uStatus);
    if (uCard.versionLabel) {
      const uVer = doc.createElement('span');
      uVer.className = 'gw-menu-integration-ver';
      uVer.textContent = uCard.versionLabel;
      uHead.append(uVer);
    }

    const uHint = doc.createElement('p');
    uHint.className = 'gw-menu-integration-hint';
    uHint.textContent = uCard.hintText;

    const uActions = doc.createElement('div');
    uActions.className = 'gw-menu-integration-actions';

    const checkBtn = doc.createElement('button');
    checkBtn.type = 'button';
    checkBtn.className = 'gw-menu-integration-recheck';
    checkBtn.dataset.testid = 'header-plugin-update-check-btn';
    checkBtn.title = t('pluginUpdate.checkTitle');
    checkBtn.disabled = uCard.checking || uCard.updating;
    const checkLabel = doc.createElement('span');
    checkLabel.textContent = uCard.checking ? t('pluginUpdate.checking') : t('pluginUpdate.check');
    checkBtn.append(
      createIcon(doc, 'refresh', uCard.checking ? 'is-spinning' : ''),
      checkLabel,
    );
    checkBtn.addEventListener('click', () => {
      deps.onCheckPluginUpdate?.();
    });
    uActions.append(checkBtn);

    if (uCard.canInstall || uCard.updating) {
      const applyBtn = doc.createElement('button');
      applyBtn.type = 'button';
      applyBtn.className = 'gw-menu-update-apply-btn';
      applyBtn.dataset.testid = 'header-plugin-update-apply-btn';
      applyBtn.disabled = uCard.updating;
      const applyLabel = doc.createElement('span');
      applyLabel.textContent = uCard.updating
        ? t('pluginUpdate.updating')
        : t('pluginUpdate.apply', { version: uCard.latestVersion });
      applyBtn.append(
        createIcon(doc, uCard.updating ? 'refresh' : 'arrowDown', uCard.updating ? 'is-spinning' : ''),
        applyLabel,
      );
      applyBtn.addEventListener('click', () => {
        closeMenus();
        deps.onApplyPluginUpdate?.();
      });
      uActions.append(applyBtn);
    }

    uCardEl.append(uHead, uHint, uActions);
    fragment.append(uCardEl);

    menuEl.replaceChildren(fragment);
  };

  const openSettingsMenu = (anchorEl) => {
    if (!latestState || !latestDesc) return;
    populateSettingsMenu();
    menuEl.classList.remove('hidden');
    menuEl.dataset.menu = 'settings';
    positionMenu(anchorEl);
  };

  const toggleMenu = (menuName, anchorEl, opener) => {
    if (openMenuName === menuName) {
      closeMenus();
      return;
    }
    openMenuName = menuName;
    opener(anchorEl);
    setExpandedState();
  };

  const render = (state) => {
    latestState = state;
    const { t } = state;
    const desc = describeHeaderState(state);
    latestDesc = desc;

    const topRow = doc.createElement('div');
    topRow.className = 'gw-header-row gw-header-row--top';

    const leftCluster = doc.createElement('div');
    leftCluster.className = 'gw-header-cluster gw-header-cluster--left';

    if (desc.repoMode === 'multi') {
      const repoBtn = doc.createElement('button');
      repoBtn.type = 'button';
      repoBtn.className = 'gw-header-repo-btn';
      repoBtn.dataset.testid = 'header-repo-btn';
      repoBtn.setAttribute('aria-haspopup', 'menu');
      repoBtn.setAttribute('aria-expanded', String(openMenuName === 'repo'));
      repoBtn.setAttribute('aria-label', t('header.repoSwitcherAria'));
      if (desc.activeRepoName) repoBtn.title = desc.activeRepoName;
      const repoNameEl = doc.createElement('span');
      repoNameEl.className = 'gw-header-repo-name';
      repoNameEl.textContent = desc.activeRepoName;
      repoBtn.append(createIcon(doc, 'repo'), repoNameEl, createIcon(doc, 'chevronDown'));
      repoBtn.addEventListener('click', () => toggleMenu('repo', repoBtn, openRepoMenu));
      leftCluster.append(repoBtn);
    } else if (desc.repoMode === 'single') {
      const repoLabel = doc.createElement('span');
      repoLabel.className = 'gw-header-repo-static';
      repoLabel.dataset.testid = 'header-repo-static';
      if (desc.activeRepoName) repoLabel.title = desc.activeRepoName;
      const repoNameEl = doc.createElement('span');
      repoNameEl.className = 'gw-header-repo-name';
      repoNameEl.textContent = desc.activeRepoName;
      repoLabel.append(createIcon(doc, 'repo'), repoNameEl);
      leftCluster.append(repoLabel);
    }

    if (desc.roleBadge) {
      const roleEl = doc.createElement('span');
      roleEl.className = `gw-pill gw-role-badge is-${desc.roleBadge.kind}`;
      roleEl.dataset.testid = 'header-role-badge';
      roleEl.textContent = desc.roleBadge.label;
      leftCluster.append(roleEl);
    }

    if (desc.showReturnToConversation) {
      const returnBtn = doc.createElement('button');
      returnBtn.type = 'button';
      returnBtn.className = 'gw-chip-btn gw-return-chat-btn';
      returnBtn.dataset.testid = 'header-return-conversation-btn';
      returnBtn.title = t('header.returnToConversationTitle');
      const returnLabel = doc.createElement('span');
      returnLabel.textContent = t('header.returnToConversation');
      returnBtn.append(createIcon(doc, 'cornerUpLeft'), returnLabel);
      returnBtn.addEventListener('click', () => deps.onReturnToConversation?.());
      leftCluster.append(returnBtn);
    }

    const rightCluster = doc.createElement('div');
    rightCluster.className = 'gw-header-cluster gw-header-cluster--right';

    if (desc.behindChip?.visible) {
      const behindBtn = doc.createElement('button');
      behindBtn.type = 'button';
      behindBtn.className = 'gw-chip-btn gw-sync-chip is-behind';
      behindBtn.dataset.testid = 'header-behind-chip';
      behindBtn.title = desc.behindChip.title;
      behindBtn.disabled = desc.behindChip.disabled;
      behindBtn.textContent = desc.behindChip.label;
      behindBtn.addEventListener('click', () => {
        deps.onUpdate?.({ strategy: desc.updateButton.strategy, autoStash: desc.updateButton.autoStash });
      });
      rightCluster.append(behindBtn);
    }

    if (desc.aheadChip?.visible) {
      const aheadBtn = doc.createElement('button');
      aheadBtn.type = 'button';
      aheadBtn.className = 'gw-chip-btn gw-sync-chip is-ahead';
      aheadBtn.dataset.testid = 'header-ahead-chip';
      aheadBtn.title = desc.aheadChip.title;
      aheadBtn.disabled = desc.aheadChip.disabled;
      aheadBtn.textContent = desc.aheadChip.label;
      aheadBtn.addEventListener('click', () => deps.onPush?.());
      rightCluster.append(aheadBtn);
    }

    const splitWrap = doc.createElement('div');
    splitWrap.className = 'gw-split-btn';
    splitWrap.dataset.testid = 'header-update-group';

    const updateBtn = doc.createElement('button');
    updateBtn.type = 'button';
    updateBtn.className = 'gw-split-btn-main';
    updateBtn.dataset.testid = 'header-update-btn';
    updateBtn.title = desc.updateButton.title;
    updateBtn.disabled = desc.updateButton.disabled;
    const updateLabel = doc.createElement('span');
    updateLabel.textContent = desc.updateButton.label;
    updateBtn.append(
      createIcon(doc, 'sync', desc.updateButton.spinning ? 'is-spinning' : ''),
      updateLabel,
    );
    updateBtn.addEventListener('click', () => {
      deps.onUpdate?.({ strategy: desc.updateButton.strategy, autoStash: desc.updateButton.autoStash });
    });

    const updateMenuBtn = doc.createElement('button');
    updateMenuBtn.type = 'button';
    updateMenuBtn.className = 'gw-split-btn-caret';
    updateMenuBtn.dataset.testid = 'header-update-menu-btn';
    updateMenuBtn.title = t('header.updateMenuAria');
    updateMenuBtn.setAttribute('aria-label', t('header.updateMenuAria'));
    updateMenuBtn.setAttribute('aria-haspopup', 'menu');
    updateMenuBtn.setAttribute('aria-expanded', String(openMenuName === 'update'));
    updateMenuBtn.append(createIcon(doc, 'chevronDown'));
    updateMenuBtn.addEventListener('click', () => toggleMenu('update', updateMenuBtn, openUpdateMenu));

    splitWrap.append(updateBtn, updateMenuBtn);
    rightCluster.append(splitWrap);
    topRow.append(leftCluster, rightCluster);

    const subRow = doc.createElement('div');
    subRow.className = 'gw-header-row gw-header-row--sub';

    const subLeft = doc.createElement('div');
    subLeft.className = 'gw-header-cluster gw-header-cluster--left';

    const branchBtn = doc.createElement('button');
    branchBtn.type = 'button';
    branchBtn.className = 'gw-header-branch-btn';
    branchBtn.dataset.testid = 'header-branch-btn';
    branchBtn.title = desc.branchLabel
      ? `${desc.branchLabel} · ${t('header.branchSwitcherTitle')}`
      : t('header.branchSwitcherTitle');
    branchBtn.disabled = desc.repoMode === 'none';
    const branchText = doc.createElement('span');
    branchText.className = 'gw-header-branch-name';
    branchText.textContent = desc.branchLabel || '—';
    branchBtn.append(
      createIcon(doc, desc.branchIsDetached ? 'gitCommit' : 'gitBranch'),
      branchText,
      createIcon(doc, 'chevronDown'),
    );
    branchBtn.addEventListener('click', () => {
      if (typeof deps.onOpenBranchPicker === 'function') {
        deps.onOpenBranchPicker(branchBtn);
      } else {
        deps.onOpenBranches?.();
      }
    });
    subLeft.append(branchBtn);

    if (desc.showPublish) {
      const publishBtn = doc.createElement('button');
      publishBtn.type = 'button';
      publishBtn.className = 'gw-chip-btn gw-publish-chip';
      publishBtn.dataset.testid = 'header-publish-btn';
      publishBtn.title = t('primary.publishBranch');
      publishBtn.disabled = desc.publishDisabled;
      const publishLabel = doc.createElement('span');
      publishLabel.textContent = t('header.publishShort');
      publishBtn.append(createIcon(doc, 'cloudUpload'), publishLabel);
      publishBtn.addEventListener('click', () => deps.onPublish?.());
      subLeft.append(publishBtn);
    }

    const subRight = doc.createElement('div');
    subRight.className = 'gw-header-cluster gw-header-cluster--right';

    const fetchBtn = doc.createElement('button');
    fetchBtn.type = 'button';
    fetchBtn.className = 'gw-header-fetch-btn';
    fetchBtn.dataset.testid = 'header-fetch-btn';
    fetchBtn.title = desc.lastFetchedTitle;
    fetchBtn.disabled = desc.repoMode === 'none' || desc.isFetching;
    const fetchLabel = doc.createElement('span');
    fetchLabel.className = 'gw-header-fetch-label';
    fetchLabel.textContent = desc.lastFetchedLabel;
    fetchBtn.append(createIcon(doc, 'refresh', desc.isFetching ? 'is-spinning' : ''), fetchLabel);
    fetchBtn.addEventListener('click', () => deps.onFetch?.());

    const settingsBtn = doc.createElement('button');
    settingsBtn.type = 'button';
    const updateBadgeClass = desc.pluginUpdateCard.hasUpdate ? ' is-update-available' : '';
    const companionClass = !updateBadgeClass && desc.powertoolsCard.settingsBadgeTone === 'success'
      ? ' is-companion-active'
      : (!updateBadgeClass && desc.powertoolsCard.settingsBadgeTone === 'info' ? ' is-companion-available' : '');
    settingsBtn.className = `gw-icon-btn gw-header-settings-btn${updateBadgeClass}${companionClass}`;
    settingsBtn.dataset.testid = 'header-settings-btn';
    settingsBtn.title = desc.pluginUpdateCard.settingsTitle || desc.powertoolsCard.settingsTitle;
    settingsBtn.setAttribute('aria-label', t('header.settingsAria'));
    settingsBtn.setAttribute('aria-haspopup', 'menu');
    settingsBtn.setAttribute('aria-expanded', String(openMenuName === 'settings'));
    settingsBtn.append(createIcon(doc, 'settings'));
    settingsBtn.addEventListener('click', () => toggleMenu('settings', settingsBtn, openSettingsMenu));

    subRight.append(fetchBtn, settingsBtn);
    subRow.append(subLeft, subRight);

    // 仅替换两行内容，保留挂载在 headerEl 上的持久进度条（.gw-progress）不被移除
    for (const oldRow of headerEl.querySelectorAll('.gw-header-row')) {
      oldRow.remove();
    }
    headerEl.prepend(topRow, subRow);
    if (ownMenu && menuEl.parentNode !== headerEl.parentNode) {
      headerEl.after(menuEl);
    }
    if (openMenuName === 'settings' && !menuEl.classList.contains('hidden')) {
      populateSettingsMenu();
      positionMenu(settingsBtn);
    }
  };

  doc.addEventListener('pointerdown', (event) => {
    if (!openMenuName) return;
    const target = event.target;
    if (menuEl.contains(target) || headerEl.contains(target)) return;
    closeMenus();
  });

  doc.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && openMenuName) {
      closeMenus();
    }
  });

  win?.addEventListener('resize', () => {
    closeMenus();
  });

  return { render, closeMenus };
};
