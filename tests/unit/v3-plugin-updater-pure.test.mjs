import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import {
  PLUGIN_NAME,
  PLUGIN_UPDATE_BUNDLE_FORMAT_VERSION,
  assertSafeBundleRelativePath,
  collectRuntimeBundleFiles,
  compareSemVer,
  decodeAndValidateReleaseBundle,
  encodeReleaseBundle,
  parseGitHubRepoSpec,
  parseSemVer,
  parseSha256Sums,
  resolvePlatformNativeAssetName,
} from '../../sidecars/panel/backend/plugin-updater.mjs';
import { createApiClient } from '../../sidecars/panel/public/modules/api-client.js';
import { describeHeaderState } from '../../sidecars/panel/public/modules/header-view.js';
import { createTranslator } from '../../sidecars/panel/public/modules/i18n.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

test('plugin-updater: parseSemVer and compareSemVer handle stable, prerelease, v-prefix, and invalid values', () => {
  assert.deepEqual(parseSemVer('v0.1.0'), {
    major: '0',
    minor: '1',
    patch: '0',
    prerelease: [],
    normalized: '0.1.0',
  });
  assert.equal(parseSemVer('01.2.3'), null);
  assert.equal(parseSemVer('1.2.3-beta.01'), null);
  assert.equal(parseSemVer('not-a-version'), null);
  assert.equal(compareSemVer('v0.1.0', '0.2.0'), -1);
  assert.equal(compareSemVer('0.2.0', 'v0.2.0'), 0);
  assert.equal(compareSemVer('0.10.0', '0.2.9'), 1);
  assert.equal(compareSemVer('1.0.0-beta.2', '1.0.0'), -1);
  assert.equal(compareSemVer('1.0.0-beta.10', '1.0.0-beta.2'), 1);
  assert.equal(compareSemVer('bad', '1.0.0'), null);
});

test('plugin-updater: parseGitHubRepoSpec, parseSha256Sums, and resolvePlatformNativeAssetName', () => {
  assert.deepEqual(parseGitHubRepoSpec('Ive4/antigravity-git-worktree'), {
    owner: 'Ive4',
    repo: 'antigravity-git-worktree',
    slug: 'Ive4/antigravity-git-worktree',
    url: 'https://github.com/Ive4/antigravity-git-worktree',
  });
  assert.deepEqual(parseGitHubRepoSpec('https://github.com/Ive4/antigravity-git-worktree.git'), {
    owner: 'Ive4',
    repo: 'antigravity-git-worktree',
    slug: 'Ive4/antigravity-git-worktree',
    url: 'https://github.com/Ive4/antigravity-git-worktree',
  });
  assert.equal(parseGitHubRepoSpec('http://github.com/Ive4/repo'), null);
  assert.equal(parseGitHubRepoSpec('https://evil.example/Ive4/repo'), null);
  assert.equal(parseGitHubRepoSpec('https://github.com/Ive4/repo?foo=1'), null);
  assert.equal(parseGitHubRepoSpec('https://user:pass@github.com/Ive4/repo'), null);
  assert.equal(parseGitHubRepoSpec('../repo'), null);

  const hashA = 'a'.repeat(64);
  const hashB = 'B'.repeat(64);
  const sums = parseSha256Sums(
    `# comment\n${hashA}  release-assets/antigravity-git-worktree-v0.2.0.bundle.gz\n${hashB} *ag-git-engine-linux-x64\ninvalid line\n`,
  );
  assert.equal(sums.get('antigravity-git-worktree-v0.2.0.bundle.gz'), hashA);
  assert.equal(sums.get('ag-git-engine-linux-x64'), hashB.toLowerCase());
  assert.equal(sums.size, 2);

  assert.equal(resolvePlatformNativeAssetName('darwin', 'arm64'), 'ag-git-engine-darwin-arm64');
  assert.equal(resolvePlatformNativeAssetName('darwin', 'x64'), 'ag-git-engine-darwin-x64');
  assert.equal(resolvePlatformNativeAssetName('win32', 'x64'), 'ag-git-engine-win32-x64.exe');
  assert.equal(resolvePlatformNativeAssetName('linux', 'x64'), 'ag-git-engine-linux-x64');
  assert.equal(resolvePlatformNativeAssetName('linux', 'arm64'), null);
});

