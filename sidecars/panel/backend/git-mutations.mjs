import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  createWorktreePathResolver,
  isPathInside,
  normalizeFsPath,
} from './discovery.mjs';
import {
  synthesizeCommitMessage,
} from './commit-message.mjs';
import {
  queryRemotes,
  queryWorktreeStatus,
} from './git-queries.mjs';
import {
  AppError,
  ERROR_CODES,
  assertValidGitArg,
  buildGitArgs,
  enqueueRepositoryAndWorktreeWrite,
  enqueueRepositoryWrite,
  enqueueWorktreeWrite,
  runGitNetwork,
  runGitRead,
  runGitWrite,
  splitNullTokens,
} from './git-runner.mjs';
import {
  updateBranchLocked,
} from './git-workbench-mutations.mjs';

const MAX_PATHS_PER_GIT_BATCH = 100;

function normalizeRelativeComparisonPath(relPath) {
  return String(relPath ?? '').replaceAll('\\', '/').replace(/\/+$/, '');
}

function assertValidWorktreePath(worktreePath) {
  const normalized = normalizeFsPath(worktreePath);
  if (!normalized) {
    throw new AppError(ERROR_CODES.INVALID_REQUEST, 'worktreePath must be a valid local directory path.');
  }
  return normalized;
}

function resolveCommonDir(worktreePath, gitCommonDir) {
  const normalized = normalizeFsPath(gitCommonDir ?? worktreePath);
  if (!normalized) {
    throw new AppError(ERROR_CODES.INVALID_REQUEST, 'gitCommonDir must be a valid directory path.');
  }
  return normalized;
}

function validateAndNormalizePaths(worktreePath, paths) {
  if (!Array.isArray(paths) || paths.length === 0) {
    throw new AppError(ERROR_CODES.INVALID_REQUEST, 'paths must be a non-empty array of relative file paths.');
  }
  const resolvePath = createWorktreePathResolver(worktreePath);
  const seen = new Set();
  const normalizedPaths = [];
  for (const rawPath of paths) {
    const resolved = resolvePath(rawPath);
    if (!seen.has(resolved.relativePath)) {
      seen.add(resolved.relativePath);
      normalizedPaths.push(resolved.relativePath);
    }
  }
  return normalizedPaths;
}

function chunkPaths(paths, batchSize = MAX_PATHS_PER_GIT_BATCH) {
  const chunks = [];
  for (let i = 0; i < paths.length; i += batchSize) {
    chunks.push(paths.slice(i, i + batchSize));
  }
  return chunks;
}

function extractWriteRunnerOptions(options) {
  return {
    env: options.env,
    timeoutMs: options.timeoutMs,
    lockRetryDelaysMs: options.lockRetryDelaysMs,
    sleepFn: options.sleepFn,
  };
}

function isPathTrackedAsUntrackedInStatus(statusResult, targetRelPath) {
  const unstaged = statusResult?.changes?.unstaged ?? [];
  const staged = statusResult?.changes?.staged ?? [];

  for (const entry of staged) {
    if (normalizeRelativeComparisonPath(entry.path) === targetRelPath) {
      return false;
    }
  }
  for (const entry of unstaged) {
    if (!entry.untracked && normalizeRelativeComparisonPath(entry.path) === targetRelPath) {
      return false;
    }
  }
  for (const entry of unstaged) {
    if (!entry.untracked) {
      continue;
    }
    const candidate = normalizeRelativeComparisonPath(entry.path);
    if (candidate === targetRelPath || targetRelPath.startsWith(`${candidate}/`)) {
      return true;
    }
  }
  return false;
}

async function isUntrackedByGitLsFiles(worktreePath, targetRelPath, runReadFn, timeoutMs) {
  const result = await runReadFn(
    buildGitArgs('ls-files', { flags: ['--others', '--exclude-standard', '-z'], paths: [targetRelPath] }),
    { cwd: worktreePath, timeoutMs },
  );
  return result.stdout.length > 0;
}

/**
 * 暂存单个/多个指定工作区文件（`git add -- <paths>`）或全部更改（`git add -A`）。
 * 在 Worktree 级串行写队列内执行并自动校验路径不出边界。
 *
 * @param {{
 *   worktreePath: string,
 *   gitCommonDir?: string,
 *   all?: boolean,
 *   paths?: string[],
 *   runGitWrite?: typeof runGitWrite,
 *   timeoutMs?: number,
 *   lockRetryDelaysMs?: number[],
 *   sleepFn?: (ms: number) => Promise<void>
 * }} params 暂存操作参数
 * @returns {Promise<{ stagedAll: boolean, paths: string[] }>} 已执行的暂存范围摘要
 */
export async function stageChanges(params) {
  const worktreePath = assertValidWorktreePath(params?.worktreePath);
  const all = params?.all ?? false;
  const rawPaths = params?.paths;
  if (typeof all !== 'boolean') {
    throw new AppError(ERROR_CODES.INVALID_REQUEST, 'all must be a boolean.');
  }

  const runWriteFn = params?.runGitWrite ?? runGitWrite;
  const writeOpts = extractWriteRunnerOptions(params ?? {});

  if (all) {
    if (rawPaths !== undefined && (!Array.isArray(rawPaths) || rawPaths.length > 0)) {
      throw new AppError(ERROR_CODES.INVALID_REQUEST, 'Cannot provide non-empty paths when all is true.');
    }
    await runWriteFn(buildGitArgs('add', { flags: ['-A'] }), {
      cwd: worktreePath,
      worktreePath,
      lockMode: 'worktree',
      ...writeOpts,
    });
    return { stagedAll: true, paths: [] };
  }

  const validatedPaths = validateAndNormalizePaths(worktreePath, rawPaths);
  const batches = chunkPaths(validatedPaths);

  await enqueueWorktreeWrite(worktreePath, async () => {
    for (const batch of batches) {
      await runWriteFn(buildGitArgs('add', { paths: batch }), {
        cwd: worktreePath,
        lockMode: 'none',
        ...writeOpts,
      });
    }
  });

  return { stagedAll: false, paths: validatedPaths };
}

