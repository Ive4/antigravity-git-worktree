import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const MIN_COMPOSER_GIT_BAR_VERSION = '2.20.0-beta.14';
export const POWERTOOLS_STATUSES = Object.freeze([
  'active',
  'feature_disabled',
  'plugin_disabled',
  'unsupported_version',
  'not_installed',
  'unavailable',
]);
export const DEFAULT_POWERTOOLS_CACHE_TTL_MS = 5_000;
export const MAX_PLUGIN_JSON_BYTES = 64 * 1024;
export const MAX_SETTINGS_JSON_BYTES = 512 * 1024;
export const MAX_SOURCE_SCAN_BYTES = 1024 * 1024;

const SEMVER_PATTERN = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const NUMERIC_IDENT_PATTERN = /^\d+$/;
const COMPOSER_GIT_BAR_PATTERN = /\bcomposerGitBar\b/;
const TRUSTED_COMPANION_SLOTS_PATTERN = /\btrustedCompanionSlots\b/;
const UI_SLOTS_PLUGIN_ID = 'antigravity-git-worktree';

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isMissingFileError(error) {
  return error?.code === 'ENOENT' || error?.code === 'ENOTDIR';
}

function safeHomedir() {
  try {
    const home = os.homedir();
    return typeof home === 'string' ? home.trim() : '';
  } catch {
    return '';
  }
}

/**
 * 解析 Agy Powertools 版本号（支持 `v` 前缀、预发布段与构建元数据）。
 * 无法解析时返回 `null`。
 *
 * @param {unknown} rawVersion 原始版本字符串
 * @returns {{ major: number, minor: number, patch: number, prerelease: string[] } | null} 解析后的语义版本对象
 */
export function parsePowertoolsVersion(rawVersion) {
  if (typeof rawVersion !== 'string') {
    return null;
  }
  const trimmed = rawVersion.trim();
  const match = SEMVER_PATTERN.exec(trimmed);
  if (!match) {
    return null;
  }
  const major = Number.parseInt(match[1], 10);
  const minor = Number.parseInt(match[2], 10);
  const patch = Number.parseInt(match[3], 10);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null;
  }
  const prerelease = match[4]
    ? match[4].split('.').filter((part) => part.length > 0)
    : [];
  return { major, minor, patch, prerelease };
}

/**
 * 按 SemVer 2.0 规则比较两个 Agy Powertools 版本号。
 * 返回 `-1`（a < b）、`0`（a == b）、`1`（a > b），任意一侧不可解析时返回 `null`。
 *
 * @param {unknown} a 版本 A
 * @param {unknown} b 版本 B
 * @returns {-1 | 0 | 1 | null} 比较结果
 */
export function comparePowertoolsVersion(a, b) {
  const parsedA = parsePowertoolsVersion(a);
  const parsedB = parsePowertoolsVersion(b);
  if (!parsedA || !parsedB) {
    return null;
  }

  for (const field of ['major', 'minor', 'patch']) {
    if (parsedA[field] !== parsedB[field]) {
      return parsedA[field] < parsedB[field] ? -1 : 1;
    }
  }

  const preA = parsedA.prerelease;
  const preB = parsedB.prerelease;
  if (preA.length === 0 && preB.length === 0) {
    return 0;
  }
  if (preA.length === 0) {
    return 1;
  }
  if (preB.length === 0) {
    return -1;
  }

  const maxLen = Math.max(preA.length, preB.length);
  for (let i = 0; i < maxLen; i += 1) {
    if (i >= preA.length) {
      return -1;
    }
    if (i >= preB.length) {
      return 1;
    }
    const idA = preA[i];
    const idB = preB[i];
    if (idA === idB) {
      continue;
    }
    const numA = NUMERIC_IDENT_PATTERN.test(idA);
    const numB = NUMERIC_IDENT_PATTERN.test(idB);
    if (numA && numB) {
      const nA = Number.parseInt(idA, 10);
      const nB = Number.parseInt(idB, 10);
      if (nA !== nB) {
        return nA < nB ? -1 : 1;
      }
      continue;
    }
    if (numA !== numB) {
      return numA ? -1 : 1;
    }
    return idA < idB ? -1 : 1;
  }

  return 0;
}

