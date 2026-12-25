/**
 * V2.1 多仓库常驻折叠态势条（方案 2）。
 * 单仓库时自动隐藏 `0px`；多仓库时展示仓库列表，每行支持直接点击切换下方视图，
 * 或点击行内 `[⎇ 分支 ▾]` 按钮免切仓库直接切换该仓库分支。
 * 标题栏提供「同步切分支」与「全部更新」两个跨仓库批量操作按钮。
 * 严格遵循既有约束：仅当前选中且被监听的仓库显示 `↓N / ↑M` 同步计数，非当前仓库不显示过期数字。
 * 严格零 innerHTML，仅允许顶层具名 import/export 以兼容 public-bundle.mjs 经典脚本装配。
 */

import { createIcon } from './icons.js';

/**
 * 纯函数：计算多仓库常驻折叠态势条的全部展示状态。
 *
 * @param {{
 *   repositories?: Array<Record<string, any>>,
 *   activeRepo?: Record<string, any> | null,
 *   selectedRepoId?: string | null,
 *   collapsed?: boolean,
 *   pendingOp?: string | null,
 *   t: (key: string, params?: Record<string, unknown>) => string
 * }} params 仓库列表与交互状态
 * @returns {{
 *   visible: boolean,
 *   collapsed: boolean,
 *   count: number,
 *   titleText: string,
 *   batchDisabled: boolean,
 *   rows: Array<{
 *     id: string,
 *     name: string,
 *     worktreePath: string | null,
 *     isBare: boolean,
 *     isSelected: boolean,
 *     isActive: boolean,
 *     branchLabel: string,
 *     branchIcon: 'gitBranch' | 'gitCommit' | null,
 *     behindCount: number,
 *     aheadCount: number,
 *     canSelectBranch: boolean,
 *     branchSelectTitle: string,
 *   }>
 * }} 多仓库态势条渲染描述（无副作用）
 */
export const describeReposDock = ({
  repositories = [],
  activeRepo = null,
  selectedRepoId = null,
  collapsed = false,
  pendingOp = null,
  t,
}) => {
  const repoList = Array.isArray(repositories) ? repositories : [];
  if (repoList.length <= 1) {
    return {
      visible: false,
      collapsed: Boolean(collapsed),
      count: repoList.length,
      titleText: '',
      batchDisabled: true,
      rows: [],
    };
  }

  const busy = Boolean(pendingOp);
  const currentSelectedId = selectedRepoId ?? activeRepo?.id ?? null;

  const rows = repoList.map((repo) => {
    const isActive = Boolean(activeRepo && repo.id === activeRepo.id);
    const isSelected = Boolean(currentSelectedId && repo.id === currentSelectedId);
    const sourceRepo = isActive ? activeRepo : repo;
    const isBare = Boolean(sourceRepo?.isBare);
    const isDetached = Boolean(sourceRepo?.isDetached);

    let branchLabel = '';
    let branchIcon = 'gitBranch';
    if (isBare) {
      branchLabel = t('repo.bareLabel');
      branchIcon = null;
    } else if (isDetached) {
      branchLabel = sourceRepo?.headOid ? String(sourceRepo.headOid).slice(0, 8) : '';
      branchIcon = 'gitCommit';
    } else {
      branchLabel = sourceRepo?.branch || '—';
      branchIcon = 'gitBranch';
    }

    // 仅当前活跃仓库展示实时同步计数，避免非活跃仓库展示可能过时的数字
    const behindCount = isActive && !isBare && sourceRepo?.upstream
      ? Math.max(0, Number(sourceRepo.behind ?? 0) || 0)
      : 0;
    const aheadCount = isActive && !isBare && sourceRepo?.upstream
      ? Math.max(0, Number(sourceRepo.ahead ?? 0) || 0)
      : 0;

    return {
      id: repo.id,
      name: repo.name || repo.id,
      worktreePath: repo.worktreePath ?? null,
      isBare,
      isSelected,
      isActive,
      branchLabel,
      branchIcon,
      behindCount,
      aheadCount,
      canSelectBranch: !isBare && !busy,
      branchSelectTitle: isBare
        ? t('repo.bareLabel')
        : t('repos.branchSelectTitle', { repo: repo.name || repo.id }),
    };
  });

  return {
    visible: true,
    collapsed: Boolean(collapsed),
    count: repoList.length,
    titleText: t('repos.summary', { count: repoList.length }),
    batchDisabled: busy,
    rows,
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
 *   batchCheckoutBtnEl: HTMLButtonElement,
 *   batchUpdateBtnEl: HTMLButtonElement,
 *   bodyEl: HTMLElement,
 * }} elements DOM 容器节点
 * @param {{
 *   onSelectRepo?: (repoId: string) => void,
 *   onOpenRepoBranchPicker?: (repo: Record<string, any>, anchorEl: HTMLElement) => void,
 *   onOpenBatchCheckout?: (anchorEl: HTMLElement) => void,
 *   onBatchUpdate?: (anchorEl: HTMLElement) => void,
 *   onToggleCollapse?: (collapsed: boolean) => void,
 * }} [deps={}] 交互回调
 * @returns {{ render: (state: Record<string, any>) => void }} 视图控制接口
 */
