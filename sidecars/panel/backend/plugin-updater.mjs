import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import zlib from 'node:zlib';
import { buildPanelAppBundle, buildPanelPageHtml } from '../public-bundle.mjs';
import { AppError, ERROR_CODES } from './git-runner.mjs';

export const PLUGIN_NAME = 'antigravity-git-worktree';
export const PLUGIN_UPDATE_BUNDLE_FORMAT_VERSION = 1;
export const DEFAULT_UPDATE_CHECK_TTL_MS = 15 * 60 * 1000;
export const CHECK_REQUEST_TIMEOUT_MS = 12_000;
export const DOWNLOAD_REQUEST_TIMEOUT_MS = 45_000;

export const MAX_RELEASE_API_BYTES = 1024 * 1024;
export const MAX_CHECKSUM_BYTES = 32 * 1024;
export const MAX_BUNDLE_GZ_BYTES = 16 * 1024 * 1024;
export const MAX_BUNDLE_JSON_BYTES = 32 * 1024 * 1024;
export const MAX_NATIVE_BINARY_BYTES = 32 * 1024 * 1024;

export const REQUIRED_RUNTIME_FILES = Object.freeze([
  'plugin.json',
  'assets/logo.svg',
  'sidecars/panel/sidecar.json',
  'sidecars/panel/main.mjs',
  'sidecars/panel/public/index.html',
  'sidecars/panel/public/app.js',
  'sidecars/panel/public/styles.css',
]);

const SEMVER_PATTERN = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const STABLE_TAG_PATTERN = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/i;
const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/;
const NUMERIC_IDENT_PATTERN = /^\d+$/;

const EXCLUDED_ENTRY_NAMES = new Set([
  '.git',
  'docs',
  'tests',
  'scripts',
  'README.md',
  'README.en.md',
  'tmp',
  '.scratch',
  'node_modules',
  '.sidecar.pid',
  '.DS_Store',
  'Thumbs.db',
  'desktop.ini',
]);

const NATIVE_ASSET_BY_PLATFORM_ARCH = Object.freeze({
  'darwin-arm64': 'ag-git-engine-darwin-arm64',
  'darwin-x64': 'ag-git-engine-darwin-x64',
  'win32-x64': 'ag-git-engine-win32-x64.exe',
  'linux-x64': 'ag-git-engine-linux-x64',
});

function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function isExcludedFileName(name) {
  if (EXCLUDED_ENTRY_NAMES.has(name)) {
    return true;
  }
  if (/^README(?:\.[A-Za-z-]+)?\.md$/i.test(name)) {
    return true;
  }
  if (name.endsWith('.log')) {
    return true;
  }
  return false;
}

function isMissingFsError(error) {
  return error?.code === 'ENOENT' || error?.code === 'ENOTDIR';
}

function compareNumericStrings(a, b) {
  if (a.length !== b.length) {
    return a.length > b.length ? 1 : -1;
  }
  if (a === b) return 0;
  return a > b ? 1 : -1;
}

/**
 * 严格解析 SemVer 版本号（拒绝前导零数字标识与非法字符）。
 *
 * @param {unknown} raw 原始版本字符串（可带 `v` 前缀）
 * @returns {{ major: string, minor: string, patch: string, prerelease: string[], normalized: string } | null}
 */
export function parseSemVer(raw) {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  const match = SEMVER_PATTERN.exec(trimmed);
  if (!match) {
    return null;
  }
  const prerelease = match[4] ? match[4].split('.') : [];
  if (prerelease.some((id) => /^0\d+$/.test(id))) {
    return null;
  }
  const normalized = `${match[1]}.${match[2]}.${match[3]}${prerelease.length > 0 ? `-${prerelease.join('.')}` : ''}`;
  return {
    major: match[1],
    minor: match[2],
    patch: match[3],
    prerelease,
    normalized,
  };
}

/**
 * 按 SemVer 2.0 规则比较两个版本号，返回 `-1 | 0 | 1`，任意一侧非法时返回 `null`。
 *
 * @param {unknown} a 版本 A
 * @param {unknown} b 版本 B
 * @returns {-1 | 0 | 1 | null}
 */
export function compareSemVer(a, b) {
  const pa = parseSemVer(a);
  const pb = parseSemVer(b);
  if (!pa || !pb) {
    return null;
  }
  for (const field of ['major', 'minor', 'patch']) {
    const cmp = compareNumericStrings(pa[field], pb[field]);
    if (cmp !== 0) {
      return cmp;
    }
  }
  const preA = pa.prerelease;
  const preB = pb.prerelease;
  if (preA.length === 0 && preB.length === 0) return 0;
  if (preA.length === 0) return 1;
  if (preB.length === 0) return -1;

  const maxLen = Math.max(preA.length, preB.length);
  for (let i = 0; i < maxLen; i += 1) {
    if (i >= preA.length) return -1;
    if (i >= preB.length) return 1;
    const idA = preA[i];
    const idB = preB[i];
    if (idA === idB) continue;
    const numA = NUMERIC_IDENT_PATTERN.test(idA);
    const numB = NUMERIC_IDENT_PATTERN.test(idB);
    if (numA && numB) {
      return compareNumericStrings(idA, idB);
    }
    if (numA !== numB) {
      return numA ? -1 : 1;
    }
    return idA > idB ? 1 : -1;
  }
  return 0;
}

/**
 * 解析 GitHub 仓库标识（支持 `owner/repo` 或 `https://github.com/owner/repo[.git]`）。
 *
 * @param {unknown} raw 原始仓库字符串
 * @returns {{ owner: string, repo: string, slug: string, url: string } | null}
 */
