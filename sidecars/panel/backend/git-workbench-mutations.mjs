import fs from 'node:fs';
import path from 'node:path';
import {
  normalizeFsPath,
  parseWorktreeListPorcelainZ,
  toPathKey,
} from './discovery.mjs';
import {
  synthesizeCommitMessage,
} from './commit-message.mjs';
import {
  commitChanges,
  pushBranch,
} from './git-mutations.mjs';
import {
  AUTO_STASH_MESSAGE,
  detectBaseBranch,
  detectInProgressOp,
  parseRemoteBranchName,
  queryBranches,
  queryRemotes,
  queryWorktreeStatus,
  queryWorktreesOverview,
} from './git-queries.mjs';
import {
  AppError,
  ERROR_CODES,
  assertValidGitArg,
  buildGitArgs,
  enqueueRepositoryWrite,
  runAgentApi,
  runGitNetwork,
  runGitRead,
  runGitWrite,
  toAppError,
} from './git-runner.mjs';

const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/;
const SHA_PATTERN = /^[0-9a-f]{7,64}$/i;
const VALID_UPDATE_STRATEGIES = Object.freeze(['merge', 'rebase', 'ff-only']);
const NOT_MERGED_ERROR_PATTERN = /not fully merged/i;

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

function resolveMaybeRelative(baseDir, targetPath) {
  if (path.isAbsolute(targetPath) || path.win32.isAbsolute(targetPath)) {
    return targetPath;
  }
  return path.resolve(baseDir, targetPath);
}

function resolveWorktreeGitDir(worktreePath, explicitGitDir, gitCommonDir, isMain = false) {
  if (explicitGitDir) {
    const normalized = normalizeFsPath(explicitGitDir);
    if (normalized) {
      return normalized;
    }
  }
  if (isMain && gitCommonDir) {
    return gitCommonDir;
  }
  const dotGitPath = path.join(worktreePath, '.git');
  try {
    const stat = fs.statSync(dotGitPath);
    if (stat.isDirectory()) {
      return normalizeFsPath(dotGitPath) ?? gitCommonDir;
    }
    if (stat.isFile()) {
      const content = fs.readFileSync(dotGitPath, 'utf8');
      const firstLine = content.split(/\r?\n/, 1)[0] ?? '';
      const match = firstLine.match(/^gitdir:\s*(.+)$/i);
      if (match) {
        return normalizeFsPath(resolveMaybeRelative(worktreePath, match[1].trim())) ?? gitCommonDir;
      }
    }
  } catch {
    // 忽略目录不可读场景，回退至 gitCommonDir
  }
  return gitCommonDir;
}

function extractWriteRunnerOptions(options) {
  return {
    env: options.env,
    timeoutMs: options.timeoutMs,
    lockRetryDelaysMs: options.lockRetryDelaysMs,
    sleepFn: options.sleepFn,
  };
}

function assertValidRefToken(value, label = 'ref') {
  if (typeof value !== 'string' || value.trim().length === 0 || CONTROL_CHAR_PATTERN.test(value)) {
    throw new AppError(ERROR_CODES.INVALID_REQUEST, `Invalid ${label}.`);
  }
  if (value.startsWith('-')) {
    throw new AppError(ERROR_CODES.INVALID_REQUEST, `${label} must not start with "-".`);
  }
  return assertValidGitArg(value, label);
}

async function assertValidBranchName(cwd, name, runReadFn, timeoutMs) {
  assertValidRefToken(name, 'branch name');
  const checkRes = await runReadFn(['check-ref-format', '--branch', name], {
    cwd,
    allowNonZero: true,
    timeoutMs,
  });
  if (checkRes.exitCode !== 0) {
    throw new AppError(
      ERROR_CODES.INVALID_REQUEST,
      `非法分支名 "${name}"。`,
      { detail: checkRes.stderrText.trim() || checkRes.stdoutText.trim() },
    );
  }
  return name;
}

/**
 * 实时读取 `git worktree list --porcelain -z` 并解析为非裸 Worktree 列表（含 `gitDir` 解析）。
 *
 * @param {string} cwd 查询工作目录
 * @param {string} gitCommonDir 仓库公共 `.git` 目录
 * @param {typeof runGitRead} [runReadFn=runGitRead] Git 只读执行器
 * @param {number} [timeoutMs] 超时时间
 * @returns {Promise<Array<object>>} Worktree 列表
 */
export async function listDiscoveredWorktrees(cwd, gitCommonDir, runReadFn = runGitRead, timeoutMs) {
  const result = await runReadFn(['worktree', 'list', '--porcelain', '-z'], {
    cwd,
    allowNonZero: true,
    timeoutMs,
  });
  if (result.exitCode !== 0) {
    return [];
  }
  const parsed = parseWorktreeListPorcelainZ(result.stdout);
  const nonBare = parsed.filter((wt) => !wt.isBare);
  const mainWt = parsed[0] && !parsed[0].isBare ? parsed[0] : null;
  return nonBare.map((wt) => {
    const isMain = mainWt !== null && wt === mainWt;
    const gitDir = wt.prunable ? null : resolveWorktreeGitDir(wt.path, null, gitCommonDir, isMain);
    return {
      path: wt.path,
      pathKey: wt.pathKey ?? toPathKey(wt.path),
      gitDir,
      headOid: wt.head,
      branch: wt.isDetached ? null : wt.branch,
      isDetached: Boolean(wt.isDetached),
      isMain,
      isLocked: Boolean(wt.isLocked),
      lockReason: wt.lockReason ?? null,
      prunable: Boolean(wt.prunable),
      prunableReason: wt.prunableReason ?? null,
    };
  });
}

function findOccupyingWorktree(worktrees, targetBranch, currentWorktreePath) {
  const currentKey = toPathKey(currentWorktreePath);
  for (const wt of worktrees || []) {
    if (!wt || wt.isBare || wt.prunable || wt.isDetached || wt.branch !== targetBranch) {
      continue;
    }
    const wtKey = wt.pathKey ?? toPathKey(wt.path);
    if (wtKey && currentKey && wtKey === currentKey) {
      continue;
    }
    return wt;
  }
  return null;
}

async function readRefOid(cwd, ref, runReadFn, timeoutMs) {
  const result = await runReadFn(
    buildGitArgs('rev-parse', { flags: ['--verify', '-q'], refs: [ref] }),
    { cwd, allowNonZero: true, timeoutMs },
  );
  if (result.exitCode !== 0) {
    return null;
  }
  return result.stdoutText.trim() || null;
}

async function refExists(cwd, fullRef, runReadFn, timeoutMs) {
  const result = await runReadFn(
    buildGitArgs('show-ref', { flags: ['--verify', '-q'], refs: [fullRef] }),
    { cwd, allowNonZero: true, timeoutMs },
  );
  return result.exitCode === 0;
}

async function readBranchUpstreamShort(cwd, localBranch, runReadFn, timeoutMs) {
  const result = await runReadFn(
    ['for-each-ref', '--format=%(upstream:short)', `refs/heads/${localBranch}`],
    { cwd, allowNonZero: true, timeoutMs },
  );
  if (result.exitCode !== 0) {
    return null;
  }
  const value = result.stdoutText.trim();
  return value.length > 0 ? value : null;
}

async function listConflictedPaths(worktreePath, queryStatusFn, timeoutMs) {
  const latest = await queryStatusFn(worktreePath, { timeoutMs });
  return (latest?.changes?.conflicted ?? []).map((item) => item.path);
}

/**
 * 切换本地分支或基于远端分支创建本地跟踪分支（`git switch -c <localName> --track --end-of-options <remoteRef>`）。
 * 自动拦截冲突中间态与其他 Worktree 占用的目标分支（`BRANCH_IN_OTHER_WORKTREE`）。
 *
 * @param {{
 *   worktreePath: string,
 *   gitCommonDir?: string,
 *   gitDir?: string | null,
 *   branch?: string,
 *   isRemote?: boolean,
 *   localName?: string,
 *   remoteRef?: string,
 *   discoveredWorktrees?: Array<object>,
 *   runGitWrite?: typeof runGitWrite,
 *   runGitRead?: typeof runGitRead,
 *   queryWorktreeStatus?: typeof queryWorktreeStatus,
 *   queryRemotes?: typeof queryRemotes,
 *   timeoutMs?: number,
 *   lockRetryDelaysMs?: number[],
 *   sleepFn?: (ms: number) => Promise<void>
 * }} params 检出参数
 * @returns {Promise<{ branch: string, createdTracking: boolean, remoteRef: string | null }>} 切换结果
 */
