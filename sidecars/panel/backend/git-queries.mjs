import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  createWorktreePathResolver,
  discoverRepositories,
  normalizeFsPath,
  parseWorktreeListPorcelainZ,
  toFileUri,
  toPathKey,
} from './discovery.mjs';
import {
  AppError,
  ERROR_CODES,
  buildGitArgs,
  runGitRead,
  splitNullTokens,
} from './git-runner.mjs';

export { parseWorktreeListPorcelainZ };

export const AUTO_STASH_MESSAGE = 'antigravity-update-autostash';
export const MAX_STATUS_ENTRIES = 5_000;
export const DEFAULT_GRAPH_LIMIT = 150;
export const MAX_GRAPH_LIMIT = 2000;

const LOG_FORMAT = '%H%x1f%P%x1f%D%x1f%an%x1f%ae%x1f%at%x1f%s';
const SHA_PATTERN = /^[0-9a-f]{7,64}$/i;
const CO_AUTHOR_PATTERN = /^co-authored-by:\s*(.+?)\s*<([^<>]+)>\s*$/i;
const TRAILER_PATTERN = /^[A-Za-z][A-Za-z0-9-]+:\s+\S/;
const REF_TYPE_PRIORITY = Object.freeze({
  head: 0,
  branch: 1,
  remote: 2,
  tag: 3,
  other: 4,
});

function splitAfterSpaces(token, fieldCount) {
  const fields = [];
  let start = 0;
  for (let i = 0; i < fieldCount; i += 1) {
    const spaceIndex = token.indexOf(' ', start);
    if (spaceIndex === -1) {
      return null;
    }
    fields.push(token.slice(start, spaceIndex));
    start = spaceIndex + 1;
  }
  return { fields, tail: token.slice(start) };
}

// 变更列表的相对路径来自 git 自身，URI 只用于宿主只读预览（不进 Agent 上下文），所以直接拼接、不查文件系统；
// 写操作的路径另由 createWorktreePathResolver 完整校验（见 spec 4.1）
function createChangeFileUriBuilder(worktreePath) {
  const root = worktreePath ? normalizeFsPath(worktreePath) : null;
  if (!root) {
    return () => null;
  }
  const prefix = root.endsWith('/') ? root : `${root}/`;
  return (relPath) => {
    const segments = relPath.split('/').filter(Boolean);
    return segments.length > 0 ? toFileUri(prefix + segments.join('/')) : null;
  };
}

function applyBranchHeader(branchInfo, token) {
  if (token.startsWith('# branch.oid ')) {
    const oid = token.slice('# branch.oid '.length).trim();
    branchInfo.isUnborn = oid === '(initial)';
    branchInfo.headOid = branchInfo.isUnborn ? null : (oid || null);
  } else if (token.startsWith('# branch.head ')) {
    const head = token.slice('# branch.head '.length).trim();
    branchInfo.isDetached = head === '(detached)';
    branchInfo.branch = branchInfo.isDetached ? null : (head || null);
  } else if (token.startsWith('# branch.upstream ')) {
    branchInfo.upstream = token.slice('# branch.upstream '.length).trim() || null;
  } else if (token.startsWith('# branch.ab ')) {
    const match = token.slice('# branch.ab '.length).match(/^\+(\d+)\s+-(\d+)/);
    if (match) {
      branchInfo.ahead = Number.parseInt(match[1], 10);
      branchInfo.behind = Number.parseInt(match[2], 10);
    }
  } else if (token.startsWith('# stash ')) {
    branchInfo.stashCount = Number.parseInt(token.slice('# stash '.length), 10) || 0;
  }
}

/**
 * 创建 `git status --porcelain=v2 --branch --show-stash -z` 的增量解析器，边读 stdout 边解析 NUL 分隔字节流。
 * 严格按重命名条目 `2` 为 `newPath` 在前、`origPath` 在后消费双 token（两者可能分属不同数据块），
 * 并将 `MM` 同时归入 `staged` 与 `unstaged`。变更条目超过 `maxEntries` 后只保留前 `maxEntries` 条，
 * `push` 返回 true，调用方据此提前结束 git 进程。
 *
 * @param {{ maxEntries?: number, worktreePath?: string | null }} [options] 条目上限与 fileUri 生成根路径
 * @returns {{
 *   push: (chunk: Buffer) => boolean,
 *   finish: () => { branchInfo: { headOid: string | null, branch: string | null, upstream: string | null, ahead: number, behind: number, isUnborn: boolean, isDetached: boolean, stashCount: number }, changes: { conflicted: Array<{ path: string, origPath: null, status: string, fileUri: string | null }>, staged: Array<{ path: string, origPath: string | null, status: string, fileUri: string | null }>, unstaged: Array<{ path: string, origPath: null, status: string, untracked: boolean, fileUri: string | null }>, truncated: boolean } }
 * }} 解析器：`push` 喂入一块 stdout 并返回是否已超出上限，`finish` 在输出结束后返回分支信息与变更列表
 */
export function createStatusParser(options = {}) {
  const {
    maxEntries = MAX_STATUS_ENTRIES,
    worktreePath = null,
  } = options;

  const branchInfo = {
    headOid: null,
    branch: null,
    upstream: null,
    ahead: 0,
    behind: 0,
    isUnborn: false,
    isDetached: false,
    stashCount: 0,
  };
  const toChangeFileUri = createChangeFileUriBuilder(worktreePath);
  const conflicted = [];
  const staged = [];
  const unstaged = [];
  let entryCount = 0;
  let truncated = false;
  let remainder = Buffer.alloc(0);
  let pendingRename = null;

  const appendItem = (target, item) => {
    entryCount += 1;
    if (entryCount <= maxEntries) {
      target.push(item);
    } else {
      truncated = true;
    }
  };

  const completeRename = ({ parsed }, origPath) => {
    if (!parsed || parsed.fields[1].length < 2) {
      return;
    }
    const [indexStatus, worktreeStatus] = parsed.fields[1];
    const newPath = parsed.tail;
    const fileUri = toChangeFileUri(newPath);
    if (indexStatus !== '.') {
      appendItem(staged, { path: newPath, origPath, status: indexStatus, fileUri });
    }
    if (worktreeStatus !== '.') {
      appendItem(unstaged, { path: newPath, origPath: null, status: worktreeStatus, untracked: false, fileUri });
    }
  };

  const consumeToken = (token) => {
    if (pendingRename) {
      const rename = pendingRename;
      pendingRename = null;
      completeRename(rename, token);
      return;
    }
    if (!token) {
      return;
    }
    if (token.startsWith('# ')) {
      applyBranchHeader(branchInfo, token);
      return;
    }
    if (token.startsWith('1 ')) {
      const parsed = splitAfterSpaces(token, 8);
      if (!parsed || parsed.fields[1].length < 2) {
        return;
      }
      const [indexStatus, worktreeStatus] = parsed.fields[1];
      const filePath = parsed.tail;
      const fileUri = toChangeFileUri(filePath);
      if (indexStatus !== '.') {
        appendItem(staged, { path: filePath, origPath: null, status: indexStatus, fileUri });
      }
      if (worktreeStatus !== '.') {
        appendItem(unstaged, { path: filePath, origPath: null, status: worktreeStatus, untracked: false, fileUri });
      }
      return;
    }
    if (token.startsWith('2 ')) {
      // 下一个 token 固定是 origPath，即使本条格式异常也要把它消费掉
      pendingRename = { parsed: splitAfterSpaces(token, 9) };
      return;
    }
    if (token.startsWith('u ')) {
      const parsed = splitAfterSpaces(token, 10);
      if (!parsed) {
        return;
      }
      appendItem(conflicted, {
        path: parsed.tail,
        origPath: null,
        status: parsed.fields[1],
        fileUri: toChangeFileUri(parsed.tail),
      });
      return;
    }
    if (token.startsWith('? ')) {
      const filePath = token.slice(2);
      appendItem(unstaged, {
        path: filePath,
        origPath: null,
        status: 'U',
        untracked: true,
        fileUri: toChangeFileUri(filePath),
      });
    }
  };

  return {
    push(chunk) {
      if (truncated) {
        return true;
      }
      const data = remainder.length > 0 ? Buffer.concat([remainder, chunk]) : chunk;
      // NUL 字节不会出现在 UTF-8 多字节序列内部，按最后一个 NUL 切分即可保证 token 完整
      const lastNul = data.lastIndexOf(0x00);
      if (lastNul === -1) {
        remainder = Buffer.from(data);
        return false;
      }
      for (const token of splitNullTokens(data.subarray(0, lastNul + 1))) {
        consumeToken(token);
        if (truncated) {
          return true;
        }
      }
      remainder = Buffer.from(data.subarray(lastNul + 1));
      return false;
    },
    finish() {
      if (!truncated) {
        if (remainder.length > 0) {
          consumeToken(remainder.toString('utf8'));
          remainder = Buffer.alloc(0);
        }
        if (pendingRename) {
          completeRename(pendingRename, null);
          pendingRename = null;
        }
      }
      return {
        branchInfo,
        changes: { conflicted, staged, unstaged, truncated },
      };
    },
  };
}

function parseSingleDecorateRef(rawToken) {
  const part = rawToken.trim();
  if (!part) {
    return null;
  }
  if (part === 'HEAD') {
    return { type: 'head', name: 'HEAD', fullRef: 'HEAD' };
  }
  if (part.startsWith('HEAD -> ')) {
    const fullRef = part.slice('HEAD -> '.length).trim();
    const name = fullRef.startsWith('refs/heads/') ? fullRef.slice('refs/heads/'.length) : fullRef;
    return { type: 'head', name, fullRef };
  }
  if (part.startsWith('tag: ')) {
    const fullRef = part.slice('tag: '.length).trim();
    const name = fullRef.startsWith('refs/tags/') ? fullRef.slice('refs/tags/'.length) : fullRef;
    return { type: 'tag', name, fullRef };
  }
  if (part.startsWith('refs/heads/')) {
    return { type: 'branch', name: part.slice('refs/heads/'.length), fullRef: part };
  }
  if (part.startsWith('refs/remotes/')) {
    return { type: 'remote', name: part.slice('refs/remotes/'.length), fullRef: part };
  }
  if (part.startsWith('refs/tags/')) {
    return { type: 'tag', name: part.slice('refs/tags/'.length), fullRef: part };
  }
  return { type: 'other', name: part, fullRef: part };
}

function parseDecorateRefs(decorateRaw) {
  if (!decorateRaw || !decorateRaw.trim()) {
    return [];
  }
  const refs = [];
  for (const part of decorateRaw.split(', ')) {
    const parsed = parseSingleDecorateRef(part);
    if (parsed) {
      refs.push(parsed);
    }
  }
  refs.sort((a, b) => (REF_TYPE_PRIORITY[a.type] ?? 4) - (REF_TYPE_PRIORITY[b.type] ?? 4));
  return refs;
}

