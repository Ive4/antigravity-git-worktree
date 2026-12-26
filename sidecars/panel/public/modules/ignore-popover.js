/**
 * V2.2 统一忽略规则浮层组件（`.gitignore` / `.git/info/exclude`）。
 * 支持从「变更」「图谱」文件行与多仓库「行内快览」右键或点击 `🚫` 按钮唤起；
 * 提供精确文件、同类扩展名、所在目录与自定义规则输入，并对已跟踪文件默认提示 `git rm --cached`。
 * 严格零 innerHTML，仅允许顶层具名 import/export 以兼容 public-bundle.mjs 经典脚本装配。
 */

import { createIcon } from './icons.js';

const POPOVER_MARGIN = 8;
const POPOVER_DEFAULT_WIDTH = 280;
const POPOVER_DEFAULT_HEIGHT = 276;

/**
 * 纯函数：根据文件路径生成可选的 `.gitignore` 规则候选项。
 *
 * @param {string} filePath 相对文件路径
 * @param {(key: string, params?: Record<string, unknown>) => string} t 翻译器
 * @returns {Array<{ pattern: string, label: string }>} 候选规则列表
 */
export const buildIgnorePatternOptions = (filePath, t) => {
  const normalized = String(filePath ?? '').trim().replaceAll('\\', '/');
  if (!normalized) return [];

  if (normalized.endsWith('/')) {
    return [{ pattern: normalized, label: t('ignore.optionDir') }];
  }

  const options = [{ pattern: normalized, label: t('ignore.optionExact') }];
  const lastSlash = normalized.lastIndexOf('/');
  const baseName = lastSlash >= 0 ? normalized.slice(lastSlash + 1) : normalized;
  const dotIdx = baseName.lastIndexOf('.');
  if (dotIdx > 0 && dotIdx < baseName.length - 1) {
    const ext = baseName.slice(dotIdx);
    options.push({ pattern: `*${ext}`, label: t('ignore.optionExt') });
  }
  if (lastSlash > 0) {
    options.push({ pattern: normalized.slice(0, lastSlash + 1), label: t('ignore.optionDir') });
  }
  return options;
};

/**
 * 创建统一忽略规则浮层控制器。
 *
 * @param {HTMLElement} popoverEl 浮层容器节点（位于 container-type 外层以保证 fixed 定位准确）
 * @param {{
 *   onSubmit?: (payload: { repoId: string, repoName: string, worktreePath: string, filePath: string, tracked: boolean, source: string, pattern: string, target: '.gitignore' | '.git/info/exclude', untrack: boolean }) => void | Promise<void>
 * }} [deps={}] 提交回调
 * @returns {{
 *   open: (context: { repoId: string, repoName: string, worktreePath: string, filePath: string, tracked?: boolean, source?: string, anchorEl?: Element | null, clientX?: number | null, clientY?: number | null, t: (key: string, params?: Record<string, unknown>) => string }) => void,
 *   close: () => void,
 *   isOpen: () => boolean,
 *   setSubmitting: (submitting: boolean) => void
 * }} 浮层控制接口
 */
