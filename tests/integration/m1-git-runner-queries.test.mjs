import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  discoverRepositories,
  normalizeFsPath,
  toFileUri,
  toPathKey,
} from '../../sidecars/panel/backend/discovery.mjs';
import {
  AUTO_STASH_MESSAGE,
  detectBaseBranch,
  detectInProgressOp,
  discoverAndBuildSnapshotBase,
  hasAutoStashEntry,
  queryBranches,
  queryCommitDetail,
  queryCommitGraph,
  queryCommitStats,
  queryRemotes,
  queryWorktreeStatus,
  queryWorktreesOverview,
} from '../../sidecars/panel/backend/git-queries.mjs';
import {
  AppError,
  ERROR_CODES,
  buildGitArgs,
  runGitNetwork,
  runGitRead,
  runGitWrite,
} from '../../sidecars/panel/backend/git-runner.mjs';

function execGit(args, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, {
      cwd,
      windowsHide: true,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const out = [];
    const err = [];
    child.stdout.on('data', (chunk) => out.push(chunk));
    child.stderr.on('data', (chunk) => err.push(chunk));
    child.once('error', reject);
    child.once('close', (code) => {
      const stdout = Buffer.concat(out).toString('utf8');
      const stderr = Buffer.concat(err).toString('utf8');
      if (code !== 0) {
        reject(new Error(`git ${args.join(' ')} failed (${code}): ${stderr}`));
        return;
      }
      resolve(stdout.trim());
    });
  });
}

async function initConfiguredRepo(repoDir, branch = 'main') {
  fs.mkdirSync(repoDir, { recursive: true });
  await execGit(['init', '-b', branch], repoDir);
  await execGit(['config', 'user.name', 'Test User'], repoDir);
  await execGit(['config', 'user.email', 'test@example.com'], repoDir);
}

test('集成测试：多仓库去重、Worktree 顺序前缀匹配、非 Git 忽略、Submodule 边界与 Bare 仓库', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'm1-int-discovery-'));
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const nonGitDir = path.join(root, 'plain-dir');
  fs.mkdirSync(nonGitDir, { recursive: true });

  const subSource = path.join(root, 'sub-source');
  await initConfiguredRepo(subSource, 'main');
  fs.writeFileSync(path.join(subSource, 'sub.txt'), 'submodule content\n');
  await execGit(['add', '--', 'sub.txt'], subSource);
  await execGit(['commit', '-m', 'init submodule'], subSource);

  const repoMain = path.join(root, 'repo-alpha');
  await initConfiguredRepo(repoMain, 'main');
  fs.mkdirSync(path.join(repoMain, 'packages', 'web'), { recursive: true });
  fs.writeFileSync(path.join(repoMain, 'packages', 'web', 'index.js'), 'console.log(1);\n');
  await execGit(['add', '--', 'packages/web/index.js'], repoMain);
  await execGit(['commit', '-m', 'init alpha'], repoMain);

  // 嵌套 Submodule 不应在打开父仓库时被自动当作独立仓库
  await execGit(['-c', 'protocol.file.allow=always', 'submodule', 'add', subSource, 'libs/sub'], repoMain);
  await execGit(['commit', '-m', 'add submodule'], repoMain);

  // 同前缀目录与 linked worktree，校验按路径段边界精确命中而非字符串前向误匹配
  const repoMainWt = path.join(root, 'repo-alpha-wt');
  const similarNamedNonGit = path.join(root, 'repo-alpha-wt-sibling');
  fs.mkdirSync(similarNamedNonGit, { recursive: true });
  await execGit(['worktree', 'add', '-b', 'feat-wt', repoMainWt], repoMain);

  const bareRepo = path.join(root, 'remote-bare.git');
  await execGit(['clone', '--bare', repoMain, bareRepo], root);

  const subWorktree = path.join(repoMain, 'libs', 'sub');

  const dedupedMainFirst = await discoverRepositories([
    toFileUri(nonGitDir),
    toFileUri(similarNamedNonGit),
    toFileUri(path.join(repoMain, 'packages', 'web')),
    toFileUri(repoMainWt),
  ]);
  assert.equal(dedupedMainFirst.length, 1);
  assert.equal(dedupedMainFirst[0].worktreePath, normalizeFsPath(repoMain));
  assert.equal(dedupedMainFirst[0].branch, 'main');
  assert.equal(dedupedMainFirst[0].isBare, false);

  const dedupedWtFirst = await discoverRepositories([
    toFileUri(repoMainWt),
    toFileUri(repoMain),
  ]);
  assert.equal(dedupedWtFirst.length, 1);
  assert.equal(dedupedWtFirst[0].worktreePath, normalizeFsPath(repoMainWt));
  assert.equal(dedupedWtFirst[0].branch, 'feat-wt');
  assert.equal(dedupedWtFirst[0].gitCommonDir, dedupedMainFirst[0].gitCommonDir);
  assert.notEqual(dedupedWtFirst[0].gitDir, dedupedMainFirst[0].gitDir);

  // 仅当显式将 Submodule 目录作为 Workspace 根打开时视为独立 Repository
  const withSubmoduleOpened = await discoverRepositories([
    toFileUri(repoMain),
    toFileUri(subWorktree),
  ]);
  assert.equal(withSubmoduleOpened.length, 2);
  assert.equal(withSubmoduleOpened[1].worktreePath, normalizeFsPath(subWorktree));

  const bareSnapshot = await discoverAndBuildSnapshotBase({
    workspaceUris: [toFileUri(bareRepo)],
  });
  assert.equal(bareSnapshot.repositories.length, 1);
  assert.equal(bareSnapshot.activeRepo.isBare, true);
  assert.equal(bareSnapshot.activeRepo.worktreePath, null);
  assert.equal(bareSnapshot.activeRepo.branch, 'main');
  assert.deepEqual(bareSnapshot.changes, { conflicted: [], staged: [], unstaged: [], truncated: false });
  assert.ok(bareSnapshot.graph.commits.length >= 2);
});

