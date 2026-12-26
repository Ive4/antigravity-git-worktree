/**
 * Antigravity Git Graph 下区「图表」视图组件。
 * 行结构、泳道图形与引用徽标对齐 VS Code 源代码管理「图表」视图；
 * 负责顶栏工具、⋯ 溢出菜单、本地即时提交搜索、原地文件展开、分页加载与提交详情悬浮卡。
 */

import {
  SWIMLANE_HEIGHT,
  INCOMING_CHANGES_ID,
  OUTGOING_CHANGES_ID,
  buildRefColorMap,
  toHistoryItemViewModels,
  computeHistoryItemGraph,
  computeGraphPlaceholder,
  computeCommitFilesPlaceholder,
  groupHistoryItemBadges,
} from './graph-layout.js';
import { computeMinOcclusionPopoverStyle } from './popover.js';
import { renderCommitMarkdown } from './markdown.js';
import { formatRelativeTime, formatAbsoluteTime } from './i18n.js';
import { createIcon } from './icons.js';
import { createFileIcon } from './file-icons.js';
import { resolveRemoteCheckoutAction } from './branches-view.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const GRAPH_HARD_SOFT_LIMIT = 2000;

export const COMMIT_ROW_HEIGHT_PX = SWIMLANE_HEIGHT;
export const GRAPH_VIRTUAL_THRESHOLD = 50;
export const GRAPH_OVERSCAN_ROWS = 12;

/**
 * 纯函数：按每个提交的折叠/展开状态计算虚拟滚动纵向布局（总高度与各节点偏移）。
 *
 * @param {Array<{ commit: { sha: string } }>} viewModels 提交视图模型数组
 * @param {Set<string>} expandedCommits 已展开提交 SHA 集合
 * @param {(viewModel: any) => number} [getExpandedRowCount] 返回展开后的文件/占位行数（至少 1）
 * @returns {{ items: Array<{ index: number, top: number, height: number, rows: number, viewModel: any }>, totalHeight: number, totalVisualRows: number }} 虚拟布局描述
 */
export const computeGraphVirtualLayout = (
  viewModels,
  expandedCommits,
  getExpandedRowCount = () => 1,
) => {
  const list = Array.isArray(viewModels) ? viewModels : [];
  const items = [];
  let top = 0;
  let totalVisualRows = 0;

  for (let index = 0; index < list.length; index += 1) {
    const viewModel = list[index];
    const sha = viewModel?.commit?.sha;
    const isExpanded = Boolean(sha && expandedCommits?.has(sha));
    const expandedRows = isExpanded ? Math.max(1, Math.trunc(Number(getExpandedRowCount(viewModel)) || 1)) : 0;
    const rows = 1 + expandedRows;
    const height = rows * COMMIT_ROW_HEIGHT_PX;
    items.push({ index, top, height, rows, viewModel });
    top += height;
    totalVisualRows += rows;
  }

  return {
    items,
    totalHeight: top,
    totalVisualRows,
  };
};

/**
 * 纯函数：通过二分查找计算当前视口可见（含过扫描缓冲区）的提交索引半开区间 `[start, end)`。
 *
 * @param {Array<{ top: number, height: number }>} items 虚拟布局项数组（按 `top` 单调递增）
 * @param {number} scrollTop 容器当前滚动偏移
 * @param {number} viewportHeight 容器可见高度
 * @param {number} [overscanRows=GRAPH_OVERSCAN_ROWS] 上下预渲染行缓冲数
 * @returns {{ start: number, end: number }} 半开渲染区间
 */