/**
 * 解析只读探测 Agy Powertools 所需的插件安装目录与用户数据目录。
 * 绝不写入或修改目标目录中的任何文件。
 *
 * @param {{
 *   homeDir?: string,
 *   pluginDir?: string,
 *   dataDir?: string,
 *   env?: NodeJS.ProcessEnv,
 *   pluginRootDir?: string,
 * }} [options={}] 路径覆盖与环境变量上下文
 * @returns {{ primaryPluginDir: string, fallbackPluginDir: string | null, dataDir: string }} 探测路径集合
 */
export function resolvePowertoolsPaths({
  homeDir,
  pluginDir,
  dataDir,
  env = process.env,
  pluginRootDir,
} = {}) {
  const home = (typeof homeDir === 'string' && homeDir.trim()) ? homeDir.trim() : safeHomedir();
  const envPluginDir = typeof env?.AG_POWERTOOLS_PLUGIN_DIR === 'string'
    ? env.AG_POWERTOOLS_PLUGIN_DIR.trim()
    : '';
  const explicitPluginDir = typeof pluginDir === 'string' ? pluginDir.trim() : '';

  const primaryPluginDir = explicitPluginDir
    || envPluginDir
    || (home ? path.join(home, '.gemini', 'config', 'plugins', 'agy-powertools') : '');

  let fallbackPluginDir = null;
  if (!explicitPluginDir && !envPluginDir && typeof pluginRootDir === 'string' && pluginRootDir.trim()) {
    const resolvedRoot = path.resolve(pluginRootDir.trim());
    const parentDir = path.dirname(resolvedRoot);
    if (path.basename(parentDir) === 'plugins') {
      const sibling = path.resolve(resolvedRoot, '..', 'agy-powertools');
      if (sibling !== primaryPluginDir) {
        fallbackPluginDir = sibling;
      }
    }
  }

  const envDataDir = typeof env?.AG_POWERTOOLS_DATA_DIR === 'string'
    ? env.AG_POWERTOOLS_DATA_DIR.trim()
    : '';
  const explicitDataDir = typeof dataDir === 'string' ? dataDir.trim() : '';
  const resolvedDataDir = explicitDataDir
    || envDataDir
    || (home ? path.join(home, '.gemini', 'antigravity', 'plugin_data', 'agy-powertools') : '');

  return {
    primaryPluginDir,
    fallbackPluginDir,
    dataDir: resolvedDataDir,
  };
}

/**
 * 构造统一结构的降级不可用状态对象，用于异常或损坏配置场景下的安全回退。
 *
 * @param {number} checkedAt 检测时间戳（毫秒）
 * @param {Record<string, unknown>} [partial={}] 可覆盖的已知元数据字段
 * @returns {{
 *   status: 'unavailable',
 *   installed: boolean,
 *   version: string | null,
 *   supportsComposerGitBar: boolean,
 *   pluginEnabled: boolean | null,
 *   composerGitBarEnabled: boolean,
 *   settingsReadable: boolean,
 *   checkedAt: number,
 * }} 规范化的不可用探测结果
 */
export function createUnavailablePowertoolsState(checkedAt, partial = {}) {
  return {
    status: 'unavailable',
    installed: false,
    version: null,
    supportsComposerGitBar: false,
    supportsUiSlots: false,
    uiSlotsTrusted: false,
    uiOverviewEnabled: false,
    uiComposerEnabled: false,
    pluginEnabled: null,
    composerGitBarEnabled: false,
    settingsReadable: false,
    checkedAt,
    ...partial,
  };
}