/**
 * 解析 `git log ... --format=%H%x1f%P%x1f%D%x1f%an%x1f%ae%x1f%at%x1f%s -z` 的原始 NUL 分隔字节流。
 *
 * @param {Buffer | Uint8Array | string} buffer Git log 原始 stdout 输出
 * @returns {Array<{ sha: string, shortSha: string, parents: string[], refs: Array<{ type: string, name: string, fullRef: string }>, authorName: string, authorEmail: string, timestamp: number, subject: string }>} 解析后的提交记录数组
 */
export function parseLogRecordsZ(buffer) {
  const tokens = splitNullTokens(buffer);
  const commits = [];

  for (const token of tokens) {
    if (!token) {
      continue;
    }
    const fields = token.split('\x1f');
    if (fields.length < 7) {
      continue;
    }
    const sha = fields[0].trim();
    if (!sha) {
      continue;
    }
    const parentsRaw = fields[1];
    const decorateRaw = fields[2];
    const authorName = fields[3];
    const authorEmail = fields[4];
    const timestamp = Number.parseInt(fields[5], 10) || 0;
    const subject = fields.length > 7 ? fields.slice(6).join('\x1f') : fields[6];

    commits.push({
      sha,
      shortSha: sha.slice(0, 7),
      parents: parentsRaw ? parentsRaw.split(' ').filter(Boolean) : [],
      refs: parseDecorateRefs(decorateRaw),
      authorName,
      authorEmail,
      timestamp,
      subject,
    });
  }

  return commits;
}

/**
 * 解析 `git show -s --format=%B` 原始提交说明，拆分标题、正文与末尾 `Co-authored-by` 列表。
 *
 * @param {Buffer | Uint8Array | string} bufferOrText 原始提交消息输出
 * @returns {{ subject: string, body: string, coAuthors: Array<{ name: string, email: string }> }} 提交主题、正文及共同作者
 */
export function parseCommitMessageB(bufferOrText) {
  const rawText = Buffer.isBuffer(bufferOrText)
    ? bufferOrText.toString('utf8')
    : bufferOrText instanceof Uint8Array
      ? Buffer.from(bufferOrText.buffer, bufferOrText.byteOffset, bufferOrText.byteLength).toString('utf8')
      : String(bufferOrText ?? '');

  const lines = rawText.replaceAll('\r\n', '\n').replaceAll('\r', '\n').split('\n');
  while (lines.length > 0 && lines[lines.length - 1].trim() === '') {
    lines.pop();
  }
  if (lines.length === 0) {
    return { subject: '', body: '', coAuthors: [] };
  }

  const subject = lines[0];
  const restLines = lines.slice(1);
  const coAuthorsReversed = [];
  const keptLinesReversed = [];
  let inTrailingSection = true;

  for (let i = restLines.length - 1; i >= 0; i -= 1) {
    const line = restLines[i];
    if (inTrailingSection) {
      const coAuthorMatch = line.match(CO_AUTHOR_PATTERN);
      if (coAuthorMatch) {
        coAuthorsReversed.push({
          name: coAuthorMatch[1].trim(),
          email: coAuthorMatch[2].trim(),
        });
        continue;
      }
      if (line.trim() === '' || TRAILER_PATTERN.test(line)) {
        keptLinesReversed.push(line);
        continue;
      }
      inTrailingSection = false;
    }
    keptLinesReversed.push(line);
  }

  const bodyLines = keptLinesReversed.reverse();
  while (bodyLines.length > 0 && bodyLines[0].trim() === '') {
    bodyLines.shift();
  }
  while (bodyLines.length > 0 && bodyLines[bodyLines.length - 1].trim() === '') {
    bodyLines.pop();
  }

  return {
    subject,
    body: bodyLines.join('\n'),
    coAuthors: coAuthorsReversed.reverse(),
  };
}

/**
 * 解析 `git show --name-status -M -m --first-parent --format= -z` 的原始 NUL 分隔输出。
 * 与 `status -z` 不同，此处的 `R*`/`C*` 重命名复制项为 `origPath` 在前、`newPath` 在后。
 *
 * @param {Buffer | Uint8Array | string} buffer Git show name-status 原始输出
 * @returns {Array<{ status: string, path: string, origPath: string | null }>} 变更文件数组
 */
export function parseCommitNameStatusZ(buffer) {
  const tokens = splitNullTokens(buffer);
  const files = [];

  for (let i = 0; i < tokens.length; ) {
    const statusToken = tokens[i];
    if (!statusToken) {
      i += 1;
      continue;
    }
    const statusCode = statusToken[0];
    if (statusCode === 'R' || statusCode === 'C') {
      const origPath = tokens[i + 1] ?? null;
      const newPath = tokens[i + 2] ?? '';
      i += 3;
      if (newPath) {
        files.push({ status: statusCode, path: newPath, origPath });
      }
      continue;
    }

    const filePath = tokens[i + 1] ?? '';
    i += 2;
    if (filePath) {
      files.push({ status: statusCode, path: filePath, origPath: null });
    }
  }

  return files;
}

/**
 * 汇总 `git show --numstat -M -m --first-parent --format= -z` 的原始输出为改动文件数与增删行数。
 * 用 numstat 而非 shortstat：shortstat 的文案会随 Git 界面语言翻译，numstat 是固定的制表符格式。
 *
 * @param {Buffer | Uint8Array | string} buffer Git show numstat 原始输出
 * @returns {{ files: number, insertions: number, deletions: number }} 改动统计；二进制文件只计入文件数
 */
export function parseCommitNumstatZ(buffer) {
  const tokens = splitNullTokens(buffer);
  const stats = { files: 0, insertions: 0, deletions: 0 };

  for (let i = 0; i < tokens.length; i += 1) {
    const match = /^(\d+|-)\t(\d+|-)\t(.*)$/s.exec(tokens[i]);
    if (!match) {
      continue;
    }
    stats.files += 1;
    if (match[1] !== '-') stats.insertions += Number(match[1]);
    if (match[2] !== '-') stats.deletions += Number(match[2]);
    // 重命名与复制项的路径字段为空，源路径与新路径各占随后一个 token
    if (match[3] === '') {
      i += 2;
    }
  }

  return stats;
}

/**
 * 查询指定 Worktree 的当前工作区变更列表与分支上下游状态。
 * 边读 stdout 边解析，变更条目超过 `maxEntries`（默认 5000）时立即结束 git 进程，只返回前 `maxEntries` 条。
 *
 * @param {string} worktreePath Worktree 根目录路径
 * @param {{ maxEntries?: number, timeoutMs?: number, runGitRead?: typeof runGitRead, rustEngine?: { queryStatus?: Function } | null }} [options] 查询选项
 * @returns {Promise<{ branchInfo: object, changes: object }>} 分支元数据与 Working Tree Changes
 */
export async function queryWorktreeStatus(worktreePath, options = {}) {
  if (!options.runGitRead && options.rustEngine && typeof options.rustEngine.queryStatus === 'function') {
    const fast = await options.rustEngine.queryStatus(worktreePath, {
      maxEntries: options.maxEntries,
      timeoutMs: options.timeoutMs,
    });
    if (fast) {
      return fast;
    }
  }
  const runReadFn = options.runGitRead ?? runGitRead;
  const parser = createStatusParser({ maxEntries: options.maxEntries, worktreePath });
  const args = buildGitArgs('status', {
    flags: ['--porcelain=v2', '--branch', '--show-stash', '-z'],
  });
  await runReadFn(args, {
    cwd: worktreePath,
    timeoutMs: options.timeoutMs,
    onStdout: (chunk) => parser.push(chunk),
  });
  return parser.finish();
}

/**
 * 把 `git status --branch` 解析出的 HEAD 与上游信息合并进仓库描述，得到面板使用的 `activeRepo`。
 *
 * @param {object} repo 仓库描述（id、名称、路径、remotes 等）
 * @param {{ headOid: string | null, branch: string | null, upstream: string | null, ahead: number, behind: number, isUnborn: boolean, isDetached: boolean }} headInfo HEAD 信息
 * @returns {object} 合并后的新 `activeRepo` 对象，不修改入参
 */
export function withHeadInfo(repo, headInfo) {
  return {
    ...repo,
    isUnborn: headInfo.isUnborn,
    isDetached: headInfo.isDetached,
    headOid: headInfo.headOid,
    branch: headInfo.branch,
    upstream: headInfo.upstream,
    ahead: headInfo.ahead,
    behind: headInfo.behind,
  };
}

function normalizeGraphOptions(options = {}) {
  const scope = options.scope ?? 'auto';
  if (scope !== 'auto' && scope !== 'all') {
    throw new AppError(ERROR_CODES.INVALID_REQUEST, `Invalid graph scope: ${scope}`);
  }
  const rawLimit = options.limit ?? DEFAULT_GRAPH_LIMIT;
  if (typeof rawLimit !== 'number' || !Number.isFinite(rawLimit) || rawLimit < 1) {
    throw new AppError(ERROR_CODES.INVALID_REQUEST, `Invalid graph limit: ${rawLimit}`);
  }
  const limit = Math.min(Math.trunc(rawLimit), MAX_GRAPH_LIMIT);
  return { scope, limit };
}

/**
 * 查询 Repository 的 Commit Graph 分页列表（多拉 1 条判断 hasMore，limit >= 2000 标记 reachedSoftLimit）。
 * 对 0 提交 unborn 仓库安全返回空列表而不报错。
 *
 * @param {string} repoPath Repository 或 Worktree 目录路径
 * @param {{ scope?: 'auto' | 'all', limit?: number, isUnborn?: boolean, upstream?: string | null, timeoutMs?: number, runGitRead?: typeof runGitRead, rustEngine?: { queryCommitGraph?: Function } | null }} [options] 图谱查询参数
 * @returns {Promise<{ scope: 'auto' | 'all', limit: number, hasMore: boolean, reachedSoftLimit: boolean, commits: Array<object> }>} Commit Graph 分页结果
 */