/**
 * 取消暂存单个/多个或全部已暂存文件。
 * 已有提交的仓库执行 `git restore --staged -- ...`；0 提交 unborn 仓库执行 `git rm --cached -r` 规避 HEAD 缺失错误。
 *
 * @param {{
 *   worktreePath: string,
 *   gitCommonDir?: string,
 *   isUnborn?: boolean,
 *   all?: boolean,
 *   paths?: string[],
 *   runGitWrite?: typeof runGitWrite,
 *   queryWorktreeStatus?: typeof queryWorktreeStatus,
 *   timeoutMs?: number,
 *   lockRetryDelaysMs?: number[],
 *   sleepFn?: (ms: number) => Promise<void>
 * }} params 取消暂存参数
 * @returns {Promise<{ unstagedAll: boolean, isUnborn: boolean, paths: string[] }>} 取消暂存执行结果
 */
export async function unstageChanges(params) {
  const worktreePath = assertValidWorktreePath(params?.worktreePath);
  const all = params?.all ?? false;
  const rawPaths = params?.paths;
  if (typeof all !== 'boolean') {
    throw new AppError(ERROR_CODES.INVALID_REQUEST, 'all must be a boolean.');
  }
  if (params?.isUnborn !== undefined && typeof params.isUnborn !== 'boolean') {
    throw new AppError(ERROR_CODES.INVALID_REQUEST, 'isUnborn must be a boolean when provided.');
  }

  const validatedPaths = all
    ? (() => {
        if (rawPaths !== undefined && (!Array.isArray(rawPaths) || rawPaths.length > 0)) {
          throw new AppError(ERROR_CODES.INVALID_REQUEST, 'Cannot provide non-empty paths when all is true.');
        }
        return [];
      })()
    : validateAndNormalizePaths(worktreePath, rawPaths);

  const runWriteFn = params?.runGitWrite ?? runGitWrite;
  const queryStatusFn = params?.queryWorktreeStatus ?? queryWorktreeStatus;
  const writeOpts = extractWriteRunnerOptions(params ?? {});

  let resolvedUnborn = params?.isUnborn;

  await enqueueWorktreeWrite(worktreePath, async () => {
    if (typeof resolvedUnborn !== 'boolean') {
      const status = await queryStatusFn(worktreePath, { timeoutMs: params?.timeoutMs });
      resolvedUnborn = Boolean(status.branchInfo?.isUnborn);
    }

    if (resolvedUnborn) {
      const targetBatches = all ? [['.']] : chunkPaths(validatedPaths);
      for (const batch of targetBatches) {
        await runWriteFn(
          buildGitArgs('rm', { flags: ['--cached', '-r', '--ignore-unmatch'], paths: batch }),
          {
            cwd: worktreePath,
            lockMode: 'none',
            ...writeOpts,
          },
        );
      }
      return;
    }

    const targetBatches = all ? [['.']] : chunkPaths(validatedPaths);
    for (const batch of targetBatches) {
      await runWriteFn(
        buildGitArgs('restore', { flags: ['--staged'], paths: batch }),
        {
          cwd: worktreePath,
          lockMode: 'none',
          ...writeOpts,
        },
      );
    }
  });

  return {
    unstagedAll: all,
    isUnborn: Boolean(resolvedUnborn),
    paths: validatedPaths,
  };
}

/**
 * 放弃工作区修改或永久删除单个未跟踪文件。
 * 严禁放弃合并冲突文件（`CONFLICT_BLOCKED`）；`allTracked: true` 仅还原已跟踪工作区文件绝不删未跟踪；
 * `MM` 双态文件走 `git restore --worktree` 保留暂存区内容；`untracked: true` 强制校验单文件并确为最新未跟踪文件后走 `git clean -f -- <path>`。
 *
 * @param {{
 *   worktreePath: string,
 *   gitCommonDir?: string,
 *   allTracked?: boolean,
 *   paths?: string[],
 *   untracked?: boolean,
 *   statusResult?: { branchInfo?: object, changes?: { conflicted?: Array<{ path: string }>, staged?: Array<{ path: string }>, unstaged?: Array<{ path: string, untracked?: boolean }> } },
 *   runGitWrite?: typeof runGitWrite,
 *   runGitRead?: typeof runGitRead,
 *   queryWorktreeStatus?: typeof queryWorktreeStatus,
 *   timeoutMs?: number,
 *   lockRetryDelaysMs?: number[],
 *   sleepFn?: (ms: number) => Promise<void>
 * }} params 放弃更改参数
 * @returns {Promise<{ allTracked: boolean, untracked: boolean, paths: string[] }>} 执行结果摘要
 */
