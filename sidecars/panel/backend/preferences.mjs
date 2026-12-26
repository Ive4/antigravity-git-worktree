import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AppError, ERROR_CODES } from './git-runner.mjs';

export const ALLOWED_LOCALES = Object.freeze(['auto', 'zh-CN', 'en']);
export const ALLOWED_GRAPH_SCOPES = Object.freeze(['auto', 'all']);
export const ALLOWED_TABS = Object.freeze(['changes', 'graph']);
export const ALLOWED_UPDATE_STRATEGIES = Object.freeze(['merge', 'rebase', 'ff-only']);
export const ALLOWED_AUTO_FETCH_INTERVALS = Object.freeze([0, 60, 180, 300, 600]);
export const MIN_SPLIT_RATIO = 0.15;
export const MAX_SPLIT_RATIO = 0.85;

export const DEFAULT_PREFERENCES = Object.freeze({
  locale: 'auto',
  graphScope: 'auto',
  splitRatio: 0.42,
  activeTab: 'changes',
  reposCollapsed: false,
  worktreesCollapsed: false,
  graphBranchesOpen: false,
  defaultUpdateStrategy: 'merge',
  autoStashOnUpdate: true,
  autoFetchIntervalSec: 180,
  hostOverviewEnabled: true,
  hostComposerEnabled: false,
  hostQuickActionsEnabled: true,
});

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * 解析供宿主（如 Agy Powertools UI Slots worker）只读读取的跨进程共享偏好镜像路径。
 * 宿主 worker 运行环境会剥离 `ANTIGRAVITY_*` 变量，因此 Sidecar 写入偏好时会同步镜像至此固定用户目录路径。
 *
 * @param {{ homeDir?: string }} [options={}] 可选用户主目录覆盖（供测试注入）
 * @returns {string} 共享偏好镜像文件路径，无法解析主目录时返回空字符串
 */
export function resolveSharedHostPrefsPath({ homeDir } = {}) {
  let home = '';
  if (typeof homeDir === 'string' && homeDir.trim().length > 0) {
    home = homeDir.trim();
  } else {
    try {
      const detected = os.homedir();
      home = typeof detected === 'string' ? detected.trim() : '';
    } catch {
      home = '';
    }
  }
  if (!home) {
    return '';
  }
  return path.join(home, '.gemini', 'antigravity', 'plugin_data', 'antigravity-git-worktree', 'prefs.json');
}

/**
 * 解析当前运行模式下的偏好持久化文件路径。
 * 优先使用显式传入路径；其次读取宿主注入的 `ANTIGRAVITY_EXECUTABLE_DATA_DIR/prefs.json`；
 * Standalone 模式下默认写入 `os.tmpdir()/antigravity-git-worktree-prefs.json`。
 *
 * @param {string | null | undefined} [customPath] 显式覆写路径（供测试注入）
 * @returns {string} 偏好 JSON 文件绝对路径
 */
export function resolvePreferencesPath(customPath) {
  if (typeof customPath === 'string' && customPath.trim().length > 0) {
    return path.resolve(customPath);
  }
  const executableDataDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  if (typeof executableDataDir === 'string' && executableDataDir.trim().length > 0) {
    return path.join(executableDataDir, 'prefs.json');
  }
  return path.join(os.tmpdir(), 'antigravity-git-worktree-prefs.json');
}

/**
 * 按严格白名单校验并规范化偏好更新字段。
 * `locale` 限 `auto|zh-CN|en`、`graphScope` 限 `auto|all`、`splitRatio` 校验为有限数并钳制在 `0.15–0.85`，
 * `activeTab` 限 `changes|graph`、`defaultUpdateStrategy` 限 `merge|rebase|ff-only`、
 * `autoFetchIntervalSec` 限 `0|60|180|300|600`，`reposCollapsed`、`worktreesCollapsed`、`graphBranchesOpen` 与 `autoStashOnUpdate` 为布尔值。
 *
 * @param {unknown} rawPatch 客户端提交的偏好部分或完整字段对象
 * @returns {{
 *   locale?: 'auto' | 'zh-CN' | 'en',
 *   graphScope?: 'auto' | 'all',
 *   splitRatio?: number,
 *   activeTab?: 'changes' | 'graph',
 *   reposCollapsed?: boolean,
 *   worktreesCollapsed?: boolean,
 *   graphBranchesOpen?: boolean,
 *   defaultUpdateStrategy?: 'merge' | 'rebase' | 'ff-only',
 *   autoStashOnUpdate?: boolean,
 *   autoFetchIntervalSec?: 0 | 60 | 180 | 300 | 600,
 * }} 校验通过的规范化增量对象
 */