export async function checkoutBranch(params) {
  const worktreePath = assertValidWorktreePath(params?.worktreePath);
  const gitCommonDir = resolveCommonDir(worktreePath, params?.gitCommonDir);
  const isRemote = Boolean(params?.isRemote);

  const runWriteFn = params?.runGitWrite ?? runGitWrite;
  const runReadFn = params?.runGitRead ?? runGitRead;
  const queryStatusFn = params?.queryWorktreeStatus ?? queryWorktreeStatus;
  const queryRemotesFn = params?.queryRemotes ?? queryRemotes;
  const writeOpts = extractWriteRunnerOptions(params ?? {});
  const gitDir = resolveWorktreeGitDir(worktreePath, params?.gitDir, gitCommonDir);

  return enqueueRepositoryWrite(gitCommonDir, async () => {
    const [statusResult, inProgressOp] = await Promise.all([
      queryStatusFn(worktreePath, { timeoutMs: params?.timeoutMs }),
      detectInProgressOp(gitDir),
    ]);
    if ((statusResult?.changes?.conflicted?.length ?? 0) > 0 || inProgressOp !== null) {
      throw new AppError(
        ERROR_CODES.CONFLICT_BLOCKED,
        '当前存在未解决冲突或进行中的操作，禁止切换分支。',
      );
    }

    const worktrees = Array.isArray(params?.discoveredWorktrees)
      ? params.discoveredWorktrees
      : await listDiscoveredWorktrees(worktreePath, gitCommonDir, runReadFn, params?.timeoutMs);

    if (!isRemote) {
      const targetBranch = await assertValidBranchName(worktreePath, params?.branch, runReadFn, params?.timeoutMs);
      const occupier = findOccupyingWorktree(worktrees, targetBranch, worktreePath);
      if (occupier) {
        throw new AppError(
          ERROR_CODES.BRANCH_IN_OTHER_WORKTREE,
          `分支 "${targetBranch}" 已在另一个 Worktree 中检出。`,
          { detail: occupier.path },
        );
      }
      if (!(await refExists(worktreePath, `refs/heads/${targetBranch}`, runReadFn, params?.timeoutMs))) {
        throw new AppError(ERROR_CODES.INVALID_REQUEST, `本地分支 "${targetBranch}" 不存在。`);
      }
      await runWriteFn(buildGitArgs('switch', { refs: [targetBranch] }), {
        cwd: worktreePath,
        lockMode: 'none',
        ...writeOpts,
      });
      return { branch: targetBranch, createdTracking: false, remoteRef: null };
    }

    const remoteRef = assertValidRefToken(params?.remoteRef ?? params?.branch, 'remoteRef');
    if (!(await refExists(worktreePath, `refs/remotes/${remoteRef}`, runReadFn, params?.timeoutMs))) {
      throw new AppError(ERROR_CODES.INVALID_REQUEST, `远端分支 "${remoteRef}" 不存在。`);
    }

    const remotes = await queryRemotesFn(worktreePath, { timeoutMs: params?.timeoutMs, runGitRead: runReadFn });
    const parsedRemote = parseRemoteBranchName(remoteRef, remotes);
    const targetLocalName = await assertValidBranchName(
      worktreePath,
      params?.localName ?? parsedRemote.shortName,
      runReadFn,
      params?.timeoutMs,
    );

    const occupier = findOccupyingWorktree(worktrees, targetLocalName, worktreePath);
    if (occupier) {
      throw new AppError(
        ERROR_CODES.BRANCH_IN_OTHER_WORKTREE,
        `分支 "${targetLocalName}" 已在另一个 Worktree 中检出。`,
        { detail: occupier.path },
      );
    }

    const localExists = await refExists(worktreePath, `refs/heads/${targetLocalName}`, runReadFn, params?.timeoutMs);
    if (localExists) {
      const trackedUpstream = await readBranchUpstreamShort(worktreePath, targetLocalName, runReadFn, params?.timeoutMs);
      if (trackedUpstream === remoteRef) {
        await runWriteFn(buildGitArgs('switch', { refs: [targetLocalName] }), {
          cwd: worktreePath,
          lockMode: 'none',
          ...writeOpts,
        });
        return { branch: targetLocalName, createdTracking: false, remoteRef };
      }
      throw new AppError(
        ERROR_CODES.INVALID_REQUEST,
        `本地分支 "${targetLocalName}" 已存在，且未跟踪 "${remoteRef}"，请指定新的本地分支名。`,
      );
    }

    await runWriteFn(
      buildGitArgs('switch', { flags: ['-c', targetLocalName, '--track'], refs: [remoteRef] }),
      {
        cwd: worktreePath,
        lockMode: 'none',
        ...writeOpts,
      },
    );
    return { branch: targetLocalName, createdTracking: true, remoteRef };
  });
}

/**
 * 校验并创建新本地分支，默认创建后立即检出。
 *
 * @param {{
 *   worktreePath: string,
 *   gitCommonDir?: string,
 *   name: string,
 *   startPoint?: string | null,
 *   checkout?: boolean,
 *   runGitWrite?: typeof runGitWrite,
 *   runGitRead?: typeof runGitRead,
 *   timeoutMs?: number,
 *   lockRetryDelaysMs?: number[],
 *   sleepFn?: (ms: number) => Promise<void>
 * }} params 创建分支参数
 * @returns {Promise<{ branch: string, checkedOut: boolean }>} 创建结果
 */
export async function createBranch(params) {
  const worktreePath = assertValidWorktreePath(params?.worktreePath);
  const gitCommonDir = resolveCommonDir(worktreePath, params?.gitCommonDir);
  const checkout = params?.checkout ?? true;
  if (typeof checkout !== 'boolean') {
    throw new AppError(ERROR_CODES.INVALID_REQUEST, 'checkout must be a boolean.');
  }

  const startPointRaw = params?.startPoint;
  const startPoint = (startPointRaw === undefined || startPointRaw === null || startPointRaw === '')
    ? null
    : assertValidRefToken(startPointRaw, 'startPoint');

  const runWriteFn = params?.runGitWrite ?? runGitWrite;
  const runReadFn = params?.runGitRead ?? runGitRead;
  const writeOpts = extractWriteRunnerOptions(params ?? {});

  return enqueueRepositoryWrite(gitCommonDir, async () => {
    const branchName = await assertValidBranchName(worktreePath, params?.name, runReadFn, params?.timeoutMs);
    if (checkout) {
      const args = startPoint
        ? buildGitArgs('switch', { flags: ['-c', branchName], refs: [startPoint] })
        : buildGitArgs('switch', { flags: ['-c', branchName] });
      await runWriteFn(args, {
        cwd: worktreePath,
        lockMode: 'none',
        ...writeOpts,
      });
    } else {
      const refs = startPoint ? [branchName, startPoint] : [branchName];
      await runWriteFn(buildGitArgs('branch', { refs }), {
        cwd: worktreePath,
        lockMode: 'none',
        ...writeOpts,
      });
    }
    return { branch: branchName, checkedOut: checkout };
  });
}

/**
 * 删除指定本地分支；禁止删除当前分支或其他 Worktree 占用的分支。
 * 默认使用安全删除 `-d`，若分支未合入且 `!force` 则映射为 `BRANCH_NOT_MERGED`（409）。
 *
 * @param {{
 *   worktreePath: string,
 *   gitCommonDir?: string,
 *   name: string,
 *   force?: boolean,
 *   discoveredWorktrees?: Array<object>,
 *   runGitWrite?: typeof runGitWrite,
 *   runGitRead?: typeof runGitRead,
 *   queryWorktreeStatus?: typeof queryWorktreeStatus,
 *   timeoutMs?: number,
 *   lockRetryDelaysMs?: number[],
 *   sleepFn?: (ms: number) => Promise<void>
 * }} params 删除分支参数
 * @returns {Promise<{ deleted: string, forced: boolean }>} 删除结果
 */