test('集成测试：unborn 仓库、中文路径、-weird.txt、MM 双态、Detached HEAD 与 Merge Commit 详情', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'm1-int-queries-'));
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const upstreamBare = path.join(root, 'upstream.git');
  await execGit(['init', '--bare', '-b', 'main', upstreamBare], root);

  const repoDir = path.join(root, 'work');
  await initConfiguredRepo(repoDir, 'main');
  await execGit(['remote', 'add', 'origin', upstreamBare], repoDir);

  // 1) 0 提交 unborn 仓库兼容
  fs.writeFileSync(path.join(repoDir, 'first.txt'), 'draft');
  await execGit(['add', '--', 'first.txt'], repoDir);
  const unbornSnap = await discoverAndBuildSnapshotBase({
    workspaceUris: [toFileUri(repoDir)],
    graphScope: 'auto',
  });
  assert.equal(unbornSnap.activeRepo.isUnborn, true);
  assert.deepEqual(unbornSnap.graph.commits, []);
  assert.equal(unbornSnap.changes.staged.length, 1);
  assert.deepEqual(unbornSnap.activeRepo.remotes, ['origin']);

  const unbornAllGraph = await queryCommitGraph(repoDir, { scope: 'all', isUnborn: true });
  assert.deepEqual(unbornAllGraph.commits, []);

  // 2) 建立历史、重命名、Merge Commit、Co-authored-by 与已删文件
  fs.writeFileSync(path.join(repoDir, 'to-delete.txt'), 'bye\n');
  fs.writeFileSync(path.join(repoDir, 'rename src.txt'), 'line1\nline2\nline3\nline4\n');
  await execGit(['add', '--', 'to-delete.txt', 'rename src.txt'], repoDir);
  await execGit(['commit', '-m', 'root commit'], repoDir);
  await execGit(['push', '-u', 'origin', 'main'], repoDir);

  await execGit(['checkout', '-b', 'feature'], repoDir);
  await execGit(['mv', '--', 'rename src.txt', 'rename dest.txt'], repoDir);
  await execGit(['rm', '--', 'to-delete.txt'], repoDir);
  fs.mkdirSync(path.join(repoDir, '中文 目录'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, '中文 目录', '新 文件.txt'), 'feat\n');
  await execGit(['add', '--', '中文 目录/新 文件.txt'], repoDir);
  await execGit(['commit', '-m', 'feat: rename and delete'], repoDir);

  await execGit(['checkout', 'main'], repoDir);
  fs.writeFileSync(path.join(repoDir, 'main-only.txt'), 'ahead\n');
  await execGit(['add', '--', 'main-only.txt'], repoDir);
  await runGitWrite(['commit', '-F', '-'], {
    cwd: repoDir,
    input: 'main work\n\n通过 stdin 写入 UTF-8 提交说明。\n',
  });

  const mergeMessage = [
    'merge: integrate feature',
    '',
    'Merge body line.',
    '',
    'Co-authored-by: Pair Dev <pair@example.com>',
  ].join('\n');
  await runGitWrite(['merge', '--no-ff', '-m', mergeMessage, '--end-of-options', 'feature'], {
    cwd: repoDir,
  });

  const mergeSha = await execGit(['rev-parse', 'HEAD'], repoDir);
  const mergeDetail = await queryCommitDetail(repoDir, mergeSha);
  assert.equal(mergeDetail.subject, 'merge: integrate feature');
  assert.equal(mergeDetail.body, 'Merge body line.');
  assert.deepEqual(mergeDetail.coAuthors, [{ name: 'Pair Dev', email: 'pair@example.com' }]);
  // 相对第一父提交：纯重命名 0 行、删除 to-delete.txt 1 行、新增「中文 目录/新 文件.txt」1 行
  assert.deepEqual(await queryCommitStats(repoDir, mergeSha), { files: 3, insertions: 1, deletions: 1 });

  const renamedFile = mergeDetail.files.find((item) => item.status === 'R');
  assert.ok(renamedFile, 'Merge commit detail should detect renamed file');
  assert.equal(renamedFile.origPath, 'rename src.txt');
  assert.equal(renamedFile.path, 'rename dest.txt');
  assert.equal(renamedFile.existsInWorktree, true);
  assert.ok(renamedFile.fileUri.startsWith('file:///'));

  const deletedFile = mergeDetail.files.find((item) => item.path === 'to-delete.txt');
  assert.ok(deletedFile);
  assert.equal(deletedFile.status, 'D');
  assert.equal(deletedFile.existsInWorktree, false);
  assert.equal(deletedFile.fileUri, null);

  // 3) 分页 hasMore 与 2000 软上限标记
  const paged = await queryCommitGraph(repoDir, { scope: 'auto', limit: 2, upstream: 'origin/main' });
  assert.equal(paged.commits.length, 2);
  assert.equal(paged.hasMore, true);
  assert.equal(paged.reachedSoftLimit, false);

  const softLimitGraph = await queryCommitGraph(repoDir, { scope: 'all', limit: 2000 });
  assert.equal(softLimitGraph.hasMore, false);
  assert.equal(softLimitGraph.reachedSoftLimit, true);
  assert.equal(softLimitGraph.commits.length, 4);

  // 4) 中文路径、-weird.txt 与 MM 双态工作区变更
  fs.writeFileSync(path.join(repoDir, '中文 目录', '新 文件.txt'), 'staged content\n');
  await execGit(['add', '--', '中文 目录/新 文件.txt'], repoDir);
  fs.writeFileSync(path.join(repoDir, '中文 目录', '新 文件.txt'), 'unstaged override\n');
  fs.writeFileSync(path.join(repoDir, '-weird.txt'), 'leading dash\n');

  const statusResult = await queryWorktreeStatus(repoDir);
  assert.equal(statusResult.branchInfo.ahead, 3);
  assert.equal(statusResult.branchInfo.behind, 0);
  assert.ok(statusResult.changes.staged.some((item) => item.path === '中文 目录/新 文件.txt' && item.status === 'M'));
  assert.ok(statusResult.changes.unstaged.some((item) => item.path === '中文 目录/新 文件.txt' && item.status === 'M' && !item.untracked));
  assert.ok(statusResult.changes.unstaged.some((item) => item.path === '-weird.txt' && item.status === 'U' && item.untracked));

  // 5) Detached HEAD 探测
  await execGit(['reset', '--hard', 'HEAD'], repoDir);
  fs.rmSync(path.join(repoDir, '-weird.txt'), { force: true });
  const prevSha = await execGit(['rev-parse', 'HEAD~1'], repoDir);
  await execGit(['checkout', '--detach', prevSha], repoDir);
  const detachedSnap = await discoverAndBuildSnapshotBase({
    workspaceUris: [toFileUri(repoDir)],
  });
  assert.equal(detachedSnap.activeRepo.isDetached, true);
  assert.equal(detachedSnap.activeRepo.branch, null);
  assert.equal(detachedSnap.activeRepo.headOid, prevSha);
  assert.deepEqual(await queryRemotes(repoDir), ['origin']);
});

