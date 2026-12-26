import { randomBytes } from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { isPathInside, toPathKey } from './discovery.mjs';
import { resolveSharedHostPrefsPath } from './preferences.mjs';

export const HOST_FOCUS_TTL_MS = 15_000;
const HOST_FOCUS_FUTURE_SKEW_MS = 5_000;

/**
 * 解析跨进程共享的宿主跳转聚焦请求文件 `host-focus.json` 路径。
 * 宿主 worker 会剥离 `ANTIGRAVITY_*` 环境变量，因此统一与共享 `prefs.json` 同目录存放。
 *
 * @param {{ homeDir?: string, dataDir?: string }} [options={}] 可选目录覆盖（供测试或宿主传入 `dataDir` 使用）
 * @returns {string} 聚焦请求 JSON 文件绝对路径，无法解析时返回空字符串
 */
export function resolveSharedHostFocusPath({ homeDir, dataDir } = {}) {
  if (typeof dataDir === 'string' && dataDir.trim().length > 0) {
    return path.join(dataDir.trim(), 'host-focus.json');
  }
  const prefsPath = resolveSharedHostPrefsPath({ homeDir });
  return prefsPath ? path.join(path.dirname(prefsPath), 'host-focus.json') : '';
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
 * 原子写入一次性仓库/工作树聚焦请求供 Git Graph Sidecar 读取。
 *
 * @param {{ repoId?: string | null, worktreePath?: string | null, gitCommonDir?: string | null }} target 目标仓库与工作树信息
 * @param {{ filePath?: string, homeDir?: string, dataDir?: string, now?: number }} [options={}] 路径与时间覆盖
 * @returns {Promise<{ version: 1, nonce: string, repoId: string, worktreePath: string, gitCommonDir: string, createdAt: number } | null>}
 */
export async function writeHostFocusRequest(target, options = {}) {
  const filePath = (typeof options.filePath === 'string' && options.filePath.trim())
    ? options.filePath.trim()
    : resolveSharedHostFocusPath({ homeDir: options.homeDir, dataDir: options.dataDir });

  const repoId = typeof target?.repoId === 'string' ? target.repoId.trim() : '';
  const worktreePath = typeof target?.worktreePath === 'string' ? target.worktreePath.trim() : '';
  const gitCommonDir = typeof target?.gitCommonDir === 'string' ? target.gitCommonDir.trim() : '';

  if (!filePath || (!repoId && !worktreePath)) {
    return null;
  }

  const now = typeof options.now === 'number' && Number.isFinite(options.now)
    ? options.now
    : Date.now();
  const payload = {
    version: 1,
    nonce: `${now}-${randomBytes(6).toString('hex')}`,
    repoId,
    worktreePath,
    gitCommonDir,
    createdAt: now,
  };
  await atomicWriteJson(filePath, payload);
  return payload;
}

/**
 * 读取并校验尚在 TTL 内的聚焦请求；文件缺失、损坏或过期时返回 `null`。
 *
 * @param {{ filePath?: string, homeDir?: string, dataDir?: string, now?: number, ttlMs?: number }} [options={}]
 * @returns {Promise<{ nonce: string, repoId: string | null, worktreePath: string | null, gitCommonDir: string | null, createdAt: number } | null>}
 */
export async function readFreshHostFocusRequest({
  filePath,
  homeDir,
  dataDir,
  now = Date.now(),
  ttlMs = HOST_FOCUS_TTL_MS,
} = {}) {
  const targetPath = (typeof filePath === 'string' && filePath.trim())
    ? filePath.trim()
    : resolveSharedHostFocusPath({ homeDir, dataDir });
  if (!targetPath) {
    return null;
  }

  let parsed;
  try {
    const raw = await fs.readFile(targetPath, 'utf8');
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }
  if (parsed.version !== 1) {
    return null;
  }
  const nonce = typeof parsed.nonce === 'string' ? parsed.nonce.trim() : '';
  const createdAt = typeof parsed.createdAt === 'number' && Number.isFinite(parsed.createdAt)
    ? parsed.createdAt
    : NaN;
  const repoId = typeof parsed.repoId === 'string' ? parsed.repoId.trim() : '';
  const worktreePath = typeof parsed.worktreePath === 'string' ? parsed.worktreePath.trim() : '';
  const gitCommonDir = typeof parsed.gitCommonDir === 'string' ? parsed.gitCommonDir.trim() : '';

  if (!nonce || !Number.isFinite(createdAt)) {
    return null;
  }
  const ageMs = now - createdAt;
  if (ageMs < -HOST_FOCUS_FUTURE_SKEW_MS || ageMs > ttlMs) {
    return null;
  }
  if (!repoId && !worktreePath) {
    return null;
  }

  return {
    nonce,
    repoId: repoId || null,
    worktreePath: worktreePath || null,
    gitCommonDir: gitCommonDir || null,
    createdAt,
  };
}

/**
 * 将聚焦请求解析为当前工作区已发现仓库列表中的 `repoId` 与 `selectedWorktreePath`。
 * 若请求路径与当前对话默认工作树相同，`selectedWorktreePath` 返回 `null` 以复用默认视角。
 *
 * @param {{ repoId?: string | null, worktreePath?: string | null, gitCommonDir?: string | null } | null} focusReq
 * @param {Array<Record<string, any>>} discoveredRepos
 * @returns {{ repoId: string, selectedWorktreePath: string | null, worktreePath: string | null } | null}
 */
export function resolveHostFocusSelection(focusReq, discoveredRepos) {
  if (!focusReq || !Array.isArray(discoveredRepos) || discoveredRepos.length === 0) {
    return null;
  }

  const targetWtKey = focusReq.worktreePath ? toPathKey(focusReq.worktreePath) : null;
  const targetRepoId = focusReq.repoId || (focusReq.gitCommonDir ? toPathKey(focusReq.gitCommonDir) : null);

  // 1. Exact repo worktreePath match
  if (targetWtKey) {
    for (const repo of discoveredRepos) {
      if (repo?.worktreePath && toPathKey(repo.worktreePath) === targetWtKey) {
        return {
          repoId: repo.id,
          selectedWorktreePath: null,
          worktreePath: repo.worktreePath,
        };
      }
    }

    // 2. Linked worktree match inside repo.worktrees
    for (const repo of discoveredRepos) {
      const worktrees = Array.isArray(repo?.worktrees) ? repo.worktrees : [];
      for (const wt of worktrees) {
        if (!wt || wt.prunable || !wt.path) continue;
        const wtKey = wt.pathKey || toPathKey(wt.path);
        if (wtKey && wtKey === targetWtKey) {
          const convPath = repo.conversationWorktreePath || repo.worktreePath || '';
          const convKey = convPath ? toPathKey(convPath) : null;
          return {
            repoId: repo.id,
            selectedWorktreePath: convKey && convKey === targetWtKey ? null : wt.path,
            worktreePath: wt.path,
          };
        }
      }
    }
  }

  // 3. Direct repo.id / gitCommonDir match
  if (targetRepoId) {
    for (const repo of discoveredRepos) {
      if (!repo) continue;
      if (
        repo.id === targetRepoId
        || (repo.gitCommonDir && toPathKey(repo.gitCommonDir) === targetRepoId)
      ) {
        return {
          repoId: repo.id,
          selectedWorktreePath: null,
          worktreePath: repo.worktreePath ?? null,
        };
      }
    }
  }

  // 4. Longest subdirectory containment match
  if (focusReq.worktreePath) {
    let bestMatch = null;
    let bestLen = -1;

    const consider = (repo, candidatePath) => {
      if (!repo || !candidatePath) return;
      if (!isPathInside(candidatePath, focusReq.worktreePath)) return;
      const candKey = toPathKey(candidatePath);
      if (!candKey || candKey.length <= bestLen) return;
      bestLen = candKey.length;
      const convPath = repo.conversationWorktreePath || repo.worktreePath || '';
      const convKey = convPath ? toPathKey(convPath) : null;
      bestMatch = {
        repoId: repo.id,
        selectedWorktreePath: convKey && convKey === candKey ? null : candidatePath,
        worktreePath: candidatePath,
      };
    };

    for (const repo of discoveredRepos) {
      if (!repo) continue;
      if (repo.worktreePath) {
        consider(repo, repo.worktreePath);
      }
      const worktrees = Array.isArray(repo.worktrees) ? repo.worktrees : [];
      for (const wt of worktrees) {
        if (!wt || wt.prunable || !wt.path) continue;
        consider(repo, wt.path);
      }
    }

    if (bestMatch) {
      return bestMatch;
    }
  }

  return null;
}

/**
 * 监听 `host-focus.json` 所在目录的变化，仅在出现新 `nonce` 的有效请求时回调。
 *
 * @param {{
 *   filePath?: string,
 *   homeDir?: string,
 *   onFocusChange?: (req: object) => void,
 *   nowFn?: () => number,
 *   ttlMs?: number,
 *   debounceMs?: number
 * }} [options={}]
 * @returns {{ close: () => void, getFilePath: () => string }}
 */
export function createHostFocusWatcher({
  filePath,
  homeDir,
  onFocusChange,
  nowFn = Date.now,
  ttlMs = HOST_FOCUS_TTL_MS,
  debounceMs = 25,
} = {}) {
  const targetPath = (typeof filePath === 'string' && filePath.trim())
    ? filePath.trim()
    : resolveSharedHostFocusPath({ homeDir });
  if (!targetPath) {
    return {
      close: () => {},
      getFilePath: () => '',
    };
  }

  const dir = path.dirname(targetPath);
  const targetBase = path.basename(targetPath);
  let lastSeenNonce = null;
  let closed = false;
  let timer = null;
  let watcher = null;

  const checkFile = async () => {
    if (closed) return;
    const req = await readFreshHostFocusRequest({
      filePath: targetPath,
      now: nowFn(),
      ttlMs,
    });
    if (closed || !req || req.nonce === lastSeenNonce) {
      return;
    }
    lastSeenNonce = req.nonce;
    try {
      onFocusChange?.(req);
    } catch {
      // Ignore listener errors so watcher keeps operating.
    }
  };

  const scheduleCheck = () => {
    if (closed) return;
    if (timer) {
      clearTimeout(timer);
    }
    timer = setTimeout(() => {
      timer = null;
      void checkFile();
    }, debounceMs);
    timer.unref?.();
  };

  try {
    fsSync.mkdirSync(dir, { recursive: true });
    watcher = fsSync.watch(dir, { persistent: false }, (_eventType, filename) => {
      if (closed) return;
      if (!filename) {
        scheduleCheck();
        return;
      }
      const name = String(filename);
      if (name === targetBase || name.startsWith(targetBase)) {
        scheduleCheck();
      }
    });
    watcher.on?.('error', () => {
      // Swallow transient fs.watch errors (e.g. directory removal during teardown).
    });
  } catch {
    watcher = null;
  }

  return {
    close: () => {
      closed = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (watcher) {
        try {
          watcher.close();
        } catch {
          // Ignore close error.
        }
        watcher = null;
      }
    },
    getFilePath: () => targetPath,
  };
}
