/**
 * V2 分支管理标签页视图组件。
 * 提供本地即时搜索、新建分支入口、可折叠本地/远端分组、`wt:` 占用标识、
 * 以及切换/查看 Worktree、远端检出到本地跟踪分支、合并与安全删除。
 * 严格零 innerHTML，仅允许顶层具名 import/export 以兼容 public-bundle.mjs 经典脚本装配。
 */

import { createIcon } from './icons.js';

const dirBaseName = (rawPath) => {
  if (typeof rawPath !== 'string') return '';
  const cleaned = rawPath.replaceAll('\\', '/').replace(/\/+$/, '');
  const idx = cleaned.lastIndexOf('/');
  return idx >= 0 ? cleaned.slice(idx + 1) : cleaned;
};

/**
 * 纯函数：按名称大小写不敏感地即时过滤本地与远端分支列表。
 *
 * @param {{ local?: Array<Record<string, any>>, remote?: Array<Record<string, any>> } | null | undefined} data 后端 `/api/branches` 响应
 * @param {string | null | undefined} query 搜索关键字
 * @returns {{
 *   local: Array<Record<string, any>>,
 *   remote: Array<Record<string, any>>,
 *   totalLocal: number,
 *   totalRemote: number,
 *   matchedCount: number
 * }} 过滤后的分组与总数统计（无副作用）
 */
export const filterBranches = (data, query) => {
  const local = Array.isArray(data?.local) ? data.local : [];
  const remote = Array.isArray(data?.remote) ? data.remote : [];
  const normalized = typeof query === 'string' ? query.trim().toLowerCase() : '';

  if (!normalized) {
    return {
      local,
      remote,
      totalLocal: local.length,
      totalRemote: remote.length,
      matchedCount: local.length + remote.length,
    };
  }

  const matchedLocal = local.filter((branch) => {
    const name = typeof branch?.name === 'string' ? branch.name.toLowerCase() : '';
    const upstream = typeof branch?.upstream === 'string' ? branch.upstream.toLowerCase() : '';
    return name.includes(normalized) || upstream.includes(normalized);
  });

  const matchedRemote = remote.filter((branch) => {
    const name = typeof branch?.name === 'string' ? branch.name.toLowerCase() : '';
    const shortName = typeof branch?.shortName === 'string' ? branch.shortName.toLowerCase() : '';
    return name.includes(normalized) || shortName.includes(normalized);
  });

  return {
    local: matchedLocal,
    remote: matchedRemote,
    totalLocal: local.length,
    totalRemote: remote.length,
    matchedCount: matchedLocal.length + matchedRemote.length,
  };
};

/**
 * 纯函数：解析检出远端分支时应采用的交互动作，正确保留含斜杠后缀（如 `origin/feature/v1-auth` -> `feature/v1-auth`）。
 *
 * @param {{ name?: string, remote?: string, shortName?: string }} remoteBranch 目标远端分支对象
 * @param {Array<{ name?: string, upstream?: string | null, isCurrent?: boolean, checkedOutWorktreePath?: string | null }>} localBranches 本地分支列表
 * @returns {{ kind: 'create_tracking' | 'switch_existing' | 'view_worktree' | 'prompt_name', localName: string, remoteRef: string, worktreePath?: string }} 检出动作描述（无副作用）
 */