test('集成测试：status 超过上限时只保留前 maxEntries 条、置 truncated: true 并提前结束 git 进程', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'm1-int-truncate-'));
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  await initConfiguredRepo(root, 'main');
  for (let i = 0; i < 300; i += 1) {
    fs.writeFileSync(path.join(root, `f-${i}.txt`), '');
  }

  const exitCodes = [];
  const observeRead = async (args, options) => {
    const result = await runGitRead(args, options);
    exitCodes.push(result.exitCode);
    return result;
  };

  const { changes } = await queryWorktreeStatus(root, { maxEntries: 50, runGitRead: observeRead });
  assert.equal(changes.truncated, true);
  assert.equal(changes.unstaged.length, 50);
  assert.deepEqual(exitCodes, [null], '超限后 git 进程应被主动结束，而不是等它自然退出');

  const full = await queryWorktreeStatus(root, { runGitRead: observeRead });
  assert.equal(full.changes.truncated, false);
  assert.equal(full.changes.unstaged.length, 300);
  assert.equal(exitCodes.at(-1), 0);
});

test('集成测试：.git/index.lock 退避重试 3 次返回 GIT_LOCKED 且不删原锁文件，瞬时解锁后可成功', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'm1-int-lock-'));
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  await initConfiguredRepo(root, 'main');
  const filePath = path.join(root, 'item.txt');
  fs.writeFileSync(filePath, 'v1');
  const lockPath = path.join(root, '.git', 'index.lock');
  fs.writeFileSync(lockPath, 'keep-user-lock');

  const t0 = Date.now();
  await assert.rejects(
    () => runGitWrite(buildGitArgs('add', { paths: ['item.txt'] }), { cwd: root }),
    (err) => {
      assert.ok(err instanceof AppError);
      assert.equal(err.code, ERROR_CODES.GIT_LOCKED);
      assert.equal(err.statusCode, 409);
      assert.match(err.detail, /index\.lock/i);
      return true;
    }
  );
  const elapsedMs = Date.now() - t0;
  assert.ok(elapsedMs >= 600, `Expected 80+200+400ms retries, got ${elapsedMs}ms`);
  assert.equal(fs.existsSync(lockPath), true, 'Must never delete existing user .lock file');
  assert.equal(fs.readFileSync(lockPath, 'utf8'), 'keep-user-lock');

  const releaseTimer = setTimeout(() => {
    fs.rmSync(lockPath, { force: true });
  }, 140);
  t.after(() => clearTimeout(releaseTimer));

  await runGitWrite(buildGitArgs('add', { paths: ['item.txt'] }), { cwd: root });
  const { changes } = await queryWorktreeStatus(root);
  assert.equal(changes.staged.length, 1);
  assert.equal(changes.staged[0].path, 'item.txt');
});