export async function deleteBranch(params) {
  const worktreePath = assertValidWorktreePath(params?.worktreePath);
  const gitCommonDir = resolveCommonDir(worktreePath, params?.gitCommonDir);
  const force = params?.force ?? false;
  if (typeof force !== 'boolean') {
    throw new AppError(ERROR_CODES.INVALID_REQUEST, 'force must be a boolean.');
  }

  const runWriteFn = params?.runGitWrite ?? runGitWrite;
  const runReadFn = params?.runGitRead ?? runGitRead;
  const queryStatusFn = params?.queryWorktreeStatus ?? queryWorktreeStatus;
  const writeOpts = extractWriteRunnerOptions(params ?? {});

  return enqueueRepositoryWrite(gitCommonDir, async () => {
    const branchName = await assertValidBranchName(worktreePath, params?.name, runReadFn, params?.timeoutMs);
    const statusResult = await queryStatusFn(worktreePath, { timeoutMs: params?.timeoutMs });
    if (!statusResult.branchInfo.isDetached && statusResult.branchInfo.branch === branchName) {
      throw new AppError(ERROR_CODES.INVALID_REQUEST, `无法删除当前正检出的分支 "${branchName}"。`);
    }

    const worktrees = Array.isArray(params?.discoveredWorktrees)
      ? params.discoveredWorktrees
      : await listDiscoveredWorktrees(worktreePath, gitCommonDir, runReadFn, params?.timeoutMs);
    const occupier = findOccupyingWorktree(worktrees, branchName, worktreePath);
    if (occupier) {
      throw new AppError(
        ERROR_CODES.BRANCH_IN_OTHER_WORKTREE,
        `分支 "${branchName}" 已在另一个 Worktree 中检出，无法删除。`,
        { detail: occupier.path },
      );
    }

    try {
      await runWriteFn(
        buildGitArgs('branch', { flags: [force ? '-D' : '-d'], refs: [branchName] }),
        {
          cwd: worktreePath,
          lockMode: 'none',
          ...writeOpts,
        },
      );
    } catch (error) {
      if (
        !force &&
        error instanceof AppError &&
        error.code === ERROR_CODES.GIT_ERROR &&
        NOT_MERGED_ERROR_PATTERN.test(`${error.detail}\n${error.message}`)
      ) {
        throw new AppError(
          ERROR_CODES.BRANCH_NOT_MERGED,
          `分支 "${branchName}" 尚有未合并提交，请确认后再强制删除。`,
          { detail: error.detail || error.message, cause: error },
        );
      }
      throw error;
    }

    return { deleted: branchName, forced: force };
  });
}

/**
 * 将指定引用合并到当前分支，注入 `GIT_EDITOR=true` 阻止拉起交互编辑器。
 * 内容冲突作为预期业务分支返回 `{ outcome: 'conflict', operation: 'merge', conflictedFiles }` 而不抛错。
 *
 * @param {{
 *   worktreePath: string,
 *   gitCommonDir?: string,
 *   gitDir?: string | null,
 *   sourceRef: string,
 *   noFf?: boolean,
 *   runGitWrite?: typeof runGitWrite,
 *   runGitRead?: typeof runGitRead,
 *   queryWorktreeStatus?: typeof queryWorktreeStatus,
 *   timeoutMs?: number,
 *   lockRetryDelaysMs?: number[],
 *   sleepFn?: (ms: number) => Promise<void>
 * }} params 合并参数
 * @returns {Promise<{ outcome: 'fast-forward' | 'merged' | 'already-up-to-date' | 'conflict', operation?: 'merge', conflictedFiles?: string[] }>} 合并结果
 */
export async function mergeBranch(params) {
  const worktreePath = assertValidWorktreePath(params?.worktreePath);
  const gitCommonDir = resolveCommonDir(worktreePath, params?.gitCommonDir);
  const sourceRef = assertValidRefToken(params?.sourceRef, 'sourceRef');
  const noFf = params?.noFf ?? false;
  if (typeof noFf !== 'boolean') {
    throw new AppError(ERROR_CODES.INVALID_REQUEST, 'noFf must be a boolean.');
  }

  const runWriteFn = params?.runGitWrite ?? runGitWrite;
  const runReadFn = params?.runGitRead ?? runGitRead;
  const queryStatusFn = params?.queryWorktreeStatus ?? queryWorktreeStatus;
  const writeOpts = extractWriteRunnerOptions(params ?? {});
  const gitDir = resolveWorktreeGitDir(worktreePath, params?.gitDir, gitCommonDir);

  return enqueueRepositoryWrite(gitCommonDir, async () => {
    const [statusResult, inProgressOp] = await Promise.all([
      queryStatusFn(worktreePath, { timeoutMs: params?.timeoutMs }),
      detectInProgressOp(gitDir),
    ]);
    if ((statusResult?.changes?.conflicted?.length ?? 0) > 0 || inProgressOp !== null) {
      throw new AppError(ERROR_CODES.CONFLICT_BLOCKED, '当前存在未解决冲突或进行中的操作，无法合并。');
    }
    if (statusResult.branchInfo.isUnborn) {
      throw new AppError(ERROR_CODES.INVALID_REQUEST, '当前分支尚无提交记录，无法执行合并。');
    }

    const beforeHead = statusResult.branchInfo.headOid ?? await readRefOid(worktreePath, 'HEAD', runReadFn, params?.timeoutMs);
    const sourceOid = await readRefOid(worktreePath, sourceRef, runReadFn, params?.timeoutMs);
    if (!sourceOid) {
      throw new AppError(ERROR_CODES.INVALID_REQUEST, `待合并引用 "${sourceRef}" 不存在。`);
    }

    try {
      await runWriteFn(
        buildGitArgs('merge', { flags: noFf ? ['--no-ff'] : [], refs: [sourceRef] }),
        {
          cwd: worktreePath,
          lockMode: 'none',
          ...writeOpts,
          env: { ...writeOpts.env, GIT_EDITOR: 'true' },
        },
      );
    } catch (error) {
      if (error instanceof AppError && error.code === ERROR_CODES.GIT_ERROR) {
        const conflictedFiles = await listConflictedPaths(worktreePath, queryStatusFn, params?.timeoutMs);
        if (conflictedFiles.length > 0) {
          return {
            outcome: 'conflict',
            operation: 'merge',
            conflictedFiles,
          };
        }
      }
      throw error;
    }

    const afterHead = await readRefOid(worktreePath, 'HEAD', runReadFn, params?.timeoutMs);
    if (beforeHead && afterHead && beforeHead === afterHead) {
      return { outcome: 'already-up-to-date' };
    }
    if (afterHead && afterHead === sourceOid) {
      return { outcome: 'fast-forward' };
    }
    return { outcome: 'merged' };
  });
}

/**
 * 将单个非合并提交 Cherry-pick 到当前分支。
 * 多父合并提交抛出 `INVALID_REQUEST`；内容冲突返回 `{ outcome: 'conflict', operation: 'cherry-pick', conflictedFiles }`。
 *
 * @param {{
 *   worktreePath: string,
 *   gitCommonDir?: string,
 *   gitDir?: string | null,
 *   sha: string,
 *   runGitWrite?: typeof runGitWrite,
 *   runGitRead?: typeof runGitRead,
 *   queryWorktreeStatus?: typeof queryWorktreeStatus,
 *   timeoutMs?: number,
 *   lockRetryDelaysMs?: number[],
 *   sleepFn?: (ms: number) => Promise<void>
 * }} params Cherry-pick 参数
 * @returns {Promise<{ outcome: 'applied' | 'conflict', operation?: 'cherry-pick', conflictedFiles?: string[] }>} 执行结果
 */
export async function cherryPickCommit(params) {
  const worktreePath = assertValidWorktreePath(params?.worktreePath);
  const gitCommonDir = resolveCommonDir(worktreePath, params?.gitCommonDir);
  const sha = params?.sha;
  if (typeof sha !== 'string' || !SHA_PATTERN.test(sha)) {
    throw new AppError(ERROR_CODES.INVALID_REQUEST, 'sha must be a 7-64 character hexadecimal string.');
  }

  const runWriteFn = params?.runGitWrite ?? runGitWrite;
  const runReadFn = params?.runGitRead ?? runGitRead;
  const queryStatusFn = params?.queryWorktreeStatus ?? queryWorktreeStatus;
  const writeOpts = extractWriteRunnerOptions(params ?? {});
  const gitDir = resolveWorktreeGitDir(worktreePath, params?.gitDir, gitCommonDir);

  return enqueueRepositoryWrite(gitCommonDir, async () => {
    const [statusResult, inProgressOp] = await Promise.all([
      queryStatusFn(worktreePath, { timeoutMs: params?.timeoutMs }),
      detectInProgressOp(gitDir),
    ]);
    if ((statusResult?.changes?.conflicted?.length ?? 0) > 0 || inProgressOp !== null) {
      throw new AppError(ERROR_CODES.CONFLICT_BLOCKED, '当前存在未解决冲突或进行中的操作，无法执行 Cherry-pick。');
    }
    if (statusResult.branchInfo.isUnborn) {
      throw new AppError(ERROR_CODES.INVALID_REQUEST, '当前分支尚无提交记录，无法执行 Cherry-pick。');
    }

    const parentsRes = await runReadFn(
      buildGitArgs('rev-list', { flags: ['--parents', '-n', '1'], refs: [sha] }),
      { cwd: worktreePath, allowNonZero: true, timeoutMs: params?.timeoutMs },
    );
    if (parentsRes.exitCode !== 0 || !parentsRes.stdoutText.trim()) {
      throw new AppError(ERROR_CODES.INVALID_REQUEST, `提交 "${sha}" 不存在。`);
    }
    const hashes = parentsRes.stdoutText.trim().split(/\s+/).filter(Boolean);
    if (hashes.length > 2) {
      throw new AppError(ERROR_CODES.INVALID_REQUEST, '暂不支持对多父合并提交执行 Cherry-pick。');
    }

    try {
      await runWriteFn(buildGitArgs('cherry-pick', { refs: [sha] }), {
        cwd: worktreePath,
        lockMode: 'none',
        ...writeOpts,
        env: { ...writeOpts.env, GIT_EDITOR: 'true' },
      });
    } catch (error) {
      if (error instanceof AppError && error.code === ERROR_CODES.GIT_ERROR) {
        const conflictedFiles = await listConflictedPaths(worktreePath, queryStatusFn, params?.timeoutMs);
        if (conflictedFiles.length > 0) {
          return {
            outcome: 'conflict',
            operation: 'cherry-pick',
            conflictedFiles,
          };
        }
      }
      throw error;
    }

    return { outcome: 'applied' };
  });
}