export const resolveRemoteCheckoutAction = (remoteBranch, localBranches = []) => {
  const remoteRef = typeof remoteBranch?.name === 'string' ? remoteBranch.name : '';
  let localName = typeof remoteBranch?.shortName === 'string' ? remoteBranch.shortName : '';
  if (!localName) {
    const remotePrefix = typeof remoteBranch?.remote === 'string' && remoteBranch.remote
      ? `${remoteBranch.remote}/`
      : '';
    if (remotePrefix && remoteRef.startsWith(remotePrefix)) {
      localName = remoteRef.slice(remotePrefix.length);
    } else {
      const slashIdx = remoteRef.indexOf('/');
      localName = slashIdx >= 0 ? remoteRef.slice(slashIdx + 1) : remoteRef;
    }
  }

  const locals = Array.isArray(localBranches) ? localBranches : [];
  const existing = locals.find((item) => item?.name === localName);
  if (!existing) {
    return { kind: 'create_tracking', localName, remoteRef };
  }

  if (existing.upstream === remoteRef) {
    if (existing.checkedOutWorktreePath && !existing.isCurrent) {
      return {
        kind: 'view_worktree',
        localName,
        remoteRef,
        worktreePath: existing.checkedOutWorktreePath,
      };
    }
    return { kind: 'switch_existing', localName, remoteRef };
  }

  return { kind: 'prompt_name', localName, remoteRef };
};

/**
 * 创建 V2「分支」标签页视图控制器。
 *
 * @param {HTMLElement} containerEl 分支标签页根容器
 * @param {{
 *   onCreateBranch?: () => void,
 *   onCheckoutLocal?: (branch: Record<string, any>) => void,
 *   onCheckoutRemote?: (remoteBranch: Record<string, any>, action: ReturnType<typeof resolveRemoteCheckoutAction>) => void,
 *   onViewWorktree?: (worktreePath: string) => void,
 *   onMerge?: (sourceRef: string, options: { isRemote: boolean }) => void,
 *   onDelete?: (branch: Record<string, any>) => void
 * }} [deps={}] 交互回调
 * @returns {{ render: (state: Record<string, any>) => void, focusSearch: () => void }} 视图控制接口
 */
