import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { API_ROUTES } from '../../sidecars/panel/backend/api-router.mjs';
import {
  PLUGIN_NAME,
  collectRuntimeBundleFiles,
  createPluginUpdater,
  encodeReleaseBundle,
  resolvePlatformNativeAssetName,
} from '../../sidecars/panel/backend/plugin-updater.mjs';
import { startStandaloneServer } from '../../sidecars/panel/main.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

const sha256Hex = (buf) => createHash('sha256').update(buf).digest('hex');

const writeTempPluginInstall = (rootDir, version = '0.1.0') => {
  const files = collectRuntimeBundleFiles(REPO_ROOT, { versionOverride: version });
  for (const file of files) {
    const dest = path.join(rootDir, ...file.path.split('/'));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, Buffer.from(file.contentBase64, 'base64'));
  }
  fs.writeFileSync(path.join(rootDir, '.sidecar.pid'), '{"pid":99999,"startedAt":123}\n', 'utf8');
  fs.writeFileSync(path.join(rootDir, 'sidecars', 'panel', 'stale-old-file.mjs'), '// should be pruned\n', 'utf8');
};

const makeReleasePayload = ({
  repo = 'Ive4/antigravity-git-worktree',
  tag = 'v0.2.0',
  bundleName,
  bundleDigest = null,
  includeChecksum = true,
  nativeName = null,
  notes = 'Bug fixes\nPerformance improvements',
}) => {
  const base = `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}/`;
  const assets = [];
  if (bundleName) {
    assets.push({
      name: bundleName,
      state: 'uploaded',
      browser_download_url: `${base}${encodeURIComponent(bundleName)}`,
      digest: bundleDigest ? `sha256:${bundleDigest}` : undefined,
    });
  }
  if (includeChecksum) {
    assets.push({
      name: 'SHA256SUMS.txt',
      state: 'uploaded',
      browser_download_url: `${base}SHA256SUMS.txt`,
    });
  }
  if (nativeName) {
    assets.push({
      name: nativeName,
      state: 'uploaded',
      browser_download_url: `${base}${encodeURIComponent(nativeName)}`,
    });
  }
  return {
    tag_name: tag,
    draft: false,
    prerelease: false,
    body: notes,
    published_at: '2026-12-26T00:00:00Z',
    assets,
  };
};

test('plugin-updater integration: API_ROUTES exposes update check and apply endpoints', () => {
  assert.ok(API_ROUTES.includes('/api/plugin/update/check'));
  assert.ok(API_ROUTES.includes('/api/plugin/update/apply'));
});

test('plugin-updater integration: check handles 404, 403 redirect fallback, current, and available', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-upd-check-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  writeTempPluginInstall(tmpDir, '0.1.0');

  // 404 -> no-release
  const u404 = createPluginUpdater({
    pluginRootDir: tmpDir,
    fetchFn: async () => new Response('Not found', { status: 404 }),
  });
  const r404 = await u404.checkForUpdate({ forceRefresh: true });
  assert.equal(r404.status, 'no-release');
  assert.equal(r404.repo, 'Ive4/antigravity-git-worktree');

  // 403 -> web redirect fallback discovers v0.2.0 bundle and checksum
  const u403 = createPluginUpdater({
    pluginRootDir: tmpDir,
    platform: 'linux',
    arch: 'x64',
    fetchFn: async (url, opts) => {
      if (url.includes('api.github.com')) {
        return new Response('rate limit', { status: 403 });
      }
      if (opts?.method === 'HEAD' && url.endsWith('/releases/latest')) {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://github.com/Ive4/antigravity-git-worktree/releases/tag/v0.2.0' },
        });
      }
      if (opts?.method === 'HEAD' && url.includes('releases/download/v0.2.0/')) {
        return new Response(null, { status: 200 });
      }
      return new Response(null, { status: 404 });
    },
  });
  const r403 = await u403.checkForUpdate({ forceRefresh: true });
  assert.equal(r403.status, 'available');
  assert.equal(r403.latestVersion, '0.2.0');
  assert.equal(r403.canInstall, true);
  assert.equal(r403.nativeAsset?.name, 'ag-git-engine-linux-x64');

  // 200 same version -> current
  const uCur = createPluginUpdater({
    pluginRootDir: tmpDir,
    fetchFn: async () => new Response(JSON.stringify(makeReleasePayload({
      tag: 'v0.1.0',
      bundleName: `${PLUGIN_NAME}-v0.1.0.bundle.gz`,
    })), { status: 200, headers: { 'Content-Type': 'application/json' } }),
  });
  const rCur = await uCur.checkForUpdate({ forceRefresh: true });
  assert.equal(rCur.status, 'current');
  assert.equal(rCur.canInstall, false);
});