export async function queryCommitGraph(repoPath, options = {}) {
  const { scope, limit } = normalizeGraphOptions(options);
  const isUnborn = Boolean(options.isUnborn);
  const upstream = options.upstream ?? null;
  const runReadFn = options.runGitRead ?? runGitRead;

  if (scope === 'auto' && isUnborn) {
    return {
      scope,
      limit,
      hasMore: false,
      reachedSoftLimit: false,
      commits: [],
    };
  }

  if (!options.runGitRead && options.rustEngine && typeof options.rustEngine.queryCommitGraph === 'function') {
    const fast = await options.rustEngine.queryCommitGraph(repoPath, {
      scope,
      limit,
      isUnborn,
      upstream,
      timeoutMs: options.timeoutMs,
    });
    if (fast) {
      return fast;
    }
  }

  const baseFlags = [
    '--topo-order',
    '--decorate=full',
    '-z',
    '-n',
    String(limit + 1),
    `--format=${LOG_FORMAT}`,
  ];

  let result;
  if (scope === 'all') {
    const args = buildGitArgs('log', {
      flags: ['--exclude=refs/stash', '--all', ...baseFlags],
    });
    result = await runReadFn(args, {
      cwd: repoPath,
      allowNonZero: isUnborn,
      timeoutMs: options.timeoutMs,
    });
    if (result.exitCode !== 0) {
      return {
        scope,
        limit,
        hasMore: false,
        reachedSoftLimit: false,
        commits: [],
      };
    }
  } else {
    const refs = upstream ? ['HEAD', upstream] : ['HEAD'];
    const args = buildGitArgs('log', { flags: baseFlags, refs });
    try {
      result = await runReadFn(args, {
        cwd: repoPath,
        timeoutMs: options.timeoutMs,
      });
    } catch (error) {
      // 当远端跟踪分支配置存在但本地尚无对应跟踪引用时，退回仅查询 HEAD 避免整个快照失败
      const isMissingUpstreamRef =
        upstream &&
        error instanceof AppError &&
        error.code === ERROR_CODES.GIT_ERROR &&
        /unknown revision|bad revision|ambiguous argument/i.test(error.detail);
      if (!isMissingUpstreamRef) {
        throw error;
      }
      const fallbackArgs = buildGitArgs('log', { flags: baseFlags, refs: ['HEAD'] });
      result = await runReadFn(fallbackArgs, {
        cwd: repoPath,
        timeoutMs: options.timeoutMs,
      });
    }
  }

  const rawCommits = parseLogRecordsZ(result.stdout);
  const hasMore = rawCommits.length > limit;
  const commits = hasMore ? rawCommits.slice(0, limit) : rawCommits;

  return {
    scope,
    limit,
    hasMore,
    reachedSoftLimit: limit >= MAX_GRAPH_LIMIT,
    commits,
  };
}

/**
 * 查询单个提交的详情正文、`Co-authored-by` 列表与改动文件清单，并校验文件是否仍存在于当前 Worktree。
 * 增删行数由 `queryCommitStats` 单独查询：numstat 比 name-status 慢数倍，放在一起会拖慢文件列表。
 *
 * @param {string} repoPath Repository 或 Worktree 目录路径
 * @param {string} sha 提交 SHA（7-64 位十六进制）
 * @param {{ parentSha?: string | null, worktreePath?: string | null, isBare?: boolean, timeoutMs?: number, runGitRead?: typeof runGitRead }} [options]
 *   查询选项；`parentSha` 指定比较基时文件清单为两者之间的改动（图表「传入/传出的更改」行用合并基），缺省为相对第一父提交
 * @returns {Promise<{ sha: string, subject: string, body: string, coAuthors: Array<{ name: string, email: string }>, files: Array<{ status: string, path: string, origPath: string | null, existsInWorktree: boolean, fileUri: string | null }> }>} 提交详情对象
 */
export async function queryCommitDetail(repoPath, sha, options = {}) {
  const parentSha = options.parentSha ?? null;
  if (typeof sha !== 'string' || !SHA_PATTERN.test(sha) || (parentSha !== null && !SHA_PATTERN.test(parentSha))) {
    throw new AppError(ERROR_CODES.INVALID_REQUEST, 'Invalid commit SHA.');
  }

  const runReadFn = options.runGitRead ?? runGitRead;
  const effectiveWorktreePath = options.isBare ? null : (options.worktreePath ?? repoPath);

  const messageArgs = buildGitArgs('show', {
    flags: ['-s', '--format=%B'],
    refs: [sha],
  });
  const nameStatusArgs = parentSha
    ? buildGitArgs('diff', { flags: ['--name-status', '-M', '-z'], refs: [parentSha, sha] })
    : buildGitArgs('show', {
      flags: ['--name-status', '-M', '-m', '--first-parent', '--format=', '-z'],
      refs: [sha],
    });

  const [messageResult, filesResult] = await Promise.all([
    runReadFn(messageArgs, { cwd: repoPath, timeoutMs: options.timeoutMs }),
    runReadFn(nameStatusArgs, { cwd: repoPath, timeoutMs: options.timeoutMs }),
  ]);

  const { subject, body, coAuthors } = parseCommitMessageB(messageResult.stdout);
  const rawFiles = parseCommitNameStatusZ(filesResult.stdout);

  const resolvePath = effectiveWorktreePath ? createWorktreePathResolver(effectiveWorktreePath) : null;
  const files = rawFiles.map((entry) => {
    if (!resolvePath) {
      return {
        ...entry,
        existsInWorktree: false,
        fileUri: null,
      };
    }
    try {
      const resolved = resolvePath(entry.path);
      return {
        ...entry,
        existsInWorktree: resolved.exists,
        fileUri: resolved.exists ? resolved.fileUri : null,
      };
    } catch {
      return {
        ...entry,
        existsInWorktree: false,
        fileUri: null,
      };
    }
  });

  return {
    sha,
    subject,
    body,
    coAuthors,
    files,
  };
}

/**
 * 查询单个提交相对第一父提交的改动文件数与增删行数。
 *
 * @param {string} repoPath Repository 或 Worktree 目录路径
 * @param {string} sha 提交 SHA（7-64 位十六进制）
 * @param {{ timeoutMs?: number, runGitRead?: typeof runGitRead }} [options] 查询选项
 * @returns {Promise<{ files: number, insertions: number, deletions: number }>} 改动统计；超大提交可能因超时抛出 `GIT_TIMEOUT`
 */
export async function queryCommitStats(repoPath, sha, options = {}) {
  if (typeof sha !== 'string' || !SHA_PATTERN.test(sha)) {
    throw new AppError(ERROR_CODES.INVALID_REQUEST, 'Invalid commit SHA.');
  }

  const runReadFn = options.runGitRead ?? runGitRead;
  const args = buildGitArgs('show', {
    flags: ['--numstat', '-M', '-m', '--first-parent', '--format=', '-z'],
    refs: [sha],
  });
  const result = await runReadFn(args, { cwd: repoPath, timeoutMs: options.timeoutMs });
  return parseCommitNumstatZ(result.stdout);
}

/**
 * 查询 Repository 已配置的远端名称列表。
 *
 * @param {string} repoPath Repository 或 Worktree 目录路径
 * @param {{ timeoutMs?: number, runGitRead?: typeof runGitRead }} [options] 查询选项
 * @returns {Promise<string[]>} 远端名称数组
 */
