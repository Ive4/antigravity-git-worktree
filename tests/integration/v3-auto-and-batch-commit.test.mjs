import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { toFileUri } from '../../sidecars/panel/backend/discovery.mjs';
import { ERROR_CODES } from '../../sidecars/panel/backend/git-runner.mjs';
import { API_ROUTES } from '../../sidecars/panel/backend/api-router.mjs';
import { startStandaloneServer } from '../../sidecars/panel/main.mjs';

function execGit(args, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, {
      cwd,
      windowsHide: true,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdout = [];
    const stderr = [];
    child.stdout.on('data', (chunk) => stdout.push(chunk));
    child.stderr.on('data', (chunk) => stderr.push(chunk));
    child.once('error', reject);
    child.once('close', (code) => {
      const outText = Buffer.concat(stdout).toString('utf8');
      const errText = Buffer.concat(stderr).toString('utf8');
      if (code !== 0) {
        reject(new Error(`git ${args.join(' ')} failed (${code}): ${errText}`));
        return;
      }
      resolve(outText.trim());
    });
  });
}

async function initConfiguredRepo(repoDir, branch = 'main') {
  fs.mkdirSync(repoDir, { recursive: true });
  await execGit(['init', '-b', branch], repoDir);
  await execGit(['config', 'user.name', 'Test User'], repoDir);
  await execGit(['config', 'user.email', 'test@example.com'], repoDir);
  await execGit(['config', 'core.autocrlf', 'false'], repoDir);
}

function writeFile(repoDir, relPath, content) {
  const fullPath = path.join(repoDir, relPath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, content, 'utf8');
}

async function postApi(baseUrl, pathname, payload) {
  const url = new URL(pathname, baseUrl);
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      Origin: url.origin,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });
  const json = await response.json();
  return { response, json };
}

