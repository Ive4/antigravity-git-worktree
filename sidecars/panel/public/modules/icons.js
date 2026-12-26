/**
 * V2 统一 1.5px 圆角描边线性内联 SVG 图标集（24×24 viewBox，Lucide 风格）。
 * 全部通过 `createElementNS` 创建 DOM 节点，禁止 `innerHTML` 字符串拼接。
 */

const SVG_NS = 'http://www.w3.org/2000/svg';
const ICON_VIEW_BOX = '0 0 24 24';
const ICON_STROKE_WIDTH = '1.5';

const defineSpec = (...elements) => Object.freeze({
  viewBox: ICON_VIEW_BOX,
  strokeWidth: ICON_STROKE_WIDTH,
  elements: Object.freeze(elements.map(([tag, attrs]) => Object.freeze({ tag, attrs: Object.freeze(attrs) }))),
});

const BRANCH_SPEC = defineSpec(
  ['line', { x1: '6', y1: '3', x2: '6', y2: '15' }],
  ['circle', { cx: '18', cy: '6', r: '3' }],
  ['circle', { cx: '6', cy: '18', r: '3' }],
  ['path', { d: 'M18 9a9 9 0 0 1-9 9' }],
);

const CLOSE_SPEC = defineSpec(
  ['path', { d: 'M18 6 6 18' }],
  ['path', { d: 'm6 6 12 12' }],
);

const PLUS_SPEC = defineSpec(
  ['path', { d: 'M12 5v14' }],
  ['path', { d: 'M5 12h14' }],
);

const MINUS_SPEC = defineSpec(
  ['path', { d: 'M5 12h14' }],
);

const UNDO_SPEC = defineSpec(
  ['path', { d: 'M9 14 4 9l5-5' }],
  ['path', { d: 'M4 9h10.5a5.5 5.5 0 0 1 0 11H11' }],
);

const CLOCK_SPEC = defineSpec(
  ['circle', { cx: '12', cy: '12', r: '9' }],
  ['path', { d: 'M12 7v5l3 2' }],
);

const USER_SPEC = defineSpec(
  ['circle', { cx: '12', cy: '8', r: '4' }],
  ['path', { d: 'M5 20a7 7 0 0 1 14 0' }],
);

const WARNING_SPEC = defineSpec(
  ['path', { d: 'M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z' }],
  ['path', { d: 'M12 9v4' }],
  ['path', { d: 'M12 17h.01' }],
);