/**
 * 在调用方已持有 Repository 级写锁的前提下执行更新代码逻辑（供 `updateBranch`、`syncBranch`、`pullBranch` 复用，避免死锁）。
 *
 * @param {{
 *   worktreePath: string,
 *   gitCommonDir: string,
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
 * }} params 更新参数
 * @returns {Promise<{ outcome: 'updated' | 'up-to-date' | 'conflict', operation?: 'merge' | 'rebase' | 'stash-pop', strategy: string, autoStashed: boolean, conflictedFiles?: string[], upstream: string }>} 更新结果
 */
export async function updateBranchLocked(params) {
  const worktreePath = assertValidWorktreePath(params?.worktreePath);
  const gitCommonDir = resolveCommonDir(worktreePath, params?.gitCommonDir);
  const strategy = params?.strategy ?? 'merge';
  const autoStash = params?.autoStash ?? true;

  if (!VALID_UPDATE_STRATEGIES.includes(strategy)) {
    throw new AppError(ERROR_CODES.INVALID_REQUEST, `Invalid update strategy: ${String(strategy)}`);
  }
  if (typeof autoStash !== 'boolean') {
    throw new AppError(ERROR_CODES.INVALID_REQUEST, 'autoStash must be a boolean.');
  }

  const runNetworkFn = params?.runGitNetwork ?? runGitNetwork;
  const runWriteFn = params?.runGitWrite ?? runGitWrite;
  const runReadFn = params?.runGitRead ?? runGitRead;
  const queryStatusFn = params?.queryWorktreeStatus ?? queryWorktreeStatus;
  const queryRemotesFn = params?.queryRemotes ?? queryRemotes;
  const writeOpts = extractWriteRunnerOptions(params ?? {});
  const gitDir = resolveWorktreeGitDir(worktreePath, params?.gitDir, gitCommonDir);

  const [statusResult, remotes, inProgressOp] = await Promise.all([
    queryStatusFn(worktreePath, { timeoutMs: params?.timeoutMs }),
    queryRemotesFn(worktreePath, { timeoutMs: params?.timeoutMs, runGitRead: runReadFn }),
    detectInProgressOp(gitDir),
  ]);

  if (remotes.length === 0) {
    throw new AppError(ERROR_CODES.NO_REMOTE, '当前仓库未配置任何远端，无法执行更新。');
  }
  if ((statusResult?.changes?.conflicted?.length ?? 0) > 0 || inProgressOp !== null) {
    throw new AppError(ERROR_CODES.CONFLICT_BLOCKED, '当前存在未解决冲突或进行中的操作，禁止更新代码。');
  }
  if (statusResult.branchInfo.isUnborn) {
    throw new AppError(ERROR_CODES.INVALID_REQUEST, '当前分支尚无提交记录，无法执行更新。');
  }
  if (statusResult.branchInfo.isDetached) {
    throw new AppError(ERROR_CODES.INVALID_REQUEST, '当前处于游离 HEAD 状态，无法直接更新分支。');
  }
  if (!statusResult.branchInfo.upstream) {
    throw new AppError(ERROR_CODES.INVALID_REQUEST, '当前分支尚未关联上游跟踪分支，无法更新。');
  }

  const upstream = statusResult.branchInfo.upstream;
  const beforeHead = statusResult.branchInfo.headOid ?? await readRefOid(worktreePath, 'HEAD', runReadFn, params?.timeoutMs);
  const hasTrackedChanges = (
    (statusResult?.changes?.staged?.length ?? 0) > 0 ||
    (statusResult?.changes?.unstaged ?? []).some((item) => !item.untracked)
  );
  const networkOpts = {
    cwd: worktreePath,
    lockMode: 'none',
    ...writeOpts,
    env: { ...writeOpts.env, GIT_EDITOR: 'true' },
  };

  if (strategy === 'ff-only') {
    await runNetworkFn(buildGitArgs('pull', { flags: ['--ff-only'] }), networkOpts);
    const afterHead = await readRefOid(worktreePath, 'HEAD', runReadFn, params?.timeoutMs);
    return {
      outcome: beforeHead && afterHead && beforeHead === afterHead ? 'up-to-date' : 'updated',
      strategy,
      autoStashed: false,
      upstream,
    };
  }

  if (strategy === 'rebase') {
    const beforeStashOid = autoStash ? await readRefOid(worktreePath, 'refs/stash', runReadFn, params?.timeoutMs) : null;
    const pullFlags = autoStash ? ['--rebase', '--autostash'] : ['--rebase', '--no-autostash'];
    try {
      await runNetworkFn(buildGitArgs('pull', { flags: pullFlags }), networkOpts);
    } catch (error) {
      if (error instanceof AppError && error.code === ERROR_CODES.GIT_ERROR) {
        const [conflictedFiles, nextOp, afterStashOid] = await Promise.all([
          listConflictedPaths(worktreePath, queryStatusFn, params?.timeoutMs),
          detectInProgressOp(gitDir),
          autoStash ? readRefOid(worktreePath, 'refs/stash', runReadFn, params?.timeoutMs) : Promise.resolve(null),
        ]);
        if (conflictedFiles.length > 0 || nextOp !== null) {
          const stashChanged = Boolean(afterStashOid && afterStashOid !== beforeStashOid);
          return {
            outcome: 'conflict',
            operation: nextOp?.type ?? 'stash-pop',
            strategy,
            autoStashed: stashChanged,
            conflictedFiles,
            upstream,
          };
        }
      }
      throw error;
    }
    const [conflictedFiles, nextOp, afterStashOid, afterHead] = await Promise.all([
      listConflictedPaths(worktreePath, queryStatusFn, params?.timeoutMs),
      detectInProgressOp(gitDir),
      autoStash ? readRefOid(worktreePath, 'refs/stash', runReadFn, params?.timeoutMs) : Promise.resolve(null),
      readRefOid(worktreePath, 'HEAD', runReadFn, params?.timeoutMs),
    ]);
    if (conflictedFiles.length > 0 || nextOp !== null) {
      const stashChanged = Boolean(afterStashOid && afterStashOid !== beforeStashOid);
      return {
        outcome: 'conflict',
        operation: nextOp?.type ?? 'stash-pop',
        strategy,
        autoStashed: stashChanged,
        conflictedFiles,
        upstream,
      };
    }
    return {
      outcome: beforeHead && afterHead && beforeHead === afterHead ? 'up-to-date' : 'updated',
      strategy,
      autoStashed: false,
      upstream,
    };
  }

  // strategy === 'merge'
  let autoStashed = false;
  if (autoStash && hasTrackedChanges) {
    const beforeStashOid = await readRefOid(worktreePath, 'refs/stash', runReadFn, params?.timeoutMs);
    await runWriteFn(
      buildGitArgs('stash', { flags: ['push', '-m', AUTO_STASH_MESSAGE] }),
      {
        cwd: worktreePath,
        lockMode: 'none',
        ...writeOpts,
      },
    );
    const afterStashOid = await readRefOid(worktreePath, 'refs/stash', runReadFn, params?.timeoutMs);
    autoStashed = Boolean(afterStashOid && afterStashOid !== beforeStashOid);
  }

  try {
    await runNetworkFn(buildGitArgs('pull', { flags: ['--no-rebase'] }), networkOpts);
  } catch (error) {
    if (error instanceof AppError && error.code === ERROR_CODES.GIT_ERROR) {
      const conflictedFiles = await listConflictedPaths(worktreePath, queryStatusFn, params?.timeoutMs);
      if (conflictedFiles.length > 0) {
        // 合并冲突时绝不执行 stash pop，保留 Auto-Stash 并提醒用户稍后恢复
        return {
          outcome: 'conflict',
          operation: 'merge',
          strategy,
          autoStashed,
          conflictedFiles,
          upstream,
        };
      }
    }
    if (autoStashed) {
      // 非冲突拉取失败（如网络断开、鉴权失败）时尽力恢复刚才暂存的本地改动，防止改动被隐藏在 stash 中
      try {
        await runWriteFn(['stash', 'pop'], {
          cwd: worktreePath,
          lockMode: 'none',
          ...writeOpts,
        });
      } catch {
        // 恢复失败时保留 stash 条目，由 hasAutoStash 提示用户
      }
    }
    throw error;
  }

  if (autoStashed) {
    try {
      await runWriteFn(['stash', 'pop'], {
        cwd: worktreePath,
        lockMode: 'none',
        ...writeOpts,
      });
    } catch (error) {
      if (error instanceof AppError && error.code === ERROR_CODES.GIT_ERROR) {
        const conflictedFiles = await listConflictedPaths(worktreePath, queryStatusFn, params?.timeoutMs);
        if (conflictedFiles.length > 0) {
          return {
            outcome: 'conflict',
            operation: 'stash-pop',
            strategy,
            autoStashed: true,
            conflictedFiles,
            upstream,
          };
        }
      }
      throw error;
    }
  }

  const afterHead = await readRefOid(worktreePath, 'HEAD', runReadFn, params?.timeoutMs);
  return {
    outcome: beforeHead && afterHead && beforeHead === afterHead ? 'up-to-date' : 'updated',
    strategy,
    autoStashed,
    upstream,
  };
}

