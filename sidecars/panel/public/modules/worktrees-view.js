/**
 * V2 智能折叠多 Worktree 态势条视图组件（A + C 融合核心）。
 * 单 Worktree 自动隐藏（0px）；多 Worktree 展示 28px 可折叠汇总栏与紧凑双行条目，
 * 支持切换查看视角、独立于主状态的 `+N 待合并` 与 `↗ 合并`、安全 `✕ 清理` 以及标题栏 `Prune`。
 * 严格零 innerHTML，仅允许顶层具名 import/export 以兼容 public-bundle.mjs 经典脚本装配。
 */

import { formatRelativeTime } from './i18n.js';
import { createIcon } from './icons.js';

const toTimestampSec = (raw) => {
  if (!Number.isFinite(raw) || raw <= 0) return null;
  return raw >= 1e12 ? Math.floor(raw / 1000) : Math.floor(raw);
};

/**
 * 纯函数：计算 Worktree 态势条是否可见、聚合计数与摘要文案。
 *
 * @param {Array<Record<string, any>> | null | undefined} worktrees 同仓全部 Worktree 汇总列表
 * @param {(key: string, params?: Record<string, unknown>) => string} t 翻译函数
 * @returns {{
 *   visible: boolean,
 *   total: number,
 *   unmergedCount: number,
 *   cleanableCount: number,
 *   prunableCount: number,
 *   summaryText: string
 * }} 汇总栏描述对象（无副作用）
 */
export const describeWorktreeSummaryBar = (worktrees, t) => {
  const list = Array.isArray(worktrees) ? worktrees : [];
  const total = list.length;
  const visible = total > 1;
  const unmergedCount = list.filter((wt) => Number(wt?.unmergedCommits ?? 0) > 0).length;
  const cleanableCount = list.filter((wt) => wt?.status === 'safe_to_clean').length;
  const prunableCount = list.filter((wt) => Boolean(wt?.prunable || wt?.status === 'prunable')).length;
  const committableDirtyCount = list.filter((wt) => (
    !wt?.prunable
    && wt?.status !== 'prunable'
    && wt?.status !== 'conflicted'
    && !wt?.isDetached
    && !wt?.inProgressOp
    && Number(wt?.conflictedCount ?? 0) === 0
    && Number(wt?.dirtyCount ?? 0) > 0
  )).length;

  const parts = [t('worktrees.summary', { count: total })];
  if (unmergedCount > 0) parts.push(t('worktrees.unmergedSummary', { count: unmergedCount }));
  if (cleanableCount > 0) parts.push(t('worktrees.cleanableSummary', { count: cleanableCount }));
  if (prunableCount > 0) parts.push(t('worktrees.prunableSummary', { count: prunableCount }));

  return {
    visible,
    total,
    unmergedCount,
    cleanableCount,
    prunableCount,
    committableDirtyCount,
    summaryText: parts.join(' · '),
  };
};

const resolveStatusPill = (wt, t) => {
  switch (wt.status) {
    case 'prunable':
      return { status: 'prunable', tone: 'danger', label: t('worktrees.status.prunable') };
    case 'conflicted':
      return { status: 'conflicted', tone: 'danger', label: t('worktrees.status.conflicted') };
    case 'main':
      return { status: 'main', tone: 'neutral', label: t('worktrees.status.main') };
    case 'active_dirty':
      return {
        status: 'active_dirty',
        tone: 'info',
        label: t('worktrees.status.active_dirty', { count: Math.max(0, Number(wt.dirtyCount ?? 0) || 0) }),
      };
    case 'unmerged':
      return {
        status: 'unmerged',
        tone: 'warning',
        label: t('worktrees.status.unmerged', { count: Math.max(0, Number(wt.unmergedCommits ?? 0) || 0) }),
      };
    case 'unpushed':
      return {
        status: 'unpushed',
        tone: 'warning',
        label: t('worktrees.status.unpushed', { count: Math.max(0, Number(wt.ahead ?? 0) || 0) }),
      };
    case 'safe_to_clean':
      return { status: 'safe_to_clean', tone: 'success', label: t('worktrees.status.safe_to_clean') };
    default:
      if (wt.isConversation) {
        return { status: 'clean_active', tone: 'info', label: t('worktrees.status.clean_conversation') };
      }
      if (wt.isLocked) {
        return { status: 'clean_active', tone: 'neutral', label: t('worktrees.status.clean_locked') };
      }
      return { status: 'clean_active', tone: 'neutral', label: t('worktrees.status.clean_active') };
  }
};

