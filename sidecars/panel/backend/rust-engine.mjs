import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeFsPath, toFileUri } from './discovery.mjs';
import { READ_TIMEOUT_MS } from './git-runner.mjs';

const CIRCUIT_BREAKER_CRASH_LIMIT = 3;
const CIRCUIT_BREAKER_WINDOW_MS = 30_000;
const ENGINE_PROTOCOL_VERSION = 1;

function isExistingRegularFile(filePath) {
  if (typeof filePath !== 'string' || filePath.length === 0) {
    return false;
  }
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/**
 * 解析当前平台与环境可用的 Rust 只读加速引擎二进制路径。
 * 优先级：`AG_GIT_ENGINE=cli` 禁用 > `AG_GIT_ENGINE_BIN` 显式覆盖 >
 * `sidecars/panel/bin/ag-git-engine-<platform>-<arch>[.exe]` > `sidecars/panel/bin/ag-git-engine[.exe]` >
 * 开发态 `native/git-read-engine/target/release/ag-git-engine[.exe]`。
 *
 * @param {{
 *   pluginRootDir?: string | null,
 *   env?: NodeJS.ProcessEnv,
 *   platform?: string,
 *   arch?: string,
 *   fileExists?: (candidatePath: string) => boolean,
 * }} [options] 解析选项
 * @returns {string | null} 可执行二进制绝对路径；不可用或被禁用时返回 null
 */
export function resolveRustEngineBinaryPath({
  pluginRootDir = null,
  env = process.env,
  platform = process.platform,
  arch = process.arch,
  fileExists = isExistingRegularFile,
} = {}) {
  const mode = typeof env?.AG_GIT_ENGINE === 'string' ? env.AG_GIT_ENGINE.trim().toLowerCase() : '';
  if (mode === 'cli') {
    return null;
  }

  const explicitBin = typeof env?.AG_GIT_ENGINE_BIN === 'string' ? env.AG_GIT_ENGINE_BIN.trim() : '';
  if (explicitBin) {
    return fileExists(explicitBin) ? explicitBin : null;
  }

  if (typeof pluginRootDir !== 'string' || pluginRootDir.trim().length === 0) {
    return null;
  }

  const ext = platform === 'win32' ? '.exe' : '';
  const binDir = path.join(pluginRootDir, 'sidecars', 'panel', 'bin');
  const candidates = [
    path.join(binDir, `ag-git-engine-${platform}-${arch}${ext}`),
    path.join(binDir, `ag-git-engine${ext}`),
    path.join(pluginRootDir, 'native', 'git-read-engine', 'target', 'release', `ag-git-engine${ext}`),
  ];

  for (const candidate of candidates) {
    if (fileExists(candidate)) {
      return candidate;
    }
  }
  return null;
}

function createFileUriBuilder(worktreePath) {
  const root = worktreePath ? normalizeFsPath(worktreePath) : null;
  if (!root) {
    return () => null;
  }
  const prefix = root.endsWith('/') ? root : `${root}/`;
  return (relativePath) => {
    if (typeof relativePath !== 'string' || relativePath.length === 0) {
      return null;
    }
    const cleanRel = relativePath.replaceAll('\\', '/').replace(/^\/+/, '');
    if (!cleanRel) {
      return null;
    }
    return toFileUri(`${prefix}${cleanRel}`, { resolveRealpath: false });
  };
}

function attachFileUrisToStatus(raw, worktreePath) {
  if (!raw || typeof raw !== 'object' || !raw.branchInfo || !raw.changes) {
    return null;
  }
  const buildFileUri = createFileUriBuilder(worktreePath);
  const mapEntry = (entry) => ({
    ...entry,
    origPath: entry.origPath ?? null,
    fileUri: buildFileUri(entry.path),
  });
  return {
    branchInfo: {
      headOid: raw.branchInfo.headOid ?? null,
      branch: raw.branchInfo.branch ?? null,
      upstream: raw.branchInfo.upstream ?? null,
      ahead: Math.max(0, Number(raw.branchInfo.ahead ?? 0) || 0),
      behind: Math.max(0, Number(raw.branchInfo.behind ?? 0) || 0),
      isUnborn: Boolean(raw.branchInfo.isUnborn),
      isDetached: Boolean(raw.branchInfo.isDetached),
      stashCount: Math.max(0, Number(raw.branchInfo.stashCount ?? 0) || 0),
    },
    changes: {
      conflicted: Array.isArray(raw.changes.conflicted) ? raw.changes.conflicted.map(mapEntry) : [],
      staged: Array.isArray(raw.changes.staged) ? raw.changes.staged.map(mapEntry) : [],
      unstaged: Array.isArray(raw.changes.unstaged) ? raw.changes.unstaged.map(mapEntry) : [],
      truncated: Boolean(raw.changes.truncated),
    },
  };
}

/**
 * 创建可选的常驻 Rust (`gix`) 只读加速引擎客户端。
 * 使用 stdin/stdout NDJSON 多路复用请求，任何异常、不支持仓库特性或连续崩溃都会无感返回 `null` 触发 CLI 回退。
 *
 * @param {{
 *   pluginRootDir?: string | null,
 *   binaryPath?: string | null,
 *   env?: NodeJS.ProcessEnv,
 *   timeoutMs?: number,
 * }} [options] 引擎配置
 */
export function createRustReadEngine({
  pluginRootDir = null,
  binaryPath = undefined,
  env = process.env,
  timeoutMs = READ_TIMEOUT_MS,
} = {}) {
  const resolvedBinary = binaryPath === undefined
    ? resolveRustEngineBinaryPath({ pluginRootDir, env })
    : binaryPath;

  let child = null;
  let stdoutBuffer = '';
  let nextId = 1;
  let closed = false;
  let disabled = !resolvedBinary;
  let version = null;
  let fallbackCount = 0;
  let crashTimestamps = [];
  const pending = new Map();

  const rejectAllPending = (reason) => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.resolve(null);
    }
    pending.clear();
    if (reason && child) {
      stdoutBuffer = '';
    }
  };

  const recordCrash = () => {
    const now = Date.now();
    crashTimestamps = crashTimestamps.filter((ts) => now - ts < CIRCUIT_BREAKER_WINDOW_MS);
    crashTimestamps.push(now);
    if (crashTimestamps.length >= CIRCUIT_BREAKER_CRASH_LIMIT) {
      disabled = true;
    }
  };

  const handleStdoutData = (chunk) => {
    stdoutBuffer += chunk.toString('utf8');
    let newlineIdx = stdoutBuffer.indexOf('\n');
    while (newlineIdx !== -1) {
      const line = stdoutBuffer.slice(0, newlineIdx).trim();
      stdoutBuffer = stdoutBuffer.slice(newlineIdx + 1);
      if (line.length > 0) {
        let parsed = null;
        try {
          parsed = JSON.parse(line);
        } catch {
          parsed = null;
        }
        if (parsed && typeof parsed.id === 'number') {
          const entry = pending.get(parsed.id);
          if (entry) {
            pending.delete(parsed.id);
            clearTimeout(entry.timer);
            if (parsed.ok) {
              entry.resolve(parsed.data ?? null);
            } else {
              if (parsed.fallback) {
                fallbackCount += 1;
              }
              entry.resolve(null);
            }
          }
        }
      }
      newlineIdx = stdoutBuffer.indexOf('\n');
    }
  };

  const ensureChild = () => {
    if (closed || disabled || !resolvedBinary) {
      return null;
    }
    if (child && !child.killed && child.exitCode === null) {
      return child;
    }

    let proc;
    try {
      proc = spawn(resolvedBinary, [], {
        cwd: os.tmpdir(),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env,
      });
    } catch {
      recordCrash();
      return null;
    }

    child = proc;
    stdoutBuffer = '';
    proc.stdout.on('data', handleStdoutData);
    // 消费 stderr 防止缓冲区阻塞子进程
    proc.stderr.resume();
    proc.stdin.on('error', () => {
      // 管道写入失败将通过 close/exit 事件统一清理
    });

    const onTerminate = () => {
      if (child === proc) {
        child = null;
        rejectAllPending('terminated');
        if (!closed) {
          recordCrash();
        }
      }
    };
    proc.once('error', onTerminate);
    proc.once('close', onTerminate);
    return proc;
  };

  const sendRequest = (op, params, requestTimeoutMs = timeoutMs) => {
    if (closed || disabled || !resolvedBinary) {
      return Promise.resolve(null);
    }
    const proc = ensureChild();
    if (!proc || !proc.stdin || proc.stdin.destroyed) {
      return Promise.resolve(null);
    }

    const id = nextId;
    nextId += 1;
    const effectiveTimeout = Number.isFinite(requestTimeoutMs) && requestTimeoutMs > 0
      ? requestTimeoutMs
      : timeoutMs;

    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (pending.has(id)) {
          pending.delete(id);
          fallbackCount += 1;
          resolve(null);
        }
      }, effectiveTimeout);
      if (typeof timer.unref === 'function') {
        timer.unref();
      }
      pending.set(id, { resolve, timer });

      try {
        const line = `${JSON.stringify({ id, v: ENGINE_PROTOCOL_VERSION, op, params })}\n`;
        proc.stdin.write(line, 'utf8', (err) => {
          if (err && pending.has(id)) {
            pending.delete(id);
            clearTimeout(timer);
            fallbackCount += 1;
            resolve(null);
          }
        });
      } catch {
        pending.delete(id);
        clearTimeout(timer);
        fallbackCount += 1;
        resolve(null);
      }
    });
  };

  const ping = async () => {
    const res = await sendRequest('ping', {}, Math.min(timeoutMs, 3000));
    if (res && typeof res === 'object') {
      if (typeof res.version === 'string') {
        version = res.version;
      }
      return res;
    }
    return null;
  };

  const queryStatus = async (worktreePath, options = {}) => {
    if (!worktreePath) return null;
    const raw = await sendRequest('status', {
      worktreePath,
      maxEntries: options.maxEntries ?? 5000,
    }, options.timeoutMs);
    return attachFileUrisToStatus(raw, worktreePath);
  };

  const queryReposOverview = async (repos, options = {}) => {
    if (!Array.isArray(repos) || repos.length === 0) {
      return { itemsById: new Map(), fallbackIds: new Set() };
    }
    const payloadRepos = repos
      .filter((repo) => repo && !repo.isBare && repo.worktreePath)
      .map((repo) => ({
        id: repo.id,
        name: repo.name || repo.id,
        worktreePath: repo.worktreePath,
        branch: repo.branch ?? null,
        isDetached: Boolean(repo.isDetached),
        headOid: repo.headOid ?? null,
      }));
    if (payloadRepos.length === 0) {
      return { itemsById: new Map(), fallbackIds: new Set() };
    }
    const raw = await sendRequest('repos_overview', {
      repos: payloadRepos,
      maxPreviewFiles: options.maxPreviewFiles ?? 20,
      maxStatusEntries: options.maxStatusEntries ?? 500,
    }, options.timeoutMs);
    if (!raw || !Array.isArray(raw.repos)) {
      return null;
    }

    const itemsById = new Map();
    const fallbackIds = new Set();
    const repoPathById = new Map(payloadRepos.map((repo) => [repo.id, repo.worktreePath]));
    for (const item of raw.repos) {
      if (!item || typeof item.id !== 'string') continue;
      if (item.fallback) {
        fallbackCount += 1;
        fallbackIds.add(item.id);
        continue;
      }
      const buildFileUri = createFileUriBuilder(repoPathById.get(item.id));
      const previewFiles = Array.isArray(item.previewFiles)
        ? item.previewFiles.map((file) => ({
          ...file,
          origPath: file.origPath ?? null,
          fileUri: buildFileUri(file.path),
        }))
        : [];
      itemsById.set(item.id, {
        ...item,
        previewFiles,
        error: item.error ?? null,
      });
    }
    return { itemsById, fallbackIds };
  };

  const queryBranchesAndBase = async (repoCwd, options = {}) => {
    if (!repoCwd) return null;
    const worktrees = Array.isArray(options.worktrees)
      ? options.worktrees.map((wt) => ({
        branch: wt?.branch ?? null,
        isDetached: Boolean(wt?.isDetached),
        isMain: Boolean(wt?.isMain),
        isBare: Boolean(wt?.isBare),
      }))
      : [];
    const raw = await sendRequest('branches_and_base', {
      repoCwd,
      remotes: Array.isArray(options.remotes) ? options.remotes : [],
      worktrees,
    }, options.timeoutMs);
    if (!raw || !raw.branchCounts) {
      return null;
    }
    return {
      branchCounts: {
        local: Math.max(0, Number(raw.branchCounts.local ?? 0) || 0),
        remote: Math.max(0, Number(raw.branchCounts.remote ?? 0) || 0),
      },
      baseBranch: raw.baseBranch ?? null,
      baseRef: raw.baseRef ?? null,
      baseOid: raw.baseOid ?? null,
    };
  };

  const queryCommitGraph = async (repoCwd, options = {}) => {
    if (!repoCwd) return null;
    const raw = await sendRequest('commit_graph', {
      repoCwd,
      scope: options.scope ?? 'auto',
      limit: options.limit ?? 150,
      isUnborn: Boolean(options.isUnborn),
      upstream: options.upstream ?? null,
    }, options.timeoutMs);
    if (!raw || !Array.isArray(raw.commits)) {
      return null;
    }
    return {
      scope: raw.scope ?? options.scope ?? 'auto',
      limit: Number(raw.limit ?? options.limit ?? 150),
      hasMore: Boolean(raw.hasMore),
      reachedSoftLimit: Boolean(raw.reachedSoftLimit),
      commits: raw.commits,
    };
  };

  const queryLastCommits = async (repoCwd, oids, options = {}) => {
    if (!repoCwd || !Array.isArray(oids) || oids.length === 0) {
      return new Map();
    }
    const raw = await sendRequest('last_commits', {
      repoCwd,
      oids,
    }, options.timeoutMs);
    if (!raw || !raw.commits || typeof raw.commits !== 'object') {
      return null;
    }
    const map = new Map();
    for (const [oid, meta] of Object.entries(raw.commits)) {
      if (meta && typeof meta === 'object') {
        map.set(oid, {
          lastCommitSubject: meta.lastCommitSubject ?? null,
          lastCommitTime: typeof meta.lastCommitTime === 'number' && Number.isFinite(meta.lastCommitTime)
            ? meta.lastCommitTime
            : null,
        });
      }
    }
    return map;
  };

  const getDiagnostics = () => ({
    available: Boolean(resolvedBinary),
    active: Boolean(!closed && !disabled && resolvedBinary),
    mode: !closed && !disabled && resolvedBinary ? 'rust' : 'cli',
    binaryPath: resolvedBinary ?? null,
    version,
    fallbackCount,
  });

  const close = () => {
    closed = true;
    rejectAllPending('closed');
    if (child) {
      const proc = child;
      child = null;
      try {
        proc.stdin?.end();
      } catch {
        // 忽略关闭期间写入错误
      }
      try {
        proc.kill();
      } catch {
        // 进程可能已退出
      }
    }
  };

  return {
    ping,
    queryStatus,
    queryReposOverview,
    queryBranchesAndBase,
    queryCommitGraph,
    queryLastCommits,
    getDiagnostics,
    close,
  };
}
