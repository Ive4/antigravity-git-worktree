/**
 * V2 冲突与 Auto-Stash 横幅视图组件。
 * 展示 merge / cherry-pick / rebase / stash-pop 冲突与遗留 antigravity-update-autostash 提醒，
 * 并提供「✦ AI 解决」、「继续」、「中止」、「关闭提示」操作按钮。
 * 严格零 innerHTML，仅允许顶层具名 import/export 以兼容 public-bundle.mjs 经典脚本装配。
 */

import { createIcon } from './icons.js';

const SEQUENCED_OPS = new Set(['merge', 'cherry-pick', 'rebase']);

const resolveOpLabel = (opType, t) => {
  if (opType === 'merge') return t('conflict.opMerge');
  if (opType === 'cherry-pick') return t('conflict.opCherryPick');
  if (opType === 'rebase') return t('conflict.opRebase');
  if (opType === 'stash-pop') return t('conflict.opStashPop');
  return t('conflict.opGeneric');
};

/**
 * 纯函数：根据冲突文件数、进行中操作与 Auto-Stash 标记计算横幅可见性、语义变体与操作按钮状态。
 *
 * @param {{
 *   conflictedCount?: number,
 *   inProgressOp?: { type?: string | null } | null,
 *   hasAutoStash?: boolean,
 *   t: (key: string, params?: Record<string, unknown>) => string
 * }} params 当前冲突态上下文
 * @returns {{
 *   visible: boolean,
 *   variant: 'conflict' | 'resolved' | 'stash',
 *   message: string,
 *   subMessage: string,
 *   showAiResolve: boolean,
 *   showContinue: boolean,
 *   continueEnabled: boolean,
 *   showAbort: boolean,
 *   showDismiss: boolean
 * }} 横幅渲染描述对象（无副作用）
 */
export const describeConflictBanner = ({
  conflictedCount = 0,
  inProgressOp = null,
  hasAutoStash = false,
  t,
}) => {
  const count = Math.max(0, Number(conflictedCount) || 0);
  const opType = inProgressOp?.type ?? null;
  const isSequencedOp = SEQUENCED_OPS.has(opType);
  const isStashPop = opType === 'stash-pop';
  const opLabel = resolveOpLabel(opType, t);

  if (count > 0) {
    return {
      visible: true,
      variant: 'conflict',
      message: t('conflict.bannerCount', { op: opLabel, count }),
      subMessage: hasAutoStash && opType === 'merge' ? t('conflict.autoStashAfterConflict') : '',
      showAiResolve: true,
      showContinue: isSequencedOp,
      continueEnabled: false,
      showAbort: isSequencedOp,
      showDismiss: false,
    };
  }

  if (isSequencedOp) {
    return {
      visible: true,
      variant: 'resolved',
      message: t('conflict.bannerResolved', { op: opLabel }),
      subMessage: hasAutoStash && opType === 'merge' ? t('conflict.autoStashAfterConflict') : '',
      showAiResolve: false,
      showContinue: true,
      continueEnabled: true,
      showAbort: true,
      showDismiss: false,
    };
  }

  if (isStashPop) {
    return {
      visible: true,
      variant: 'stash',
      message: hasAutoStash ? t('conflict.autoStashNotice') : t('conflict.bannerResolved', { op: opLabel }),
      subMessage: '',
      showAiResolve: false,
      showContinue: false,
      continueEnabled: false,
      showAbort: false,
      showDismiss: true,
    };
  }

  if (hasAutoStash) {
    return {
      visible: true,
      variant: 'stash',
      message: t('conflict.autoStashNotice'),
      subMessage: '',
      showAiResolve: false,
      showContinue: false,
      continueEnabled: false,
      showAbort: false,
      showDismiss: true,
    };
  }

  return {
    visible: false,
    variant: 'stash',
    message: '',
    subMessage: '',
    showAiResolve: false,
    showContinue: false,
    continueEnabled: false,
    showAbort: false,
    showDismiss: false,
  };
};

/**
 * 创建冲突与 Auto-Stash 横幅视图控制器。
 *
 * @param {HTMLElement} containerEl 横幅根容器
 * @param {{
 *   onAiResolve?: () => void,
 *   onContinue?: () => void,
 *   onAbort?: () => void,
 *   onDismiss?: () => void
 * }} [deps={}] 按钮回调
 * @returns {{ render: (state: Record<string, any>) => void }} 视图控制接口
 */
