import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  normalizeFsPath,
  toFileUri,
} from '../../sidecars/panel/backend/discovery.mjs';
import {
  AUTO_STASH_MESSAGE,
  detectInProgressOp,
  queryWorktreeStatus,
} from '../../sidecars/panel/backend/git-queries.mjs';
import {
  commitChanges,
  pullBranch,
  stageChanges,
  syncBranch,
} from '../../sidecars/panel/backend/git-mutations.mjs';
import {
  AppError,
  ERROR_CODES,
} from '../../sidecars/panel/backend/git-runner.mjs';
import {
  API_ROUTES,
} from '../../sidecars/panel/backend/api-router.mjs';
import {
  abortConflict,
  buildConflictResolvePrompt,
  checkoutBranch,
  cherryPickCommit,
  continueConflict,
  createBranch,
  deleteBranch,
  mergeBranch,
  pruneWorktrees,
  removeWorktree,
  resolveConflictWithAi,
  updateBranch,
} from '../../sidecars/panel/backend/git-workbench-mutations.mjs';
import {
  startStandaloneServer,
} from '../../sidecars/panel/main.mjs';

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

async function commitFile(repoDir, relPath, content, message) {
  const fullPath = path.join(repoDir, relPath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, content, 'utf8');
  await execGit(['add', '--', relPath], repoDir);
  await execGit(['commit', '-m', message], repoDir);
  return execGit(['rev-parse', 'HEAD'], repoDir);
}

async function createBaseFixture(prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const originBare = path.join(root, 'origin.git');
  const upstreamBare = path.join(root, 'upstream.git');
  const mainRepo = path.join(root, 'main-repo');
  const peerRepo = path.join(root, 'peer-repo');

  await execGit(['init', '--bare', '-b', 'main', originBare], root);
  await execGit(['init', '--bare', '-b', 'main', upstreamBare], root);
  await initConfiguredRepo(mainRepo, 'main');
  await execGit(['remote', 'add', 'origin', originBare], mainRepo);
  await execGit(['remote', 'add', 'upstream', upstreamBare], mainRepo);

  const baseSha = await commitFile(mainRepo, 'base.txt', 'base\n', 'chore: base');
  await execGit(['push', '-u', 'origin', 'main'], mainRepo);
  await execGit(['push', 'upstream', 'main'], mainRepo);

  // Clone peer to push remote branches and divergent commits
  await execGit(['clone', '-b', 'main', originBare, peerRepo], root);
  await execGit(['config', 'user.name', 'Peer User'], peerRepo);
  await execGit(['config', 'user.email', 'peer@example.com'], peerRepo);
  await execGit(['config', 'core.autocrlf', 'false'], peerRepo);

  return { root, originBare, upstreamBare, mainRepo, peerRepo, baseSha };
}

async function postApi(baseUrl, pathname, payload) {
  const url = new URL(pathname, baseUrl);
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      Origin: url.origin,
      'Content-Type': 'application/json; charset=utf-8',
    },
    body: JSON.stringify(payload),
  });
  const json = await response.json();
  return { response, json };
}

test('Task 3: checkout/create/delete 分支管理（含斜杠远端分支与 Worktree 占用拦截）', async (t) => {
  const { root, originBare, upstreamBare, mainRepo, peerRepo } = await createBaseFixture('v2-t3-branch-');
  const otherWt = path.join(root, 'wt-occupied');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const commonDir = path.join(mainRepo, '.git');

  // 创建其他 worktree 占用 feat/held
  await execGit(['worktree', 'add', '-b', 'feat/held', otherWt, 'HEAD'], mainRepo);

  // 创建本地分支 feat/local 与未合并分支 feat/unmerged
  await execGit(['branch', 'feat/local'], mainRepo);
  await execGit(['checkout', '-b', 'feat/unmerged'], mainRepo);
  await commitFile(mainRepo, 'unmerged.txt', 'wip\n', 'feat: unmerged');
  await execGit(['checkout', 'main'], mainRepo);

  // 在 peer 推送 origin/V1 与 origin/feature/v1-auth，以及 upstream/release/2.0
  await execGit(['checkout', '-b', 'V1'], peerRepo);
  await commitFile(peerRepo, 'v1.txt', 'v1\n', 'feat: v1');
  await execGit(['push', 'origin', 'V1'], peerRepo);

  await execGit(['checkout', '-b', 'feature/v1-auth', 'main'], peerRepo);
  await commitFile(peerRepo, 'auth.txt', 'auth\n', 'feat: v1 auth');
  await execGit(['push', 'origin', 'feature/v1-auth'], peerRepo);

  await execGit(['checkout', '-b', 'release/2.0', 'main'], peerRepo);
  await commitFile(peerRepo, 'rel.txt', 'rel\n', 'chore: release 2.0');
  await execGit(['remote', 'add', 'upstream', upstreamBare], peerRepo);
  await execGit(['push', 'upstream', 'release/2.0'], peerRepo);

  await execGit(['fetch', '--all', '--prune'], mainRepo);

  // 1) 切本地分支成功
  const localSwitch = await checkoutBranch({
    worktreePath: mainRepo,
    gitCommonDir: commonDir,
    branch: 'feat/local',
  });
  assert.deepEqual(localSwitch, { branch: 'feat/local', createdTracking: false, remoteRef: null });
  assert.equal(await execGit(['branch', '--show-current'], mainRepo), 'feat/local');

  // 2) 切已被另一 Worktree 占用的分支 -> BRANCH_IN_OTHER_WORKTREE (409) 且 detail 包含占用路径
  await assert.rejects(
    () => checkoutBranch({
      worktreePath: mainRepo,
      gitCommonDir: commonDir,
      branch: 'feat/held',
    }),
    (err) => (
      err instanceof AppError &&
      err.code === ERROR_CODES.BRANCH_IN_OTHER_WORKTREE &&
      err.statusCode === 409 &&
      err.detail.includes(normalizeFsPath(otherWt))
    ),
  );

  // 3) 检出远端 origin/V1 -> V1
  const v1Switch = await checkoutBranch({
    worktreePath: mainRepo,
    gitCommonDir: commonDir,
    isRemote: true,
    remoteRef: 'origin/V1',
  });
  assert.deepEqual(v1Switch, { branch: 'V1', createdTracking: true, remoteRef: 'origin/V1' });
  assert.equal(await execGit(['rev-parse', '--abbrev-ref', 'V1@{upstream}'], mainRepo), 'origin/V1');

  // 4) 检出含斜杠远端分支 origin/feature/v1-auth -> feature/v1-auth（Review Focus #1）
  const slashSwitch = await checkoutBranch({
    worktreePath: mainRepo,
    gitCommonDir: commonDir,
    isRemote: true,
    remoteRef: 'origin/feature/v1-auth',
  });
  assert.deepEqual(slashSwitch, {
    branch: 'feature/v1-auth',
    createdTracking: true,
    remoteRef: 'origin/feature/v1-auth',
  });
  assert.equal(
    await execGit(['rev-parse', '--abbrev-ref', 'feature/v1-auth@{upstream}'], mainRepo),
    'origin/feature/v1-auth',
  );

  // 5) 非 origin 远端 upstream/release/2.0 -> release/2.0
  const upstreamSwitch = await checkoutBranch({
    worktreePath: mainRepo,
    gitCommonDir: commonDir,
    isRemote: true,
    remoteRef: 'upstream/release/2.0',
  });
  assert.deepEqual(upstreamSwitch, {
    branch: 'release/2.0',
    createdTracking: true,
    remoteRef: 'upstream/release/2.0',
  });

  // 6) 本地同名已存在且跟踪同一远端 -> 直接切换
  const existingSameTrack = await checkoutBranch({
    worktreePath: mainRepo,
    gitCommonDir: commonDir,
    isRemote: true,
    remoteRef: 'origin/V1',
    localName: 'V1',
  });
  assert.deepEqual(existingSameTrack, {
    branch: 'V1',
    createdTracking: false,
    remoteRef: 'origin/V1',
  });

  // 7) 本地同名已存在但未跟踪该远端 -> INVALID_REQUEST
  await assert.rejects(
    () => checkoutBranch({
      worktreePath: mainRepo,
      gitCommonDir: commonDir,
      isRemote: true,
      remoteRef: 'origin/feature/v1-auth',
      localName: 'feat/local',
    }),
    (err) => err instanceof AppError && err.code === ERROR_CODES.INVALID_REQUEST,
  );

  // 8) createBranch 拒绝非法引用，创建并检出合法分支
  for (const badName of ['bad..name', '-flag', 'has space', 'bad\nname', 'foo.lock']) {
    await assert.rejects(
      () => createBranch({ worktreePath: mainRepo, gitCommonDir: commonDir, name: badName }),
      (err) => err instanceof AppError && err.code === ERROR_CODES.INVALID_REQUEST,
    );
  }
  const created = await createBranch({
    worktreePath: mainRepo,
    gitCommonDir: commonDir,
    name: 'feat/created',
    startPoint: 'main',
    checkout: true,
  });
  assert.deepEqual(created, { branch: 'feat/created', checkedOut: true });
  assert.equal(await execGit(['branch', '--show-current'], mainRepo), 'feat/created');

  // 9) deleteBranch 拒绝当前分支与占用分支；未合入非 force 报 BRANCH_NOT_MERGED
  await assert.rejects(
    () => deleteBranch({ worktreePath: mainRepo, gitCommonDir: commonDir, name: 'feat/created' }),
    (err) => err instanceof AppError && err.code === ERROR_CODES.INVALID_REQUEST,
  );
  await assert.rejects(
    () => deleteBranch({ worktreePath: mainRepo, gitCommonDir: commonDir, name: 'feat/held' }),
    (err) => err instanceof AppError && err.code === ERROR_CODES.BRANCH_IN_OTHER_WORKTREE,
  );
  await execGit(['checkout', 'main'], mainRepo);
  await assert.rejects(
    () => deleteBranch({ worktreePath: mainRepo, gitCommonDir: commonDir, name: 'feat/unmerged', force: false }),
    (err) => err instanceof AppError && err.code === ERROR_CODES.BRANCH_NOT_MERGED && err.statusCode === 409,
  );
  const forcedDelete = await deleteBranch({
    worktreePath: mainRepo,
    gitCommonDir: commonDir,
    name: 'feat/unmerged',
    force: true,
  });
  assert.deepEqual(forcedDelete, { deleted: 'feat/unmerged', forced: true });
  assert.equal(Boolean(originBare), true);
});