test('plugin-updater: assertSafeBundleRelativePath strictly enforces runtime whitelist', () => {
  assert.equal(assertSafeBundleRelativePath('plugin.json'), 'plugin.json');
  assert.equal(assertSafeBundleRelativePath('assets/logo.svg'), 'assets/logo.svg');
  assert.equal(assertSafeBundleRelativePath('sidecars/panel/main.mjs'), 'sidecars/panel/main.mjs');
  assert.equal(assertSafeBundleRelativePath('sidecars/panel/public/app.js'), 'sidecars/panel/public/app.js');

  const rejected = [
    '',
    '/etc/passwd',
    '../plugin.json',
    'assets/../plugin.json',
    'assets\\logo.svg',
    'C:/plugin.json',
    'scripts/install.sh',
    'docs/spec.md',
    'README.md',
    'sidecars/panel/bin/ag-git-engine-linux-x64',
    'sidecars/panel/.sidecar.pid',
    'sidecars/panel/debug.log',
    'sidecars/panel/node_modules/x/index.js',
    'sidecars/panel/tmp/a.json',
    'assets/file\0name.svg',
    'assets/',
  ];
  for (const bad of rejected) {
    assert.throws(() => assertSafeBundleRelativePath(bad), `Expected rejection for path: ${bad}`);
  }
});

test('plugin-updater: collect, encode, decode round-trip with version override and corruption rejections', () => {
  const files = collectRuntimeBundleFiles(REPO_ROOT, { versionOverride: '0.2.0' });
  const paths = new Set(files.map((f) => f.path));
  assert.ok(paths.has('plugin.json'));
  assert.ok(paths.has('powertools-slots.json'));
  assert.ok(paths.has('assets/logo.svg'));
  assert.ok(paths.has('sidecars/panel/main.mjs'));
  assert.ok(paths.has('sidecars/panel/backend/plugin-updater.mjs'));
  assert.ok(!paths.has('sidecars/panel/.sidecar.pid'));
  assert.ok(![...paths].some((p) => p.startsWith('sidecars/panel/bin/')));
  assert.ok(![...paths].some((p) => p.startsWith('tests/') || p.startsWith('docs/') || p.startsWith('scripts/')));

  const encoded = encodeReleaseBundle({ version: '0.2.0', files, createdAt: '2026-12-26T00:00:00.000Z' });
  assert.equal(encoded.fileName, `${PLUGIN_NAME}-v0.2.0.bundle.gz`);

  const decoded = decodeAndValidateReleaseBundle(encoded.bundleBuffer, {
    expectedVersion: '0.2.0',
    expectedSha256: encoded.sha256,
  });
  assert.equal(decoded.version, '0.2.0');
  const manifest = JSON.parse(decoded.files.find((f) => f.path === 'plugin.json').buffer.toString('utf8'));
  assert.equal(manifest.version, '0.2.0');
  assert.equal(manifest.repository, 'https://github.com/Lynn-zy/antigravity-git-worktree');
  const panelPkg = JSON.parse(decoded.files.find((f) => f.path === 'sidecars/panel/package.json').buffer.toString('utf8'));
  assert.equal(panelPkg.version, '0.2.0');

  // Verify real repo plugin.json on disk stayed untouched at 0.1.0
  const diskManifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'plugin.json'), 'utf8'));
  assert.equal(diskManifest.version, '0.1.0');

  // Wrong outer SHA-256 rejected before gunzip
  assert.throws(() => decodeAndValidateReleaseBundle(encoded.bundleBuffer, {
    expectedVersion: '0.2.0',
    expectedSha256: '0'.repeat(64),
  }));

  // Missing required runtime file rejected
  const strippedPayload = {
    formatVersion: PLUGIN_UPDATE_BUNDLE_FORMAT_VERSION,
    name: PLUGIN_NAME,
    version: '0.2.0',
    files: files.filter((f) => f.path !== 'sidecars/panel/main.mjs'),
  };
  const strippedGz = zlib.gzipSync(Buffer.from(JSON.stringify(strippedPayload), 'utf8'));
  assert.throws(() => decodeAndValidateReleaseBundle(strippedGz, { expectedVersion: '0.2.0' }));

  // Per-file SHA-256 mismatch rejected
  const tamperedFiles = files.map((f) => (
    f.path === 'plugin.json' ? { ...f, sha256: 'f'.repeat(64) } : f
  ));
  const tamperedGz = zlib.gzipSync(Buffer.from(JSON.stringify({
    formatVersion: PLUGIN_UPDATE_BUNDLE_FORMAT_VERSION,
    name: PLUGIN_NAME,
    version: '0.2.0',
    files: tamperedFiles,
  }), 'utf8'));
  assert.throws(() => decodeAndValidateReleaseBundle(tamperedGz, { expectedVersion: '0.2.0' }));
});