export function parseGitHubRepoSpec(raw) {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }

  const slugMatch = /^([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?$/.exec(trimmed);
  if (slugMatch) {
    const owner = slugMatch[1];
    const repo = slugMatch[2];
    if (owner === '.' || owner === '..' || repo === '.' || repo === '..') {
      return null;
    }
    return {
      owner,
      repo,
      slug: `${owner}/${repo}`,
      url: `https://github.com/${owner}/${repo}`,
    };
  }

  try {
    const parsed = new URL(trimmed);
    if (
      parsed.protocol !== 'https:'
      || parsed.hostname !== 'github.com'
      || parsed.port
      || parsed.username
      || parsed.password
      || parsed.search
      || parsed.hash
    ) {
      return null;
    }
    const pathMatch = /^\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/.exec(parsed.pathname);
    if (!pathMatch) {
      return null;
    }
    const owner = pathMatch[1];
    const repo = pathMatch[2];
    if (owner === '.' || owner === '..' || repo === '.' || repo === '..') {
      return null;
    }
    return {
      owner,
      repo,
      slug: `${owner}/${repo}`,
      url: `https://github.com/${owner}/${repo}`,
    };
  } catch {
    return null;
  }
}

/**
 * 解析当前平台与架构对应的可选 Rust 加速引擎 Release 资产文件名。
 *
 * @param {string} [platform=process.platform]
 * @param {string} [arch=process.arch]
 * @returns {string | null}
 */
export function resolvePlatformNativeAssetName(platform = process.platform, arch = process.arch) {
  const key = `${platform}-${arch}`;
  return Object.hasOwn(NATIVE_ASSET_BY_PLATFORM_ARCH, key)
    ? NATIVE_ASSET_BY_PLATFORM_ARCH[key]
    : null;
}

/**
 * 解析标准 `sha256sum` 文本为 `Map<basename, lowercaseSha256>`。
 *
 * @param {unknown} rawText `SHA256SUMS.txt` 或 `.sha256` 文件内容
 * @returns {Map<string, string>}
 */
export function parseSha256Sums(rawText) {
  const map = new Map();
  if (typeof rawText !== 'string' || !rawText) {
    return map;
  }
  for (const rawLine of rawText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = /^([a-fA-F0-9]{64})\s+\*?(.+)$/.exec(line);
    if (!match) continue;
    const hash = match[1].toLowerCase();
    const rawName = match[2].trim().replaceAll('\\', '/');
    const baseName = path.posix.basename(rawName);
    if (!baseName || baseName === '.' || baseName === '..') continue;
    map.set(baseName, hash);
  }
  return map;
}

/**
 * 严格校验更新包内的相对文件路径，仅允许 `plugin.json`、`assets/...` 与 `sidecars/panel/...`
 * （排除 `sidecars/panel/bin/...`、`.sidecar.pid`、非运行目录与任何路径穿越片段）。
 *
 * @param {unknown} relPath 待校验的 POSIX 相对路径
 * @returns {string} 校验通过的规范相对路径
 */
export function assertSafeBundleRelativePath(relPath) {
  if (typeof relPath !== 'string' || relPath.length === 0) {
    throw new AppError(ERROR_CODES.INVALID_REQUEST, 'Update bundle entry path must be a non-empty string.');
  }
  if (
    CONTROL_CHAR_PATTERN.test(relPath)
    || relPath.includes('\\')
    || relPath.startsWith('/')
    || relPath.endsWith('/')
    || /^[A-Za-z]:/.test(relPath)
  ) {
    throw new AppError(ERROR_CODES.INVALID_REQUEST, `Unsafe update bundle path: ${relPath}`);
  }
  const normalized = path.posix.normalize(relPath);
  if (normalized !== relPath) {
    throw new AppError(ERROR_CODES.INVALID_REQUEST, `Non-normalized update bundle path: ${relPath}`);
  }
  const segments = normalized.split('/');
  if (segments.some((seg) => !seg || seg === '.' || seg === '..' || isExcludedFileName(seg))) {
    throw new AppError(ERROR_CODES.INVALID_REQUEST, `Disallowed segment in update bundle path: ${relPath}`);
  }
  if (normalized === 'plugin.json' || normalized === 'powertools-slots.json') {
    return normalized;
  }
  if (normalized.startsWith('assets/')) {
    return normalized;
  }
  if (normalized.startsWith('sidecars/panel/')) {
    if (normalized === 'sidecars/panel/bin' || normalized.startsWith('sidecars/panel/bin/')) {
      throw new AppError(ERROR_CODES.INVALID_REQUEST, `Native binary directory is managed separately: ${relPath}`);
    }
    return normalized;
  }
  throw new AppError(ERROR_CODES.INVALID_REQUEST, `Path outside runtime whitelist: ${relPath}`);
}

function rewriteManifestVersion(rawBuffer, versionOverride, relPath) {
  const parsed = JSON.parse(rawBuffer.toString('utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Invalid JSON manifest: ${relPath}`);
  }
  parsed.version = versionOverride;
  return Buffer.from(`${JSON.stringify(parsed, null, 2)}\n`, 'utf8');
}

/**
 * 收集插件运行所需文件并计算逐文件 SHA-256（跳过符号链接、`bin/`、`.sidecar.pid` 与非运行目录）。
 * 当传入 `versionOverride` 时仅在内存副本中重写 `plugin.json` 与 `sidecars/panel/package.json` 版本号。
 *
 * @param {string} sourceRootDir 插件根目录或源码仓库根目录
 * @param {{ versionOverride?: string }} [options]
 * @returns {Array<{ path: string, contentBase64: string, sha256: string, mode: number }>}
 */
export function collectRuntimeBundleFiles(sourceRootDir, { versionOverride } = {}) {
  const rootDir = path.resolve(sourceRootDir);
  let normalizedOverride = null;
  if (versionOverride !== undefined && versionOverride !== null && String(versionOverride).trim() !== '') {
    const parsedOverride = parseSemVer(String(versionOverride));
    if (!parsedOverride || parsedOverride.prerelease.length > 0) {
      throw new AppError(ERROR_CODES.INVALID_REQUEST, `Invalid stable SemVer version override: ${versionOverride}`);
    }
    normalizedOverride = parsedOverride.normalized;
  }

  const files = [];
  const pushFile = (absPath, relPath) => {
    const safeRel = assertSafeBundleRelativePath(relPath);
    let buffer = fs.readFileSync(absPath);
    if (
      normalizedOverride
      && (safeRel === 'plugin.json' || safeRel === 'sidecars/panel/package.json')
    ) {
      buffer = rewriteManifestVersion(buffer, normalizedOverride, safeRel);
    }
    const stat = fs.statSync(absPath);
    files.push({
      path: safeRel,
      contentBase64: buffer.toString('base64'),
      sha256: sha256Hex(buffer),
      mode: (stat.mode & 0o111) !== 0 ? 0o755 : 0o644,
    });
  };

  const walkDir = (absDir, relPrefix) => {
    const entries = fs.readdirSync(absDir, { withFileTypes: true })
      .sort((a, b) => (a.name < b.name ? -1 : (a.name > b.name ? 1 : 0)));
    for (const entry of entries) {
      if (isExcludedFileName(entry.name)) continue;
      if (entry.isSymbolicLink()) continue;
      const nextAbs = path.join(absDir, entry.name);
      const nextRel = `${relPrefix}/${entry.name}`;
      if (nextRel === 'sidecars/panel/bin') continue;
      if (entry.isDirectory()) {
        walkDir(nextAbs, nextRel);
      } else if (entry.isFile()) {
        pushFile(nextAbs, nextRel);
      }
    }
  };

  pushFile(path.join(rootDir, 'plugin.json'), 'plugin.json');
  const slotsPath = path.join(rootDir, 'powertools-slots.json');
  try {
    const slotsStat = fs.lstatSync(slotsPath);
    if (slotsStat.isFile() && !slotsStat.isSymbolicLink()) {
      pushFile(slotsPath, 'powertools-slots.json');
    }
  } catch {
    // Optional manifest absent
  }
  walkDir(path.join(rootDir, 'assets'), 'assets');
  walkDir(path.join(rootDir, 'sidecars', 'panel'), 'sidecars/panel');

  files.sort((a, b) => (a.path < b.path ? -1 : (a.path > b.path ? 1 : 0)));
  return files;
}

/**
 * 将收集的运行文件编码为带校验和的 gzip JSON 发布包。
 *
 * @param {{
 *   version: string,
 *   files: Array<{ path: string, contentBase64: string, sha256: string, mode?: number }>,
 *   createdAt?: string
 * }} params
 * @returns {{ bundleBuffer: Buffer, sha256: string, fileName: string, version: string }}
 */
export function encodeReleaseBundle({ version, files, createdAt = new Date().toISOString() }) {
  const parsedVersion = parseSemVer(version);
  if (!parsedVersion) {
    throw new AppError(ERROR_CODES.INVALID_REQUEST, `Invalid bundle version: ${version}`);
  }
  if (!Array.isArray(files) || files.length === 0) {
    throw new AppError(ERROR_CODES.INVALID_REQUEST, 'Bundle files array must not be empty.');
  }
  const payload = {
    formatVersion: PLUGIN_UPDATE_BUNDLE_FORMAT_VERSION,
    name: PLUGIN_NAME,
    version: parsedVersion.normalized,
    createdAt,
    files,
  };
  const jsonBuffer = Buffer.from(JSON.stringify(payload), 'utf8');
  if (jsonBuffer.length > MAX_BUNDLE_JSON_BYTES) {
    throw new AppError(ERROR_CODES.INVALID_REQUEST, 'Encoded update bundle exceeds size limit.');
  }
  const bundleBuffer = zlib.gzipSync(jsonBuffer, { level: 9 });
  if (bundleBuffer.length > MAX_BUNDLE_GZ_BYTES) {
    throw new AppError(ERROR_CODES.INVALID_REQUEST, 'Compressed update bundle exceeds size limit.');
  }
  return {
    bundleBuffer,
    sha256: sha256Hex(bundleBuffer),
    fileName: `${PLUGIN_NAME}-v${parsedVersion.normalized}.bundle.gz`,
    version: parsedVersion.normalized,
  };
}

/**
 * 校验并解码 gzip JSON 发布包（先验证整包 SHA-256，再解压并逐文件校验路径白名单、必需文件与哈希）。
 *
 * @param {Buffer | Uint8Array} rawGzBuffer
 * @param {{ expectedVersion?: string, expectedSha256?: string }} [options]
 * @returns {{ version: string, files: Array<{ path: string, buffer: Buffer, sha256: string, mode: number }> }}
 */
export function decodeAndValidateReleaseBundle(rawGzBuffer, { expectedVersion, expectedSha256 } = {}) {
  const gzBuffer = Buffer.isBuffer(rawGzBuffer) ? rawGzBuffer : Buffer.from(rawGzBuffer);
  if (gzBuffer.length === 0) {
    throw new AppError(ERROR_CODES.INVALID_REQUEST, 'Update bundle is empty.');
  }
  if (gzBuffer.length > MAX_BUNDLE_GZ_BYTES) {
    throw new AppError(ERROR_CODES.INVALID_REQUEST, 'Update bundle exceeds maximum compressed size.');
  }
  if (expectedSha256 !== undefined && expectedSha256 !== null) {
    const cleanExpected = String(expectedSha256).trim().toLowerCase();
    if (!SHA256_HEX_PATTERN.test(cleanExpected)) {
      throw new AppError(ERROR_CODES.INVALID_REQUEST, 'Expected bundle SHA-256 checksum is invalid.');
    }
    const actualSha = sha256Hex(gzBuffer);
    if (actualSha !== cleanExpected) {
      throw new AppError(
        ERROR_CODES.INVALID_REQUEST,
        `Update bundle SHA-256 mismatch (expected ${cleanExpected.slice(0, 12)}, got ${actualSha.slice(0, 12)}).`,
      );
    }
  }

  let jsonBuffer;
  try {
    jsonBuffer = zlib.gunzipSync(gzBuffer, { maxOutputLength: MAX_BUNDLE_JSON_BYTES });
  } catch (error) {
    throw new AppError(ERROR_CODES.INVALID_REQUEST, `Failed to decompress update bundle: ${error?.message ?? error}`);
  }

  let payload;
  try {
    payload = JSON.parse(jsonBuffer.toString('utf8'));
  } catch {
    throw new AppError(ERROR_CODES.INVALID_REQUEST, 'Update bundle payload is not valid JSON.');
  }

  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new AppError(ERROR_CODES.INVALID_REQUEST, 'Update bundle payload must be a JSON object.');
  }
  if (payload.formatVersion !== PLUGIN_UPDATE_BUNDLE_FORMAT_VERSION) {
    throw new AppError(ERROR_CODES.INVALID_REQUEST, `Unsupported update bundle formatVersion: ${payload.formatVersion}`);
  }
  if (payload.name !== PLUGIN_NAME) {
    throw new AppError(ERROR_CODES.INVALID_REQUEST, `Unexpected plugin name in bundle: ${payload.name}`);
  }
  const parsedVersion = parseSemVer(payload.version);
  if (!parsedVersion) {
    throw new AppError(ERROR_CODES.INVALID_REQUEST, `Invalid version in bundle: ${payload.version}`);
  }
  if (expectedVersion !== undefined && expectedVersion !== null) {
    const parsedExpected = parseSemVer(String(expectedVersion));
    if (!parsedExpected || parsedExpected.normalized !== parsedVersion.normalized) {
      throw new AppError(
        ERROR_CODES.INVALID_REQUEST,
        `Bundle version ${parsedVersion.normalized} does not match expected version ${expectedVersion}.`,
      );
    }
  }
  if (!Array.isArray(payload.files) || payload.files.length === 0) {
    throw new AppError(ERROR_CODES.INVALID_REQUEST, 'Update bundle contains no files.');
  }

  const seenPaths = new Set();
  const decodedFiles = [];
  for (const entry of payload.files) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new AppError(ERROR_CODES.INVALID_REQUEST, 'Invalid file entry in update bundle.');
    }
    const safePath = assertSafeBundleRelativePath(entry.path);
    if (seenPaths.has(safePath)) {
      throw new AppError(ERROR_CODES.INVALID_REQUEST, `Duplicate file entry in update bundle: ${safePath}`);
    }
    seenPaths.add(safePath);

    if (typeof entry.contentBase64 !== 'string' || typeof entry.sha256 !== 'string') {
      throw new AppError(ERROR_CODES.INVALID_REQUEST, `Missing file content or checksum for ${safePath}`);
    }
    const expectedFileSha = entry.sha256.trim().toLowerCase();
    if (!SHA256_HEX_PATTERN.test(expectedFileSha)) {
      throw new AppError(ERROR_CODES.INVALID_REQUEST, `Invalid file SHA-256 for ${safePath}`);
    }
    const buffer = Buffer.from(entry.contentBase64, 'base64');
    const actualFileSha = sha256Hex(buffer);
    if (actualFileSha !== expectedFileSha) {
      throw new AppError(ERROR_CODES.INVALID_REQUEST, `File SHA-256 mismatch for ${safePath}`);
    }
    decodedFiles.push({
      path: safePath,
      buffer,
      sha256: actualFileSha,
      mode: entry.mode === 0o755 ? 0o755 : 0o644,
    });
  }

  for (const requiredRel of REQUIRED_RUNTIME_FILES) {
    if (!seenPaths.has(requiredRel)) {
      throw new AppError(ERROR_CODES.INVALID_REQUEST, `Update bundle is missing required file: ${requiredRel}`);
    }
  }

  const pluginJsonEntry = decodedFiles.find((f) => f.path === 'plugin.json');
  let manifest;
  try {
    manifest = JSON.parse(pluginJsonEntry.buffer.toString('utf8'));
  } catch {
    throw new AppError(ERROR_CODES.INVALID_REQUEST, 'Bundle plugin.json is not valid JSON.');
  }
  if (!manifest || manifest.name !== PLUGIN_NAME) {
    throw new AppError(ERROR_CODES.INVALID_REQUEST, 'Bundle plugin.json name mismatch.');
  }

  return {
    version: parsedVersion.normalized,
    files: decodedFiles,
  };
}