export async function queryRemotes(repoPath, options = {}) {
  const runReadFn = options.runGitRead ?? runGitRead;
  const result = await runReadFn(['remote'], {
    cwd: repoPath,
    timeoutMs: options.timeoutMs,
  });
  return result.stdoutText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

/**
 * 查询当前分支与上游的合并基，供图表定位「传入的更改」「传出的更改」行。
 *
 * @param {string} repoPath Worktree 目录路径
 * @param {string} upstream 上游引用短名（如 `origin/main`）
 * @param {{ timeoutMs?: number, runGitRead?: typeof runGitRead }} [options] 查询选项
 * @returns {Promise<string | null>} 合并基完整 SHA；两者没有共同祖先时为 null
 */
export async function queryMergeBase(repoPath, upstream, options = {}) {
  const runReadFn = options.runGitRead ?? runGitRead;
  const result = await runReadFn(buildGitArgs('merge-base', { refs: ['HEAD', upstream] }), {
    cwd: repoPath,
    allowNonZero: true,
    timeoutMs: options.timeoutMs,
  });
  return result.exitCode === 0 ? result.stdoutText.trim() || null : null;
}

// 存储库行只显示仓库名与分支；同步状态只在当前仓库那一行显示，取自 activeRepo（非当前仓库不监听，状态会过时）
const toRepositorySummary = (repo) => ({
  id: repo.id,
  name: repo.name,
  worktreePath: repo.worktreePath,
  isBare: repo.isBare,
  isDetached: repo.isDetached,
  headOid: repo.headOid,
  branch: repo.branch,
});

async function queryBareHeadMetadata(repoDir, runReadFn, timeoutMs) {
  const [symResult, revResult] = await Promise.all([
    runReadFn(['symbolic-ref', '--short', '-q', 'HEAD'], {
      cwd: repoDir,
      allowNonZero: true,
      timeoutMs,
    }),
    runReadFn(['rev-parse', '--verify', '-q', 'HEAD'], {
      cwd: repoDir,
      allowNonZero: true,
      timeoutMs,
    }),
  ]);

  const branch = symResult.exitCode === 0 ? symResult.stdoutText.trim() || null : null;
  const headOid = revResult.exitCode === 0 ? revResult.stdoutText.trim() || null : null;
  const isUnborn = !headOid;
  const isDetached = !isUnborn && !branch;

  return {
    headOid,
    branch,
    upstream: null,
    ahead: 0,
    behind: 0,
    isUnborn,
    isDetached,
  };
}

const COMMON_BASE_BRANCHES = Object.freeze(['main', 'master', 'develop', 'trunk']);

function isZeroOid(oid) {
  return !oid || /^0+$/.test(oid);
}

async function readOptionalFileFirstLine(filePath) {
  try {
    const content = await fs.readFile(filePath, 'utf8');
    const firstLine = content.split(/\r?\n/).find((line) => line.trim().length > 0);
    return firstLine ? firstLine.trim() : null;
  } catch {
    return null;
  }
}

async function pathExists(filePath) {
  try {
    await fs.stat(filePath);
    return true;
  } catch {
    return false;
  }
}

function getWorktreeBasename(wtPath) {
  const normalized = String(wtPath ?? '').replaceAll('\\', '/').replace(/\/+$/, '');
  return path.posix.basename(normalized) || String(wtPath ?? '');
}

function lookupLastFetchedAt(lastFetchedAtByRepo, gitCommonDir, repoId) {
  if (!lastFetchedAtByRepo) {
    return null;
  }
  const commonKey = gitCommonDir ? toPathKey(gitCommonDir) : null;
  if (lastFetchedAtByRepo instanceof Map) {
    const value =
      (gitCommonDir ? lastFetchedAtByRepo.get(gitCommonDir) : undefined) ??
      (commonKey ? lastFetchedAtByRepo.get(commonKey) : undefined) ??
      (repoId ? lastFetchedAtByRepo.get(repoId) : undefined);
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
  }
  if (typeof lastFetchedAtByRepo === 'object') {
    const ownGet = (key) => (key && Object.hasOwn(lastFetchedAtByRepo, key) ? lastFetchedAtByRepo[key] : undefined);
    const value = ownGet(gitCommonDir) ?? ownGet(commonKey) ?? ownGet(repoId);
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
  }
  return null;
}

/**
 * 探测指定 Worktree 自身的 `gitDir` 下是否存在未完成的 Git 操作（merge / cherry-pick / rebase）。
 * 严禁传入 `gitCommonDir` 代替 linked worktree 的专属 `gitDir`（见 `.git/worktrees/<name>`）。
 *
 * @param {string | null | undefined} gitDir 目标 Worktree 专属 gitDir 路径
 * @returns {Promise<{ type: 'merge' | 'cherry-pick' | 'rebase', targetSha?: string | null } | null>} 进行中的操作信息，无则 null
 */
export async function detectInProgressOp(gitDir) {
  if (typeof gitDir !== 'string' || gitDir.length === 0) {
    return null;
  }
  const mergeHeadPath = path.join(gitDir, 'MERGE_HEAD');
  if (await pathExists(mergeHeadPath)) {
    return {
      type: 'merge',
      targetSha: await readOptionalFileFirstLine(mergeHeadPath),
    };
  }
  const cherryPickHeadPath = path.join(gitDir, 'CHERRY_PICK_HEAD');
  if (await pathExists(cherryPickHeadPath)) {
    return {
      type: 'cherry-pick',
      targetSha: await readOptionalFileFirstLine(cherryPickHeadPath),
    };
  }
  const rebaseMergePath = path.join(gitDir, 'rebase-merge');
  if (await pathExists(rebaseMergePath)) {
    return {
      type: 'rebase',
      targetSha: await readOptionalFileFirstLine(path.join(rebaseMergePath, 'stopped-sha')),
    };
  }
  const rebaseApplyPath = path.join(gitDir, 'rebase-apply');
  if (await pathExists(rebaseApplyPath)) {
    return {
      type: 'rebase',
      targetSha: null,
    };
  }
  return null;
}

/**
 * 检查当前仓库 Stash 栈中是否保留有更新引擎生成的 Auto-Stash 条目。
 *
 * @param {string} worktreePath Worktree 根目录路径
 * @param {{ timeoutMs?: number, runGitRead?: typeof runGitRead, gitCommonDir?: string | null, stashCount?: number | null }} [options] 查询选项
 * @returns {Promise<boolean>} 是否存在 `AUTO_STASH_MESSAGE` 条目
 */
export async function hasAutoStashEntry(worktreePath, options = {}) {
  if (options.stashCount === 0) {
    return false;
  }
  if (!options.runGitRead && typeof options.gitCommonDir === 'string' && options.gitCommonDir.length > 0) {
    try {
      const stashLog = await fs.readFile(path.join(options.gitCommonDir, 'logs', 'refs', 'stash'), 'utf8');
      return stashLog.includes(AUTO_STASH_MESSAGE);
    } catch (error) {
      if (error?.code === 'ENOENT') {
        return false;
      }
    }
  }
  const runReadFn = options.runGitRead ?? runGitRead;
  const result = await runReadFn(['stash', 'list', '--format=%gs'], {
    cwd: worktreePath,
    allowNonZero: true,
    timeoutMs: options.timeoutMs,
  });
  if (result.exitCode !== 0) {
    return false;
  }
  return result.stdoutText
    .split(/\r?\n/)
    .some((line) => line.includes(AUTO_STASH_MESSAGE));
}

/**
 * 零子进程解析仓库 `.git/config` 中的 `[core] fsmonitor` 与 `untrackedCache` 配置状态。
 *
 * @param {string | null | undefined} gitCommonDir 仓库共享 `gitCommonDir` 路径
 * @returns {Promise<{ fsmonitorEnabled: boolean, untrackedCacheEnabled: boolean }>} 配置状态
 */
export async function detectGitFsmonitorConfig(gitCommonDir) {
  if (typeof gitCommonDir !== 'string' || gitCommonDir.length === 0) {
    return { fsmonitorEnabled: false, untrackedCacheEnabled: false };
  }
  let content = '';
  try {
    content = await fs.readFile(path.join(gitCommonDir, 'config'), 'utf8');
  } catch {
    return { fsmonitorEnabled: false, untrackedCacheEnabled: false };
  }

  let inCore = false;
  let fsmonitorEnabled = false;
  let untrackedCacheEnabled = false;
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) {
      continue;
    }
    if (line.startsWith('[') && line.endsWith(']')) {
      inCore = line.slice(1, -1).trim().toLowerCase() === 'core';
      continue;
    }
    if (!inCore) {
      continue;
    }
    const eqIndex = line.indexOf('=');
    if (eqIndex === -1) {
      continue;
    }
    const key = line.slice(0, eqIndex).trim().toLowerCase();
    const value = line.slice(eqIndex + 1).trim();
    const normalizedVal = value.toLowerCase();
    if (key === 'fsmonitor') {
      fsmonitorEnabled = normalizedVal !== '' && normalizedVal !== 'false' && normalizedVal !== '0' && normalizedVal !== 'no' && normalizedVal !== 'off';
    } else if (key === 'untrackedcache') {
      untrackedCacheEnabled = normalizedVal === 'true' || normalizedVal === '1' || normalizedVal === 'yes' || normalizedVal === 'on';
    }
  }
  return { fsmonitorEnabled, untrackedCacheEnabled };
}

/**
 * 按已知远端列表长度降序精确剥离 `<remote>/` 前缀，正确处理含斜杠的分支名与非 `origin` 远端。
 *
 * @param {string} fullRemoteName 不含 `refs/remotes/` 的远端分支全名（如 `origin/feature/v1-auth`）
 * @param {string[]} [remotes=[]] 已知远端名称数组
 * @returns {{ remote: string, shortName: string }} 远端名与剥离前缀后的短分支名
 */
export function parseRemoteBranchName(fullRemoteName, remotes = []) {
  const raw = typeof fullRemoteName === 'string' ? fullRemoteName : '';
  const sortedRemotes = Array.isArray(remotes)
    ? [...remotes]
      .filter((item) => typeof item === 'string' && item.length > 0)
      .sort((a, b) => b.length - a.length)
    : [];

  for (const remote of sortedRemotes) {
    const prefix = `${remote}/`;
    if (raw.startsWith(prefix)) {
      return {
        remote,
        shortName: raw.slice(prefix.length),
      };
    }
  }

  const slashIndex = raw.indexOf('/');
  if (slashIndex > 0) {
    return {
      remote: raw.slice(0, slashIndex),
      shortName: raw.slice(slashIndex + 1),
    };
  }
  return { remote: '', shortName: raw };
}

/**
 * 纯函数：从单次 `for-each-ref --format=%(refname)%1f%(symref)%1f%(objectname)` 输出同时计算分支计数与 6 步基准分支。
 *
 * @param {string} stdoutText `git for-each-ref` 输出文本
 * @param {Array<{ branch?: string | null, isDetached?: boolean, isMain?: boolean, isBare?: boolean }>} [worktrees=[]] Worktree 列表
 * @param {string[]} [remotes=[]] 远端名称列表
 * @returns {{ branchCounts: { local: number, remote: number }, baseBranch: string | null, baseRef: string | null, baseOid: string | null }} 解析结果
 */
export function resolveRefsAndBaseBranchFromOutput(stdoutText, worktrees = [], remotes = []) {
  const localRefs = new Set();
  const remoteRefs = new Set();
  const symRefs = new Map();
  const oidsByRef = new Map();
  let localCount = 0;
  let remoteCount = 0;

  for (const line of String(stdoutText ?? '').split(/\r?\n/)) {
    if (!line) {
      continue;
    }
    const parts = line.split('\x1f');
    const refName = parts[0] ?? '';
    const symTarget = (parts[1] ?? '').trim();
    const oid = (parts[2] ?? '').trim();
    if (refName.startsWith('refs/heads/')) {
      localRefs.add(refName);
      localCount += 1;
    } else if (refName.startsWith('refs/remotes/')) {
      remoteRefs.add(refName);
      if (!refName.endsWith('/HEAD')) {
        remoteCount += 1;
      }
    }
    if (symTarget) {
      symRefs.set(refName, symTarget);
    }
    if (oid && !isZeroOid(oid)) {
      oidsByRef.set(refName, oid);
    }
  }

  const branchCounts = { local: localCount, remote: remoteCount };
  const orderedRemotes = [
    ...(remotes.includes('origin') ? ['origin'] : []),
    ...remotes.filter((item) => item !== 'origin'),
  ];

  const resolveBaseRef = (branchName, preferredRemote = null) => {
    if (!branchName) {
      return null;
    }
    const localRef = `refs/heads/${branchName}`;
    if (localRefs.has(localRef)) {
      return localRef;
    }
    if (preferredRemote) {
      const preferredRef = `refs/remotes/${preferredRemote}/${branchName}`;
      if (remoteRefs.has(preferredRef)) {
        return preferredRef;
      }
    }
    for (const remote of orderedRemotes) {
      const candidate = `refs/remotes/${remote}/${branchName}`;
      if (remoteRefs.has(candidate)) {
        return candidate;
      }
    }
    return null;
  };

  const makeResult = (baseBranch, baseRef) => ({
    branchCounts,
    baseBranch,
    baseRef,
    baseOid: baseRef ? (oidsByRef.get(baseRef) ?? null) : null,
  });

  // 步骤 1 & 2：origin/HEAD 优先，其次首个包含有效符号引用的远端 HEAD
  for (const remote of orderedRemotes) {
    const symTarget = symRefs.get(`refs/remotes/${remote}/HEAD`);
    const prefix = `refs/remotes/${remote}/`;
    if (symTarget && symTarget.startsWith(prefix)) {
      const branchName = symTarget.slice(prefix.length);
      const baseRef = resolveBaseRef(branchName, remote);
      if (baseRef) {
        return makeResult(branchName, baseRef);
      }
    }
  }

  const mainWt = Array.isArray(worktrees)
    ? worktrees.find((wt) => wt && wt.isMain && !wt.isBare)
    : null;
  const mainBranch = mainWt && !mainWt.isDetached && typeof mainWt.branch === 'string' && mainWt.branch.length > 0
    ? mainWt.branch
    : null;

  // 步骤 3：主工作树当前分支属于常见默认名
  if (mainBranch && COMMON_BASE_BRANCHES.includes(mainBranch)) {
    const localRef = `refs/heads/${mainBranch}`;
    if (localRefs.has(localRef)) {
      return makeResult(mainBranch, localRef);
    }
  }

  // 步骤 4：本地存在的 main 或 master
  if (localRefs.has('refs/heads/main')) {
    return makeResult('main', 'refs/heads/main');
  }
  if (localRefs.has('refs/heads/master')) {
    return makeResult('master', 'refs/heads/master');
  }

  // 步骤 5：主工作树当前非游离分支（且对应本地分支已存在，避免 unborn 误命中）
  if (mainBranch) {
    const localRef = `refs/heads/${mainBranch}`;
    if (localRefs.has(localRef)) {
      return makeResult(mainBranch, localRef);
    }
  }

  // 步骤 6：均未命中（unborn 或游离主工作树且无 main/master）
  return makeResult(null, null);
}