test('header-view: describeHeaderState covers all pluginUpdateCard states cleanly', () => {
  const tZh = createTranslator('zh-CN');
  const tEn = createTranslator('en');
  const baseRepo = {
    id: 'repo-1',
    name: 'demo',
    worktreePath: '/tmp/demo',
    conversationWorktreePath: '/tmp/demo',
    isMainWorktree: true,
    branch: 'main',
    remotes: ['origin'],
  };

  const idle = describeHeaderState({ repositories: [baseRepo], activeRepo: baseRepo, t: tZh });
  assert.equal(idle.pluginUpdateCard.status, 'idle');
  assert.equal(idle.pluginUpdateCard.canInstall, false);
  assert.equal(idle.pluginUpdateCard.hasUpdate, false);

  const checking = describeHeaderState({
    repositories: [baseRepo],
    activeRepo: baseRepo,
    pluginUpdate: { status: 'current', currentVersion: '0.1.0', repo: 'Ive4/antigravity-git-worktree' },
    pluginUpdateChecking: true,
    t: tZh,
  });
  assert.equal(checking.pluginUpdateCard.status, 'checking');
  assert.equal(checking.pluginUpdateCard.checking, true);

  const current = describeHeaderState({
    repositories: [baseRepo],
    activeRepo: baseRepo,
    pluginUpdate: { status: 'current', currentVersion: '0.1.0', latestVersion: '0.1.0', repo: 'Ive4/antigravity-git-worktree' },
    t: tZh,
  });
  assert.equal(current.pluginUpdateCard.status, 'current');
  assert.equal(current.pluginUpdateCard.tone, 'success');
  assert.equal(current.pluginUpdateCard.versionLabel, 'v0.1.0');

  const avail = describeHeaderState({
    repositories: [baseRepo],
    activeRepo: baseRepo,
    pluginUpdate: {
      status: 'available',
      currentVersion: '0.1.0',
      latestVersion: '0.2.0',
      repo: 'Ive4/antigravity-git-worktree',
      canInstall: true,
      installBlockedReason: null,
    },
    t: tZh,
  });
  assert.equal(avail.pluginUpdateCard.status, 'available');
  assert.equal(avail.pluginUpdateCard.canInstall, true);
  assert.equal(avail.pluginUpdateCard.hasUpdate, true);
  assert.equal(avail.pluginUpdateCard.versionLabel, 'v0.1.0 → v0.2.0');
  assert.equal(avail.pluginUpdateCard.settingsTitle, tZh('pluginUpdate.settingsTitleAvailable', { version: 'v0.2.0' }));

  const availLinked = describeHeaderState({
    repositories: [baseRepo],
    activeRepo: baseRepo,
    pluginUpdate: {
      status: 'available',
      currentVersion: '0.1.0',
      latestVersion: '0.2.0',
      canInstall: false,
      installBlockedReason: 'linked-install',
    },
    t: tEn,
  });
  assert.equal(availLinked.pluginUpdateCard.canInstall, false);
  assert.equal(availLinked.pluginUpdateCard.hintText, tEn('pluginUpdate.hint.linkedInstall'));

  const availMissing = describeHeaderState({
    repositories: [baseRepo],
    activeRepo: baseRepo,
    pluginUpdate: {
      status: 'available',
      currentVersion: '0.1.0',
      latestVersion: '0.2.0',
      canInstall: false,
      installBlockedReason: 'missing-bundle',
    },
    t: tEn,
  });
  assert.equal(availMissing.pluginUpdateCard.hintText, tEn('pluginUpdate.hint.missingBundle'));

  const noRel = describeHeaderState({
    repositories: [baseRepo],
    activeRepo: baseRepo,
    pluginUpdate: { status: 'no-release', currentVersion: '0.1.0', repo: 'Ive4/antigravity-git-worktree' },
    t: tEn,
  });
  assert.equal(noRel.pluginUpdateCard.status, 'no-release');

  const rateLimited = describeHeaderState({
    repositories: [baseRepo],
    activeRepo: baseRepo,
    pluginUpdate: { status: 'rate-limited', currentVersion: '0.1.0', repo: 'Ive4/antigravity-git-worktree' },
    t: tEn,
  });
  assert.equal(rateLimited.pluginUpdateCard.status, 'rate-limited');
  assert.equal(rateLimited.pluginUpdateCard.tone, 'warning');

  const errState = describeHeaderState({
    repositories: [baseRepo],
    activeRepo: baseRepo,
    pluginUpdate: { status: 'error', currentVersion: '0.1.0', errorMessage: 'boom' },
    t: tEn,
  });
  assert.equal(errState.pluginUpdateCard.status, 'error');
  assert.match(errState.pluginUpdateCard.hintText, /boom/);

  const updating = describeHeaderState({
    repositories: [baseRepo],
    activeRepo: baseRepo,
    pluginUpdate: { status: 'available', currentVersion: '0.1.0', latestVersion: '0.2.0', canInstall: true },
    pluginUpdating: true,
    t: tZh,
  });
  assert.equal(updating.pluginUpdateCard.status, 'updating');
  assert.equal(updating.pluginUpdateCard.canInstall, false);
});