export async function discardChanges(params) {
  const worktreePath = assertValidWorktreePath(params?.worktreePath);
  const allTracked = params?.allTracked ?? false;
  const untracked = params?.untracked ?? false;
  const rawPaths = params?.paths;

  if (typeof allTracked !== 'boolean' || typeof untracked !== 'boolean') {
    throw new AppError(ERROR_CODES.INVALID_REQUEST, 'allTracked and untracked must be booleans.');
  }
  if (allTracked && untracked) {
    throw new AppError(ERROR_CODES.INVALID_REQUEST, 'allTracked and untracked cannot both be true.');
  }

  let validatedPaths = [];
  if (allTracked) {
    if (rawPaths !== undefined && (!Array.isArray(rawPaths) || rawPaths.length > 0)) {
      throw new AppError(ERROR_CODES.INVALID_REQUEST, 'Cannot provide non-empty paths when allTracked is true.');
    }
  } else if (untracked) {
    if (!Array.isArray(rawPaths) || rawPaths.length !== 1) {
      throw new AppError(ERROR_CODES.INVALID_REQUEST, 'Deleting an untracked file requires paths with length === 1.');
    }
    validatedPaths = validateAndNormalizePaths(worktreePath, rawPaths);
  } else {
    validatedPaths = validateAndNormalizePaths(worktreePath, rawPaths);
  }

  const runWriteFn = params?.runGitWrite ?? runGitWrite;
  const runReadFn = params?.runGitRead ?? runGitRead;
  const queryStatusFn = params?.queryWorktreeStatus ?? queryWorktreeStatus;
  const writeOpts = extractWriteRunnerOptions(params ?? {});

  await enqueueWorktreeWrite(worktreePath, async () => {
    // 删未跟踪文件必须基于锁内最新真实状态校验，防止错删已被暂存或已跟踪的文件
    const latestStatus = (untracked || !params?.statusResult)
      ? await queryStatusFn(worktreePath, { timeoutMs: params?.timeoutMs })
      : params.statusResult;

    const conflictedSet = new Set(
      (latestStatus?.changes?.conflicted ?? []).map((item) => normalizeRelativeComparisonPath(item.path)),
    );

    if (untracked) {
      const targetRelPath = validatedPaths[0];
      if (conflictedSet.has(targetRelPath)) {
        throw new AppError(
          ERROR_CODES.CONFLICT_BLOCKED,
          `文件 "${targetRelPath}" 正处于合并冲突状态，禁止直接删除。`,
        );
      }

      const matchedInStatus = isPathTrackedAsUntrackedInStatus(latestStatus, targetRelPath);
      const confirmedByLsFiles = !matchedInStatus && latestStatus?.changes?.truncated
        ? await isUntrackedByGitLsFiles(worktreePath, targetRelPath, runReadFn, params?.timeoutMs)
        : false;

      if (!matchedInStatus && !confirmedByLsFiles) {
        throw new AppError(
          ERROR_CODES.INVALID_REQUEST,
          `Target "${targetRelPath}" is not an untracked file in the current working tree.`,
        );
      }

      await runWriteFn(
        buildGitArgs('clean', { flags: ['-f'], paths: [targetRelPath] }),
        {
          cwd: worktreePath,
          lockMode: 'none',
          ...writeOpts,
        },
      );
      return;
    }

    if (allTracked) {
      if (conflictedSet.size > 0) {
        throw new AppError(
          ERROR_CODES.CONFLICT_BLOCKED,
          '工作区存在未解决合并冲突，禁止批量放弃更改。',
        );
      }
      const hasTrackedUnstaged = (latestStatus?.changes?.unstaged ?? []).some((item) => !item.untracked);
      if (!hasTrackedUnstaged) {
        return;
      }
      await runWriteFn(
        buildGitArgs('restore', { flags: ['--worktree'], paths: ['.'] }),
        {
          cwd: worktreePath,
          lockMode: 'none',
          ...writeOpts,
        },
      );
      return;
    }

    for (const relPath of validatedPaths) {
      if (conflictedSet.has(relPath)) {
        throw new AppError(
          ERROR_CODES.CONFLICT_BLOCKED,
          `文件 "${relPath}" 正处于合并冲突状态，禁止放弃更改，请先解决冲突。`,
        );
      }
      const onlyUntracked = (latestStatus?.changes?.unstaged ?? []).some(
        (item) => item.untracked && normalizeRelativeComparisonPath(item.path) === relPath,
      ) && !(latestStatus?.changes?.staged ?? []).some(
        (item) => normalizeRelativeComparisonPath(item.path) === relPath,
      );
      if (onlyUntracked) {
        throw new AppError(
          ERROR_CODES.INVALID_REQUEST,
          `Path "${relPath}" is untracked; pass untracked: true to delete a single untracked file.`,
        );
      }
    }

    for (const batch of chunkPaths(validatedPaths)) {
      await runWriteFn(
        buildGitArgs('restore', { flags: ['--worktree'], paths: batch }),
        {
          cwd: worktreePath,
          lockMode: 'none',
          ...writeOpts,
        },
      );
    }
  });

  return {
    allTracked,
    untracked,
    paths: validatedPaths,
  };
}

/**
 * 提交已暂存更改（或 `autoStageAll: true` 时在同一仓库+工作树双锁下先 `git add -A` 再提交）。
 * 通过 `stdin` 传递 UTF-8 说明给 `git commit -F -`，并在冲突存在、说明为空或无待提交内容时精准抛错。
 *
 * @param {{
 *   worktreePath: string,
 *   gitCommonDir?: string,
 *   message: string,
 *   autoStageAll?: boolean,
 *   autoGenerateMessage?: boolean,
 *   statusResult?: { branchInfo?: object, changes?: { conflicted?: Array<object>, staged?: Array<object>, unstaged?: Array<object> } },
 *   runGitWrite?: typeof runGitWrite,
 *   runGitRead?: typeof runGitRead,
 *   queryWorktreeStatus?: typeof queryWorktreeStatus,
 *   timeoutMs?: number,
 *   lockRetryDelaysMs?: number[],
 *   sleepFn?: (ms: number) => Promise<void>
 * }} params 提交操作参数
 * @returns {Promise<{ sha: string | null, message: string, generatedMessage: boolean }>} 最新提交 SHA 与实际提交说明
 */
export async function commitChanges(params) {
  const worktreePath = assertValidWorktreePath(params?.worktreePath);
  const gitCommonDir = resolveCommonDir(worktreePath, params?.gitCommonDir);
  const message = params?.message;
  const autoStageAll = params?.autoStageAll ?? false;
  const autoGenerateMessage = params?.autoGenerateMessage ?? false;

  if (typeof message !== 'string') {
    throw new AppError(ERROR_CODES.INVALID_REQUEST, 'Commit message must be a string.');
  }
  if (typeof autoStageAll !== 'boolean') {
    throw new AppError(ERROR_CODES.INVALID_REQUEST, 'autoStageAll must be a boolean.');
  }
  if (typeof autoGenerateMessage !== 'boolean') {
    throw new AppError(ERROR_CODES.INVALID_REQUEST, 'autoGenerateMessage must be a boolean.');
  }
  if (message.trim().length === 0 && !autoGenerateMessage) {
    throw new AppError(ERROR_CODES.EMPTY_COMMIT_MESSAGE, '提交说明不能为空。');
  }

  const runWriteFn = params?.runGitWrite ?? runGitWrite;
  const runReadFn = params?.runGitRead ?? runGitRead;
  const queryStatusFn = params?.queryWorktreeStatus ?? queryWorktreeStatus;
  const writeOpts = extractWriteRunnerOptions(params ?? {});

  const runWithAppropriateLock = (task) => (
    autoStageAll
      ? enqueueRepositoryAndWorktreeWrite(gitCommonDir, worktreePath, task)
      : enqueueRepositoryWrite(gitCommonDir, task)
  );

  let createdSha = null;
  let finalMessage = message;
  let generatedMessage = false;

  await runWithAppropriateLock(async () => {
    const latestStatus = params?.statusResult
      ?? await queryStatusFn(worktreePath, { timeoutMs: params?.timeoutMs });

    const conflictedCount = latestStatus?.changes?.conflicted?.length ?? 0;
    if (conflictedCount > 0) {
      throw new AppError(
        ERROR_CODES.CONFLICT_BLOCKED,
        '工作区存在未解决合并冲突，请先解决冲突后再提交。',
      );
    }

    const stagedCount = latestStatus?.changes?.staged?.length ?? 0;
    const unstagedCount = latestStatus?.changes?.unstaged?.length ?? 0;

    if (autoStageAll) {
      if (stagedCount === 0 && unstagedCount === 0) {
        throw new AppError(ERROR_CODES.NOTHING_TO_COMMIT, '工作区与暂存区均无待提交更改。');
      }
    } else if (stagedCount === 0) {
      throw new AppError(ERROR_CODES.NOTHING_TO_COMMIT, '暂存区为空，没有可提交的更改。');
    }

    if (message.trim().length === 0 && autoGenerateMessage) {
      finalMessage = synthesizeCommitMessage({
        staged: latestStatus?.changes?.staged ?? [],
        unstaged: latestStatus?.changes?.unstaged ?? [],
        branch: latestStatus?.branchInfo?.branch ?? null,
        useAll: autoStageAll,
      });
      if (!finalMessage) {
        throw new AppError(ERROR_CODES.EMPTY_COMMIT_MESSAGE, '提交说明不能为空。');
      }
      generatedMessage = true;
    }

    if (autoStageAll) {
      await runWriteFn(buildGitArgs('add', { flags: ['-A'] }), {
        cwd: worktreePath,
        lockMode: 'none',
        ...writeOpts,
      });
    }

    await runWriteFn(buildGitArgs('commit', { flags: ['-F', '-'] }), {
      cwd: worktreePath,
      lockMode: 'none',
      input: finalMessage,
      ...writeOpts,
    });

    try {
      const revResult = await runReadFn(['rev-parse', 'HEAD'], {
        cwd: worktreePath,
        allowNonZero: true,
        timeoutMs: params?.timeoutMs,
      });
      if (revResult.exitCode === 0) {
        createdSha = revResult.stdoutText.trim() || null;
      }
    } catch {
      createdSha = null;
    }
  });

  return {
    sha: createdSha,
    message: finalMessage,
    generatedMessage,
  };
}