/**
 * 单次查询同时返回分支计数（local/remote）、基准分支 `baseBranch`/`baseRef` 与其目标 commit OID。
 * 支持可选常驻 Rust 加速引擎，失败或不支持时自动回退至单条 `git for-each-ref`。
 *
 * @param {string} repoCwd Repository 或 Worktree 目录路径
 * @param {Array<{ branch?: string | null, isDetached?: boolean, isMain?: boolean, isBare?: boolean }>} [worktrees=[]] Worktree 列表
 * @param {{ remotes?: string[], timeoutMs?: number, runGitRead?: typeof runGitRead, rustEngine?: { queryBranchesAndBase?: Function } | null, preloadedRefsResult?: { exitCode: number, stdoutText: string } | null }} [options] 查询选项
 * @returns {Promise<{ branchCounts: { local: number, remote: number }, baseBranch: string | null, baseRef: string | null, baseOid: string | null }>} 汇总结果
 */
export async function inspectRefsAndBaseBranch(repoCwd, worktrees = [], options = {}) {
  const runReadFn = options.runGitRead ?? runGitRead;
  const timeoutMs = options.timeoutMs;
  const resolvedRemotes = Array.isArray(options.remotes)
    ? options.remotes
    : await queryRemotes(repoCwd, { timeoutMs, runGitRead: runReadFn }).catch(() => []);

  if (!options.runGitRead && !options.preloadedRefsResult && options.rustEngine && typeof options.rustEngine.queryBranchesAndBase === 'function') {
    const fast = await options.rustEngine.queryBranchesAndBase(repoCwd, {
      remotes: resolvedRemotes,
      worktrees,
      timeoutMs,
    });
    if (fast) {
      return fast;
    }
  }

  const refsResult = options.preloadedRefsResult ?? await runReadFn(
    ['for-each-ref', '--format=%(refname)%1f%(symref)%1f%(objectname)', 'refs/heads', 'refs/remotes'],
    {
      cwd: repoCwd,
      allowNonZero: true,
      timeoutMs,
    },
  );

  if (refsResult.exitCode !== 0) {
    return {
      branchCounts: { local: 0, remote: 0 },
      baseBranch: null,
      baseRef: null,
      baseOid: null,
    };
  }
  return resolveRefsAndBaseBranchFromOutput(refsResult.stdoutText, worktrees, resolvedRemotes);
}

/**
 * 按规格 4.4 的 6 步优先级推断仓库基准分支 `baseBranch`，并按本地优先原则确定比对基准 `baseRef`。
 * 确定 `baseBranch` 后始终优先使用本地 `refs/heads/<baseBranch>`，仅在本地不存在时回退为远端引用。
 *
 * @param {string} repoCwd Repository 或 Worktree 目录路径
 * @param {Array<{ branch?: string | null, isDetached?: boolean, isMain?: boolean, isBare?: boolean }>} [worktrees=[]] Worktree 列表
 * @param {{ remotes?: string[], timeoutMs?: number, runGitRead?: typeof runGitRead, rustEngine?: { queryBranchesAndBase?: Function } | null }} [options] 查询选项
 * @returns {Promise<{ baseBranch: string | null, baseRef: string | null }>} 基准分支短名与完整引用名
 */
export async function detectBaseBranch(repoCwd, worktrees = [], options = {}) {
  const { baseBranch, baseRef } = await inspectRefsAndBaseBranch(repoCwd, worktrees, options);
  return { baseBranch, baseRef };
}

/**
 * 严格按规格 4.4 的 8 级优先级判定单个 Worktree 的主生命周期状态与安全清理资格。
 *
 * @param {{
 *   prunable: boolean,
 *   conflictedCount: number,
 *   inProgressOp: object | null,
 *   isMain: boolean,
 *   isConversation: boolean,
 *   isLocked: boolean,
 *   dirtyCount: number,
 *   baseBranch: string | null,
 *   unmergedCommits: number | null,
 *   isMergedIntoBase: boolean | null,
 *   upstream: string | null,
 *   ahead: number,
 * }} metrics Worktree 状态指标
 * @returns {{ status: 'prunable' | 'conflicted' | 'main' | 'active_dirty' | 'unmerged' | 'unpushed' | 'safe_to_clean' | 'clean_active', canRemove: boolean }} 状态分类结果
 */
export function classifyWorktreeStatus(metrics) {
  const prunable = Boolean(metrics.prunable);
  const conflictedCount = metrics.conflictedCount ?? 0;
  const inProgressOp = metrics.inProgressOp ?? null;
  const isMain = Boolean(metrics.isMain);
  const isConversation = Boolean(metrics.isConversation);
  const isLocked = Boolean(metrics.isLocked);
  const dirtyCount = metrics.dirtyCount ?? 0;
  const baseBranch = metrics.baseBranch ?? null;
  const unmergedCommits = metrics.unmergedCommits ?? null;
  const isMergedIntoBase = metrics.isMergedIntoBase ?? null;
  const upstream = metrics.upstream ?? null;
  const ahead = metrics.ahead ?? 0;

  if (prunable) {
    return { status: 'prunable', canRemove: false };
  }
  if (conflictedCount > 0 || inProgressOp !== null) {
    return { status: 'conflicted', canRemove: false };
  }
  if (isMain) {
    return { status: 'main', canRemove: false };
  }
  if (dirtyCount > 0) {
    return { status: 'active_dirty', canRemove: false };
  }
  if (baseBranch !== null && unmergedCommits !== null && unmergedCommits > 0) {
    return { status: 'unmerged', canRemove: false };
  }
  if (upstream !== null && ahead > 0) {
    return { status: 'unpushed', canRemove: false };
  }
  if (
    !isMain &&
    !isConversation &&
    !isLocked &&
    dirtyCount === 0 &&
    baseBranch !== null &&
    isMergedIntoBase === true &&
    ahead === 0
  ) {
    return { status: 'safe_to_clean', canRemove: true };
  }
  return { status: 'clean_active', canRemove: false };
}

function countUniqueDirtyFiles(changes) {
  const paths = new Set();
  for (const item of changes.conflicted) paths.add(item.path);
  for (const item of changes.staged) paths.add(item.path);
  for (const item of changes.unstaged) paths.add(item.path);
  return paths.size;
}

async function queryLastCommitMetaBatch(repoCwd, oids, { preloadedCommitsByOid = null, customRunRead = null, rustEngine = null, timeoutMs } = {}) {
  const result = new Map();
  const missingOids = [];
  const seen = new Set();

  for (const oid of oids) {
    if (isZeroOid(oid) || seen.has(oid)) {
      continue;
    }
    seen.add(oid);
    const preloaded = preloadedCommitsByOid?.get(oid);
    if (preloaded) {
      result.set(oid, preloaded);
    } else {
      missingOids.push(oid);
    }
  }

  if (missingOids.length === 0) {
    return result;
  }

  if (!customRunRead && rustEngine && typeof rustEngine.queryLastCommits === 'function') {
    const fast = await rustEngine.queryLastCommits(repoCwd, missingOids, { timeoutMs });
    if (fast) {
      for (const [oid, meta] of fast.entries()) {
        result.set(oid, meta);
      }
      const stillMissing = missingOids.filter((oid) => !result.has(oid));
      if (stillMissing.length === 0) {
        return result;
      }
      missingOids.length = 0;
      missingOids.push(...stillMissing);
    }
  }

  const runReadFn = customRunRead ?? runGitRead;
  const showRes = await runReadFn(
    buildGitArgs('show', { flags: ['-s', '--format=%H%x1f%at%x1f%s'], refs: missingOids }),
    { cwd: repoCwd, allowNonZero: true, timeoutMs },
  );
  if (showRes.exitCode === 0 && showRes.stdoutText) {
    for (const line of showRes.stdoutText.split(/\r?\n/)) {
      if (!line) continue;
      const parts = line.split('\x1f');
      const fullOid = (parts[0] ?? '').trim();
      if (!fullOid) continue;
      const timeVal = Number.parseInt(parts[1] ?? '', 10);
      result.set(fullOid, {
        lastCommitTime: Number.isFinite(timeVal) ? timeVal : null,
        lastCommitSubject: parts.slice(2).join('\x1f') || null,
      });
    }
  }
  return result;
}

async function queryMergeMetrics(repoCwd, headOid, baseRef, runReadFn, timeoutMs, baseOid = null) {
  if (!baseRef || isZeroOid(headOid)) {
    return { unmergedCommits: null, isMergedIntoBase: null };
  }
  if (baseOid && headOid === baseOid) {
    return { unmergedCommits: 0, isMergedIntoBase: true };
  }
  const countRes = await runReadFn(
    buildGitArgs('rev-list', { flags: ['--count'], refs: [`${baseRef}..${headOid}`] }),
    { cwd: repoCwd, allowNonZero: true, timeoutMs },
  );
  if (countRes.exitCode !== 0) {
    return { unmergedCommits: null, isMergedIntoBase: null };
  }
  const unmergedCommits = Number.parseInt(countRes.stdoutText.trim(), 10) || 0;
  return {
    unmergedCommits,
    isMergedIntoBase: unmergedCommits === 0,
  };
}

/**
 * 批量汇总同仓全部 Worktree（含 `prunable`）的状态、脏改动、冲突态、上游计数与相对 `baseRef` 的待合并提交数。
 * 跳过 `prunable` 工作树的 `git status` 子进程；合并 `lastCommitMeta` 为单次批量查询；所有 Git 读操作走全局有界并发池。
 *
 * @param {string} repoCwd Repository 查询目录（通常为主工作树或当前工作树）
 * @param {Array<object>} discoveredWorktrees `discoverRepositories` 返回的 `worktrees` 列表
 * @param {{
 *   baseBranch?: string | null,
 *   baseRef?: string | null,
 *   baseOid?: string | null,
 *   conversationWorktreePath?: string | null,
 *   selectedWorktreePath?: string | null,
 *   stashPopWorktreeKeys?: Set<string> | null,
 *   preloadedByKey?: Map<string, object> | null,
 *   preloadedCommitsByOid?: Map<string, { lastCommitSubject: string | null, lastCommitTime: number | null }> | null,
 *   timeoutMs?: number,
 *   runGitRead?: typeof runGitRead,
 *   rustEngine?: object | null,
 * }} [options] 汇总选项
 * @returns {Promise<Array<object>>} WorktreeSummary 列表
 */