test('集成测试：127.0.0.1 HTTP 401 非交互 <2s 快速失败返回 AUTH_REQUIRED 且支持超时强杀', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'm1-int-auth-'));
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  await initConfiguredRepo(root, 'main');

  const authServer = http.createServer((req, res) => {
    res.writeHead(401, {
      'WWW-Authenticate': 'Basic realm="GitAuthTest"',
      Connection: 'close',
    });
    res.end('Unauthorized');
  });
  await new Promise((resolve) => authServer.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    authServer.closeAllConnections?.();
    authServer.close();
  });

  const { port } = authServer.address();
  await execGit(['remote', 'add', 'origin', `http://127.0.0.1:${port}/repo.git`], root);

  const startedAt = Date.now();
  await assert.rejects(
    () => runGitNetwork(['-c', 'credential.helper=', 'fetch', '--end-of-options', 'origin'], { cwd: root }),
    (err) => {
      assert.ok(err instanceof AppError);
      assert.equal(err.code, ERROR_CODES.AUTH_REQUIRED);
      assert.equal(err.statusCode, 401);
      return true;
    }
  );
  const directElapsedMs = Date.now() - startedAt;
  assert.ok(directElapsedMs < 2000, `Expected non-interactive 401 failure < 2000ms, got ${directElapsedMs}ms`);

  // 同时验证不覆写 credential.helper 时，GCM_INTERACTIVE=never 同样快速返回 AUTH_REQUIRED 而不挂起
  const gcmStartedAt = Date.now();
  await assert.rejects(
    () => runGitNetwork(['fetch', '--end-of-options', 'origin'], { cwd: root, timeoutMs: 10_000 }),
    (err) => err instanceof AppError && err.code === ERROR_CODES.AUTH_REQUIRED
  );
  const gcmElapsedMs = Date.now() - gcmStartedAt;
  assert.ok(gcmElapsedMs < 5000, `Expected GCM_INTERACTIVE=never failure well under timeout, got ${gcmElapsedMs}ms`);

  // 验证只读池 8 并发执行正常，以及网络无响应时硬超时返回 GIT_TIMEOUT (504)
  const readBatch = await Promise.all(
    Array.from({ length: 8 }, () => runGitRead(['remote'], { cwd: root }))
  );
  assert.equal(readBatch.length, 8);

  const blackholeServer = http.createServer(() => {
    // 故意不响应请求以验证硬超时强杀
  });
  await new Promise((resolve) => blackholeServer.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    blackholeServer.closeAllConnections?.();
    blackholeServer.close();
  });
  const blackholePort = blackholeServer.address().port;
  await execGit(['remote', 'set-url', 'origin', `http://127.0.0.1:${blackholePort}/hang.git`], root);

  await assert.rejects(
    () => runGitNetwork(['fetch', '--end-of-options', 'origin'], { cwd: root, timeoutMs: 300 }),
    (err) => err instanceof AppError && err.code === ERROR_CODES.GIT_TIMEOUT && err.statusCode === 504
  );
});