function combineSignals(parentSignal, timeoutMs) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!parentSignal) {
    return timeoutSignal;
  }
  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any([parentSignal, timeoutSignal]);
  }
  const controller = new AbortController();
  const onAbort = () => controller.abort(parentSignal.reason ?? timeoutSignal.reason);
  if (parentSignal.aborted) {
    controller.abort(parentSignal.reason);
    return controller.signal;
  }
  parentSignal.addEventListener('abort', onAbort, { once: true });
  timeoutSignal.addEventListener('abort', onAbort, { once: true });
  return controller.signal;
}

async function readResponseBufferLimited(response, maxBytes) {
  const contentLengthHeader = response.headers?.get?.('content-length');
  if (contentLengthHeader) {
    const declared = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new AppError(ERROR_CODES.INVALID_REQUEST, `Download exceeds size limit (${declared} bytes).`);
    }
  }
  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = Buffer.from(value);
        total += chunk.length;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new AppError(ERROR_CODES.INVALID_REQUEST, `Download exceeds size limit (${maxBytes} bytes).`);
        }
        chunks.push(chunk);
      }
      return Buffer.concat(chunks, total);
    } finally {
      reader.releaseLock?.();
    }
  }
  const arrayBuf = await response.arrayBuffer();
  const buffer = Buffer.from(arrayBuf);
  if (buffer.length > maxBytes) {
    throw new AppError(ERROR_CODES.INVALID_REQUEST, `Download exceeds size limit (${maxBytes} bytes).`);
  }
  return buffer;
}