export const createConflictBanner = (containerEl, deps = {}) => {
  const doc = containerEl.ownerDocument;

  const createActionBtn = ({ testid, label, title, className, iconName = null, disabled = false, onClick }) => {
    const btn = doc.createElement('button');
    btn.type = 'button';
    btn.className = className;
    btn.dataset.testid = testid;
    btn.title = title;
    btn.disabled = disabled;
    if (iconName) btn.append(createIcon(doc, iconName));
    const textEl = doc.createElement('span');
    textEl.textContent = label;
    btn.append(textEl);
    btn.addEventListener('click', () => onClick?.());
    return btn;
  };

  const render = (state) => {
    const { t, pendingOp = null } = state;
    const conflictedCount = state.conflictedCount !== undefined
      ? state.conflictedCount
      : (state.changes?.conflicted?.length ?? 0);
    const inProgressOp = state.inProgressOp !== undefined
      ? state.inProgressOp
      : (state.activeRepo?.inProgressOp ?? null);
    const hasAutoStash = state.hasAutoStash !== undefined
      ? Boolean(state.hasAutoStash)
      : Boolean(state.activeRepo?.hasAutoStash);

    const desc = describeConflictBanner({ conflictedCount, inProgressOp, hasAutoStash, t });

    if (!desc.visible) {
      containerEl.classList.add('hidden');
      containerEl.classList.remove('is-conflict', 'is-resolved', 'is-stash');
      containerEl.replaceChildren();
      return;
    }

    const busy = Boolean(pendingOp);
    containerEl.classList.remove('hidden', 'is-conflict', 'is-resolved', 'is-stash');
    containerEl.classList.add(`is-${desc.variant}`);
    containerEl.setAttribute('role', desc.variant === 'conflict' ? 'alert' : 'status');

    const bodyRow = doc.createElement('div');
    bodyRow.className = 'gw-conflict-banner-main';

    const iconName = desc.variant === 'conflict'
      ? 'alertTriangle'
      : (desc.variant === 'resolved' ? 'check' : 'info');
    const iconWrap = doc.createElement('span');
    iconWrap.className = 'gw-conflict-banner-icon';
    iconWrap.setAttribute('aria-hidden', 'true');
    iconWrap.append(createIcon(doc, iconName));

    const textWrap = doc.createElement('div');
    textWrap.className = 'gw-conflict-banner-text';
    const msgEl = doc.createElement('span');
    msgEl.className = 'gw-conflict-banner-message';
    msgEl.textContent = desc.message;
    textWrap.append(msgEl);

    if (desc.subMessage) {
      const subEl = doc.createElement('div');
      subEl.className = 'gw-conflict-banner-sub';
      subEl.textContent = desc.subMessage;
      textWrap.append(subEl);
    }

    bodyRow.append(iconWrap, textWrap);

    const actionsEl = doc.createElement('div');
    actionsEl.className = 'gw-conflict-banner-actions';

    if (desc.showAiResolve) {
      actionsEl.append(createActionBtn({
        testid: 'conflict-ai-resolve-btn',
        label: t('conflict.aiResolve'),
        title: t('conflict.aiResolveTitle'),
        className: 'gw-banner-btn gw-banner-btn--ai',
        iconName: 'sparkles',
        disabled: busy,
        onClick: () => deps.onAiResolve?.(),
      }));
    }

    if (desc.showContinue) {
      actionsEl.append(createActionBtn({
        testid: 'conflict-continue-btn',
        label: t('conflict.continue'),
        title: desc.continueEnabled ? t('conflict.continue') : t('conflict.continueDisabledTitle'),
        className: 'gw-banner-btn',
        disabled: busy || !desc.continueEnabled,
        onClick: () => deps.onContinue?.(),
      }));
    }

    if (desc.showAbort) {
      actionsEl.append(createActionBtn({
        testid: 'conflict-abort-btn',
        label: t('conflict.abort'),
        title: t('conflict.abortTitle'),
        className: 'gw-banner-btn gw-banner-btn--danger',
        disabled: busy,
        onClick: () => deps.onAbort?.(),
      }));
    }

    if (desc.showDismiss) {
      actionsEl.append(createActionBtn({
        testid: 'conflict-dismiss-btn',
        label: t('conflict.dismiss'),
        title: t('conflict.dismissTitle'),
        className: 'gw-banner-btn',
        disabled: busy,
        onClick: () => deps.onDismiss?.(),
      }));
    }

    containerEl.replaceChildren(bodyRow, actionsEl);
  };

  return { render };
};
