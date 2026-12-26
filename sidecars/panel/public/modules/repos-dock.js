/**
 * V2.2 多仓库常驻折叠态势条（方案 A：免切仓变动/同步态势 + 行内快览 + 仅变动筛选）。
 * 单仓库时自动隐藏 `0px`；多仓库时展示仓库列表，每行支持点击切换下方视图、
 * 点击 `!N / ●N` 徽标免切仓展开行内快览（支持直接 Ignore），
 * 或点击 `[⎇ 分支 ▾]` 按钮免切仓直接切换分支。
 * 严格零 innerHTML，仅允许顶层具名 import/export 以兼容 public-bundle.mjs 经典脚本装配。
 */

import { createIcon } from './icons.js';
import { createFileIcon } from './file-icons.js';

const lookupHealthEntry = (repoHealthById, repoId) => {
  if (!repoHealthById || !repoId) return null;
  if (repoHealthById instanceof Map) {
    return repoHealthById.get(repoId) ?? null;
  }
  if (typeof repoHealthById === 'object' && Object.hasOwn(repoHealthById, repoId)) {
    return repoHealthById[repoId] ?? null;
  }
  return null;
};

const countUniqueChanges = (changes) => {
  const seen = new Set();
  for (const item of changes?.conflicted ?? []) {
    if (item?.path) seen.add(item.path);
  }
  for (const item of changes?.staged ?? []) {
    if (item?.path) seen.add(item.path);
  }
  for (const item of changes?.unstaged ?? []) {
    if (item?.path) seen.add(item.path);
  }
  return seen.size;
};

const resolveStatusTone = ({ conflictedCount, dirtyCount, behindCount, aheadCount }) => {
  if (conflictedCount > 0) return 'conflict';
  if (dirtyCount > 0) return 'dirty';
  if (behindCount > 0 || aheadCount > 0) return 'sync';
  return 'clean';
};

const defaultSplitPath = (doc, filePath, origPath = null) => {
  const safePath = String(filePath ?? '').replace(/\/$/, '');
  const slash = safePath.lastIndexOf('/');
  const wrap = doc.createElement('span');
  wrap.className = 'gw-split-path';
  const nameEl = doc.createElement('span');
  nameEl.className = 'gw-file-name';
  nameEl.textContent = slash >= 0 ? safePath.slice(slash + 1) : safePath;
  wrap.append(nameEl);
  const dir = slash > 0 ? safePath.slice(0, slash) : '';
  const dirText = origPath ? (dir ? `${dir} ← ${origPath}` : `← ${origPath}`) : dir;
  if (dirText) {
    const dirEl = doc.createElement('span');
    dirEl.className = 'gw-file-dir';
    dirEl.textContent = dirText;
    wrap.append(dirEl);
  }
  return wrap;
};

/**
 * 纯函数：计算多仓库常驻折叠态势条的全部展示状态、聚合统计与「仅变动」筛选结果。
 * 当未提供 `repoHealthById` 时，非当前仓库严格保持零计数以维持既有契约兼容。
 *
 * @param {{
 *   repositories?: Array<Record<string, any>>,
 *   activeRepo?: Record<string, any> | null,
 *   selectedRepoId?: string | null,
 *   changes?: { conflicted?: any[], staged?: any[], unstaged?: any[] } | null,
 *   repoHealthById?: Map<string, Record<string, any>> | Record<string, Record<string, any>> | null,
 *   onlyDirty?: boolean,
 *   collapsed?: boolean,
 *   pendingOp?: string | null,
 *   t: (key: string, params?: Record<string, unknown>) => string
 * }} params 仓库列表与交互状态
 * @returns {{
 *   visible: boolean,
 *   collapsed: boolean,
 *   onlyDirty: boolean,
 *   count: number,
 *   titleText: string,
 *   batchDisabled: boolean,
 *   aggregate: {
 *     conflictedReposCount: number,
 *     dirtyReposCount: number,
 *     activeReposCount: number,
 *     totalConflicted: number,
 *     totalDirtyFiles: number,
 *     totalBehind: number,
 *     totalAhead: number
 *   },
 *   rows: Array<Record<string, any>>,
 *   visibleRows: Array<Record<string, any>>
 * }} 多仓库态势条渲染描述（无副作用）
 */