test('集成测试：V2 detectBaseBranch 六步优先级与本地优先 baseRef（防止未拉回本地时误判可清理）', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-int-base-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // 1) unborn 仓库返回 { baseBranch: null, baseRef: null }
  const unbornDir = path.join(root, 'unborn');
  await initConfiguredRepo(unbornDir, 'main');
  assert.deepEqual(
    await detectBaseBranch(unbornDir, [{ path: unbornDir, branch: 'main', isDetached: false, isMain: true, isBare: false }]),
    { baseBranch: null, baseRef: null },
  );

  // 2) 建立远端 bare 仓 + 主工作树 + 另一个 clone 推送新合并到 origin/main
  const bareDir = path.join(root, 'origin.git');
  await execGit(['init', '--bare', '-b', 'main', bareDir], root);
  const mainDir = path.join(root, 'main-wt');
  await initConfiguredRepo(mainDir, 'main');
  await execGit(['remote', 'add', 'origin', bareDir], mainDir);
  fs.writeFileSync(path.join(mainDir, 'base.txt'), 'init\n');
  await execGit(['add', '--', 'base.txt'], mainDir);
  await execGit(['commit', '-m', 'init'], mainDir);
  await execGit(['push', '-u', 'origin', 'main'], mainDir);
  await execGit(['remote', 'set-head', 'origin', 'main'], mainDir);

  // 在 linked worktree 建立 feat-merged-remote 分支并推到远端
  const linkedMergedRemote = path.join(root, 'wt-remote-merged');
  await execGit(['worktree', 'add', '-b', 'feat/remote-merged', linkedMergedRemote], mainDir);
  fs.writeFileSync(path.join(linkedMergedRemote, 'rf.txt'), 'remote merge\n');
  await execGit(['add', '--', 'rf.txt'], linkedMergedRemote);
  await execGit(['commit', '-m', 'feat: remote merged'], linkedMergedRemote);
  await execGit(['push', '-u', 'origin', 'feat/remote-merged'], linkedMergedRemote);

  // 用第二个 clone 把 feat/remote-merged 合并进 origin/main（但 mainDir 本地 main 不拉取）
  const otherClone = path.join(root, 'other-clone');
  await execGit(['clone', bareDir, otherClone], root);
  await execGit(['config', 'user.name', 'Other'], otherClone);
  await execGit(['config', 'user.email', 'other@example.com'], otherClone);
  await execGit(['merge', '--no-ff', '-m', 'merge remote feature', 'origin/feat/remote-merged'], otherClone);
  await execGit(['push', 'origin', 'main'], otherClone);

  // mainDir 执行 fetch，此时 origin/main 已包含 feat/remote-merged，但本地 refs/heads/main 尚未包含！
  await execGit(['fetch', 'origin'], mainDir);

  const discovered = await discoverRepositories([toFileUri(mainDir)]);
  assert.equal(discovered.length, 1);
  const baseInfo = await detectBaseBranch(mainDir, discovered[0].worktrees);
  assert.deepEqual(baseInfo, { baseBranch: 'main', baseRef: 'refs/heads/main' });

  const overview = await queryWorktreesOverview(mainDir, discovered[0].worktrees, {
    baseBranch: baseInfo.baseBranch,
    baseRef: baseInfo.baseRef,
    conversationWorktreePath: mainDir,
    selectedWorktreePath: mainDir,
  });
  const remoteMergedWt = overview.find((item) => item.branch === 'feat/remote-merged');
  assert.ok(remoteMergedWt);
  assert.equal(remoteMergedWt.isMergedIntoBase, false);
  assert.equal(remoteMergedWt.status, 'unmerged');
  assert.equal(remoteMergedWt.canRemove, false);

  // 3) 当本地 refs/heads/main 不存在但 origin/HEAD -> origin/main 存在时，回退 refs/remotes/origin/main
  const mainNoLocalDir = path.join(root, 'no-local-main');
  await execGit(['clone', bareDir, mainNoLocalDir], root);
  await execGit(['config', 'user.name', 'Test'], mainNoLocalDir);
  await execGit(['config', 'user.email', 'test@example.com'], mainNoLocalDir);
  await execGit(['checkout', '-b', 'topic'], mainNoLocalDir);
  await execGit(['branch', '-D', 'main'], mainNoLocalDir);
  await execGit(['remote', 'set-head', 'origin', 'main'], mainNoLocalDir);
  const noLocalDiscovered = await discoverRepositories([toFileUri(mainNoLocalDir)]);
  assert.deepEqual(
    await detectBaseBranch(mainNoLocalDir, noLocalDiscovered[0].worktrees),
    { baseBranch: 'main', baseRef: 'refs/remotes/origin/main' },
  );

  // 4) 步骤 2：无 origin/HEAD，使用第二个远端 upstream/HEAD -> develop
  const upstreamBare = path.join(root, 'upstream.git');
  await execGit(['init', '--bare', '-b', 'develop', upstreamBare], root);
  const step2Dir = path.join(root, 'step2');
  await initConfiguredRepo(step2Dir, 'custom-branch');
  fs.writeFileSync(path.join(step2Dir, 'a.txt'), 'a\n');
  await execGit(['add', '--', 'a.txt'], step2Dir);
  await execGit(['commit', '-m', 'init'], step2Dir);
  await execGit(['remote', 'add', 'upstream', upstreamBare], step2Dir);
  await execGit(['push', 'upstream', 'HEAD:refs/heads/develop'], step2Dir);
  await execGit(['fetch', 'upstream'], step2Dir);
  await execGit(['remote', 'set-head', 'upstream', 'develop'], step2Dir);
  assert.deepEqual(
    await detectBaseBranch(step2Dir, [{ path: step2Dir, branch: 'custom-branch', isDetached: false, isMain: true, isBare: false }]),
    { baseBranch: 'develop', baseRef: 'refs/remotes/upstream/develop' },
  );

  // 5) 步骤 3：无远端 HEAD，主工作树在常见默认名 trunk
  const step3Dir = path.join(root, 'step3');
  await initConfiguredRepo(step3Dir, 'trunk');
  fs.writeFileSync(path.join(step3Dir, 't.txt'), 't\n');
  await execGit(['add', '--', 't.txt'], step3Dir);
  await execGit(['commit', '-m', 'init trunk'], step3Dir);
  assert.deepEqual(
    await detectBaseBranch(step3Dir, [{ path: step3Dir, branch: 'trunk', isDetached: false, isMain: true, isBare: false }]),
    { baseBranch: 'trunk', baseRef: 'refs/heads/trunk' },
  );

  // 6) 步骤 4：主工作树在 feature，无远端，存在本地 master
  await execGit(['branch', 'master'], step3Dir);
  await execGit(['checkout', '-b', 'feature'], step3Dir);
  await execGit(['branch', '-D', 'trunk'], step3Dir);
  assert.deepEqual(
    await detectBaseBranch(step3Dir, [{ path: step3Dir, branch: 'feature', isDetached: false, isMain: true, isBare: false }]),
    { baseBranch: 'master', baseRef: 'refs/heads/master' },
  );

  // 7) 步骤 5：主工作树在自定义分支且无 main/master
  await execGit(['branch', '-D', 'master'], step3Dir);
  assert.deepEqual(
    await detectBaseBranch(step3Dir, [{ path: step3Dir, branch: 'feature', isDetached: false, isMain: true, isBare: false }]),
    { baseBranch: 'feature', baseRef: 'refs/heads/feature' },
  );

  // 8) 步骤 6：游离主工作树且无 main/master
  const detachedHead = await execGit(['rev-parse', 'HEAD'], step3Dir);
  await execGit(['checkout', '--detach', detachedHead], step3Dir);
  await execGit(['branch', '-D', 'feature'], step3Dir);
  assert.deepEqual(
    await detectBaseBranch(step3Dir, [{ path: step3Dir, branch: null, isDetached: true, isMain: true, isBare: false }]),
    { baseBranch: null, baseRef: null },
  );
});

