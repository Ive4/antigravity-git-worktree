/**
 * 生成 sidecars/panel/public/modules/file-icon-map.js，并把映射用到的 vscode-icons SVG 复制到
 * sidecars/panel/public/file-icons/（先清空该目录）。
 *
 * 数据来源（均固定提交）：
 * - vscode-icons 的 src/iconsManifest（文件、文件夹、语言清单）与 icons/ 下的 SVG；
 * - VS Code 内置扩展 package.json 里声明的语言扩展名与文件名（VS Code 先按这些识别语言，再按语言 ID 取图标）。
 *
 * 用法：node scripts/gen-file-icons.mjs
 * 依赖 Node.js 22.18 及以上（直接导入 vscode-icons 的 TypeScript 清单）、git 与 tar 命令。
 * 升级上游时修改下方两个提交 SHA，重新运行后核对生成结果的 diff。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const VSCODE_ICONS_SHA = 'dc003f665c8d91ee9ffb821b9064c6a79cff09c0';
const VSCODE_SHA = '25e7ea7b8ff47efaf5dd69ee2645f1ed1962ed2c';

const PUBLIC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../sidecars/panel/public');
const OUT_MODULE = path.join(PUBLIC_DIR, 'modules', 'file-icon-map.js');
const OUT_ICONS_DIR = path.join(PUBLIC_DIR, 'file-icons');

const fetchOk = async (url, attemptsLeft = 3) => {
  let response;
  try {
    response = await fetch(url);
  } catch (error) {
    // 连接被重置等网络错误重试；HTTP 错误状态不重试
    if (attemptsLeft <= 1) throw error;
    await new Promise((resolve) => setTimeout(resolve, 1000));
    return fetchOk(url, attemptsLeft - 1);
  }
  if (!response.ok) throw new Error(`下载失败 ${response.status}：${url}`);
  return response;
};

// raw.githubusercontent.com 同时建立上百个连接会被断开，限制并发数
const mapWithConcurrency = async (items, limit, mapper) => {
  const results = new Array(items.length);
  let nextIndex = 0;
  const worker = async () => {
    while (nextIndex < items.length) {
      const index = nextIndex++;
      results[index] = await mapper(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
};

const byCodePoint = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const sortedObject = (obj) => Object.fromEntries(Object.entries(obj).sort(([a], [b]) => byCodePoint(a, b)));

/** 下载并解压 vscode-icons，把三个清单复制成 .mts 以便 Node 按 ES 模块直接导入 */
const loadVscodeIcons = async (workDir) => {
  const archive = Buffer.from(await (await fetchOk(
    `https://codeload.github.com/vscode-icons/vscode-icons/tar.gz/${VSCODE_ICONS_SHA}`,
  )).arrayBuffer());
  fs.writeFileSync(path.join(workDir, 'vscode-icons.tar.gz'), archive);
  // 用相对路径调用 tar：GNU tar 会把 C:\ 这类盘符路径当成远程主机
  execFileSync('tar', ['-xzf', 'vscode-icons.tar.gz'], { cwd: workDir, stdio: 'inherit' });
  const sourceRoot = path.join(workDir, `vscode-icons-${VSCODE_ICONS_SHA}`);

  const manifestDir = path.join(sourceRoot, 'src', 'iconsManifest');
  for (const name of ['languages', 'supportedExtensions', 'supportedFolders']) {
    const source = fs.readFileSync(path.join(manifestDir, `${name}.ts`), 'utf8')
      .replace("from './languages'", "from './languages.mts'");
    fs.writeFileSync(path.join(workDir, `${name}.mts`), source);
  }
  const importManifest = async (name) => import(pathToFileURL(path.join(workDir, `${name}.mts`)).href);
  return {
    iconsDir: path.join(sourceRoot, 'icons'),
    licenseFile: path.join(sourceRoot, 'LICENSE'),
    fileCollection: (await importManifest('supportedExtensions')).extensions,
    folderCollection: (await importManifest('supportedFolders')).extensions,
  };
};

/**
 * 读取 VS Code 内置扩展声明的语言；按扩展清单路径排序，重复声明时先出现的生效。
 * 扩展清单列表取自只含目录树的浅克隆，不走 GitHub API，不受未登录调用的频率限制
 */