async function snapshotRemoteRefs(cwd, runReadFn, timeoutMs) {
  const result = await runReadFn(
    ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/remotes', 'refs/tags'],
    {
      cwd,
      timeoutMs,
    },
  );
  // 忽略 git fetch 首次自动补齐的远端默认分支符号指针（如 refs/remotes/origin/HEAD 或含斜杠远端），避免远端无实际更新时误触发完整快照
  return result.stdoutText
    .split(/\r?\n/)
    .filter((line) => line && !/^refs\/remotes\/.+\/HEAD\s/.test(line))
    .join('\n');
}

/**
 * 在 Repository 级串行写队列内执行远端提取与分支修剪（`git fetch --all --prune`），兼容 bare 仓库。
 * 指定 `detectChanges` 时会在队列内拉取前后读取并比对远端与标签引用快照，判断是否有实际引用变化。
 *
 * @param {{
 *   worktreePath?: string | null,
 *   gitCommonDir: string,
 *   detectChanges?: boolean,
 *   runGitNetwork?: typeof runGitNetwork,
 *   runGitRead?: typeof runGitRead,
 *   queryRemotes?: typeof queryRemotes,
 *   timeoutMs?: number,
 *   lockRetryDelaysMs?: number[],
 *   sleepFn?: (ms: number) => Promise<void>
 * }} params 提取操作参数
 * @returns {Promise<{ remotes: string[], updated: boolean }>} 已提取的远端列表及是否产生引用更新
 */
export async function fetchRepository(params) {
  const gitCommonDir = resolveCommonDir(params?.worktreePath ?? params?.gitCommonDir, params?.gitCommonDir);
  const cwd = params?.worktreePath ? assertValidWorktreePath(params.worktreePath) : gitCommonDir;

  const runNetworkFn = params?.runGitNetwork ?? runGitNetwork;
  const runReadFn = params?.runGitRead ?? runGitRead;
  const queryRemotesFn = params?.queryRemotes ?? queryRemotes;
  const writeOpts = extractWriteRunnerOptions(params ?? {});
  const detectChanges = Boolean(params?.detectChanges);
  const readTimeoutMs = Number.isFinite(params?.timeoutMs) ? Math.min(params.timeoutMs, 10_000) : undefined;

  let remotes = [];
  let updated = !detectChanges;
  await enqueueRepositoryWrite(gitCommonDir, async () => {
    remotes = await queryRemotesFn(cwd, { timeoutMs: readTimeoutMs });
    if (remotes.length === 0) {
      throw new AppError(ERROR_CODES.NO_REMOTE, '当前仓库未配置任何远端，无法执行提取（Fetch）。');
    }
    const beforeRefs = detectChanges ? await snapshotRemoteRefs(cwd, runReadFn, readTimeoutMs) : null;
    await runNetworkFn(buildGitArgs('fetch', { flags: ['--all', '--prune'] }), {
      cwd,
      lockMode: 'none',
      ...writeOpts,
    });
    if (detectChanges) {
      const afterRefs = await snapshotRemoteRefs(cwd, runReadFn, readTimeoutMs);
      updated = beforeRefs !== afterRefs;
    }
  });

  return { remotes, updated };
}

/**
 * 在 Repository 级串行写队列内拉取上游更改。
 * 未传 `strategy` / `autoStash` 时保持 `--ff-only` 兼容旧调用方；传入时委托统一更新引擎 `updateBranchLocked`。
 *
 * @param {{
 *   worktreePath: string,
 *   gitCommonDir?: string,
 *   gitDir?: string | null,
 *   strategy?: 'merge' | 'rebase' | 'ff-only',
 *   autoStash?: boolean,
 *   runGitNetwork?: typeof runGitNetwork,
 *   runGitWrite?: typeof runGitWrite,
 *   runGitRead?: typeof runGitRead,
 *   queryWorktreeStatus?: typeof queryWorktreeStatus,
 *   queryRemotes?: typeof queryRemotes,
 *   timeoutMs?: number,
 *   lockRetryDelaysMs?: number[],
 *   sleepFn?: (ms: number) => Promise<void>
 * }} params 拉取操作参数
 * @returns {Promise<{ upstream: string, outcome?: string, operation?: string, strategy?: string, autoStashed?: boolean, conflictedFiles?: string[] }>} 本次拉取结果
 */
