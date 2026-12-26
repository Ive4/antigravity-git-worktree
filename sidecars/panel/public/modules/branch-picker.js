/**
 * V2.1 可搜索浮动分支选择器弹出层组件。
 * 支持两种模式：
 * 1) 单仓库模式：供仓库常驻条行内 `[⎇ 分支 ▾]` 与顶栏分支胶囊按需加载并切换本地/远端分支。
 * 2) 批量同步模式：汇总多仓库的同名本地/远端分支，供「同步切分支」一键切换所有匹配仓库。
 * 严格零 innerHTML，仅允许顶层具名 import/export 以兼容 public-bundle.mjs 经典脚本装配。
 */

import { createIcon } from './icons.js';
import { filterBranches, resolveRemoteCheckoutAction } from './branches-view.js';

const dirBaseName = (rawPath) => {
  if (typeof rawPath !== 'string') return '';
  const cleaned = rawPath.replaceAll('\\', '/').replace(/\/+$/, '');
  const idx = cleaned.lastIndexOf('/');
  return idx >= 0 ? cleaned.slice(idx + 1) : cleaned;
};

/**
 * 纯函数：复用 `filterBranches` 计算单仓库分支弹出层的过滤结果。
 *
 * @param {{ local?: Array<Record<string, any>>, remote?: Array<Record<string, any>> } | null | undefined} branchesData 后端 `/api/branches` 响应
 * @param {string | null | undefined} query 搜索关键字
 * @returns {{ local: Array<Record<string, any>>, remote: Array<Record<string, any>>, totalLocal: number, totalRemote: number, matchedCount: number, hasQuery: boolean }} 过滤结果（无副作用）
 */
export const describeBranchPickerItems = (branchesData, query) => {
  const filtered = filterBranches(branchesData, query);
  return {
    ...filtered,
    hasQuery: Boolean(typeof query === 'string' && query.trim().length > 0),
  };
};

/**
 * 纯函数：汇总跨多仓库可用于「同步切分支」的候选分支名与命中仓库数量。
 * 每个仓库内同一分支名（本地或远端 shortName）仅计数一次，按命中仓库数降序、名称字典序升序排列。
 *
 * @param {Array<{ repoId?: string, repoName?: string, branches?: { local?: Array<{ name?: string }>, remote?: Array<{ shortName?: string, name?: string }> } | null }>} repoBranchesList 各仓库分支查询结果
 * @returns {Array<{ name: string, hitCount: number, totalRepos: number }>} 排序后的跨仓分支候选项（无副作用）
 */
export const aggregateBatchBranchOptions = (repoBranchesList) => {
  const list = Array.isArray(repoBranchesList) ? repoBranchesList : [];
  const totalRepos = list.length;
  const hitCountByName = new Map();

  for (const entry of list) {
    const branches = entry?.branches;
    if (!branches) continue;
    const namesInRepo = new Set();
    if (Array.isArray(branches.local)) {
      for (const localBranch of branches.local) {
        if (typeof localBranch?.name === 'string' && localBranch.name.trim()) {
          namesInRepo.add(localBranch.name.trim());
        }
      }
    }
    if (Array.isArray(branches.remote)) {
      for (const remoteBranch of branches.remote) {
        const shortName = typeof remoteBranch?.shortName === 'string' && remoteBranch.shortName.trim()
          ? remoteBranch.shortName.trim()
          : '';
        if (shortName) {
          namesInRepo.add(shortName);
        }
      }
    }
    for (const branchName of namesInRepo) {
      hitCountByName.set(branchName, (hitCountByName.get(branchName) ?? 0) + 1);
    }
  }

  return [...hitCountByName.entries()]
    .map(([name, hitCount]) => ({ name, hitCount, totalRepos }))
    .sort((a, b) => {
      if (b.hitCount !== a.hitCount) return b.hitCount - a.hitCount;
      return a.name.localeCompare(b.name);
    });
};