const loadVscodeLanguages = async (workDir) => {
  const gitDir = path.join(workDir, 'vscode.git');
  const git = (...args) => execFileSync('git', [`--git-dir=${gitDir}`, ...args], { encoding: 'utf8' });
  git('init', '--bare', '--quiet');
  git('fetch', '--quiet', '--depth=1', '--filter=blob:none', 'https://github.com/microsoft/vscode.git', VSCODE_SHA);
  const manifestPaths = git('ls-tree', '-r', '--name-only', VSCODE_SHA, '--', 'extensions')
    .split('\n')
    .filter((filePath) => /^extensions\/[^/]+\/package\.json$/.test(filePath))
    .sort(byCodePoint);
  const manifests = await mapWithConcurrency(manifestPaths, 6, async (manifestPath) => (await fetchOk(
    `https://raw.githubusercontent.com/microsoft/vscode/${VSCODE_SHA}/${manifestPath}`,
  )).json());

  const extensionLanguage = {};
  const fileNameLanguage = {};
  const patternLanguage = {};
  for (const manifest of manifests) {
    for (const language of manifest.contributes?.languages ?? []) {
      // VS Code 按字面后缀匹配语言扩展名，日志语言的 "*.log.?" 这类通配写法匹配不到任何真实文件，跳过
      for (const extension of language.extensions ?? []) {
        if (/[*?]/.test(extension)) continue;
        extensionLanguage[extension.toLowerCase().replace(/^\./, '')] ??= language.id;
      }
      for (const fileName of language.filenames ?? []) fileNameLanguage[fileName.toLowerCase()] ??= language.id;
      for (const pattern of language.filenamePatterns ?? []) {
        const lower = pattern.toLowerCase();
        // 不含通配符与路径分隔符的 filenamePatterns（如 .copilotignore）等价于精确文件名
        if (!/[*?/]/.test(lower)) fileNameLanguage[lower] ??= language.id;
        else patternLanguage[lower] ??= language.id;
      }
    }
  }
  return { extensionLanguage, fileNameLanguage, patternLanguage };
};

const fileIconFile = (icon, light) => `file_type_${light ? 'light_' : ''}${icon}.svg`;
const folderIconFile = (icon, light) => `folder_type_${light ? 'light_' : ''}${icon}.svg`;

const hasExtensionShadow = (name, startIndex, extensions) => {
  for (let dot = name.indexOf('.', startIndex); dot !== -1; dot = name.indexOf('.', dot + 1)) {
    if (Object.hasOwn(extensions, name.slice(dot + 1))) return true;
  }
  return false;
};

// 显式 fileNames / fileExtensions 优先级高于语言层（languageIds），被前者或语言精准文件名拦截的模式不可达
const isPatternShadowed = (pattern, fileNames, fileExtensions, langFileNames) => {
  const segments = pattern.split('/');
  const basePattern = segments.at(-1);
  if (!/[*?]/.test(basePattern) && (Object.hasOwn(fileNames, basePattern) || Object.hasOwn(langFileNames, basePattern))) {
    return true;
  }
  if (segments.length >= 2) {
    const parentBase = `${segments.at(-2)}/${basePattern}`;
    if (!/[*?]/.test(parentBase) && Object.hasOwn(fileNames, parentBase)) return true;
  }
  const lastWildcard = Math.max(basePattern.lastIndexOf('*'), basePattern.lastIndexOf('?'));
  return hasExtensionShadow(basePattern, lastWildcard + 1, fileExtensions);
};

/**
 * 构建五层图标映射（对齐 VS Code + vscode-icons 真实优先级）：
 * 显式文件名 > 显式扩展名 > 语言文件名 > 语言 filenamePatterns > 语言扩展名。
 */
