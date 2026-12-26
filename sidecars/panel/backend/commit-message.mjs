import path from 'node:path';
import { queryWorktreeStatus as queryWorktreeStatusBase } from './git-queries.mjs';
import { AppError, ERROR_CODES } from './git-runner.mjs';

const MAX_SUBJECT_LENGTH = 72;
const SCOPE_PATTERN = /^[a-z0-9][a-z0-9_-]{0,19}$/i;
const COMMON_SCOPE_PREFIXES = [
  'sidecars/panel/public/modules/',
  'sidecars/panel/public/',
  'sidecars/panel/backend/',
  'sidecars/panel/',
  'packages/',
  'apps/',
  'src/',
  'lib/',
  'tests/',
  'docs/',
];

const DOCS_EXT_PATTERN = /\.(?:md|mdx|rst|txt|adoc)$/i;
const DOCS_NAME_PATTERN = /^(?:readme|changelog|license|contributing|authors|notice)(?:\.|$)/i;
const TEST_FILE_PATTERN = /(?:^|\/)(?:tests?|__tests__|spec)\/|\.(?:test|spec)\.[a-z0-9]+$/i;
const STYLE_EXT_PATTERN = /\.(?:css|scss|sass|less|styl)$/i;
const CONFIG_NAME_PATTERN = /^(?:package(?:-lock)?\.json|pnpm-lock\.yaml|yarn\.lock|cargo\.(?:toml|lock)|\.gitignore|\.gitattributes|\.editorconfig|makefile|dockerfile|tsconfig(?:\..+)?\.json)$/i;
const CONFIG_EXT_PATTERN = /\.(?:ya?ml|toml|ini)$/i;
const CONFIG_FILE_PATTERN = /(?:^|\/)scripts\/|\.config\.[a-z0-9]+$/i;