export async function queryWorktreesOverview(repoCwd, discoveredWorktrees = [], options = {}) {
  const {
    baseBranch = null,
    baseRef = null,
    baseOid = null,
    conversationWorktreePath = null,
    selectedWorktreePath = null,
    stashPopWorktreeKeys = null,
    preloadedCommitsByOid = null,
    timeoutMs,
    runGitRead: customRunRead,
    rustEngine = null,
  } = options;
  const preloadedByKey = options.preloadedByKey ?? null;
  const runReadFn = customRunRead ?? runGitRead;

  const conversationKey = conversationWorktreePath ? toPathKey(conversationWorktreePath) : null;
  const selectedKey = selectedWorktreePath ? toPathKey(selectedWorktreePath) : null;

  const activeOids = (discoveredWorktrees || [])
    .filter((wt) => wt && !wt.prunable && !isZeroOid(wt.headOid))
    .map((wt) => wt.headOid);
  const lastCommitMetaPromise = queryLastCommitMetaBatch(repoCwd, activeOids, {
    preloadedCommitsByOid,
    customRunRead,
    rustEngine,
    timeoutMs,
  });

  return Promise.all((discoveredWorktrees || []).map(async (wt) => {
    const wtKey = wt.pathKey ?? toPathKey(wt.path);
    const isConversation = Boolean(conversationKey && wtKey && conversationKey === wtKey);
    const isSelected = Boolean(selectedKey && wtKey && selectedKey === wtKey);
    const name = getWorktreeBasename(wt.path);

    if (wt.prunable) {
      return {
        path: wt.path,
        gitDir: wt.gitDir ?? null,
        name,
        branch: wt.isDetached ? null : (wt.branch ?? null),
        headOid: isZeroOid(wt.headOid) ? null : wt.headOid,
        isDetached: Boolean(wt.isDetached),
        isMain: Boolean(wt.isMain),
        isConversation,
        isSelected,
        isLocked: Boolean(wt.isLocked),
        prunable: true,
        lockReason: wt.lockReason ?? null,
        lastCommitSubject: null,
        lastCommitTime: null,
        dirtyCount: 0,
        conflictedCount: 0,
        inProgressOp: null,
        upstream: null,
        ahead: 0,
        behind: 0,
        unmergedCommits: null,
        isMergedIntoBase: null,
        status: 'prunable',
        canRemove: false,
      };
    }

    const preloaded = wtKey && preloadedByKey ? preloadedByKey.get(wtKey) : null;
    const dirExists = preloaded ? true : await pathExists(wt.path);
    const statusPromise = preloaded
      ? Promise.resolve(preloaded.statusResult)
      : dirExists
        ? queryWorktreeStatus(wt.path, { timeoutMs, runGitRead: customRunRead, rustEngine })
        : Promise.resolve({
          branchInfo: {
            headOid: isZeroOid(wt.headOid) ? null : wt.headOid,
            branch: wt.isDetached ? null : (wt.branch ?? null),
            upstream: null,
            ahead: 0,
            behind: 0,
            isUnborn: isZeroOid(wt.headOid),
            isDetached: Boolean(wt.isDetached),
            stashCount: 0,
          },
          changes: {
            conflicted: [],
            staged: [],
            unstaged: [],
            truncated: false,
          },
        });
    const opPromise = preloaded
      ? Promise.resolve(preloaded.detectedOp)
      : dirExists
        ? detectInProgressOp(wt.gitDir)
        : Promise.resolve(null);

    const [statusResult, detectedOp, metaMap, mergeMetrics] = await Promise.all([
      statusPromise,
      opPromise,
      lastCommitMetaPromise,
      queryMergeMetrics(repoCwd, wt.headOid, baseRef, runReadFn, timeoutMs, baseOid),
    ]);
    const lastCommitMeta = (!isZeroOid(wt.headOid) ? metaMap.get(wt.headOid) : null)
      ?? { lastCommitSubject: null, lastCommitTime: null };

    const { branchInfo, changes } = statusResult;
    const inProgressOp = !dirExists
      ? null
      : (detectedOp
        ?? (stashPopWorktreeKeys && wtKey && stashPopWorktreeKeys.has(wtKey)
          ? { type: 'stash-pop', targetSha: null }
          : null));
    const dirtyCount = countUniqueDirtyFiles(changes);
    const conflictedCount = changes.conflicted.length;
    const effectiveHead = branchInfo.isUnborn
      ? null
      : (branchInfo.headOid ?? (isZeroOid(wt.headOid) ? null : wt.headOid));

    const { status, canRemove } = classifyWorktreeStatus({
      prunable: false,
      conflictedCount,
      inProgressOp,
      isMain: Boolean(wt.isMain),
      isConversation,
      isLocked: Boolean(wt.isLocked),
      dirtyCount,
      baseBranch,
      unmergedCommits: mergeMetrics.unmergedCommits,
      isMergedIntoBase: mergeMetrics.isMergedIntoBase,
      upstream: branchInfo.upstream,
      ahead: branchInfo.ahead,
    });

    return {
      path: wt.path,
      gitDir: wt.gitDir ?? null,
      name,
      branch: branchInfo.isDetached ? null : (branchInfo.branch ?? wt.branch ?? null),
      headOid: effectiveHead,
      isDetached: Boolean(branchInfo.isDetached),
      isMain: Boolean(wt.isMain),
      isConversation,
      isSelected,
      isLocked: Boolean(wt.isLocked),
      prunable: false,
      lockReason: wt.lockReason ?? null,
      lastCommitSubject: lastCommitMeta.lastCommitSubject,
      lastCommitTime: lastCommitMeta.lastCommitTime,
      dirtyCount,
      conflictedCount,
      inProgressOp,
      upstream: branchInfo.upstream ?? null,
      ahead: branchInfo.ahead ?? 0,
      behind: branchInfo.behind ?? 0,
      unmergedCommits: mergeMetrics.unmergedCommits,
      isMergedIntoBase: mergeMetrics.isMergedIntoBase,
      status,
      canRemove,
    };
  }));
}

function parseUpstreamTrack(trackRaw) {
  if (!trackRaw) {
    return { ahead: 0, behind: 0 };
  }
  const aheadMatch = trackRaw.match(/ahead\s+(\d+)/i);
  const behindMatch = trackRaw.match(/behind\s+(\d+)/i);
  return {
    ahead: aheadMatch ? Number.parseInt(aheadMatch[1], 10) : 0,
    behind: behindMatch ? Number.parseInt(behindMatch[1], 10) : 0,
  };
}

/**
 * 单次 `git for-each-ref` 查询本地与远端分支详情，过滤远端 `HEAD` 符号引用，并映射 Worktree 占用与同名本地分支关系。
 *
 * @param {string} worktreePath Worktree 根目录路径
 * @param {Array<object>} [discoveredWorktrees=[]] 同仓 Worktree 列表
 * @param {{ baseBranch?: string | null, baseRef?: string | null, remotes?: string[], timeoutMs?: number, runGitRead?: typeof runGitRead }} [options] 查询选项
 * @returns {Promise<{ baseBranch: string | null, local: Array<object>, remote: Array<object> }>} 分支清单
 */
export async function queryBranches(worktreePath, discoveredWorktrees = [], options = {}) {
  const {
    baseBranch = null,
    baseRef = null,
    remotes,
    timeoutMs,
    runGitRead: customRunRead,
  } = options;
  const runReadFn = customRunRead ?? runGitRead;

  const refFormat = '%(refname)%1f%(objectname)%1f%(upstream:short)%1f%(upstream:track)%1f%(HEAD)%1f%(committerdate:unix)%1f%(contents:subject)%00';

  const [refsResult, mergedResult, resolvedRemotes] = await Promise.all([
    runReadFn(['for-each-ref', `--format=${refFormat}`, 'refs/heads', 'refs/remotes'], {
      cwd: worktreePath,
      allowNonZero: true,
      timeoutMs,
    }),
    baseRef
      ? runReadFn(['for-each-ref', `--merged=${baseRef}`, '--format=%(refname)', 'refs/heads'], {
        cwd: worktreePath,
        allowNonZero: true,
        timeoutMs,
      })
      : Promise.resolve(null),
    Array.isArray(remotes)
      ? Promise.resolve(remotes)
      : queryRemotes(worktreePath, { timeoutMs, runGitRead: runReadFn }).catch(() => []),
  ]);

  if (refsResult.exitCode !== 0) {
    return { baseBranch, local: [], remote: [] };
  }

  let mergedLocalRefs = null;
  if (baseRef && mergedResult && mergedResult.exitCode === 0) {
    mergedLocalRefs = new Set(
      mergedResult.stdoutText.split(/\r?\n/).map((line) => line.trim()).filter(Boolean),
    );
  }

  const worktreeByBranch = new Map();
  for (const wt of discoveredWorktrees || []) {
    if (!wt || wt.isBare || wt.isDetached || !wt.branch) {
      continue;
    }
    worktreeByBranch.set(wt.branch, wt.path);
  }

  const local = [];
  const rawRemote = [];
  const records = splitNullTokens(refsResult.stdout);

  for (const rawRecord of records) {
    const record = rawRecord.replace(/^\r?\n/, '');
    if (!record) {
      continue;
    }
    const fields = record.split('\x1f');
    if (fields.length < 7) {
      continue;
    }
    const fullRef = fields[0];
    if (!fullRef || fullRef.endsWith('/HEAD')) {
      continue;
    }
    const oid = fields[1] || null;
    const upstream = fields[2] || null;
    const { ahead, behind } = parseUpstreamTrack(fields[3]);
    const isCurrent = fields[4] === '*';
    const lastCommitTime = Number.parseInt(fields[5], 10) || 0;
    const lastCommitSubject = fields.length > 7 ? fields.slice(6).join('\x1f') : fields[6];

    if (fullRef.startsWith('refs/heads/')) {
      const name = fullRef.slice('refs/heads/'.length);
      local.push({
        name,
        fullRef,
        oid,
        upstream,
        ahead,
        behind,
        isCurrent,
        checkedOutWorktreePath: worktreeByBranch.get(name) ?? null,
        lastCommitSubject,
        lastCommitTime,
        isMergedIntoBase: mergedLocalRefs ? mergedLocalRefs.has(fullRef) : null,
      });
    } else if (fullRef.startsWith('refs/remotes/')) {
      const name = fullRef.slice('refs/remotes/'.length);
      rawRemote.push({
        name,
        fullRef,
        oid,
        lastCommitSubject,
        lastCommitTime,
      });
    }
  }

  const localNameSet = new Set(local.map((item) => item.name));
  const remote = rawRemote.map((item) => {
    const parsed = parseRemoteBranchName(item.name, resolvedRemotes);
    return {
      name: item.name,
      remote: parsed.remote,
      shortName: parsed.shortName,
      fullRef: item.fullRef,
      oid: item.oid,
      matchingLocalBranch: localNameSet.has(parsed.shortName) ? parsed.shortName : null,
      lastCommitSubject: item.lastCommitSubject,
      lastCommitTime: item.lastCommitTime,
    };
  });

  return {
    baseBranch,
    local,
    remote,
  };
}