test('V3.1 HTTP: generate-message, auto-commit on blank message, and repos/worktrees batch-commit', async (t) => {
  assert.ok(API_ROUTES.includes('/api/commit/generate-message'));
  assert.ok(API_ROUTES.includes('/api/repos/batch-commit'));
  assert.ok(API_ROUTES.includes('/api/worktrees/batch-commit'));

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v31-batch-commit-'));
  const originA = path.join(root, 'origin-a.git');
  const originB = path.join(root, 'origin-b.git');
  const repoA = path.join(root, 'repo-a');
  const repoB = path.join(root, 'repo-b');
  const repoC = path.join(root, 'repo-c');
  const repoDetached = path.join(root, 'repo-detached');
  const wtFeat = path.join(root, 'wt-feat');
  const wtDetached = path.join(root, 'wt-detached');

  // Repo A with originA (anchor tracked src/core/ so git status -unormal lists new files individually)
  await execGit(['init', '--bare', '-b', 'main', originA], root);
  await initConfiguredRepo(repoA, 'main');
  await execGit(['remote', 'add', 'origin', originA], repoA);
  writeFile(repoA, 'README.md', '# A\n');
  writeFile(repoA, 'src/core/keep.js', 'export const keep = true;\n');
  await execGit(['add', 'README.md', 'src/core/keep.js'], repoA);
  await execGit(['commit', '-m', 'chore: init a'], repoA);
  await execGit(['push', '-u', 'origin', 'main'], repoA);

  // Repo B with originB (anchor tracked src/api/)
  await execGit(['init', '--bare', '-b', 'main', originB], root);
  await initConfiguredRepo(repoB, 'main');
  await execGit(['remote', 'add', 'origin', originB], repoB);
  writeFile(repoB, 'b.txt', 'init\n');
  writeFile(repoB, 'src/api/keep.js', 'export const keepApi = true;\n');
  await execGit(['add', 'b.txt', 'src/api/keep.js'], repoB);
  await execGit(['commit', '-m', 'chore: init b'], repoB);
  await execGit(['push', '-u', 'origin', 'main'], repoB);

  // Repo C (clean)
  await initConfiguredRepo(repoC, 'main');
  writeFile(repoC, 'c.txt', 'init\n');
  await execGit(['add', 'c.txt'], repoC);
  await execGit(['commit', '-m', 'chore: init c'], repoC);

  // Repo Detached (dirty detached HEAD -> skipped)
  await initConfiguredRepo(repoDetached, 'main');
  writeFile(repoDetached, 'd.txt', 'init\n');
  await execGit(['add', 'd.txt'], repoDetached);
  await execGit(['commit', '-m', 'chore: init d'], repoDetached);
  await execGit(['checkout', '--detach', 'HEAD'], repoDetached);
  writeFile(repoDetached, 'dirty.txt', 'detached\n');

  const server = await startStandaloneServer({
    port: 0,
    preferencesPath: path.join(root, 'prefs.json'),
  });
  t.after(async () => {
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const workspaceUris = [
    toFileUri(repoA),
    toFileUri(repoB),
    toFileUri(repoC),
    toFileUri(repoDetached),
  ];
  const snap = await postApi(server.url, '/api/snapshot', { workspaceUris });
  assert.equal(snap.response.status, 200);

  // 1) /api/commit/generate-message (staged-only vs autoStageAll)
  writeFile(repoA, 'docs/notes.md', 'hello\n');
  await execGit(['add', 'docs/notes.md'], repoA);
  writeFile(repoA, 'src/core/app.js', 'export const x = 1;\n');

  const genStaged = await postApi(server.url, '/api/commit/generate-message', {
    worktreePath: repoA,
    autoStageAll: false,
    workspaceUris,
  });
  assert.equal(genStaged.response.status, 200);
  assert.equal(genStaged.json.data.message, 'docs: add notes.md');
  assert.equal(genStaged.json.data.usedStagedOnly, true);

  const genAll = await postApi(server.url, '/api/commit/generate-message', {
    worktreePath: repoA,
    autoStageAll: true,
    workspaceUris,
  });
  assert.equal(genAll.response.status, 200);
  assert.equal(genAll.json.data.message, 'feat: add notes.md and app.js');
  assert.equal(genAll.json.data.usedStagedOnly, false);

  // 2) /api/commit with empty message: autoGenerateMessage=false MUST still reject
  const rejectedEmpty = await postApi(server.url, '/api/commit', {
    worktreePath: repoA,
    message: '   ',
    autoStageAll: false,
    workspaceUris,
  });
  assert.equal(rejectedEmpty.response.status, 400);
  assert.equal(rejectedEmpty.json.error.code, ERROR_CODES.EMPTY_COMMIT_MESSAGE);

  // 3) /api/commit with autoGenerateMessage=true auto-generates & commits staged file
  const autoCommitted = await postApi(server.url, '/api/commit', {
    worktreePath: repoA,
    message: '',
    autoStageAll: false,
    autoGenerateMessage: true,
    workspaceUris,
  });
  assert.equal(autoCommitted.response.status, 200);
  assert.equal(autoCommitted.json.data.generatedMessage, true);
  assert.equal(autoCommitted.json.data.message, 'docs: add notes.md');
  assert.equal(await execGit(['log', '-1', '--format=%s'], repoA), 'docs: add notes.md');

  // 4) /api/repos/batch-commit: repoA (dirty) + repoB (dirty) pushed; repoC (clean) & repoDetached (detached) skipped
  writeFile(repoB, 'src/api/server.js', 'console.log(1);\n');
  const batchReposRes = await postApi(server.url, '/api/repos/batch-commit', {
    workspaceUris,
    message: '',
    autoGenerateMessage: true,
    push: true,
  });
  assert.equal(batchReposRes.response.status, 200);
  assert.deepEqual(batchReposRes.json.data.summary, {
    committed: 2,
    pushed: 2,
    pushFailed: 0,
    pushSkipped: 0,
    clean: 1,
    skipped: 2,
    failed: 0,
  });
  assert.equal(await execGit(['log', '-1', '--format=%s'], repoA), 'feat(core): add app.js');
  assert.equal(await execGit(['log', '-1', '--format=%s'], repoB), 'feat(api): add server.js');
  assert.equal(await execGit(['rev-parse', 'HEAD'], repoA), await execGit(['rev-parse', 'main'], originA));
  assert.equal(await execGit(['rev-parse', 'HEAD'], repoB), await execGit(['rev-parse', 'main'], originB));
  assert.equal(fs.existsSync(path.join(repoDetached, 'dirty.txt')), true);

  // 5) /api/repos/batch-commit with custom unified message
  writeFile(repoA, 'a2.txt', 'custom\n');
  writeFile(repoB, 'b2.txt', 'custom\n');
  const customBatchRes = await postApi(server.url, '/api/repos/batch-commit', {
    workspaceUris,
    worktreePaths: [repoA, repoB],
    message: 'chore: sync snapshot',
    autoGenerateMessage: false,
    push: false,
  });
  assert.equal(customBatchRes.response.status, 200);
  assert.equal(customBatchRes.json.data.summary.committed, 2);
  assert.equal(await execGit(['log', '-1', '--format=%s'], repoA), 'chore: sync snapshot');
  assert.equal(await execGit(['log', '-1', '--format=%s'], repoB), 'chore: sync snapshot');

  // 6) /api/worktrees/batch-commit: main + new-branch linked worktree auto-published + detached skipped
  await execGit(['worktree', 'add', '-b', 'feat/wt-auto', wtFeat, 'main'], repoA);
  await execGit(['worktree', 'add', '--detach', wtDetached, 'main'], repoA);
  writeFile(repoA, 'main-wt.js', 'export const mainWt = true;\n');
  writeFile(wtFeat, 'src/core/wt-feature.js', 'export const wt = true;\n');
  writeFile(wtDetached, 'detached-wt.txt', 'skip me\n');

  const wtBatchRes = await postApi(server.url, '/api/worktrees/batch-commit', {
    worktreePath: repoA,
    workspaceUris,
    message: '',
    autoGenerateMessage: true,
    push: true,
  });
  assert.equal(wtBatchRes.response.status, 200, JSON.stringify(wtBatchRes.json));
  assert.deepEqual(wtBatchRes.json.data.summary, {
    committed: 2,
    pushed: 2,
    pushFailed: 0,
    pushSkipped: 0,
    clean: 0,
    skipped: 1,
    failed: 0,
  });
  assert.equal(await execGit(['log', '-1', '--format=%s'], repoA), 'feat: add main-wt.js');
  assert.equal(await execGit(['log', '-1', '--format=%s'], wtFeat), 'feat(core): add wt-feature.js');
  assert.equal(
    await execGit(['rev-parse', 'HEAD'], wtFeat),
    await execGit(['rev-parse', 'refs/heads/feat/wt-auto'], originA),
  );
  assert.equal(
    await execGit(['status', '--porcelain'], wtDetached),
    '?? detached-wt.txt',
  );
});