const resolveDisabledRemoveReason = (wt, t) => {
  if (wt.canRemove) return null;
  if (wt.prunable || wt.status === 'prunable') return t('worktrees.cannotRemovePrunable');
  if (wt.isMain) return t('worktrees.cannotRemoveMain');
  if (wt.isConversation) return t('worktrees.cannotRemoveConversation');
  if (wt.isLocked) return t('worktrees.cannotRemoveLocked');
  if ((Number(wt.dirtyCount ?? 0) > 0) || (Number(wt.conflictedCount ?? 0) > 0) || wt.inProgressOp) {
    return t('worktrees.cannotRemoveDirty');
  }
  if (wt.unmergedCommits === null || wt.isMergedIntoBase === null) {
    return t('worktrees.cannotRemoveNoBase');
  }
  if (Number(wt.unmergedCommits ?? 0) > 0 || wt.isMergedIntoBase === false) {
    return t('worktrees.cannotRemoveUnmerged');
  }
  if (Number(wt.ahead ?? 0) > 0) {
    return t('worktrees.cannotRemoveUnpushed');
  }
  return t('worktrees.cannotRemoveNoBase');
};

/**
 * 纯函数：计算单个 Worktree 条目的主状态胶囊、脏态补充 `+N 待合并` 徽标、快捷操作显隐与不可移除提示。
 *
 * @param {Record<string, any>} wt Worktree 汇总对象
 * @param {(key: string, params?: Record<string, unknown>) => string} t 翻译函数
 * @returns {{
 *   displayName: string,
 *   roleBadge: { kind: 'main-conversation' | 'main' | 'conversation', label: string } | null,
 *   statusPill: { status: string, tone: 'neutral' | 'info' | 'warning' | 'success' | 'danger', label: string },
 *   unmergedSupplement: string | null,
 *   unmergedCommits: number | null,
 *   showMergeBtn: boolean,
 *   showCleanBtn: boolean,
 *   disabledRemoveReason: string | null,
 *   upstreamLabel: string | null,
 *   isLocked: boolean,
 *   isPrunable: boolean
 * }} Worktree 行渲染描述对象（无副作用）
 */
export const describeWorktreeRow = (wt, t) => {
  const isPrunable = Boolean(wt?.prunable || wt?.status === 'prunable');
  const displayName = wt?.branch || (wt?.headOid ? String(wt.headOid).slice(0, 8) : t('worktrees.detachedHead'));

  let roleBadge = null;
  if (wt?.isMain && wt?.isConversation) {
    roleBadge = { kind: 'main-conversation', label: t('worktrees.badgeMainConversation') };
  } else if (wt?.isMain) {
    roleBadge = { kind: 'main', label: t('worktrees.badgeMain') };
  } else if (wt?.isConversation) {
    roleBadge = { kind: 'conversation', label: t('worktrees.badgeConversation') };
  }

  const statusPill = resolveStatusPill(wt ?? {}, t);
  const rawUnmerged = wt?.unmergedCommits;
  const unmergedNum = typeof rawUnmerged === 'number' && Number.isFinite(rawUnmerged) ? rawUnmerged : null;
  const hasUnmerged = unmergedNum !== null && unmergedNum > 0;
  const unmergedSupplement = !isPrunable && wt?.status !== 'unmerged' && hasUnmerged
    ? t('worktrees.unmergedExtra', { count: unmergedNum })
    : null;

  const showMergeBtn = Boolean(!wt?.isSelected && !isPrunable && wt?.branch && hasUnmerged);
  const showCleanBtn = Boolean(wt?.status === 'safe_to_clean' && wt?.canRemove);
  const disabledRemoveReason = resolveDisabledRemoveReason(wt ?? {}, t);

  const behind = Math.max(0, Number(wt?.behind ?? 0) || 0);
  const ahead = Math.max(0, Number(wt?.ahead ?? 0) || 0);
  const upstreamParts = [
    ...(behind > 0 ? [`↓${behind}`] : []),
    ...(ahead > 0 ? [`↑${ahead}`] : []),
  ];
  const upstreamLabel = wt?.upstream && upstreamParts.length > 0 ? upstreamParts.join(' ') : null;

  return {
    displayName,
    roleBadge,
    statusPill,
    unmergedSupplement,
    unmergedCommits: unmergedNum,
    showMergeBtn,
    showCleanBtn,
    disabledRemoveReason,
    upstreamLabel,
    isLocked: Boolean(wt?.isLocked),
    isPrunable,
  };
};