function isAllowedDownloadUrl(rawUrl, repo) {
  if (typeof rawUrl !== 'string' || !repo) {
    return false;
  }
  try {
    const parsed = new URL(rawUrl);
    const expectedPrefix = `/${repo.owner}/${repo.repo}/releases/download/`.toLowerCase();
    return (
      parsed.protocol === 'https:'
      && parsed.hostname === 'github.com'
      && !parsed.port
      && !parsed.username
      && !parsed.password
      && parsed.pathname.toLowerCase().startsWith(expectedPrefix)
    );
  } catch {
    return false;
  }
}

async function copyTreeCopy(srcDir, dstDir, { skipPanelBin = false } = {}) {
  await fsp.mkdir(dstDir, { recursive: true });
  const entries = await fsp.readdir(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === '.sidecar.pid') continue;
    if (skipPanelBin && entry.name === 'bin') continue;
    if (entry.isSymbolicLink()) continue;
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      await copyTreeCopy(srcPath, dstPath, { skipPanelBin: false });
    } else if (entry.isFile()) {
      await fsp.copyFile(srcPath, dstPath);
    }
  }
}

async function writeFileWithRetry(filePath, buffer, mode, platform) {
  const retryDelays = platform === 'win32' ? [80, 180, 320, 500, 800] : [80];
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  for (let attempt = 0; attempt <= retryDelays.length; attempt += 1) {
    try {
      await fsp.writeFile(filePath, buffer);
      if (platform !== 'win32' && mode) {
        await fsp.chmod(filePath, mode).catch(() => {});
      }
      return;
    } catch (error) {
      const retryable = error?.code === 'EBUSY' || error?.code === 'EPERM' || error?.code === 'EACCES';
      if (!retryable || attempt >= retryDelays.length) {
        throw error;
      }
      await delay(retryDelays[attempt]);
    }
  }
}