async function queryBranchCounts(repoCwd, options = {}) {
  const runReadFn = options.runGitRead ?? runGitRead;
  const result = await runReadFn(['for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes'], {
    cwd: repoCwd,
    allowNonZero: true,
    timeoutMs: options.timeoutMs,
  });
  if (result.exitCode !== 0) {
    return { local: 0, remote: 0 };
  }
  let local = 0;
  let remote = 0;
  for (const line of result.stdoutText.split(/\r?\n/)) {
    if (!line || line.endsWith('/HEAD')) {
      continue;
    }
    if (line.startsWith('refs/heads/')) {
      local += 1;
    } else if (line.startsWith('refs/remotes/')) {
      remote += 1;
    }
  }
  return { local, remote };
}

function buildWorkspaceKey(activeRepo) {
  if (!activeRepo) {
    return null;
  }
  const worktreeKey = activeRepo.worktreePath ? (toPathKey(activeRepo.worktreePath) ?? '') : '';
  return createHash('sha256')
    .update(`${activeRepo.id}\0${worktreeKey}`)
    .digest('hex');
}

/**
 * 根据宿主 `workspaceUris` 发现 Repository 集合，并为当前选中仓库构建完整基础快照（供 `/api/snapshot` 组装）。
 *
 * @param {{
 *   workspaceUris?: string[],
 *   selectedRepoId?: string | null,
 *   selectedWorktreePath?: string | null,
 *   lastFetchedAtByRepo?: Map<string, number> | Record<string, number> | null,
 *   stashPopWorktreeKeys?: Set<string> | null,
 *   graphScope?: 'auto' | 'all',
 *   graphLimit?: number,
 *   maxStatusEntries?: number,
 *   timeoutMs?: number,
 *   runGitRead?: typeof runGitRead,
 *   rustEngine?: object | null,
 *   preDiscoveredRepos?: Array<object> | null,
 *   onActiveRepoDiscovered?: (activeDiscovery: object | null, discoveredRepos: object[]) => void,
 * }} [params] 快照请求参数
 * @returns {Promise<{
 *   workspaceKey: string | null,
 *   repositories: Array<{ id: string, name: string, worktreePath: string | null, isBare: boolean, isDetached: boolean, headOid: string | null, branch: string | null }>,
 *   activeRepo: object | null,
 *   worktrees: Array<object>,
 *   changes: object,
 *   graph: object,
 * }>} 基础快照数据；`graph.mergeBase` 为当前分支与上游的合并基（与上游一致或无上游时为 null）
 */
export async function discoverAndBuildSnapshotBase(params = {}) {
  const {
    workspaceUris = [],
    selectedRepoId = null,
    selectedWorktreePath = null,
    lastFetchedAtByRepo = null,
    stashPopWorktreeKeys = null,
    graphScope = 'auto',
    graphLimit = DEFAULT_GRAPH_LIMIT,
    maxStatusEntries = MAX_STATUS_ENTRIES,
    timeoutMs,
    runGitRead: customRunRead,
    rustEngine = null,
    preDiscoveredRepos = null,
    onActiveRepoDiscovered,
  } = params;

  const { scope, limit } = normalizeGraphOptions({ scope: graphScope, limit: graphLimit });
  const runReadFn = customRunRead ?? runGitRead;

  const discovered = Array.isArray(preDiscoveredRepos)
    ? preDiscoveredRepos
    : await discoverRepositories(workspaceUris, {
      timeoutMs,
      runGitRead: runReadFn,
    });

  if (discovered.length === 0) {
    onActiveRepoDiscovered?.(null, []);
    return {
      workspaceKey: null,
      repositories: [],
      activeRepo: null,
      worktrees: [],
      changes: {
        conflicted: [],
        staged: [],
        unstaged: [],
        truncated: false,
      },
      graph: {
        scope,
        limit,
        hasMore: false,
        reachedSoftLimit: false,
        commits: [],
        mergeBase: null,
      },
    };
  }

  const baseActiveDiscovery =
    (selectedRepoId ? discovered.find((repo) => repo.id === selectedRepoId) : null) ??
    discovered[0];

  const discoveredWorktrees = baseActiveDiscovery.isBare ? [] : (baseActiveDiscovery.worktrees ?? []);
  const conversationWorktreePath = baseActiveDiscovery.isBare
    ? null
    : (baseActiveDiscovery.conversationWorktreePath ?? baseActiveDiscovery.worktreePath);

  let effectiveWorktreePath = baseActiveDiscovery.worktreePath;
  let effectiveGitDir = baseActiveDiscovery.gitDir;
  let effectiveIsMainWorktree = false;

  if (!baseActiveDiscovery.isBare) {
    const requestedKey = selectedWorktreePath ? toPathKey(selectedWorktreePath) : null;
    const candidateSelected = requestedKey
      ? discoveredWorktrees.find((wt) => !wt.prunable && wt.gitDir !== null && wt.pathKey === requestedKey)
      : null;
    const matchedSelected = candidateSelected && await pathExists(candidateSelected.path)
      ? candidateSelected
      : null;
    if (matchedSelected) {
      effectiveWorktreePath = matchedSelected.path;
      effectiveGitDir = matchedSelected.gitDir ?? baseActiveDiscovery.gitDir;
      effectiveIsMainWorktree = Boolean(matchedSelected.isMain);
    } else {
      const defaultKey = baseActiveDiscovery.worktreePath ? toPathKey(baseActiveDiscovery.worktreePath) : null;
      const defaultEntry = defaultKey
        ? discoveredWorktrees.find((wt) => wt.pathKey === defaultKey)
        : null;
      effectiveIsMainWorktree = Boolean(defaultEntry?.isMain);
    }
  }

  const activeDiscovery = baseActiveDiscovery.isBare
    ? baseActiveDiscovery
    : {
      ...baseActiveDiscovery,
      worktreePath: effectiveWorktreePath,
      gitDir: effectiveGitDir,
      conversationWorktreePath,
    };

  onActiveRepoDiscovered?.(activeDiscovery, discovered);

  const repoCwd = activeDiscovery.isBare ? activeDiscovery.gitCommonDir : effectiveWorktreePath;
  const lastFetchedAt = lookupLastFetchedAt(lastFetchedAtByRepo, activeDiscovery.gitCommonDir, activeDiscovery.id);

  let branchMeta;
  let changes;
  let remotes;
  let graph;
  let detectedOp = null;
  let autoStashFound = false;
  let branchCounts = { local: 0, remote: 0 };

  // scope === 'all' 不依赖 upstream，可直接与 status / remote 放入同一 Promise.all 并行执行，减少串行进程启动开销
  const runAllGraph = () => queryCommitGraph(repoCwd, {
    scope: 'all',
    limit,
    isUnborn: true,
    timeoutMs,
    runGitRead: customRunRead,
    rustEngine,
  });

  const useRustRefs = !customRunRead && Boolean(rustEngine && typeof rustEngine.queryBranchesAndBase === 'function');
  const fetchRawRefsCli = () => runReadFn(
    ['for-each-ref', '--format=%(refname)%1f%(symref)%1f%(objectname)', 'refs/heads', 'refs/remotes'],
    {
      cwd: repoCwd,
      allowNonZero: true,
      timeoutMs,
    },
  );

  let preloadedRefsResult = null;
  if (activeDiscovery.isBare) {
    const [bareHead, repoRemotes, allGraph, rawRefs] = await Promise.all([
      queryBareHeadMetadata(repoCwd, runReadFn, timeoutMs),
      queryRemotes(repoCwd, { timeoutMs, runGitRead: runReadFn }),
      scope === 'all' ? runAllGraph() : Promise.resolve(null),
      useRustRefs ? Promise.resolve(null) : fetchRawRefsCli(),
    ]);
    branchMeta = bareHead;
    remotes = repoRemotes;
    graph = allGraph;
    preloadedRefsResult = rawRefs;
    changes = {
      conflicted: [],
      staged: [],
      unstaged: [],
      truncated: false,
    };
  } else {
    const [statusResult, repoRemotes, allGraph, op, rawRefs] = await Promise.all([
      queryWorktreeStatus(effectiveWorktreePath, {
        maxEntries: maxStatusEntries,
        timeoutMs,
        runGitRead: customRunRead,
        rustEngine,
      }),
      queryRemotes(repoCwd, { timeoutMs, runGitRead: runReadFn }),
      scope === 'all' ? runAllGraph() : Promise.resolve(null),
      detectInProgressOp(effectiveGitDir),
      useRustRefs ? Promise.resolve(null) : fetchRawRefsCli(),
    ]);
    branchMeta = statusResult.branchInfo;
    changes = statusResult.changes;
    remotes = repoRemotes;
    graph = allGraph;
    detectedOp = op;
    preloadedRefsResult = rawRefs;
    autoStashFound = await hasAutoStashEntry(effectiveWorktreePath, {
      timeoutMs,
      runGitRead: customRunRead,
      gitCommonDir: activeDiscovery.gitCommonDir,
      stashCount: branchMeta.stashCount,
    });
  }

  const effectiveWtKey = effectiveWorktreePath ? toPathKey(effectiveWorktreePath) : null;
  const hasStashPopFlag = Boolean(stashPopWorktreeKeys && effectiveWtKey && stashPopWorktreeKeys.has(effectiveWtKey));
  const inProgressOp = activeDiscovery.isBare
    ? null
    : (detectedOp ?? (hasStashPopFlag ? { type: 'stash-pop', targetSha: null } : null));
  const hasAutoStash = activeDiscovery.isBare ? false : Boolean(autoStashFound || hasStashPopFlag);

  const differsFromUpstream = Boolean(branchMeta.upstream) && (branchMeta.ahead > 0 || branchMeta.behind > 0);
  const [resolvedGraph, mergeBase, refsAndBase] = await Promise.all([
    graph ?? queryCommitGraph(repoCwd, {
      scope,
      limit,
      isUnborn: branchMeta.isUnborn,
      upstream: branchMeta.upstream,
      timeoutMs,
      runGitRead: customRunRead,
      rustEngine,
    }),
    differsFromUpstream ? queryMergeBase(repoCwd, branchMeta.upstream, { timeoutMs, runGitRead: runReadFn }) : null,
    inspectRefsAndBaseBranch(repoCwd, activeDiscovery.isBare ? [] : discoveredWorktrees, {
      remotes,
      timeoutMs,
      runGitRead: customRunRead,
      rustEngine,
      preloadedRefsResult,
    }),
  ]);

  branchCounts = refsAndBase.branchCounts;
  const baseInfo = activeDiscovery.isBare
    ? { baseBranch: null, baseRef: null, baseOid: null }
    : {
      baseBranch: refsAndBase.baseBranch,
      baseRef: refsAndBase.baseRef,
      baseOid: refsAndBase.baseOid,
    };

  let worktrees = [];
  if (!activeDiscovery.isBare) {
    const preloadedByKey = effectiveWtKey
      ? new Map([[effectiveWtKey, { statusResult: { branchInfo: branchMeta, changes }, detectedOp }]])
      : null;
    const preloadedCommitsByOid = new Map();
    for (const commit of Array.isArray(resolvedGraph?.commits) ? resolvedGraph.commits : []) {
      if (commit?.sha) {
        preloadedCommitsByOid.set(commit.sha, {
          lastCommitSubject: commit.subject ?? null,
          lastCommitTime: typeof commit.timestamp === 'number' && Number.isFinite(commit.timestamp)
            ? commit.timestamp
            : null,
        });
      }
    }
    worktrees = await queryWorktreesOverview(repoCwd, discoveredWorktrees, {
      baseBranch: baseInfo.baseBranch,
      baseRef: baseInfo.baseRef,
      baseOid: baseInfo.baseOid,
      conversationWorktreePath,
      selectedWorktreePath: effectiveWorktreePath,
      stashPopWorktreeKeys,
      timeoutMs,
      runGitRead: customRunRead,
      rustEngine,
      preloadedByKey,
      preloadedCommitsByOid,
    });
  }

  const activeRepo = withHeadInfo({
    id: activeDiscovery.id,
    name: activeDiscovery.name,
    gitCommonDir: activeDiscovery.gitCommonDir,
    gitDir: activeDiscovery.gitDir,
    worktreePath: activeDiscovery.worktreePath,
    isBare: activeDiscovery.isBare,
    remotes,
    baseBranch: baseInfo.baseBranch,
    baseRef: baseInfo.baseRef,
    isMainWorktree: effectiveIsMainWorktree,
    conversationWorktreePath,
    inProgressOp,
    hasAutoStash,
    lastFetchedAt,
    branchCounts,
  }, branchMeta);

  const repositories = discovered.map((repo) => toRepositorySummary(repo.id === baseActiveDiscovery.id ? activeRepo : repo));

  return {
    workspaceKey: buildWorkspaceKey(activeRepo),
    repositories,
    activeRepo,
    worktrees,
    changes,
    graph: { ...resolvedGraph, mergeBase },
  };
}