export async function pullBranch(params) {
  const worktreePath = assertValidWorktreePath(params?.worktreePath);
  const gitCommonDir = resolveCommonDir(worktreePath, params?.gitCommonDir);

  const hasStrategyOverride = params?.strategy !== undefined || params?.autoStash !== undefined;
  if (hasStrategyOverride) {
    return enqueueRepositoryWrite(gitCommonDir, () => updateBranchLocked({
      ...params,
      worktreePath,
      gitCommonDir,
      strategy: params?.strategy ?? 'ff-only',
      autoStash: params?.autoStash ?? true,
    }));
  }

  const runNetworkFn = params?.runGitNetwork ?? runGitNetwork;
  const writeOpts = extractWriteRunnerOptions(params ?? {});

  let upstream = '';
  await enqueueRepositoryWrite(gitCommonDir, async () => {
    upstream = await readPullableUpstream(worktreePath, params);
    await runNetworkFn(buildGitArgs('pull', { flags: ['--ff-only'] }), {
      cwd: worktreePath,
      lockMode: 'none',
      ...writeOpts,
    });
  });

  return { upstream };
}

/**
 * 同步更改：先按配置策略（默认 `merge` + `autoStash`）拉取上游，拉取成功后若本地仍领先上游再推送。
 * 若拉取或 `stash pop` 发生冲突，停止推送并返回 `{ outcome: 'conflict', ... }`。
 *
 * @param {{
 *   worktreePath: string,
 *   gitCommonDir?: string,
 *   gitDir?: string | null,
 *   strategy?: 'merge' | 'rebase' | 'ff-only',
 *   autoStash?: boolean,
 *   runGitNetwork?: typeof runGitNetwork,
 *   runGitWrite?: typeof runGitWrite,
 *   runGitRead?: typeof runGitRead,
 *   queryWorktreeStatus?: typeof queryWorktreeStatus,
 *   queryRemotes?: typeof queryRemotes,
 *   timeoutMs?: number,
 *   lockRetryDelaysMs?: number[],
 *   sleepFn?: (ms: number) => Promise<void>
 * }} params 同步操作参数
 * @returns {Promise<{ outcome: string, operation?: string, strategy: string, autoStashed: boolean, conflictedFiles?: string[], pushed?: boolean }>} 同步结果
 */
export async function syncBranch(params) {
  const worktreePath = assertValidWorktreePath(params?.worktreePath);
  const gitCommonDir = resolveCommonDir(worktreePath, params?.gitCommonDir);
  const strategy = params?.strategy ?? 'merge';
  const autoStash = params?.autoStash ?? true;

  const runNetworkFn = params?.runGitNetwork ?? runGitNetwork;
  const queryStatusFn = params?.queryWorktreeStatus ?? queryWorktreeStatus;
  const writeOpts = extractWriteRunnerOptions(params ?? {});
  const networkOpts = { cwd: worktreePath, lockMode: 'none', ...writeOpts };

  return enqueueRepositoryWrite(gitCommonDir, async () => {
    const updateResult = await updateBranchLocked({
      ...params,
      worktreePath,
      gitCommonDir,
      strategy,
      autoStash,
    });
    const { upstream: _ignored, ...rest } = updateResult;
    if (updateResult.outcome === 'conflict') {
      return { ...rest, pushed: false };
    }
    // 领先数要在拉取之后重新读取：拉取会更新远端跟踪分支，只落后时快进后不需要推送
    const { branchInfo } = await queryStatusFn(worktreePath, { timeoutMs: params?.timeoutMs });
    if (branchInfo.ahead > 0) {
      await runNetworkFn(['push'], networkOpts);
      return { ...rest, pushed: true };
    }
    return { ...rest, pushed: false };
  });
}

// 拉取与同步共用的前置校验：存在远端、无冲突、非 unborn、非游离 HEAD 且已配置上游；返回上游引用名
async function readPullableUpstream(worktreePath, params) {
  const queryStatusFn = params?.queryWorktreeStatus ?? queryWorktreeStatus;
  const queryRemotesFn = params?.queryRemotes ?? queryRemotes;
  const [statusResult, remotes] = await Promise.all([
    queryStatusFn(worktreePath, { timeoutMs: params?.timeoutMs }),
    queryRemotesFn(worktreePath, { timeoutMs: params?.timeoutMs }),
  ]);

  if (remotes.length === 0) {
    throw new AppError(ERROR_CODES.NO_REMOTE, '当前仓库未配置任何远端，无法执行拉取（Pull）。');
  }
  if ((statusResult.changes?.conflicted?.length ?? 0) > 0) {
    throw new AppError(ERROR_CODES.CONFLICT_BLOCKED, '工作区存在未解决合并冲突，禁止执行拉取。');
  }
  if (statusResult.branchInfo.isUnborn) {
    throw new AppError(ERROR_CODES.INVALID_REQUEST, '当前分支尚无提交记录，无法执行拉取。');
  }
  if (statusResult.branchInfo.isDetached) {
    throw new AppError(ERROR_CODES.INVALID_REQUEST, '当前处于游离 HEAD 状态，无法直接拉取分支。');
  }
  if (!statusResult.branchInfo.upstream) {
    throw new AppError(ERROR_CODES.INVALID_REQUEST, '当前分支尚未关联上游跟踪分支，无法快进拉取。');
  }
  return statusResult.branchInfo.upstream;
}

/**
 * 推送本地提交至远端（存在上游执行 `git push`；无上游发布分支执行 `git push -u --end-of-options <remote> <branch>`）。
 * 严禁使用 `--force` 与 `--force-with-lease`。
 *
 * @param {{
 *   worktreePath: string,
 *   gitCommonDir?: string,
 *   remote?: string,
 *   force?: boolean,
 *   forceWithLease?: boolean,
 *   runGitNetwork?: typeof runGitNetwork,
 *   queryWorktreeStatus?: typeof queryWorktreeStatus,
 *   queryRemotes?: typeof queryRemotes,
 *   timeoutMs?: number,
 *   lockRetryDelaysMs?: number[],
 *   sleepFn?: (ms: number) => Promise<void>
 * }} params 推送操作参数
 * @returns {Promise<{ published: boolean, branch: string, remote: string | null }>} 推送模式与目标摘要
 */