/**
 * IDEA / GitToolBox 风格更新代码（支持 `merge` / `rebase` / `ff-only` 与 `Auto-Stash`）。
 *
 * @param {Parameters<typeof updateBranchLocked>[0]} params 更新参数
 * @returns {Promise<{ outcome: 'updated' | 'up-to-date' | 'conflict', operation?: 'merge' | 'rebase' | 'stash-pop', strategy: string, autoStashed: boolean, conflictedFiles?: string[] }>} 更新结果
 */
export async function updateBranch(params) {
  const worktreePath = assertValidWorktreePath(params?.worktreePath);
  const gitCommonDir = resolveCommonDir(worktreePath, params?.gitCommonDir);
  return enqueueRepositoryWrite(gitCommonDir, async () => {
    const { upstream: _ignored, ...rest } = await updateBranchLocked({ ...params, worktreePath, gitCommonDir });
    return rest;
  });
}

/**
 * 继续当前进行中的 merge / cherry-pick / rebase 操作；冲突未清零时阻断（`CONFLICT_BLOCKED`）。
 *
 * @param {{
 *   worktreePath: string,
 *   gitCommonDir?: string,
 *   gitDir?: string | null,
 *   isStashPop?: boolean,
 *   runGitWrite?: typeof runGitWrite,
 *   queryWorktreeStatus?: typeof queryWorktreeStatus,
 *   timeoutMs?: number,
 *   lockRetryDelaysMs?: number[],
 *   sleepFn?: (ms: number) => Promise<void>
 * }} params 继续操作参数
 * @returns {Promise<{ outcome: 'completed' | 'conflict', operation?: string, conflictedFiles?: string[] }>} 执行结果
 */
export async function continueConflict(params) {
  const worktreePath = assertValidWorktreePath(params?.worktreePath);
  const gitCommonDir = resolveCommonDir(worktreePath, params?.gitCommonDir);
  const runWriteFn = params?.runGitWrite ?? runGitWrite;
  const queryStatusFn = params?.queryWorktreeStatus ?? queryWorktreeStatus;
  const writeOpts = extractWriteRunnerOptions(params ?? {});
  const gitDir = resolveWorktreeGitDir(worktreePath, params?.gitDir, gitCommonDir);

  return enqueueRepositoryWrite(gitCommonDir, async () => {
    const op = await detectInProgressOp(gitDir);
    if (!op) {
      if (params?.isStashPop) {
        throw new AppError(ERROR_CODES.INVALID_REQUEST, 'Stash 恢复冲突没有 --continue 操作，请解决冲突后关闭提示。');
      }
      throw new AppError(ERROR_CODES.NO_CONFLICT_IN_PROGRESS, '当前没有进行中的合并、Cherry-pick 或变基操作。');
    }
    const conflictedFiles = await listConflictedPaths(worktreePath, queryStatusFn, params?.timeoutMs);
    if (conflictedFiles.length > 0) {
      throw new AppError(
        ERROR_CODES.CONFLICT_BLOCKED,
        '仍有未解决的冲突文件，请先标记为已解决后再继续。',
        { detail: conflictedFiles.join(', ') },
      );
    }

    try {
      await runWriteFn([op.type, '--continue'], {
        cwd: worktreePath,
        lockMode: 'none',
        ...writeOpts,
        env: { ...writeOpts.env, GIT_EDITOR: 'true' },
      });
    } catch (error) {
      if (error instanceof AppError && error.code === ERROR_CODES.GIT_ERROR) {
        const [remainingConflicts, nextOp] = await Promise.all([
          listConflictedPaths(worktreePath, queryStatusFn, params?.timeoutMs),
          detectInProgressOp(gitDir),
        ]);
        if (remainingConflicts.length > 0) {
          return {
            outcome: 'conflict',
            operation: nextOp?.type ?? op.type,
            conflictedFiles: remainingConflicts,
          };
        }
      }
      throw error;
    }

    return { outcome: 'completed', operation: op.type };
  });
}

/**
 * 中止当前进行中的 merge / cherry-pick / rebase 操作。
 *
 * @param {{
 *   worktreePath: string,
 *   gitCommonDir?: string,
 *   gitDir?: string | null,
 *   isStashPop?: boolean,
 *   runGitWrite?: typeof runGitWrite,
 *   timeoutMs?: number,
 *   lockRetryDelaysMs?: number[],
 *   sleepFn?: (ms: number) => Promise<void>
 * }} params 中止操作参数
 * @returns {Promise<{ outcome: 'aborted', operation: string }>} 执行结果
 */
export async function abortConflict(params) {
  const worktreePath = assertValidWorktreePath(params?.worktreePath);
  const gitCommonDir = resolveCommonDir(worktreePath, params?.gitCommonDir);
  const runWriteFn = params?.runGitWrite ?? runGitWrite;
  const writeOpts = extractWriteRunnerOptions(params ?? {});
  const gitDir = resolveWorktreeGitDir(worktreePath, params?.gitDir, gitCommonDir);

  return enqueueRepositoryWrite(gitCommonDir, async () => {
    const op = await detectInProgressOp(gitDir);
    if (!op) {
      if (params?.isStashPop) {
        throw new AppError(ERROR_CODES.INVALID_REQUEST, 'Stash 恢复冲突没有 --abort 操作。');
      }
      throw new AppError(ERROR_CODES.NO_CONFLICT_IN_PROGRESS, '当前没有进行中的合并、Cherry-pick 或变基操作。');
    }
    await runWriteFn([op.type, '--abort'], {
      cwd: worktreePath,
      lockMode: 'none',
      ...writeOpts,
    });
    return { outcome: 'aborted', operation: op.type };
  });
}

/**
 * 组装发送给当前对话或复制到剪贴板的 AI 冲突解决提示词。
 *
 * @param {{
 *   worktreePath: string,
 *   branch?: string | null,
 *   operation?: string | null,
 *   conflictedFiles?: string[],
 *   locale?: 'zh-CN' | 'en' | string
 * }} ctx 冲突上下文
 * @returns {string} 结构化提示词
 */
export function buildConflictResolvePrompt(ctx) {
  const worktreePath = ctx?.worktreePath ?? '';
  const branch = ctx?.branch || 'HEAD (detached)';
  const operation = ctx?.operation || 'conflict';
  const files = Array.isArray(ctx?.conflictedFiles) ? ctx.conflictedFiles : [];
  const fileList = files.length > 0 ? files.map((file) => `- ${file}`).join('\n') : '- (none listed)';
  const isEn = ctx?.locale === 'en';

  if (isEn) {
    return [
      `Please resolve the Git conflict (${operation}) in the following worktree:`,
      `- Worktree: ${worktreePath}`,
      `- Branch: ${branch}`,
      '',
      'Conflicted files:',
      fileList,
      '',
      'Instructions:',
      '1. Inspect the conflict markers in each file above and understand both sides.',
      '2. Resolve the conflicts cleanly while preserving intended behavior from both sides.',
      '3. Stage the resolved files (`git add -- <file>`) after checking them.',
      '4. Run relevant checks/tests to verify, and summarize the resolution.',
      '5. Do not force-push or abort the operation without asking me first.',
    ].join('\n');
  }

  return [
    `请帮我解决以下 Worktree 中的 Git 冲突（${operation}）：`,
    `- Worktree 路径：${worktreePath}`,
    `- 当前分支：${branch}`,
    '',
    '冲突文件列表：',
    fileList,
    '',
    '要求：',
    '1. 逐个检查上述文件中的冲突标记（<<<<<<< / ======= / >>>>>>>），理解双方改动意图。',
    '2. 合理合并冲突内容，避免丢失任何一侧的有效逻辑。',
    '3. 确认修改无误后执行 `git add -- <file>` 标记为已解决。',
    '4. 运行相关测试/检查验证，并简要说明每个文件的处理方式。',
    '5. 未经我确认，不要执行 force push 或 abort。',
  ].join('\n');
}