test('集成测试：V2 linked worktree 冲突探测、Auto-Stash、queryBranches、Worktree 态势汇总与 snapshot 视角切换回退', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-int-wb-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const bareDir = path.join(root, 'origin.git');
  await execGit(['init', '--bare', '-b', 'main', bareDir], root);

  const mainDir = path.join(root, 'main-repo');
  await initConfiguredRepo(mainDir, 'main');
  await execGit(['remote', 'add', 'origin', bareDir], mainDir);
  fs.writeFileSync(path.join(mainDir, 'shared.txt'), 'line 1\n');
  await execGit(['add', '--', 'shared.txt'], mainDir);
  await execGit(['commit', '-m', 'init main'], mainDir);
  await execGit(['push', '-u', 'origin', 'main'], mainDir);
  await execGit(['remote', 'set-head', 'origin', 'main'], mainDir);

  // 远端独有含斜杠分支 origin/feature/v1-auth 与普通远端分支 origin/V1
  await execGit(['checkout', '-b', 'feature/v1-auth'], mainDir);
  fs.writeFileSync(path.join(mainDir, 'auth.txt'), 'auth\n');
  await execGit(['add', '--', 'auth.txt'], mainDir);
  await execGit(['commit', '-m', 'feat: v1 auth'], mainDir);
  await execGit(['push', 'origin', 'feature/v1-auth'], mainDir);
  await execGit(['checkout', 'main'], mainDir);
  await execGit(['branch', '-D', 'feature/v1-auth'], mainDir);

  await execGit(['checkout', '-b', 'V1'], mainDir);
  fs.writeFileSync(path.join(mainDir, 'v1.txt'), 'v1\n');
  await execGit(['add', '--', 'v1.txt'], mainDir);
  await execGit(['commit', '-m', 'feat: v1'], mainDir);
  await execGit(['push', 'origin', 'V1'], mainDir);
  await execGit(['checkout', 'main'], mainDir);

  // 构建 4 类 linked worktree：dirty+unmerged、unmerged(clean)、safe_to_clean、prunable
  const wtDirty = path.join(root, 'wt-dirty');
  await execGit(['worktree', 'add', '-b', 'feat/dirty', wtDirty], mainDir);
  fs.writeFileSync(path.join(wtDirty, 'dirty-commit.txt'), 'ahead\n');
  await execGit(['add', '--', 'dirty-commit.txt'], wtDirty);
  await execGit(['commit', '-m', 'feat: dirty committed'], wtDirty);
  fs.writeFileSync(path.join(wtDirty, 'dirty-wip.txt'), 'wip\n');

  const wtCleanMerged = path.join(root, 'wt-clean-merged');
  await execGit(['worktree', 'add', '-b', 'fix/clean', wtCleanMerged], mainDir);

  const wtConflict = path.join(root, 'wt-conflict');
  await execGit(['worktree', 'add', '-b', 'feat/conflict', wtConflict], mainDir);
  fs.writeFileSync(path.join(wtConflict, 'shared.txt'), 'conflict from wt\n');
  await execGit(['add', '--', 'shared.txt'], wtConflict);
  await execGit(['commit', '-m', 'wt conflict change'], wtConflict);

  const wtGone = path.join(root, 'wt-gone');
  await execGit(['worktree', 'add', '-b', 'chore/gone', wtGone], mainDir);
  fs.rmSync(wtGone, { recursive: true, force: true });

  // 主工作树也改 shared.txt 制造与 feat/conflict 的真实冲突
  fs.writeFileSync(path.join(mainDir, 'shared.txt'), 'conflict from main\n');
  await execGit(['add', '--', 'shared.txt'], mainDir);
  await execGit(['commit', '-m', 'main conflict change'], mainDir);
  const mainConflictSha = await execGit(['rev-parse', 'HEAD'], mainDir);

  // 在 linked worktree (wtConflict) 内执行 merge 触发真实冲突（Review Focus #3）
  await new Promise((resolve) => {
    const child = spawn('git', ['merge', 'main'], { cwd: wtConflict, shell: false, stdio: 'ignore' });
    child.once('close', resolve);
  });

  // Auto-Stash 探测
  assert.equal(await hasAutoStashEntry(mainDir), false);
  fs.writeFileSync(path.join(mainDir, 'shared.txt'), 'temp local edit\n');
  await execGit(['stash', 'push', '-m', AUTO_STASH_MESSAGE], mainDir);
  assert.equal(await hasAutoStashEntry(mainDir), true);

  const discovered = await discoverRepositories([toFileUri(mainDir)]);
  const wtList = discovered[0].worktrees;
  const mainMeta = wtList.find((item) => item.isMain);
  const conflictMeta = wtList.find((item) => item.branch === 'feat/conflict');
  assert.ok(mainMeta && conflictMeta);
  assert.notEqual(mainMeta.gitDir, conflictMeta.gitDir);

  // 核心校验：linked worktree 有 MERGE_HEAD，主工作树没有！
  const linkedOp = await detectInProgressOp(conflictMeta.gitDir);
  assert.deepEqual(linkedOp, { type: 'merge', targetSha: mainConflictSha });
  assert.equal(await detectInProgressOp(mainMeta.gitDir), null);

  // queryBranches 过滤 */HEAD、映射 checkedOutWorktreePath、matchingLocalBranch 及含斜杠分支
  const baseInfo = await detectBaseBranch(mainDir, wtList);
  const branches = await queryBranches(mainDir, wtList, { baseBranch: baseInfo.baseBranch, baseRef: baseInfo.baseRef });
  assert.equal(branches.baseBranch, 'main');
  assert.equal(branches.remote.some((b) => b.name.endsWith('/HEAD')), false);

  const slashRemote = branches.remote.find((b) => b.name === 'origin/feature/v1-auth');
  assert.ok(slashRemote);
  assert.equal(slashRemote.remote, 'origin');
  assert.equal(slashRemote.shortName, 'feature/v1-auth');
  assert.equal(slashRemote.matchingLocalBranch, null);

  const v1Remote = branches.remote.find((b) => b.name === 'origin/V1');
  assert.ok(v1Remote);
  assert.equal(v1Remote.matchingLocalBranch, 'V1');

  const dirtyLocal = branches.local.find((b) => b.name === 'feat/dirty');
  assert.ok(dirtyLocal);
  assert.equal(dirtyLocal.checkedOutWorktreePath, normalizeFsPath(wtDirty));
  assert.equal(dirtyLocal.isMergedIntoBase, false);

  const cleanLocal = branches.local.find((b) => b.name === 'fix/clean');
  assert.ok(cleanLocal);
  assert.equal(cleanLocal.isMergedIntoBase, true);

  // queryWorktreesOverview 验证 prunable 跳过 status 调用以及全部状态分类
  const statusCalls = [];
  const wrappedRead = async (args, opts) => {
    if (args[0] === 'status') {
      statusCalls.push(normalizeFsPath(opts.cwd));
    }
    return runGitRead(args, opts);
  };
  const overview = await queryWorktreesOverview(mainDir, wtList, {
    baseBranch: baseInfo.baseBranch,
    baseRef: baseInfo.baseRef,
    conversationWorktreePath: mainDir,
    selectedWorktreePath: wtDirty,
    runGitRead: wrappedRead,
  });
  assert.equal(statusCalls.includes(normalizeFsPath(wtGone)), false, 'prunable worktree must skip git status');
  assert.equal(overview.find((w) => w.isMain).status, 'main');
  assert.equal(overview.find((w) => w.branch === 'feat/conflict').status, 'conflicted');
  const dirtySummary = overview.find((w) => w.branch === 'feat/dirty');
  assert.equal(dirtySummary.status, 'active_dirty');
  assert.equal(dirtySummary.unmergedCommits, 1);
  assert.equal(dirtySummary.isSelected, true);
  assert.equal(overview.find((w) => w.branch === 'fix/clean').status, 'safe_to_clean');
  assert.equal(overview.find((w) => w.branch === 'fix/clean').canRemove, true);
  assert.equal(overview.find((w) => w.branch === 'chore/gone').status, 'prunable');

  // discoverAndBuildSnapshotBase：切换到 wtDirty 视角 + lastFetchedAt + branchCounts + hasAutoStash
  const fetchedAt = 1798180000000;
  const lastFetchedMap = new Map([[discovered[0].gitCommonDir, fetchedAt]]);
  const snapSelected = await discoverAndBuildSnapshotBase({
    workspaceUris: [toFileUri(mainDir)],
    selectedWorktreePath: wtDirty,
    lastFetchedAtByRepo: lastFetchedMap,
    stashPopWorktreeKeys: new Set([toPathKey(wtDirty)]),
  });
  assert.equal(snapSelected.activeRepo.worktreePath, normalizeFsPath(wtDirty));
  assert.equal(snapSelected.activeRepo.conversationWorktreePath, normalizeFsPath(mainDir));
  assert.equal(snapSelected.activeRepo.isMainWorktree, false);
  assert.equal(snapSelected.activeRepo.baseBranch, 'main');
  assert.equal(snapSelected.activeRepo.baseRef, 'refs/heads/main');
  assert.equal(snapSelected.activeRepo.lastFetchedAt, fetchedAt);
  assert.equal(snapSelected.activeRepo.hasAutoStash, true);
  assert.deepEqual(snapSelected.activeRepo.inProgressOp, { type: 'stash-pop', targetSha: null });
  assert.equal(snapSelected.activeRepo.branchCounts.local, branches.local.length);
  assert.equal(snapSelected.activeRepo.branchCounts.remote, branches.remote.length);
  assert.equal(snapSelected.worktrees.length, 5);

  // Review Focus #5：传入失效/已删除 selectedWorktreePath 时优雅回退到默认工作树不报错
  const snapFallback = await discoverAndBuildSnapshotBase({
    workspaceUris: [toFileUri(mainDir)],
    selectedWorktreePath: path.join(root, 'nonexistent-deleted-wt'),
  });
  assert.equal(snapFallback.activeRepo.worktreePath, normalizeFsPath(mainDir));
  assert.equal(snapFallback.activeRepo.isMainWorktree, true);
});