export const describeReposDock = ({
  repositories = [],
  activeRepo = null,
  selectedRepoId = null,
  changes = null,
  repoHealthById = null,
  onlyDirty = false,
  collapsed = false,
  pendingOp = null,
  t,
}) => {
  const repoList = Array.isArray(repositories) ? repositories : [];
  const emptyAggregate = {
    conflictedReposCount: 0,
    dirtyReposCount: 0,
    activeReposCount: 0,
    totalConflicted: 0,
    totalDirtyFiles: 0,
    totalBehind: 0,
    totalAhead: 0,
  };
  if (repoList.length <= 1) {
    return {
      visible: false,
      collapsed: Boolean(collapsed),
      onlyDirty: Boolean(onlyDirty),
      count: repoList.length,
      titleText: '',
      batchDisabled: true,
      committableDirtyReposCount: 0,
      aggregate: emptyAggregate,
      rows: [],
      visibleRows: [],
    };
  }

  const busy = Boolean(pendingOp);
  const currentSelectedId = selectedRepoId ?? activeRepo?.id ?? null;

  const aggregate = { ...emptyAggregate };
  let committableDirtyReposCount = 0;

  const rows = repoList.map((repo) => {
    const isActive = Boolean(activeRepo && repo.id === activeRepo.id);
    const isSelected = Boolean(currentSelectedId && repo.id === currentSelectedId);
    const sourceRepo = isActive ? activeRepo : repo;
    const health = lookupHealthEntry(repoHealthById, repo.id);
    const isBare = Boolean(sourceRepo?.isBare);
    const isDetached = Boolean(sourceRepo?.isDetached);
    const isDetachedForCommit = Boolean(isActive ? sourceRepo?.isDetached : (health?.isDetached ?? sourceRepo?.isDetached));
    const hasInProgressOp = Boolean(isActive ? sourceRepo?.inProgressOp : health?.inProgressOp);

    let branchLabel = '';
    let branchIcon = 'gitBranch';
    if (isBare) {
      branchLabel = t('repo.bareLabel');
      branchIcon = null;
    } else if (isDetached) {
      branchLabel = sourceRepo?.headOid ? String(sourceRepo.headOid).slice(0, 8) : '';
      branchIcon = 'gitCommit';
    } else {
      branchLabel = sourceRepo?.branch || health?.branch || '—';
      branchIcon = 'gitBranch';
    }

    let conflictedCount = 0;
    let dirtyCount = 0;
    let behindCount = 0;
    let aheadCount = 0;
    let previewFiles = [];
    let previewTruncated = false;

    if (!isBare) {
      if (isActive) {
        if (changes && typeof changes === 'object') {
          conflictedCount = Math.max(0, Number(changes.conflicted?.length ?? 0) || 0);
          dirtyCount = countUniqueChanges(changes);
        } else if (health) {
          conflictedCount = Math.max(0, Number(health.conflictedCount ?? 0) || 0);
          dirtyCount = Math.max(0, Number(health.dirtyCount ?? 0) || 0);
        }
        if (sourceRepo?.upstream) {
          behindCount = Math.max(0, Number(sourceRepo.behind ?? 0) || 0);
          aheadCount = Math.max(0, Number(sourceRepo.ahead ?? 0) || 0);
        }
      } else if (health) {
        conflictedCount = Math.max(0, Number(health.conflictedCount ?? 0) || 0);
        dirtyCount = Math.max(0, Number(health.dirtyCount ?? 0) || 0);
        if (health.upstream) {
          behindCount = Math.max(0, Number(health.behind ?? 0) || 0);
          aheadCount = Math.max(0, Number(health.ahead ?? 0) || 0);
        }
        previewFiles = Array.isArray(health.previewFiles) ? health.previewFiles : [];
        previewTruncated = Boolean(health.previewTruncated);
      }
    }

    const hasActivity = conflictedCount > 0 || dirtyCount > 0 || behindCount > 0 || aheadCount > 0;
    const statusTone = resolveStatusTone({ conflictedCount, dirtyCount, behindCount, aheadCount });

    if (conflictedCount > 0) {
      aggregate.conflictedReposCount += 1;
      aggregate.totalConflicted += conflictedCount;
    }
    if (dirtyCount > 0) {
      aggregate.dirtyReposCount += 1;
      aggregate.totalDirtyFiles += dirtyCount;
    }
    if (!isBare && !isDetachedForCommit && !hasInProgressOp && conflictedCount === 0 && dirtyCount > 0) {
      committableDirtyReposCount += 1;
    }
    if (hasActivity) {
      aggregate.activeReposCount += 1;
    }
    aggregate.totalBehind += behindCount;
    aggregate.totalAhead += aheadCount;

    const baseBranchTitle = t('repos.branchSelectTitle', { repo: repo.name || repo.id });
    return {
      id: repo.id,
      name: repo.name || repo.id,
      worktreePath: repo.worktreePath ?? null,
      isBare,
      isSelected,
      isActive,
      branchLabel,
      branchIcon,
      conflictedCount,
      dirtyCount,
      behindCount,
      aheadCount,
      previewFiles,
      previewTruncated,
      hasActivity,
      statusTone,
      canSelectBranch: !isBare && !busy,
      branchSelectTitle: isBare
        ? t('repo.bareLabel')
        : (branchLabel && branchLabel !== '—' ? `${branchLabel} · ${baseBranchTitle}` : baseBranchTitle),
    };
  });

  const normalizedOnlyDirty = Boolean(onlyDirty);
  const visibleRows = normalizedOnlyDirty ? rows.filter((row) => row.hasActivity) : rows;

  return {
    visible: true,
    collapsed: Boolean(collapsed),
    onlyDirty: normalizedOnlyDirty,
    count: repoList.length,
    titleText: t('repos.summary', { count: repoList.length }),
    batchDisabled: busy,
    committableDirtyReposCount,
    aggregate,
    rows,
    visibleRows,
  };
};