/**
 * 发起 AI 辅助解冲突：Sidecar 模式且传入合法 `conversationId` 时经 `agentapi send-message` 发送，
 * 否则优雅降级返回 `clipboard_fallback` 与完整 prompt（绝不因 `agentapi` 不可用抛出异常）。
 *
 * @param {{
 *   worktreePath: string,
 *   gitDir?: string | null,
 *   conversationId?: string | null,
 *   locale?: 'zh-CN' | 'en' | string,
 *   isStandalone?: boolean,
 *   inProgressOp?: { type: string } | null,
 *   runAgentApiFn?: typeof runAgentApi,
 *   queryWorktreeStatus?: typeof queryWorktreeStatus,
 *   timeoutMs?: number
 * }} params AI 解冲突参数
 * @returns {Promise<{ mode: 'sent' | 'clipboard_fallback', prompt: string, reason?: string }>} 投递结果
 */
export async function resolveConflictWithAi(params) {
  const worktreePath = assertValidWorktreePath(params?.worktreePath);
  const queryStatusFn = params?.queryWorktreeStatus ?? queryWorktreeStatus;
  const runAgentApiFn = params?.runAgentApiFn ?? runAgentApi;
  const gitDir = resolveWorktreeGitDir(worktreePath, params?.gitDir, null);

  const [statusResult, detectedOp] = await Promise.all([
    queryStatusFn(worktreePath, { timeoutMs: params?.timeoutMs }),
    detectInProgressOp(gitDir),
  ]);

  const effectiveOpType = detectedOp?.type ?? params?.inProgressOp?.type ?? null;
  const conflictedFiles = (statusResult?.changes?.conflicted ?? []).map((item) => item.path);

  if (conflictedFiles.length === 0 && !effectiveOpType) {
    throw new AppError(ERROR_CODES.NO_CONFLICT_IN_PROGRESS, '当前没有需要解决的冲突或进行中的操作。');
  }

  const prompt = buildConflictResolvePrompt({
    worktreePath,
    branch: statusResult?.branchInfo?.branch ?? null,
    operation: effectiveOpType ?? 'conflict',
    conflictedFiles,
    locale: params?.locale ?? 'zh-CN',
  });

  if (params?.isStandalone) {
    return { mode: 'clipboard_fallback', prompt, reason: 'STANDALONE_MODE' };
  }

  const conversationId = params?.conversationId;
  if (conversationId === undefined || conversationId === null || conversationId === '') {
    return { mode: 'clipboard_fallback', prompt, reason: 'MISSING_CONVERSATION_ID' };
  }
  if (
    typeof conversationId !== 'string' ||
    conversationId.trim().length === 0 ||
    conversationId.startsWith('-') ||
    CONTROL_CHAR_PATTERN.test(conversationId)
  ) {
    return { mode: 'clipboard_fallback', prompt, reason: 'INVALID_CONVERSATION_ID' };
  }

  const apiResult = await runAgentApiFn(['send-message', conversationId, prompt]);
  if (apiResult && apiResult.ok) {
    return { mode: 'sent', prompt };
  }
  return {
    mode: 'clipboard_fallback',
    prompt,
    reason: apiResult?.reason || 'AGENT_API_UNAVAILABLE',
  };
}

/**
 * 后端独立复核安全条件后移除 `safe_to_clean` Worktree（严禁传 `--force`）。
 * 可选安全删除已合并本地分支 `git branch -d`（失败不回滚移除，仅记录 `warnings`）。
 *
 * @param {{
 *   worktreePath: string,
 *   gitCommonDir?: string,
 *   targetWorktreePath: string,
 *   conversationWorktreePath?: string | null,
 *   deleteBranch?: boolean,
 *   discoveredWorktrees?: Array<object>,
 *   runGitWrite?: typeof runGitWrite,
 *   runGitRead?: typeof runGitRead,
 *   timeoutMs?: number,
 *   lockRetryDelaysMs?: number[],
 *   sleepFn?: (ms: number) => Promise<void>
 * }} params 移除参数
 * @returns {Promise<{ removedPath: string, deletedBranch: string | null, warnings: string[] }>} 移除结果
 */
export async function removeWorktree(params) {
  const worktreePath = assertValidWorktreePath(params?.worktreePath);
  const gitCommonDir = resolveCommonDir(worktreePath, params?.gitCommonDir);
  const targetWorktreePath = assertValidWorktreePath(params?.targetWorktreePath);
  const targetKey = toPathKey(targetWorktreePath);
  const deleteBranchFlag = params?.deleteBranch ?? false;
  if (typeof deleteBranchFlag !== 'boolean') {
    throw new AppError(ERROR_CODES.INVALID_REQUEST, 'deleteBranch must be a boolean.');
  }

  const runWriteFn = params?.runGitWrite ?? runGitWrite;
  const runReadFn = params?.runGitRead ?? runGitRead;
  const writeOpts = extractWriteRunnerOptions(params ?? {});
  const effectiveConversationPath = params?.conversationWorktreePath ?? worktreePath;

  return enqueueRepositoryWrite(gitCommonDir, async () => {
    // 始终在锁内重新读取真实 worktree 列表与状态，绝不盲信前端或缓存的 canRemove
    const freshWorktrees = await listDiscoveredWorktrees(worktreePath, gitCommonDir, runReadFn, params?.timeoutMs);
    const matchedWt = freshWorktrees.find((wt) => !wt.prunable && wt.pathKey === targetKey);
    if (!matchedWt) {
      throw new AppError(ERROR_CODES.NO_REPOSITORY, '目标 Worktree 不在当前仓库的关联列表中。');
    }

    const baseInfo = await detectBaseBranch(worktreePath, freshWorktrees, {
      timeoutMs: params?.timeoutMs,
      runGitRead: runReadFn,
    });
    const overviews = await queryWorktreesOverview(worktreePath, freshWorktrees, {
      baseBranch: baseInfo.baseBranch,
      baseRef: baseInfo.baseRef,
      conversationWorktreePath: effectiveConversationPath,
      selectedWorktreePath: null,
      timeoutMs: params?.timeoutMs,
      runGitRead: runReadFn,
    });
    const summary = overviews.find((item) => toPathKey(item.path) === targetKey);
    if (!summary) {
      throw new AppError(ERROR_CODES.NO_REPOSITORY, '无法获取目标 Worktree 的最新状态。');
    }

    if (summary.isMain) {
      throw new AppError(ERROR_CODES.INVALID_REQUEST, '禁止移除主工作树。');
    }
    if (summary.isConversation) {
      throw new AppError(ERROR_CODES.INVALID_REQUEST, '禁止移除当前对话关联的 Worktree。');
    }
    if (summary.isLocked) {
      throw new AppError(ERROR_CODES.INVALID_REQUEST, '目标 Worktree 已锁定，无法移除。');
    }
    if (summary.dirtyCount > 0 || summary.conflictedCount > 0 || summary.inProgressOp !== null) {
      throw new AppError(ERROR_CODES.WORKTREE_NOT_CLEAN, '目标 Worktree 存在未提交改动或冲突，无法安全移除。');
    }
    if (baseInfo.baseBranch === null || summary.isMergedIntoBase !== true) {
      throw new AppError(ERROR_CODES.BRANCH_NOT_MERGED, '目标 Worktree 尚未合并到基准分支，无法安全移除。');
    }
    if (summary.ahead > 0) {
      throw new AppError(ERROR_CODES.INVALID_REQUEST, '目标 Worktree 仍有未推送提交，无法安全移除。');
    }
    if (!summary.canRemove) {
      throw new AppError(ERROR_CODES.INVALID_REQUEST, '目标 Worktree 当前不满足安全移除条件。');
    }

    await runWriteFn(buildGitArgs('worktree', { flags: ['remove'], refs: [summary.path] }), {
      cwd: worktreePath,
      lockMode: 'none',
      ...writeOpts,
    });

    let deletedBranch = null;
    const warnings = [];
    if (
      deleteBranchFlag &&
      !summary.isDetached &&
      summary.branch &&
      summary.branch !== baseInfo.baseBranch
    ) {
      try {
        await runWriteFn(buildGitArgs('branch', { flags: ['-d'], refs: [summary.branch] }), {
          cwd: worktreePath,
          lockMode: 'none',
          ...writeOpts,
        });
        deletedBranch = summary.branch;
      } catch (branchErr) {
        const errText = branchErr instanceof Error ? branchErr.message : String(branchErr);
        warnings.push(`Worktree 已移除，但分支 "${summary.branch}" 未能安全删除：${errText}`);
      }
    }

    return {
      removedPath: summary.path,
      deletedBranch,
      warnings,
    };
  });
}

