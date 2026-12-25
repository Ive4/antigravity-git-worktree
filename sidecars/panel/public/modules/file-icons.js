/**
 * V2 12 类克制低饱和线性文件类别图标模块（24×24 viewBox，1.5px 圆角描边）。
 * 使用 `Set` 与 `Map` 进行大小写不敏感匹配，彻底避免 `Object.prototype` 属性误命中。
 * 全部 SVG 节点通过 `createElementNS` 创建，低饱和语义色由 CSS 类 `gw-file-icon--<category>` 控制。
 */

const SVG_NS = 'http://www.w3.org/2000/svg';

/** @type {readonly ['code', 'script', 'style', 'doc', 'config', 'shell', 'test', 'image', 'git', 'binary', 'folder', 'file']} 支持的 12 种文件图标类别 */
export const FILE_CATEGORIES = Object.freeze([
  'code',
  'script',
  'style',
  'doc',
  'config',
  'shell',
  'test',
  'image',
  'git',
  'binary',
  'folder',
  'file',
]);

const GIT_FILE_NAMES = new Set([
  '.gitignore',
  '.gitattributes',
  '.gitmodules',
  '.gitkeep',
  '.mailmap',
  '.copilotignore',
  '.commitlintrc',
]);

const CONFIG_FILE_NAMES = new Set([
  '.env',
  'package.json',
  'package-lock.json',
  'tsconfig.json',
  'jsconfig.json',
  'dockerfile',
  'containerfile',
  'docker-compose.yml',
  'docker-compose.yaml',
  'compose.yml',
  'compose.yaml',
  'makefile',
  'cmakelists.txt',
  'cargo.toml',
  'go.mod',
  'go.sum',
  'pyproject.toml',
  'requirements.txt',
  'pipfile',
  'gemfile',
  'build.gradle',
  'pom.xml',
  'pnpm-lock.yaml',
  'yarn.lock',
  '.npmrc',
  '.nvmrc',
  '.editorconfig',
  '.prettierrc',
  '.eslintrc',
  'sidecar.json',
  'manifest.json',
]);

const DOC_FILE_NAMES = new Set([
  'readme',
  'license',
  'licence',
  'changelog',
  'contributing',
  'code_of_conduct',
  'authors',
  'notice',
]);

const SHELL_FILE_NAMES = new Set([
  'gradlew',
  'mvnw',
  '.bashrc',
  '.zshrc',
  '.profile',
  '.bash_profile',
  '.zprofile',
]);

const EXTENSION_CATEGORY_MAP = new Map([
  // code
  ['ts', 'code'], ['tsx', 'code'], ['mts', 'code'], ['cts', 'code'], ['jsx', 'code'],
  ['go', 'code'], ['rs', 'code'], ['py', 'code'], ['pyi', 'code'], ['java', 'code'],
  ['kt', 'code'], ['kts', 'code'], ['c', 'code'], ['h', 'code'], ['cc', 'code'],
  ['cpp', 'code'], ['cxx', 'code'], ['hpp', 'code'], ['hh', 'code'], ['cs', 'code'],
  ['swift', 'code'], ['rb', 'code'], ['php', 'code'], ['scala', 'code'], ['dart', 'code'],
  ['zig', 'code'], ['lua', 'code'], ['sql', 'code'], ['graphql', 'code'], ['gql', 'code'],
  ['proto', 'code'], ['vue', 'code'], ['svelte', 'code'], ['astro', 'code'],
  ['html', 'code'], ['htm', 'code'],
  // script
  ['js', 'script'], ['mjs', 'script'], ['cjs', 'script'],
  // style
  ['css', 'style'], ['scss', 'style'], ['sass', 'style'], ['less', 'style'],
  ['styl', 'style'], ['pcss', 'style'],
  // doc
  ['md', 'doc'], ['mdx', 'doc'], ['markdown', 'doc'], ['txt', 'doc'], ['rst', 'doc'],
  ['adoc', 'doc'], ['pdf', 'doc'], ['doc', 'doc'], ['docx', 'doc'], ['rtf', 'doc'],
  ['org', 'doc'], ['tex', 'doc'],
  // config
  ['json', 'config'], ['jsonc', 'config'], ['json5', 'config'], ['yaml', 'config'],
  ['yml', 'config'], ['toml', 'config'], ['ini', 'config'], ['cfg', 'config'],
  ['conf', 'config'], ['xml', 'config'], ['plist', 'config'], ['env', 'config'],
  ['properties', 'config'], ['lock', 'config'], ['hcl', 'config'], ['tf', 'config'],
  ['tfvars', 'config'],
  // shell
  ['sh', 'shell'], ['bash', 'shell'], ['zsh', 'shell'], ['fish', 'shell'],
  ['ksh', 'shell'], ['ps1', 'shell'], ['psm1', 'shell'], ['psd1', 'shell'],
  ['bat', 'shell'], ['cmd', 'shell'], ['awk', 'shell'],
  // image
  ['png', 'image'], ['jpg', 'image'], ['jpeg', 'image'], ['gif', 'image'],
  ['webp', 'image'], ['svg', 'image'], ['ico', 'image'], ['bmp', 'image'],
  ['tiff', 'image'], ['tif', 'image'], ['avif', 'image'], ['heic', 'image'],
  ['icns', 'image'],
  // binary
  ['woff', 'binary'], ['woff2', 'binary'], ['ttf', 'binary'], ['otf', 'binary'],
  ['eot', 'binary'], ['zip', 'binary'], ['tar', 'binary'], ['gz', 'binary'],
  ['tgz', 'binary'], ['bz2', 'binary'], ['xz', 'binary'], ['7z', 'binary'],
  ['rar', 'binary'], ['exe', 'binary'], ['dll', 'binary'], ['so', 'binary'],
  ['dylib', 'binary'], ['bin', 'binary'], ['dat', 'binary'], ['wasm', 'binary'],
  ['class', 'binary'], ['pyc', 'binary'], ['o', 'binary'], ['a', 'binary'],
  ['obj', 'binary'], ['lib', 'binary'], ['db', 'binary'], ['sqlite', 'binary'],
  ['sqlite3', 'binary'], ['mp3', 'binary'], ['mp4', 'binary'], ['mov', 'binary'],
  ['avi', 'binary'], ['wav', 'binary'], ['flac', 'binary'], ['ogg', 'binary'],
  ['webm', 'binary'], ['jar', 'binary'], ['whl', 'binary'], ['dmg', 'binary'],
  ['iso', 'binary'],
]);