test('plugin-updater integration: applyUpdate verifies checksum, swaps files, prunes stale, preserves .sidecar.pid, syncs native binary, and fires hooks', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-upd-apply-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  writeTempPluginInstall(tmpDir, '0.1.0');

  const files = collectRuntimeBundleFiles(REPO_ROOT, { versionOverride: '0.2.0' });
  const extraBuf = Buffer.from('export const marker = "v0.2.0";\n', 'utf8');
  files.push({
    path: 'sidecars/panel/backend/new-v020-marker.mjs',
    contentBase64: extraBuf.toString('base64'),
    sha256: sha256Hex(extraBuf),
    mode: 0o644,
  });
  const encoded = encodeReleaseBundle({ version: '0.2.0', files });
  const nativeName = resolvePlatformNativeAssetName('linux', 'x64');
  const fakeNativeBuf = Buffer.from('#!/bin/sh\necho fake-engine\n', 'utf8');
  const fakeNativeSha = sha256Hex(fakeNativeBuf);
  const checksumText = `${encoded.sha256}  ${encoded.fileName}\n${fakeNativeSha}  ${nativeName}\n`;

  const events = [];
  const updater = createPluginUpdater({
    pluginRootDir: tmpDir,
    platform: 'linux',
    arch: 'x64',
    env: {},
    isStandalone: false,
    onBeforeReplaceNativeBinary: async () => { events.push('before-native'); },
    onAfterUpdateApplied: async (res) => { events.push(`after:${res.toVersion}`); },
    fetchFn: async (url) => {
      if (url.includes('api.github.com')) {
        return new Response(JSON.stringify(makeReleasePayload({
          tag: 'v0.2.0',
          bundleName: encoded.fileName,
          nativeName,
        })), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.endsWith('SHA256SUMS.txt')) {
        return new Response(checksumText, { status: 200 });
      }
      if (url.endsWith(encoded.fileName)) {
        return new Response(encoded.bundleBuffer, { status: 200 });
      }
      if (url.endsWith(nativeName)) {
        return new Response(fakeNativeBuf, { status: 200 });
      }
      return new Response('not found', { status: 404 });
    },
  });

  const result = await updater.applyUpdate({ expectedVersion: '0.2.0' });
  assert.equal(result.updated, true);
  assert.equal(result.fromVersion, '0.1.0');
  assert.equal(result.toVersion, '0.2.0');
  assert.equal(result.nativeEngineUpdated, true);
  assert.equal(result.restartScheduled, true);
  assert.deepEqual(events, ['before-native', 'after:0.2.0']);

  const newManifest = JSON.parse(fs.readFileSync(path.join(tmpDir, 'plugin.json'), 'utf8'));
  assert.equal(newManifest.version, '0.2.0');
  assert.ok(fs.existsSync(path.join(tmpDir, 'sidecars', 'panel', 'backend', 'new-v020-marker.mjs')));
  assert.equal(fs.existsSync(path.join(tmpDir, 'sidecars', 'panel', 'stale-old-file.mjs')), false);
  assert.ok(fs.existsSync(path.join(tmpDir, '.sidecar.pid')));
  assert.ok(fs.existsSync(path.join(tmpDir, 'sidecars', 'panel', 'bin', nativeName)));
});