export function validatePreferencesPatch(rawPatch) {
  if (!isPlainObject(rawPatch)) {
    throw new AppError(ERROR_CODES.INVALID_REQUEST, 'Preferences payload must be a JSON object.');
  }

  const patch = {};

  if (rawPatch.locale !== undefined) {
    if (typeof rawPatch.locale !== 'string' || !ALLOWED_LOCALES.includes(rawPatch.locale)) {
      throw new AppError(
        ERROR_CODES.INVALID_REQUEST,
        `Invalid locale "${String(rawPatch.locale)}". Allowed: ${ALLOWED_LOCALES.join(', ')}.`,
      );
    }
    patch.locale = rawPatch.locale;
  }

  if (rawPatch.graphScope !== undefined) {
    if (typeof rawPatch.graphScope !== 'string' || !ALLOWED_GRAPH_SCOPES.includes(rawPatch.graphScope)) {
      throw new AppError(
        ERROR_CODES.INVALID_REQUEST,
        `Invalid graphScope "${String(rawPatch.graphScope)}". Allowed: ${ALLOWED_GRAPH_SCOPES.join(', ')}.`,
      );
    }
    patch.graphScope = rawPatch.graphScope;
  }

  if (rawPatch.splitRatio !== undefined) {
    if (typeof rawPatch.splitRatio !== 'number' || !Number.isFinite(rawPatch.splitRatio)) {
      throw new AppError(ERROR_CODES.INVALID_REQUEST, 'splitRatio must be a finite number.');
    }
    const clamped = Math.min(MAX_SPLIT_RATIO, Math.max(MIN_SPLIT_RATIO, rawPatch.splitRatio));
    patch.splitRatio = Number(clamped.toFixed(4));
  }

  if (rawPatch.activeTab !== undefined) {
    if (typeof rawPatch.activeTab !== 'string' || !ALLOWED_TABS.includes(rawPatch.activeTab)) {
      throw new AppError(
        ERROR_CODES.INVALID_REQUEST,
        `Invalid activeTab "${String(rawPatch.activeTab)}". Allowed: ${ALLOWED_TABS.join(', ')}.`,
      );
    }
    patch.activeTab = rawPatch.activeTab;
  }

  if (rawPatch.reposCollapsed !== undefined) {
    if (typeof rawPatch.reposCollapsed !== 'boolean') {
      throw new AppError(ERROR_CODES.INVALID_REQUEST, 'reposCollapsed must be a boolean.');
    }
    patch.reposCollapsed = rawPatch.reposCollapsed;
  }

  if (rawPatch.worktreesCollapsed !== undefined) {
    if (typeof rawPatch.worktreesCollapsed !== 'boolean') {
      throw new AppError(ERROR_CODES.INVALID_REQUEST, 'worktreesCollapsed must be a boolean.');
    }
    patch.worktreesCollapsed = rawPatch.worktreesCollapsed;
  }

  if (rawPatch.graphBranchesOpen !== undefined) {
    if (typeof rawPatch.graphBranchesOpen !== 'boolean') {
      throw new AppError(ERROR_CODES.INVALID_REQUEST, 'graphBranchesOpen must be a boolean.');
    }
    patch.graphBranchesOpen = rawPatch.graphBranchesOpen;
  }

  if (rawPatch.defaultUpdateStrategy !== undefined) {
    if (
      typeof rawPatch.defaultUpdateStrategy !== 'string' ||
      !ALLOWED_UPDATE_STRATEGIES.includes(rawPatch.defaultUpdateStrategy)
    ) {
      throw new AppError(
        ERROR_CODES.INVALID_REQUEST,
        `Invalid defaultUpdateStrategy "${String(rawPatch.defaultUpdateStrategy)}". Allowed: ${ALLOWED_UPDATE_STRATEGIES.join(', ')}.`,
      );
    }
    patch.defaultUpdateStrategy = rawPatch.defaultUpdateStrategy;
  }

  if (rawPatch.autoStashOnUpdate !== undefined) {
    if (typeof rawPatch.autoStashOnUpdate !== 'boolean') {
      throw new AppError(ERROR_CODES.INVALID_REQUEST, 'autoStashOnUpdate must be a boolean.');
    }
    patch.autoStashOnUpdate = rawPatch.autoStashOnUpdate;
  }

  if (rawPatch.autoFetchIntervalSec !== undefined) {
    if (
      typeof rawPatch.autoFetchIntervalSec !== 'number' ||
      !ALLOWED_AUTO_FETCH_INTERVALS.includes(rawPatch.autoFetchIntervalSec)
    ) {
      throw new AppError(
        ERROR_CODES.INVALID_REQUEST,
        `Invalid autoFetchIntervalSec "${String(rawPatch.autoFetchIntervalSec)}". Allowed: ${ALLOWED_AUTO_FETCH_INTERVALS.join(', ')}.`,
      );
    }
    patch.autoFetchIntervalSec = rawPatch.autoFetchIntervalSec;
  }

  for (const key of ['hostOverviewEnabled', 'hostComposerEnabled', 'hostQuickActionsEnabled']) {
    if (rawPatch[key] !== undefined) {
      if (typeof rawPatch[key] !== 'boolean') {
        throw new AppError(ERROR_CODES.INVALID_REQUEST, `${key} must be a boolean.`);
      }
      patch[key] = rawPatch[key];
    }
  }

  return patch;
}

