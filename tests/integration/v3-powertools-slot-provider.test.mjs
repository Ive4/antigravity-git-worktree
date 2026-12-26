import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createSlotProviderHandler } from '../../sidecars/panel/powertools-slot-provider.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, '..', '..');
const MANIFEST_PATH = path.join(REPO_ROOT, 'powertools-slots.json');
const PROVIDER_PATH = path.join(REPO_ROOT, 'sidecars', 'panel', 'powertools-slot-provider.mjs');
const FORBIDDEN_DOTS = /[\u00b7\u2022\u2027\u30fb]/;

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim();
}

function assertNoForbiddenDots(value, label) {
  if (typeof value === 'string') {
    assert.equal(FORBIDDEN_DOTS.test(value), false, `${label} contains forbidden dot: ${value}`);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, idx) => assertNoForbiddenDots(item, `${label}[${idx}]`));
    return;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      assertNoForbiddenDots(v, `${label}.${k}`);
    }
  }
}

async function createMultiRepoFixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agw-slots-int-'));
  const bareA = path.join(root, 'remote-a.git');
  const bareB = path.join(root, 'remote-b.git');
  const repoA = path.join(root, 'repo-a');
  const repoB = path.join(root, 'repo-b');
  const wtA = path.join(root, 'repo-a-wt');
  const prefsPath = path.join(root, 'prefs.json');

  await fs.mkdir(bareA, { recursive: true });
  await fs.mkdir(bareB, { recursive: true });
  git(bareA, ['init', '--bare', '-b', 'main']);
  git(bareB, ['init', '--bare', '-b', 'main']);

  // Seed repoA
  await fs.mkdir(repoA, { recursive: true });
  git(repoA, ['init', '-b', 'main']);
  git(repoA, ['config', 'user.name', 'Test User']);
  git(repoA, ['config', 'user.email', 'test@example.com']);
  await fs.writeFile(path.join(repoA, 'README.md'), '# repo-a\n', 'utf8');
  git(repoA, ['add', 'README.md']);
  git(repoA, ['commit', '-m', 'chore: init repo-a']);
  git(repoA, ['remote', 'add', 'origin', bareA]);
  git(repoA, ['push', '-u', 'origin', 'main']);

  // Create remote-only branch v1 on bareA via temporary commit
  git(repoA, ['checkout', '-b', 'v1']);
  await fs.writeFile(path.join(repoA, 'v1.txt'), 'v1\n', 'utf8');
  git(repoA, ['add', 'v1.txt']);
  git(repoA, ['commit', '-m', 'feat: add v1']);
  git(repoA, ['push', 'origin', 'v1']);
  git(repoA, ['checkout', 'main']);
  git(repoA, ['branch', '-D', 'v1']);

  // Create local branch + linked worktree occupying it
  git(repoA, ['branch', 'feat-wt']);
  git(repoA, ['worktree', 'add', wtA, 'feat-wt']);
  git(repoA, ['fetch', 'origin']);

  // Make repoA dirty
  await fs.writeFile(path.join(repoA, 'README.md'), '# repo-a\nupdated\n', 'utf8');

  // Seed repoB (clean, ahead of origin)
  await fs.mkdir(repoB, { recursive: true });
  git(repoB, ['init', '-b', 'main']);
  git(repoB, ['config', 'user.name', 'Test User']);
  git(repoB, ['config', 'user.email', 'test@example.com']);
  await fs.writeFile(path.join(repoB, 'index.js'), 'export const ok = true;\n', 'utf8');
  git(repoB, ['add', 'index.js']);
  git(repoB, ['commit', '-m', 'chore: init repo-b']);
  git(repoB, ['remote', 'add', 'origin', bareB]);
  git(repoB, ['push', '-u', 'origin', 'main']);

  // Advance bareB so repoB can pull or push
  const cloneB = path.join(root, 'clone-b');
  git(root, ['clone', bareB, cloneB]);
  git(cloneB, ['config', 'user.name', 'Test User']);
  git(cloneB, ['config', 'user.email', 'test@example.com']);
  await fs.writeFile(path.join(cloneB, 'remote.txt'), 'from remote\n', 'utf8');
  git(cloneB, ['add', 'remote.txt']);
  git(cloneB, ['commit', '-m', 'feat: remote update']);
  git(cloneB, ['push', 'origin', 'main']);
  git(repoB, ['fetch', 'origin']);

  return {
    root,
    repoA,
    repoB,
    wtA,
    prefsPath,
    cleanup: () => fs.rm(root, { recursive: true, force: true }),
  };
}