export async function pushBranch(params) {
  if (params?.force || params?.forceWithLease) {
    throw new AppError(ERROR_CODES.INVALID_REQUEST, 'V1 禁用 --force 与 --force-with-lease 强制推送。');
  }

  const worktreePath = assertValidWorktreePath(params?.worktreePath);
  const gitCommonDir = resolveCommonDir(worktreePath, params?.gitCommonDir);

  if (params?.remote !== undefined && params.remote !== null) {
    if (typeof params.remote !== 'string' || params.remote.trim().length === 0) {
      throw new AppError(ERROR_CODES.INVALID_REQUEST, 'remote must be a non-empty string when provided.');
    }
    assertValidGitArg(params.remote, 'remote');
    if (params.remote.startsWith('-')) {
      throw new AppError(ERROR_CODES.INVALID_REQUEST, 'Invalid remote name.');
    }
  }

  const runNetworkFn = params?.runGitNetwork ?? runGitNetwork;
  const queryStatusFn = params?.queryWorktreeStatus ?? queryWorktreeStatus;
  const queryRemotesFn = params?.queryRemotes ?? queryRemotes;
  const writeOpts = extractWriteRunnerOptions(params ?? {});

  let published = false;
  let branchName = '';
  let targetRemote = null;

  await enqueueRepositoryWrite(gitCommonDir, async () => {
    const [statusResult, remotes] = await Promise.all([
      queryStatusFn(worktreePath, { timeoutMs: params?.timeoutMs }),
      queryRemotesFn(worktreePath, { timeoutMs: params?.timeoutMs }),
    ]);

    if (remotes.length === 0) {
      throw new AppError(ERROR_CODES.NO_REMOTE, '当前仓库未配置任何远端，无法执行推送（Push）。');
    }
    if (statusResult.branchInfo.isUnborn) {
      throw new AppError(ERROR_CODES.INVALID_REQUEST, '当前分支尚无提交记录，无法执行推送。');
    }
    if (statusResult.branchInfo.isDetached || !statusResult.branchInfo.branch) {
      throw new AppError(ERROR_CODES.INVALID_REQUEST, '当前处于游离 HEAD 状态，无法直接推送。');
    }

    branchName = statusResult.branchInfo.branch;

    if (statusResult.branchInfo.upstream) {
      published = false;
      targetRemote = statusResult.branchInfo.upstream.split('/')[0] ?? null;
      await runNetworkFn(['push'], {
        cwd: worktreePath,
        lockMode: 'none',
        ...writeOpts,
      });
      return;
    }

    const remote = params?.remote;
    if (!remote) {
      throw new AppError(ERROR_CODES.INVALID_REQUEST, '发布分支时必须指定目标远端 remote。');
    }
    if (!remotes.includes(remote)) {
      throw new AppError(ERROR_CODES.NO_REMOTE, `远端 "${remote}" 不存在。`);
    }

    published = true;
    targetRemote = remote;
    await runNetworkFn(
      buildGitArgs('push', { flags: ['-u'], refs: [remote, branchName] }),
      {
        cwd: worktreePath,
        lockMode: 'none',
        ...writeOpts,
      },
    );
  });

  return {
    published,
    branch: branchName,
    remote: targetRemote,
  };
}

export const ALLOWED_IGNORE_TARGETS = Object.freeze(['.gitignore', '.git/info/exclude']);

const MAX_IGNORE_PATTERN_LENGTH = 512;
const IGNORE_CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f\r\n]/;

/**
 * 校验并规范化写入 `.gitignore` 或 `.git/info/exclude` 的规则文本。
 * 拒绝换行、空字节、控制字符、空白或超长字符串，并统一斜杠与去除前导 `./`。
 *
 * @param {unknown} rawPattern 原始规则输入
 * @returns {string} 规范化规则文本
 */
export function normalizeIgnorePattern(rawPattern) {
  if (typeof rawPattern !== 'string' || IGNORE_CONTROL_CHAR_PATTERN.test(rawPattern)) {
    throw new AppError(ERROR_CODES.INVALID_REQUEST, 'Ignore pattern must be a single-line string without control characters.');
  }
  const trimmed = rawPattern.trim();
  if (!trimmed) {
    throw new AppError(ERROR_CODES.INVALID_REQUEST, 'Ignore pattern cannot be empty.');
  }
  if (trimmed.length > MAX_IGNORE_PATTERN_LENGTH) {
    throw new AppError(ERROR_CODES.INVALID_REQUEST, `Ignore pattern exceeds ${MAX_IGNORE_PATTERN_LENGTH} characters.`);
  }
  let normalized = trimmed.replaceAll('\\', '/');
  if (normalized.length > 2 && normalized.startsWith('./')) {
    normalized = normalized.slice(2);
  }
  return normalized;
}

/**
 * 纯函数：以幂等且保留原换行风格的方式向 ignore 文件内容末尾追加规则。
 *
 * @param {string} existingText 原文件内容
 * @param {string} pattern 已规范化的规则文本
 * @returns {{ content: string, added: boolean, alreadyExists: boolean }} 更新后文本与变更标记
 */
export function appendIgnoreLineContent(existingText, pattern) {
  const text = typeof existingText === 'string' ? existingText : '';
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.length === 0 ? [] : text.split(/\r?\n/);
  const alreadyExists = lines.some((line) => line.trim() === pattern);
  if (alreadyExists) {
    return { content: text, added: false, alreadyExists: true };
  }
  const separator = text.length > 0 && !text.endsWith('\n') && !text.endsWith('\r') ? eol : '';
  return {
    content: `${text}${separator}${pattern}${eol}`,
    added: true,
    alreadyExists: false,
  };
}

/**
 * 纯函数：从 ignore 文件内容中移除最后一条匹配的规则（按 `trim()` 精确比对）。
 *
 * @param {string} existingText 原文件内容
 * @param {string} pattern 已规范化的规则文本
 * @returns {{ content: string, removed: boolean, isEmpty: boolean }} 更新后文本与状态标记
 */
export function removeIgnoreLineContent(existingText, pattern) {
  const text = typeof existingText === 'string' ? existingText : '';
  if (!text) {
    return { content: '', removed: false, isEmpty: true };
  }
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const hadTrailingNewline = text.endsWith('\n');
  const lines = text.split(/\r?\n/);
  if (hadTrailingNewline && lines.at(-1) === '') {
    lines.pop();
  }
  let matchIndex = -1;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (lines[i].trim() === pattern) {
      matchIndex = i;
      break;
    }
  }
  if (matchIndex === -1) {
    return { content: text, removed: false, isEmpty: text.trim().length === 0 };
  }
  lines.splice(matchIndex, 1);
  const nextContent = lines.length === 0 ? '' : `${lines.join(eol)}${hadTrailingNewline ? eol : ''}`;
  return {
    content: nextContent,
    removed: true,
    isEmpty: nextContent.trim().length === 0,
  };
}