test('plugin-updater integration: rejects tampered SHA-256 and broken JS bundle without mutating live install', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-upd-bad-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  writeTempPluginInstall(tmpDir, '0.1.0');

  const files = collectRuntimeBundleFiles(REPO_ROOT, { versionOverride: '0.2.0' });
  const encoded = encodeReleaseBundle({ version: '0.2.0', files });

  // 1) Tampered checksum
  const uTampered = createPluginUpdater({
    pluginRootDir: tmpDir,
    fetchFn: async (url) => {
      if (url.includes('api.github.com')) {
        return new Response(JSON.stringify(makeReleasePayload({
          tag: 'v0.2.0',
          bundleName: encoded.fileName,
        })), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.endsWith('SHA256SUMS.txt')) {
        return new Response(`${'0'.repeat(64)}  ${encoded.fileName}\n`, { status: 200 });
      }
      return new Response(encoded.bundleBuffer, { status: 200 });
    },
  });
  await assert.rejects(() => uTampered.applyUpdate({ expectedVersion: '0.2.0' }));
  assert.equal(JSON.parse(fs.readFileSync(path.join(tmpDir, 'plugin.json'), 'utf8')).version, '0.1.0');

  // 2) Valid checksum but broken JS syntax in app.js (fails public-bundle staging check)
  const brokenBuf = Buffer.from('export const broken = (;\n', 'utf8');
  const brokenFiles = files.map((f) => (
    f.path === 'sidecars/panel/public/app.js'
      ? { ...f, contentBase64: brokenBuf.toString('base64'), sha256: sha256Hex(brokenBuf) }
      : f
  ));
  const brokenEncoded = encodeReleaseBundle({ version: '0.2.0', files: brokenFiles });
  const uBroken = createPluginUpdater({
    pluginRootDir: tmpDir,
    fetchFn: async (url) => {
      if (url.includes('api.github.com')) {
        return new Response(JSON.stringify(makeReleasePayload({
          tag: 'v0.2.0',
          bundleName: brokenEncoded.fileName,
        })), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.endsWith('SHA256SUMS.txt')) {
        return new Response(`${brokenEncoded.sha256}  ${brokenEncoded.fileName}\n`, { status: 200 });
      }
      return new Response(brokenEncoded.bundleBuffer, { status: 200 });
    },
  });
  await assert.rejects(() => uBroken.applyUpdate({ expectedVersion: '0.2.0' }));
  assert.equal(JSON.parse(fs.readFileSync(path.join(tmpDir, 'plugin.json'), 'utf8')).version, '0.1.0');
  assert.ok(fs.existsSync(path.join(tmpDir, 'sidecars', 'panel', 'stale-old-file.mjs')));
});

test('plugin-updater integration: blocks applyUpdate on git checkout / symlink installs', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-upd-linked-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  writeTempPluginInstall(tmpDir, '0.1.0');
  fs.mkdirSync(path.join(tmpDir, '.git'));

  const updater = createPluginUpdater({
    pluginRootDir: tmpDir,
    fetchFn: async () => new Response(JSON.stringify(makeReleasePayload({
      tag: 'v0.2.0',
      bundleName: `${PLUGIN_NAME}-v0.2.0.bundle.gz`,
    })), { status: 200, headers: { 'Content-Type': 'application/json' } }),
  });
  const checked = await updater.checkForUpdate({ forceRefresh: true });
  assert.equal(checked.status, 'available');
  assert.equal(checked.isLinkedInstall, true);
  assert.equal(checked.canInstall, false);
  assert.equal(checked.installBlockedReason, 'linked-install');
  await assert.rejects(() => updater.applyUpdate({ expectedVersion: '0.2.0' }));
});

test('plugin-updater integration: standalone HTTP server serves real and mock fixture update routes', async (t) => {
  const server = await startStandaloneServer({
    port: 0,
    pluginUpdater: {
      checkForUpdate: async ({ forceRefresh }) => ({
        status: 'available',
        currentVersion: '0.1.0',
        latestVersion: '0.2.0',
        releaseTag: 'v0.2.0',
        releaseUrl: 'https://github.com/Ive4/antigravity-git-worktree/releases/tag/v0.2.0',
        releaseNotes: 'note',
        repo: 'Ive4/antigravity-git-worktree',
        isLinkedInstall: false,
        canInstall: true,
        installBlockedReason: null,
        bootId: `boot-${forceRefresh ? 'fresh' : 'cached'}`,
        checkedAt: 1234,
      }),
      applyUpdate: async ({ expectedVersion }) => ({
        updated: true,
        fromVersion: '0.1.0',
        toVersion: expectedVersion || '0.2.0',
        releaseTag: 'v0.2.0',
        nativeEngineUpdated: false,
        restartScheduled: false,
        isStandalone: true,
        bootId: 'boot-fresh',
      }),
    },
  });
  t.after(() => server.close());

  const post = async (pathname, body = {}) => {
    const res = await fetch(`${server.url}${pathname}`, {
      method: 'POST',
      headers: {
        Origin: server.url,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() };
  };

  const realCheck = await post('/api/plugin/update/check', { forceRefresh: true });
  assert.equal(realCheck.status, 200);
  assert.equal(realCheck.json.data.status, 'available');
  assert.equal(realCheck.json.data.bootId, 'boot-fresh');

  const realApply = await post('/api/plugin/update/apply', { expectedVersion: '0.2.0' });
  assert.equal(realApply.status, 200);
  assert.equal(realApply.json.data.updated, true);

  const mockCheck = await post('/api/plugin/update/check?fixture=mock', { forceRefresh: true });
  assert.equal(mockCheck.status, 200);
  assert.equal(mockCheck.json.data.status, 'current');
  assert.equal(mockCheck.json.data.bootId, 'mock-boot-id');

  const mockApply = await post('/api/plugin/update/apply?fixture=mock', { expectedVersion: '0.2.0' });
  assert.equal(mockApply.status, 409);
  assert.equal(mockApply.json.ok, false);
});