const buildFileMappings = ({ fileCollection, iconsDir }, { extensionLanguage, fileNameLanguage, patternLanguage }) => {
  const names = {};
  const extensions = {};
  const languageNames = {};
  const languageExtensions = {};
  const languageIdIcons = {};
  const lightIcons = new Set();

  const entries = fileCollection.supported
    .filter((entry) => entry.icon && !entry.disabled)
    .sort((a, b) => byCodePoint(a.icon, b.icon));
  for (const entry of entries) {
    if (!fs.existsSync(path.join(iconsDir, fileIconFile(entry.icon, false)))) throw new Error(`缺少图标 ${entry.icon}`);
    if (entry.light) {
      if (!fs.existsSync(path.join(iconsDir, fileIconFile(entry.icon, true)))) throw new Error(`缺少浅色图标 ${entry.icon}`);
      lightIcons.add(entry.icon);
    }
    const register = (key) => {
      const lower = key.toLowerCase();
      if (entry.filename) names[lower] = entry.icon;
      else extensions[lower.replace(/^\./, '')] = entry.icon;
    };
    for (const language of entry.languages ?? []) {
      for (const id of [language.ids].flat()) languageIdIcons[id] = entry.icon;
      for (const extension of language.knownExtensions ?? []) {
        languageExtensions[extension.toLowerCase().replace(/^\./, '')] = entry.icon;
      }
      for (const fileName of language.knownFilenames ?? []) languageNames[fileName.toLowerCase()] = entry.icon;
    }
    (entry.extensions ?? []).forEach(register);
    if (entry.filenamesGlob?.length && entry.extensionsGlob?.length) {
      for (const name of entry.filenamesGlob) for (const extension of entry.extensionsGlob) register(`${name}.${extension}`);
    }
  }

  const iconsByLanguage = (keyToLanguage) => Object.fromEntries(
    Object.entries(keyToLanguage)
      .filter(([, id]) => languageIdIcons[id])
      .map(([key, id]) => [key, languageIdIcons[id]]),
  );
  const langNames = Object.fromEntries(
    Object.entries({ ...languageNames, ...iconsByLanguage(fileNameLanguage) }).filter(([name]) => {
      const baseName = name.slice(name.lastIndexOf('/') + 1);
      return !Object.hasOwn(names, name)
        && !Object.hasOwn(names, baseName)
        && !hasExtensionShadow(baseName, 0, extensions);
    }),
  );
  // 按模式长度降序排列，与 VS Code 语言关联中“最长模式优先”保持一致
  const langPatterns = Object.fromEntries(
    Object.entries(iconsByLanguage(patternLanguage))
      .filter(([pattern]) => !isPatternShadowed(pattern, names, extensions, langNames))
      .sort(([left], [right]) => (right.length - left.length) || byCodePoint(left, right)),
  );
  const langExtensions = Object.fromEntries(
    Object.entries({ ...languageExtensions, ...iconsByLanguage(extensionLanguage) }).filter(
      ([extension]) => !Object.hasOwn(extensions, extension) && !hasExtensionShadow(extension, 0, extensions),
    ),
  );
  const usedIcons = new Set([
    ...Object.values(names),
    ...Object.values(extensions),
    ...Object.values(langNames),
    ...Object.values(langPatterns),
    ...Object.values(langExtensions),
  ]);
  return { names, extensions, langNames, langPatterns, langExtensions, usedIcons, lightIcons };
};