/**
 * 创建多仓库常驻折叠态势条控制器。
 *
 * @param {{
 *   sectionEl: HTMLElement,
 *   collapseBtnEl: HTMLButtonElement,
 *   chevronEl: HTMLElement,
 *   titleEl: HTMLElement,
 *   collapsedSummaryEl?: HTMLElement | null,
 *   onlyDirtyBtnEl?: HTMLButtonElement | null,
 *   batchCheckoutBtnEl: HTMLButtonElement,
 *   batchCommitBtnEl?: HTMLButtonElement | null,
 *   batchUpdateBtnEl: HTMLButtonElement,
 *   bodyEl: HTMLElement,
 * }} elements DOM 容器节点
 * @param {{
 *   createSplitPath?: (filePath: string, origPath?: string | null) => HTMLElement,
 *   onSelectRepo?: (repoId: string) => void,
 *   onOpenRepoBranchPicker?: (repo: Record<string, any>, anchorEl: HTMLElement) => void,
 *   onOpenBatchCheckout?: (anchorEl: HTMLElement) => void,
 *   onBatchCommit?: (anchorEl: HTMLElement) => void,
 *   onBatchUpdate?: (anchorEl: HTMLElement) => void,
 *   onToggleCollapse?: (collapsed: boolean) => void,
 *   onToggleOnlyDirty?: (onlyDirty: boolean) => void,
 *   onTogglePeekRepo?: (repoId: string) => void,
 *   onOpenFile?: (file: Record<string, any>, anchorEl: Element) => void,
 *   onRequestIgnore?: (payload: { repo: Record<string, any>, filePath: string, tracked: boolean, source: string, anchorEl?: Element | null, clientX?: number | null, clientY?: number | null }) => void,
 * }} [deps={}] 交互回调
 * @returns {{ render: (state: Record<string, any>) => void }} 视图控制接口
 */