async function readBoundedTextFile(filePath, maxBytes) {
  let stat;
  try {
    stat = await fs.stat(filePath);
  } catch (error) {
    if (isMissingFileError(error)) {
      return { kind: 'missing' };
    }
    return { kind: 'error', error };
  }
  if (!stat.isFile() || stat.size > maxBytes) {
    return { kind: 'invalid' };
  }
  try {
    const content = await fs.readFile(filePath, 'utf8');
    return { kind: 'ok', content };
  } catch (error) {
    if (isMissingFileError(error)) {
      return { kind: 'missing' };
    }
    return { kind: 'error', error };
  }
}

async function statKind(targetPath) {
  try {
    const stat = await fs.stat(targetPath);
    if (stat.isFile()) return 'file';
    if (stat.isDirectory()) return 'dir';
    return 'other';
  } catch (error) {
    if (isMissingFileError(error)) {
      return 'missing';
    }
    return 'error';
  }
}

async function readBoundedJsonObject(filePath, maxBytes) {
  const result = await readBoundedTextFile(filePath, maxBytes);
  if (result.kind !== 'ok') {
    return result;
  }
  try {
    const parsed = JSON.parse(result.content);
    if (!isPlainObject(parsed)) {
      return { kind: 'invalid' };
    }
    return { kind: 'ok', data: parsed };
  } catch {
    return { kind: 'invalid' };
  }
}

async function checkComposerGitBarSupport(pluginDir, version) {
  const settingsSource = await readBoundedTextFile(path.join(pluginDir, 'lib', 'settings.mjs'), MAX_SOURCE_SCAN_BYTES);
  if (settingsSource.kind === 'ok') {
    return COMPOSER_GIT_BAR_PATTERN.test(settingsSource.content);
  }

  const gitContextKind = await statKind(path.join(pluginDir, 'lib', 'git-context.mjs'));
  if (gitContextKind === 'file') {
    return true;
  }

  const libDirKind = await statKind(path.join(pluginDir, 'lib'));
  if (libDirKind === 'dir') {
    return false;
  }

  if (!version) {
    return false;
  }
  const cmp = comparePowertoolsVersion(version, MIN_COMPOSER_GIT_BAR_VERSION);
  return cmp !== null && cmp >= 0;
}

async function checkUiSlotsSupport(pluginDir) {
  const bridgeKind = await statKind(path.join(pluginDir, 'lib', 'companion-slots-bridge.mjs'));
  if (bridgeKind === 'file') {
    return true;
  }
  const settingsSource = await readBoundedTextFile(path.join(pluginDir, 'lib', 'settings.mjs'), MAX_SOURCE_SCAN_BYTES);
  if (settingsSource.kind === 'ok') {
    return TRUSTED_COMPANION_SLOTS_PATTERN.test(settingsSource.content);
  }
  return false;
}

function makeNotInstalledState(checkedAt) {
  return {
    status: 'not_installed',
    installed: false,
    version: null,
    supportsComposerGitBar: false,
    supportsUiSlots: false,
    uiSlotsTrusted: false,
    uiOverviewEnabled: false,
    uiComposerEnabled: false,
    pluginEnabled: null,
    composerGitBarEnabled: false,
    settingsReadable: false,
    checkedAt,
  };
}

/**
 * 纯只读探测本机 Agy Powertools 插件安装、版本能力（`composerGitBar` / 通用 UI Slots）与启用状态。
 * 任何文件系统错误、权限不足或 JSON 损坏均被安全吞并并降级为结构化状态，绝不抛错。
 *
 * @param {{
 *   homeDir?: string,
 *   pluginDir?: string,
 *   dataDir?: string,
 *   env?: NodeJS.ProcessEnv,
 *   pluginRootDir?: string,
 *   nowFn?: () => number,
 * }} [options={}] 探测配置与测试注入项
 * @returns {Promise<{
 *   status: 'active' | 'feature_disabled' | 'plugin_disabled' | 'unsupported_version' | 'not_installed' | 'unavailable',
 *   installed: boolean,
 *   version: string | null,
 *   supportsComposerGitBar: boolean,
 *   supportsUiSlots: boolean,
 *   uiSlotsTrusted: boolean,
 *   uiOverviewEnabled: boolean,
 *   uiComposerEnabled: boolean,
 *   pluginEnabled: boolean | null,
 *   composerGitBarEnabled: boolean,
 *   settingsReadable: boolean,
 *   checkedAt: number,
 * }>} 只读探测结果
 */