/** 文件夹按 vscode-icons 的 extensions 字段（即文件夹名）匹配，按图标名排序后写入，后写覆盖先写 */
const buildFolderMappings = ({ folderCollection, iconsDir }) => {
  const folderNames = {};
  const lightIcons = new Set();
  const entries = folderCollection.supported
    .filter((entry) => entry.icon && !entry.disabled)
    .sort((a, b) => byCodePoint(a.icon, b.icon));
  for (const entry of entries) {
    if (!fs.existsSync(path.join(iconsDir, folderIconFile(entry.icon, false)))) throw new Error(`缺少文件夹图标 ${entry.icon}`);
    if (entry.light) {
      if (!fs.existsSync(path.join(iconsDir, folderIconFile(entry.icon, true)))) throw new Error(`缺少浅色文件夹图标 ${entry.icon}`);
      lightIcons.add(entry.icon);
    }
    for (const name of entry.extensions ?? []) folderNames[name.toLowerCase()] = entry.icon;
  }
  return { folderNames, usedIcons: new Set(Object.values(folderNames)), lightIcons };
};

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-file-icons-'));
try {
  const vscodeIcons = await loadVscodeIcons(workDir);
  const files = buildFileMappings(vscodeIcons, await loadVscodeLanguages(workDir));
  const folders = buildFolderMappings(vscodeIcons);

  const copied = ['default_file.svg', 'default_folder.svg'];
  for (const icon of files.usedIcons) {
    copied.push(fileIconFile(icon, false));
    if (files.lightIcons.has(icon)) copied.push(fileIconFile(icon, true));
  }
  for (const icon of folders.usedIcons) {
    copied.push(folderIconFile(icon, false));
    if (folders.lightIcons.has(icon)) copied.push(folderIconFile(icon, true));
  }
  fs.rmSync(OUT_ICONS_DIR, { recursive: true, force: true });
  fs.mkdirSync(OUT_ICONS_DIR, { recursive: true });
  for (const name of copied) fs.copyFileSync(path.join(vscodeIcons.iconsDir, name), path.join(OUT_ICONS_DIR, name));
  fs.copyFileSync(vscodeIcons.licenseFile, path.join(OUT_ICONS_DIR, 'LICENSE'));

  const fileLight = [...files.lightIcons].filter((icon) => files.usedIcons.has(icon)).sort(byCodePoint);
  const folderLight = [...folders.lightIcons].filter((icon) => folders.usedIcons.has(icon)).sort(byCodePoint);
  fs.writeFileSync(OUT_MODULE, `/**
 * 文件与文件夹图标映射，由 scripts/gen-file-icons.mjs 从 vscode-icons（MIT，https://github.com/vscode-icons/vscode-icons ，
 * 提交 ${VSCODE_ICONS_SHA}）的 src/iconsManifest 与 VS Code（提交 ${VSCODE_SHA}）内置语言扩展声明生成，请勿手工编辑。
 * 文件优先级从高到低：vscode-icons 显式声明的文件名、扩展名，VS Code / vscode-icons 语言声明的文件名、
 * filenamePatterns（按模式长度降序）与扩展名；键均为小写。
 */

/** @type {Readonly<Record<string, string>>} 显式声明的完整文件名（小写）到图标名；可带直接父文件夹前缀，如 .husky/pre-commit */
export const FILE_ICON_NAMES = Object.freeze(${JSON.stringify(sortedObject(files.names))});

/** @type {Readonly<Record<string, string>>} 显式声明的扩展名（小写、不含开头的点，可含多段如 d.ts）到图标名 */
export const FILE_ICON_EXTENSIONS = Object.freeze(${JSON.stringify(sortedObject(files.extensions))});

/** @type {Readonly<Record<string, string>>} 语言声明的完整文件名（小写）到图标名 */
export const FILE_ICON_LANG_NAMES = Object.freeze(${JSON.stringify(sortedObject(files.langNames))});

/** @type {Readonly<Record<string, string>>} 语言声明的文件名匹配模式（小写 glob，按模式长度降序排列）到图标名 */
export const FILE_ICON_LANG_PATTERNS = Object.freeze(${JSON.stringify(files.langPatterns)});

/** @type {Readonly<Record<string, string>>} 语言声明的扩展名（小写、不含开头的点）到图标名 */
export const FILE_ICON_LANG_EXTENSIONS = Object.freeze(${JSON.stringify(sortedObject(files.langExtensions))});

/** @type {readonly string[]} 提供浅色主题变体（file_type_light_*.svg）的图标名 */
export const FILE_ICON_LIGHT_VARIANTS = Object.freeze(${JSON.stringify(fileLight)});

/** @type {Readonly<Record<string, string>>} 文件夹名（小写）到图标名 */
export const FOLDER_ICON_NAMES = Object.freeze(${JSON.stringify(sortedObject(folders.folderNames))});

/** @type {readonly string[]} 提供浅色主题变体（folder_type_light_*.svg）的文件夹图标名 */
export const FOLDER_ICON_LIGHT_VARIANTS = Object.freeze(${JSON.stringify(folderLight)});
`);
  console.log(`已写入 ${path.relative(process.cwd(), OUT_MODULE)}，复制 ${copied.length} 个 SVG 到 ${path.relative(process.cwd(), OUT_ICONS_DIR)}`);
} finally {
  fs.rmSync(workDir, { recursive: true, force: true });
}