test('powertools-slots.json declares valid v1 schema and sidecar git handle', async () => {
  const manifest = JSON.parse(await fs.readFile(MANIFEST_PATH, 'utf8'));
  assert.equal(manifest.schemaVersion, 1);
  assert.equal(manifest.id, 'git-worktree');
  assert.equal(manifest.runtime, 'node');
  assert.equal(manifest.entry, 'sidecars/panel/powertools-slot-provider.mjs');
  assert.deepEqual(manifest.slots, ['overview']);
  assert.deepEqual(manifest.permissions, ['workspace-read', 'workspace-write']);
  assert.deepEqual(manifest.sidecar, {
    title: 'Git Graph',
    id: 'panel',
    handles: ['git'],
  });
  assertNoForbiddenDots(manifest, 'manifest');
});

test('powertools-slot-provider handles render, toggles, picker, open-panel, branch switch, commit, pull, push, and batch-commit', async (t) => {
  const fx = await createMultiRepoFixture();
  t.after(fx.cleanup);

  const handler = createSlotProviderHandler({ prefsPath: fx.prefsPath, rustEngine: null });
  const workspacePaths = [fx.repoA, fx.repoB];

  // 1. Overview render (single-line color-coded rows) & composer hidden
  const ov = await handler({ id: 1, op: 'render', slot: 'overview', workspacePaths, language: 'zh-CN' });
  assert.equal(ov.ok, true);
  assert.equal(ov.hidden, false);
  assert.equal(ov.rows.length, 2);
  assert.equal(ov.rows[0].titleActionId, 'open-panel');
  assert.deepEqual(ov.rows[0].badges, []);
  assert.deepEqual(ov.rows[1].badges, []);
  assert.equal(ov.rows[0].iconTone, 'warn');
  assert.equal(ov.rows[1].iconTone, 'info');
  assert.match(ov.rows[0].tooltip, /未提交/);
  for (const row of ov.rows) {
    for (const act of row.actions) {
      assert.equal(act.label, '', 'Row actions must be icon-only in single-line mode');
      assert.ok(act.icon, 'Row actions must include an icon');
    }
  }
  assert.ok(ov.headerActions.some((a) => a.id === 'open-panel' && a.icon === 'panel'));
  assert.ok(ov.headerActions.some((a) => a.id === 'batch-commit'));
  assertNoForbiddenDots(ov, 'overview');

  const comp = await handler({ id: 2, op: 'render', slot: 'composer', workspacePaths, language: 'zh-CN' });
  assert.equal(comp.ok, true);
  assert.equal(comp.hidden, true);
  assertNoForbiddenDots(comp, 'composer');

  // 2. Host display preferences hide overview slot / quick actions
  await fs.writeFile(fx.prefsPath, JSON.stringify({
    hostOverviewEnabled: false,
    hostComposerEnabled: true,
    hostQuickActionsEnabled: false,
  }), 'utf8');
  const ovHidden = await handler({ id: 3, op: 'render', slot: 'overview', workspacePaths, language: 'zh-CN' });
  assert.equal(ovHidden.hidden, true);
  const compStillHidden = await handler({ id: 4, op: 'render', slot: 'composer', workspacePaths, language: 'zh-CN' });
  assert.equal(compStillHidden.hidden, true);
  await fs.writeFile(fx.prefsPath, JSON.stringify({
    hostOverviewEnabled: true,
    hostComposerEnabled: false,
    hostQuickActionsEnabled: false,
  }), 'utf8');
  const ovNoActions = await handler({ id: 41, op: 'render', slot: 'overview', workspacePaths, language: 'zh-CN' });
  assert.equal(ovNoActions.hidden, false);
  assert.equal(ovNoActions.rows[0].actions.length, 0);
  await fs.writeFile(fx.prefsPath, JSON.stringify({
    hostOverviewEnabled: true,
    hostComposerEnabled: false,
    hostQuickActionsEnabled: true,
  }), 'utf8');

  // 3. Branch picker includes local, remote-only v1, and marks worktree-occupied branch disabled
  const picker = await handler({
    id: 5,
    op: 'picker',
    slot: 'overview',
    pickerId: 'branch',
    rowId: fx.repoA,
    workspacePaths,
    language: 'zh-CN',
  });
  assert.equal(picker.ok, true);
  const occupied = picker.options.find((o) => o.id === 'local:feat-wt');
  const remoteV1 = picker.options.find((o) => o.id === 'remote:origin/v1');
  assert.ok(occupied && occupied.disabled === true);
  assert.ok(remoteV1 && remoteV1.disabled === false);
  assertNoForbiddenDots(picker, 'picker');

  // 4. open-panel returns openSidecar (never openPath) and blocks spoofed out-of-workspace rowId
  const openPanel = await handler({
    id: 6,
    op: 'action',
    slot: 'overview',
    actionId: 'open-panel',
    rowId: fx.repoA,
    workspacePaths,
    language: 'zh-CN',
  });
  assert.equal(openPanel.ok, true);
  assert.deepEqual(openPanel.openSidecar, { title: 'Git Graph', sidecarId: 'panel' });
  assert.equal(openPanel.openPath, undefined);

  const spoofed = await handler({
    id: 7,
    op: 'action',
    slot: 'overview',
    actionId: 'open-panel',
    rowId: path.join(fx.root, 'outside-repo'),
    workspacePaths,
    language: 'zh-CN',
  });
  assert.equal(spoofed.ok, false);

  // 5. Commit dirty repoA (auto-stage + auto-generated message), then push
  const committed = await handler({
    id: 8,
    op: 'action',
    slot: 'overview',
    actionId: 'commit',
    rowId: fx.repoA,
    workspacePaths,
    language: 'zh-CN',
  });
  assert.equal(committed.ok, true);
  assert.equal(git(fx.repoA, ['status', '--porcelain']), '');

  const pushed = await handler({
    id: 9,
    op: 'action',
    slot: 'overview',
    actionId: 'push',
    rowId: fx.repoA,
    workspacePaths,
    language: 'zh-CN',
  });
  assert.equal(pushed.ok, true);

  // 6. Switch repoA to remote tracking branch origin/v1
  const switched = await handler({
    id: 10,
    op: 'action',
    slot: 'overview',
    actionId: 'switch-branch',
    rowId: fx.repoA,
    value: 'remote:origin/v1',
    workspacePaths,
    language: 'zh-CN',
  });
  assert.equal(switched.ok, true);
  assert.equal(git(fx.repoA, ['branch', '--show-current']), 'v1');

  // 7. Pull repoB updates from bare remote
  const pulled = await handler({
    id: 11,
    op: 'action',
    slot: 'overview',
    actionId: 'pull',
    rowId: fx.repoB,
    workspacePaths,
    language: 'zh-CN',
  });
  assert.equal(pulled.ok, true);
  const remoteFile = await fs.readFile(path.join(fx.repoB, 'remote.txt'), 'utf8');
  assert.equal(remoteFile, 'from remote\n');

  // 8. batch-commit commits dirty repoB
  await fs.writeFile(path.join(fx.repoB, 'batch.txt'), 'hello\n', 'utf8');
  const batched = await handler({
    id: 12,
    op: 'action',
    slot: 'overview',
    actionId: 'batch-commit',
    workspacePaths,
    language: 'zh-CN',
  });
  assert.equal(batched.ok, true);
  assert.equal(git(fx.repoB, ['status', '--porcelain']), '');

  // 9. refresh succeeds cleanly
  const refreshed = await handler({
    id: 13,
    op: 'action',
    slot: 'overview',
    actionId: 'refresh',
    workspacePaths,
    language: 'en',
  });
  assert.equal(refreshed.ok, true);

  // 10. Clean synced repo shows green iconTone='ok' and zero redundant action icons
  await handler({ id: 14, op: 'action', slot: 'overview', actionId: 'push', rowId: fx.repoB, workspacePaths, language: 'en' });
  const syncedOv = await handler({ id: 15, op: 'render', slot: 'overview', workspacePaths: [fx.repoB], language: 'zh-CN' });
  assert.equal(syncedOv.rows[0].iconTone, 'ok');
  assert.deepEqual(syncedOv.rows[0].badges, []);
  assert.deepEqual(syncedOv.rows[0].actions, []);
  assert.match(syncedOv.rows[0].tooltip, /已同步/);
});