const TEST_NAME_PATTERN = /(?:^test_|\.(?:test|spec)\.|_(?:test|spec)\.)/;

const defineElements = (...elements) => Object.freeze(
  elements.map(([tag, attrs]) => Object.freeze({ tag, attrs: Object.freeze(attrs) })),
);

const FILE_CATEGORY_SVG_MAP = new Map([
  ['code', defineElements(
    ['path', { d: 'm8 9-4 3 4 3' }],
    ['path', { d: 'm16 9 4 3-4 3' }],
    ['path', { d: 'm13.5 6-3 12' }],
  )],
  ['script', defineElements(
    ['rect', { x: '4', y: '4', width: '16', height: '16', rx: '3' }],
    ['path', { d: 'm9 10 2.5 2L9 14' }],
    ['path', { d: 'M13.5 14H16' }],
  )],
  ['style', defineElements(
    ['path', { d: 'M12 3a9 9 0 1 0 0 18 2 2 0 0 0 1.4-3.4 2 2 0 0 1 1.4-3.4H17a4 4 0 0 0 4-4A8 8 0 0 0 12 3z' }],
    ['circle', { cx: '8', cy: '11', r: '1' }],
    ['circle', { cx: '11.5', cy: '7.5', r: '1' }],
    ['circle', { cx: '16', cy: '8.5', r: '1' }],
  )],
  ['doc', defineElements(
    ['path', { d: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z' }],
    ['path', { d: 'M14 2v6h6' }],
    ['path', { d: 'M8 13h8' }],
    ['path', { d: 'M8 17h6' }],
  )],
  ['config', defineElements(
    ['path', { d: 'M8 4H7a2 2 0 0 0-2 2v3a2 2 0 0 1-2 2v2a2 2 0 0 1 2 2v3a2 2 0 0 0 2 2h1' }],
    ['path', { d: 'M16 4h1a2 2 0 0 1 2 2v3a2 2 0 0 0 2 2v2a2 2 0 0 0-2 2v3a2 2 0 0 1-2 2h-1' }],
    ['circle', { cx: '12', cy: '12', r: '1.25' }],
  )],
  ['shell', defineElements(
    ['rect', { x: '3', y: '5', width: '18', height: '14', rx: '2' }],
    ['path', { d: 'm7 10 3 2.5L7 15' }],
    ['path', { d: 'M12.5 15H17' }],
  )],
  ['test', defineElements(
    ['path', { d: 'M9 3h6' }],
    ['path', { d: 'M10 3v5.5L5.2 17a2.2 2.2 0 0 0 1.9 3.3h9.8a2.2 2.2 0 0 0 1.9-3.3L14 8.5V3' }],
    ['path', { d: 'M7.5 15h9' }],
  )],
  ['image', defineElements(
    ['rect', { x: '3', y: '4', width: '18', height: '16', rx: '2' }],
    ['circle', { cx: '8.5', cy: '9.5', r: '1.5' }],
    ['path', { d: 'm21 16-5-5-8 8' }],
  )],
  ['git', defineElements(
    ['circle', { cx: '6', cy: '6', r: '2.5' }],
    ['circle', { cx: '18', cy: '6', r: '2.5' }],
    ['circle', { cx: '12', cy: '18', r: '2.5' }],
    ['path', { d: 'M6 8.5v2a3 3 0 0 0 3 3h6a3 3 0 0 0 3-3v-2' }],
    ['path', { d: 'M12 13.5v2' }],
  )],
  ['binary', defineElements(
    ['path', { d: 'M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z' }],
    ['path', { d: 'm3.3 7 8.7 5 8.7-5' }],
    ['path', { d: 'M12 22V12' }],
  )],
  ['folder', defineElements(
    ['path', { d: 'M3 6a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z' }],
  )],
  ['file', defineElements(
    ['path', { d: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z' }],
    ['path', { d: 'M14 2v6h6' }],
  )],
]);

/**
 * 解析仓库内相对路径对应的低饱和线性图标类别（大小写不敏感，原型链安全）。
 *
 * @param {string} relPath 仓库内相对路径（以 `/` 或 `\` 结尾视为文件夹）
 * @returns {'code' | 'script' | 'style' | 'doc' | 'config' | 'shell' | 'test' | 'image' | 'git' | 'binary' | 'folder' | 'file'} 文件图标类别
 */
export function resolveFileCategory(relPath) {
  if (typeof relPath !== 'string' || relPath.length === 0) return 'file';
  const normalized = relPath.replace(/\\/g, '/');
  if (normalized.endsWith('/')) return 'folder';

  const baseName = normalized.split('/').pop()?.toLowerCase() ?? '';
  if (!baseName) return 'file';

  if (GIT_FILE_NAMES.has(baseName)) return 'git';

  if (
    baseName.startsWith('.env.')
    || CONFIG_FILE_NAMES.has(baseName)
    || /^tsconfig\..+\.json$/.test(baseName)
    || /^dockerfile\./.test(baseName)
    || /^containerfile\./.test(baseName)
    || /^(?:docker-)?compose\..+\.ya?ml$/.test(baseName)
  ) {
    return 'config';
  }

  if (DOC_FILE_NAMES.has(baseName) || /^(?:readme|license|licence|changelog|contributing)\./.test(baseName)) {
    return 'doc';
  }

  if (SHELL_FILE_NAMES.has(baseName)) return 'shell';

  if (TEST_NAME_PATTERN.test(baseName)) return 'test';

  const lastDot = baseName.lastIndexOf('.');
  if (lastDot > 0 && lastDot < baseName.length - 1) {
    const ext = baseName.slice(lastDot + 1);
    return EXTENSION_CATEGORY_MAP.get(ext) ?? 'file';
  }

  return 'file';
}

/**
 * 创建 24×24、1.5px 圆角描边线性文件类别 `<svg>` 图标元素（无全局副作用、无 `innerHTML`）。
 *
 * @param {Document} doc 目标 DOM 文档对象（需实现 `createElementNS`）
 * @param {string} relPath 仓库内相对路径
 * @param {string} [className=''] 可选追加 CSS 类名
 * @returns {SVGElement} 内联 SVG DOM 元素
 */
export function createFileIcon(doc, relPath, className = '') {
  const category = resolveFileCategory(relPath);
  const elements = FILE_CATEGORY_SVG_MAP.get(category) ?? FILE_CATEGORY_SVG_MAP.get('file');

  const svg = doc.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.5');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('data-file-category', category);
  const classes = ['gw-file-icon', `gw-file-icon--${category}`];
  if (className) classes.push(className);
  svg.setAttribute('class', classes.join(' '));

  for (const descriptor of elements) {
    const child = doc.createElementNS(SVG_NS, descriptor.tag);
    for (const [attrName, attrValue] of Object.entries(descriptor.attrs)) {
      child.setAttribute(attrName, attrValue);
    }
    svg.append(child);
  }

  return svg;
}

// TODO(Wave 3): removed after app.js migrates to createFileIcon
export function resolveFileIconUrl() {
  return '';
}