export const createReposDock = (elements, deps = {}) => {
  const {
    sectionEl,
    collapseBtnEl,
    chevronEl,
    titleEl,
    collapsedSummaryEl = null,
    onlyDirtyBtnEl = null,
    batchCheckoutBtnEl,
    batchCommitBtnEl = null,
    batchUpdateBtnEl,
    bodyEl,
  } = elements;
  const doc = sectionEl.ownerDocument;
  let latestCollapsed = false;
  let latestOnlyDirty = false;
  let lastChevronIcon = null;
  let lastCollapsedSummaryKey = null;

  collapseBtnEl.addEventListener('click', () => {
    deps.onToggleCollapse?.(!latestCollapsed);
  });

  if (onlyDirtyBtnEl) {
    onlyDirtyBtnEl.addEventListener('click', (event) => {
      event.stopPropagation();
      deps.onToggleOnlyDirty?.(!latestOnlyDirty);
    });
  }

  batchCheckoutBtnEl.addEventListener('click', (event) => {
    event.stopPropagation();
    deps.onOpenBatchCheckout?.(batchCheckoutBtnEl);
  });

  if (batchCommitBtnEl) {
    batchCommitBtnEl.addEventListener('click', (event) => {
      event.stopPropagation();
      deps.onBatchCommit?.(batchCommitBtnEl);
    });
  }

  batchUpdateBtnEl.addEventListener('click', (event) => {
    event.stopPropagation();
    deps.onBatchUpdate?.(batchUpdateBtnEl);
  });

  const makeSummaryChip = (className, text) => {
    const chip = doc.createElement('span');
    chip.className = className;
    chip.textContent = text;
    return chip;
  };

  const renderCollapsedSummary = (desc, t) => {
    if (!collapsedSummaryEl) return;
    if (!desc.collapsed) {
      if (lastCollapsedSummaryKey !== '') {
        collapsedSummaryEl.classList.add('hidden');
        collapsedSummaryEl.replaceChildren();
        lastCollapsedSummaryKey = '';
      }
      return;
    }

    const { aggregate } = desc;
    const specs = [];
    if (aggregate.totalConflicted > 0) {
      specs.push(['gw-repo-mini-badge is-conflict', `!${aggregate.totalConflicted}`]);
    }
    if (aggregate.dirtyReposCount > 0) {
      specs.push(['gw-repo-mini-badge is-dirty', t('repos.collapsedDirtyRepos', { count: aggregate.dirtyReposCount })]);
    }
    if (aggregate.totalBehind > 0) {
      specs.push(['gw-repo-mini-badge is-behind', `↓${aggregate.totalBehind}`]);
    }
    if (aggregate.totalAhead > 0) {
      specs.push(['gw-repo-mini-badge is-ahead', `↑${aggregate.totalAhead}`]);
    }
    if (specs.length === 0) {
      specs.push(['gw-repo-mini-badge is-clean', t('repos.collapsedClean')]);
    }

    const nextKey = specs.map(([cls, text]) => `${cls}:${text}`).join('|');
    if (nextKey === lastCollapsedSummaryKey) {
      return;
    }
    lastCollapsedSummaryKey = nextKey;
    collapsedSummaryEl.replaceChildren(...specs.map(([cls, text]) => makeSummaryChip(cls, text)));
    collapsedSummaryEl.classList.remove('hidden');
  };

  const renderPeekDrawer = (row, rawRepo, pendingOp, t) => {
    const wrap = doc.createElement('div');
    wrap.className = 'gw-repo-peek';
    wrap.dataset.testid = 'repo-dock-peek';
    wrap.dataset.repoId = row.id;

    const head = doc.createElement('div');
    head.className = 'gw-repo-peek-header';

    const title = doc.createElement('span');
    title.className = 'gw-repo-peek-title';
    title.textContent = t('repos.peekHeader');

    const headActions = doc.createElement('div');
    headActions.className = 'gw-repo-peek-actions';

    const switchBtn = doc.createElement('button');
    switchBtn.type = 'button';
    switchBtn.className = 'gw-repo-peek-link';
    switchBtn.dataset.testid = 'repo-peek-switch-btn';
    switchBtn.textContent = t('repos.peekSwitchRepo');
    switchBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      deps.onSelectRepo?.(row.id);
    });

    const closeBtn = doc.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'gw-icon-btn';
    closeBtn.dataset.testid = 'repo-peek-close-btn';
    closeBtn.title = t('repos.peekClose');
    closeBtn.setAttribute('aria-label', t('repos.peekClose'));
    closeBtn.append(createIcon(doc, 'close'));
    closeBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      deps.onTogglePeekRepo?.(row.id);
    });

    headActions.append(switchBtn, closeBtn);
    head.append(title, headActions);
    wrap.append(head);

    if (row.previewFiles.length === 0) {
      const emptyEl = doc.createElement('div');
      emptyEl.className = 'gw-repo-peek-empty';
      emptyEl.textContent = t('repos.peekEmpty');
      wrap.append(emptyEl);
      return wrap;
    }

    const listEl = doc.createElement('div');
    listEl.className = 'gw-repo-peek-list';
    for (const file of row.previewFiles) {
      const fileRow = doc.createElement('div');
      fileRow.className = 'gw-repo-peek-file';
      fileRow.tabIndex = 0;
      fileRow.dataset.testid = 'repo-peek-file';
      fileRow.dataset.repoId = row.id;
      fileRow.dataset.filePath = file.path;
      fileRow.title = file.origPath ? `${file.origPath} → ${file.path}` : file.path;

      const splitEl = typeof deps.createSplitPath === 'function'
        ? deps.createSplitPath(file.path, file.origPath)
        : defaultSplitPath(doc, file.path, file.origPath);

      const statusBadge = doc.createElement('span');
      const statusClass = file.group === 'conflicted'
        ? 'is-conflicted'
        : (file.untracked ? 'is-untracked' : (file.status === 'A' ? 'is-added' : (file.status === 'D' ? 'is-deleted' : 'is-modified')));
      statusBadge.className = `gw-status-badge ${statusClass}`;
      statusBadge.textContent = file.status || (file.untracked ? 'U' : 'M');

      const openIgnore = (anchorEl, clientX = null, clientY = null) => {
        if (pendingOp || file.group === 'conflicted') return;
        deps.onRequestIgnore?.({
          repo: rawRepo,
          filePath: file.path,
          tracked: !file.untracked,
          source: 'peek',
          anchorEl,
          clientX,
          clientY,
        });
      };

      fileRow.append(createFileIcon(doc, file.path), splitEl);

      if (file.group !== 'conflicted' && typeof deps.onRequestIgnore === 'function') {
        const ignoreBtn = doc.createElement('button');
        ignoreBtn.type = 'button';
        ignoreBtn.className = 'gw-icon-btn gw-repo-peek-ignore-btn';
        ignoreBtn.dataset.testid = 'repo-peek-ignore-btn';
        ignoreBtn.dataset.repoId = row.id;
        ignoreBtn.dataset.filePath = file.path;
        ignoreBtn.title = t('ignore.actionTitle');
        ignoreBtn.setAttribute('aria-label', t('ignore.actionTitle'));
        ignoreBtn.disabled = Boolean(pendingOp);
        ignoreBtn.append(createIcon(doc, 'ban'));
        ignoreBtn.addEventListener('click', (event) => {
          event.stopPropagation();
          openIgnore(ignoreBtn);
        });
        fileRow.append(ignoreBtn);
      }

      fileRow.append(statusBadge);

      fileRow.addEventListener('click', (event) => {
        event.stopPropagation();
        deps.onOpenFile?.(file, fileRow);
      });
      fileRow.addEventListener('keydown', (event) => {
        if (event.target !== fileRow) return;
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          deps.onOpenFile?.(file, fileRow);
        }
      });
      fileRow.addEventListener('contextmenu', (event) => {
        if (file.group === 'conflicted' || typeof deps.onRequestIgnore !== 'function') return;
        event.preventDefault();
        event.stopPropagation();
        openIgnore(fileRow, event.clientX, event.clientY);
      });

      listEl.append(fileRow);
    }
    wrap.append(listEl);

    if (row.previewTruncated) {
      const moreBtn = doc.createElement('button');
      moreBtn.type = 'button';
      moreBtn.className = 'gw-repo-peek-more';
      moreBtn.textContent = t('repos.peekMoreHint', { shown: row.previewFiles.length, total: row.dirtyCount });
      moreBtn.addEventListener('click', (event) => {
        event.stopPropagation();
        deps.onSelectRepo?.(row.id);
      });
      wrap.append(moreBtn);
    }

    return wrap;
  };

  const render = (state) => {
    const {
      repositories = [],
      activeRepo = null,
      selectedRepoId = null,
      changes = null,
      repoHealthById = null,
      onlyDirty = false,
      peekRepoId = null,
      collapsed = false,
      activePickerRepoId = null,
      pendingOp = null,
      t,
    } = state;
    latestCollapsed = Boolean(collapsed);
    latestOnlyDirty = Boolean(onlyDirty);

    const desc = describeReposDock({
      repositories,
      activeRepo,
      selectedRepoId,
      changes,
      repoHealthById,
      onlyDirty,
      collapsed,
      pendingOp,
      t,
    });

    if (!desc.visible) {
      sectionEl.classList.add('hidden');
      bodyEl.replaceChildren();
      return;
    }

    sectionEl.classList.remove('hidden');
    sectionEl.classList.toggle('is-collapsed', desc.collapsed);
    const nextChevronIcon = desc.collapsed ? 'chevronRight' : 'chevronDown';
    if (nextChevronIcon !== lastChevronIcon) {
      lastChevronIcon = nextChevronIcon;
      chevronEl.replaceChildren(createIcon(doc, nextChevronIcon));
    }
    titleEl.textContent = desc.titleText;
    collapseBtnEl.setAttribute('aria-expanded', String(!desc.collapsed));
    collapseBtnEl.title = desc.collapsed ? t('repos.expand') : t('repos.collapse');

    renderCollapsedSummary(desc, t);

    if (onlyDirtyBtnEl) {
      onlyDirtyBtnEl.classList.toggle('hidden', desc.collapsed);
      onlyDirtyBtnEl.classList.toggle('is-active', desc.onlyDirty);
      onlyDirtyBtnEl.setAttribute('aria-pressed', String(desc.onlyDirty));
      onlyDirtyBtnEl.title = t('repos.onlyDirtyTitle');
      const filterLabel = doc.createElement('span');
      filterLabel.textContent = t('repos.onlyDirty');
      onlyDirtyBtnEl.replaceChildren(createIcon(doc, 'filter'), filterLabel);
    }

    const checkoutLabel = doc.createElement('span');
    checkoutLabel.textContent = t('repos.batchCheckout');
    batchCheckoutBtnEl.replaceChildren(checkoutLabel, createIcon(doc, 'chevronDown'));
    batchCheckoutBtnEl.title = t('repos.batchCheckoutTitle');
    batchCheckoutBtnEl.disabled = desc.batchDisabled;

    if (batchCommitBtnEl) {
      const dirtyCount = desc.committableDirtyReposCount;
      const commitLabel = doc.createElement('span');
      commitLabel.textContent = dirtyCount > 0
        ? t('repos.batchCommitWithCount', { count: dirtyCount })
        : t('repos.batchCommit');
      batchCommitBtnEl.replaceChildren(createIcon(doc, 'gitCommit'), commitLabel);
      batchCommitBtnEl.classList.toggle('is-accent', dirtyCount > 0);
      batchCommitBtnEl.title = t('repos.batchCommitTitle');
      batchCommitBtnEl.disabled = desc.batchDisabled;
    }

    const updateLabel = doc.createElement('span');
    updateLabel.textContent = t('repos.batchUpdate');
    batchUpdateBtnEl.replaceChildren(createIcon(doc, 'sync', pendingOp === 'batch-update' ? 'is-spinning' : ''), updateLabel);
    batchUpdateBtnEl.title = t('repos.batchUpdateTitle');
    batchUpdateBtnEl.disabled = desc.batchDisabled;

    if (desc.collapsed) {
      bodyEl.classList.add('hidden');
      bodyEl.replaceChildren();
      return;
    }

    bodyEl.classList.remove('hidden');
    if (desc.onlyDirty && desc.visibleRows.length === 0) {
      const emptyWrap = doc.createElement('div');
      emptyWrap.className = 'gw-repos-empty';
      emptyWrap.dataset.testid = 'repos-only-dirty-empty';
      const emptyText = doc.createElement('span');
      emptyText.textContent = t('repos.onlyDirtyEmpty');
      const showAllBtn = doc.createElement('button');
      showAllBtn.type = 'button';
      showAllBtn.className = 'gw-repo-peek-link';
      showAllBtn.dataset.testid = 'repos-show-all-btn';
      showAllBtn.textContent = t('repos.showAll');
      showAllBtn.addEventListener('click', () => {
        deps.onToggleOnlyDirty?.(false);
      });
      emptyWrap.append(emptyText, showAllBtn);
      bodyEl.replaceChildren(emptyWrap);
      return;
    }

    const repoMap = new Map(
      (Array.isArray(repositories) ? repositories : []).map((repo) => [repo.id, repo]),
    );
    const fragment = doc.createDocumentFragment();

    for (const row of desc.visibleRows) {
      const rawRepo = repoMap.get(row.id) ?? row;
      const rowEl = doc.createElement('div');
      rowEl.className = row.isSelected ? 'gw-repo-dock-row is-selected' : 'gw-repo-dock-row';
      rowEl.setAttribute('role', 'option');
      rowEl.setAttribute('aria-selected', String(row.isSelected));
      rowEl.tabIndex = 0;
      rowEl.dataset.testid = 'repos-dock-row';
      rowEl.dataset.repoId = row.id;

      const dotClasses = ['gw-repo-dock-dot', `is-${row.statusTone}`];
      if (row.isSelected) dotClasses.push('is-selected');
      const dotEl = doc.createElement('span');
      dotEl.className = dotClasses.join(' ');
      dotEl.setAttribute('aria-hidden', 'true');

      const mainEl = doc.createElement('div');
      mainEl.className = 'gw-repo-dock-main';

      const nameEl = doc.createElement('span');
      nameEl.className = 'gw-repo-dock-name';
      nameEl.textContent = row.name;
      nameEl.title = row.worktreePath ? `${row.name}\n${row.worktreePath}` : row.name;

      mainEl.append(dotEl, nameEl);

      if (row.conflictedCount > 0 || row.dirtyCount > 0 || row.behindCount > 0 || row.aheadCount > 0) {
        const badgesWrap = doc.createElement('span');
        badgesWrap.className = 'gw-repo-dock-badges';

        if (row.conflictedCount > 0 || row.dirtyCount > 0) {
          const isConflict = row.conflictedCount > 0;
          const isPeekOpen = Boolean(peekRepoId && peekRepoId === row.id && !row.isActive);
          const dirtyBtn = doc.createElement('button');
          dirtyBtn.type = 'button';
          const classes = ['gw-repo-dock-dirty-btn', isConflict ? 'is-conflict' : 'is-dirty'];
          if (isPeekOpen) classes.push('is-open');
          dirtyBtn.className = classes.join(' ');
          dirtyBtn.dataset.testid = 'repo-dock-peek-btn';
          dirtyBtn.dataset.repoId = row.id;
          dirtyBtn.textContent = isConflict ? `!${row.conflictedCount}` : `●${row.dirtyCount}`;
          dirtyBtn.title = t('repos.peekBadgeTitle', { repo: row.name });
          dirtyBtn.setAttribute('aria-label', t('repos.peekBadgeTitle', { repo: row.name }));
          dirtyBtn.setAttribute('aria-expanded', String(isPeekOpen));
          dirtyBtn.addEventListener('click', (event) => {
            event.stopPropagation();
            deps.onTogglePeekRepo?.(row.id);
          });
          badgesWrap.append(dirtyBtn);
        }

        if (row.behindCount > 0 || row.aheadCount > 0) {
          const syncWrap = doc.createElement('span');
          syncWrap.className = 'gw-repo-dock-sync';
          if (row.behindCount > 0) {
            const behindEl = doc.createElement('span');
            behindEl.className = 'gw-repo-dock-behind';
            behindEl.dataset.testid = 'repo-dock-behind';
            behindEl.textContent = `↓${row.behindCount}`;
            syncWrap.append(behindEl);
          }
          if (row.aheadCount > 0) {
            const aheadEl = doc.createElement('span');
            aheadEl.className = 'gw-repo-dock-ahead';
            aheadEl.dataset.testid = 'repo-dock-ahead';
            aheadEl.textContent = `↑${row.aheadCount}`;
            syncWrap.append(aheadEl);
          }
          badgesWrap.append(syncWrap);
        }

        mainEl.append(badgesWrap);
      }

      rowEl.append(mainEl);

      const branchBtn = doc.createElement('button');
      branchBtn.type = 'button';
      const isPickerActive = Boolean(activePickerRepoId && activePickerRepoId === row.id);
      branchBtn.className = isPickerActive
        ? 'gw-repo-branch-select is-open'
        : 'gw-repo-branch-select';
      branchBtn.dataset.testid = 'repo-branch-select-btn';
      branchBtn.dataset.repoId = row.id;
      branchBtn.title = row.branchSelectTitle;
      branchBtn.setAttribute('aria-label', row.branchSelectTitle);
      branchBtn.setAttribute('aria-haspopup', 'listbox');
      branchBtn.setAttribute('aria-expanded', String(isPickerActive));
      branchBtn.disabled = !row.canSelectBranch;

      if (row.branchIcon) {
        branchBtn.append(createIcon(doc, row.branchIcon));
      }
      const branchLabelEl = doc.createElement('span');
      branchLabelEl.className = 'gw-repo-branch-select-label';
      branchLabelEl.textContent = row.branchLabel;
      if (row.branchLabel && row.branchLabel !== '—') {
        branchLabelEl.title = row.branchLabel;
      }
      branchBtn.append(branchLabelEl);
      if (!row.isBare) {
        branchBtn.append(createIcon(doc, 'chevronDown'));
      }

      branchBtn.addEventListener('click', (event) => {
        event.stopPropagation();
        if (!row.canSelectBranch) return;
        deps.onOpenRepoBranchPicker?.(rawRepo, branchBtn);
      });

      rowEl.append(branchBtn);

      rowEl.addEventListener('click', () => {
        deps.onSelectRepo?.(row.id);
      });
      rowEl.addEventListener('keydown', (event) => {
        if (event.target !== rowEl) return;
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          deps.onSelectRepo?.(row.id);
        }
      });

      fragment.append(rowEl);

      if (peekRepoId && peekRepoId === row.id && !row.isActive && (row.dirtyCount > 0 || row.conflictedCount > 0)) {
        fragment.append(renderPeekDrawer(row, rawRepo, pendingOp, t));
      }
    }

    bodyEl.replaceChildren(fragment);
  };

  return { render };
};