test('powertools-slot-provider NDJSON stdio subprocess round-trip works end-to-end', async (t) => {
  const fx = await createMultiRepoFixture();
  t.after(fx.cleanup);

  const child = spawn(process.execPath, [PROVIDER_PATH], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env },
  });
  t.after(() => {
    try { child.kill(); } catch {}
  });

  const rl = readline.createInterface({ input: child.stdout });
  const pending = new Map();
  rl.on('line', (line) => {
    const msg = JSON.parse(line);
    const resolve = pending.get(msg.id);
    if (resolve) {
      pending.delete(msg.id);
      resolve(msg);
    }
  });
  const send = (req) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timeout waiting for id ${req.id}`)), 10_000);
    pending.set(req.id, (msg) => {
      clearTimeout(timer);
      resolve(msg);
    });
    child.stdin.write(`${JSON.stringify(req)}\n`);
  });

  const ov = await send({ id: 101, op: 'render', slot: 'overview', workspacePaths: [fx.repoA], language: 'en' });
  assert.equal(ov.ok, true);
  assert.equal(ov.hidden, false);
  assert.equal(ov.rows[0].titleActionId, 'open-panel');

  const act = await send({ id: 102, op: 'action', slot: 'composer', actionId: 'open-panel', rowId: fx.repoA, workspacePaths: [fx.repoA], language: 'en' });
  assert.equal(act.ok, true);
  assert.deepEqual(act.openSidecar, { title: 'Git Graph', sidecarId: 'panel' });

  child.stdin.end();
});