async function pruneUnexpectedEntries(rootDir, expectedSet, relPrefix, { preservePanelBin = false } = {}) {
  let entries;
  try {
    entries = await fsp.readdir(rootDir, { withFileTypes: true });
  } catch (error) {
    if (isMissingFsError(error)) return;
    throw error;
  }
  for (const entry of entries) {
    if (entry.name === '.sidecar.pid') continue;
    const relPath = `${relPrefix}/${entry.name}`;
    if (preservePanelBin && relPath === 'sidecars/panel/bin') continue;
    const absPath = path.join(rootDir, entry.name);
    if (entry.isDirectory() && !entry.isSymbolicLink()) {
      const hasExpectedChild = [...expectedSet].some((p) => p.startsWith(`${relPath}/`));
      if (!hasExpectedChild) {
        await fsp.rm(absPath, { recursive: true, force: true });
      } else {
        await pruneUnexpectedEntries(absPath, expectedSet, relPath, { preservePanelBin: false });
      }
    } else if (!expectedSet.has(relPath)) {
      await fsp.rm(absPath, { force: true });
    }
  }
}

async function restoreRuntimeBackup(backupDir, targetRootDir, platform) {
  const backupPluginJson = path.join(backupDir, 'plugin.json');
  const backupSlotsJson = path.join(backupDir, 'powertools-slots.json');
  const backupAssets = path.join(backupDir, 'assets');
  const backupPanel = path.join(backupDir, 'sidecars', 'panel');

  const expectedRestore = new Set(['plugin.json']);
  const collectExpected = async (dir, prefix) => {
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const rel = `${prefix}/${entry.name}`;
      if (entry.isDirectory()) {
        await collectExpected(path.join(dir, entry.name), rel);
      } else {
        expectedRestore.add(rel);
      }
    }
  };
  await collectExpected(backupAssets, 'assets');
  await collectExpected(backupPanel, 'sidecars/panel');

  const copyBack = async (srcDir, dstDir) => {
    let entries;
    try {
      entries = await fsp.readdir(srcDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const src = path.join(srcDir, entry.name);
      const dst = path.join(dstDir, entry.name);
      if (entry.isDirectory()) {
        await copyBack(src, dst);
      } else if (entry.isFile()) {
        const buf = await fsp.readFile(src);
        const stat = await fsp.stat(src);
        await writeFileWithRetry(dst, buf, (stat.mode & 0o111) !== 0 ? 0o755 : 0o644, platform);
      }
    }
  };

  await copyBack(backupAssets, path.join(targetRootDir, 'assets'));
  await copyBack(backupPanel, path.join(targetRootDir, 'sidecars', 'panel'));
  try {
    const slotsBuf = await fsp.readFile(backupSlotsJson);
    await writeFileWithRetry(path.join(targetRootDir, 'powertools-slots.json'), slotsBuf, 0o644, platform);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      await fsp.rm(path.join(targetRootDir, 'powertools-slots.json'), { force: true }).catch(() => {});
    }
  }
  try {
    const manifestBuf = await fsp.readFile(backupPluginJson);
    await writeFileWithRetry(path.join(targetRootDir, 'plugin.json'), manifestBuf, 0o644, platform);
  } catch {
    // 忽略缺少备份 plugin.json 的边界情形
  }
  await pruneUnexpectedEntries(path.join(targetRootDir, 'assets'), expectedRestore, 'assets');
  await pruneUnexpectedEntries(
    path.join(targetRootDir, 'sidecars', 'panel'),
    expectedRestore,
    'sidecars/panel',
    { preservePanelBin: true },
  );
}

/**
 * 创建 Git Graph（`antigravity-git-worktree`）GitHub Releases 自更新控制器。
 * 仅跟踪稳定 `vX.Y.Z` 标签；开发软链接或 Git 检出目录仅检查不覆写。
 *
 * @param {{
 *   pluginRootDir: string,
 *   env?: NodeJS.ProcessEnv,
 *   fetchFn?: typeof globalThis.fetch,
 *   nowFn?: () => number,
 *   platform?: string,
 *   arch?: string,
 *   ttlMs?: number,
 *   bootId?: string,
 *   isStandalone?: boolean,
 *   onBeforeReplaceNativeBinary?: () => Promise<void> | void,
 *   onAfterUpdateApplied?: (result: object) => Promise<void> | void,
 * }} options
 */