test('Task 3: mergeBranch、cherryPickCommit 与冲突态单文件 stageChanges 标记已解决', async (t) => {
  const { root, mainRepo } = await createBaseFixture('v2-t3-merge-cp-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const commonDir = path.join(mainRepo, '.git');

  // fast-forward branch
  await execGit(['checkout', '-b', 'feat/ff'], mainRepo);
  await commitFile(mainRepo, 'ff.txt', 'ff\n', 'feat: ff');
  await execGit(['checkout', 'main'], mainRepo);

  const ffRes = await mergeBranch({ worktreePath: mainRepo, gitCommonDir: commonDir, sourceRef: 'feat/ff' });
  assert.deepEqual(ffRes, { outcome: 'fast-forward' });

  // already-up-to-date
  const upToDateRes = await mergeBranch({ worktreePath: mainRepo, gitCommonDir: commonDir, sourceRef: 'feat/ff' });
  assert.deepEqual(upToDateRes, { outcome: 'already-up-to-date' });

  // merged (--no-ff)
  await execGit(['checkout', '-b', 'feat/noff'], mainRepo);
  const noffSha = await commitFile(mainRepo, 'noff.txt', 'noff\n', 'feat: noff');
  await execGit(['checkout', 'main'], mainRepo);
  const mergedRes = await mergeBranch({
    worktreePath: mainRepo,
    gitCommonDir: commonDir,
    sourceRef: 'feat/noff',
    noFf: true,
  });
  assert.deepEqual(mergedRes, { outcome: 'merged' });
  const mergeCommitSha = await execGit(['rev-parse', 'HEAD'], mainRepo);

  // cherry-pick non-merge commit applied
  await execGit(['checkout', '-b', 'feat/cp-target', 'main~1'], mainRepo);
  const cpApplied = await cherryPickCommit({
    worktreePath: mainRepo,
    gitCommonDir: commonDir,
    sha: noffSha,
  });
  assert.deepEqual(cpApplied, { outcome: 'applied' });

  // cherry-pick multi-parent merge commit -> INVALID_REQUEST
  await assert.rejects(
    () => cherryPickCommit({
      worktreePath: mainRepo,
      gitCommonDir: commonDir,
      sha: mergeCommitSha,
    }),
    (err) => err instanceof AppError && err.code === ERROR_CODES.INVALID_REQUEST,
  );

  // merge conflict -> { outcome: 'conflict', operation: 'merge', conflictedFiles }
  await execGit(['checkout', '-b', 'feat/conflict', 'main'], mainRepo);
  const conflictCommitSha = await commitFile(mainRepo, 'conflict.txt', 'branch side\n', 'feat: branch conflict');
  await execGit(['checkout', 'main'], mainRepo);
  await commitFile(mainRepo, 'conflict.txt', 'main side\n', 'feat: main conflict');

  const mergeConflict = await mergeBranch({
    worktreePath: mainRepo,
    gitCommonDir: commonDir,
    sourceRef: 'feat/conflict',
  });
  assert.equal(mergeConflict.outcome, 'conflict');
  assert.equal(mergeConflict.operation, 'merge');
  assert.deepEqual(mergeConflict.conflictedFiles, ['conflict.txt']);

  // 冲突态下 checkoutBranch 与 commitChanges({ autoStageAll: true }) 必须阻断
  await assert.rejects(
    () => checkoutBranch({ worktreePath: mainRepo, gitCommonDir: commonDir, branch: 'feat/ff' }),
    (err) => err instanceof AppError && err.code === ERROR_CODES.CONFLICT_BLOCKED,
  );
  await assert.rejects(
    () => commitChanges({
      worktreePath: mainRepo,
      gitCommonDir: commonDir,
      message: 'should fail',
      autoStageAll: true,
    }),
    (err) => err instanceof AppError && err.code === ERROR_CODES.CONFLICT_BLOCKED,
  );

  // 单文件 stageChanges 允许标记冲突文件已解决，清空 conflicted
  fs.writeFileSync(path.join(mainRepo, 'conflict.txt'), 'resolved\n', 'utf8');
  await stageChanges({ worktreePath: mainRepo, paths: ['conflict.txt'] });
  const afterStage = await queryWorktreeStatus(mainRepo);
  assert.deepEqual(afterStage.changes.conflicted, []);

  await execGit(['merge', '--abort'], mainRepo);

  // cherry-pick conflict
  const cpConflict = await cherryPickCommit({
    worktreePath: mainRepo,
    gitCommonDir: commonDir,
    sha: conflictCommitSha,
  });
  assert.equal(cpConflict.outcome, 'conflict');
  assert.equal(cpConflict.operation, 'cherry-pick');
  assert.deepEqual(cpConflict.conflictedFiles, ['conflict.txt']);
  await execGit(['cherry-pick', '--abort'], mainRepo);
});

test('Task 4: updateBranch（Merge/Rebase/ff-only/Auto-Stash/仅未跟踪防误弹）与 syncBranch/pullBranch', async (t) => {
  const { root, originBare, mainRepo, peerRepo } = await createBaseFixture('v2-t4-update-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const commonDir = path.join(mainRepo, '.git');

  // 1) 分叉 + merge + autoStash + 已跟踪改动 -> 成功合并并恢复改动
  await commitFile(peerRepo, 'peer-1.txt', 'peer 1\n', 'peer: 1');
  await execGit(['push'], peerRepo);
  await commitFile(mainRepo, 'local-1.txt', 'local 1\n', 'local: 1');
  fs.writeFileSync(path.join(mainRepo, 'base.txt'), 'base-dirty\n', 'utf8');

  const mergeAutoOk = await updateBranch({
    worktreePath: mainRepo,
    gitCommonDir: commonDir,
    strategy: 'merge',
    autoStash: true,
  });
  assert.equal(mergeAutoOk.outcome, 'updated');
  assert.equal(mergeAutoOk.strategy, 'merge');
  assert.equal(mergeAutoOk.autoStashed, true);
  assert.equal(fs.readFileSync(path.join(mainRepo, 'base.txt'), 'utf8'), 'base-dirty\n');
  assert.equal(fs.existsSync(path.join(mainRepo, 'peer-1.txt')), true);
  assert.equal(await execGit(['stash', 'list'], mainRepo), '');
  await execGit(['checkout', '--', 'base.txt'], mainRepo);
  await execGit(['push'], mainRepo);
  await execGit(['pull', '--ff-only'], peerRepo);

  // 2) 分叉 + merge + autoStash + 拉取冲突 -> 不 pop stash，保留 antigravity-update-autostash
  await commitFile(peerRepo, 'shared.txt', 'peer conflict\n', 'peer: conflict');
  await execGit(['push'], peerRepo);
  await commitFile(mainRepo, 'shared.txt', 'local conflict\n', 'local: conflict');
  fs.writeFileSync(path.join(mainRepo, 'base.txt'), 'keep-me-in-stash\n', 'utf8');

  const mergeAutoConflict = await updateBranch({
    worktreePath: mainRepo,
    gitCommonDir: commonDir,
    strategy: 'merge',
    autoStash: true,
  });
  assert.equal(mergeAutoConflict.outcome, 'conflict');
  assert.equal(mergeAutoConflict.operation, 'merge');
  assert.equal(mergeAutoConflict.autoStashed, true);
  assert.deepEqual(mergeAutoConflict.conflictedFiles, ['shared.txt']);
  const stashList = await execGit(['stash', 'list', '--format=%gs'], mainRepo);
  assert.match(stashList, new RegExp(AUTO_STASH_MESSAGE));

  // syncBranch 在冲突态（重置后重新分叉）中止推送
  await execGit(['merge', '--abort'], mainRepo);
  await execGit(['stash', 'drop', 'stash@{0}'], mainRepo);
  const remoteHeadBeforeSync = await execGit(['rev-parse', 'main'], originBare);
  const syncConflict = await syncBranch({
    worktreePath: mainRepo,
    gitCommonDir: commonDir,
    strategy: 'merge',
    autoStash: true,
  });
  assert.equal(syncConflict.outcome, 'conflict');
  assert.equal(await execGit(['rev-parse', 'main'], originBare), remoteHeadBeforeSync);
  await execGit(['merge', '--abort'], mainRepo);

  // ff-only 分叉仍报 NON_FAST_FORWARD（pullBranch 默认与 updateBranch 一致）
  await assert.rejects(
    () => updateBranch({ worktreePath: mainRepo, gitCommonDir: commonDir, strategy: 'ff-only' }),
    (err) => err instanceof AppError && err.code === ERROR_CODES.NON_FAST_FORWARD,
  );
  await assert.rejects(
    () => pullBranch({ worktreePath: mainRepo, gitCommonDir: commonDir }),
    (err) => err instanceof AppError && err.code === ERROR_CODES.NON_FAST_FORWARD,
  );

  // 解决冲突后同步成功（用 rebase + autoStash 测试无多余 merge commit）
  await execGit(['reset', '--hard', 'HEAD~1'], mainRepo);
  await execGit(['pull', '--ff-only'], mainRepo);
  await commitFile(peerRepo, 'peer-2.txt', 'peer 2\n', 'peer: 2');
  await execGit(['push'], peerRepo);
  await commitFile(mainRepo, 'local-2.txt', 'local 2\n', 'local: 2');

  const rebaseRes = await updateBranch({
    worktreePath: mainRepo,
    gitCommonDir: commonDir,
    strategy: 'rebase',
    autoStash: true,
  });
  assert.equal(rebaseRes.outcome, 'updated');
  assert.equal(rebaseRes.strategy, 'rebase');
  const headParents = (await execGit(['rev-list', '--parents', '-n', '1', 'HEAD'], mainRepo)).split(/\s+/);
  assert.equal(headParents.length, 2, 'rebase 应保持线性历史（单一父提交）');
  await execGit(['push'], mainRepo);
  await execGit(['pull', '--ff-only'], peerRepo);

  // 3) Review Focus #4：仅有未跟踪文件且已存在无关手动 Stash 时，绝不误 pop 用户的原有 Stash
  fs.writeFileSync(path.join(mainRepo, 'base.txt'), 'manual-user-stash\n', 'utf8');
  await execGit(['stash', 'push', '-m', 'user-manual-stash'], mainRepo);
  fs.writeFileSync(path.join(mainRepo, 'untracked-only.txt'), 'hello\n', 'utf8');
  await commitFile(peerRepo, 'peer-3.txt', 'peer 3\n', 'peer: 3');
  await execGit(['push'], peerRepo);

  const untrackedOnlyUpdate = await updateBranch({
    worktreePath: mainRepo,
    gitCommonDir: commonDir,
    strategy: 'merge',
    autoStash: true,
  });
  assert.equal(untrackedOnlyUpdate.outcome, 'updated');
  assert.equal(untrackedOnlyUpdate.autoStashed, false);
  const preservedStash = await execGit(['stash', 'list', '--format=%gs'], mainRepo);
  assert.match(preservedStash, /user-manual-stash/);
  assert.equal(fs.readFileSync(path.join(mainRepo, 'base.txt'), 'utf8'), 'base\n');
  fs.rmSync(path.join(mainRepo, 'untracked-only.txt'), { force: true });

  // 4) stash-pop 冲突
  await commitFile(peerRepo, 'base.txt', 'peer-edits-base\n', 'peer: edit base');
  await execGit(['push'], peerRepo);
  fs.writeFileSync(path.join(mainRepo, 'base.txt'), 'local-edits-base\n', 'utf8');
  const stashPopConflict = await updateBranch({
    worktreePath: mainRepo,
    gitCommonDir: commonDir,
    strategy: 'merge',
    autoStash: true,
  });
  assert.equal(stashPopConflict.outcome, 'conflict');
  assert.equal(stashPopConflict.operation, 'stash-pop');
  assert.equal(stashPopConflict.autoStashed, true);
  assert.deepEqual(stashPopConflict.conflictedFiles, ['base.txt']);

  // syncBranch 在分叉非冲突时完成 merge 并推送
  await execGit(['reset', '--hard', 'HEAD'], mainRepo);
  await execGit(['stash', 'drop', 'stash@{0}'], mainRepo);
  await commitFile(peerRepo, 'peer-sync.txt', 'sync peer\n', 'peer: sync');
  await execGit(['push'], peerRepo);
  await commitFile(mainRepo, 'local-sync.txt', 'sync local\n', 'local: sync');
  const syncOk = await syncBranch({
    worktreePath: mainRepo,
    gitCommonDir: commonDir,
    strategy: 'merge',
    autoStash: true,
  });
  assert.equal(syncOk.outcome, 'updated');
  assert.equal(await execGit(['rev-parse', 'HEAD'], mainRepo), await execGit(['rev-parse', 'main'], originBare));
});

test('Task 4: continueConflict / abortConflict / resolveConflictWithAi（含 - 开头 conversationId 防护）', async (t) => {
  const { root, mainRepo } = await createBaseFixture('v2-t4-conflict-ai-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const commonDir = path.join(mainRepo, '.git');

  // 无进行中操作 -> NO_CONFLICT_IN_PROGRESS
  await assert.rejects(
    () => continueConflict({ worktreePath: mainRepo, gitCommonDir: commonDir }),
    (err) => err instanceof AppError && err.code === ERROR_CODES.NO_CONFLICT_IN_PROGRESS && err.statusCode === 409,
  );
  await assert.rejects(
    () => abortConflict({ worktreePath: mainRepo, gitCommonDir: commonDir }),
    (err) => err instanceof AppError && err.code === ERROR_CODES.NO_CONFLICT_IN_PROGRESS && err.statusCode === 409,
  );

  // stash-pop -> INVALID_REQUEST
  await assert.rejects(
    () => continueConflict({ worktreePath: mainRepo, gitCommonDir: commonDir, isStashPop: true }),
    (err) => err instanceof AppError && err.code === ERROR_CODES.INVALID_REQUEST,
  );
  await assert.rejects(
    () => abortConflict({ worktreePath: mainRepo, gitCommonDir: commonDir, isStashPop: true }),
    (err) => err instanceof AppError && err.code === ERROR_CODES.INVALID_REQUEST,
  );

  // 制造真实 merge 冲突
  await execGit(['checkout', '-b', 'feat/c'], mainRepo);
  await commitFile(mainRepo, 'c.txt', 'branch\n', 'branch c');
  await execGit(['checkout', 'main'], mainRepo);
  await commitFile(mainRepo, 'c.txt', 'main\n', 'main c');
  await mergeBranch({ worktreePath: mainRepo, gitCommonDir: commonDir, sourceRef: 'feat/c' });

  // 未解决冲突 -> continueConflict 报 CONFLICT_BLOCKED
  await assert.rejects(
    () => continueConflict({ worktreePath: mainRepo, gitCommonDir: commonDir }),
    (err) => err instanceof AppError && err.code === ERROR_CODES.CONFLICT_BLOCKED,
  );

  // buildConflictResolvePrompt 与 resolveConflictWithAi
  const promptZh = buildConflictResolvePrompt({
    worktreePath: mainRepo,
    branch: 'main',
    operation: 'merge',
    conflictedFiles: ['c.txt'],
    locale: 'zh-CN',
  });
  assert.ok(promptZh.includes(mainRepo));
  assert.ok(promptZh.includes('c.txt'));

  const sentCalls = [];
  const sentRes = await resolveConflictWithAi({
    worktreePath: mainRepo,
    conversationId: 'conv-123',
    locale: 'zh-CN',
    isStandalone: false,
    runAgentApiFn: async (args) => {
      sentCalls.push(args);
      return { ok: true, stdout: 'sent', stderr: '' };
    },
  });
  assert.equal(sentRes.mode, 'sent');
  assert.equal(sentCalls.length, 1);
  assert.equal(sentCalls[0][0], 'send-message');
  assert.equal(sentCalls[0][1], 'conv-123');
  assert.ok(sentCalls[0][2].includes('c.txt'));

  // Standalone 降级
  const standaloneRes = await resolveConflictWithAi({
    worktreePath: mainRepo,
    conversationId: 'conv-123',
    isStandalone: true,
    runAgentApiFn: async () => { throw new Error('must not be called'); },
  });
  assert.equal(standaloneRes.mode, 'clipboard_fallback');

  // 以 - 开头或含控制字符的 conversationId 必须拒绝并降级 clipboard_fallback
  for (const badId of ['-bad', '--help', 'conv\n1', '']) {
    const badIdRes = await resolveConflictWithAi({
      worktreePath: mainRepo,
      conversationId: badId,
      isStandalone: false,
      runAgentApiFn: async () => { throw new Error('must not call agentapi'); },
    });
    assert.equal(badIdRes.mode, 'clipboard_fallback');
    assert.ok(badIdRes.prompt.includes('c.txt'));
  }

  // agentapi 不可用降级
  const failRes = await resolveConflictWithAi({
    worktreePath: mainRepo,
    conversationId: 'conv-123',
    isStandalone: false,
    runAgentApiFn: async () => ({ ok: false, stdout: '', stderr: '', reason: 'ENOENT' }),
  });
  assert.equal(failRes.mode, 'clipboard_fallback');
  assert.equal(failRes.reason, 'ENOENT');

  // 解决冲突后 continueConflict 成功完成
  fs.writeFileSync(path.join(mainRepo, 'c.txt'), 'resolved\n', 'utf8');
  await stageChanges({ worktreePath: mainRepo, paths: ['c.txt'] });
  const continued = await continueConflict({ worktreePath: mainRepo, gitCommonDir: commonDir });
  assert.equal(continued.outcome, 'completed');
  assert.equal(await detectInProgressOp(commonDir), null);

  // abortConflict
  await execGit(['reset', '--hard', 'HEAD~1'], mainRepo);
  await mergeBranch({ worktreePath: mainRepo, gitCommonDir: commonDir, sourceRef: 'feat/c' });
  const aborted = await abortConflict({ worktreePath: mainRepo, gitCommonDir: commonDir });
  assert.equal(aborted.outcome, 'aborted');
  assert.equal(await detectInProgressOp(commonDir), null);
});

test('Task 4: removeWorktree（含空格与中文目录名安全移除、安全守卫）与 pruneWorktrees', async (t) => {
  const { root, mainRepo } = await createBaseFixture('v2-t4-wt-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const commonDir = path.join(mainRepo, '.git');

  const convWt = path.join(root, 'wt-conv');
  const lockedWt = path.join(root, 'wt-locked');
  const dirtyWt = path.join(root, 'wt-dirty');
  const unmergedWt = path.join(root, 'wt-unmerged');
  const safeCjkWt = path.join(root, '可清理 工作树');
  const prunableWt = path.join(root, 'wt-prunable');

  await execGit(['worktree', 'add', '-b', 'feat/conv', convWt, 'main'], mainRepo);
  await execGit(['worktree', 'add', '-b', 'feat/locked', lockedWt, 'main'], mainRepo);
  await execGit(['worktree', 'lock', '--reason', 'testing', lockedWt], mainRepo);
  await execGit(['worktree', 'add', '-b', 'feat/dirty', dirtyWt, 'main'], mainRepo);
  fs.writeFileSync(path.join(dirtyWt, 'dirty.txt'), 'uncommitted\n', 'utf8');
  await execGit(['worktree', 'add', '-b', 'feat/unmerged', unmergedWt, 'main'], mainRepo);
  await commitFile(unmergedWt, 'u.txt', 'u\n', 'feat: unmerged');
  await execGit(['worktree', 'add', '-b', 'fix/cjk-done', safeCjkWt, 'main'], mainRepo);
  await execGit(['worktree', 'add', '-b', 'fix/gone', prunableWt, 'main'], mainRepo);
  fs.rmSync(prunableWt, { recursive: true, force: true });

  // 拒绝主工作树、对话工作树、锁定、脏（WORKTREE_NOT_CLEAN）、未合并
  await assert.rejects(
    () => removeWorktree({ worktreePath: mainRepo, gitCommonDir: commonDir, targetWorktreePath: mainRepo }),
    (err) => err instanceof AppError && err.code === ERROR_CODES.INVALID_REQUEST,
  );
  await assert.rejects(
    () => removeWorktree({
      worktreePath: mainRepo,
      gitCommonDir: commonDir,
      targetWorktreePath: convWt,
      conversationWorktreePath: convWt,
    }),
    (err) => err instanceof AppError && err.code === ERROR_CODES.INVALID_REQUEST,
  );
  await assert.rejects(
    () => removeWorktree({ worktreePath: mainRepo, gitCommonDir: commonDir, targetWorktreePath: lockedWt }),
    (err) => err instanceof AppError && err.code === ERROR_CODES.INVALID_REQUEST,
  );
  await assert.rejects(
    () => removeWorktree({ worktreePath: mainRepo, gitCommonDir: commonDir, targetWorktreePath: dirtyWt }),
    (err) => err instanceof AppError && err.code === ERROR_CODES.WORKTREE_NOT_CLEAN && err.statusCode === 409,
  );
  await assert.rejects(
    () => removeWorktree({ worktreePath: mainRepo, gitCommonDir: commonDir, targetWorktreePath: unmergedWt }),
    (err) => err instanceof AppError && err.code === ERROR_CODES.BRANCH_NOT_MERGED && err.statusCode === 409,
  );

  // Review Focus #2：含空格与中文路径 safe_to_clean 移除 + 安全删分支
  const removed = await removeWorktree({
    worktreePath: mainRepo,
    gitCommonDir: commonDir,
    targetWorktreePath: safeCjkWt,
    conversationWorktreePath: mainRepo,
    deleteBranch: true,
  });
  assert.equal(removed.removedPath, normalizeFsPath(safeCjkWt));
  assert.equal(removed.deletedBranch, 'fix/cjk-done');
  assert.deepEqual(removed.warnings, []);
  assert.equal(fs.existsSync(safeCjkWt), false);

  // pruneWorktrees 清理 prunable 元数据
  const pruned = await pruneWorktrees({ worktreePath: mainRepo, gitCommonDir: commonDir });
  assert.deepEqual(pruned, { pruned: true });
  const listAfter = await execGit(['worktree', 'list', '--porcelain'], mainRepo);
  assert.equal(listAfter.includes('wt-prunable'), false);
});

test('Task 5: 13 个新增 HTTP POST 路由、多 Worktree 授权、stale/中文 selectedWorktreePath、lastFetchedAt 与 Mock Fixture', async (t) => {
  const expectedNewRoutes = [
    '/api/branches',
    '/api/branch/checkout',
    '/api/branch/create',
    '/api/branch/delete',
    '/api/branch/merge',
    '/api/commit/cherry-pick',
    '/api/remote/update',
    '/api/conflict/continue',
    '/api/conflict/abort',
    '/api/conflict/ai-resolve',
    '/api/conflict/dismiss-stash',
    '/api/worktree/remove',
    '/api/worktree/prune',
  ];
  for (const route of expectedNewRoutes) {
    assert.ok(API_ROUTES.includes(route), `API_ROUTES missing ${route}`);
  }

  const { root, mainRepo, peerRepo } = await createBaseFixture('v2-t5-http-');
  const cjkWt = path.join(root, '功能 工作树');
  await execGit(['worktree', 'add', '-b', 'feat/cjk-wt', cjkWt, 'main'], mainRepo);
  await commitFile(cjkWt, 'cjk.txt', 'hello\n', 'feat: cjk wt');

  const outsideDir = path.join(root, 'outside-dir');
  fs.mkdirSync(outsideDir, { recursive: true });

  const server = await startStandaloneServer({
    port: 0,
    preferencesPath: path.join(root, 'prefs.json'),
  });
  t.after(async () => {
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  // 1) 初始快照包含 worktrees & 授权同仓 sibling worktree
  const snapInit = await postApi(server.url, '/api/snapshot', {
    workspaceUris: [toFileUri(mainRepo)],
  });
  assert.equal(snapInit.response.status, 200);
  assert.equal(snapInit.json.data.worktrees.length, 2);
  assert.equal(snapInit.json.data.activeRepo.lastFetchedAt, null);

  // 越界路径拒绝 409 NO_REPOSITORY
  const unauthBranches = await postApi(server.url, '/api/branches', { worktreePath: outsideDir });
  assert.equal(unauthBranches.response.status, 409);
  assert.equal(unauthBranches.json.error.code, ERROR_CODES.NO_REPOSITORY);

  // 2) Review Focus #2：切换 selectedWorktreePath 至含空格与中文的 sibling worktree
  const snapCjk = await postApi(server.url, '/api/snapshot', {
    workspaceUris: [toFileUri(mainRepo)],
    selectedWorktreePath: cjkWt,
  });
  assert.equal(snapCjk.response.status, 200);
  assert.equal(snapCjk.json.data.activeRepo.worktreePath, normalizeFsPath(cjkWt));
  assert.equal(snapCjk.json.data.activeRepo.branch, 'feat/cjk-wt');

  // 直接对 sibling worktree 发起 /api/branches 成功（已被 cacheDiscoveredRepos 授权）
  const siblingBranches = await postApi(server.url, '/api/branches', { worktreePath: cjkWt });
  assert.equal(siblingBranches.response.status, 200);
  assert.ok(siblingBranches.json.data.local.some((b) => b.name === 'feat/cjk-wt'));

  // 3) Review Focus #5：失效或已删除的 selectedWorktreePath 优雅回退，不报 409
  const staleSnap = await postApi(server.url, '/api/snapshot', {
    workspaceUris: [toFileUri(mainRepo)],
    selectedWorktreePath: path.join(root, 'deleted-nonexistent-wt'),
  });
  assert.equal(staleSnap.response.status, 200);
  assert.equal(staleSnap.json.data.activeRepo.worktreePath, normalizeFsPath(mainRepo));

  // 4) /api/remote/fetch 更新 lastFetchedAt 并在 snapshot / status 回传
  const fetchRes = await postApi(server.url, '/api/remote/fetch', { worktreePath: mainRepo });
  assert.equal(fetchRes.response.status, 200);
  assert.equal(typeof fetchRes.json.data.lastFetchedAt, 'number');

  const snapAfterFetch = await postApi(server.url, '/api/snapshot', {
    workspaceUris: [toFileUri(mainRepo)],
  });
  assert.equal(snapAfterFetch.json.data.activeRepo.lastFetchedAt, fetchRes.json.data.lastFetchedAt);

  const statusRes = await postApi(server.url, '/api/status', {
    workspaceKey: snapAfterFetch.json.data.workspaceKey,
    sinceRevision: snapAfterFetch.json.data.revision,
  });
  assert.equal(statusRes.response.status, 200);
  assert.equal(statusRes.json.data.activeRepo.lastFetchedAt, fetchRes.json.data.lastFetchedAt);
  assert.ok(statusRes.json.data.worktreesSummary);

  // 5) stash-pop 冲突 + /api/conflict/dismiss-stash
  await commitFile(peerRepo, 'base.txt', 'peer base\n', 'peer base change');
  await execGit(['push'], peerRepo);
  fs.writeFileSync(path.join(mainRepo, 'base.txt'), 'local base\n', 'utf8');
  const updateConflict = await postApi(server.url, '/api/remote/update', {
    worktreePath: mainRepo,
    strategy: 'merge',
    autoStash: true,
  });
  assert.equal(updateConflict.response.status, 200);
  assert.equal(updateConflict.json.data.outcome, 'conflict');
  assert.equal(updateConflict.json.data.operation, 'stash-pop');

  const snapStashPop = await postApi(server.url, '/api/snapshot', {
    workspaceUris: [toFileUri(mainRepo)],
  });
  assert.equal(snapStashPop.json.data.activeRepo.inProgressOp?.type, 'stash-pop');
  assert.equal(snapStashPop.json.data.activeRepo.hasAutoStash, true);

  const dismissRes = await postApi(server.url, '/api/conflict/dismiss-stash', { worktreePath: mainRepo });
  assert.equal(dismissRes.response.status, 200);
  const snapDismissed = await postApi(server.url, '/api/snapshot', {
    workspaceUris: [toFileUri(mainRepo)],
  });
  assert.equal(snapDismissed.json.data.activeRepo.inProgressOp, null);
  assert.equal(snapDismissed.json.data.activeRepo.hasAutoStash, false);

  // 6) AI 解冲突 Standalone 模式降级 clipboard_fallback
  const aiRes = await postApi(server.url, '/api/conflict/ai-resolve', {
    worktreePath: mainRepo,
    conversationId: 'conv-abc',
  });
  assert.equal(aiRes.response.status, 200);
  assert.equal(aiRes.json.data.mode, 'clipboard_fallback');

  // 7) preferences 影响 /api/remote/sync 默认策略（设为 ff-only 后分叉返回 409）
  await execGit(['reset', '--hard', 'HEAD'], mainRepo);
  await commitFile(peerRepo, 'p2.txt', 'p2\n', 'p2');
  await execGit(['push'], peerRepo);
  await commitFile(mainRepo, 'm2.txt', 'm2\n', 'm2');
  await postApi(server.url, '/api/preferences', { defaultUpdateStrategy: 'ff-only' });
  const syncFfDiv = await postApi(server.url, '/api/remote/sync', { worktreePath: mainRepo });
  assert.equal(syncFfDiv.response.status, 409);
  assert.equal(syncFfDiv.json.error.code, ERROR_CODES.NON_FAST_FORWARD);

  // 8) ?fixture=mock 覆盖 V2 全场景
  const mockSnap = await postApi(server.url, '/api/snapshot?fixture=mock', {});
  assert.equal(mockSnap.response.status, 200);
  assert.equal(mockSnap.json.data.worktrees.length, 3);
  const statuses = mockSnap.json.data.worktrees.map((w) => w.status);
  assert.ok(statuses.includes('main'));
  assert.ok(statuses.includes('active_dirty'));
  assert.ok(statuses.includes('safe_to_clean'));

  const mockWtMain = mockSnap.json.data.activeRepo.worktreePath;
  const mockBranches = await postApi(server.url, '/api/branches?fixture=mock', { worktreePath: mockWtMain });
  assert.equal(mockBranches.response.status, 200);
  assert.ok(mockBranches.json.data.remote.some((b) => b.name === 'origin/V1'));
  assert.ok(mockBranches.json.data.remote.some((b) => b.name === 'origin/feature/v1-auth'));

  const mockCheckoutRemote = await postApi(server.url, '/api/branch/checkout?fixture=mock', {
    worktreePath: mockWtMain,
    isRemote: true,
    remoteRef: 'origin/V1',
  });
  assert.equal(mockCheckoutRemote.response.status, 200);
  assert.equal(mockCheckoutRemote.json.data.branch, 'V1');
  assert.equal(mockCheckoutRemote.json.data.createdTracking, true);

  const mockMergeConflict = await postApi(server.url, '/api/branch/merge?fixture=mock', {
    worktreePath: mockWtMain,
    sourceRef: 'origin/conflict-demo',
  });
  assert.equal(mockMergeConflict.response.status, 200);
  assert.equal(mockMergeConflict.json.data.outcome, 'conflict');

  const mockAi = await postApi(server.url, '/api/conflict/ai-resolve?fixture=mock', {
    worktreePath: mockWtMain,
  });
  assert.equal(mockAi.response.status, 200);
  assert.equal(mockAi.json.data.mode, 'clipboard_fallback');

  const mockAbort = await postApi(server.url, '/api/conflict/abort?fixture=mock', {
    worktreePath: mockWtMain,
  });
  assert.equal(mockAbort.response.status, 200);
  assert.equal(mockAbort.json.data.outcome, 'aborted');

  const safeWt = mockSnap.json.data.worktrees.find((w) => w.status === 'safe_to_clean');
  const mockRemove = await postApi(server.url, '/api/worktree/remove?fixture=mock', {
    worktreePath: mockWtMain,
    targetWorktreePath: safeWt.path,
    deleteBranch: true,
  });
  assert.equal(mockRemove.response.status, 200);
  assert.equal(mockRemove.json.data.removedPath, safeWt.path);

  const mockPrune = await postApi(server.url, '/api/worktree/prune?fixture=mock', {
    worktreePath: mockWtMain,
  });
  assert.equal(mockPrune.response.status, 200);
  assert.equal(mockPrune.json.data.pruned, true);
});

test('Wave 2 review regressions: rebase --autostash 退出码 0 冲突阻断推送、实时 worktree 占用、落盘 op 优先于 isStashPop、clean update 不重弹旧 stash、locale 校验', async (t) => {
  const { root, originBare, mainRepo, peerRepo } = await createBaseFixture('v2-w2-regress-');
  const commonDir = path.join(mainRepo, '.git');
  const server = await startStandaloneServer({
    port: 0,
    preferencesPath: path.join(root, 'prefs.json'),
  });
  t.after(async () => {
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  // 1) Important #1: git pull --rebase --autostash 退出码为 0 但 autostash 恢复冲突 -> 必须报 conflict 且 syncBranch 禁止 push
  await commitFile(peerRepo, 'base.txt', 'peer-edit\n', 'peer: edit base');
  await execGit(['push'], peerRepo);
  await commitFile(mainRepo, 'local-only.txt', 'local-commit\n', 'local: ahead commit');
  fs.writeFileSync(path.join(mainRepo, 'base.txt'), 'local-uncommitted-conflict\n', 'utf8');
  const remoteHeadBefore = await execGit(['rev-parse', 'main'], originBare);

  const rebaseConflict = await syncBranch({
    worktreePath: mainRepo,
    gitCommonDir: commonDir,
    strategy: 'rebase',
    autoStash: true,
  });
  assert.equal(rebaseConflict.outcome, 'conflict');
  assert.equal(rebaseConflict.operation, 'stash-pop');
  assert.equal(rebaseConflict.strategy, 'rebase');
  assert.equal(rebaseConflict.autoStashed, true);
  assert.deepEqual(rebaseConflict.conflictedFiles, ['base.txt']);
  assert.equal(rebaseConflict.pushed, false);
  assert.equal(await execGit(['rev-parse', 'main'], originBare), remoteHeadBefore, 'autostash 冲突时 syncBranch 严禁推送');

  // 清理冲突态
  await execGit(['reset', '--hard', 'HEAD'], mainRepo);
  await execGit(['stash', 'drop', 'stash@{0}'], mainRepo);

  // 2) Important #2: /api/snapshot 之后在面板外新增 linked worktree，/api/branches、checkout、delete 必须实时反映占用
  await postApi(server.url, '/api/snapshot', { workspaceUris: [toFileUri(mainRepo)] });
  const extWt = path.join(root, 'wt-external');
  await execGit(['worktree', 'add', '-b', 'feat/ext-live', extWt, 'main'], mainRepo);

  const branchesRes = await postApi(server.url, '/api/branches', { worktreePath: mainRepo });
  assert.equal(branchesRes.response.status, 200);
  const extEntry = branchesRes.json.data.local.find((b) => b.name === 'feat/ext-live');
  assert.equal(extEntry?.checkedOutWorktreePath, normalizeFsPath(extWt));

  const checkoutOccupied = await postApi(server.url, '/api/branch/checkout', {
    worktreePath: mainRepo,
    branch: 'feat/ext-live',
  });
  assert.equal(checkoutOccupied.response.status, 409);
  assert.equal(checkoutOccupied.json.error.code, ERROR_CODES.BRANCH_IN_OTHER_WORKTREE);

  const deleteOccupied = await postApi(server.url, '/api/branch/delete', {
    worktreePath: mainRepo,
    name: 'feat/ext-live',
  });
  assert.equal(deleteOccupied.response.status, 409);
  assert.equal(deleteOccupied.json.error.code, ERROR_CODES.BRANCH_IN_OTHER_WORKTREE);

  // 3) Minor #1: 真实落盘 MERGE_HEAD 存在时，即使传入过期 isStashPop: true 也应按 merge 执行 continue/abort
  await execGit(['checkout', '-b', 'feat/real-merge'], mainRepo);
  await commitFile(mainRepo, 'm.txt', 'branch side\n', 'branch m');
  await execGit(['checkout', 'main'], mainRepo);
  await commitFile(mainRepo, 'm.txt', 'main side\n', 'main m');
  await mergeBranch({ worktreePath: mainRepo, gitCommonDir: commonDir, sourceRef: 'feat/real-merge' });
  await assert.rejects(
    () => continueConflict({ worktreePath: mainRepo, gitCommonDir: commonDir, isStashPop: true }),
    (err) => err instanceof AppError && err.code === ERROR_CODES.CONFLICT_BLOCKED,
  );
  const abortReal = await abortConflict({ worktreePath: mainRepo, gitCommonDir: commonDir, isStashPop: true });
  assert.equal(abortReal.outcome, 'aborted');
  assert.equal(abortReal.operation, 'merge');

  // 4) Minor #2: dismissedAutoStashKeys 在后续无冲突的 clean update（虽有 autoStashed: true）后不得重弹旧 stash
  await commitFile(mainRepo, 'old.txt', 'old\n', 'old');
  fs.writeFileSync(path.join(mainRepo, 'old.txt'), 'old-stash-content\n', 'utf8');
  await execGit(['stash', 'push', '-m', AUTO_STASH_MESSAGE], mainRepo);
  await postApi(server.url, '/api/conflict/dismiss-stash', { worktreePath: mainRepo });
  const snapHidden = await postApi(server.url, '/api/snapshot', { workspaceUris: [toFileUri(mainRepo)] });
  assert.equal(snapHidden.json.data.activeRepo.hasAutoStash, false);

  await execGit(['fetch'], mainRepo);
  fs.writeFileSync(path.join(mainRepo, 'old.txt'), 'new-clean-dirty\n', 'utf8');
  const cleanUpdate = await postApi(server.url, '/api/remote/update', {
    worktreePath: mainRepo,
    strategy: 'merge',
    autoStash: true,
  });
  assert.equal(cleanUpdate.response.status, 200);
  assert.equal(cleanUpdate.json.data.autoStashed, true);
  assert.equal(cleanUpdate.json.data.outcome, 'up-to-date');
  const snapStillHidden = await postApi(server.url, '/api/snapshot', { workspaceUris: [toFileUri(mainRepo)] });
  assert.equal(snapStillHidden.json.data.activeRepo.hasAutoStash, false);

  // 5) Minor #3: /api/conflict/ai-resolve 非法 locale 必须返回 400 INVALID_REQUEST
  const badLocaleRes = await postApi(server.url, '/api/conflict/ai-resolve', {
    worktreePath: mainRepo,
    locale: 'fr-FR',
  });
  assert.equal(badLocaleRes.response.status, 400);
  assert.equal(badLocaleRes.json.error.code, ERROR_CODES.INVALID_REQUEST);
});

test('Powertools integration: /api/integrations/powertools route, forceRefresh, 400 validation, snapshot field, and fail-safe degradation', async (t) => {
  assert.ok(API_ROUTES.includes('/api/integrations/powertools'));

  const { root, mainRepo } = await createBaseFixture('v2-powertools-http-');
  const calls = [];
  let shouldThrow = false;
  const detectPowertoolsFn = async ({ forceRefresh = false } = {}) => {
    calls.push({ forceRefresh });
    if (shouldThrow) {
      throw new Error('boom fs failure');
    }
    return {
      status: 'active',
      installed: true,
      version: '2.20.23',
      supportsComposerGitBar: true,
      pluginEnabled: true,
      composerGitBarEnabled: true,
      settingsReadable: true,
      checkedAt: 1795251200000 + calls.length,
    };
  };

  const server = await startStandaloneServer({
    port: 0,
    preferencesPath: path.join(root, 'prefs.json'),
    detectPowertoolsFn,
  });
  t.after(async () => {
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  // 1) /api/snapshot includes powertools field
  const snapRes = await postApi(server.url, '/api/snapshot', {
    workspaceUris: [toFileUri(mainRepo)],
  });
  assert.equal(snapRes.response.status, 200);
  assert.equal(snapRes.json.data.powertools.status, 'active');
  assert.equal(snapRes.json.data.powertools.version, '2.20.23');

  // 2) /api/integrations/powertools forwards forceRefresh
  const ptRes = await postApi(server.url, '/api/integrations/powertools', {
    forceRefresh: true,
  });
  assert.equal(ptRes.response.status, 200);
  assert.equal(ptRes.json.data.status, 'active');
  assert.equal(calls.at(-1).forceRefresh, true);

  // 3) Invalid forceRefresh type returns 400 INVALID_REQUEST
  const badRes = await postApi(server.url, '/api/integrations/powertools', {
    forceRefresh: 'yes',
  });
  assert.equal(badRes.response.status, 400);
  assert.equal(badRes.json.error.code, ERROR_CODES.INVALID_REQUEST);

  // 4) Detector failure degrades gracefully to HTTP 200 unavailable on both endpoints
  shouldThrow = true;
  const degradedPt = await postApi(server.url, '/api/integrations/powertools', {
    forceRefresh: true,
  });
  assert.equal(degradedPt.response.status, 200);
  assert.equal(degradedPt.json.data.status, 'unavailable');
  assert.equal(degradedPt.json.data.composerGitBarEnabled, false);

  const degradedSnap = await postApi(server.url, '/api/snapshot', {
    workspaceUris: [toFileUri(mainRepo)],
    forceRefresh: true,
  });
  assert.equal(degradedSnap.response.status, 200);
  assert.equal(degradedSnap.json.data.powertools.status, 'unavailable');

  // 5) Mock fixture returns deterministic not_installed without calling real detector
  const beforeMockCalls = calls.length;
  const mockPt = await postApi(server.url, '/api/integrations/powertools?fixture=mock', {});
  assert.equal(mockPt.response.status, 200);
  assert.equal(mockPt.json.data.status, 'not_installed');
  assert.equal(calls.length, beforeMockCalls);
});

test('V2.1 HTTP: batch-checkout 与 batch-update 多仓库隔离执行、远端检出与越权拒绝', async (t) => {
  assert.ok(API_ROUTES.includes('/api/repos/batch-checkout'));
  assert.ok(API_ROUTES.includes('/api/repos/batch-update'));

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v21-batch-http-'));
  const outsideRepo = path.join(root, 'outside-repo');
  const fixtureA = path.join(root, 'repo-a');
  const originA = path.join(root, 'origin-a.git');
  const peerA = path.join(root, 'peer-a');
  const wtBusy = path.join(root, 'repo-a-wt-busy');

  const fixtureB = path.join(root, 'repo-b');
  const originB = path.join(root, 'origin-b.git');
  const peerB = path.join(root, 'peer-b');

  const fixtureC = path.join(root, 'repo-c');

  // Setup repo A (has local release-v1, worktree occupying wt-busy, behind origin/main after peer push)
  await execGit(['init', '--bare', '-b', 'main', originA], root);
  await initConfiguredRepo(fixtureA, 'main');
  await execGit(['remote', 'add', 'origin', originA], fixtureA);
  await commitFile(fixtureA, 'a.txt', 'a1\n', 'feat: a init');
  await execGit(['push', '-u', 'origin', 'main'], fixtureA);
  await execGit(['branch', 'release-v1'], fixtureA);
  await execGit(['worktree', 'add', '-b', 'wt-busy', wtBusy], fixtureA);

  await execGit(['clone', '-b', 'main', originA, peerA], root);
  await execGit(['config', 'user.name', 'Peer A'], peerA);
  await execGit(['config', 'user.email', 'peera@example.com'], peerA);
  await execGit(['config', 'core.autocrlf', 'false'], peerA);
  await commitFile(peerA, 'upstream-a.txt', 'new\n', 'feat: upstream a update');
  await execGit(['push', 'origin', 'main'], peerA);

  // Setup repo B (has remote-only origin/release-v1, already up-to-date on main)
  await execGit(['init', '--bare', '-b', 'main', originB], root);
  await initConfiguredRepo(fixtureB, 'main');
  await execGit(['remote', 'add', 'origin', originB], fixtureB);
  await commitFile(fixtureB, 'b.txt', 'b1\n', 'feat: b init');
  await execGit(['push', '-u', 'origin', 'main'], fixtureB);
  await execGit(['clone', '-b', 'main', originB, peerB], root);
  await execGit(['config', 'user.name', 'Peer B'], peerB);
  await execGit(['config', 'user.email', 'peerb@example.com'], peerB);
  await execGit(['config', 'core.autocrlf', 'false'], peerB);
  await execGit(['checkout', '-b', 'release-v1'], peerB);
  await commitFile(peerB, 'v1.txt', 'v1\n', 'feat: b release v1');
  await execGit(['push', '-u', 'origin', 'release-v1'], peerB);
  await execGit(['fetch', 'origin'], fixtureB);

  // Setup repo C (no upstream configured)
  await initConfiguredRepo(fixtureC, 'main');
  await commitFile(fixtureC, 'c.txt', 'c1\n', 'feat: c init');

  // Unauthorized outside repo
  await initConfiguredRepo(outsideRepo, 'main');
  await commitFile(outsideRepo, 'out.txt', 'out\n', 'chore: outside');

  const server = await startStandaloneServer({
    port: 0,
    preferencesPath: path.join(root, 'prefs.json'),
  });
  t.after(async () => {
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const workspaceUris = [toFileUri(fixtureA), toFileUri(fixtureB), toFileUri(fixtureC)];
  const worktreePaths = [fixtureA, fixtureB, fixtureC];

  // Warm discovery
  const initSnap = await postApi(server.url, '/api/snapshot', { workspaceUris });
  assert.equal(initSnap.response.status, 200);
  assert.equal(initSnap.json.data.repositories.length, 3);

  // 1) Unauthorized worktreePath rejected with 409
  const unauthRes = await postApi(server.url, '/api/repos/batch-checkout', {
    branch: 'release-v1',
    worktreePaths: [fixtureA, outsideRepo],
    workspaceUris,
  });
  assert.equal(unauthRes.response.status, 409);

  // 2) Batch update on main: repo A updated, repo B up-to-date, repo C skipped (no_upstream)
  const updateRes = await postApi(server.url, '/api/repos/batch-update', {
    strategy: 'merge',
    autoStash: true,
    worktreePaths,
    workspaceUris,
  });
  assert.equal(updateRes.response.status, 200);
  assert.deepEqual(updateRes.json.data.summary, {
    updated: 1,
    upToDate: 1,
    conflict: 0,
    skipped: 1,
    failed: 0,
  });
  const upByPath = new Map(updateRes.json.data.results.map((r) => [normalizeFsPath(r.worktreePath), r]));
  assert.equal(upByPath.get(normalizeFsPath(fixtureA)).outcome, 'updated');
  assert.equal(upByPath.get(normalizeFsPath(fixtureB)).outcome, 'up-to-date');
  assert.equal(upByPath.get(normalizeFsPath(fixtureC)).outcome, 'skipped');
  assert.equal(upByPath.get(normalizeFsPath(fixtureC)).reason, 'no_upstream');

  // 3) Batch checkout release-v1: repo A local switch, repo B remote tracking checkout, repo C skipped (not_found)
  const checkoutRes = await postApi(server.url, '/api/repos/batch-checkout', {
    branch: 'release-v1',
    worktreePaths,
    workspaceUris,
  });
  assert.equal(checkoutRes.response.status, 200);
  assert.deepEqual(checkoutRes.json.data.summary, {
    switched: 2,
    already: 0,
    skipped: 1,
    failed: 0,
  });
  const coByPath = new Map(checkoutRes.json.data.results.map((r) => [normalizeFsPath(r.worktreePath), r]));
  assert.equal(coByPath.get(normalizeFsPath(fixtureA)).outcome, 'switched');
  assert.equal(coByPath.get(normalizeFsPath(fixtureB)).outcome, 'switched');
  assert.equal(coByPath.get(normalizeFsPath(fixtureB)).fromRemote, 'origin/release-v1');
  assert.equal(coByPath.get(normalizeFsPath(fixtureC)).outcome, 'skipped');
  assert.equal(coByPath.get(normalizeFsPath(fixtureC)).reason, 'not_found');

  // 4) Re-running batch-checkout for release-v1 reports already for A and B
  const rerunRes = await postApi(server.url, '/api/repos/batch-checkout', {
    branch: 'release-v1',
    worktreePaths,
    workspaceUris,
  });
  assert.equal(rerunRes.response.status, 200);
  assert.deepEqual(rerunRes.json.data.summary, {
    switched: 0,
    already: 2,
    skipped: 1,
    failed: 0,
  });

  // 5) Batch checkout wt-busy: repo A skipped (occupied_in_worktree), repo B & C skipped (not_found)
  const busyRes = await postApi(server.url, '/api/repos/batch-checkout', {
    branch: 'wt-busy',
    worktreePaths,
    workspaceUris,
  });
  assert.equal(busyRes.response.status, 200);
  assert.deepEqual(busyRes.json.data.summary, {
    switched: 0,
    already: 0,
    skipped: 3,
    failed: 0,
  });
  const busyByPath = new Map(busyRes.json.data.results.map((r) => [normalizeFsPath(r.worktreePath), r]));
  assert.equal(busyByPath.get(normalizeFsPath(fixtureA)).reason, 'occupied_in_worktree');
  assert.equal(busyByPath.get(normalizeFsPath(fixtureB)).reason, 'not_found');
  assert.equal(busyByPath.get(normalizeFsPath(fixtureC)).reason, 'not_found');
});

test('V2.2 HTTP: repos/overview、changes/ignore 与 unignore（含关联 Worktree info/exclude、tracked rm --cached、安全守卫与 mock）', async (t) => {
  assert.ok(API_ROUTES.includes('/api/repos/overview'));
  assert.ok(API_ROUTES.includes('/api/changes/ignore'));
  assert.ok(API_ROUTES.includes('/api/changes/unignore'));

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v22-overview-ignore-'));
  const repoA = path.join(root, 'repo-a');
  const originA = path.join(root, 'origin-a.git');
  const repoB = path.join(root, 'repo-b');
  const linkedWtB = path.join(root, 'repo-b-linked');
  const outsideRepo = path.join(root, 'outside-repo');

  await execGit(['init', '--bare', '-b', 'main', originA], root);
  await initConfiguredRepo(repoA, 'main');
  await execGit(['remote', 'add', 'origin', originA], repoA);
  await commitFile(repoA, 'tracked.txt', 'v1\n', 'feat: tracked v1');
  await commitFile(repoA, 'added.log', 'initial log\n', 'feat: tracked log');
  await execGit(['push', '-u', 'origin', 'main'], repoA);
  fs.writeFileSync(path.join(repoA, 'tracked.txt'), 'v2\n', 'utf8');
  fs.mkdirSync(path.join(repoA, 'logs'), { recursive: true });
  fs.writeFileSync(path.join(repoA, 'logs', 'debug.log'), 'debug line\n', 'utf8');

  await initConfiguredRepo(repoB, 'main');
  await commitFile(repoB, 'b.txt', 'b1\n', 'feat: b init');
  await execGit(['worktree', 'add', '-b', 'feat/wt', linkedWtB], repoB);
  fs.writeFileSync(path.join(linkedWtB, 'local-only.tmp'), 'temp\n', 'utf8');

  await initConfiguredRepo(outsideRepo, 'main');
  await commitFile(outsideRepo, 'out.txt', 'out\n', 'chore: outside');

  const server = await startStandaloneServer({
    port: 0,
    preferencesPath: path.join(root, 'prefs.json'),
  });
  t.after(async () => {
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const workspaceUris = [toFileUri(repoA), toFileUri(repoB)];

  // 1) Snapshot preserves legacy summary contract (no ahead on non-active repo)
  const snap = await postApi(server.url, '/api/snapshot', { workspaceUris });
  assert.equal(snap.response.status, 200);
  const repoBSummary = snap.json.data.repositories.find((r) => normalizeFsPath(r.worktreePath) === normalizeFsPath(repoB));
  assert.equal('ahead' in repoBSummary, false);

  // 2) /api/repos/overview returns accurate dirty/untracked/preview counts for all repos
  const overviewRes = await postApi(server.url, '/api/repos/overview', { workspaceUris, maxPreviewFiles: 10 });
  assert.equal(overviewRes.response.status, 200);
  const ovByPath = new Map(overviewRes.json.data.repos.map((r) => [normalizeFsPath(r.worktreePath), r]));
  const ovA = ovByPath.get(normalizeFsPath(repoA));
  assert.equal(ovA.dirtyCount, 2);
  assert.equal(ovA.untrackedCount, 1);
  assert.ok(ovA.previewFiles.some((f) => f.path === 'logs/' && f.untracked === true && f.tracked === false));
  assert.ok(ovA.previewFiles.some((f) => f.path === 'tracked.txt' && f.tracked === true));

  // 3) Ignore untracked file in .gitignore + idempotency + undo removes created .gitignore
  const ignUntracked = await postApi(server.url, '/api/changes/ignore', {
    worktreePath: repoA,
    pattern: 'logs/debug.log',
    target: '.gitignore',
    workspaceUris,
  });
  assert.equal(ignUntracked.response.status, 200);
  assert.equal(ignUntracked.json.data.added, true);
  assert.equal(ignUntracked.json.data.createdFile, true);
  assert.match(fs.readFileSync(path.join(repoA, '.gitignore'), 'utf8'), /logs\/debug\.log/);

  const ignDup = await postApi(server.url, '/api/changes/ignore', {
    worktreePath: repoA,
    pattern: 'logs/debug.log',
    target: '.gitignore',
    workspaceUris,
  });
  assert.equal(ignDup.response.status, 200);
  assert.equal(ignDup.json.data.added, false);
  assert.equal(ignDup.json.data.alreadyExists, true);

  const unignUntracked = await postApi(server.url, '/api/changes/unignore', {
    worktreePath: repoA,
    pattern: 'logs/debug.log',
    target: '.gitignore',
    removeEmptyFile: true,
    workspaceUris,
  });
  assert.equal(unignUntracked.response.status, 200);
  assert.equal(unignUntracked.json.data.removed, true);
  assert.equal(fs.existsSync(path.join(repoA, '.gitignore')), false);

  // 4) Ignore tracked file with untrackPaths runs git rm --cached preserving disk file, undo restores index
  const ignTracked = await postApi(server.url, '/api/changes/ignore', {
    worktreePath: repoA,
    pattern: 'added.log',
    target: '.gitignore',
    untrackPaths: ['added.log'],
    workspaceUris,
  });
  assert.equal(ignTracked.response.status, 200);
  assert.deepEqual(ignTracked.json.data.untrackedPaths, ['added.log']);
  assert.equal(fs.existsSync(path.join(repoA, 'added.log')), true, 'Local file must remain on disk');
  const lsAfterUntrack = await execGit(['ls-files', 'added.log'], repoA);
  assert.equal(lsAfterUntrack, '', 'Tracked file must be removed from index');

  const unignTracked = await postApi(server.url, '/api/changes/unignore', {
    worktreePath: repoA,
    pattern: 'added.log',
    target: '.gitignore',
    removeEmptyFile: true,
    retrackPaths: ['added.log'],
    workspaceUris,
  });
  assert.equal(unignTracked.response.status, 200);
  assert.deepEqual(unignTracked.json.data.retrackedPaths, ['added.log']);
  const lsAfterRetrack = await execGit(['ls-files', 'added.log'], repoA);
  assert.equal(lsAfterRetrack, 'added.log', 'Undo must restore HEAD index entry');

  // 5) Linked worktree target='.git/info/exclude' writes into shared gitCommonDir/info/exclude
  const ignLinked = await postApi(server.url, '/api/changes/ignore', {
    worktreePath: linkedWtB,
    pattern: 'local-only.tmp',
    target: '.git/info/exclude',
    workspaceUris,
  });
  assert.equal(ignLinked.response.status, 200);
  assert.match(fs.readFileSync(path.join(repoB, '.git', 'info', 'exclude'), 'utf8'), /local-only\.tmp/);
  const linkedStatus = await execGit(['status', '--porcelain'], linkedWtB);
  assert.equal(linkedStatus, '');

  // 6) Security guards: invalid target, newline pattern, unauthorized repo, symlink escape
  const badTarget = await postApi(server.url, '/api/changes/ignore', {
    worktreePath: repoA,
    pattern: '*.tmp',
    target: '.git/config',
    workspaceUris,
  });
  assert.equal(badTarget.response.status, 400);

  const badPattern = await postApi(server.url, '/api/changes/ignore', {
    worktreePath: repoA,
    pattern: '*.tmp\n*.bak',
    target: '.gitignore',
    workspaceUris,
  });
  assert.equal(badPattern.response.status, 400);

  const unauthRes = await postApi(server.url, '/api/changes/ignore', {
    worktreePath: outsideRepo,
    pattern: 'out.txt',
    target: '.gitignore',
    workspaceUris,
  });
  assert.equal(unauthRes.response.status, 409);

  // Symlink .gitignore pointing outside repoA must be rejected with 403 OUT_OF_WORKTREE
  const outsideTarget = path.join(root, 'outside-gitignore');
  fs.writeFileSync(outsideTarget, '', 'utf8');
  fs.symlinkSync(outsideTarget, path.join(repoA, '.gitignore'));
  try {
    const symlinkRes = await postApi(server.url, '/api/changes/ignore', {
      worktreePath: repoA,
      pattern: 'evil.log',
      target: '.gitignore',
      workspaceUris,
    });
    assert.equal(symlinkRes.response.status, 403);
    assert.equal(symlinkRes.json.error.code, ERROR_CODES.OUT_OF_WORKTREE);
  } finally {
    fs.rmSync(path.join(repoA, '.gitignore'), { force: true });
  }

  // 7) Mock fixture coverage for overview, ignore, and unignore
  const mockOv = await postApi(server.url, '/api/repos/overview?fixture=mock', {});
  assert.equal(mockOv.response.status, 200);
  const mockDocs = mockOv.json.data.repos.find((r) => r.name === 'docs-portal');
  assert.equal(mockDocs.dirtyCount, 2);

  const mockIgn = await postApi(server.url, '/api/changes/ignore?fixture=mock', {
    worktreePath: mockDocs.worktreePath,
    pattern: 'logs/preview.log',
    target: '.gitignore',
  });
  assert.equal(mockIgn.response.status, 200);
  assert.equal(mockIgn.json.data.added, true);

  const mockOvAfter = await postApi(server.url, '/api/repos/overview?fixture=mock', {});
  const mockDocsAfter = mockOvAfter.json.data.repos.find((r) => r.name === 'docs-portal');
  assert.equal(mockDocsAfter.dirtyCount, 1);

  const mockUnign = await postApi(server.url, '/api/changes/unignore?fixture=mock', {
    worktreePath: mockDocs.worktreePath,
    pattern: 'logs/preview.log',
    target: '.gitignore',
    removeEmptyFile: true,
  });
  assert.equal(mockUnign.response.status, 200);
  assert.equal(mockUnign.json.data.removed, true);

  const mockOvRestored = await postApi(server.url, '/api/repos/overview?fixture=mock', {});
  const mockDocsRestored = mockOvRestored.json.data.repos.find((r) => r.name === 'docs-portal');
  assert.equal(mockDocsRestored.dirtyCount, 2);
});