function normalizeRelPath(rawPath) {
  return String(rawPath ?? '').replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

function getBaseName(relPath) {
  const clean = normalizeRelPath(relPath);
  return clean ? path.posix.basename(clean) : '';
}

function classifyOperation(entry) {
  if (entry?.untracked || entry?.status === 'A') return 'added';
  if (entry?.status === 'D') return 'deleted';
  if (entry?.status === 'R' || entry?.origPath) return 'renamed';
  return 'modified';
}

function isDocPath(relPath) {
  const base = getBaseName(relPath);
  return relPath.startsWith('docs/') || DOCS_NAME_PATTERN.test(base) || DOCS_EXT_PATTERN.test(base);
}

function isTestPath(relPath) {
  return TEST_FILE_PATTERN.test(relPath);
}

function isCiPath(relPath) {
  return relPath.startsWith('.github/');
}

function isStylePath(relPath) {
  return STYLE_EXT_PATTERN.test(relPath);
}

function isConfigPath(relPath) {
  const base = getBaseName(relPath);
  return CONFIG_NAME_PATTERN.test(base) || CONFIG_EXT_PATTERN.test(base) || CONFIG_FILE_PATTERN.test(relPath);
}

function inferBranchTypeHint(branch) {
  if (typeof branch !== 'string') return null;
  const lower = branch.trim().toLowerCase();
  if (!lower) return null;
  if (/^(?:fix|bugfix|hotfix)\//.test(lower)) return 'fix';
  if (/^(?:feat|feature)\//.test(lower)) return 'feat';
  if (/^refactor\//.test(lower)) return 'refactor';
  if (/^perf\//.test(lower)) return 'perf';
  if (/^docs\//.test(lower)) return 'docs';
  if (/^(?:chore|release)\//.test(lower)) return 'chore';
  return null;
}

function inferType(entries, branch) {
  if (entries.every((item) => isDocPath(item.path))) return 'docs';
  if (entries.every((item) => isTestPath(item.path))) return 'test';
  if (entries.every((item) => isCiPath(item.path))) return 'ci';
  if (entries.every((item) => isStylePath(item.path))) return 'style';
  if (entries.every((item) => isConfigPath(item.path))) return 'chore';

  const branchHint = inferBranchTypeHint(branch);
  if (branchHint) return branchHint;

  const ops = entries.map((item) => item.op);
  if (ops.every((op) => op === 'added')) return 'feat';
  if (ops.every((op) => op === 'renamed')) return 'refactor';
  if (ops.every((op) => op === 'deleted')) return 'chore';

  const hasAddedCode = entries.some(
    (item) => item.op === 'added' && !isDocPath(item.path) && !isTestPath(item.path) && !isConfigPath(item.path),
  );
  if (hasAddedCode) return 'feat';
  return 'chore';
}

function extractScopeCandidate(relPath) {
  const clean = normalizeRelPath(relPath);
  if (!clean.includes('/')) return null;

  let trimmed = clean;
  for (const prefix of COMMON_SCOPE_PREFIXES) {
    if (clean.startsWith(prefix)) {
      trimmed = clean.slice(prefix.length);
      break;
    }
  }
  const slashIdx = trimmed.indexOf('/');
  const seg = slashIdx >= 0 ? trimmed.slice(0, slashIdx) : '';
  if (!seg || !SCOPE_PATTERN.test(seg)) return null;
  return seg;
}

function inferScope(entries) {
  const topRoots = new Set();
  const counts = new Map();
  let scopedCount = 0;

  for (const item of entries) {
    const slashIdx = item.path.indexOf('/');
    topRoots.add(slashIdx >= 0 ? item.path.slice(0, slashIdx) : '(root)');
    const candidate = extractScopeCandidate(item.path);
    if (!candidate) continue;
    scopedCount += 1;
    counts.set(candidate, (counts.get(candidate) ?? 0) + 1);
  }

  if (topRoots.size >= 3 || scopedCount === 0) return '';

  let bestScope = '';
  let bestCount = 0;
  let tied = false;
  for (const [scope, count] of counts.entries()) {
    if (count > bestCount) {
      bestScope = scope;
      bestCount = count;
      tied = false;
    } else if (count === bestCount) {
      tied = true;
    }
  }

  if (tied || bestCount / entries.length < 0.6) return '';
  return bestScope;
}

function inferVerb(entries) {
  const ops = entries.map((item) => item.op);
  if (ops.every((op) => op === 'added')) return 'add';
  if (ops.every((op) => op === 'deleted')) return 'remove';
  if (ops.every((op) => op === 'renamed')) return 'rename';
  return 'update';
}

function collectEffectiveEntries({ staged = [], unstaged = [], useAll = false }) {
  const source = (!useAll && Array.isArray(staged) && staged.length > 0)
    ? staged
    : [...(Array.isArray(staged) ? staged : []), ...(Array.isArray(unstaged) ? unstaged : [])];

  const byPath = new Map();
  for (const raw of source) {
    const relPath = normalizeRelPath(raw?.path);
    if (!relPath) continue;
    const op = classifyOperation(raw);
    const origPath = raw?.origPath ? normalizeRelPath(raw.origPath) : null;
    if (!byPath.has(relPath)) {
      byPath.set(relPath, { path: relPath, op, origPath });
    } else if (origPath && !byPath.get(relPath).origPath) {
      byPath.get(relPath).origPath = origPath;
    }
  }
  return [...byPath.values()];
}

function truncateSubject(subject, maxLen = MAX_SUBJECT_LENGTH) {
  if (subject.length <= maxLen) return subject;
  return `${subject.slice(0, maxLen - 3).trimEnd()}...`;
}

/**
 * 纯函数：基于文件改动列表与分支前缀合成简洁的 Conventional Commit 提交说明（<= 72 字符）。
 *
 * @param {{
 *   staged?: Array<{ path?: string, status?: string, untracked?: boolean, origPath?: string | null }>,
 *   unstaged?: Array<{ path?: string, status?: string, untracked?: boolean, origPath?: string | null }>,
 *   branch?: string | null,
 *   useAll?: boolean,
 * }} [params] 改动摘要参数
 * @returns {string} 生成的单行提交说明；无可用变动时返回空字符串
 */
export function synthesizeCommitMessage(params = {}) {
  const entries = collectEffectiveEntries(params);
  if (entries.length === 0) {
    return '';
  }

  const type = inferType(entries, params?.branch ?? null);
  const scope = inferScope(entries);
  const verb = inferVerb(entries);
  const effectiveScope = scope && scope.toLowerCase() !== type.toLowerCase() ? scope : '';
  const prefix = effectiveScope ? `${type}(${effectiveScope}): ` : `${type}: `;

  let summary;
  if (entries.length === 1) {
    const only = entries[0];
    const base = getBaseName(only.path);
    if (only.op === 'renamed' && only.origPath) {
      summary = `rename ${getBaseName(only.origPath)} to ${base}`;
    } else {
      summary = `${verb} ${base}`;
    }
  } else if (entries.length === 2) {
    summary = `${verb} ${getBaseName(entries[0].path)} and ${getBaseName(entries[1].path)}`;
  } else {
    summary = `${verb} ${getBaseName(entries[0].path)}, ${getBaseName(entries[1].path)} (+${entries.length - 2} files)`;
  }

  return truncateSubject(`${prefix}${summary}`, MAX_SUBJECT_LENGTH);
}

/**
 * 查询工作树实时状态并生成单条 Conventional Commit 提交说明预览。
 *
 * @param {{
 *   worktreePath: string,
 *   autoStageAll?: boolean,
 *   queryWorktreeStatus?: typeof queryWorktreeStatusBase,
 *   rustEngine?: object | null,
 *   timeoutMs?: number,
 * }} params 参数
 * @returns {Promise<{ message: string, fileCount: number, usedStagedOnly: boolean }>} 生成结果
 */
export async function generateCommitMessageForWorktree(params) {
  const worktreePath = params?.worktreePath;
  const autoStageAll = Boolean(params?.autoStageAll);
  const queryStatusFn = params?.queryWorktreeStatus ?? queryWorktreeStatusBase;

  const statusResult = await queryStatusFn(worktreePath, {
    rustEngine: params?.rustEngine ?? null,
    timeoutMs: params?.timeoutMs,
  });

  const conflicted = statusResult?.changes?.conflicted ?? [];
  if (conflicted.length > 0) {
    throw new AppError(
      ERROR_CODES.CONFLICT_BLOCKED,
      '工作区存在未解决合并冲突，请先解决冲突后再生成提交说明。',
    );
  }

  const staged = statusResult?.changes?.staged ?? [];
  const unstaged = statusResult?.changes?.unstaged ?? [];
  const usedStagedOnly = !autoStageAll && staged.length > 0;
  const entries = collectEffectiveEntries({ staged, unstaged, useAll: !usedStagedOnly });

  if (entries.length === 0) {
    throw new AppError(ERROR_CODES.NOTHING_TO_COMMIT, '工作区与暂存区均无待提交更改。');
  }

  const message = synthesizeCommitMessage({
    staged,
    unstaged,
    branch: statusResult?.branchInfo?.branch ?? null,
    useAll: !usedStagedOnly,
  });

  return {
    message,
    fileCount: entries.length,
    usedStagedOnly,
  };
}