/**
 * 清理已失效（`prunable`）的 Worktree 元数据（`git worktree prune`）。
 *
 * @param {{
 *   worktreePath: string,
 *   gitCommonDir?: string,
 *   runGitWrite?: typeof runGitWrite,
 *   timeoutMs?: number,
 *   lockRetryDelaysMs?: number[],
 *   sleepFn?: (ms: number) => Promise<void>
 * }} params Prune 参数
 * @returns {Promise<{ pruned: true }>} 清理结果
 */
export async function pruneWorktrees(params) {
  const worktreePath = assertValidWorktreePath(params?.worktreePath);
  const gitCommonDir = resolveCommonDir(worktreePath, params?.gitCommonDir);
  const runWriteFn = params?.runGitWrite ?? runGitWrite;
  const writeOpts = extractWriteRunnerOptions(params ?? {});

  return enqueueRepositoryWrite(gitCommonDir, async () => {
    await runWriteFn(['worktree', 'prune'], {
      cwd: worktreePath,
      lockMode: 'none',
      ...writeOpts,
    });
    return { pruned: true };
  });
}

/**
 * 批量将多个 Repository 切换到指定同名本地或远端分支；单个仓库失败或不可切时隔离记录而不中断其余仓库。
 *
 * @param {{
 *   repos: Array<{ id: string, name: string, worktreePath: string | null, gitCommonDir?: string | null, isBare?: boolean }>,
 *   branch: string,
 *   timeoutMs?: number,
 *   runGitRead?: typeof runGitRead,
 *   runGitWrite?: typeof runGitWrite,
 *   lockRetryDelaysMs?: number[],
 *   sleepFn?: (ms: number) => Promise<void>
 * }} params 批量切换参数
 * @returns {Promise<{
 *   branch: string,
 *   results: Array<{ repoId: string, repoName: string, worktreePath: string | null, outcome: 'switched' | 'already' | 'skipped' | 'failed', reason?: string, fromRemote?: string, code?: string, message?: string }>,
 *   summary: { switched: number, already: number, skipped: number, failed: number }
 * }>} 逐仓库执行明细与统计摘要
 */
export async function batchCheckoutRepos(params) {
  const branch = assertValidRefToken(params?.branch, 'branch');
  const repos = Array.isArray(params?.repos) ? params.repos : [];
  const runReadFn = params?.runGitRead ?? runGitRead;
  const runWriteFn = params?.runGitWrite ?? runGitWrite;

  const results = [];
  const summary = { switched: 0, already: 0, skipped: 0, failed: 0 };

  for (const repo of repos) {
    const repoId = repo?.id ?? '';
    const repoName = repo?.name ?? repoId;
    const wtPath = repo?.worktreePath ?? null;

    if (!repo || repo.isBare || !wtPath) {
      results.push({ repoId, repoName, worktreePath: wtPath, outcome: 'skipped', reason: 'bare' });
      summary.skipped += 1;
      continue;
    }

    try {
      const commonDir = resolveCommonDir(wtPath, repo.gitCommonDir);
      const discoveredWorktrees = await listDiscoveredWorktrees(wtPath, commonDir, runReadFn, params?.timeoutMs);
      const branches = await queryBranches(wtPath, discoveredWorktrees, {
        timeoutMs: params?.timeoutMs,
        runGitRead: runReadFn,
      });

      const localMatch = branches.local.find((item) => item.name === branch);
      if (localMatch) {
        if (localMatch.isCurrent) {
          results.push({ repoId, repoName, worktreePath: wtPath, outcome: 'already' });
          summary.already += 1;
          continue;
        }
        if (localMatch.checkedOutWorktreePath) {
          results.push({
            repoId,
            repoName,
            worktreePath: wtPath,
            outcome: 'skipped',
            reason: 'occupied_in_worktree',
          });
          summary.skipped += 1;
          continue;
        }
        await checkoutBranch({
          worktreePath: wtPath,
          gitCommonDir: commonDir,
          discoveredWorktrees,
          branch,
          isRemote: false,
          timeoutMs: params?.timeoutMs,
          runGitRead: runReadFn,
          runGitWrite: runWriteFn,
          lockRetryDelaysMs: params?.lockRetryDelaysMs,
          sleepFn: params?.sleepFn,
        });
        results.push({ repoId, repoName, worktreePath: wtPath, outcome: 'switched' });
        summary.switched += 1;
        continue;
      }

      const remoteCandidates = branches.remote.filter((item) => item.shortName === branch);
      const remoteMatch = remoteCandidates.find((item) => item.remote === 'origin') ?? remoteCandidates[0] ?? null;
      if (!remoteMatch) {
        results.push({ repoId, repoName, worktreePath: wtPath, outcome: 'skipped', reason: 'not_found' });
        summary.skipped += 1;
        continue;
      }

      await checkoutBranch({
        worktreePath: wtPath,
        gitCommonDir: commonDir,
        discoveredWorktrees,
        isRemote: true,
        localName: branch,
        remoteRef: remoteMatch.name,
        timeoutMs: params?.timeoutMs,
        runGitRead: runReadFn,
        runGitWrite: runWriteFn,
        lockRetryDelaysMs: params?.lockRetryDelaysMs,
        sleepFn: params?.sleepFn,
      });
      results.push({
        repoId,
        repoName,
        worktreePath: wtPath,
        outcome: 'switched',
        fromRemote: remoteMatch.name,
      });
      summary.switched += 1;
    } catch (error) {
      const appErr = toAppError(error);
      results.push({
        repoId,
        repoName,
        worktreePath: wtPath,
        outcome: 'failed',
        code: appErr.code,
        message: appErr.message,
      });
      summary.failed += 1;
    }
  }

  return { branch, results, summary };
}

/**
 * 批量按统一策略更新多个 Repository（跳过裸仓、无上游、游离 HEAD 与冲突态仓库，单仓失败不中断其余仓库）。
 *
 * @param {{
 *   repos: Array<{ id: string, name: string, worktreePath: string | null, gitCommonDir?: string | null, gitDir?: string | null, isBare?: boolean }>,
 *   strategy?: 'merge' | 'rebase' | 'ff-only',
 *   autoStash?: boolean,
 *   timeoutMs?: number,
 *   runGitRead?: typeof runGitRead,
 *   runGitWrite?: typeof runGitWrite,
 *   runGitNetwork?: typeof runGitNetwork,
 *   lockRetryDelaysMs?: number[],
 *   sleepFn?: (ms: number) => Promise<void>
 * }} params 批量更新参数
 * @returns {Promise<{
 *   results: Array<{ repoId: string, repoName: string, worktreePath: string | null, outcome: 'updated' | 'up-to-date' | 'conflict' | 'skipped' | 'failed', reason?: string, autoStashed?: boolean, operation?: string, code?: string, message?: string }>,
 *   summary: { updated: number, upToDate: number, conflict: number, skipped: number, failed: number }
 * }>} 逐仓库更新明细与统计摘要
 */
export async function batchUpdateRepos(params) {
  const repos = Array.isArray(params?.repos) ? params.repos : [];
  const strategy = VALID_UPDATE_STRATEGIES.includes(params?.strategy) ? params.strategy : 'merge';
  const autoStash = params?.autoStash !== false;
  const runReadFn = params?.runGitRead ?? runGitRead;
  const runWriteFn = params?.runGitWrite ?? runGitWrite;
  const runNetworkFn = params?.runGitNetwork ?? runGitNetwork;

  const results = [];
  const summary = { updated: 0, upToDate: 0, conflict: 0, skipped: 0, failed: 0 };

  for (const repo of repos) {
    const repoId = repo?.id ?? '';
    const repoName = repo?.name ?? repoId;
    const wtPath = repo?.worktreePath ?? null;

    if (!repo || repo.isBare || !wtPath) {
      results.push({ repoId, repoName, worktreePath: wtPath, outcome: 'skipped', reason: 'bare' });
      summary.skipped += 1;
      continue;
    }

    try {
      const commonDir = resolveCommonDir(wtPath, repo.gitCommonDir);
      const gitDir = resolveWorktreeGitDir(wtPath, repo.gitDir, commonDir);
      const [statusRes, op] = await Promise.all([
        queryWorktreeStatus(wtPath, { timeoutMs: params?.timeoutMs, runGitRead: runReadFn }),
        detectInProgressOp(gitDir),
      ]);

      if ((statusRes.changes?.conflicted?.length ?? 0) > 0 || op !== null) {
        results.push({ repoId, repoName, worktreePath: wtPath, outcome: 'skipped', reason: 'conflict' });
        summary.skipped += 1;
        continue;
      }

      if (
        statusRes.branchInfo.isDetached
        || statusRes.branchInfo.isUnborn
        || !statusRes.branchInfo.upstream
      ) {
        results.push({ repoId, repoName, worktreePath: wtPath, outcome: 'skipped', reason: 'no_upstream' });
        summary.skipped += 1;
        continue;
      }

      const res = await updateBranch({
        worktreePath: wtPath,
        gitCommonDir: commonDir,
        gitDir,
        strategy,
        autoStash,
        timeoutMs: params?.timeoutMs,
        runGitRead: runReadFn,
        runGitWrite: runWriteFn,
        runGitNetwork: runNetworkFn,
        lockRetryDelaysMs: params?.lockRetryDelaysMs,
        sleepFn: params?.sleepFn,
      });

      if (res.outcome === 'conflict') {
        summary.conflict += 1;
      } else if (res.outcome === 'updated') {
        summary.updated += 1;
      } else {
        summary.upToDate += 1;
      }
      results.push({
        repoId,
        repoName,
        worktreePath: wtPath,
        outcome: res.outcome,
        autoStashed: Boolean(res.autoStashed),
        ...(res.operation ? { operation: res.operation } : {}),
      });
    } catch (error) {
      const appErr = toAppError(error);
      results.push({
        repoId,
        repoName,
        worktreePath: wtPath,
        outcome: 'failed',
        code: appErr.code,
        message: appErr.message,
      });
      summary.failed += 1;
    }
  }

  return { results, summary };
}