/**
 * 创建可复用的固定定位可搜索分支选择器控制器。
 *
 * @param {HTMLElement} popoverEl 顶层浮层挂载容器（置于 `container-type` 外以保证 `position: fixed` 精确）
 * @param {{ onClose?: () => void }} [deps={}] 可选关闭回调
 * @returns {{
 *   openForRepo: (ctx: Record<string, any>) => void,
 *   updateRepoData: (patch: Record<string, any>) => void,
 *   openForBatchSync: (ctx: Record<string, any>) => void,
 *   updateBatchData: (patch: Record<string, any>) => void,
 *   close: () => void,
 *   isOpen: () => boolean,
 *   getContext: () => Record<string, any> | null
 * }} 分支选择器控制接口
 */
export const createBranchPickerPopover = (popoverEl, deps = {}) => {
  const doc = popoverEl.ownerDocument;
  const win = doc.defaultView ?? window;

  let activeContext = null;
  let searchQuery = '';

  // 持久挂载搜索栏以防止异步数据返回重渲染列表时丢失输入框焦点或打断 IME
  const searchWrapEl = doc.createElement('div');
  searchWrapEl.className = 'gw-branch-picker-search-wrap';

  const searchFieldEl = doc.createElement('div');
  searchFieldEl.className = 'gw-search-field gw-branch-picker-search-field';

  const searchIconEl = doc.createElement('span');
  searchIconEl.className = 'gw-search-icon';
  searchIconEl.setAttribute('aria-hidden', 'true');
  searchIconEl.append(createIcon(doc, 'search'));

  const searchInputEl = doc.createElement('input');
  searchInputEl.type = 'search';
  searchInputEl.className = 'gw-search-input';
  searchInputEl.dataset.testid = 'branch-picker-search';
  searchInputEl.autocomplete = 'off';
  searchInputEl.spellcheck = false;

  const clearBtnEl = doc.createElement('button');
  clearBtnEl.type = 'button';
  clearBtnEl.className = 'gw-icon-btn hidden';
  clearBtnEl.dataset.testid = 'branch-picker-search-clear';
  clearBtnEl.append(createIcon(doc, 'x'));

  searchFieldEl.append(searchIconEl, searchInputEl, clearBtnEl);
  searchWrapEl.append(searchFieldEl);

  const listWrapEl = doc.createElement('div');
  listWrapEl.className = 'gw-branch-picker-list';
  listWrapEl.setAttribute('role', 'listbox');

  popoverEl.replaceChildren(searchWrapEl, listWrapEl);

  const positionAtAnchor = (anchorEl) => {
    if (!anchorEl || typeof anchorEl.getBoundingClientRect !== 'function') return;
    const rect = anchorEl.getBoundingClientRect();
    const vpWidth = win.innerWidth || 360;
    const vpHeight = win.innerHeight || 600;
    const measuredWidth = Math.min(320, Math.max(180, vpWidth - 16));
    popoverEl.style.width = `${measuredWidth}px`;
    const popHeight = Math.min(popoverEl.offsetHeight || 280, Math.max(140, vpHeight - 16));
    const left = Math.max(8, Math.min(rect.right - measuredWidth, vpWidth - measuredWidth - 8));
    let top = rect.bottom + 4;
    if (top + popHeight > vpHeight - 8 && rect.top - 4 - popHeight >= 8) {
      top = rect.top - 4 - popHeight;
    } else {
      top = Math.max(8, Math.min(top, vpHeight - popHeight - 8));
    }
    popoverEl.style.left = `${left}px`;
    popoverEl.style.top = `${top}px`;
  };

  const close = () => {
    if (!activeContext && popoverEl.classList.contains('hidden')) return;
    activeContext = null;
    searchQuery = '';
    searchInputEl.value = '';
    clearBtnEl.classList.add('hidden');
    popoverEl.classList.add('hidden');
    popoverEl.removeAttribute('data-picker-mode');
    listWrapEl.replaceChildren();
    deps.onClose?.();
  };

  const renderRepoList = (ctx) => {
    const {
      repo,
      branchesData = null,
      loading = false,
      error = '',
      hasConflict = false,
      busy = false,
      t,
    } = ctx;

    searchInputEl.placeholder = t('branchPicker.searchPlaceholder', { repo: repo?.name || '' });
    searchInputEl.setAttribute('aria-label', searchInputEl.placeholder);
    clearBtnEl.classList.toggle('hidden', !searchQuery);

    if (error) {
      const errEl = doc.createElement('div');
      errEl.className = 'gw-branch-picker-empty is-error';
      errEl.textContent = error;
      listWrapEl.replaceChildren(errEl);
      return;
    }

    if (loading && !branchesData) {
      const loadingEl = doc.createElement('div');
      loadingEl.className = 'gw-branch-picker-empty';
      loadingEl.dataset.testid = 'branch-picker-loading';
      loadingEl.textContent = t('branchPicker.loading');
      listWrapEl.replaceChildren(loadingEl);
      return;
    }

    const filtered = describeBranchPickerItems(branchesData, searchQuery);
    if (filtered.totalLocal === 0 && filtered.totalRemote === 0) {
      const emptyEl = doc.createElement('div');
      emptyEl.className = 'gw-branch-picker-empty';
      emptyEl.textContent = t('branchPicker.empty');
      listWrapEl.replaceChildren(emptyEl);
      return;
    }

    if (filtered.hasQuery && filtered.matchedCount === 0) {
      const noMatchEl = doc.createElement('div');
      noMatchEl.className = 'gw-branch-picker-empty';
      noMatchEl.textContent = t('branchPicker.noMatches', { query: searchQuery.trim() });
      listWrapEl.replaceChildren(noMatchEl);
      return;
    }

    const fragment = doc.createDocumentFragment();
    const allLocal = Array.isArray(branchesData?.local) ? branchesData.local : [];

    if (filtered.local.length > 0) {
      const localHeader = doc.createElement('div');
      localHeader.className = 'gw-menu-section-label';
      localHeader.textContent = `${t('branches.localGroup')} (${filtered.local.length})`;
      fragment.append(localHeader);

      for (const branch of filtered.local) {
        const isCurrent = Boolean(branch.isCurrent);
        const occupiedPath = !isCurrent && branch.checkedOutWorktreePath ? branch.checkedOutWorktreePath : null;

        const btn = doc.createElement('button');
        btn.type = 'button';
        btn.className = isCurrent ? 'gw-branch-picker-item is-current' : 'gw-branch-picker-item';
        btn.setAttribute('role', 'option');
        btn.setAttribute('aria-selected', String(isCurrent));
        btn.dataset.testid = 'branch-picker-local-item';
        btn.dataset.branchName = branch.name;
        btn.disabled = busy || (!occupiedPath && !isCurrent && hasConflict);

        if (occupiedPath) {
          btn.title = `${branch.name} · ${t('branches.actionViewWorktree')}`;
        } else if (hasConflict && !isCurrent) {
          btn.title = `${branch.name} · ${t('branches.checkoutDisabledConflict')}`;
        } else {
          btn.title = branch.name;
        }

        const icoEl = doc.createElement('span');
        icoEl.className = 'gw-branch-picker-icon';
        icoEl.setAttribute('aria-hidden', 'true');
        icoEl.append(createIcon(doc, isCurrent ? 'check' : 'gitBranch'));

        const nameEl = doc.createElement('span');
        nameEl.className = 'gw-branch-picker-name';
        nameEl.textContent = branch.name;

        btn.append(icoEl, nameEl);

        if (occupiedPath) {
          const wtBadge = doc.createElement('span');
          wtBadge.className = 'gw-pill is-info gw-branch-picker-tag';
          wtBadge.textContent = t('branches.checkedOutBadge', { name: dirBaseName(occupiedPath) });
          btn.append(wtBadge);
        }

        btn.addEventListener('click', () => {
          if (isCurrent) {
            close();
            return;
          }
          if (occupiedPath) {
            close();
            ctx.onViewWorktree?.(occupiedPath);
            return;
          }
          close();
          ctx.onCheckoutLocal?.(repo, branch);
        });
        fragment.append(btn);
      }
    }

    if (filtered.remote.length > 0) {
      if (filtered.local.length > 0) {
        const divider = doc.createElement('div');
        divider.className = 'gw-menu-divider';
        fragment.append(divider);
      }
      const remoteHeader = doc.createElement('div');
      remoteHeader.className = 'gw-menu-section-label';
      remoteHeader.textContent = `${t('branches.remoteGroup')} (${filtered.remote.length})`;
      fragment.append(remoteHeader);

      for (const remoteBranch of filtered.remote) {
        const action = resolveRemoteCheckoutAction(remoteBranch, allLocal);
        const btn = doc.createElement('button');
        btn.type = 'button';
        btn.className = 'gw-branch-picker-item';
        btn.setAttribute('role', 'option');
        btn.setAttribute('aria-selected', 'false');
        btn.dataset.testid = 'branch-picker-remote-item';
        btn.dataset.branchName = remoteBranch.name;
        btn.disabled = busy || (action.kind !== 'view_worktree' && hasConflict);
        btn.title = remoteBranch.name;

        const icoEl = doc.createElement('span');
        icoEl.className = 'gw-branch-picker-icon';
        icoEl.setAttribute('aria-hidden', 'true');
        icoEl.append(createIcon(doc, 'cloud'));

        const nameEl = doc.createElement('span');
        nameEl.className = 'gw-branch-picker-name';
        nameEl.textContent = remoteBranch.name;

        const tagEl = doc.createElement('span');
        const isCheckoutNew = action.kind === 'create_tracking' || action.kind === 'prompt_name';
        tagEl.className = `gw-pill ${isCheckoutNew ? 'is-info' : 'is-neutral'} gw-branch-picker-tag`;
        tagEl.textContent = action.kind === 'view_worktree'
          ? t('branchPicker.viewWorktree')
          : (isCheckoutNew ? t('branchPicker.checkoutLocal') : t('branchPicker.switchAction'));

        btn.append(icoEl, nameEl, tagEl);
        btn.addEventListener('click', () => {
          close();
          if (action.kind === 'view_worktree' && action.worktreePath) {
            ctx.onViewWorktree?.(action.worktreePath);
            return;
          }
          ctx.onCheckoutRemote?.(repo, remoteBranch, action);
        });
        fragment.append(btn);
      }
    }

    listWrapEl.replaceChildren(fragment);
  };

  const renderBatchList = (ctx) => {
    const {
      options = [],
      loading = false,
      totalRepos = 0,
      busy = false,
      t,
    } = ctx;

    searchInputEl.placeholder = t('branchPicker.batchSearchPlaceholder');
    searchInputEl.setAttribute('aria-label', searchInputEl.placeholder);
    clearBtnEl.classList.toggle('hidden', !searchQuery);

    if (loading && options.length === 0) {
      const loadingEl = doc.createElement('div');
      loadingEl.className = 'gw-branch-picker-empty';
      loadingEl.dataset.testid = 'branch-picker-loading';
      loadingEl.textContent = t('branchPicker.loading');
      listWrapEl.replaceChildren(loadingEl);
      return;
    }

    const q = searchQuery.trim().toLowerCase();
    const matched = q
      ? options.filter((item) => item.name.toLowerCase().includes(q))
      : options;

    if (options.length === 0) {
      const emptyEl = doc.createElement('div');
      emptyEl.className = 'gw-branch-picker-empty';
      emptyEl.textContent = t('branchPicker.empty');
      listWrapEl.replaceChildren(emptyEl);
      return;
    }

    if (matched.length === 0) {
      const noMatchEl = doc.createElement('div');
      noMatchEl.className = 'gw-branch-picker-empty';
      noMatchEl.textContent = t('branchPicker.noMatches', { query: searchQuery.trim() });
      listWrapEl.replaceChildren(noMatchEl);
      return;
    }

    const fragment = doc.createDocumentFragment();
    const headerLabel = doc.createElement('div');
    headerLabel.className = 'gw-menu-section-label';
    headerLabel.textContent = t('branchPicker.batchHeader');
    fragment.append(headerLabel);

    for (const item of matched) {
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = 'gw-branch-picker-item';
      btn.setAttribute('role', 'option');
      btn.dataset.testid = 'branch-picker-batch-item';
      btn.dataset.branchName = item.name;
      btn.disabled = busy;
      btn.title = item.name;

      const icoEl = doc.createElement('span');
      icoEl.className = 'gw-branch-picker-icon';
      icoEl.setAttribute('aria-hidden', 'true');
      icoEl.append(createIcon(doc, 'gitBranch'));

      const nameEl = doc.createElement('span');
      nameEl.className = 'gw-branch-picker-name';
      nameEl.textContent = item.name;

      const countBadge = doc.createElement('span');
      const hitAll = totalRepos > 0 && item.hitCount >= totalRepos;
      countBadge.className = `gw-pill ${hitAll ? 'is-info' : 'is-neutral'} gw-branch-picker-tag`;
      countBadge.textContent = t('branchPicker.batchHitCount', {
        hit: item.hitCount,
        total: item.totalRepos || totalRepos,
      });

      btn.append(icoEl, nameEl, countBadge);
      btn.addEventListener('click', () => {
        close();
        ctx.onSelectBranch?.(item.name);
      });
      fragment.append(btn);
    }

    listWrapEl.replaceChildren(fragment);
  };

  const renderCurrent = () => {
    if (!activeContext) return;
    if (activeContext.mode === 'repo') {
      renderRepoList(activeContext);
    } else if (activeContext.mode === 'batch') {
      renderBatchList(activeContext);
    }
    positionAtAnchor(activeContext.anchorEl);
  };

  const openForRepo = (ctx) => {
    activeContext = { ...ctx, mode: 'repo' };
    searchQuery = '';
    searchInputEl.value = '';
    popoverEl.dataset.pickerMode = 'repo';
    popoverEl.classList.remove('hidden');
    renderCurrent();
    win.setTimeout(() => {
      if (activeContext?.mode === 'repo') searchInputEl.focus();
    }, 0);
  };

  const updateRepoData = (patch) => {
    if (!activeContext || activeContext.mode !== 'repo') return;
    if (patch.repoId && activeContext.repo?.id !== patch.repoId) return;
    activeContext = { ...activeContext, ...patch };
    renderCurrent();
  };

  const openForBatchSync = (ctx) => {
    activeContext = { ...ctx, mode: 'batch' };
    searchQuery = '';
    searchInputEl.value = '';
    popoverEl.dataset.pickerMode = 'batch';
    popoverEl.classList.remove('hidden');
    renderCurrent();
    win.setTimeout(() => {
      if (activeContext?.mode === 'batch') searchInputEl.focus();
    }, 0);
  };

  const updateBatchData = (patch) => {
    if (!activeContext || activeContext.mode !== 'batch') return;
    activeContext = { ...activeContext, ...patch };
    renderCurrent();
  };

  searchInputEl.addEventListener('input', () => {
    searchQuery = searchInputEl.value;
    clearBtnEl.classList.toggle('hidden', !searchQuery);
    renderCurrent();
  });

  clearBtnEl.addEventListener('click', () => {
    searchQuery = '';
    searchInputEl.value = '';
    clearBtnEl.classList.add('hidden');
    renderCurrent();
    searchInputEl.focus();
  });

  doc.addEventListener('pointerdown', (event) => {
    if (!activeContext) return;
    const target = event.target;
    if (!(target instanceof Node)) return;
    if (popoverEl.contains(target)) return;
    if (activeContext.anchorEl && activeContext.anchorEl.contains(target)) return;
    close();
  });

  doc.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && activeContext) {
      close();
    }
  });

  win.addEventListener('resize', () => {
    if (activeContext) close();
  });

  return {
    openForRepo,
    updateRepoData,
    openForBatchSync,
    updateBatchData,
    close,
    isOpen: () => Boolean(activeContext),
    getContext: () => activeContext,
  };
};