const FILE_SPEC = defineSpec(
  ['path', { d: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z' }],
  ['path', { d: 'M14 2v6h6' }],
);

/** @type {Readonly<Record<string, { viewBox: string, strokeWidth: string, elements: ReadonlyArray<{ tag: string, attrs: Readonly<Record<string, string>> }> }>>} V2 图标名到 24×24 线性 SVG 描述符的映射 */
export const ICON_SVG_SPECS = Object.freeze({
  repo: defineSpec(
    ['path', { d: 'M4 19.5A2.5 2.5 0 0 1 6.5 17H20' }],
    ['path', { d: 'M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z' }],
  ),
  repoSelected: defineSpec(
    ['path', { d: 'M4 19.5A2.5 2.5 0 0 1 6.5 17H20' }],
    ['path', { d: 'M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z' }],
    ['path', { d: 'm9.5 9.5 2 2 4-4' }],
  ),
  branch: BRANCH_SPEC,
  gitBranch: BRANCH_SPEC,
  gitCommit: defineSpec(
    ['path', { d: 'M12 3v6' }],
    ['circle', { cx: '12', cy: '12', r: '3' }],
    ['path', { d: 'M12 15v6' }],
  ),
  worktree: defineSpec(
    ['circle', { cx: '12', cy: '18', r: '3' }],
    ['circle', { cx: '6', cy: '6', r: '3' }],
    ['circle', { cx: '18', cy: '6', r: '3' }],
    ['path', { d: 'M18 9v2a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V9' }],
    ['path', { d: 'M12 12v3' }],
  ),
  sync: defineSpec(
    ['path', { d: 'M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8' }],
    ['path', { d: 'M21 3v5h-5' }],
    ['path', { d: 'M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16' }],
    ['path', { d: 'M3 21v-5h5' }],
  ),
  refresh: defineSpec(
    ['path', { d: 'M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8' }],
    ['path', { d: 'M21 3v5h-5' }],
  ),
  arrowUp: defineSpec(
    ['path', { d: 'M12 19V5' }],
    ['path', { d: 'm5 12 7-7 7 7' }],
  ),
  arrowDown: defineSpec(
    ['path', { d: 'M12 5v14' }],
    ['path', { d: 'm19 12-7 7-7-7' }],
  ),
  merge: defineSpec(
    ['circle', { cx: '18', cy: '18', r: '3' }],
    ['circle', { cx: '6', cy: '6', r: '3' }],
    ['path', { d: 'M6 21V9a9 9 0 0 0 9 9' }],
  ),
  cherryPick: defineSpec(
    ['circle', { cx: '7', cy: '12', r: '3' }],
    ['path', { d: 'M7 3v6' }],
    ['path', { d: 'M7 15v6' }],
    ['path', { d: 'M10 12h10' }],
    ['path', { d: 'm16 8 4 4-4 4' }],
  ),
  sparkles: defineSpec(
    ['path', { d: 'M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3z' }],
    ['path', { d: 'M19 16l.8 2.2L22 19l-2.2.8L19 22l-.8-2.2L16 19l2.2-.8L19 16z' }],
  ),
  check: defineSpec(
    ['path', { d: 'M20 6 9 17l-5-5' }],
  ),
  x: CLOSE_SPEC,
  close: CLOSE_SPEC,
  plus: PLUS_SPEC,
  add: PLUS_SPEC,
  minus: MINUS_SPEC,
  remove: MINUS_SPEC,
  trash: defineSpec(
    ['path', { d: 'M3 6h18' }],
    ['path', { d: 'M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6' }],
    ['path', { d: 'M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2' }],
    ['path', { d: 'M10 11v6' }],
    ['path', { d: 'M14 11v6' }],
  ),
  undo: UNDO_SPEC,
  discard: UNDO_SPEC,
  lock: defineSpec(
    ['rect', { x: '4', y: '11', width: '16', height: '10', rx: '2' }],
    ['path', { d: 'M8 11V7a4 4 0 0 1 8 0v4' }],
  ),
  search: defineSpec(
    ['circle', { cx: '11', cy: '11', r: '7' }],
    ['path', { d: 'm21 21-4.35-4.35' }],
  ),
  settings: defineSpec(
    ['circle', { cx: '12', cy: '12', r: '3' }],
    ['path', { d: 'M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z' }],
  ),
  chevronDown: defineSpec(
    ['path', { d: 'm6 9 6 6 6-6' }],
  ),
  chevronRight: defineSpec(
    ['path', { d: 'm9 18 6-6-6-6' }],
  ),
  ellipsis: defineSpec(
    ['circle', { cx: '5', cy: '12', r: '1' }],
    ['circle', { cx: '12', cy: '12', r: '1' }],
    ['circle', { cx: '19', cy: '12', r: '1' }],
  ),
  externalLink: defineSpec(
    ['path', { d: 'M15 3h6v6' }],
    ['path', { d: 'M10 14 21 3' }],
    ['path', { d: 'M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6' }],
  ),
  goToFile: defineSpec(
    ['path', { d: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z' }],
    ['path', { d: 'M14 2v6h6' }],
    ['path', { d: 'M12 18v-6' }],
    ['path', { d: 'm9 15 3-3 3 3' }],
  ),
  target: defineSpec(
    ['circle', { cx: '12', cy: '12', r: '9' }],
    ['circle', { cx: '12', cy: '12', r: '5' }],
    ['circle', { cx: '12', cy: '12', r: '1' }],
  ),
  cloud: defineSpec(
    ['path', { d: 'M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z' }],
  ),
  cloudUpload: defineSpec(
    ['path', { d: 'M12 13v8' }],
    ['path', { d: 'm8 17 4-4 4 4' }],
    ['path', { d: 'M20 16.58A5 5 0 0 0 18 7h-1.26A8 8 0 1 0 4 15.25' }],
  ),
  tag: defineSpec(
    ['path', { d: 'M12.586 2.586A2 2 0 0 0 11.172 2H4a2 2 0 0 0-2 2v7.172a2 2 0 0 0 .586 1.414l8.704 8.704a2.426 2.426 0 0 0 3.42 0l6.58-6.58a2.426 2.426 0 0 0 0-3.42z' }],
    ['circle', { cx: '7.5', cy: '7.5', r: '1' }],
  ),
  info: defineSpec(
    ['circle', { cx: '12', cy: '12', r: '9' }],
    ['path', { d: 'M12 16v-4' }],
    ['path', { d: 'M12 8h.01' }],
  ),
  copy: defineSpec(
    ['rect', { x: '9', y: '9', width: '12', height: '12', rx: '2' }],
    ['path', { d: 'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1' }],
  ),
  clock: CLOCK_SPEC,
  history: CLOCK_SPEC,
  user: USER_SPEC,
  account: USER_SPEC,
  alertTriangle: WARNING_SPEC,
  warning: WARNING_SPEC,
  error: defineSpec(
    ['circle', { cx: '12', cy: '12', r: '9' }],
    ['path', { d: 'm15 9-6 6' }],
    ['path', { d: 'm9 9 6 6' }],
  ),
  folder: defineSpec(
    ['path', { d: 'M3 6a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z' }],
  ),
  file: FILE_SPEC,
  cornerUpLeft: defineSpec(
    ['path', { d: 'M9 14 4 9l5-5' }],
    ['path', { d: 'M20 20v-7a4 4 0 0 0-4-4H4' }],
  ),
  prune: defineSpec(
    ['path', { d: 'M19 3 9.5 12.5' }],
    ['path', { d: 'M6.5 9.5 14.5 17.5' }],
    ['path', { d: 'M6.5 9.5 3 18l3 3 8.5-3.5' }],
    ['path', { d: 'm6 15-1.5 4' }],
    ['path', { d: 'm9.5 18.5-2 1.5' }],
  ),
  foldDown: defineSpec(
    ['path', { d: 'm7 6 5 5 5-5' }],
    ['path', { d: 'm7 13 5 5 5-5' }],
  ),
  repoFetch: defineSpec(
    ['path', { d: 'M12 3v12' }],
    ['path', { d: 'm8 11 4 4 4-4' }],
    ['circle', { cx: '12', cy: '19', r: '2' }],
  ),
  repoPull: defineSpec(
    ['path', { d: 'M12 4v11' }],
    ['path', { d: 'm8 11 4 4 4-4' }],
    ['path', { d: 'M5 20h14' }],
  ),
  repoPush: defineSpec(
    ['path', { d: 'M12 15V4' }],
    ['path', { d: 'm8 8 4-4 4 4' }],
    ['path', { d: 'M5 20h14' }],
  ),
  ban: defineSpec(
    ['circle', { cx: '12', cy: '12', r: '9' }],
    ['path', { d: 'M4.93 4.93 19.07 19.07' }],
  ),
  filter: defineSpec(
    ['path', { d: 'M3 5h18l-7 8v5l-4 2v-7L3 5z' }],
  ),
});

/**
 * 创建统一 24×24、1.5px 圆角描边线性内联 `<svg>` 图标元素（无全局副作用、无 `innerHTML`）。
 * 未知图标名或原型链键名安全回退至 `file` 图标，不抛出异常。
 *
 * @param {Document} doc 目标 DOM 文档对象（需实现 `createElementNS`）
 * @param {string} name `ICON_SVG_SPECS` 中的图标名
 * @param {string} [className=''] 可选追加 CSS 类名
 * @returns {SVGElement} 内联 SVG DOM 元素
 */
export function createIcon(doc, name, className = '') {
  const resolvedName = typeof name === 'string' && Object.hasOwn(ICON_SVG_SPECS, name)
    ? name
    : 'file';
  const spec = ICON_SVG_SPECS[resolvedName];

  const svg = doc.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', spec.viewBox);
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', spec.strokeWidth);
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('data-icon', resolvedName);
  svg.setAttribute('class', className ? `gw-icon ${className}` : 'gw-icon');

  for (const descriptor of spec.elements) {
    const child = doc.createElementNS(SVG_NS, descriptor.tag);
    for (const [attrName, attrValue] of Object.entries(descriptor.attrs)) {
      child.setAttribute(attrName, attrValue);
    }
    svg.append(child);
  }

  return svg;
}