export async function detectPowertoolsIntegration(options = {}) {
  const nowFn = typeof options.nowFn === 'function' ? options.nowFn : Date.now;
  const checkedAt = nowFn();

  try {
    const { primaryPluginDir, fallbackPluginDir, dataDir } = resolvePowertoolsPaths(options);
    if (!primaryPluginDir && !fallbackPluginDir) {
      return makeNotInstalledState(checkedAt);
    }

    let resolvedPluginDir = null;
    let pluginManifestResult = { kind: 'missing' };

    if (primaryPluginDir) {
      pluginManifestResult = await readBoundedJsonObject(
        path.join(primaryPluginDir, 'plugin.json'),
        MAX_PLUGIN_JSON_BYTES,
      );
      if (pluginManifestResult.kind !== 'missing') {
        resolvedPluginDir = primaryPluginDir;
      }
    }

    if (pluginManifestResult.kind === 'missing' && fallbackPluginDir) {
      pluginManifestResult = await readBoundedJsonObject(
        path.join(fallbackPluginDir, 'plugin.json'),
        MAX_PLUGIN_JSON_BYTES,
      );
      if (pluginManifestResult.kind !== 'missing') {
        resolvedPluginDir = fallbackPluginDir;
      }
    }

    if (pluginManifestResult.kind === 'missing' || !resolvedPluginDir) {
      return makeNotInstalledState(checkedAt);
    }
    if (pluginManifestResult.kind !== 'ok') {
      return createUnavailablePowertoolsState(checkedAt);
    }

    const manifest = pluginManifestResult.data;
    if (typeof manifest.name === 'string' && manifest.name.trim() && manifest.name.trim() !== 'agy-powertools') {
      return makeNotInstalledState(checkedAt);
    }

    const version = (typeof manifest.version === 'string' && manifest.version.trim())
      ? manifest.version.trim()
      : null;

    const [supportsComposerGitBar, supportsUiSlots] = await Promise.all([
      checkComposerGitBarSupport(resolvedPluginDir, version),
      checkUiSlotsSupport(resolvedPluginDir),
    ]);
    if (!supportsComposerGitBar) {
      return {
        status: 'unsupported_version',
        installed: true,
        version,
        supportsComposerGitBar: false,
        supportsUiSlots,
        uiSlotsTrusted: false,
        uiOverviewEnabled: false,
        uiComposerEnabled: false,
        pluginEnabled: null,
        composerGitBarEnabled: false,
        settingsReadable: false,
        checkedAt,
      };
    }

    if (!dataDir) {
      return {
        status: 'feature_disabled',
        installed: true,
        version,
        supportsComposerGitBar: true,
        supportsUiSlots,
        uiSlotsTrusted: false,
        uiOverviewEnabled: false,
        uiComposerEnabled: false,
        pluginEnabled: true,
        composerGitBarEnabled: false,
        settingsReadable: false,
        checkedAt,
      };
    }

    const settingsResult = await readBoundedJsonObject(
      path.join(dataDir, 'settings.json'),
      MAX_SETTINGS_JSON_BYTES,
    );

    if (settingsResult.kind === 'missing') {
      return {
        status: 'feature_disabled',
        installed: true,
        version,
        supportsComposerGitBar: true,
        supportsUiSlots,
        uiSlotsTrusted: false,
        uiOverviewEnabled: false,
        uiComposerEnabled: false,
        pluginEnabled: true,
        composerGitBarEnabled: false,
        settingsReadable: false,
        checkedAt,
      };
    }
    if (settingsResult.kind !== 'ok') {
      return createUnavailablePowertoolsState(checkedAt, {
        installed: true,
        version,
        supportsComposerGitBar: true,
        supportsUiSlots,
      });
    }

    const settings = settingsResult.data;
    const pluginEnabled = settings.enabled !== false;
    const composerGitBarFlag = settings.composerGitBar === true;
    const trustedList = Array.isArray(settings.trustedCompanionSlots)
      ? settings.trustedCompanionSlots
      : [];
    const disabledList = Array.isArray(settings.disabledCompanionSlots)
      ? settings.disabledCompanionSlots
      : [];
    const uiSlotsTrusted = supportsUiSlots && trustedList.includes(UI_SLOTS_PLUGIN_ID);
    const uiOverviewEnabled = Boolean(
      pluginEnabled
      && uiSlotsTrusted
      && !disabledList.includes(`${UI_SLOTS_PLUGIN_ID}:overview`),
    );
    const uiComposerEnabled = Boolean(
      pluginEnabled
      && uiSlotsTrusted
      && !disabledList.includes(`${UI_SLOTS_PLUGIN_ID}:composer`),
    );

    let status;
    let composerGitBarEnabled = false;
    if (!pluginEnabled) {
      status = 'plugin_disabled';
    } else if (composerGitBarFlag) {
      status = 'active';
      composerGitBarEnabled = true;
    } else {
      status = 'feature_disabled';
    }

    return {
      status,
      installed: true,
      version,
      supportsComposerGitBar: true,
      supportsUiSlots,
      uiSlotsTrusted,
      uiOverviewEnabled,
      uiComposerEnabled,
      pluginEnabled,
      composerGitBarEnabled,
      settingsReadable: true,
      checkedAt,
    };
  } catch {
    return createUnavailablePowertoolsState(checkedAt);
  }
}