async function assertNotEscapingBySymlink(rootDir, candidatePath, message) {
  let lstat = null;
  try {
    lstat = await fs.lstat(candidatePath);
  } catch {
    return;
  }
  if (!lstat.isSymbolicLink()) {
    return;
  }
  let targetReal = null;
  try {
    targetReal = await fs.realpath(candidatePath);
  } catch {
    try {
      const linkDest = await fs.readlink(candidatePath);
      targetReal = path.resolve(path.dirname(candidatePath), linkDest);
    } catch {
      throw new AppError(ERROR_CODES.OUT_OF_WORKTREE, message);
    }
  }
  if (!isPathInside(rootDir, targetReal, { resolveRealpath: false })) {
    throw new AppError(ERROR_CODES.OUT_OF_WORKTREE, message);
  }
}

async function resolveIgnoreTargetFile({ worktreePath, gitCommonDir, target }) {
  if (!ALLOWED_IGNORE_TARGETS.includes(target)) {
    throw new AppError(
      ERROR_CODES.INVALID_REQUEST,
      `Invalid ignore target "${String(target)}". Allowed: ${ALLOWED_IGNORE_TARGETS.join(', ')}.`,
    );
  }

  if (target === '.gitignore') {
    const resolvePath = createWorktreePathResolver(worktreePath);
    return resolvePath('.gitignore').fullPath;
  }

  // 关联 Worktree 的 .git 是文件而非目录，info/exclude 必须写入共享 gitCommonDir
  const commonReal = normalizeFsPath(gitCommonDir, { resolveRealpath: true }) ?? gitCommonDir;
  const infoDir = path.join(commonReal, 'info');
  const excludePath = path.join(infoDir, 'exclude');
  if (!isPathInside(commonReal, infoDir, { resolveRealpath: false })
    || !isPathInside(commonReal, excludePath, { resolveRealpath: false })) {
    throw new AppError(ERROR_CODES.OUT_OF_WORKTREE, 'Resolved ignore exclude path escapes git common directory.');
  }
  await assertNotEscapingBySymlink(commonReal, infoDir, 'git info directory symlink escapes repository boundary.');
  await assertNotEscapingBySymlink(commonReal, excludePath, 'git exclude file symlink escapes repository boundary.');
  return excludePath;
}