test('集成测试：V2 locked 且目录已缺失的 worktree 不报错，跳过 status 并优雅回退视角', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-int-locked-missing-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const mainDir = path.join(root, 'main-repo');
  await initConfiguredRepo(mainDir, 'main');
  fs.writeFileSync(path.join(mainDir, 'base.txt'), 'init\n');
  await execGit(['add', '--', 'base.txt'], mainDir);
  await execGit(['commit', '-m', 'init main'], mainDir);

  const lockedDir = path.join(root, 'wt-locked-missing');
  await execGit(['worktree', 'add', '-b', 'feat/locked-gone', lockedDir], mainDir);
  await execGit(['worktree', 'lock', '--reason', 'unmounted drive', lockedDir], mainDir);
  fs.rmSync(lockedDir, { recursive: true, force: true });

  const discovered = await discoverRepositories([toFileUri(mainDir)]);
  const lockedMeta = discovered[0].worktrees.find((wt) => wt.branch === 'feat/locked-gone');
  assert.ok(lockedMeta);
  assert.equal(lockedMeta.isLocked, true);
  assert.equal(lockedMeta.lockReason, 'unmounted drive');
  assert.equal(lockedMeta.prunable, false);
  assert.equal(lockedMeta.gitDir, null);

  const baseInfo = await detectBaseBranch(mainDir, discovered[0].worktrees);
  const statusCalls = [];
  const wrappedRead = async (args, opts) => {
    if (args[0] === 'status') {
      statusCalls.push(normalizeFsPath(opts.cwd));
    }
    return runGitRead(args, opts);
  };

  const overview = await queryWorktreesOverview(mainDir, discovered[0].worktrees, {
    baseBranch: baseInfo.baseBranch,
    baseRef: baseInfo.baseRef,
    conversationWorktreePath: mainDir,
    selectedWorktreePath: mainDir,
    stashPopWorktreeKeys: new Set([normalizeFsPath(lockedDir)]),
    runGitRead: wrappedRead,
  });

  assert.equal(statusCalls.includes(normalizeFsPath(lockedDir)), false);
  const lockedSummary = overview.find((wt) => wt.branch === 'feat/locked-gone');
  assert.ok(lockedSummary);
  assert.equal(lockedSummary.prunable, false);
  assert.equal(lockedSummary.isLocked, true);
  assert.equal(lockedSummary.lockReason, 'unmounted drive');
  assert.equal(lockedSummary.dirtyCount, 0);
  assert.equal(lockedSummary.conflictedCount, 0);
  assert.equal(lockedSummary.inProgressOp, null);
  assert.equal(lockedSummary.lastCommitSubject, 'init main');
  assert.equal(lockedSummary.isMergedIntoBase, true);
  assert.equal(lockedSummary.status, 'clean_active');
  assert.equal(lockedSummary.canRemove, false);

  // selectedWorktreePath 指向已删除的 locked worktree 时回退到对话工作树，不抛 ENOENT
  const snap = await discoverAndBuildSnapshotBase({
    workspaceUris: [toFileUri(mainDir)],
    selectedWorktreePath: lockedDir,
    lastFetchedAtByRepo: Object.create(null),
  });
  assert.equal(snap.activeRepo.worktreePath, normalizeFsPath(mainDir));
  assert.equal(snap.activeRepo.isMainWorktree, true);
  assert.equal(snap.activeRepo.lastFetchedAt, null);
  assert.equal(snap.worktrees.find((wt) => wt.branch === 'feat/locked-gone').status, 'clean_active');
});