export const computeVirtualSlice = (
  items,
  scrollTop,
  viewportHeight,
  overscanRows = GRAPH_OVERSCAN_ROWS,
) => {
  const total = Array.isArray(items) ? items.length : 0;
  if (total === 0) {
    return { start: 0, end: 0 };
  }
  const safeTop = Math.max(0, Number(scrollTop) || 0);
  const safeHeight = Math.max(COMMIT_ROW_HEIGHT_PX, Number(viewportHeight) || 600);
  const safeBottom = safeTop + safeHeight;
  const overscan = Math.max(0, Math.trunc(Number(overscanRows) || 0));

  // 二分查找第一个底边 >= safeTop 的提交项
  let lo = 0;
  let hi = total - 1;
  let firstVisible = total - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const item = items[mid];
    if (item.top + item.height >= safeTop) {
      firstVisible = mid;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }

  // 二分查找最后一个顶边 <= safeBottom 的提交项
  lo = firstVisible;
  hi = total - 1;
  let lastVisible = firstVisible;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (items[mid].top <= safeBottom) {
      lastVisible = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  const start = Math.max(0, firstVisible - overscan);
  const end = Math.min(total, Math.max(start, lastVisible + 1 + overscan));
  return { start, end };
};

/**
 * 纯函数：将 `groupHistoryItemBadges` 输出的单个徽标映射回 `commit.refs` 对应的引用列表。
 * 保持 `groupHistoryItemBadges` 渲染规则不变，同时为点击徽标菜单提供准确的分支与远端元信息。
 *
 * @param {{ color?: string, icon?: string, count?: number, name?: string | null }} badge 徽标描述符
 * @param {Array<{ type?: string, name?: string, fullRef?: string }>} commitRefs 原始提交引用列表
 * @param {Array<{ id?: string, name?: string, icon?: string, color?: string }>} viewModelReferences 视图引用列表
 * @returns {Array<{ type: string, name: string, fullRef: string }>} 命中的原始引用列表（无副作用）
 */
export const resolveRefsForBadge = (badge, commitRefs = [], viewModelReferences = []) => {
  const rawRefs = Array.isArray(commitRefs) ? commitRefs : [];
  const vmRefs = Array.isArray(viewModelReferences) ? viewModelReferences : [];
  if (!badge || rawRefs.length === 0) return [];

  if (badge.name) {
    const exact = rawRefs.find((r) => r?.name === badge.name);
    if (exact) {
      return [{ type: exact.type || 'branch', name: exact.name, fullRef: exact.fullRef || '' }];
    }
  }

  const matchedNames = new Set();
  for (const vmRef of vmRefs) {
    if (!vmRef?.color || !vmRef?.name) continue;
    if (vmRef.color === badge.color && vmRef.icon === badge.icon) {
      if (!badge.name || vmRef.name === badge.name) {
        matchedNames.add(vmRef.name);
      }
    }
  }

  const results = [];
  const seen = new Set();
  for (const raw of rawRefs) {
    if (!raw?.name || !matchedNames.has(raw.name) || seen.has(`${raw.type}:${raw.name}`)) continue;
    seen.add(`${raw.type}:${raw.name}`);
    results.push({ type: raw.type || 'branch', name: raw.name, fullRef: raw.fullRef || '' });
  }
  return results;
};

const createSvgNode = (tagName, attrs = {}) => {
  const el = document.createElementNS(SVG_NS, tagName);
  for (const [key, value] of Object.entries(attrs)) {
    el.setAttribute(key, String(value));
  }
  return el;
};

const renderGraphSvg = ({ width, shapes }, className) => {
  const svg = createSvgNode('svg', {
    class: className,
    width,
    height: SWIMLANE_HEIGHT,
    'aria-hidden': 'true',
  });
  for (const shape of shapes) {
    if (shape.type === 'path') {
      const pathEl = createSvgNode('path', {
        d: shape.d,
        fill: 'none',
        'stroke-width': `${shape.strokeWidth}px`,
        'stroke-linecap': 'round',
      });
      if (shape.isOutgoing) pathEl.setAttribute('class', 'gw-graph-outgoing');
      pathEl.style.stroke = shape.color;
      svg.append(pathEl);
      continue;
    }
    // 圆点描边颜色由样式表按行状态（常态/悬停/选中）设置，形成与背景同色的间隙；只有虚拟行的虚线圆自带描边色
    const circleEl = createSvgNode('circle', { cx: shape.cx, cy: shape.cy, r: shape.r });
    circleEl.style.strokeWidth = `${shape.strokeWidth}px`;
    if (shape.fill) circleEl.style.fill = shape.fill;
    if (shape.stroke) circleEl.style.stroke = shape.stroke;
    if (shape.dashArray) circleEl.style.strokeDasharray = shape.dashArray;
    svg.append(circleEl);
  }
  return svg;
};

const matchesSearchQuery = (commit, normalizedQuery) => {
  const haystacks = [
    commit.subject,
    commit.shortSha,
    commit.sha,
    commit.authorName,
    commit.authorEmail,
    ...(commit.refs ?? []).flatMap((ref) => [ref.name, ref.fullRef]),
  ];
  return haystacks.some((field) => typeof field === 'string' && field.toLowerCase().includes(normalizedQuery));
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

// 「传入/传出的更改」行的文件列表随 HEAD、上游与合并基变化，按比较两端缓存；普通提交按 sha 缓存
const detailKeyOf = (viewModel) => (viewModel.compare
  ? `${viewModel.compare.parentSha}..${viewModel.compare.sha}`
  : viewModel.commit.sha);

const isChangesNode = (viewModel) => viewModel.kind === 'incoming-changes' || viewModel.kind === 'outgoing-changes';

const formatFileStatus = (status) => {
  const code = typeof status === 'string' && status.trim() ? status.trim()[0].toUpperCase() : 'M';
  const classNameByCode = {
    A: 'is-added',
    D: 'is-deleted',
    R: 'is-renamed',
    C: 'is-copied',
  };
  return { code, className: classNameByCode[code] ?? 'is-modified' };
};

/**
 * 纯函数：判定指定提交在当前仓库状态下是否允许执行 Cherry-pick。
 * 拦截虚拟传入/传出节点、游离/裸仓/unborn、冲突或进行中操作、当前 HEAD 以及多父合并提交。
 *
 * @param {{ sha?: string, parents?: string[] } | null | undefined} commit 目标提交
 * @param {Record<string, any> | null | undefined} activeRepo 当前仓库状态
 * @returns {{ allowed: boolean, reasonKey: string | null }} 是否允许及禁用原因词典键（无副作用）
 */
export const canCherryPickCommit = (commit, activeRepo) => {
  if (!commit || !activeRepo) {
    return { allowed: false, reasonKey: 'cherryPick.disabledUnborn' };
  }
  if (commit.sha === INCOMING_CHANGES_ID || commit.sha === OUTGOING_CHANGES_ID) {
    return { allowed: false, reasonKey: 'cherryPick.disabledHead' };
  }
  if (activeRepo.isBare || activeRepo.isDetached) {
    return { allowed: false, reasonKey: 'cherryPick.disabledDetached' };
  }
  if (activeRepo.isUnborn) {
    return { allowed: false, reasonKey: 'cherryPick.disabledUnborn' };
  }
  const conflictedCount = Number(activeRepo.conflictedCount ?? activeRepo.conflicted?.length ?? 0);
  if (conflictedCount > 0 || Boolean(activeRepo.inProgressOp)) {
    return { allowed: false, reasonKey: 'cherryPick.disabledConflict' };
  }
  if (commit.sha && activeRepo.headOid && commit.sha === activeRepo.headOid) {
    return { allowed: false, reasonKey: 'cherryPick.disabledHead' };
  }
  if (Array.isArray(commit.parents) && commit.parents.length > 1) {
    return { allowed: false, reasonKey: 'cherryPick.disabledMergeCommit' };
  }
  return { allowed: true, reasonKey: null };
};

/**
 * 创建下区「图表」视图控制器，协调顶栏工具、提交拓扑图、原地文件展开、分页、Cherry-pick 与详情悬浮卡。
 *
 * @param {{
 *   headerEl: HTMLElement,
 *   sectionTitleEl?: HTMLElement,
 *   toolbarActionsEl: HTMLElement,
 *   searchBarEl: HTMLElement,
 *   bodyEl: HTMLElement,
 *   moreMenuEl: HTMLElement,
 *   popoverEl: HTMLElement
 * }} elements DOM 容器节点集合
 * @param {{
 *   createIcon?: (docOrName: any, nameOrClass?: string, className?: string) => SVGElement,
 *   createFileIcon?: (docOrPath: any, filePath?: string) => Element,
 *   createSplitPath: (filePath: string, origPath?: string | null) => HTMLElement,
 *   captureFocus: (container: HTMLElement) => { focusId: string | null, wasFocusVisible: boolean } | null,
 *   restoreFocus: (container: HTMLElement, savedFocus: { focusId: string | null, wasFocusVisible: boolean } | null) => void,
 *   showToast: (message: string, variant?: 'info' | 'success' | 'warning' | 'error', options?: { detail?: string, anchor?: Element | null }) => void,
 *   onOpenFile: (file: Record<string, any>, anchorEl: Element) => void,
 *   onCherryPick?: (commit: Record<string, any>) => void,
 *   onToggleScope: (nextScope: 'auto' | 'all') => void,
 *   onFetch: (repo: Record<string, any>) => Promise<void>,
 *   onPull: (repo: Record<string, any>) => Promise<void>,
 *   onPushOrPublish: (repo: Record<string, any>) => void,
 *   onRefresh: () => Promise<void>,
 *   onLoadMore: () => Promise<boolean>,
 *   onSwitchLanguage: () => void,
 *   onLoadCommitDetail: (params: { worktreePath: string | null, repoId: string | null, sha: string, parentSha?: string }) => Promise<any>,
 *   onLoadCommitStats: (worktreePath: string | null, sha: string, repoId?: string | null) => Promise<{ files: number, insertions: number, deletions: number }>
 * }} deps 外部服务与交互回调
 * @returns {{
 *   render: (state: { activeRepo: Record<string, any> | null, changes?: Record<string, any> | null, graph: Record<string, any> | null, graphScope: 'auto' | 'all', pendingOp: string | null, loadingMore: boolean, locale: 'zh-CN' | 'en', t: (key: string, params?: Record<string, unknown>) => string }) => void,
 *   clearDetailCache: () => void,
 *   handleWorktreeSwitch: () => void,
 *   closeOverlays: () => void
 * }} 图表视图控制接口（有 DOM 读写与事件监听副作用）
 */
export const createGraphView = (elements, deps) => {
  const {
    headerEl,
    sectionTitleEl,
    toolbarActionsEl,
    searchBarEl,
    bodyEl,
    moreMenuEl,
    popoverEl,
    refMenuEl = null,
  } = elements;
  const doc = bodyEl.ownerDocument;
  const win = doc.defaultView ?? window;

  // 切换仓库、Worktree 或强制刷新时整体换新；请求发出时记下当时的对象，晚到的旧响应只会写进已丢弃的对象。
  // 详情与错误按 detailKeyOf 取键，统计只有普通提交才有，按 sha 取键
  const createDetailStore = () => ({
    details: new Map(),
    detailErrors: new Map(),
    loadingDetails: new Set(),
    // 超大提交统计超时记为 null：卡片不显示统计区，也不再重试；其他失败不记，下次打开卡片重试
    stats: new Map(),
    loadingStats: new Set(),
  });
  let detailStore = createDetailStore();
  // 已展开的行（提交 sha 或虚拟行标识）
  const expandedCommits = new Set();

  let searchVisible = false;
  let searchQuery = '';
  let moreMenuOpen = false;
  let refMenuOpen = false;
  let latestRenderState = null;
  let latestViewModelBySha = new Map();
  let expandedVersion = 0;
  let detailVersion = 0;
  let cachedVmRef = null;
  let cachedVmKey = null;
  let cachedViewModels = [];
  let lastListSignature = null;
  let virtualState = null;
  let virtualSyncFrame = null;
  // 当前打开详情卡的提交；详情卡只由行尾「查看提交详情」按钮打开
  let popoverSha = null;
  // 卡片当前 DOM 由哪组输入渲染而来，关闭时清空
  let renderedPopoverKey = null;
  // 自动加载失败时的「仓库:范围:已加载条数」；列表仍停在这一状态时不再自动重试，改由用户点击「加载更多」
  let failedAutoLoadKey = null;

  // 持久挂载搜索栏输入框，保证输入与 IME 期间不被后台刷新销毁
  const searchFieldEl = doc.createElement('div');
  searchFieldEl.className = 'gw-search-field';

  const searchIconEl = doc.createElement('span');
  searchIconEl.className = 'gw-search-icon';
  searchIconEl.setAttribute('aria-hidden', 'true');
  searchIconEl.append(createIcon(doc, 'search'));

  const searchInputEl = doc.createElement('input');
  searchInputEl.id = 'graph-search-input';
  searchInputEl.type = 'search';
  searchInputEl.className = 'gw-search-input';
  searchInputEl.dataset.testid = 'graph-search-input';
  searchInputEl.dataset.focusId = 'graph-search-input';

  const searchClearBtn = doc.createElement('button');
  searchClearBtn.type = 'button';
  searchClearBtn.className = 'gw-icon-btn hidden';
  searchClearBtn.dataset.testid = 'graph-search-clear';
  searchClearBtn.append(createIcon(doc, 'close'));

  searchFieldEl.append(searchIconEl, searchInputEl, searchClearBtn);
  searchBarEl.replaceChildren(searchFieldEl);

  const clearSearch = () => {
    searchQuery = '';
    searchInputEl.value = '';
    searchClearBtn.classList.add('hidden');
    if (latestRenderState) renderCommitList(latestRenderState);
  };

  const findCommitRowEl = (sha) => {
    for (const row of bodyEl.querySelectorAll('.gw-commit-row')) {
      if (row.dataset.commitSha === sha) return row;
    }
    return null;
  };

  const closeRefMenu = () => {
    if (!refMenuOpen || !refMenuEl) return;
    refMenuOpen = false;
    refMenuEl.classList.add('hidden');
    refMenuEl.replaceChildren();
  };

  const openRefMenu = (anchorEl, refs, commit, state) => {
    if (!refMenuEl || !refs || refs.length === 0) return;
    const { activeRepo, changes, branchesData, pendingOp, t } = state;
    if (!activeRepo || activeRepo.isBare) return;

    closeMoreMenu();
    closePopover();

    const conflictedCount = Math.max(
      Number(changes?.conflicted?.length ?? 0),
      Number(activeRepo.conflictedCount ?? 0),
    );
    const hasConflict = conflictedCount > 0 || Boolean(activeRepo.inProgressOp);
    const busy = Boolean(pendingOp);
    const allLocal = Array.isArray(branchesData?.local) ? branchesData.local : [];
    const currentBranch = activeRepo.branch || '';

    const fragment = doc.createDocumentFragment();
    const createItem = ({ label, iconName, disabled = false, danger = false, onClick }) => {
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = danger ? 'gw-menu-item is-danger' : 'gw-menu-item';
      btn.setAttribute('role', 'menuitem');
      btn.disabled = disabled;
      if (iconName) {
        const icoWrap = doc.createElement('span');
        icoWrap.className = 'gw-menu-item-check';
        icoWrap.setAttribute('aria-hidden', 'true');
        icoWrap.append(createIcon(doc, iconName));
        btn.append(icoWrap);
      }
      const labelEl = doc.createElement('span');
      labelEl.className = 'gw-menu-item-label';
      labelEl.textContent = label;
      btn.append(labelEl);
      btn.addEventListener('click', (event) => {
        event.stopPropagation();
        closeRefMenu();
        onClick();
      });
      return btn;
    };

    refs.forEach((ref, idx) => {
      if (idx > 0) {
        const div = doc.createElement('div');
        div.className = 'gw-menu-divider';
        fragment.append(div);
      }

      const header = doc.createElement('div');
      header.className = 'gw-menu-section-label';
      header.textContent = ref.name;
      fragment.append(header);

      const isRemote = ref.type === 'remote';
      const isTag = ref.type === 'tag';
      const isHeadRef = ref.type === 'head' || (!isRemote && !isTag && ref.name === currentBranch);

      if (isRemote) {
        const remoteObj = {
          name: ref.name,
          remote: (Array.isArray(activeRepo.remotes) ? activeRepo.remotes : []).find((r) => ref.name.startsWith(`${r}/`)) || '',
        };
        const action = resolveRemoteCheckoutAction(remoteObj, allLocal);
        if (action.kind === 'view_worktree' && action.worktreePath) {
          fragment.append(createItem({
            label: t('graph.refMenu.viewWorktree'),
            iconName: 'worktree',
            onClick: () => deps.onRefViewWorktree?.(action.worktreePath),
          }));
        } else {
          fragment.append(createItem({
            label: t('graph.refMenu.checkoutRemote', { branch: action.localName }),
            iconName: 'cloud',
            disabled: busy || hasConflict,
            onClick: () => deps.onRefCheckoutRemote?.(remoteObj, action),
          }));
        }
        if (ref.name !== activeRepo.upstream || activeRepo.behind > 0) {
          fragment.append(createItem({
            label: t('graph.refMenu.merge', { target: currentBranch || 'HEAD' }),
            iconName: 'merge',
            disabled: busy || hasConflict || Boolean(activeRepo.isDetached) || Boolean(activeRepo.isUnborn),
            onClick: () => deps.onRefMerge?.(ref.name, { isRemote: true }),
          }));
        }
        fragment.append(createItem({
          label: t('graph.refMenu.createBranch'),
          iconName: 'plus',
          disabled: busy,
          onClick: () => deps.onRefCreateBranch?.(ref.name),
        }));
      } else if (isTag) {
        fragment.append(createItem({
          label: t('graph.refMenu.createBranch'),
          iconName: 'plus',
          disabled: busy,
          onClick: () => deps.onRefCreateBranch?.(ref.name),
        }));
      } else {
        const localObj = allLocal.find((b) => b.name === ref.name) ?? { name: ref.name, isCurrent: isHeadRef };
        if (isHeadRef) {
          fragment.append(createItem({
            label: t('graph.refMenu.current'),
            iconName: 'check',
            disabled: true,
            onClick: () => {},
          }));
        } else if (localObj.checkedOutWorktreePath) {
          fragment.append(createItem({
            label: t('graph.refMenu.viewWorktree'),
            iconName: 'worktree',
            onClick: () => deps.onRefViewWorktree?.(localObj.checkedOutWorktreePath),
          }));
        } else {
          fragment.append(createItem({
            label: t('graph.refMenu.checkoutLocal', { branch: ref.name }),
            iconName: 'gitBranch',
            disabled: busy || hasConflict,
            onClick: () => deps.onRefCheckoutLocal?.(localObj),
          }));
        }

        if (!isHeadRef) {
          fragment.append(createItem({
            label: t('graph.refMenu.merge', { target: currentBranch || 'HEAD' }),
            iconName: 'merge',
            disabled: busy || hasConflict || Boolean(activeRepo.isDetached) || Boolean(activeRepo.isUnborn),
            onClick: () => deps.onRefMerge?.(ref.name, { isRemote: false }),
          }));
        }
        fragment.append(createItem({
          label: t('graph.refMenu.createBranch'),
          iconName: 'plus',
          disabled: busy,
          onClick: () => deps.onRefCreateBranch?.(ref.name),
        }));
        if (!isHeadRef && !localObj.checkedOutWorktreePath) {
          fragment.append(createItem({
            label: t('graph.refMenu.deleteBranch'),
            iconName: 'trash',
            disabled: busy,
            danger: true,
            onClick: () => deps.onRefDeleteBranch?.(localObj),
          }));
        }
      }
    });

    if (fragment.childNodes.length === 0) return;

    refMenuEl.replaceChildren(fragment);
    refMenuEl.classList.remove('hidden');
    refMenuOpen = true;

    const anchorRect = anchorEl.getBoundingClientRect();
    const vpWidth = win.innerWidth || 360;
    const vpHeight = win.innerHeight || 600;
    const menuWidth = refMenuEl.offsetWidth || 200;
    const menuHeight = refMenuEl.offsetHeight || 140;
    const left = Math.max(8, Math.min(anchorRect.left, vpWidth - menuWidth - 8));
    let top = anchorRect.bottom + 4;
    if (top + menuHeight > vpHeight - 8 && anchorRect.top - 4 - menuHeight >= 8) {
      top = anchorRect.top - 4 - menuHeight;
    } else {
      top = Math.max(8, Math.min(top, vpHeight - menuHeight - 8));
    }
    refMenuEl.style.left = `${left}px`;
    refMenuEl.style.top = `${top}px`;
  };

  const createRefBadge = (badge, { matchedRefs = [], commit = null, state = null } = {}) => {
    const { color, icon, count, name } = badge;
    const clickable = Boolean(refMenuEl && matchedRefs.length > 0 && state?.activeRepo && !state.activeRepo.isBare);
    const badgeEl = doc.createElement(clickable ? 'button' : 'div');
    badgeEl.className = clickable ? 'gw-ref-badge is-clickable' : 'gw-ref-badge';
    badgeEl.style.backgroundColor = color;
    if (clickable) {
      badgeEl.type = 'button';
      badgeEl.dataset.testid = 'graph-ref-badge';
      badgeEl.dataset.refName = matchedRefs[0].name;
      badgeEl.setAttribute('aria-haspopup', 'menu');
      badgeEl.setAttribute('aria-label', state.t('graph.refMenu.badgeTitle', {
        name: matchedRefs.map((r) => r.name).join(', '),
      }));
      badgeEl.addEventListener('click', (event) => {
        event.stopPropagation();
        openRefMenu(badgeEl, matchedRefs, commit, state);
      });
    }
    if (count > 1) {
      const countEl = doc.createElement('span');
      countEl.className = 'gw-ref-badge-count';
      countEl.textContent = String(count);
      badgeEl.append(countEl);
    }
    badgeEl.append(createIcon(doc, icon, `gw-ref-badge-icon is-${icon}`));
    if (name) {
      const nameEl = doc.createElement('span');
      nameEl.className = 'gw-ref-badge-name';
      nameEl.textContent = name;
      badgeEl.append(nameEl);
    }
    return badgeEl;
  };

  const createPopoverPerson = (name, email, suffix = '') => {
    const lineEl = doc.createElement('p');
    lineEl.className = 'gw-popover-person';
    const nameEl = doc.createElement('strong');
    nameEl.className = 'gw-popover-person-name';
    nameEl.textContent = name;
    if (email) nameEl.title = email;
    lineEl.append(createIcon(doc, 'account'), ' ', nameEl);
    if (suffix) {
      const suffixEl = doc.createElement('em');
      suffixEl.textContent = ` (${suffix})`;
      lineEl.append(suffixEl);
    }
    return lineEl;
  };

  const createPopoverSection = (className, children) => {
    const sectionEl = doc.createElement('div');
    sectionEl.className = `gw-popover-section ${className}`;
    sectionEl.append(...children);
    return sectionEl;
  };

  const createStatsLine = ({ files, insertions, deletions }, t) => {
    const statsEl = doc.createElement('p');
    statsEl.append(t(files === 1 ? 'popover.fileChanged' : 'popover.filesChanged', { count: files }));
    const parts = [
      { count: insertions, className: 'is-insertions', one: 'popover.insertion', many: 'popover.insertions' },
      { count: deletions, className: 'is-deletions', one: 'popover.deletion', many: 'popover.deletions' },
    ];
    for (const { count, className, one, many } of parts) {
      if (!count) continue;
      const partEl = doc.createElement('span');
      partEl.className = className;
      partEl.textContent = t(count === 1 ? one : many, { count });
      statsEl.append(', ', partEl);
    }
    return statsEl;
  };

  // 卡片分区与 VS Code Git 扩展的提交悬浮卡一致：作者与提交说明、改动统计、引用、SHA 与 Cherry-pick 操作
  const buildPopoverSections = (viewModel, { t, locale, activeRepo, pendingOp }) => {
    const { commit } = viewModel;
    const detail = detailStore.details.get(commit.sha);
    const stats = detailStore.stats.get(commit.sha);

    // 不联网取头像，与 VS Code 取不到头像时一样显示账号图标
    const authorEl = createPopoverPerson(commit.authorName || '', commit.authorEmail);
    const absTime = formatAbsoluteTime(commit.timestamp, locale);
    if (absTime) {
      authorEl.append(', ', createIcon(doc, 'history'), ` ${formatRelativeTime(commit.timestamp, locale)} (${absTime})`);
    }
    const contentChildren = [authorEl];
    for (const coAuthor of detail?.coAuthors ?? []) {
      contentChildren.push(createPopoverPerson(coAuthor.name, coAuthor.email, t('popover.coAuthor')));
    }
    const message = detail ? [detail.subject, detail.body].filter(Boolean).join('\n\n') : (commit.subject || '');
    contentChildren.push(renderCommitMarkdown(doc, message));
    if (!detail && detailStore.loadingDetails.has(commit.sha)) {
      const loadingEl = doc.createElement('p');
      loadingEl.className = 'gw-popover-loading';
      loadingEl.textContent = t('popover.loading');
      contentChildren.push(loadingEl);
    }
    const sections = [createPopoverSection('gw-popover-content', contentChildren)];

    if (stats) {
      sections.push(createPopoverSection('gw-popover-stats', [createStatsLine(stats, t)]));
    }

    if (viewModel.references.length > 0) {
      const refEls = viewModel.references.map((ref) => {
        const refEl = doc.createElement('span');
        refEl.className = ref.color ? 'gw-popover-ref' : 'gw-popover-ref is-default';
        if (ref.color) refEl.style.backgroundColor = ref.color;
        refEl.title = ref.name;
        const refNameEl = doc.createElement('span');
        refNameEl.textContent = ref.name;
        refEl.append(createIcon(doc, ref.icon), refNameEl);
        return refEl;
      });
      sections.push(createPopoverSection('gw-popover-refs', refEls));
    }

    const shortSha = commit.shortSha || commit.sha.slice(0, 7);
    const shaSpan = doc.createElement('span');
    shaSpan.className = 'gw-popover-sha';
    shaSpan.textContent = shortSha;
    const copyBtn = doc.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'gw-icon-btn';
    copyBtn.dataset.testid = 'popover-copy-sha-btn';
    copyBtn.title = t('popover.copySha');
    copyBtn.setAttribute('aria-label', t('popover.copySha'));
    copyBtn.append(createIcon(doc, 'copy'));
    copyBtn.addEventListener('click', () => {
      void copyTextWithFallback(commit.sha).then((copied) => {
        if (copied) {
          deps.showToast(t('popover.copiedSha', { sha: shortSha }), 'success', { anchor: copyBtn });
        }
      });
    });
    const effectiveRepo = activeRepo && latestRenderState?.changes
      ? {
        ...activeRepo,
        conflictedCount: Math.max(
          Number(activeRepo.conflictedCount ?? 0),
          Number(latestRenderState.changes?.conflicted?.length ?? 0),
        ),
      }
      : activeRepo;
    const cpState = canCherryPickCommit(commit, effectiveRepo);
    const cherryPickBtn = doc.createElement('button');
    cherryPickBtn.type = 'button';
    cherryPickBtn.className = 'gw-popover-action-btn';
    cherryPickBtn.dataset.testid = 'popover-cherry-pick-btn';
    cherryPickBtn.disabled = !cpState.allowed || Boolean(pendingOp);
    cherryPickBtn.title = cpState.allowed ? t('cherryPick.actionDetail') : t(cpState.reasonKey);
    const cherryPickLabel = doc.createElement('span');
    cherryPickLabel.textContent = t('cherryPick.action');
    cherryPickBtn.append(createIcon(doc, 'cherryPick'), cherryPickLabel);
    cherryPickBtn.addEventListener('click', () => {
      if (!cpState.allowed || Boolean(pendingOp)) return;
      deps.onCherryPick?.(commit);
    });

    sections.push(createPopoverSection('gw-popover-footer', [createIcon(doc, 'gitCommit'), shaSpan, copyBtn, cherryPickBtn]));
    return sections;
  };

  const positionPopover = (anchorEl) => {
    // 量自然高度要先去掉 maxHeight，这会让滚动位置归零，量完后恢复
    const { scrollTop } = popoverEl;
    const viewportRect = {
      top: 0,
      left: 0,
      width: win.innerWidth,
      height: win.innerHeight,
    };
    const popoverPadding = 8;
    // 最大宽度对齐侧边栏可视宽度（左右各保留 8px 边距），避免宽侧边栏下卡片过窄
    const targetWidth = Math.max(0, viewportRect.width - popoverPadding * 2);
    popoverEl.style.width = `${targetWidth}px`;
    popoverEl.style.maxHeight = '';

    const maxPreferredHeight = Math.min(340, Math.max(220, Math.floor(viewportRect.height * 0.45)));
    // box-sizing: border-box 下 scrollHeight 不含上下 1px 边框，使用 offsetHeight/getBoundingClientRect 避免短卡片多出 2px 冗余滚动条
    const naturalHeight = Math.ceil(Math.max(popoverEl.offsetHeight, popoverEl.getBoundingClientRect().height));
    const measuredHeight = Math.min(maxPreferredHeight, Math.max(72, naturalHeight));
    const anchorRect = anchorEl.getBoundingClientRect();
    const graphContentRect = bodyEl.getBoundingClientRect();

    const style = computeMinOcclusionPopoverStyle(
      anchorRect,
      { width: targetWidth, height: measuredHeight },
      graphContentRect,
      viewportRect,
      { gap: 4, padding: popoverPadding },
    );

    popoverEl.style.top = `${style.top}px`;
    popoverEl.style.left = `${style.left}px`;
    popoverEl.style.width = `${style.width}px`;
    popoverEl.style.maxHeight = `${style.maxHeight}px`;
    popoverEl.dataset.placement = style.placement;
    popoverEl.dataset.occludedGraphPx = String(Math.round(style.occludedGraphPx));
    popoverEl.scrollTop = scrollTop;
  };

  // 行完全滚出图表可视区（或图表区已折叠）时视为没有锚点，卡片随之关闭
  const findPopoverAnchor = (sha) => {
    const rowEl = findCommitRowEl(sha);
    if (!rowEl) return null;
    const rowRect = rowEl.getBoundingClientRect();
    const bodyRect = bodyEl.getBoundingClientRect();
    return rowRect.bottom > bodyRect.top && rowRect.top < bodyRect.bottom ? rowEl : null;
  };

  const createPopoverCloseBtn = (t) => {
    const closeBtn = doc.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'gw-icon-btn gw-popover-close';
    closeBtn.dataset.testid = 'popover-close-btn';
    closeBtn.title = t('popover.close');
    closeBtn.setAttribute('aria-label', t('popover.close'));
    closeBtn.append(createIcon(doc, 'close'));
    closeBtn.addEventListener('click', () => closePopover());
    return closeBtn;
  };

  // 后台刷新每次都会重渲染图表；卡片显示的内容（含相对时间）没变时只重新定位，保留卡片内选中的文字与按钮焦点
  const renderPopover = (sha) => {
    const viewModel = latestViewModelBySha.get(sha);
    const anchorEl = findPopoverAnchor(sha);
    if (!latestRenderState || !viewModel || !anchorEl) {
      closePopover();
      return;
    }
    const contentKey = JSON.stringify([
      viewModel.commit,
      viewModel.references,
      latestRenderState.locale,
      formatRelativeTime(viewModel.commit.timestamp, latestRenderState.locale),
      detailStore.details.has(sha),
      detailStore.loadingDetails.has(sha),
      detailStore.stats.has(sha),
      Boolean(latestRenderState.pendingOp),
      latestRenderState.activeRepo?.headOid ?? null,
      latestRenderState.activeRepo?.inProgressOp?.type ?? null,
      latestRenderState.changes?.conflicted?.length ?? latestRenderState.activeRepo?.conflictedCount ?? 0,
      Boolean(latestRenderState.activeRepo?.isDetached),
      Boolean(latestRenderState.activeRepo?.isUnborn),
    ]);
    if (contentKey !== renderedPopoverKey) {
      renderedPopoverKey = contentKey;
      popoverEl.setAttribute('aria-label', viewModel.commit.subject || viewModel.commit.sha);
      popoverEl.replaceChildren(
        createPopoverCloseBtn(latestRenderState.t),
        ...buildPopoverSections(viewModel, latestRenderState),
      );
    }
    popoverEl.classList.remove('hidden');
    positionPopover(anchorEl);
  };

  // 滚动与窗口缩放只移动卡片，不重建内容，保留卡片内的滚动位置与选中的文字
  const repositionPopover = () => {
    if (!popoverSha) return;
    const anchorEl = findPopoverAnchor(popoverSha);
    if (anchorEl) positionPopover(anchorEl);
    else closePopover();
  };

  const syncActiveCommitHighlight = () => {
    for (const row of bodyEl.querySelectorAll('.gw-commit-row')) {
      const isActive = row.dataset.commitSha === popoverSha;
      row.classList.toggle('is-popover-active', isActive);
      row.querySelector('.gw-commit-detail-btn')?.classList.toggle('is-active', isActive);
    }
  };

  const closePopover = () => {
    if (popoverSha === null) return;
    popoverSha = null;
    renderedPopoverKey = null;
    popoverEl.classList.add('hidden');
    popoverEl.replaceChildren();
    syncActiveCommitHighlight();
  };

  const ensureCommitDetail = async (rowId) => {
    const store = detailStore;
    const activeRepo = latestRenderState?.activeRepo;
    const viewModel = latestViewModelBySha.get(rowId);
    if (!activeRepo || !viewModel || (!activeRepo.worktreePath && !activeRepo.id)) return;
    const key = detailKeyOf(viewModel);
    if (store.details.has(key) || store.loadingDetails.has(key)) return;

    store.loadingDetails.add(key);
    store.detailErrors.delete(key);
    if (expandedCommits.has(rowId)) {
      detailVersion += 1;
      if (latestRenderState) {
        renderCommitList(latestRenderState);
      }
    }

    try {
      const detail = await deps.onLoadCommitDetail({
        worktreePath: activeRepo.worktreePath ?? null,
        repoId: activeRepo.id ?? null,
        sha: viewModel.compare?.sha ?? rowId,
        parentSha: viewModel.compare?.parentSha,
      });
      if (detail) {
        store.details.set(key, detail);
      }
    } catch (err) {
      store.detailErrors.set(key, err?.message || 'Error');
    }
    store.loadingDetails.delete(key);
    if (expandedCommits.has(rowId)) {
      detailVersion += 1;
      if (latestRenderState) {
        renderCommitList(latestRenderState);
      }
    }
    if (popoverSha === rowId) {
      renderPopover(rowId);
    }
  };

  // 统计只在详情卡里显示，单独请求，展开文件列表不必等它
  const ensureCommitStats = async (sha) => {
    const store = detailStore;
    const activeRepo = latestRenderState?.activeRepo;
    if (!activeRepo || (!activeRepo.worktreePath && !activeRepo.id)) return;
    if (store.stats.has(sha) || store.loadingStats.has(sha)) return;

    store.loadingStats.add(sha);
    try {
      store.stats.set(sha, await deps.onLoadCommitStats(activeRepo.worktreePath ?? null, sha, activeRepo.id ?? null));
    } catch (err) {
      if (err?.code === 'GIT_TIMEOUT') store.stats.set(sha, null);
    }
    store.loadingStats.delete(sha);
    if (popoverSha === sha) {
      renderPopover(sha);
    }
  };

  const togglePopover = (sha) => {
    if (popoverSha === sha) {
      closePopover();
      return;
    }
    popoverSha = sha;
    syncActiveCommitHighlight();
    // 先触发详情加载使加载状态同步入集，首次渲染即显示加载提示
    void ensureCommitDetail(sha);
    void ensureCommitStats(sha);
    renderPopover(sha);
    popoverEl.scrollTop = 0;
  };

  const toggleCommitExpand = async (sha) => {
    if (expandedCommits.has(sha)) {
      expandedCommits.delete(sha);
      expandedVersion += 1;
      if (latestRenderState) renderCommitList(latestRenderState);
      return;
    }
    expandedCommits.add(sha);
    expandedVersion += 1;
    if (latestRenderState) renderCommitList(latestRenderState);
    await ensureCommitDetail(sha);
  };

  const closeMoreMenu = () => {
    if (!moreMenuOpen) return;
    moreMenuOpen = false;
    moreMenuEl.classList.add('hidden');
    moreMenuEl.replaceChildren();
    const moreBtn = toolbarActionsEl.querySelector('[data-testid="graph-more-btn"]');
    moreBtn?.setAttribute('aria-expanded', 'false');
  };

  const renderMoreMenu = (anchorBtn, t) => {
    const activeRepo = latestRenderState?.activeRepo ?? null;
    const performance = latestRenderState?.performance ?? null;
    const fsmonitorEnabled = Boolean(performance?.fsmonitorEnabled);
    const engineMode = performance?.engine === 'rust' ? 'rust' : 'cli';
    const isBusy = Boolean(latestRenderState?.pendingOp);

    const items = [
      {
        id: 'toggle-search',
        label: t('graph.menu.toggleSearch'),
        disabled: false,
        action: () => {
          searchVisible = !searchVisible;
          searchBarEl.classList.toggle('hidden', !searchVisible);
          if (searchVisible) {
            searchInputEl.focus();
          } else if (searchQuery) {
            clearSearch();
          }
        },
      },
      {
        id: 'collapse-all',
        label: t('graph.menu.collapseAll'),
        disabled: false,
        action: () => {
          expandedCommits.clear();
          expandedVersion += 1;
          if (latestRenderState) renderCommitList(latestRenderState);
        },
      },
      {
        id: 'switch-language',
        label: t('graph.menu.switchLanguage'),
        disabled: false,
        action: () => {
          deps.onSwitchLanguage();
        },
      },
    ];

    if (activeRepo && !activeRepo.isBare && typeof deps.onOptimizeGit === 'function') {
      items.push({
        id: 'optimize-git',
        label: fsmonitorEnabled ? t('graph.menu.optimizeGitDone') : t('graph.menu.optimizeGit'),
        disabled: fsmonitorEnabled || isBusy,
        action: () => {
          void deps.onOptimizeGit(activeRepo);
        },
      });
    }

    const fragment = doc.createDocumentFragment();
    for (const item of items) {
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = 'gw-menu-item';
      btn.setAttribute('role', 'menuitem');
      btn.dataset.testid = `graph-menu-${item.id}`;
      btn.disabled = Boolean(item.disabled);
      btn.textContent = item.label;
      btn.addEventListener('click', () => {
        if (item.disabled) return;
        closeMoreMenu();
        item.action();
      });
      fragment.append(btn);
    }

    const engineMeta = doc.createElement('div');
    engineMeta.className = engineMode === 'rust' ? 'gw-menu-meta is-rust' : 'gw-menu-meta';
    engineMeta.dataset.testid = 'graph-menu-engine-status';
    engineMeta.dataset.engine = engineMode;
    engineMeta.textContent = engineMode === 'rust' ? t('graph.menu.engineRust') : t('graph.menu.engineCli');
    fragment.append(engineMeta);

    moreMenuEl.replaceChildren(fragment);
    moreMenuEl.classList.remove('hidden');

    const anchorRect = anchorBtn.getBoundingClientRect();
    const menuWidth = moreMenuEl.offsetWidth || 212;
    const menuHeight = moreMenuEl.offsetHeight || 160;
    const left = Math.max(8, Math.min(anchorRect.right - menuWidth, win.innerWidth - menuWidth - 8));
    const top = Math.max(8, Math.min(anchorRect.bottom + 4, win.innerHeight - menuHeight - 8));

    moreMenuEl.style.left = `${left}px`;
    moreMenuEl.style.top = `${top}px`;
    anchorBtn.setAttribute('aria-expanded', 'true');
  };

  searchInputEl.addEventListener('input', () => {
    searchQuery = searchInputEl.value;
    searchClearBtn.classList.toggle('hidden', !searchQuery);
    if (latestRenderState) {
      renderCommitList(latestRenderState);
    }
  });

  searchClearBtn.addEventListener('click', () => {
    clearSearch();
    searchInputEl.focus();
  });

  const applyVirtualSpacers = (vs) => {
    const startTop = vs.start < vs.items.length ? vs.items[vs.start].top : vs.totalHeight;
    const endBottom = vs.end > 0 && vs.end <= vs.items.length
      ? vs.items[vs.end - 1].top + vs.items[vs.end - 1].height
      : 0;
    vs.topSpacerEl.style.height = `${startTop}px`;
    vs.bottomSpacerEl.style.height = `${Math.max(0, vs.totalHeight - endBottom)}px`;
  };

  const renderItemNodes = (vs, index) => {
    const item = vs.items[index];
    const rowEl = renderCommitRow(item.viewModel, vs.activeRepo, vs.t, {
      pendingOp: vs.pendingOp,
      changes: vs.changes,
    });
    const filesEl = expandedCommits.has(item.viewModel.commit.sha)
      ? renderCommitFiles(item.viewModel, vs.t)
      : null;
    return { rowEl, filesEl };
  };

  const syncVirtualWindow = ({ force = false } = {}) => {
    const vs = virtualState;
    if (!vs || !vs.isVirtualized) return;
    const scrollTop = Math.max(0, bodyEl.scrollTop || 0);
    const viewportHeight = bodyEl.clientHeight || 600;
    const { start, end } = computeVirtualSlice(vs.items, scrollTop, viewportHeight, GRAPH_OVERSCAN_ROWS);
    if (!force && start === vs.start && end === vs.end) return;

    const keptStart = Math.max(start, vs.start);
    const keptEnd = Math.min(end, vs.end);

    for (const [index, bundle] of vs.renderedNodes) {
      if (index < keptStart || index >= keptEnd) {
        if (
          bundle.rowEl.contains(doc.activeElement)
          || bundle.filesEl?.contains(doc.activeElement)
        ) {
          vs.listEl.focus({ preventScroll: true });
        }
        bundle.rowEl.remove();
        bundle.filesEl?.remove();
        vs.renderedNodes.delete(index);
      }
    }

    const createSliceElements = (from, to) => {
      const elements = [];
      for (let i = from; i < to; i += 1) {
        const bundle = renderItemNodes(vs, i);
        vs.renderedNodes.set(i, bundle);
        elements.push(bundle.rowEl);
        if (bundle.filesEl) elements.push(bundle.filesEl);
      }
      return elements;
    };

    if (keptStart >= keptEnd) {
      vs.topSpacerEl.after(...createSliceElements(start, end));
    } else {
      const headBundle = vs.renderedNodes.get(keptStart);
      if (headBundle && start < keptStart) {
        headBundle.rowEl.before(...createSliceElements(start, keptStart));
      }
      const tailBundle = vs.renderedNodes.get(keptEnd - 1);
      if (tailBundle && keptEnd < end) {
        const anchor = tailBundle.filesEl ?? tailBundle.rowEl;
        anchor.after(...createSliceElements(keptEnd, end));
      }
    }

    vs.start = start;
    vs.end = end;
    applyVirtualSpacers(vs);
  };

  const scheduleVirtualSync = () => {
    if (virtualSyncFrame !== null) return;
    virtualSyncFrame = win.requestAnimationFrame(() => {
      virtualSyncFrame = null;
      syncVirtualWindow();
    });
  };

  // 键盘上下浏览提交行，显式跳过表单控件与内层按钮
  bodyEl.addEventListener('keydown', (event) => {
    if (event.target instanceof Element && event.target.closest('input, select, textarea, button, [contenteditable]')) {
      return;
    }
    const currentRow = event.target instanceof Element ? event.target.closest('.gw-commit-row') : null;
    if (!currentRow) return;
    const rows = [...bodyEl.querySelectorAll('.gw-commit-row')];
    const currentIndex = rows.indexOf(currentRow);
    if (currentIndex === -1) return;

    if (event.key === 'ArrowDown') {
      event.preventDefault();
      rows[Math.min(rows.length - 1, currentIndex + 1)]?.focus();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      rows[Math.max(0, currentIndex - 1)]?.focus();
    } else if (event.key === 'Home') {
      event.preventDefault();
      if (virtualState?.isVirtualized) {
        bodyEl.scrollTop = 0;
        syncVirtualWindow({ force: true });
        bodyEl.querySelector('.gw-commit-row')?.focus();
      } else {
        rows[0]?.focus();
      }
    } else if (event.key === 'End') {
      event.preventDefault();
      if (virtualState?.isVirtualized) {
        bodyEl.scrollTop = bodyEl.scrollHeight;
        syncVirtualWindow({ force: true });
        const nextRows = [...bodyEl.querySelectorAll('.gw-commit-row')];
        nextRows.at(-1)?.focus();
      } else {
        rows[rows.length - 1]?.focus();
      }
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      const sha = currentRow.dataset.commitSha;
      if (sha) {
        void toggleCommitExpand(sha);
      }
    }
  });

  bodyEl.addEventListener('scroll', () => {
    closeRefMenu();
    repositionPopover();
    scheduleVirtualSync();
  }, { passive: true });

  if (typeof win.ResizeObserver === 'function') {
    new win.ResizeObserver(() => {
      scheduleVirtualSync();
    }).observe(bodyEl);
  }

  // 「加载更多」行进入可视区下方一屏以内时预先加载下一页，对应 VS Code 的 scm.graph.pageOnScroll
  const loadMoreObserver = new win.IntersectionObserver((entries) => {
    const footerRow = entries.find((entry) => entry.isIntersecting)?.target;
    if (!footerRow || latestRenderState.loadingMore) return;
    const { autoLoadKey } = footerRow.dataset;
    if (autoLoadKey === failedAutoLoadKey) return;
    void deps.onLoadMore().then((loaded) => {
      failedAutoLoadKey = loaded ? null : autoLoadKey;
    });
  }, { root: bodyEl, rootMargin: '0px 0px 100% 0px' });

  doc.addEventListener('pointerdown', (event) => {
    const target = event.target;
    if (!(target instanceof Node)) return;

    if (moreMenuOpen && !moreMenuEl.contains(target) && !toolbarActionsEl.contains(target)) {
      closeMoreMenu();
    }

    if (refMenuOpen && refMenuEl && !refMenuEl.contains(target)) {
      const refTrigger = target instanceof Element ? target.closest('.gw-ref-badge.is-clickable') : null;
      if (!refTrigger) closeRefMenu();
    }

    // 点详情按钮交给按钮自身切换，避免这里先关闭、按钮再打开
    const detailTrigger = target instanceof Element ? target.closest('.gw-commit-detail-btn') : null;
    if (!popoverEl.contains(target) && !detailTrigger) {
      closePopover();
    }
  });

  doc.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      closeMoreMenu();
      closeRefMenu();
      closePopover();
    }
  });

  win.addEventListener('resize', () => {
    closeMoreMenu();
    closeRefMenu();
    repositionPopover();
  });

  const renderToolbar = ({
    activeRepo,
    graphScope,
    branchesOpen = false,
    branchesCount = 0,
    pendingOp,
    t,
  }) => {
    const savedFocus = deps.captureFocus(toolbarActionsEl);
    const fragment = doc.createDocumentFragment();

    const isBare = Boolean(activeRepo?.isBare);
    const isDetached = Boolean(activeRepo?.isDetached);
    const isUnborn = Boolean(activeRepo?.isUnborn);
    const remotes = Array.isArray(activeRepo?.remotes) ? activeRepo.remotes : [];
    const isBusy = Boolean(pendingOp);

    const leftCluster = doc.createElement('div');
    leftCluster.className = 'gw-graph-toolbar-left';

    const branchesBtn = doc.createElement('button');
    branchesBtn.type = 'button';
    branchesBtn.className = branchesOpen
      ? 'gw-action-label gw-graph-branches-btn is-active'
      : 'gw-action-label gw-graph-branches-btn';
    branchesBtn.dataset.testid = 'graph-branches-toggle-btn';
    branchesBtn.dataset.focusId = 'graph-branches-toggle';
    branchesBtn.title = t('graph.branchesToggleTitle');
    branchesBtn.setAttribute('aria-expanded', String(Boolean(branchesOpen)));
    branchesBtn.disabled = !activeRepo;
    const branchesTextEl = doc.createElement('span');
    branchesTextEl.className = 'gw-graph-branches-label';
    branchesTextEl.textContent = branchesCount > 0
      ? t('graph.branchesToggleWithCount', { count: branchesCount })
      : t('graph.branchesToggle');
    branchesBtn.append(
      createIcon(doc, 'gitBranch'),
      branchesTextEl,
      createIcon(doc, branchesOpen ? 'chevronDown' : 'chevronRight'),
    );
    branchesBtn.addEventListener('click', () => {
      deps.onToggleBranchesDrawer?.();
    });
    leftCluster.append(branchesBtn);

    const scopeBtn = doc.createElement('button');
    scopeBtn.type = 'button';
    scopeBtn.className = 'gw-action-label gw-scope-btn';
    scopeBtn.dataset.testid = 'graph-scope-btn';
    scopeBtn.dataset.focusId = 'graph-scope';
    scopeBtn.title = t('graph.scopeToggleTitle');
    scopeBtn.disabled = !activeRepo;
    const scopeTextEl = doc.createElement('span');
    scopeTextEl.className = 'gw-scope-name';
    scopeTextEl.textContent = graphScope === 'all' ? t('graph.scopeAll') : t('graph.scopeAuto');
    scopeBtn.append(scopeTextEl);
    scopeBtn.addEventListener('click', () => {
      deps.onToggleScope(graphScope === 'all' ? 'auto' : 'all');
    });
    leftCluster.append(scopeBtn);
    fragment.append(leftCluster);

    const createToolbarIconBtn = ({ testid, focusId, icon, title, disabled, onClick }) => {
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = 'gw-action-label';
      btn.dataset.testid = testid;
      btn.dataset.focusId = focusId;
      btn.title = title;
      btn.setAttribute('aria-label', title);
      btn.disabled = disabled;
      btn.append(createIcon(doc, icon));
      btn.addEventListener('click', onClick);
      return btn;
    };

    fragment.append(
      createToolbarIconBtn({
        testid: 'graph-go-to-current-btn',
        focusId: 'graph-go-to-current',
        icon: 'target',
        title: t('graph.action.goToCurrent'),
        disabled: !activeRepo?.headOid || isUnborn,
        onClick: () => {
          if (searchQuery) clearSearch();
          if (virtualState?.isVirtualized) {
            const targetItem = virtualState.items.find((item) => item.viewModel?.commit?.sha === activeRepo.headOid);
            if (targetItem) {
              bodyEl.scrollTop = Math.max(0, targetItem.top - COMMIT_ROW_HEIGHT_PX);
              syncVirtualWindow({ force: true });
            }
          }
          const headRow = findCommitRowEl(activeRepo.headOid);
          if (!headRow) {
            // 与提取、刷新等顶栏操作共用标题栏锚点，提示叠进同一栈而不是同位置重叠
            deps.showToast(t('graph.headNotLoaded'), 'info', { anchor: headerEl });
            return;
          }
          headRow.scrollIntoView({ block: 'nearest' });
          headRow.focus();
        },
      }),
      createToolbarIconBtn({
        testid: 'graph-fetch-btn',
        focusId: 'graph-fetch',
        icon: 'repoFetch',
        title: t('graph.action.fetchTitle'),
        disabled: !activeRepo || isBusy,
        onClick: () => {
          if (activeRepo) void deps.onFetch(activeRepo);
        },
      }),
      createToolbarIconBtn({
        testid: 'graph-pull-btn',
        focusId: 'graph-pull',
        icon: 'repoPull',
        title: t('graph.action.pullTitle'),
        disabled: !activeRepo || isBare || isDetached || isUnborn || !activeRepo.upstream || isBusy,
        onClick: () => {
          if (activeRepo) void deps.onPull(activeRepo);
        },
      }),
      createToolbarIconBtn({
        testid: 'graph-push-btn',
        focusId: 'graph-push',
        icon: 'repoPush',
        title: (!activeRepo?.upstream && remotes.length > 0)
          ? t('graph.action.publishTitle')
          : t('graph.action.pushTitle'),
        disabled: !activeRepo || isBare || isDetached || isUnborn || remotes.length === 0 || isBusy,
        onClick: () => {
          if (activeRepo) deps.onPushOrPublish(activeRepo);
        },
      }),
      createToolbarIconBtn({
        testid: 'graph-refresh-btn',
        focusId: 'graph-refresh',
        icon: 'refresh',
        title: t('graph.action.refreshTitle'),
        disabled: !activeRepo || isBusy,
        onClick: () => {
          void deps.onRefresh();
        },
      }),
    );

    const moreBtn = createToolbarIconBtn({
      testid: 'graph-more-btn',
      focusId: 'graph-more',
      icon: 'ellipsis',
      title: t('graph.action.more'),
      disabled: false,
      onClick: () => {
        if (moreMenuOpen) {
          closeMoreMenu();
        } else {
          moreMenuOpen = true;
          renderMoreMenu(moreBtn, t);
        }
      },
    });
    moreBtn.setAttribute('aria-haspopup', 'menu');
    moreBtn.setAttribute('aria-expanded', String(moreMenuOpen));
    fragment.append(moreBtn);

    toolbarActionsEl.replaceChildren(fragment);
    deps.restoreFocus(toolbarActionsEl, savedFocus);
  };

  const renderQuietRow = (placeholder, text, className) => {
    const rowEl = doc.createElement('div');
    rowEl.className = className;
    const spacerEl = doc.createElement('span');
    spacerEl.className = 'gw-tree-indent';
    const textEl = doc.createElement('span');
    textEl.className = 'gw-quiet-row-text';
    textEl.textContent = text;
    rowEl.append(renderGraphSvg(placeholder, 'gw-graph-placeholder'), spacerEl, textEl);
    return rowEl;
  };

  const renderCommitFiles = (viewModel, t) => {
    const { commit } = viewModel;
    const filesWrap = doc.createElement('div');
    filesWrap.className = 'gw-commit-files';
    filesWrap.dataset.testid = 'commit-files';
    filesWrap.dataset.commitSha = commit.sha;

    const placeholder = computeCommitFilesPlaceholder(viewModel);
    const detailKey = detailKeyOf(viewModel);
    const detail = detailStore.details.get(detailKey);
    const detailErr = detailStore.detailErrors.get(detailKey);

    if (detailStore.loadingDetails.has(detailKey) && !detail) {
      filesWrap.append(renderQuietRow(placeholder, t('graph.loadingDetail'), 'gw-commit-file-loading'));
      return filesWrap;
    }
    if (detailErr && !detail) {
      filesWrap.append(renderQuietRow(placeholder, detailErr, 'gw-commit-file-empty'));
      return filesWrap;
    }
    if (!detail?.files || detail.files.length === 0) {
      filesWrap.append(renderQuietRow(placeholder, t('graph.emptyFiles'), 'gw-commit-file-empty'));
      return filesWrap;
    }

    const activeRepo = latestRenderState?.activeRepo ?? null;
    const pendingOp = latestRenderState?.pendingOp ?? null;
    const canIgnore = Boolean(activeRepo && !activeRepo.isBare && typeof deps.onRequestIgnore === 'function');

    for (const file of detail.files) {
      const exists = file.existsInWorktree !== false;
      const itemWrap = doc.createElement('div');
      itemWrap.className = exists ? 'gw-commit-file-item' : 'gw-commit-file-item is-missing';

      const fileBtn = doc.createElement('button');
      fileBtn.type = 'button';
      fileBtn.className = exists ? 'gw-commit-file-row' : 'gw-commit-file-row is-missing';
      fileBtn.dataset.testid = 'commit-file-row';
      fileBtn.dataset.filePath = file.path;
      fileBtn.dataset.focusId = `commit-file:${commit.sha}:${file.path}`;
      fileBtn.disabled = !exists;
      if (!exists) {
        fileBtn.setAttribute('aria-disabled', 'true');
        fileBtn.title = t('graph.deletedFileDisabled');
      } else {
        fileBtn.title = file.origPath ? `${file.origPath} → ${file.path}` : file.path;
        fileBtn.addEventListener('click', () => deps.onOpenFile(file, fileBtn));
      }

      const indentEl = doc.createElement('span');
      indentEl.className = 'gw-tree-indent';
      indentEl.setAttribute('aria-hidden', 'true');

      const status = formatFileStatus(file.status);
      const badge = doc.createElement('span');
      badge.className = `gw-status-badge ${status.className}`;
      badge.textContent = status.code;

      fileBtn.append(
        renderGraphSvg(placeholder, 'gw-graph-placeholder'),
        indentEl,
        createFileIcon(doc, file.path),
        deps.createSplitPath(file.path, file.origPath),
        badge,
      );
      itemWrap.append(fileBtn);

      if (canIgnore) {
        const ignoreBtn = doc.createElement('button');
        ignoreBtn.type = 'button';
        ignoreBtn.className = 'gw-icon-btn gw-commit-file-ignore-btn';
        ignoreBtn.dataset.testid = 'commit-file-ignore-btn';
        ignoreBtn.dataset.filePath = file.path;
        ignoreBtn.title = t('ignore.actionTitle');
        ignoreBtn.setAttribute('aria-label', t('ignore.actionTitle'));
        ignoreBtn.disabled = Boolean(pendingOp);
        ignoreBtn.append(createIcon(doc, 'ban'));
        ignoreBtn.addEventListener('click', (event) => {
          event.stopPropagation();
          if (latestRenderState?.pendingOp) return;
          deps.onRequestIgnore({
            repo: activeRepo,
            filePath: file.path,
            tracked: true,
            source: 'graph',
            anchorEl: ignoreBtn,
          });
        });
        itemWrap.append(ignoreBtn);

        itemWrap.addEventListener('contextmenu', (event) => {
          if (latestRenderState?.pendingOp) return;
          event.preventDefault();
          event.stopPropagation();
          deps.onRequestIgnore({
            repo: activeRepo,
            filePath: file.path,
            tracked: true,
            source: 'graph',
            anchorEl: itemWrap,
            clientX: event.clientX,
            clientY: event.clientY,
          });
        });
      }

      filesWrap.append(itemWrap);
    }
    return filesWrap;
  };

  // 虚拟行的标题与作者同 VS Code：标题是「传入/传出的更改」，作者位置显示上游或当前分支名
  const resolveRowLabel = (viewModel, activeRepo, t) => {
    if (viewModel.kind === 'outgoing-changes') return { subject: t('graph.outgoingChanges'), author: activeRepo.branch ?? '' };
    if (viewModel.kind === 'incoming-changes') return { subject: t('graph.incomingChanges'), author: activeRepo.upstream ?? '' };
    return { subject: viewModel.commit.subject || '', author: viewModel.commit.authorName || '' };
  };

  const renderCommitRow = (viewModel, activeRepo, t, { pendingOp = null, changes = null } = {}) => {
    const { commit } = viewModel;
    const isExpanded = expandedCommits.has(commit.sha);
    const isCurrent = viewModel.kind === 'HEAD';
    const { subject, author } = resolveRowLabel(viewModel, activeRepo, t);

    const rowEl = doc.createElement('div');
    rowEl.className = 'gw-commit-row';
    rowEl.classList.toggle('is-expanded', isExpanded);
    rowEl.classList.toggle('is-current', isCurrent);
    rowEl.classList.toggle('is-changes-node', isChangesNode(viewModel));
    rowEl.classList.toggle('is-popover-active', popoverSha === commit.sha);
    rowEl.tabIndex = 0;
    rowEl.setAttribute('role', 'listitem');
    rowEl.setAttribute('aria-expanded', String(isExpanded));
    rowEl.dataset.testid = 'commit-row';
    rowEl.dataset.commitSha = commit.sha;
    rowEl.dataset.focusId = `commit:${commit.sha}`;
    // 只写 aria-label 不写 title：详情由行尾按钮打开，原生 tooltip 只会重复一遍标题
    rowEl.setAttribute('aria-label', isChangesNode(viewModel)
      ? `${subject} ${author}`.trim()
      : `${commit.shortSha || commit.sha.slice(0, 7)} ${subject}`.trim());

    const graphContainerEl = doc.createElement('span');
    graphContainerEl.className = 'gw-graph-container';
    graphContainerEl.append(renderGraphSvg(computeHistoryItemGraph(viewModel), 'gw-graph'));

    const labelEl = doc.createElement('span');
    labelEl.className = 'gw-commit-label';
    const subjectEl = doc.createElement('span');
    subjectEl.className = 'gw-commit-subject';
    subjectEl.textContent = subject;
    const authorEl = doc.createElement('span');
    authorEl.className = 'gw-commit-author';
    authorEl.textContent = author;
    labelEl.append(subjectEl, authorEl);

    rowEl.append(graphContainerEl, labelEl);

    const badges = groupHistoryItemBadges(viewModel.references);
    if (badges.length > 0) {
      const refsWrap = doc.createElement('div');
      refsWrap.className = 'gw-commit-refs';
      const commitRefs = Array.isArray(commit.refs) ? commit.refs : [];
      for (const badge of badges) {
        const matchedRefs = isChangesNode(viewModel)
          ? []
          : resolveRefsForBadge(badge, commitRefs, viewModel.references);
        refsWrap.append(createRefBadge(badge, {
          matchedRefs,
          commit,
          state: latestRenderState,
        }));
      }
      rowEl.append(refsWrap);
    }

    rowEl.addEventListener('click', () => {
      void toggleCommitExpand(commit.sha);
    });

    // 虚拟行没有提交详情与 Cherry-pick，同 VS Code 不提供悬浮卡
    if (isChangesNode(viewModel)) return rowEl;

    const actionsWrap = doc.createElement('div');
    actionsWrap.className = 'gw-commit-row-actions';

    const effectiveRepo = activeRepo && changes
      ? {
        ...activeRepo,
        conflictedCount: Math.max(
          Number(activeRepo.conflictedCount ?? 0),
          Number(changes?.conflicted?.length ?? 0),
        ),
      }
      : activeRepo;
    const cpState = canCherryPickCommit(commit, effectiveRepo);
    const cherryPickBtn = doc.createElement('button');
    cherryPickBtn.type = 'button';
    cherryPickBtn.className = 'gw-icon-btn gw-commit-cherry-pick-btn';
    cherryPickBtn.dataset.testid = 'commit-cherry-pick-btn';
    cherryPickBtn.dataset.focusId = `commit-cherry-pick:${commit.sha}`;
    cherryPickBtn.disabled = !cpState.allowed || Boolean(pendingOp);
    cherryPickBtn.title = cpState.allowed ? t('cherryPick.actionDetail') : t(cpState.reasonKey);
    cherryPickBtn.setAttribute('aria-label', cherryPickBtn.title);
    cherryPickBtn.append(createIcon(doc, 'cherryPick'));
    cherryPickBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      if (!cpState.allowed || Boolean(pendingOp)) return;
      deps.onCherryPick?.(commit);
    });

    const detailBtn = doc.createElement('button');
    detailBtn.type = 'button';
    detailBtn.className = 'gw-icon-btn gw-commit-detail-btn';
    detailBtn.classList.toggle('is-active', popoverSha === commit.sha);
    detailBtn.dataset.testid = 'commit-detail-btn';
    detailBtn.dataset.focusId = `commit-detail:${commit.sha}`;
    detailBtn.title = t('graph.openDetailCard');
    detailBtn.setAttribute('aria-label', t('graph.openDetailCard'));
    detailBtn.append(createIcon(doc, 'info'));
    detailBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      togglePopover(commit.sha);
    });

    actionsWrap.append(cherryPickBtn, detailBtn);
    rowEl.append(actionsWrap);
    return rowEl;
  };

  const renderListFooter = ({ graph, allCommits, lastViewModel, loadingMore, autoLoadKey, t }) => {
    const reachedSoftLimit = Boolean(graph?.reachedSoftLimit) || allCommits.length >= GRAPH_HARD_SOFT_LIMIT;
    if (reachedSoftLimit) {
      const noticeEl = doc.createElement('div');
      noticeEl.className = 'gw-soft-limit-notice';
      noticeEl.dataset.testid = 'graph-soft-limit-notice';
      noticeEl.textContent = t('graph.softLimitNotice');
      return noticeEl;
    }
    if (!graph?.hasMore) return null;

    const rowEl = doc.createElement('div');
    rowEl.className = 'gw-load-more-row';
    if (autoLoadKey) rowEl.dataset.autoLoadKey = autoLoadKey;
    const placeholder = computeGraphPlaceholder(lastViewModel.outputSwimlanes);
    const loadMoreBtn = doc.createElement('button');
    loadMoreBtn.type = 'button';
    loadMoreBtn.className = 'gw-load-more-btn';
    loadMoreBtn.dataset.testid = 'graph-load-more-btn';
    loadMoreBtn.dataset.focusId = 'graph-load-more';
    loadMoreBtn.disabled = Boolean(loadingMore);
    const labelEl = doc.createElement('span');
    labelEl.textContent = loadingMore ? t('graph.loadingMore') : t('graph.loadMore');
    loadMoreBtn.append(createIcon(doc, 'foldDown'), labelEl);
    loadMoreBtn.addEventListener('click', () => {
      void deps.onLoadMore().then((loaded) => {
        if (loaded) failedAutoLoadKey = null;
      });
    });
    rowEl.append(renderGraphSvg(placeholder, 'gw-graph-placeholder is-fading'), loadMoreBtn);
    return rowEl;
  };

  const getExpandedRowCount = (viewModel) => {
    const key = detailKeyOf(viewModel);
    const detail = detailStore.details.get(key);
    if (detail?.files && detail.files.length > 0) {
      return detail.files.length;
    }
    return 1;
  };

  const buildCommitListSignature = (state, normalizedQuery) => {
    const { activeRepo, graph, graphScope, loadingMore, pendingOp, locale, changes } = state;
    if (!activeRepo) return `empty:${locale}`;
    if (activeRepo.isUnborn) return `unborn:${activeRepo.id}:${activeRepo.worktreePath ?? ''}:${locale}`;
    return JSON.stringify([
      activeRepo.id ?? '',
      activeRepo.worktreePath ?? '',
      activeRepo.headOid ?? '',
      activeRepo.branch ?? '',
      activeRepo.upstream ?? '',
      Boolean(activeRepo.isDetached),
      Boolean(activeRepo.isBare),
      Number(changes?.conflicted?.length ?? 0),
      graphScope ?? 'auto',
      graph?.mergeBase ?? null,
      Boolean(graph?.hasMore),
      Boolean(graph?.reachedSoftLimit),
      graph?.commits?.length ?? 0,
      graph?.commits?.[0]?.sha ?? '',
      graph?.commits?.at?.(-1)?.sha ?? '',
      normalizedQuery,
      expandedVersion,
      detailVersion,
      Boolean(loadingMore),
      pendingOp ?? '',
      locale ?? '',
      Boolean(state.branchesOpen),
      Number(state.branchesCount ?? 0),
    ]);
  };

  const renderCommitList = (state) => {
    const { activeRepo, graph, graphScope, loadingMore, t } = state;
    const normalizedQuery = searchQuery.trim().toLowerCase();
    const signature = buildCommitListSignature(state, normalizedQuery);
    const commitsRef = Array.isArray(graph?.commits) ? graph.commits : null;
    if (signature === lastListSignature && commitsRef === cachedVmRef) {
      return;
    }
    lastListSignature = signature;

    const savedFocus = deps.captureFocus(bodyEl);
    loadMoreObserver.disconnect();

    if (!activeRepo) {
      closePopover();
      latestViewModelBySha = new Map();
      virtualState = null;
      cachedVmRef = null;
      cachedVmKey = null;
      cachedViewModels = [];
      bodyEl.replaceChildren();
      return;
    }

    if (activeRepo.isUnborn) {
      closePopover();
      latestViewModelBySha = new Map();
      virtualState = null;
      cachedVmRef = null;
      cachedVmKey = null;
      cachedViewModels = [];
      const unbornEl = doc.createElement('div');
      unbornEl.className = 'gw-quiet-empty';
      unbornEl.dataset.testid = 'graph-unborn-empty';
      unbornEl.textContent = t('repo.unbornNotice');
      bodyEl.replaceChildren(unbornEl);
      return;
    }

    const allCommits = commitsRef ?? [];
    const currentRefId = activeRepo.branch && !activeRepo.isDetached ? `refs/heads/${activeRepo.branch}` : null;
    const remoteRefId = activeRepo.upstream ? `refs/remotes/${activeRepo.upstream}` : null;
    const effectiveMergeBase = normalizedQuery ? null : (graph?.mergeBase ?? null);
    const vmKey = JSON.stringify([
      activeRepo.headOid ?? '',
      currentRefId ?? '',
      remoteRefId ?? '',
      graphScope ?? 'auto',
      effectiveMergeBase ?? '',
      normalizedQuery,
      allCommits.length,
      allCommits[0]?.sha ?? '',
      allCommits.at?.(-1)?.sha ?? '',
    ]);

    let viewModels;
    if (cachedVmRef === commitsRef && cachedVmKey === vmKey) {
      viewModels = cachedViewModels;
    } else {
      const matchedCommits = normalizedQuery
        ? allCommits.filter((commit) => matchesSearchQuery(commit, normalizedQuery))
        : allCommits;

      if (matchedCommits.length === 0) {
        closePopover();
        latestViewModelBySha = new Map();
        virtualState = null;
        cachedVmRef = commitsRef;
        cachedVmKey = vmKey;
        cachedViewModels = [];
        const emptyEl = doc.createElement('div');
        emptyEl.className = 'gw-quiet-empty';
        emptyEl.dataset.testid = normalizedQuery ? 'graph-search-empty' : 'graph-empty';
        emptyEl.textContent = normalizedQuery ? t('graph.search.noMatches') : t('graph.empty');
        bodyEl.replaceChildren(emptyEl);
        return;
      }

      // 搜索结果只连接结果集内部的父子关系，否则每个被滤掉的父提交都会留下一条贯穿到底的泳道
      let visibleCommits = matchedCommits;
      if (normalizedQuery) {
        const visibleShas = new Set(matchedCommits.map((commit) => commit.sha));
        visibleCommits = matchedCommits.map((commit) => ({
          ...commit,
          parents: commit.parents.filter((parentSha) => visibleShas.has(parentSha)),
        }));
      }

      viewModels = toHistoryItemViewModels(visibleCommits, {
        headSha: activeRepo.headOid ?? null,
        currentRefId,
        remoteRefId,
        colorMap: buildRefColorMap({ currentRefId, remoteRefId, scope: graphScope, commits: visibleCommits }),
        // 搜索结果的父子关系已被截断，合并基与 HEAD 之间的连线不成立，此时不显示虚拟行
        mergeBase: effectiveMergeBase,
      });
      cachedVmRef = commitsRef;
      cachedVmKey = vmKey;
      cachedViewModels = viewModels;
      latestViewModelBySha = new Map(viewModels.map((viewModel) => [viewModel.commit.sha, viewModel]));
    }

    if (viewModels.length === 0) {
      closePopover();
      virtualState = null;
      const emptyEl = doc.createElement('div');
      emptyEl.className = 'gw-quiet-empty';
      emptyEl.dataset.testid = normalizedQuery ? 'graph-search-empty' : 'graph-empty';
      emptyEl.textContent = normalizedQuery ? t('graph.search.noMatches') : t('graph.empty');
      bodyEl.replaceChildren(emptyEl);
      return;
    }

    const layout = computeGraphVirtualLayout(viewModels, expandedCommits, getExpandedRowCount);
    const isVirtualized = layout.totalVisualRows > GRAPH_VIRTUAL_THRESHOLD;

    const listEl = doc.createElement('div');
    listEl.className = 'gw-commit-list gw-clip-focus';
    listEl.dataset.testid = 'graph-commit-list';
    listEl.dataset.totalCount = String(viewModels.length);
    listEl.dataset.virtualized = String(isVirtualized);
    listEl.setAttribute('role', 'list');
    listEl.tabIndex = -1;

    const topSpacerEl = doc.createElement('div');
    topSpacerEl.className = 'gw-list-spacer';
    topSpacerEl.setAttribute('aria-hidden', 'true');
    const bottomSpacerEl = topSpacerEl.cloneNode();

    const nextVirtualState = {
      listEl,
      topSpacerEl,
      bottomSpacerEl,
      items: layout.items,
      totalHeight: layout.totalHeight,
      isVirtualized,
      renderedNodes: new Map(),
      start: 0,
      end: 0,
      activeRepo,
      pendingOp: state.pendingOp,
      changes: state.changes,
      t,
    };
    virtualState = nextVirtualState;

    if (isVirtualized) {
      listEl.append(topSpacerEl, bottomSpacerEl);
      bottomSpacerEl.style.height = `${layout.totalHeight}px`;
    } else {
      const frag = doc.createDocumentFragment();
      for (let i = 0; i < layout.items.length; i += 1) {
        const bundle = renderItemNodes(nextVirtualState, i);
        nextVirtualState.renderedNodes.set(i, bundle);
        frag.append(bundle.rowEl);
        if (bundle.filesEl) frag.append(bundle.filesEl);
      }
      nextVirtualState.start = 0;
      nextVirtualState.end = layout.items.length;
      listEl.append(frag);
    }

    const footerEl = renderListFooter({
      graph,
      allCommits,
      lastViewModel: viewModels.at(-1),
      loadingMore,
      // 搜索结果短，「加载更多」行一出现就在可视区内，自动加载会一页页拉到软上限；搜索期间只能手动加载
      autoLoadKey: normalizedQuery ? null : `${activeRepo.id}:${graphScope}:${allCommits.length}`,
      t,
    });
    bodyEl.replaceChildren(...(footerEl ? [listEl, footerEl] : [listEl]));
    if (isVirtualized) {
      syncVirtualWindow({ force: true });
    }
    deps.restoreFocus(bodyEl, savedFocus);
    if (footerEl?.dataset.autoLoadKey) loadMoreObserver.observe(footerEl);

    if (popoverSha) renderPopover(popoverSha);
  };

  const render = (state) => {
    latestRenderState = state;
    const { t } = state;

    if (sectionTitleEl) sectionTitleEl.textContent = t('section.graph');
    searchInputEl.placeholder = t('graph.search.placeholder');
    searchInputEl.setAttribute('aria-label', t('graph.search.inputAria'));
    searchClearBtn.title = t('graph.search.clear');
    searchClearBtn.setAttribute('aria-label', t('graph.search.clear'));
    searchBarEl.classList.toggle('hidden', !searchVisible);

    renderToolbar(state);
    renderCommitList(state);
  };

  const syncViewport = () => {
    if (virtualState?.isVirtualized) {
      syncVirtualWindow({ force: true });
    }
  };

  const clearDetailCache = () => {
    detailStore = createDetailStore();
    expandedCommits.clear();
    expandedVersion += 1;
    detailVersion += 1;
    lastListSignature = null;
    closePopover();
  };

  /**
   * 切换到另一个仓库或 Worktree 时、渲染新快照之前调用：清空提交详情缓存并收起展开的提交、关闭详情卡，
   * 图表回到顶部，释放图表里的键盘焦点。各 Worktree 的提交相同，不释放焦点会按 sha 还原到原来那一行，下一次按键又把图表滚回去。
   */
  const handleWorktreeSwitch = () => {
    clearDetailCache();
    cachedVmRef = null;
    cachedVmKey = null;
    cachedViewModels = [];
    virtualState = null;
    bodyEl.scrollTop = 0;
    if (bodyEl.contains(doc.activeElement)) doc.activeElement.blur();
  };

  const closeOverlays = () => {
    closeMoreMenu();
    closeRefMenu();
    closePopover();
  };

  return {
    render,
    syncViewport,
    clearDetailCache,
    handleWorktreeSwitch,
    closeOverlays,
  };
};