test('api-client: checkPluginUpdate and applyPluginUpdate POST to expected routes', async () => {
  const calls = [];
  const client = createApiClient({
    transport: async (url, init) => {
      calls.push({ url, method: init.method, body: JSON.parse(init.body) });
      return new Response(JSON.stringify({ ok: true, data: { status: 'current' } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    },
  });
  await client.checkPluginUpdate({ forceRefresh: true });
  await client.applyPluginUpdate({ expectedVersion: '0.2.0' });
  assert.deepEqual(calls, [
    { url: '/api/plugin/update/check', method: 'POST', body: { forceRefresh: true } },
    { url: '/api/plugin/update/apply', method: 'POST', body: { expectedVersion: '0.2.0' } },
  ]);
});

test('build-release-bundle.mjs CLI writes verified bundle and sha256 sidecar into output dir', (t) => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-bundle-cli-'));
  t.after(() => fs.rmSync(outDir, { recursive: true, force: true }));

  execFileSync(
    process.execPath,
    [path.join(REPO_ROOT, 'scripts', 'build-release-bundle.mjs'), '--version', '0.3.0', '--out', outDir],
    { encoding: 'utf8' },
  );

  const bundlePath = path.join(outDir, `${PLUGIN_NAME}-v0.3.0.bundle.gz`);
  const shaPath = `${bundlePath}.sha256`;
  assert.ok(fs.existsSync(bundlePath));
  assert.ok(fs.existsSync(shaPath));

  const buf = fs.readFileSync(bundlePath);
  const actualSha = createHash('sha256').update(buf).digest('hex');
  const shaLine = fs.readFileSync(shaPath, 'utf8').trim();
  assert.equal(shaLine, `${actualSha}  ${PLUGIN_NAME}-v0.3.0.bundle.gz`);

  const decoded = decodeAndValidateReleaseBundle(buf, { expectedVersion: '0.3.0', expectedSha256: actualSha });
  assert.equal(decoded.version, '0.3.0');
});