/**
 * 批量暂存并提交多个 Repository 或 Worktree 的本地变动（自动跳过 bare/prunable/conflict/detached/clean）。
 * 当 `message` 为空且 `autoGenerateMessage: true` 时，逐目标独立分析变更生成 Conventional Commit 说明；
 * 若开启 `push: true`，提交成功后继续推送（无上游且仅单远端时自动 `-u` 发布）。
 *
 * @param {{
 *   targets?: Array<{ id?: string, repoId?: string, name?: string, worktreePath?: string | null, gitCommonDir?: string | null, gitDir?: string | null, isBare?: boolean, prunable?: boolean }>,
 *   message?: string,
 *   autoGenerateMessage?: boolean,
 *   push?: boolean,
 *   rustEngine?: object | null,
 *   timeoutMs?: number,
 *   runGitRead?: typeof runGitRead,
 *   runGitWrite?: typeof runGitWrite,
 *   runGitNetwork?: typeof runGitNetwork,
 *   lockRetryDelaysMs?: number[],
 *   sleepFn?: (ms: number) => Promise<void>,
 * }} params 批量提交参数
 * @returns {Promise<{
 *   results: Array<object>,
 *   summary: { committed: number, pushed: number, pushFailed: number, pushSkipped: number, clean: number, skipped: number, failed: number },
 * }>} 逐目标明细与汇总统计
 */
export async function batchCommitWorktrees(params = {}) {
  const targets = Array.isArray(params?.targets) ? params.targets : [];
  const message = params?.message ?? '';
  const autoGenerateMessage = params?.autoGenerateMessage ?? true;
  const push = params?.push ?? false;

  if (typeof message !== 'string') {
    throw new AppError(ERROR_CODES.INVALID_REQUEST, 'message must be a string.');
  }
  if (typeof autoGenerateMessage !== 'boolean') {
    throw new AppError(ERROR_CODES.INVALID_REQUEST, 'autoGenerateMessage must be a boolean.');
  }
  if (typeof push !== 'boolean') {
    throw new AppError(ERROR_CODES.INVALID_REQUEST, 'push must be a boolean.');
  }
  if (message.trim().length === 0 && !autoGenerateMessage) {
    throw new AppError(ERROR_CODES.EMPTY_COMMIT_MESSAGE, '提交说明不能为空。');
  }

  const runReadFn = params?.runGitRead ?? runGitRead;
  const runWriteFn = params?.runGitWrite ?? runGitWrite;
  const runNetworkFn = params?.runGitNetwork ?? runGitNetwork;
  const rustEngine = params?.rustEngine ?? null;

  const results = [];
  const summary = {
    committed: 0,
    pushed: 0,
    pushFailed: 0,
    pushSkipped: 0,
    clean: 0,
    skipped: 0,
    failed: 0,
  };

  for (const target of targets) {
    const repoId = target?.repoId ?? target?.id ?? '';
    const name = target?.name ?? repoId;
    const wtPath = target?.worktreePath ?? null;

    if (!target || target.isBare) {
      results.push({ id: repoId, repoId, name, worktreePath: wtPath, outcome: 'skipped', reason: 'bare' });
      summary.skipped += 1;
      continue;
    }
    if (!wtPath || target.prunable) {
      results.push({ id: repoId, repoId, name, worktreePath: wtPath, outcome: 'skipped', reason: 'prunable' });
      summary.skipped += 1;
      continue;
    }

    try {
      const commonDir = resolveCommonDir(wtPath, target.gitCommonDir);
      const gitDir = resolveWorktreeGitDir(wtPath, target.gitDir, commonDir);
      const [statusRes, op] = await Promise.all([
        queryWorktreeStatus(wtPath, { timeoutMs: params?.timeoutMs, runGitRead: runReadFn, rustEngine }),
        detectInProgressOp(gitDir),
      ]);

      if ((statusRes.changes?.conflicted?.length ?? 0) > 0 || op !== null) {
        results.push({ id: repoId, repoId, name, worktreePath: wtPath, outcome: 'skipped', reason: 'conflict' });
        summary.skipped += 1;
        continue;
      }

      if (statusRes.branchInfo?.isDetached) {
        results.push({ id: repoId, repoId, name, worktreePath: wtPath, outcome: 'skipped', reason: 'detached' });
        summary.skipped += 1;
        continue;
      }

      const staged = statusRes.changes?.staged ?? [];
      const unstaged = statusRes.changes?.unstaged ?? [];
      if (staged.length === 0 && unstaged.length === 0) {
        results.push({ id: repoId, repoId, name, worktreePath: wtPath, outcome: 'skipped', reason: 'clean' });
        summary.clean += 1;
        summary.skipped += 1;
        continue;
      }

      const branch = statusRes.branchInfo?.branch ?? null;
      const customMsg = message.trim();
      const targetMessage = customMsg || synthesizeCommitMessage({
        staged,
        unstaged,
        branch,
        useAll: true,
      });

      const commitRes = await commitChanges({
        worktreePath: wtPath,
        gitCommonDir: commonDir,
        message: targetMessage,
        autoStageAll: true,
        autoGenerateMessage: false,
        statusResult: statusRes,
        runGitWrite: runWriteFn,
        runGitRead: runReadFn,
        timeoutMs: params?.timeoutMs,
        lockRetryDelaysMs: params?.lockRetryDelaysMs,
        sleepFn: params?.sleepFn,
      });

      summary.committed += 1;
      const entry = {
        id: repoId,
        repoId,
        name,
        branch,
        worktreePath: wtPath,
        outcome: 'committed',
        sha: commitRes.sha,
        message: commitRes.message,
        generatedMessage: !customMsg,
      };

      if (push) {
        try {
          if (statusRes.branchInfo?.upstream) {
            await pushBranch({
              worktreePath: wtPath,
              gitCommonDir: commonDir,
              runGitNetwork: runNetworkFn,
              runGitRead: runReadFn,
              timeoutMs: params?.timeoutMs,
              lockRetryDelaysMs: params?.lockRetryDelaysMs,
              sleepFn: params?.sleepFn,
            });
            entry.pushed = true;
            entry.published = false;
            summary.pushed += 1;
          } else {
            const remotes = await queryRemotes(wtPath, { timeoutMs: params?.timeoutMs, runGitRead: runReadFn });
            if (remotes.length === 1) {
              await pushBranch({
                worktreePath: wtPath,
                gitCommonDir: commonDir,
                remote: remotes[0],
                runGitNetwork: runNetworkFn,
                runGitRead: runReadFn,
                timeoutMs: params?.timeoutMs,
                lockRetryDelaysMs: params?.lockRetryDelaysMs,
                sleepFn: params?.sleepFn,
              });
              entry.pushed = true;
              entry.published = true;
              entry.remote = remotes[0];
              summary.pushed += 1;
            } else {
              entry.pushed = false;
              entry.pushSkippedReason = remotes.length === 0 ? 'no_remote' : 'multiple_remotes';
              summary.pushSkipped += 1;
            }
          }
        } catch (pushErr) {
          const appErr = toAppError(pushErr);
          entry.pushed = false;
          entry.pushError = { code: appErr.code, message: appErr.message };
          summary.pushFailed += 1;
        }
      }

      results.push(entry);
    } catch (error) {
      const appErr = toAppError(error);
      results.push({
        id: repoId,
        repoId,
        name,
        worktreePath: wtPath,
        outcome: 'failed',
        code: appErr.code,
        errorMessage: appErr.message,
      });
      summary.failed += 1;
    }
  }

  return { results, summary };
}