export const createBranchesView = (containerEl, deps = {}) => {
  const doc = containerEl.ownerDocument;

  let searchQuery = '';
  let localCollapsed = false;
  let remoteCollapsed = false;
  let latestState = null;

  // 持久挂载顶部工具栏，避免重渲染打断输入框焦点与 IME
  const toolbarEl = doc.createElement('div');
  toolbarEl.className = 'gw-branches-toolbar';

  const searchFieldEl = doc.createElement('div');
  searchFieldEl.className = 'gw-search-field gw-branches-search-field';

  const searchIconEl = doc.createElement('span');
  searchIconEl.className = 'gw-search-icon';
  searchIconEl.setAttribute('aria-hidden', 'true');
  searchIconEl.append(createIcon(doc, 'search'));

  const searchInputEl = doc.createElement('input');
  searchInputEl.type = 'search';
  searchInputEl.className = 'gw-search-input';
  searchInputEl.dataset.testid = 'branches-search-input';
  searchInputEl.dataset.focusId = 'branches-search-input';

  const clearBtnEl = doc.createElement('button');
  clearBtnEl.type = 'button';
  clearBtnEl.className = 'gw-icon-btn hidden';
  clearBtnEl.dataset.testid = 'branches-search-clear';
  clearBtnEl.append(createIcon(doc, 'x'));

  searchFieldEl.append(searchIconEl, searchInputEl, clearBtnEl);

  const newBranchBtn = doc.createElement('button');
  newBranchBtn.type = 'button';
  newBranchBtn.className = 'gw-branches-new-btn';
  newBranchBtn.dataset.testid = 'branches-new-btn';
  const newBranchLabel = doc.createElement('span');
  newBranchBtn.append(createIcon(doc, 'plus'), newBranchLabel);

  toolbarEl.append(searchFieldEl, newBranchBtn);

  const listWrapEl = doc.createElement('div');
  listWrapEl.className = 'gw-branches-list';
  listWrapEl.dataset.testid = 'branches-list';

  containerEl.replaceChildren(toolbarEl, listWrapEl);

  const createActionBtn = ({ testid, label, title, className = 'gw-branch-action-btn', disabled = false, onClick }) => {
    const btn = doc.createElement('button');
    btn.type = 'button';
    btn.className = className;
    btn.dataset.testid = testid;
    btn.title = title;
    btn.disabled = disabled;
    btn.textContent = label;
    btn.addEventListener('click', (event) => {
      event.stopPropagation();
      onClick();
    });
    return btn;
  };

  const renderLocalRow = (branch, { hasConflict, busy, t }) => {
    const rowEl = doc.createElement('div');
    rowEl.className = 'gw-branch-row';
    if (branch.isCurrent) rowEl.classList.add('is-current');
    rowEl.dataset.testid = 'branch-row-local';
    rowEl.dataset.branchName = branch.name;

    const mainEl = doc.createElement('div');
    mainEl.className = 'gw-branch-main';

    const marker = doc.createElement('span');
    marker.className = 'gw-branch-marker';
    marker.setAttribute('aria-hidden', 'true');
    marker.append(createIcon(doc, branch.isCurrent ? 'check' : 'gitBranch'));

    const nameEl = doc.createElement('span');
    nameEl.className = 'gw-branch-name';
    nameEl.textContent = branch.name;
    nameEl.title = branch.name;

    mainEl.append(marker, nameEl);

    if (branch.isCurrent) {
      const currentBadge = doc.createElement('span');
      currentBadge.className = 'gw-pill is-info';
      currentBadge.textContent = t('branches.currentBadge');
      mainEl.append(currentBadge);
    }

    const occupiedOther = Boolean(branch.checkedOutWorktreePath && !branch.isCurrent);
    if (occupiedOther) {
      const wtBadge = doc.createElement('span');
      wtBadge.className = 'gw-pill is-neutral';
      wtBadge.dataset.testid = 'branch-wt-badge';
      wtBadge.textContent = t('branches.checkedOutBadge', { name: dirBaseName(branch.checkedOutWorktreePath) });
      wtBadge.title = branch.checkedOutWorktreePath;
      mainEl.append(wtBadge);
    }

    const behind = Math.max(0, Number(branch.behind ?? 0) || 0);
    const ahead = Math.max(0, Number(branch.ahead ?? 0) || 0);
    if (branch.upstream && (behind > 0 || ahead > 0)) {
      const countsEl = doc.createElement('span');
      countsEl.className = 'gw-branch-counts';
      const parts = [
        ...(behind > 0 ? [`↓${behind}`] : []),
        ...(ahead > 0 ? [`↑${ahead}`] : []),
      ];
      countsEl.textContent = parts.join(' ');
      mainEl.append(countsEl);
    }

    const actionsEl = doc.createElement('div');
    actionsEl.className = 'gw-branch-actions';

    if (!branch.isCurrent) {
      if (occupiedOther) {
        actionsEl.append(createActionBtn({
          testid: 'branch-view-wt-btn',
          label: t('branches.actionViewWorktree'),
          title: branch.checkedOutWorktreePath,
          onClick: () => deps.onViewWorktree?.(branch.checkedOutWorktreePath),
        }));
      } else {
        actionsEl.append(createActionBtn({
          testid: 'branch-checkout-btn',
          label: t('branches.actionCheckout'),
          title: hasConflict ? t('branches.checkoutDisabledConflict') : t('branches.actionCheckout'),
          disabled: busy || hasConflict,
          onClick: () => deps.onCheckoutLocal?.(branch),
        }));
      }
    }

    actionsEl.append(createActionBtn({
      testid: 'branch-merge-btn',
      label: t('branches.actionMerge'),
      title: branch.isCurrent
        ? t('branches.mergeDisabledCurrent')
        : (hasConflict ? t('branches.mergeDisabledConflict') : t('branches.actionMerge')),
      disabled: busy || hasConflict || Boolean(branch.isCurrent),
      onClick: () => deps.onMerge?.(branch.name, { isRemote: false }),
    }));

    const deleteDisabledReason = branch.isCurrent
      ? t('branches.deleteDisabledCurrent')
      : (occupiedOther ? t('branches.deleteDisabledWorktree') : t('branches.actionDelete'));
    actionsEl.append(createActionBtn({
      testid: 'branch-delete-btn',
      label: t('branches.actionDelete'),
      title: deleteDisabledReason,
      className: 'gw-branch-action-btn is-danger',
      disabled: busy || Boolean(branch.isCurrent) || occupiedOther,
      onClick: () => deps.onDelete?.(branch),
    }));

    rowEl.append(mainEl, actionsEl);
    return rowEl;
  };

  const renderRemoteRow = (remoteBranch, allLocal, { hasConflict, busy, t }) => {
    const rowEl = doc.createElement('div');
    rowEl.className = 'gw-branch-row is-remote';
    rowEl.dataset.testid = 'branch-row-remote';
    rowEl.dataset.branchName = remoteBranch.name;

    const mainEl = doc.createElement('div');
    mainEl.className = 'gw-branch-main';

    const marker = doc.createElement('span');
    marker.className = 'gw-branch-marker';
    marker.setAttribute('aria-hidden', 'true');
    marker.append(createIcon(doc, 'cloud'));

    const nameEl = doc.createElement('span');
    nameEl.className = 'gw-branch-name';
    nameEl.textContent = remoteBranch.name;
    nameEl.title = remoteBranch.name;

    mainEl.append(marker, nameEl);

    const actionsEl = doc.createElement('div');
    actionsEl.className = 'gw-branch-actions';

    const checkoutAction = resolveRemoteCheckoutAction(remoteBranch, allLocal);
    const checkoutLabel = checkoutAction.kind === 'view_worktree'
      ? t('branches.actionViewWorktree')
      : t('branches.actionCheckoutRemote');

    actionsEl.append(createActionBtn({
      testid: 'branch-remote-checkout-btn',
      label: checkoutLabel,
      title: hasConflict && checkoutAction.kind !== 'view_worktree'
        ? t('branches.checkoutDisabledConflict')
        : checkoutLabel,
      disabled: busy || (hasConflict && checkoutAction.kind !== 'view_worktree'),
      onClick: () => {
        if (checkoutAction.kind === 'view_worktree' && checkoutAction.worktreePath) {
          deps.onViewWorktree?.(checkoutAction.worktreePath);
          return;
        }
        deps.onCheckoutRemote?.(remoteBranch, checkoutAction);
      },
    }));

    actionsEl.append(createActionBtn({
      testid: 'branch-remote-merge-btn',
      label: t('branches.actionMerge'),
      title: hasConflict ? t('branches.mergeDisabledConflict') : t('branches.actionMerge'),
      disabled: busy || hasConflict,
      onClick: () => deps.onMerge?.(remoteBranch.name, { isRemote: true }),
    }));

    rowEl.append(mainEl, actionsEl);
    return rowEl;
  };

  const renderGroup = ({ key, title, count, collapsed, onToggle, rows, emptyText }) => {
    const groupEl = doc.createElement('div');
    groupEl.className = 'gw-branch-group';
    groupEl.dataset.testid = `branches-group-${key}`;

    const headerEl = doc.createElement('button');
    headerEl.type = 'button';
    headerEl.className = 'gw-group-header gw-branch-group-header';
    headerEl.dataset.testid = `branches-group-toggle-${key}`;
    headerEl.setAttribute('aria-expanded', String(!collapsed));

    const chevronEl = doc.createElement('span');
    chevronEl.className = 'gw-chevron';
    chevronEl.setAttribute('aria-hidden', 'true');
    chevronEl.append(createIcon(doc, collapsed ? 'chevronRight' : 'chevronDown'));

    const titleEl = doc.createElement('span');
    titleEl.className = 'gw-group-title';
    titleEl.textContent = title;

    const countEl = doc.createElement('span');
    countEl.className = 'gw-count-badge';
    countEl.textContent = String(count);

    headerEl.append(chevronEl, titleEl, countEl);
    headerEl.addEventListener('click', onToggle);
    groupEl.append(headerEl);

    if (!collapsed) {
      const bodyEl = doc.createElement('div');
      bodyEl.className = 'gw-branch-group-body';
      bodyEl.setAttribute('role', 'list');
      if (rows.length === 0) {
        const emptyEl = doc.createElement('div');
        emptyEl.className = 'gw-quiet-empty';
        emptyEl.textContent = emptyText;
        bodyEl.append(emptyEl);
      } else {
        bodyEl.append(...rows);
      }
      groupEl.append(bodyEl);
    }

    return groupEl;
  };

  const renderList = () => {
    if (!latestState) return;
    const {
      activeRepo = null,
      branches = null,
      changes = null,
      loading = false,
      pendingOp = null,
      t,
    } = latestState;

    if (!activeRepo) {
      listWrapEl.replaceChildren();
      return;
    }

    if (loading && !branches) {
      const loadingEl = doc.createElement('div');
      loadingEl.className = 'gw-quiet-empty';
      loadingEl.dataset.testid = 'branches-loading';
      loadingEl.textContent = t('branches.loading');
      listWrapEl.replaceChildren(loadingEl);
      return;
    }

    const filtered = filterBranches(branches, searchQuery);
    const hasQuery = Boolean(searchQuery.trim());
    if (hasQuery && filtered.matchedCount === 0) {
      const noMatchEl = doc.createElement('div');
      noMatchEl.className = 'gw-quiet-empty';
      noMatchEl.dataset.testid = 'branches-no-matches';
      noMatchEl.textContent = t('branches.noMatches', { query: searchQuery.trim() });
      listWrapEl.replaceChildren(noMatchEl);
      return;
    }

    const conflictedCount = Math.max(
      Number(changes?.conflicted?.length ?? 0),
      Number(activeRepo.conflictedCount ?? 0),
    );
    const hasConflict = conflictedCount > 0 || Boolean(activeRepo.inProgressOp);
    const busy = Boolean(pendingOp);
    const allLocal = Array.isArray(branches?.local) ? branches.local : [];

    const localRows = filtered.local.map((branch) => renderLocalRow(branch, { hasConflict, busy, t }));
    const remoteRows = filtered.remote.map((branch) => renderRemoteRow(branch, allLocal, { hasConflict, busy, t }));

    listWrapEl.replaceChildren(
      renderGroup({
        key: 'local',
        title: t('branches.localGroup'),
        count: filtered.local.length,
        collapsed: localCollapsed,
        onToggle: () => {
          localCollapsed = !localCollapsed;
          renderList();
        },
        rows: localRows,
        emptyText: t('branches.emptyLocal'),
      }),
      renderGroup({
        key: 'remote',
        title: t('branches.remoteGroup'),
        count: filtered.remote.length,
        collapsed: remoteCollapsed,
        onToggle: () => {
          remoteCollapsed = !remoteCollapsed;
          renderList();
        },
        rows: remoteRows,
        emptyText: t('branches.emptyRemote'),
      }),
    );
  };

  searchInputEl.addEventListener('input', () => {
    searchQuery = searchInputEl.value;
    clearBtnEl.classList.toggle('hidden', !searchQuery);
    renderList();
  });

  clearBtnEl.addEventListener('click', () => {
    searchQuery = '';
    searchInputEl.value = '';
    clearBtnEl.classList.add('hidden');
    renderList();
    searchInputEl.focus();
  });

  newBranchBtn.addEventListener('click', () => {
    deps.onCreateBranch?.();
  });

  const render = (state) => {
    latestState = state;
    const { activeRepo = null, pendingOp = null, t } = state;

    searchInputEl.placeholder = t('branches.searchPlaceholder');
    searchInputEl.setAttribute('aria-label', t('branches.searchAria'));
    clearBtnEl.title = t('branches.clearSearch');
    clearBtnEl.setAttribute('aria-label', t('branches.clearSearch'));
    newBranchLabel.textContent = t('branches.newBranch');
    newBranchBtn.disabled = !activeRepo || Boolean(activeRepo.isBare) || Boolean(pendingOp);
    clearBtnEl.classList.toggle('hidden', !searchQuery);

    renderList();
  };

  const focusSearch = () => {
    searchInputEl.focus();
    searchInputEl.select?.();
  };

  return { render, focusSearch };
};