export function createPluginUpdater({
  pluginRootDir,
  env = process.env,
  fetchFn = globalThis.fetch,
  nowFn = Date.now,
  platform = process.platform,
  arch = process.arch,
  ttlMs = DEFAULT_UPDATE_CHECK_TTL_MS,
  bootId = randomBytes(6).toString('hex'),
  isStandalone = false,
  onBeforeReplaceNativeBinary,
  onAfterUpdateApplied,
}) {
  let cachedStatus = null;
  let cachedAtMs = 0;
  let inflightCheck = null;
  let applyingPromise = null;

  const detectInstallInfo = async () => {
    let manifest = {};
    try {
      const raw = await fsp.readFile(path.join(pluginRootDir, 'plugin.json'), 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        manifest = parsed;
      }
    } catch {
      manifest = {};
    }

    const parsedCurrent = parseSemVer(manifest.version);
    const currentVersion = parsedCurrent ? parsedCurrent.normalized : (typeof manifest.version === 'string' ? manifest.version.trim() : '0.0.0');

    let isSymlink = false;
    try {
      const stat = await fsp.lstat(pluginRootDir);
      isSymlink = stat.isSymbolicLink();
    } catch {
      isSymlink = false;
    }

    let isGitCheckout = false;
    try {
      await fsp.access(path.join(pluginRootDir, '.git'));
      isGitCheckout = true;
    } catch {
      isGitCheckout = false;
    }

    const repo = parseGitHubRepoSpec(env?.AG_PLUGIN_UPDATE_REPO)
      ?? parseGitHubRepoSpec(manifest.updateRepository)
      ?? parseGitHubRepoSpec(manifest.repository);

    return {
      currentVersion,
      repo,
      isSymlink,
      isGitCheckout,
      isLinkedInstall: isSymlink || isGitCheckout,
    };
  };

  const makeBaseResult = (info, overrides = {}) => ({
    status: 'idle',
    currentVersion: info.currentVersion,
    latestVersion: null,
    releaseTag: null,
    releaseUrl: null,
    releaseNotes: '',
    publishedAt: null,
    repo: info.repo?.slug ?? null,
    isLinkedInstall: info.isLinkedInstall,
    canInstall: false,
    installBlockedReason: null,
    bundleAsset: null,
    checksumUrl: null,
    nativeAsset: null,
    errorMessage: null,
    bootId,
    checkedAt: nowFn(),
    ...overrides,
  });

  const buildReleaseResult = ({ info, releaseTag, releaseNotes = '', publishedAt = null, bundleAsset = null, checksumUrl = null, nativeAsset = null }) => {
    const version = releaseTag.slice(1);
    const releaseUrl = `${info.repo.url}/releases/tag/${encodeURIComponent(releaseTag)}`;
    const cmp = compareSemVer(version, info.currentVersion);
    if (cmp === null) {
      return makeBaseResult(info, {
        status: 'unsupported-release',
        latestVersion: version,
        releaseTag,
        releaseUrl,
      });
    }
    if (cmp <= 0) {
      return makeBaseResult(info, {
        status: 'current',
        latestVersion: version,
        releaseTag,
        releaseUrl,
        releaseNotes,
        publishedAt,
      });
    }
    const hasVerifiableBundle = Boolean(bundleAsset && (bundleAsset.sha256 || checksumUrl));
    const installBlockedReason = info.isLinkedInstall
      ? 'linked-install'
      : (!hasVerifiableBundle ? 'missing-bundle' : null);
    return makeBaseResult(info, {
      status: 'available',
      latestVersion: version,
      releaseTag,
      releaseUrl,
      releaseNotes,
      publishedAt,
      bundleAsset,
      checksumUrl,
      nativeAsset,
      installBlockedReason,
      canInstall: installBlockedReason === null,
    });
  };

  const checkViaWebRedirectFallback = async (info, signal) => {
    const latestWebUrl = `${info.repo.url}/releases/latest`;
    const headRes = await fetchFn(latestWebUrl, {
      method: 'HEAD',
      redirect: 'manual',
      headers: { 'User-Agent': `${PLUGIN_NAME}/${info.currentVersion}` },
      signal: combineSignals(signal, CHECK_REQUEST_TIMEOUT_MS),
    });
    if (headRes.status === 404) {
      return makeBaseResult(info, { status: 'no-release' });
    }
    const location = headRes.headers?.get?.('location');
    if (!location || headRes.status < 300 || headRes.status >= 400) {
      return null;
    }
    let resolved;
    try {
      resolved = new URL(location, latestWebUrl);
    } catch {
      return null;
    }
    if (resolved.protocol !== 'https:' || resolved.hostname !== 'github.com' || resolved.port) {
      return null;
    }
    const cleanPath = resolved.pathname.replace(/\/+$/, '');
    if (cleanPath.toLowerCase() === `/${info.repo.owner}/${info.repo.repo}/releases`.toLowerCase()) {
      return makeBaseResult(info, { status: 'no-release' });
    }
    const tagMatch = /^\/([^/]+)\/([^/]+)\/releases\/tag\/([^/]+)$/.exec(cleanPath);
    if (!tagMatch) {
      return null;
    }
    if (
      tagMatch[1].toLowerCase() !== info.repo.owner.toLowerCase()
      || tagMatch[2].toLowerCase() !== info.repo.repo.toLowerCase()
    ) {
      return null;
    }
    const releaseTag = decodeURIComponent(tagMatch[3]);
    if (!STABLE_TAG_PATTERN.test(releaseTag)) {
      return makeBaseResult(info, {
        status: 'unsupported-release',
        releaseTag,
        releaseUrl: `${info.repo.url}/releases/tag/${encodeURIComponent(releaseTag)}`,
      });
    }
    const version = releaseTag.slice(1);
    const cmp = compareSemVer(version, info.currentVersion);
    if (cmp !== null && cmp <= 0) {
      return buildReleaseResult({ info, releaseTag });
    }

    const baseDownload = `${info.repo.url}/releases/download/${encodeURIComponent(releaseTag)}/`;
    const bundleName = `${PLUGIN_NAME}-v${version}.bundle.gz`;
    const bundleUrl = `${baseDownload}${encodeURIComponent(bundleName)}`;
    const checksumUrl = `${baseDownload}SHA256SUMS.txt`;

    const checkHeadOk = async (targetUrl) => {
      try {
        const res = await fetchFn(targetUrl, {
          method: 'HEAD',
          redirect: 'follow',
          headers: { 'User-Agent': `${PLUGIN_NAME}/${info.currentVersion}` },
          signal: combineSignals(signal, CHECK_REQUEST_TIMEOUT_MS),
        });
        return res.status >= 200 && res.status < 300;
      } catch {
        return false;
      }
    };

    const [hasBundle, hasChecksum] = await Promise.all([
      checkHeadOk(bundleUrl),
      checkHeadOk(checksumUrl),
    ]);
    const nativeName = resolvePlatformNativeAssetName(platform, arch);
    const nativeUrl = nativeName ? `${baseDownload}${encodeURIComponent(nativeName)}` : null;
    const hasNative = nativeUrl ? await checkHeadOk(nativeUrl) : false;

    return buildReleaseResult({
      info,
      releaseTag,
      bundleAsset: hasBundle ? { name: bundleName, url: bundleUrl, sha256: null } : null,
      checksumUrl: hasChecksum ? checksumUrl : null,
      nativeAsset: hasNative ? { name: nativeName, url: nativeUrl, sha256: null } : null,
    });
  };

  const performCheck = async (signal) => {
    const info = await detectInstallInfo();
    if (!info.repo) {
      return makeBaseResult(info, { status: 'unconfigured' });
    }
    if (typeof fetchFn !== 'function') {
      return makeBaseResult(info, {
        status: 'error',
        errorMessage: 'Fetch API is unavailable in this Node.js runtime.',
      });
    }

    const apiUrl = `https://api.github.com/repos/${info.repo.owner}/${info.repo.repo}/releases/latest`;
    let response;
    try {
      response = await fetchFn(apiUrl, {
        method: 'GET',
        redirect: 'error',
        headers: {
          Accept: 'application/vnd.github+json',
          'User-Agent': `${PLUGIN_NAME}/${info.currentVersion}`,
        },
        signal: combineSignals(signal, CHECK_REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      return makeBaseResult(info, {
        status: 'error',
        errorMessage: String(error?.message || error || 'Network error'),
      });
    }

    if (response.status === 404) {
      return makeBaseResult(info, { status: 'no-release' });
    }
    if (response.status === 403 || response.status === 429) {
      try {
        const fallback = await checkViaWebRedirectFallback(info, signal);
        if (fallback) {
          return fallback;
        }
      } catch {
        // 回退探测失败时如实上报 rate-limited
      }
      return makeBaseResult(info, { status: 'rate-limited' });
    }
    if (response.status !== 200) {
      return makeBaseResult(info, {
        status: 'error',
        errorMessage: `GitHub Releases returned HTTP ${response.status}.`,
      });
    }

    let payload;
    try {
      const bodyBuf = await readResponseBufferLimited(response, MAX_RELEASE_API_BYTES);
      payload = JSON.parse(bodyBuf.toString('utf8'));
    } catch (error) {
      return makeBaseResult(info, {
        status: 'error',
        errorMessage: String(error?.message || 'Invalid release response payload.'),
      });
    }

    const releaseTag = typeof payload?.tag_name === 'string' ? payload.tag_name.trim() : '';
    if (!releaseTag || payload?.draft || payload?.prerelease || !STABLE_TAG_PATTERN.test(releaseTag)) {
      return makeBaseResult(info, {
        status: 'unsupported-release',
        releaseTag: releaseTag || null,
        releaseUrl: typeof payload?.html_url === 'string' ? payload.html_url : null,
      });
    }

    const version = releaseTag.slice(1);
    const assets = Array.isArray(payload.assets) ? payload.assets : [];
    const expectedBundleName = `${PLUGIN_NAME}-v${version}.bundle.gz`;
    const findUploadedAsset = (name) => assets.find((item) => (
      item
      && item.name === name
      && (item.state === undefined || item.state === 'uploaded')
      && isAllowedDownloadUrl(item.browser_download_url, info.repo)
    )) ?? null;
    const extractDigest = (asset) => {
      const m = /^sha256:([a-f0-9]{64})$/i.exec(String(asset?.digest ?? ''));
      return m ? m[1].toLowerCase() : null;
    };

    const rawBundle = findUploadedAsset(expectedBundleName);
    const rawChecksum = findUploadedAsset('SHA256SUMS.txt');
    const nativeName = resolvePlatformNativeAssetName(platform, arch);
    const rawNative = nativeName ? findUploadedAsset(nativeName) : null;

    return buildReleaseResult({
      info,
      releaseTag,
      releaseNotes: typeof payload.body === 'string' ? payload.body.slice(0, 12_000) : '',
      publishedAt: typeof payload.published_at === 'string' ? payload.published_at : null,
      bundleAsset: rawBundle
        ? {
            name: expectedBundleName,
            url: rawBundle.browser_download_url,
            sha256: extractDigest(rawBundle),
          }
        : null,
      checksumUrl: rawChecksum ? rawChecksum.browser_download_url : null,
      nativeAsset: rawNative
        ? {
            name: nativeName,
            url: rawNative.browser_download_url,
            sha256: extractDigest(rawNative),
          }
        : null,
    });
  };

  const checkForUpdate = async ({ forceRefresh = false, signal } = {}) => {
    const now = nowFn();
    if (!forceRefresh && cachedStatus && ttlMs > 0 && now - cachedAtMs < ttlMs) {
      return cachedStatus;
    }
    if (inflightCheck) {
      return inflightCheck;
    }
    const promise = performCheck(signal)
      .then((result) => {
        cachedStatus = result;
        cachedAtMs = nowFn();
        return result;
      })
      .finally(() => {
        if (inflightCheck === promise) {
          inflightCheck = null;
        }
      });
    inflightCheck = promise;
    return promise;
  };

  const downloadVerifiedBuffer = async (url, maxBytes, signal) => {
    const res = await fetchFn(url, {
      method: 'GET',
      redirect: 'follow',
      headers: { 'User-Agent': `${PLUGIN_NAME}/updater` },
      signal: combineSignals(signal, DOWNLOAD_REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) {
      throw new AppError(ERROR_CODES.GIT_ERROR, `Download failed with HTTP ${res.status}: ${url}`);
    }
    return readResponseBufferLimited(res, maxBytes);
  };

  const runApplyUpdate = async ({ expectedVersion, signal } = {}) => {
    const info = await detectInstallInfo();
    if (info.isLinkedInstall) {
      throw new AppError(
        ERROR_CODES.INVALID_REQUEST,
        'Cannot self-update a linked or git checkout installation. Pull and reinstall from source instead.',
        { statusCode: 409 },
      );
    }

    const latest = await checkForUpdate({ forceRefresh: true, signal });
    if (latest.status !== 'available') {
      throw new AppError(
        ERROR_CODES.INVALID_REQUEST,
        `No installable update available (status: ${latest.status}).`,
        { statusCode: 409 },
      );
    }
    if (expectedVersion !== undefined && expectedVersion !== null && String(expectedVersion).trim() !== '') {
      const parsedExpected = parseSemVer(String(expectedVersion));
      if (!parsedExpected || parsedExpected.normalized !== latest.latestVersion) {
        throw new AppError(
          ERROR_CODES.INVALID_REQUEST,
          `Requested version ${expectedVersion} does not match latest release ${latest.latestVersion}.`,
          { statusCode: 409 },
        );
      }
    }
    if (!latest.canInstall || !latest.bundleAsset?.url) {
      throw new AppError(
        ERROR_CODES.INVALID_REQUEST,
        `Latest release ${latest.releaseTag} cannot be auto-installed (${latest.installBlockedReason ?? 'missing-bundle'}).`,
        { statusCode: 409 },
      );
    }
    if (!isAllowedDownloadUrl(latest.bundleAsset.url, info.repo)) {
      throw new AppError(ERROR_CODES.INVALID_REQUEST, 'Untrusted update bundle download URL.');
    }

    let checksums = new Map();
    if (latest.checksumUrl) {
      if (!isAllowedDownloadUrl(latest.checksumUrl, info.repo)) {
        throw new AppError(ERROR_CODES.INVALID_REQUEST, 'Untrusted checksum download URL.');
      }
      const checksumBuf = await downloadVerifiedBuffer(latest.checksumUrl, MAX_CHECKSUM_BYTES, signal);
      checksums = parseSha256Sums(checksumBuf.toString('utf8'));
    }

    const expectedBundleSha256 = latest.bundleAsset.sha256 || checksums.get(latest.bundleAsset.name) || null;
    if (!expectedBundleSha256) {
      throw new AppError(ERROR_CODES.INVALID_REQUEST, 'Missing SHA-256 checksum for update bundle.');
    }

    const bundleGzBuffer = await downloadVerifiedBuffer(latest.bundleAsset.url, MAX_BUNDLE_GZ_BYTES, signal);
    const decoded = decodeAndValidateReleaseBundle(bundleGzBuffer, {
      expectedVersion: latest.latestVersion,
      expectedSha256: expectedBundleSha256,
    });

    const nonce = randomBytes(6).toString('hex');
    const stageDir = path.join(os.tmpdir(), `ag-git-worktree-stage-${nonce}`);
    const backupDir = path.join(os.tmpdir(), `ag-git-worktree-backup-${nonce}`);
    let wroteLiveFiles = false;
    let nativeEngineUpdated = false;

    try {
      // 1. 解压到临时 staging 目录并校验前端资源装配语法，失败时绝不触碰线上安装目录
      for (const file of decoded.files) {
        const destPath = path.join(stageDir, ...file.path.split('/'));
        await fsp.mkdir(path.dirname(destPath), { recursive: true });
        await fsp.writeFile(destPath, file.buffer);
      }
      const stagePublicDir = path.join(stageDir, 'sidecars', 'panel', 'public');
      buildPanelAppBundle(stagePublicDir);
      buildPanelPageHtml(stagePublicDir);

      // 2. 可选下载并校验当前平台 Rust 加速二进制（失败仅忽略，不阻断插件主更新）
      let nativeBinaryBuffer = null;
      let nativeBinaryName = null;
      const skipNative = env?.AG_SKIP_NATIVE_BUILD === '1' || env?.AG_SKIP_NATIVE_BUILD === 'true';
      if (!skipNative && latest.nativeAsset?.url && latest.nativeAsset?.name) {
        const expectedNativeSha = latest.nativeAsset.sha256 || checksums.get(latest.nativeAsset.name) || null;
        if (expectedNativeSha && isAllowedDownloadUrl(latest.nativeAsset.url, info.repo)) {
          try {
            const candidateBuf = await downloadVerifiedBuffer(
              latest.nativeAsset.url,
              MAX_NATIVE_BINARY_BYTES,
              signal,
            );
            if (sha256Hex(candidateBuf) === expectedNativeSha.toLowerCase()) {
              nativeBinaryBuffer = candidateBuf;
              nativeBinaryName = latest.nativeAsset.name;
            }
          } catch {
            nativeBinaryBuffer = null;
            nativeBinaryName = null;
          }
        }
      }

      // 3. 备份现有运行时文件（跳过 bin/ 与 .sidecar.pid）
      await fsp.mkdir(backupDir, { recursive: true });
      try {
        await fsp.copyFile(path.join(pluginRootDir, 'plugin.json'), path.join(backupDir, 'plugin.json'));
      } catch {
        // 允许旧目录缺少 plugin.json
      }
      try {
        await fsp.copyFile(
          path.join(pluginRootDir, 'powertools-slots.json'),
          path.join(backupDir, 'powertools-slots.json'),
        );
      } catch {
        // 允许旧目录缺少 powertools-slots.json
      }
      try {
        await copyTreeCopy(path.join(pluginRootDir, 'assets'), path.join(backupDir, 'assets'));
      } catch {
        // 允许缺少 assets/
      }
      try {
        await copyTreeCopy(
          path.join(pluginRootDir, 'sidecars', 'panel'),
          path.join(backupDir, 'sidecars', 'panel'),
          { skipPanelBin: true },
        );
      } catch {
        // 允许缺少 sidecars/panel/
      }

      // 4. 原地同步运行文件，plugin.json 最后写入作为完成标记
      wroteLiveFiles = true;
      const expectedPaths = new Set(decoded.files.map((f) => f.path));
      const nonManifestFiles = decoded.files.filter((f) => f.path !== 'plugin.json');
      const manifestFile = decoded.files.find((f) => f.path === 'plugin.json');

      for (const file of nonManifestFiles) {
        const destPath = path.join(pluginRootDir, ...file.path.split('/'));
        await writeFileWithRetry(destPath, file.buffer, file.mode, platform);
      }
      if (!expectedPaths.has('powertools-slots.json')) {
        await fsp.rm(path.join(pluginRootDir, 'powertools-slots.json'), { force: true }).catch(() => {});
      }
      await pruneUnexpectedEntries(path.join(pluginRootDir, 'assets'), expectedPaths, 'assets');
      await pruneUnexpectedEntries(
        path.join(pluginRootDir, 'sidecars', 'panel'),
        expectedPaths,
        'sidecars/panel',
        { preservePanelBin: true },
      );

      if (nativeBinaryBuffer && nativeBinaryName) {
        try {
          await onBeforeReplaceNativeBinary?.();
          if (platform === 'win32') {
            await delay(150);
          }
          const binPath = path.join(pluginRootDir, 'sidecars', 'panel', 'bin', nativeBinaryName);
          await writeFileWithRetry(binPath, nativeBinaryBuffer, 0o755, platform);
          nativeEngineUpdated = true;
        } catch {
          nativeEngineUpdated = false;
        }
      }

      if (manifestFile) {
        await writeFileWithRetry(path.join(pluginRootDir, 'plugin.json'), manifestFile.buffer, 0o644, platform);
      }
    } catch (error) {
      if (wroteLiveFiles) {
        await restoreRuntimeBackup(backupDir, pluginRootDir, platform).catch(() => {});
      }
      throw error instanceof AppError
        ? error
        : new AppError(ERROR_CODES.GIT_ERROR, `Plugin update failed: ${error?.message ?? error}`);
    } finally {
      await fsp.rm(stageDir, { recursive: true, force: true }).catch(() => {});
      await fsp.rm(backupDir, { recursive: true, force: true }).catch(() => {});
    }

    cachedStatus = null;
    cachedAtMs = 0;

    const restartScheduled = !isStandalone && typeof onAfterUpdateApplied === 'function';
    const result = {
      updated: true,
      fromVersion: info.currentVersion,
      toVersion: decoded.version,
      releaseTag: latest.releaseTag,
      releaseUrl: latest.releaseUrl,
      nativeEngineUpdated,
      restartScheduled,
      isStandalone: Boolean(isStandalone),
      bootId,
    };

    if (restartScheduled) {
      Promise.resolve(onAfterUpdateApplied(result)).catch(() => {});
    }

    return result;
  };

  const applyUpdate = async (params = {}) => {
    if (applyingPromise) {
      throw new AppError(ERROR_CODES.INVALID_REQUEST, 'Plugin update is already in progress.', {
        statusCode: 409,
      });
    }
    const promise = runApplyUpdate(params).finally(() => {
      if (applyingPromise === promise) {
        applyingPromise = null;
      }
    });
    applyingPromise = promise;
    return promise;
  };

  return {
    bootId,
    detectInstallInfo,
    checkForUpdate,
    applyUpdate,
  };
}