const DEFAULT_PREVIEW_FILES_LIMIT = 20;
const DEFAULT_OVERVIEW_STATUS_LIMIT = 500;

function normalizePreviewPriority(group) {
  if (group === 'conflicted') return 0;
  if (group === 'staged') return 1;
  return 2;
}

/**
 * 纯函数：根据仓库元数据与 `queryWorktreeStatus` 返回值组装免切仓健康摘要与预览文件列表。
 * 对同路径文件按 `conflicted > staged > unstaged` 去重，确保 `MM` 双态文件不会重复计数。
 *
 * @param {Record<string, any>} repo 仓库基础元数据
 * @param {{ branchInfo?: Record<string, any>, changes?: { conflicted?: any[], staged?: any[], unstaged?: any[], truncated?: boolean } }} statusResult 状态查询结果
 * @param {{ maxPreviewFiles?: number }} [options={}] 预览文件上限配置
 * @returns {Record<string, any>} 规范化仓库态势摘要
 */
export function buildRepoOverviewFromStatus(repo, statusResult, { maxPreviewFiles = DEFAULT_PREVIEW_FILES_LIMIT } = {}) {
  const branchInfo = statusResult?.branchInfo ?? {};
  const changes = statusResult?.changes ?? {};
  const conflicted = Array.isArray(changes.conflicted) ? changes.conflicted : [];
  const staged = Array.isArray(changes.staged) ? changes.staged : [];
  const unstaged = Array.isArray(changes.unstaged) ? changes.unstaged : [];
  const limit = Number.isInteger(maxPreviewFiles) && maxPreviewFiles > 0
    ? Math.min(50, maxPreviewFiles)
    : DEFAULT_PREVIEW_FILES_LIMIT;

  const uniqueByPath = new Map();
  const pushItem = (item, group) => {
    const filePath = typeof item?.path === 'string' ? item.path : '';
    if (!filePath) return;
    const untracked = group === 'unstaged' && Boolean(item.untracked);
    const entry = {
      path: filePath,
      origPath: item.origPath ?? null,
      status: group === 'conflicted' ? '!' : (untracked ? 'U' : (item.status || 'M')),
      group,
      untracked,
      tracked: !untracked,
      fileUri: item.fileUri ?? null,
    };
    const existing = uniqueByPath.get(filePath);
    if (!existing || normalizePreviewPriority(group) < normalizePreviewPriority(existing.group)) {
      uniqueByPath.set(filePath, entry);
    }
  };

  for (const item of conflicted) pushItem(item, 'conflicted');
  for (const item of staged) pushItem(item, 'staged');
  for (const item of unstaged) pushItem(item, 'unstaged');

  const uniqueFiles = [...uniqueByPath.values()];
  const previewFiles = uniqueFiles.slice(0, limit);
  const untrackedCount = unstaged.filter((item) => Boolean(item?.untracked)).length;
  const upstream = branchInfo.upstream ?? null;
  const ahead = upstream ? Math.max(0, Number(branchInfo.ahead ?? 0) || 0) : 0;
  const behind = upstream ? Math.max(0, Number(branchInfo.behind ?? 0) || 0) : 0;

  return {
    id: repo.id,
    name: repo.name || repo.id,
    worktreePath: repo.worktreePath ?? null,
    isBare: false,
    branch: branchInfo.branch ?? repo.branch ?? null,
    isDetached: Boolean(branchInfo.isDetached ?? repo.isDetached),
    headOid: branchInfo.headOid ?? repo.headOid ?? null,
    upstream,
    ahead,
    behind,
    conflictedCount: conflicted.length,
    stagedCount: staged.length,
    unstagedCount: unstaged.length,
    untrackedCount,
    dirtyCount: uniqueFiles.length,
    hasConflict: conflicted.length > 0,
    truncated: Boolean(changes.truncated),
    previewFiles,
    previewTruncated: uniqueFiles.length > limit || Boolean(changes.truncated),
    error: null,
  };
}

/**
 * 并行查询多个仓库的轻量变动与同步态势（并发度受 `runGitRead` 内置只读池限制）。
 * 裸仓直接返回零值摘要；支持复用 `preloadedById` 缓存与可选 Rust 批量加速引擎；单仓读取失败时仅在该仓条目记录 `error`，不阻塞其余仓库。
 *
 * @param {{
 *   repos?: Array<Record<string, any>>,
 *   maxPreviewFiles?: number,
 *   maxStatusEntries?: number,
 *   timeoutMs?: number,
 *   runGitRead?: typeof runGitRead,
 *   preloadedById?: Map<string, Record<string, any>> | null,
 *   rustEngine?: { queryReposOverview?: Function, queryStatus?: Function } | null,
 * }} [params={}] 查询参数
 * @returns {Promise<{ repos: Array<Record<string, any>>, fetchedAt: number }>} 仓库态势汇总
 */
export async function queryReposOverview(params = {}) {
  const {
    repos = [],
    maxPreviewFiles = DEFAULT_PREVIEW_FILES_LIMIT,
    maxStatusEntries = DEFAULT_OVERVIEW_STATUS_LIMIT,
    timeoutMs,
    runGitRead: customRunRead,
    preloadedById = null,
    rustEngine = null,
  } = params;

  const resolvedById = new Map();
  const pendingRepos = [];
  for (const repo of repos) {
    if (!repo || repo.isBare || !repo.worktreePath) {
      continue;
    }
    const cached = preloadedById instanceof Map ? preloadedById.get(repo.id) : null;
    if (cached) {
      resolvedById.set(repo.id, cached);
    } else {
      pendingRepos.push(repo);
    }
  }

  let cliRepos = pendingRepos;
  let triedRustBatch = false;
  if (
    pendingRepos.length > 0
    && !customRunRead
    && rustEngine
    && typeof rustEngine.queryReposOverview === 'function'
  ) {
    triedRustBatch = true;
    const fastBatch = await rustEngine.queryReposOverview(pendingRepos, {
      maxPreviewFiles,
      maxStatusEntries,
      timeoutMs,
    });
    if (fastBatch && fastBatch.itemsById instanceof Map) {
      for (const [id, item] of fastBatch.itemsById.entries()) {
        resolvedById.set(id, item);
      }
      cliRepos = pendingRepos.filter((repo) => !resolvedById.has(repo.id));
    }
  }

  await Promise.all(cliRepos.map(async (repo) => {
    try {
      const statusResult = await queryWorktreeStatus(repo.worktreePath, {
        maxEntries: maxStatusEntries,
        timeoutMs,
        runGitRead: customRunRead,
        rustEngine: triedRustBatch ? null : rustEngine,
      });
      resolvedById.set(repo.id, buildRepoOverviewFromStatus(repo, statusResult, { maxPreviewFiles }));
    } catch (error) {
      resolvedById.set(repo.id, {
        id: repo.id,
        name: repo.name || repo.id,
        worktreePath: repo.worktreePath,
        isBare: false,
        branch: repo.branch ?? null,
        isDetached: Boolean(repo.isDetached),
        headOid: repo.headOid ?? null,
        upstream: null,
        ahead: 0,
        behind: 0,
        conflictedCount: 0,
        stagedCount: 0,
        unstagedCount: 0,
        untrackedCount: 0,
        dirtyCount: 0,
        hasConflict: false,
        truncated: false,
        previewFiles: [],
        previewTruncated: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }));

  const items = repos.map((repo) => {
    if (!repo || repo.isBare || !repo.worktreePath) {
      return {
        id: repo?.id ?? '',
        name: repo?.name || repo?.id || '',
        worktreePath: repo?.worktreePath ?? null,
        isBare: Boolean(repo?.isBare),
        branch: repo?.branch ?? null,
        isDetached: Boolean(repo?.isDetached),
        headOid: repo?.headOid ?? null,
        upstream: null,
        ahead: 0,
        behind: 0,
        conflictedCount: 0,
        stagedCount: 0,
        unstagedCount: 0,
        untrackedCount: 0,
        dirtyCount: 0,
        hasConflict: false,
        truncated: false,
        previewFiles: [],
        previewTruncated: false,
        error: null,
      };
    }
    return resolvedById.get(repo.id);
  });

  return {
    repos: items,
    fetchedAt: Date.now(),
  };
}