export const createIgnorePopover = (popoverEl, deps = {}) => {
  const doc = popoverEl.ownerDocument;
  const win = doc.defaultView;

  let activeContext = null;
  let selectedTarget = '.gitignore';
  let patternValue = '';
  let untrackChecked = false;
  let isSubmitting = false;

  const isOpen = () => Boolean(activeContext) && !popoverEl.classList.contains('hidden');

  const close = () => {
    if (!activeContext && popoverEl.classList.contains('hidden')) return;
    activeContext = null;
    isSubmitting = false;
    popoverEl.classList.add('hidden');
    popoverEl.replaceChildren();
  };

  const clampPosition = (anchorEl, clientX, clientY) => {
    const vpWidth = win?.innerWidth ?? 360;
    const vpHeight = win?.innerHeight ?? 640;
    const width = popoverEl.offsetWidth || Math.min(POPOVER_DEFAULT_WIDTH, vpWidth - POPOVER_MARGIN * 2);
    const height = popoverEl.offsetHeight || POPOVER_DEFAULT_HEIGHT;

    let rawLeft = POPOVER_MARGIN;
    let rawTop = POPOVER_MARGIN;
    if (Number.isFinite(clientX) && Number.isFinite(clientY)) {
      rawLeft = clientX;
      rawTop = clientY + 4;
    } else if (anchorEl?.getBoundingClientRect) {
      const rect = anchorEl.getBoundingClientRect();
      rawLeft = rect.right - width;
      rawTop = rect.bottom + 4;
      if (rawTop + height > vpHeight - POPOVER_MARGIN && rect.top - height - 4 >= POPOVER_MARGIN) {
        rawTop = rect.top - height - 4;
      }
    }

    const left = Math.max(POPOVER_MARGIN, Math.min(rawLeft, vpWidth - width - POPOVER_MARGIN));
    const top = Math.max(POPOVER_MARGIN, Math.min(rawTop, vpHeight - height - POPOVER_MARGIN));
    popoverEl.style.left = `${left}px`;
    popoverEl.style.top = `${top}px`;
  };

  const render = () => {
    if (!activeContext) return;
    const { repoName, filePath, tracked, t } = activeContext;
    const options = buildIgnorePatternOptions(filePath, t);

    const headEl = doc.createElement('div');
    headEl.className = 'gw-ignore-head';

    const titleWrap = doc.createElement('div');
    titleWrap.className = 'gw-ignore-title';
    titleWrap.append(createIcon(doc, 'ban'));
    const titleText = doc.createElement('span');
    titleText.className = 'gw-ignore-title-text';
    titleText.textContent = t('ignore.popoverTitle', { repo: repoName });
    titleWrap.append(titleText);

    const closeBtn = doc.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'gw-icon-btn';
    closeBtn.setAttribute('aria-label', t('ignore.cancel'));
    closeBtn.append(createIcon(doc, 'close'));
    closeBtn.addEventListener('click', close);
    headEl.append(titleWrap, closeBtn);

    const patternSection = doc.createElement('div');
    patternSection.className = 'gw-ignore-section';
    const patternLabel = doc.createElement('div');
    patternLabel.className = 'gw-ignore-label';
    patternLabel.textContent = t('ignore.patternLabel');
    patternSection.append(patternLabel);

    const optionButtons = [];
    for (const opt of options) {
      const optBtn = doc.createElement('button');
      optBtn.type = 'button';
      optBtn.className = patternValue === opt.pattern ? 'gw-ignore-option is-selected' : 'gw-ignore-option';
      optBtn.dataset.testid = 'ignore-pattern-option';
      optBtn.dataset.pattern = opt.pattern;

      const optLabelEl = doc.createElement('span');
      optLabelEl.className = 'gw-ignore-option-label';
      optLabelEl.textContent = opt.label;

      const optPatternEl = doc.createElement('span');
      optPatternEl.className = 'gw-ignore-option-code';
      optPatternEl.textContent = opt.pattern;

      optBtn.append(optLabelEl, optPatternEl);
      optBtn.addEventListener('click', () => {
        patternValue = opt.pattern;
        inputEl.value = opt.pattern;
        syncPatternControls();
      });
      optionButtons.push(optBtn);
      patternSection.append(optBtn);
    }

    const inputEl = doc.createElement('input');
    inputEl.type = 'text';
    inputEl.className = 'gw-ignore-input';
    inputEl.dataset.testid = 'ignore-pattern-input';
    inputEl.placeholder = t('ignore.customPlaceholder');
    inputEl.value = patternValue;
    inputEl.disabled = isSubmitting;
    inputEl.setAttribute('aria-label', t('ignore.patternLabel'));
    patternSection.append(inputEl);

    const targetSection = doc.createElement('div');
    targetSection.className = 'gw-ignore-section';
    const targetLabel = doc.createElement('div');
    targetLabel.className = 'gw-ignore-label';
    targetLabel.textContent = t('ignore.targetLabel');

    const targetGrid = doc.createElement('div');
    targetGrid.className = 'gw-ignore-target-grid';

    const gitignoreBtn = doc.createElement('button');
    gitignoreBtn.type = 'button';
    gitignoreBtn.className = selectedTarget === '.gitignore' ? 'gw-ignore-target-btn is-selected' : 'gw-ignore-target-btn';
    gitignoreBtn.dataset.testid = 'ignore-target-gitignore';
    gitignoreBtn.textContent = t('ignore.targetGitignore');
    gitignoreBtn.disabled = isSubmitting;
    gitignoreBtn.addEventListener('click', () => {
      selectedTarget = '.gitignore';
      syncTargetControls();
    });

    const excludeBtn = doc.createElement('button');
    excludeBtn.type = 'button';
    excludeBtn.className = selectedTarget === '.git/info/exclude' ? 'gw-ignore-target-btn is-selected' : 'gw-ignore-target-btn';
    excludeBtn.dataset.testid = 'ignore-target-exclude';
    excludeBtn.title = t('ignore.targetExcludeTitle');
    excludeBtn.textContent = t('ignore.targetExclude');
    excludeBtn.disabled = isSubmitting;
    excludeBtn.addEventListener('click', () => {
      selectedTarget = '.git/info/exclude';
      syncTargetControls();
    });

    targetGrid.append(gitignoreBtn, excludeBtn);
    targetSection.append(targetLabel, targetGrid);

    const syncTargetControls = () => {
      gitignoreBtn.classList.toggle('is-selected', selectedTarget === '.gitignore');
      excludeBtn.classList.toggle('is-selected', selectedTarget === '.git/info/exclude');
    };

    const syncPatternControls = () => {
      const trimmed = patternValue.trim();
      for (const btn of optionButtons) {
        btn.classList.toggle('is-selected', btn.dataset.pattern === trimmed);
      }
      confirmBtn.disabled = isSubmitting || !trimmed;
    };

    const bodyChildren = [headEl, patternSection, targetSection];

    if (tracked) {
      const untrackLabel = doc.createElement('label');
      untrackLabel.className = 'gw-ignore-untrack';
      const checkbox = doc.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.dataset.testid = 'ignore-untrack-checkbox';
      checkbox.checked = untrackChecked;
      checkbox.disabled = isSubmitting;
      checkbox.addEventListener('change', () => {
        untrackChecked = checkbox.checked;
      });
      const textSpan = doc.createElement('span');
      textSpan.textContent = t('ignore.untrackLabel');
      untrackLabel.append(checkbox, textSpan);
      bodyChildren.push(untrackLabel);
    }

    const footerEl = doc.createElement('div');
    footerEl.className = 'gw-ignore-footer';

    const cancelBtn = doc.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'gw-ignore-btn';
    cancelBtn.dataset.testid = 'ignore-cancel-btn';
    cancelBtn.textContent = t('ignore.cancel');
    cancelBtn.disabled = isSubmitting;
    cancelBtn.addEventListener('click', close);

    const confirmBtn = doc.createElement('button');
    confirmBtn.type = 'button';
    confirmBtn.className = 'gw-ignore-btn is-primary';
    confirmBtn.dataset.testid = 'ignore-confirm-btn';
    confirmBtn.textContent = t('ignore.confirm');
    confirmBtn.disabled = isSubmitting || !patternValue.trim();

    const triggerSubmit = () => {
      const trimmed = inputEl.value.trim();
      if (!activeContext || !trimmed || isSubmitting) return;
      patternValue = trimmed;
      void deps.onSubmit?.({
        repoId: activeContext.repoId,
        repoName: activeContext.repoName,
        worktreePath: activeContext.worktreePath,
        filePath: activeContext.filePath,
        tracked: activeContext.tracked,
        source: activeContext.source,
        pattern: trimmed,
        target: selectedTarget,
        untrack: activeContext.tracked && untrackChecked,
      });
    };

    inputEl.addEventListener('input', () => {
      patternValue = inputEl.value;
      syncPatternControls();
    });
    inputEl.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.isComposing) {
        event.preventDefault();
        triggerSubmit();
      }
    });
    confirmBtn.addEventListener('click', triggerSubmit);

    footerEl.append(cancelBtn, confirmBtn);
    bodyChildren.push(footerEl);

    popoverEl.replaceChildren(...bodyChildren);
  };

  const open = (context) => {
    const options = buildIgnorePatternOptions(context.filePath, context.t);
    if (options.length === 0) return;

    activeContext = {
      repoId: context.repoId || '',
      repoName: context.repoName || context.repoId || '',
      worktreePath: context.worktreePath || '',
      filePath: context.filePath,
      tracked: Boolean(context.tracked),
      source: context.source || 'changes',
      anchorEl: context.anchorEl ?? null,
      clientX: context.clientX ?? null,
      clientY: context.clientY ?? null,
      t: context.t,
    };
    selectedTarget = '.gitignore';
    patternValue = options[0].pattern;
    untrackChecked = Boolean(context.tracked);
    isSubmitting = false;

    render();
    popoverEl.classList.remove('hidden');
    clampPosition(activeContext.anchorEl, activeContext.clientX, activeContext.clientY);
    popoverEl.querySelector('[data-testid="ignore-confirm-btn"]')?.focus?.({ preventScroll: true });
  };

  const setSubmitting = (submitting) => {
    isSubmitting = Boolean(submitting);
    if (!activeContext) return;
    render();
    clampPosition(activeContext.anchorEl, activeContext.clientX, activeContext.clientY);
  };

  doc.addEventListener('pointerdown', (event) => {
    if (!isOpen()) return;
    const target = event.target;
    if (target instanceof Node && popoverEl.contains(target)) return;
    close();
  });

  doc.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && isOpen()) {
      event.preventDefault();
      close();
    }
  });

  win?.addEventListener('resize', () => {
    if (isOpen() && activeContext) {
      clampPosition(activeContext.anchorEl, activeContext.clientX, activeContext.clientY);
    }
  });

  return {
    open,
    close,
    isOpen,
    setSubmitting,
  };
};