/**
 * 创建智能折叠多 Worktree 态势条视图控制器。
 *
 * @param {{
 *   sectionEl: HTMLElement,
 *   bodyEl: HTMLElement,
 *   collapseBtnEl?: HTMLButtonElement,
 *   chevronEl?: HTMLElement,
 *   titleEl?: HTMLElement,
 *   batchCommitBtnEl?: HTMLButtonElement | null,
 *   pruneBtnEl?: HTMLButtonElement
 * }} elements 区域外壳、标题栏元素与列表容器
 * @param {{
 *   onSelect?: (worktreePath: string) => void,
 *   onMerge?: (wt: Record<string, any>) => void,
 *   onRemove?: (wt: Record<string, any>) => void,
 *   onPrune?: () => void,
 *   onBatchCommit?: (anchorEl: HTMLElement) => void,
 *   onToggleCollapse?: (collapsed: boolean) => void
 * }} [deps={}] 交互回调
 * @returns {{ render: (state: Record<string, any>) => void }} 视图控制接口
 */
export const createWorktreesView = (elements, deps = {}) => {
  const { sectionEl, bodyEl } = elements;
  const doc = sectionEl.ownerDocument;
  let collapsedState = false;
  let latestState = null;

  let collapseBtnEl = elements.collapseBtnEl ?? null;
  let chevronEl = elements.chevronEl ?? null;
  let titleEl = elements.titleEl ?? null;
  let batchCommitBtnEl = elements.batchCommitBtnEl ?? null;
  let pruneBtnEl = elements.pruneBtnEl ?? null;

  if (!collapseBtnEl || !titleEl || !chevronEl || !pruneBtnEl) {
    const headerEl = doc.createElement('div');
    headerEl.className = 'gw-worktrees-header';

    collapseBtnEl = doc.createElement('button');
    collapseBtnEl.type = 'button';
    collapseBtnEl.className = 'gw-worktrees-toggle';
    collapseBtnEl.dataset.testid = 'worktrees-toggle-btn';

    chevronEl = doc.createElement('span');
    chevronEl.className = 'gw-chevron';
    chevronEl.setAttribute('aria-hidden', 'true');

    titleEl = doc.createElement('span');
    titleEl.className = 'gw-worktrees-title';
    titleEl.dataset.testid = 'worktrees-summary-text';

    collapseBtnEl.append(chevronEl, titleEl);

    const actionsWrap = doc.createElement('div');
    actionsWrap.className = 'gw-worktrees-actions';

    batchCommitBtnEl = doc.createElement('button');
    batchCommitBtnEl.type = 'button';
    batchCommitBtnEl.className = 'gw-worktrees-action-btn hidden';
    batchCommitBtnEl.dataset.testid = 'worktrees-batch-commit-btn';

    pruneBtnEl = doc.createElement('button');
    pruneBtnEl.type = 'button';
    pruneBtnEl.className = 'gw-worktrees-prune-btn hidden';
    pruneBtnEl.dataset.testid = 'worktrees-prune-btn';

    actionsWrap.append(batchCommitBtnEl, pruneBtnEl);
    headerEl.append(collapseBtnEl, actionsWrap);
    bodyEl.before(headerEl);
  }

  collapseBtnEl.addEventListener('click', () => {
    const nextCollapsed = !collapsedState;
    collapsedState = nextCollapsed;
    deps.onToggleCollapse?.(nextCollapsed);
    if (latestState) render({ ...latestState, collapsed: nextCollapsed });
  });

  if (batchCommitBtnEl) {
    batchCommitBtnEl.addEventListener('click', (event) => {
      event.stopPropagation();
      deps.onBatchCommit?.(batchCommitBtnEl);
    });
  }

  pruneBtnEl.addEventListener('click', (event) => {
    event.stopPropagation();
    deps.onPrune?.();
  });

  const createRow = ({ wt, index, total, locale, pendingOp, nowMs, t }) => {
    const desc = describeWorktreeRow(wt, t);
    const busy = Boolean(pendingOp);
    const isSelected = Boolean(wt.isSelected);

    const rowEl = doc.createElement('div');
    rowEl.className = 'gw-wt-row';
    if (isSelected) rowEl.classList.add('is-selected');
    if (desc.isPrunable) rowEl.classList.add('is-prunable');
    rowEl.tabIndex = 0;
    rowEl.setAttribute('role', 'option');
    rowEl.setAttribute('aria-selected', String(isSelected));
    rowEl.setAttribute('aria-posinset', String(index + 1));
    rowEl.setAttribute('aria-setsize', String(total));
    rowEl.dataset.testid = 'worktree-row';
    rowEl.dataset.worktreePath = wt.path;
    rowEl.dataset.worktreeStatus = desc.statusPill.status;
    rowEl.title = desc.disabledRemoveReason ? `${wt.path}\n${desc.disabledRemoveReason}` : wt.path;

    const topLine = doc.createElement('div');
    topLine.className = 'gw-wt-row-top';

    const nameGroup = doc.createElement('div');
    nameGroup.className = 'gw-wt-name-group';

    const dotEl = doc.createElement('span');
    dotEl.className = isSelected ? 'gw-wt-dot is-selected' : 'gw-wt-dot';
    dotEl.setAttribute('aria-hidden', 'true');

    const nameEl = doc.createElement('span');
    nameEl.className = 'gw-wt-name';
    nameEl.textContent = desc.displayName;
    nameGroup.append(dotEl, nameEl);

    if (desc.roleBadge) {
      const roleEl = doc.createElement('span');
      roleEl.className = `gw-pill gw-wt-role is-${desc.roleBadge.kind}`;
      roleEl.textContent = desc.roleBadge.label;
      nameGroup.append(roleEl);
    }

    if (desc.isLocked) {
      const lockIcon = createIcon(doc, 'lock', 'gw-wt-lock-icon');
      lockIcon.setAttribute('aria-label', t('worktrees.badgeLocked'));
      nameGroup.append(lockIcon);
    }

    const pillEl = doc.createElement('span');
    pillEl.className = `gw-pill gw-wt-status is-${desc.statusPill.tone}`;
    pillEl.textContent = desc.statusPill.label;

    const actionsEl = doc.createElement('div');
    actionsEl.className = 'gw-wt-actions';
    actionsEl.append(pillEl);

    if (desc.showMergeBtn) {
      const mergeBtn = doc.createElement('button');
      mergeBtn.type = 'button';
      mergeBtn.className = 'gw-wt-action-btn is-merge';
      mergeBtn.dataset.testid = 'worktree-merge-btn';
      mergeBtn.title = t('worktrees.actionMergeTitle');
      mergeBtn.disabled = busy;
      const mergeLabel = doc.createElement('span');
      mergeLabel.textContent = t('worktrees.actionMerge');
      mergeBtn.append(createIcon(doc, 'merge'), mergeLabel);
      mergeBtn.addEventListener('click', (event) => {
        event.stopPropagation();
        deps.onMerge?.(wt);
      });
      actionsEl.append(mergeBtn);
    }

    if (desc.showCleanBtn) {
      const cleanBtn = doc.createElement('button');
      cleanBtn.type = 'button';
      cleanBtn.className = 'gw-wt-action-btn is-clean';
      cleanBtn.dataset.testid = 'worktree-clean-btn';
      cleanBtn.title = t('worktrees.actionCleanTitle');
      cleanBtn.disabled = busy;
      const cleanLabel = doc.createElement('span');
      cleanLabel.textContent = t('worktrees.actionClean');
      cleanBtn.append(createIcon(doc, 'x'), cleanLabel);
      cleanBtn.addEventListener('click', (event) => {
        event.stopPropagation();
        deps.onRemove?.(wt);
      });
      actionsEl.append(cleanBtn);
    }

    topLine.append(nameGroup, actionsEl);

    const subLine = doc.createElement('div');
    subLine.className = 'gw-wt-row-sub';

    const subjectEl = doc.createElement('span');
    subjectEl.className = 'gw-wt-subject';
    subjectEl.textContent = wt.lastCommitSubject || wt.name || wt.path;
    subLine.append(subjectEl);

    const metaParts = [];
    const tsSec = toTimestampSec(wt.lastCommitTime);
    if (tsSec !== null) {
      const rel = formatRelativeTime(tsSec, locale, nowMs);
      if (rel) metaParts.push({ text: rel, cls: 'gw-wt-meta' });
    }
    if (Number(wt.dirtyCount ?? 0) > 0 && desc.statusPill.status !== 'active_dirty') {
      metaParts.push({ text: t('worktrees.dirtyCount', { count: wt.dirtyCount }), cls: 'gw-wt-meta is-dirty' });
    }
    if (desc.unmergedSupplement) {
      metaParts.push({ text: desc.unmergedSupplement, cls: 'gw-wt-meta is-unmerged' });
    }
    if (desc.upstreamLabel) {
      metaParts.push({ text: desc.upstreamLabel, cls: 'gw-wt-meta is-upstream' });
    }

    for (const part of metaParts) {
      const span = doc.createElement('span');
      span.className = part.cls;
      span.textContent = part.text;
      subLine.append(span);
    }

    rowEl.append(topLine, subLine);

    if (!desc.isPrunable) {
      rowEl.addEventListener('click', () => deps.onSelect?.(wt.path));
    }
    rowEl.addEventListener('keydown', (event) => {
      if (event.target !== rowEl) return;
      if ((event.key === 'Enter' || event.key === ' ') && !desc.isPrunable) {
        event.preventDefault();
        deps.onSelect?.(wt.path);
        return;
      }
      const rows = [...bodyEl.querySelectorAll('.gw-wt-row')];
      const idx = rows.indexOf(rowEl);
      const nextIdx = {
        ArrowDown: idx + 1,
        ArrowUp: idx - 1,
        Home: 0,
        End: rows.length - 1,
      }[event.key];
      if (nextIdx === undefined) return;
      event.preventDefault();
      rows[Math.max(0, Math.min(rows.length - 1, nextIdx))]?.focus();
    });

    return rowEl;
  };

  const render = (state) => {
    latestState = state;
    const {
      worktrees = [],
      pendingOp = null,
      locale,
      nowMs = Date.now(),
      t,
    } = state;
    if (typeof state.collapsed === 'boolean') {
      collapsedState = state.collapsed;
    }

    const summary = describeWorktreeSummaryBar(worktrees, t);
    if (!summary.visible) {
      sectionEl.classList.add('hidden');
      if (batchCommitBtnEl) {
        batchCommitBtnEl.classList.add('hidden');
      }
      bodyEl.replaceChildren();
      return;
    }

    sectionEl.classList.remove('hidden');
    sectionEl.classList.toggle('is-collapsed', collapsedState);
    titleEl.textContent = summary.summaryText;
    collapseBtnEl.setAttribute('aria-expanded', String(!collapsedState));
    collapseBtnEl.setAttribute('aria-label', t(collapsedState ? 'worktrees.expand' : 'worktrees.collapse'));
    chevronEl.replaceChildren(createIcon(doc, collapsedState ? 'chevronRight' : 'chevronDown'));

    if (batchCommitBtnEl) {
      const dirtyCount = summary.committableDirtyCount;
      batchCommitBtnEl.classList.remove('hidden');
      batchCommitBtnEl.classList.toggle('is-accent', dirtyCount > 0);
      batchCommitBtnEl.disabled = Boolean(pendingOp) || dirtyCount === 0;
      batchCommitBtnEl.title = t('worktrees.batchCommitTitle');
      const commitLabel = doc.createElement('span');
      commitLabel.textContent = dirtyCount > 0
        ? t('worktrees.batchCommitWithCount', { count: dirtyCount })
        : t('worktrees.batchCommit');
      batchCommitBtnEl.replaceChildren(createIcon(doc, 'gitCommit'), commitLabel);
    }

    const showPrune = summary.prunableCount > 0;
    pruneBtnEl.classList.toggle('hidden', !showPrune);
    if (showPrune) {
      pruneBtnEl.disabled = Boolean(pendingOp);
      pruneBtnEl.title = t('worktrees.pruneTitle');
      const pruneLabel = doc.createElement('span');
      pruneLabel.textContent = t('worktrees.prune');
      pruneBtnEl.replaceChildren(createIcon(doc, 'prune'), pruneLabel);
    }

    if (collapsedState) {
      bodyEl.classList.add('hidden');
      bodyEl.replaceChildren();
      return;
    }

    bodyEl.classList.remove('hidden');
    bodyEl.setAttribute('role', 'listbox');
    const effectiveLocale = locale ?? t.locale ?? 'en';
    const fragment = doc.createDocumentFragment();
    worktrees.forEach((wt, index) => {
      fragment.append(createRow({
        wt,
        index,
        total: worktrees.length,
        locale: effectiveLocale,
        pendingOp,
        nowMs,
        t,
      }));
    });
    bodyEl.replaceChildren(fragment);
  };

  return { render };
};