async function atomicWriteText(filePath, content) {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  const tempName = `${path.basename(filePath)}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
  const tempPath = path.join(dir, tempName);
  try {
    await fs.writeFile(tempPath, content, 'utf8');
    await fs.rename(tempPath, filePath);
  } catch (error) {
    await fs.rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
}

function validateOptionalRelativePaths(worktreePath, rawPaths, fieldName) {
  if (rawPaths === undefined || rawPaths === null) {
    return [];
  }
  if (!Array.isArray(rawPaths)) {
    throw new AppError(ERROR_CODES.INVALID_REQUEST, `${fieldName} must be an array of relative paths.`);
  }
  if (rawPaths.length === 0) {
    return [];
  }
  return validateAndNormalizePaths(worktreePath, rawPaths);
}

/**
 * 向仓库 `.gitignore` 或共享 `.git/info/exclude` 原子追加忽略规则，
 * 并可按需对已跟踪、无冲突的目标文件执行 `git rm --cached`（保留本地磁盘文件）。
 *
 * @param {{
 *   worktreePath: string,
 *   gitCommonDir?: string,
 *   pattern: string,
 *   target?: '.gitignore' | '.git/info/exclude',
 *   untrackPaths?: string[],
 *   runGitRead?: typeof runGitRead,
 *   runGitWrite?: typeof runGitWrite,
 *   timeoutMs?: number,
 *   lockRetryDelaysMs?: number[],
 *   sleepFn?: (ms: number) => Promise<void>
 * }} params 忽略操作参数
 * @returns {Promise<{ pattern: string, target: string, added: boolean, alreadyExists: boolean, createdFile: boolean, untrackedPaths: string[] }>} 执行结果
 */
export async function addIgnorePattern(params) {
  const worktreePath = assertValidWorktreePath(params?.worktreePath);
  const gitCommonDir = resolveCommonDir(worktreePath, params?.gitCommonDir);
  const normalizedPattern = normalizeIgnorePattern(params?.pattern);
  const target = params?.target ?? '.gitignore';
  const validatedUntrackPaths = validateOptionalRelativePaths(worktreePath, params?.untrackPaths, 'untrackPaths');
  const targetPath = await resolveIgnoreTargetFile({ worktreePath, gitCommonDir, target });

  const runReadFn = params?.runGitRead ?? runGitRead;
  const runWriteFn = params?.runGitWrite ?? runGitWrite;
  const writeOpts = extractWriteRunnerOptions(params ?? {});

  return enqueueRepositoryAndWorktreeWrite(gitCommonDir, worktreePath, async () => {
    const trackedToRemove = [];
    if (validatedUntrackPaths.length > 0) {
      for (const batch of chunkPaths(validatedUntrackPaths)) {
        const unmergedRes = await runReadFn(
          buildGitArgs('ls-files', { flags: ['--unmerged', '-z'], paths: batch }),
          { cwd: worktreePath, timeoutMs: params?.timeoutMs },
        );
        if (unmergedRes.stdout.length > 0) {
          throw new AppError(ERROR_CODES.CONFLICT_BLOCKED, '存在未解决冲突的文件，无法忽略并停止跟踪。');
        }
        const trackedRes = await runReadFn(
          buildGitArgs('ls-files', { flags: ['-z'], paths: batch }),
          { cwd: worktreePath, timeoutMs: params?.timeoutMs },
        );
        for (const token of splitNullTokens(trackedRes.stdout)) {
          if (token) trackedToRemove.push(token);
        }
      }
    }

    let existingText = '';
    let createdFile = false;
    try {
      existingText = await fs.readFile(targetPath, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') {
        createdFile = true;
      } else {
        throw error;
      }
    }

    const { content, added, alreadyExists } = appendIgnoreLineContent(existingText, normalizedPattern);
    if (!alreadyExists) {
      await atomicWriteText(targetPath, content);
    }

    if (trackedToRemove.length > 0) {
      for (const batch of chunkPaths(trackedToRemove)) {
        await runWriteFn(
          buildGitArgs('rm', { flags: ['--cached', '--ignore-unmatch'], paths: batch }),
          { cwd: worktreePath, lockMode: 'none', ...writeOpts },
        );
      }
    }

    return {
      pattern: normalizedPattern,
      target,
      added,
      alreadyExists,
      createdFile: added && createdFile,
      untrackedPaths: trackedToRemove,
    };
  });
}

/**
 * 撤销先前写入 `.gitignore` 或共享 `.git/info/exclude` 的规则，
 * 并可按需恢复先前停止跟踪的文件索引状态（`HEAD` 内文件走 `git restore --staged`，新增文件走 `git add`）。
 *
 * @param {{
 *   worktreePath: string,
 *   gitCommonDir?: string,
 *   pattern: string,
 *   target?: '.gitignore' | '.git/info/exclude',
 *   removeEmptyFile?: boolean,
 *   retrackPaths?: string[],
 *   runGitRead?: typeof runGitRead,
 *   runGitWrite?: typeof runGitWrite,
 *   timeoutMs?: number,
 *   lockRetryDelaysMs?: number[],
 *   sleepFn?: (ms: number) => Promise<void>
 * }} params 撤销忽略参数
 * @returns {Promise<{ pattern: string, target: string, removed: boolean, retrackedPaths: string[] }>} 执行结果
 */
export async function removeIgnorePattern(params) {
  const worktreePath = assertValidWorktreePath(params?.worktreePath);
  const gitCommonDir = resolveCommonDir(worktreePath, params?.gitCommonDir);
  const normalizedPattern = normalizeIgnorePattern(params?.pattern);
  const target = params?.target ?? '.gitignore';
  const removeEmptyFile = params?.removeEmptyFile ?? false;
  if (typeof removeEmptyFile !== 'boolean') {
    throw new AppError(ERROR_CODES.INVALID_REQUEST, 'removeEmptyFile must be a boolean.');
  }
  const validatedRetrackPaths = validateOptionalRelativePaths(worktreePath, params?.retrackPaths, 'retrackPaths');
  const targetPath = await resolveIgnoreTargetFile({ worktreePath, gitCommonDir, target });

  const runReadFn = params?.runGitRead ?? runGitRead;
  const runWriteFn = params?.runGitWrite ?? runGitWrite;
  const writeOpts = extractWriteRunnerOptions(params ?? {});

  return enqueueRepositoryAndWorktreeWrite(gitCommonDir, worktreePath, async () => {
    let removed = false;
    try {
      const existingText = await fs.readFile(targetPath, 'utf8');
      const next = removeIgnoreLineContent(existingText, normalizedPattern);
      removed = next.removed;
      if (removed) {
        if (removeEmptyFile && next.isEmpty) {
          await fs.rm(targetPath, { force: true });
        } else {
          await atomicWriteText(targetPath, next.content);
        }
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        throw error;
      }
    }

    const retrackedPaths = [];
    if (validatedRetrackPaths.length > 0) {
      const inHeadSet = new Set();
      for (const batch of chunkPaths(validatedRetrackPaths)) {
        const treeRes = await runReadFn(
          buildGitArgs('ls-tree', { flags: ['--name-only', '-z'], refs: ['HEAD'], paths: batch }),
          { cwd: worktreePath, allowNonZero: true, timeoutMs: params?.timeoutMs },
        );
        if (treeRes.exitCode === 0) {
          for (const token of splitNullTokens(treeRes.stdout)) {
            if (token) inHeadSet.add(token);
          }
        }
      }

      const inHeadPaths = validatedRetrackPaths.filter((item) => inHeadSet.has(item));
      const notInHeadPaths = validatedRetrackPaths.filter((item) => !inHeadSet.has(item));

      for (const batch of chunkPaths(inHeadPaths)) {
        await runWriteFn(
          buildGitArgs('restore', { flags: ['--staged'], paths: batch }),
          { cwd: worktreePath, lockMode: 'none', ...writeOpts },
        );
        retrackedPaths.push(...batch);
      }

      const existingNotInHead = [];
      for (const relPath of notInHeadPaths) {
        try {
          await fs.lstat(path.join(worktreePath, relPath));
          existingNotInHead.push(relPath);
        } catch {
          // 文件已从磁盘移除时跳过 git add，保持撤销幂等
        }
      }
      for (const batch of chunkPaths(existingNotInHead)) {
        await runWriteFn(
          buildGitArgs('add', { paths: batch }),
          { cwd: worktreePath, lockMode: 'none', ...writeOpts },
        );
        retrackedPaths.push(...batch);
      }
    }

    return {
      pattern: normalizedPattern,
      target,
      removed,
      retrackedPaths,
    };
  });
}

/**
 * 在仓库本地配置（`.git/config`）启用 Git 官方原生 `core.fsmonitor` 与 `core.untrackedCache`。
 * 仅修改当前 Repository 的 `--local` 配置，不影响全局 `~/.gitconfig`。
 *
 * @param {{
 *   worktreePath: string,
 *   gitCommonDir?: string,
 *   runGitWrite?: typeof runGitWrite,
 *   timeoutMs?: number,
 *   lockRetryDelaysMs?: number[],
 * }} params 参数
 * @returns {Promise<{ fsmonitorEnabled: boolean, untrackedCacheEnabled: boolean }>} 启用状态
 */
export async function enableRepoFsmonitor(params) {
  const worktreePath = assertValidWorktreePath(params?.worktreePath);
  const gitCommonDir = params?.gitCommonDir ?? worktreePath;
  const runWriteFn = params?.runGitWrite ?? runGitWrite;
  const writeOpts = extractWriteRunnerOptions(params ?? {});

  return enqueueRepositoryWrite(gitCommonDir, async () => {
    await runWriteFn(
      buildGitArgs('config', { flags: ['--local', 'core.fsmonitor', 'true'] }),
      { cwd: worktreePath, lockMode: 'none', ...writeOpts },
    );
    await runWriteFn(
      buildGitArgs('config', { flags: ['--local', 'core.untrackedCache', 'true'] }),
      { cwd: worktreePath, lockMode: 'none', ...writeOpts },
    );
    return {
      fsmonitorEnabled: true,
      untrackedCacheEnabled: true,
    };
  });
}