export const createReposDock = (elements, deps = {}) => {
  const {
    sectionEl,
    collapseBtnEl,
    chevronEl,
    titleEl,
    batchCheckoutBtnEl,
    batchUpdateBtnEl,
    bodyEl,
  } = elements;
  const doc = sectionEl.ownerDocument;
  let latestCollapsed = false;

  collapseBtnEl.addEventListener('click', () => {
    deps.onToggleCollapse?.(!latestCollapsed);
  });

  batchCheckoutBtnEl.addEventListener('click', (event) => {
    event.stopPropagation();
    deps.onOpenBatchCheckout?.(batchCheckoutBtnEl);
  });

  batchUpdateBtnEl.addEventListener('click', (event) => {
    event.stopPropagation();
    deps.onBatchUpdate?.(batchUpdateBtnEl);
  });

  const render = (state) => {
    const {
      repositories = [],
      activeRepo = null,
      selectedRepoId = null,
      collapsed = false,
      activePickerRepoId = null,
      pendingOp = null,
      t,
    } = state;
    latestCollapsed = Boolean(collapsed);

    const desc = describeReposDock({
      repositories,
      activeRepo,
      selectedRepoId,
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
    chevronEl.replaceChildren(createIcon(doc, desc.collapsed ? 'chevronRight' : 'chevronDown'));
    titleEl.textContent = desc.titleText;
    collapseBtnEl.setAttribute('aria-expanded', String(!desc.collapsed));
    collapseBtnEl.title = desc.collapsed ? t('repos.expand') : t('repos.collapse');

    const checkoutLabel = doc.createElement('span');
    checkoutLabel.textContent = t('repos.batchCheckout');
    batchCheckoutBtnEl.replaceChildren(checkoutLabel, createIcon(doc, 'chevronDown'));
    batchCheckoutBtnEl.title = t('repos.batchCheckoutTitle');
    batchCheckoutBtnEl.disabled = desc.batchDisabled;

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
    const repoMap = new Map(
      (Array.isArray(repositories) ? repositories : []).map((repo) => [repo.id, repo]),
    );
    const fragment = doc.createDocumentFragment();

    for (const row of desc.rows) {
      const rowEl = doc.createElement('div');
      rowEl.className = row.isSelected ? 'gw-repo-dock-row is-selected' : 'gw-repo-dock-row';
      rowEl.setAttribute('role', 'option');
      rowEl.setAttribute('aria-selected', String(row.isSelected));
      rowEl.tabIndex = 0;
      rowEl.dataset.testid = 'repos-dock-row';
      rowEl.dataset.repoId = row.id;

      const dotEl = doc.createElement('span');
      dotEl.className = row.isSelected ? 'gw-repo-dock-dot is-selected' : 'gw-repo-dock-dot';
      dotEl.setAttribute('aria-hidden', 'true');

      const nameEl = doc.createElement('span');
      nameEl.className = 'gw-repo-dock-name';
      nameEl.textContent = row.name;
      nameEl.title = row.worktreePath || row.name;

      rowEl.append(dotEl, nameEl);

      if (row.behindCount > 0 || row.aheadCount > 0) {
        const syncWrap = doc.createElement('span');
        syncWrap.className = 'gw-repo-dock-sync';
        if (row.behindCount > 0) {
          const behindEl = doc.createElement('span');
          behindEl.className = 'gw-repo-dock-behind';
          behindEl.textContent = `↓${row.behindCount}`;
          syncWrap.append(behindEl);
        }
        if (row.aheadCount > 0) {
          const aheadEl = doc.createElement('span');
          aheadEl.className = 'gw-repo-dock-ahead';
          aheadEl.textContent = `↑${row.aheadCount}`;
          syncWrap.append(aheadEl);
        }
        rowEl.append(syncWrap);
      }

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
      branchBtn.append(branchLabelEl);
      if (!row.isBare) {
        branchBtn.append(createIcon(doc, 'chevronDown'));
      }

      branchBtn.addEventListener('click', (event) => {
        event.stopPropagation();
        if (!row.canSelectBranch) return;
        const rawRepo = repoMap.get(row.id) ?? row;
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
    }

    bodyEl.replaceChildren(fragment);
  };

  return { render };
};