/**
 * 创建带 TTL 缓存与并发 single-flight 去重的 Agy Powertools 只读探测器。
 *
 * @param {{
 *   cacheTtlMs?: number,
 *   nowFn?: () => number,
 *   detectFn?: typeof detectPowertoolsIntegration,
 *   homeDir?: string,
 *   pluginDir?: string,
 *   dataDir?: string,
 *   env?: NodeJS.ProcessEnv,
 *   pluginRootDir?: string,
 * }} [options={}] 缓存与探测配置
 * @returns {{ detect: (opts?: { forceRefresh?: boolean }) => Promise<Awaited<ReturnType<typeof detectPowertoolsIntegration>>> }} 探测器实例
 */
export function createPowertoolsDetector(options = {}) {
  const cacheTtlMs = (typeof options.cacheTtlMs === 'number' && Number.isFinite(options.cacheTtlMs) && options.cacheTtlMs >= 0)
    ? options.cacheTtlMs
    : DEFAULT_POWERTOOLS_CACHE_TTL_MS;
  const nowFn = typeof options.nowFn === 'function' ? options.nowFn : Date.now;
  const detectFn = typeof options.detectFn === 'function' ? options.detectFn : detectPowertoolsIntegration;
  const baseOptions = {
    homeDir: options.homeDir,
    pluginDir: options.pluginDir,
    dataDir: options.dataDir,
    env: options.env,
    pluginRootDir: options.pluginRootDir,
    nowFn,
  };

  let cachedState = null;
  let cachedAt = 0;
  let inflight = null;

  const runDetect = async () => {
    try {
      const result = await detectFn(baseOptions);
      cachedState = result;
      cachedAt = nowFn();
      return result;
    } catch {
      const fallback = createUnavailablePowertoolsState(nowFn());
      cachedState = fallback;
      cachedAt = fallback.checkedAt;
      return fallback;
    }
  };

  const detect = async ({ forceRefresh = false } = {}) => {
    if (!forceRefresh && cachedState && (nowFn() - cachedAt) < cacheTtlMs) {
      return cachedState;
    }
    if (!forceRefresh && inflight) {
      return inflight;
    }
    if (forceRefresh && inflight) {
      await inflight;
    }
    const promise = runDetect();
    inflight = promise;
    try {
      return await promise;
    } finally {
      if (inflight === promise) {
        inflight = null;
      }
    }
  };

  return { detect };
}