function sanitizeStoredPreferences(rawStored) {
  const result = { ...DEFAULT_PREFERENCES };
  if (!isPlainObject(rawStored)) {
    return result;
  }
  if (typeof rawStored.locale === 'string' && ALLOWED_LOCALES.includes(rawStored.locale)) {
    result.locale = rawStored.locale;
  }
  if (typeof rawStored.graphScope === 'string' && ALLOWED_GRAPH_SCOPES.includes(rawStored.graphScope)) {
    result.graphScope = rawStored.graphScope;
  }
  if (typeof rawStored.splitRatio === 'number' && Number.isFinite(rawStored.splitRatio)) {
    const clamped = Math.min(MAX_SPLIT_RATIO, Math.max(MIN_SPLIT_RATIO, rawStored.splitRatio));
    result.splitRatio = Number(clamped.toFixed(4));
  }
  if (rawStored.activeTab === 'branches') {
    result.activeTab = 'graph';
  } else if (typeof rawStored.activeTab === 'string' && ALLOWED_TABS.includes(rawStored.activeTab)) {
    result.activeTab = rawStored.activeTab;
  }
  if (typeof rawStored.reposCollapsed === 'boolean') {
    result.reposCollapsed = rawStored.reposCollapsed;
  }
  if (typeof rawStored.worktreesCollapsed === 'boolean') {
    result.worktreesCollapsed = rawStored.worktreesCollapsed;
  }
  if (typeof rawStored.graphBranchesOpen === 'boolean') {
    result.graphBranchesOpen = rawStored.graphBranchesOpen;
  }
  if (
    typeof rawStored.defaultUpdateStrategy === 'string' &&
    ALLOWED_UPDATE_STRATEGIES.includes(rawStored.defaultUpdateStrategy)
  ) {
    result.defaultUpdateStrategy = rawStored.defaultUpdateStrategy;
  }
  if (typeof rawStored.autoStashOnUpdate === 'boolean') {
    result.autoStashOnUpdate = rawStored.autoStashOnUpdate;
  }
  if (
    typeof rawStored.autoFetchIntervalSec === 'number' &&
    ALLOWED_AUTO_FETCH_INTERVALS.includes(rawStored.autoFetchIntervalSec)
  ) {
    result.autoFetchIntervalSec = rawStored.autoFetchIntervalSec;
  }
  for (const key of ['hostOverviewEnabled', 'hostComposerEnabled', 'hostQuickActionsEnabled']) {
    if (typeof rawStored[key] === 'boolean') {
      result[key] = rawStored[key];
    }
  }
  return result;
}

async function atomicWriteJson(filePath, payload) {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  const tempName = `${path.basename(filePath)}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
  const tempPath = path.join(dir, tempName);
  const content = `${JSON.stringify(payload, null, 2)}\n`;

  try {
    await fs.writeFile(tempPath, content, 'utf8');
    await fs.rename(tempPath, filePath);
  } catch (error) {
    await fs.rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
}

/**
 * 创建带原子写入与内存串行队列的轻量用户偏好存储控制器。
 *
 * @param {{ filePath?: string }} [options] 可选自定义存储路径（用于测试隔离）
 * @returns {{
 *   filePath: string,
 *   load: () => Promise<object>,
 *   update: (rawPatch: unknown) => Promise<object>
 * }} 偏好读写控制器
 */
export function createPreferencesStore(options = {}) {
  const hasCustomFilePath = typeof options.filePath === 'string' && options.filePath.trim().length > 0;
  const filePath = resolvePreferencesPath(options.filePath);
  const sharedHostPrefsPath = hasCustomFilePath ? '' : resolveSharedHostPrefsPath();
  let writeChain = Promise.resolve();

  const readFromDisk = async () => {
    try {
      const rawText = await fs.readFile(filePath, 'utf8');
      const parsed = JSON.parse(rawText);
      return sanitizeStoredPreferences(parsed);
    } catch {
      return { ...DEFAULT_PREFERENCES };
    }
  };

  const load = () => writeChain.then(() => readFromDisk());

  const update = async (rawPatch) => {
    const patch = validatePreferencesPatch(rawPatch);
    const task = writeChain.then(async () => {
      const current = await readFromDisk();
      const next = {
        ...current,
        ...patch,
      };
      await atomicWriteJson(filePath, next);
      if (
        sharedHostPrefsPath
        && path.resolve(filePath) !== path.resolve(sharedHostPrefsPath)
      ) {
        await atomicWriteJson(sharedHostPrefsPath, next).catch(() => {});
      }
      return next;
    });
    // 单次更新失败不能阻断后续偏好读写链路
    writeChain = task.catch(() => {});
    return task;
  };

  return {
    filePath,
    load,
    update,
  };
}
