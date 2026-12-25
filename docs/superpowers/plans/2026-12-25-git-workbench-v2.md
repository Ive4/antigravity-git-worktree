# Antigravity Git & Worktree 紧凑工作台（V2）实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 将 `antigravity-git-worktree` 升级为纯官方 Sidecar 机制下的 V2 Git & Worktree 紧凑工作台（A + C 融合布局、多 Worktree 态势总览与安全清理、本地/远端分支检出/新建/删除、Merge、Cherry-pick、IDEA/GitToolBox 更新引擎与定时后台 Fetch、冲突收尾 + `agentapi` AI 解冲突、统一 `1.5px` 线性图标与现代字体间距视觉重构）。

**Architecture:** 后端在零外部依赖纯 Node.js ESM 中扩展多 `Worktree` 发现与授权、批量态势查询、独立 `git-workbench-mutations.mjs` 写操作层与 13 个新增 `POST /api/*` 端点（含 `dismiss-stash`）；前端维持原生 ES2022 模块 + `public-bundle.mjs` 内存 classic-script 装配，将布局重构为紧凑顶栏 + 冲突横幅 + 智能折叠 `Worktree` 态势条 + 三标签专注工作区（`变更` / `图谱` / `分支`），统一改用内联 `1.5px` 线性 SVG 图标与 `26px` 节奏视觉系统。

**Tech Stack:** Node.js `>=20` ESM（测试需 `>=22` 内置 `node:test` + `fetch` + `WebSocket`）、Git CLI、原生 ES2022 + CSS Container Queries + 内联 SVG、Google Chrome 无头浏览器 E2E。

**Spec:** `docs/superpowers/specs/2026-12-25-git-workbench-v2-design.md`

---

## Global Constraints

- 仅使用纯官方 Sidecar 机制与本地文件系统监听，严禁 CDP（`DevToolsActivePort`）或任何宿主渲染进程注入；不修改 Antigravity 自带「概括（Overview）」面板。
- 零构建、零外部运行时依赖（Node.js `>=20` ESM 后端 + 原生 ES2022 模块前端 + 内联 SVG）。
- `sidecars/panel/public/modules/*.js` 仅允许顶层具名 `import { ... } from './...'` 与具名 `export function/class/const/let/var`（禁止 `export default`、`import * as`、`export { ... }`），且所有前端模块按拓扑顺序注册到 `sidecars/panel/public-bundle.mjs` 的 `PANEL_APP_MODULES`。
- 全部 `/api/*` 仅 `POST` JSON；Sidecar 模式由 `SidecarApp` 强制校验 `X-Sidecar-Token`，Standalone 模式校验 `Host`、`Origin`、`Content-Type` 与 `1 MiB` 请求体上限。
- 全部 Git 与 `agentapi` 调用使用 `spawn`/`execFile` 参数数组（无 shell），分支/引用/路径参数配合 `--end-of-options`，注入 `GCM_INTERACTIVE=never`、`GIT_TERMINAL_PROMPT=0`；`--continue`/`merge`/`pull` 注入 `GIT_EDITOR=true`；严禁 `--force`/`--force-with-lease` 推送及 `--force` 移除 `Worktree`；`sidecar.json` 不添加 `agent_permissions` 或 `disable_sandbox`。
- 概念命名严格遵守 `GLOSSARY.md`（`Workspace`、`Repository`、`Worktree`、`Auxiliary Pane`、`Commit Graph`、`Working Tree Changes`）；前端在 `320px / 360px / 420px / 560px` 宽度下零横向溢出（`scrollWidth <= clientWidth`），遵循宿主语义 CSS 变量与 WCAG `4.5:1` 对比度，中英词典全对称。
- 保持文档完整性：除已退役的旧图标资产外，保留与本次改动无关的现有注释与文档字符串。

## Review Focus

以下 5 类高风险边界条件已分别绑定到对应任务的测试中：

1. **含斜杠的远端分支名与非 `origin` 远端（如 `origin/feature/v1-auth`、`upstream/release/2.0`）**：剥离远端前缀必须按 `<remote>/` 精确截断而非 `.split('/')[1]`，否则会截成错误本地名 `feature`（固定测试于 Task 2、Task 3、Task 8）。
2. **含空格、中文或大小写盘符差异的 `Worktree` 路径**：`targetWorktreePath` 授权核验、主工作树/对话工作树比对全部必须经 `toPathKey()` 归一化且经数组参数 + `--end-of-options` 传递（固定测试于 Task 4、Task 5）。
3. **Linked Worktree 的 `.git` 是文件而非目录**：`MERGE_HEAD`、`CHERRY_PICK_HEAD`、`rebase-merge`、`rebase-apply` 位于该 `Worktree` 自身的 `gitDir`（`.git/worktrees/<name>`）而非 `gitCommonDir`，否则在 linked worktree 发生冲突时无法识别或误归属主工作树（固定测试于 Task 2、Task 5）。
4. **仅含未跟踪文件（无已跟踪改动）时执行 `Merge + Auto-Stash`**：`git stash push` 不会创建新 Stash，若盲目标记 `autoStashed = true` 会误 `git stash pop` 用户先前已有的无关 Stash；必须确认存在已跟踪改动且 stash 顶层 OID 确实变化后才标记 `autoStashed = true`（固定测试于 Task 4）。
5. **被移除或外部删除的 `Worktree` 恰好是前端当前 `selectedWorktreePath`**：`POST /api/snapshot` 遇到失效的 `selectedWorktreePath` 必须优雅回退至当前对话命中的默认 `Worktree`，不得卡死在 `409 NO_REPOSITORY` 死循环（固定测试于 Task 5、Task 9）。

---

## File Structure

| 操作 | 文件路径 | 单一职责 |
| --- | --- | --- |
| Modify | `sidecars/panel/backend/git-runner.mjs` | 新增 4 个 V2 错误码（`409`）与 `runAgentApi` 非 shell 执行器 |
| Modify | `sidecars/panel/backend/preferences.mjs` | 扩展 V2 偏好字段白名单、校验与默认常量 |
| Modify | `sidecars/panel/backend/discovery.mjs` | 在 `discoverRepositories` 结果中保留 `worktrees` 完整列表与 `conversationWorktreePath` |
| Modify | `sidecars/panel/backend/git-queries.mjs` | 基准分支推断、中间态与 `autoStash` 探测、多 Worktree 态势汇总、分支查询与快照扩展 |
| Create | `sidecars/panel/backend/git-workbench-mutations.mjs` | 分支切换/创建/删除、Merge、Cherry-pick、IDEA 更新、冲突收尾/AI 解冲突、Worktree 安全移除/Prune |
| Modify | `sidecars/panel/backend/git-mutations.mjs` | 确认冲突文件单行暂存安全边界；升级 `syncBranch` 并保持 `pullBranch` 向后兼容 |
| Modify | `sidecars/panel/backend/api-router.mjs` | 注册 13 个新增端点、多 Worktree 授权、`lastFetchedAt` 与 `stashPop` 内存态 |
| Modify | `sidecars/panel/backend/watcher.mjs` | 切换查看 Worktree 时同步切换工作区与 `gitDir`（含 linked worktree 冲突标记文件）监听 |
| Modify | `sidecars/panel/backend/mock-fixture.mjs` | 模拟多 Worktree、本地/远端分支（含 `origin/V1`）、更新/合并/冲突/AI 降级/清理全流程 |
| Modify | `sidecars/panel/main.mjs` | 移除 `/file-icons/*` 启动路由注册与文件读取逻辑 |
| Create | `sidecars/panel/public/modules/icons.js` | 统一 `1.5px` 圆角描边线性内联 SVG 图标集（24×24 viewBox，Lucide 风格） |
| Modify | `sidecars/panel/public/modules/file-icons.js` | 重构为 12 类克制低饱和线性文件图标（`resolveFileCategory`、`createFileIcon`） |
| Modify | `sidecars/panel/public/modules/theme.js` | 优化中英 UI 与等宽字体回退栈 |
| Modify | `sidecars/panel/public/modules/i18n.js` | 对称扩展 `zh-CN` 与 `en` V2 文案与错误码词条 |
| Modify | `sidecars/panel/public/modules/api-client.js` | 封装全部新增与扩展 `POST /api/*` 客户端方法 |
| Modify | `sidecars/panel/public/modules/graph-layout.js` | 将 `SWIMLANE_HEIGHT` 升级至 `26` 并同步节点/圆弧几何参数 |
| Create | `sidecars/panel/public/modules/header-view.js` | 紧凑双行顶栏（仓库切换、Worktree 角色/`↩ 回对话`、`↓N ↑M`、`更新 ▾`、`⚙`、分支速切） |
| Create | `sidecars/panel/public/modules/conflict-banner.js` | 冲突与 `hasAutoStash` 横幅（`✦ AI 解决冲突`、`继续`、`中止`、`关闭提示`） |
| Create | `sidecars/panel/public/modules/worktrees-view.js` | 智能折叠多 Worktree 态势条（8 级状态判定、脏态 `+N 待合并`、`↗ 合并`、`✕ 清理`、`Prune`） |
| Create | `sidecars/panel/public/modules/branches-view.js` | 分支标签页（过滤、新建、本地/远端分组、`wt:` 占用标识、检出/合并/删除） |
| Modify | `sidecars/panel/public/modules/changes-view.js` | 去重双标题、`26px` 行高、`createFileIcon`、冲突行「标记为已解决」 |
| Modify | `sidecars/panel/public/modules/graph-view.js` | `26px` 行高、`createFileIcon`、半透明引用胶囊、行内与详情卡 Cherry-pick |
| Modify | `sidecars/panel/public-bundle.mjs` | 更新 `PANEL_APP_MODULES` 拓扑顺序（移除旧图标与 `repos-view.js`，接入新模块） |
| Modify | `sidecars/panel/public/index.html`, `styles.css`, `app.js` | A + C 融合布局骨架、视觉系统重构、定时后台 Fetch、状态与弹窗总装 |
| Delete | `sidecars/panel/public/modules/repos-view.js`, `codicons.js`, `file-icon-map.js`, `sidecars/panel/public/file-icons/`, `scripts/gen-codicons.mjs`, `scripts/gen-file-icons.mjs` | 清理被新工作台与线性图标体系退役的资产 |
| Modify | `THIRD_PARTY_NOTICES.md`, `docs/adr/0001-pure-official-sidecar-and-scope-focus.md`, `docs/spec.md`, `README.md`, `README.en.md` | 更新第三方声明、ADR-0001 功能范围、规格与双语说明（含 Git Flow TODO） |
| Create | `tests/unit/v2-workbench-pure.test.mjs` | V2 纯函数单元测试（偏好、状态机、基准分支、图标完整性、新视图纯计算） |
| Create | `tests/integration/v2-workbench-git-http.test.mjs` | V2 真实多 Worktree Git 写操作与 HTTP 路由集成测试 |
| Create | `tests/browser/v2-workbench-e2e.test.mjs` | V2 无头 Chrome 端到端回归（`320–560px` 零溢出、全核心交互流程） |
| Modify | `tests/unit/m1-discovery-queries.test.mjs`, `tests/integration/m1-git-runner-queries.test.mjs`, `tests/integration/m2-mutations-watch-http.test.mjs`, `tests/unit/m4-frontend-pure.test.mjs`, `tests/unit/m5-packaging-install.test.mjs`, `tests/browser/m5-e2e-browser.test.mjs` | 对齐新结构、错误码与移除 `/file-icons/` 路由后的回归断言 |

---

### Task 1: 后端错误码、偏好配置扩展与多 Worktree 发现增强

**Files:**
- Modify: `sidecars/panel/backend/git-runner.mjs`
- Modify: `sidecars/panel/backend/preferences.mjs`
- Modify: `sidecars/panel/backend/discovery.mjs`
- Test: `tests/unit/m1-discovery-queries.test.mjs`
- Create: `tests/unit/v2-workbench-pure.test.mjs`

**Interfaces:**
- Consumes: 现有 `ERROR_CODES`、`ERROR_HTTP_STATUS`、`parseWorktreeListPorcelainZ`、`toPathKey`。
- Produces:
  - `ERROR_CODES`: 新增 `BRANCH_IN_OTHER_WORKTREE`, `BRANCH_NOT_MERGED`, `WORKTREE_NOT_CLEAN`, `NO_CONFLICT_IN_PROGRESS`（HTTP 状态码均为 `409`）。
  - `runAgentApi(args: string[], options?: { timeoutMs?: number, execFileFn?: Function }): Promise<{ ok: boolean, stdout: string, stderr: string, reason?: string }>`
  - `ALLOWED_TABS = ['changes', 'graph', 'branches']`, `ALLOWED_UPDATE_STRATEGIES = ['merge', 'rebase', 'ff-only']`, `ALLOWED_AUTO_FETCH_INTERVALS = [0, 60, 180, 300, 600]`，以及扩展后的 `DEFAULT_PREFERENCES`（新增 `activeTab: 'changes'`, `worktreesCollapsed: false`, `defaultUpdateStrategy: 'merge'`, `autoStashOnUpdate: true`, `autoFetchIntervalSec: 180`）。
  - `discoverRepositories` 每条非裸 `Repository` 记录新增：
    - `conversationWorktreePath: string`（与原 `worktreePath` 初始值一致）
    - `worktrees: Array<{ path: string, pathKey: string, gitDir: string | null, headOid: string | null, branch: string | null, isDetached: boolean, isMain: boolean, isLocked: boolean, lockReason: string | null, prunable: boolean, prunableReason: string | null }>`

- [ ] **Step 1: 编写失败的单元测试**

在 `tests/unit/v2-workbench-pure.test.mjs` 编写断言：
- 4 个新错误码在 `ERROR_CODES` 中存在且 `getHttpStatusForErrorCode` 返回 `409`。
- `runAgentApi(['send-message', 'conv-1', 'hello'], { execFileFn })` 以无 shell 数组方式调用 `'agentapi'`，传参带 `timeout: 10000`；执行抛出 `ENOENT` 时返回 `{ ok: false, stdout: '', stderr: '', reason: 'ENOENT' }` 不抛出未捕获异常。
- `validatePreferencesPatch` 与 `createPreferencesStore` 接受合法 `activeTab` / `worktreesCollapsed` / `defaultUpdateStrategy` / `autoStashOnUpdate` / `autoFetchIntervalSec`，拒绝非法值（如 `autoFetchIntervalSec: 45`、`defaultUpdateStrategy: 'squash'`、`activeTab: 'stash'`），旧偏好文件缺失新字段时回填默认值。
在 `tests/unit/m1-discovery-queries.test.mjs` 追加断言：`discoverRepositories` 对多 Worktree 仓返回完整 `worktrees`（含主工作树 `isMain: true`、关联工作树 `isMain: false`、锁定与 `prunable` 字段），且保留 `conversationWorktreePath`；通过 `parseWorktreeListPorcelainZ` 确认 `locked`、`prunable`、`gitdir` 解析正确。

- [ ] **Step 2: 运行测试验证失败**

Run: `node --test tests/unit/v2-workbench-pure.test.mjs tests/unit/m1-discovery-queries.test.mjs`
Expected: FAIL（新错误码、`runAgentApi`、新偏好字段及 `repo.worktrees` 未定义）。

- [ ] **Step 3: 实现 `git-runner.mjs`、`preferences.mjs` 与 `discovery.mjs`**

- `git-runner.mjs`：补齐 4 个 `409` 错误码映射；新增 `runAgentApi(args, { timeoutMs = 10_000, execFileFn = execFile } = {})`，校验参数为非空字符串数组且不含控制字符（防止命令注入），以 `{ timeout: timeoutMs, windowsHide: true, shell: false }` 执行 `'agentapi'` 并捕获异常返回 `{ ok: false, stdout, stderr, reason }`。
- `preferences.mjs`：导出 `ALLOWED_TABS`、`ALLOWED_UPDATE_STRATEGIES`、`ALLOWED_AUTO_FETCH_INTERVALS` 并扩展 `DEFAULT_PREFERENCES`、`validatePreferencesPatch`、`sanitizeStoredPreferences`。
- `discovery.mjs`：在 `parseWorktreeListPorcelainZ` 中保留 `isLocked` / `lockReason` / `prunable` / `prunableReason`（注意兼容 `--porcelain -z` 中无值 `locked` 与带原因 `locked <reason>`、`prunable` 与 `prunable <reason>`）；在 `discoverRepositories` 中通过 `resolveWorktreeGitDir(worktree, isMain, gitCommonDir)` 计算或保留每个非裸 Worktree 的 `gitDir`（主工作树为 `gitCommonDir`，linked worktree 从 `<wt>/.git` 文件的 `gitdir: <path>` 解析），并将完整 `worktrees` 与 `conversationWorktreePath` 附到返回对象。

- [ ] **Step 4: 运行测试验证通过**

Run: `node --test tests/unit/v2-workbench-pure.test.mjs tests/unit/m1-discovery-queries.test.mjs`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add sidecars/panel/backend/git-runner.mjs sidecars/panel/backend/preferences.mjs sidecars/panel/backend/discovery.mjs tests/unit/v2-workbench-pure.test.mjs tests/unit/m1-discovery-queries.test.mjs
git commit -m "feat(backend): add V2 error codes, preferences, agentapi runner, and full worktree discovery"
```

---

### Task 2: 后端只读查询——基准分支推断、中间态与 Auto-Stash 探测、多 Worktree 态势与分支列表

**Files:**
- Modify: `sidecars/panel/backend/git-queries.mjs`
- Test: `tests/unit/v2-workbench-pure.test.mjs`
- Test: `tests/integration/m1-git-runner-queries.test.mjs`

**Interfaces:**
- Consumes: Task 1 `discoverRepositories`（含 `worktrees` 与 `conversationWorktreePath`）、`runGitRead`、`toPathKey`。
- Produces:
  - `AUTO_STASH_MESSAGE = 'antigravity-update-autostash'`
  - `detectInProgressOp(gitDir: string | null): Promise<{ type: 'merge' | 'cherry-pick' | 'rebase', targetSha?: string | null } | null>`
  - `hasAutoStashEntry(worktreePath: string, options?: { timeoutMs?: number, runGitRead?: Function }): Promise<boolean>`
  - `detectBaseBranch(repoCwd: string, worktrees: object[], options?: { remotes?: string[], timeoutMs?: number, runGitRead?: Function }): Promise<{ baseBranch: string | null, baseRef: string | null }>`
  - `classifyWorktreeStatus(metrics: { prunable: boolean, conflictedCount: number, inProgressOp: object | null, isMain: boolean, isConversation: boolean, isLocked: boolean, dirtyCount: number, baseBranch: string | null, unmergedCommits: number | null, isMergedIntoBase: boolean | null, upstream: string | null, ahead: number }): { status: string, canRemove: boolean }`
  - `queryWorktreesOverview(repoCwd: string, discoveredWorktrees: object[], options: { baseBranch: string | null, baseRef: string | null, conversationWorktreePath: string | null, selectedWorktreePath: string | null, stashPopWorktreeKeys?: Set<string>, timeoutMs?: number, runGitRead?: Function }): Promise<WorktreeSummary[]>`
  - `queryBranches(worktreePath: string, discoveredWorktrees: object[], options: { baseBranch: string | null, baseRef: string | null, remotes?: string[], timeoutMs?: number, runGitRead?: Function }): Promise<{ baseBranch: string | null, local: object[], remote: object[] }>`
  - `discoverAndBuildSnapshotBase(params)` 扩展：支持 `selectedWorktreePath`（失效时回退至默认命中 `Worktree`）、`lastFetchedAtByRepo`、`stashPopWorktreeKeys`；返回 `worktrees` 及扩展后的 `activeRepo`（`baseBranch`, `baseRef`, `isMainWorktree`, `conversationWorktreePath`, `inProgressOp`, `hasAutoStash`, `lastFetchedAt`, `branchCounts`）。

- [ ] **Step 1: 编写失败的单元与集成测试**

- `tests/unit/v2-workbench-pure.test.mjs`：
  - `classifyWorktreeStatus` 覆盖全部 8 级优先级：验证 `prunable > conflicted > main > active_dirty > unmerged > unpushed > safe_to_clean > clean_active`；验证 `isConversation: true` 或 `isLocked: true` 时即使干净且已合入也不判为 `safe_to_clean`（`canRemove: false`）；验证 `baseBranch: null` 时绝不判为 `safe_to_clean`。
  - 远端分支前缀剥离纯函数（导出 `parseRemoteBranchName(fullRemoteName, remotes)`）：验证 `origin/V1` → `{ remote: 'origin', shortName: 'V1' }`，`origin/feature/v1-auth` → `{ remote: 'origin', shortName: 'feature/v1-auth' }`，`upstream/release/2.0` → `{ remote: 'upstream', shortName: 'release/2.0' }`（**Review Focus #1**）。
- `tests/integration/m1-git-runner-queries.test.mjs`：
  - 真实临时多 Worktree 仓库：
    1. `detectBaseBranch` 遵循 6 步优先级；当 `origin/main` 领先本地 `main` 时，`baseRef` **必须**为本地 `refs/heads/main`，验证已合入 `origin/main` 但未拉回本地 `main` 的分支仍被判定 `isMergedIntoBase: false`（不误判为 `safe_to_clean`）。
    2. 在 linked worktree 内制造真实 `git merge` 冲突：验证 `detectInProgressOp(linkedWt.gitDir)` 返回 `{ type: 'merge', targetSha: ... }`，而主工作树的 `detectInProgressOp(mainWt.gitDir)` 返回 `null`（**Review Focus #3**）。
    3. `hasAutoStashEntry` 在执行 `git stash push -m "antigravity-update-autostash"` 后返回 `true`。
    4. `queryBranches` 单次 `for-each-ref` 过滤 `*/HEAD`，正确映射 `checkedOutWorktreePath`、`matchingLocalBranch` 及含斜杠远端分支 `origin/feature/v1-auth`。
    5. `queryWorktreesOverview` 返回 `main`、`active_dirty`（同时带 `unmergedCommits > 0`）、`unmerged`、`safe_to_clean` 等准确状态。

- [ ] **Step 2: 运行测试验证失败**

Run: `node --test tests/unit/v2-workbench-pure.test.mjs tests/integration/m1-git-runner-queries.test.mjs`
Expected: FAIL。

- [ ] **Step 3: 在 `sidecars/panel/backend/git-queries.mjs` 中实现上述查询与纯函数**

- `detectInProgressOp(gitDir)` 检查 `MERGE_HEAD`、`CHERRY_PICK_HEAD`、`rebase-merge`、`rebase-apply`（均为相对传入 `gitDir` 路径，存在 `MERGE_HEAD`/`CHERRY_PICK_HEAD` 时顺手读取 40 位 targetSha）；若 `stashPopWorktreeKeys` 命中当前 `toPathKey(wt.path)` 且 `detectInProgressOp` 为 `null`，则合成 `{ type: 'stash-pop', targetSha: null }`。
- `parseRemoteBranchName(name, remotes)` 按 `remotes` 长度降序匹配 `<remote>/` 前缀，避免含 `/` 远端名或分支名误切分。
- `queryWorktreesOverview` 并发复用 `runReadFn`（受 `READ_POOL_CONCURRENCY` 限制），跳过 `prunable` 工作树的 `status` 子进程调用（直接返回 `prunable`），对每个非 `prunable` 工作树读取 `queryWorktreeStatus`、最近提交标题/时间戳、相对 `baseRef` 的 `merge-base --is-ancestor` 与 `rev-list --count <baseRef>..<headOid>`。
- `discoverAndBuildSnapshotBase`：若传入 `selectedWorktreePath`，在 `activeDiscovery.worktrees` 中按 `toPathKey` 匹配；未命中则优雅回退至 `activeDiscovery.worktreePath`（不报错）。同步计算 `branchCounts`（通过轻量 `git for-each-ref` 只统计计数，避免在大仓传回全量分支详情）。

- [ ] **Step 4: 运行测试验证通过**

Run: `node --test tests/unit/v2-workbench-pure.test.mjs tests/integration/m1-git-runner-queries.test.mjs`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add sidecars/panel/backend/git-queries.mjs tests/unit/v2-workbench-pure.test.mjs tests/integration/m1-git-runner-queries.test.mjs
git commit -m "feat(queries): add base branch inference, conflict/stash probes, worktree overview, and branch list queries"
```

---

### Task 3: 后端写操作（分支管理、Merge、Cherry-pick 与冲突文件单行暂存）

**Files:**
- Create: `sidecars/panel/backend/git-workbench-mutations.mjs`
- Modify: `sidecars/panel/backend/git-mutations.mjs`
- Create: `tests/integration/v2-workbench-git-http.test.mjs`

**Interfaces:**
- Consumes: Task 1 `ERROR_CODES`, Task 2 `detectInProgressOp`, `parseRemoteBranchName`, `queryRemotes`, `queryWorktreeStatus`, `git-runner.mjs` (`buildGitArgs`, `enqueueRepositoryWrite`, `runGitWrite`, `runGitRead`, `AppError`)。
- Produces:
  - `git-mutations.mjs`: 确认 `stageChanges({ worktreePath, paths })` 支持暂存 `conflicted` 路径，且 `commitChanges({ autoStageAll: true })` 仍阻断/排除冲突文件。
  - `git-workbench-mutations.mjs`:
    - `checkoutBranch(params: { worktreePath, gitCommonDir, gitDir?, branch?, isRemote?, localName?, remoteRef?, discoveredWorktrees? }): Promise<{ branch: string, createdTracking: boolean, remoteRef: string | null }>`
    - `createBranch(params: { worktreePath, gitCommonDir, name, startPoint?, checkout?: boolean }): Promise<{ branch: string, checkedOut: boolean }>`
    - `deleteBranch(params: { worktreePath, gitCommonDir, name, force?: boolean, discoveredWorktrees? }): Promise<{ deleted: string, forced: boolean }>`
    - `mergeBranch(params: { worktreePath, gitCommonDir, gitDir?, sourceRef, noFf?: boolean }): Promise<{ outcome: 'fast-forward' | 'merged' | 'already-up-to-date' | 'conflict', operation?: 'merge', conflictedFiles?: string[] }>`
    - `cherryPickCommit(params: { worktreePath, gitCommonDir, gitDir?, sha }): Promise<{ outcome: 'applied' | 'conflict', operation?: 'cherry-pick', conflictedFiles?: string[] }>`

- [ ] **Step 1: 编写失败的真实 Git 集成测试**

在 `tests/integration/v2-workbench-git-http.test.mjs` 构建真实本地 bare 远端 + 主工作树 + linked worktree 夹具，覆盖：
- `checkoutBranch` 切本地分支成功；切已被另一 Worktree 占用的分支抛 `BRANCH_IN_OTHER_WORKTREE` 且 `detail` 含占用路径；
- `checkoutBranch` 检出远端分支 `origin/V1` 自动创建跟踪分支 `V1`；检出 `origin/feature/v1-auth` 自动创建跟踪分支 `feature/v1-auth`（**Review Focus #1**）；当同名本地分支已存在且跟踪同一远端时直接切过去；跟踪不同远端时抛 `INVALID_REQUEST`；
- `createBranch` 非法分支名（如 `bad..name` 或 `-flag`）拒绝；合法分支创建并检出；
- `deleteBranch` 拒绝删除当前分支或其他 Worktree 占用分支；未合入分支 `force: false` 抛 `BRANCH_NOT_MERGED`，`force: true` 成功删除；
- `mergeBranch` 分别覆盖 `fast-forward`、`merged`、`already-up-to-date` 以及真实内容冲突返回 `{ outcome: 'conflict', operation: 'merge', conflictedFiles: [...] }`（不抛异常）；
- `cherryPickCommit` 非合并提交成功 `{ outcome: 'applied' }`、多父合并提交抛 `INVALID_REQUEST`、冲突提交返回 `{ outcome: 'conflict', operation: 'cherry-pick', conflictedFiles: [...] }`；
- 冲突状态下单文件调用 `stageChanges({ worktreePath, paths: ['conflict.txt'] })` 成功清空 `conflicted` 条目。

- [ ] **Step 2: 运行测试验证失败**

Run: `node --test tests/integration/v2-workbench-git-http.test.mjs`
Expected: FAIL（模块不存在）。

- [ ] **Step 3: 实现 `git-workbench-mutations.mjs` 并校验 `git-mutations.mjs`**

- 所有分支名校验复用 `git check-ref-format --branch <name>`（先拦截 `-` 开头与控制字符）。
- 占用比对按 `toPathKey` / 精确分支名检查 `discoveredWorktrees`。
- `mergeBranch` 注入 `env: { GIT_EDITOR: 'true' }` 防止交互编辑器挂起；当 exitCode 非 0 时先查 `queryWorktreeStatus`，只要 `conflicted.length > 0` 即返回 `{ outcome: 'conflict', operation: 'merge', conflictedFiles }`；否则抛出归一化 `AppError`。
- `cherryPickCommit` 先用 `git rev-list --parents -n 1 --end-of-options <sha>` 检查父提交数量 `> 1` 时拒绝；执行 `git cherry-pick --end-of-options <sha>` 同理按 `conflicted.length > 0` 返回冲突态。

- [ ] **Step 4: 运行测试验证通过**

Run: `node --test tests/integration/v2-workbench-git-http.test.mjs tests/integration/m2-mutations-watch-http.test.mjs`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add sidecars/panel/backend/git-workbench-mutations.mjs sidecars/panel/backend/git-mutations.mjs tests/integration/v2-workbench-git-http.test.mjs
git commit -m "feat(backend): add branch checkout/create/delete, merge, and cherry-pick mutations"
```

---

### Task 4: 后端写操作（IDEA 更新代码、冲突继续/中止、AI 解冲突、安全移除与 Prune Worktree）

**Files:**
- Modify: `sidecars/panel/backend/git-workbench-mutations.mjs`
- Modify: `sidecars/panel/backend/git-mutations.mjs`
- Test: `tests/integration/v2-workbench-git-http.test.mjs`

**Interfaces:**
- Consumes: Task 1 `runAgentApi`, `ERROR_CODES`, Task 2 `AUTO_STASH_MESSAGE`, `detectInProgressOp`, `detectBaseBranch`, `queryWorktreesOverview`, Task 3 冲突检测工具。
- Produces:
  - `updateBranch(params: { worktreePath, gitCommonDir, gitDir?, strategy?: 'merge' | 'rebase' | 'ff-only', autoStash?: boolean }): Promise<{ outcome: 'updated' | 'up-to-date' | 'conflict', operation?: 'merge' | 'rebase' | 'stash-pop', strategy: string, autoStashed: boolean, conflictedFiles?: string[] }>`
  - `git-mutations.mjs`: `syncBranch` 接收可选 `{ strategy, autoStash }`，内部复用 `updateBranch`（发生冲突时**中止推送**并返回 `{ outcome: 'conflict', ... }`）；`pullBranch` 未传 `strategy` 时维持 `--ff-only`，传入时委托 `updateBranch`。
  - `continueConflict(params: { worktreePath, gitCommonDir, gitDir?, isStashPop?: boolean }): Promise<{ outcome: 'completed' | 'conflict', operation?: string, conflictedFiles?: string[] }>`
  - `abortConflict(params: { worktreePath, gitCommonDir, gitDir?, isStashPop?: boolean }): Promise<{ outcome: 'aborted' }>`
  - `buildConflictResolvePrompt(ctx: { worktreePath, branch, operation, conflictedFiles, locale }): string`
  - `resolveConflictWithAi(params: { worktreePath, gitDir?, conversationId?, locale?, isStandalone?, inProgressOp?, runAgentApiFn? }): Promise<{ mode: 'sent' | 'clipboard_fallback', prompt: string, reason?: string }>`
  - `removeWorktree(params: { worktreePath, gitCommonDir, targetWorktreePath, conversationWorktreePath?, deleteBranch?: boolean, discoveredWorktrees? }): Promise<{ removedPath: string, deletedBranch: string | null, warnings: string[] }>`
  - `pruneWorktrees(params: { worktreePath, gitCommonDir }): Promise<{ pruned: true }>`

- [ ] **Step 1: 编写失败的集成测试**

向 `tests/integration/v2-workbench-git-http.test.mjs` 追加：
- `updateBranch`:
  - 分叉仓库 `strategy: 'merge'` + `autoStash: true` 有已跟踪改动：成功拉取合并并自动 pop 恢复改动；
  - 分叉仓库 `strategy: 'merge'` + `autoStash: true` 遇拉取冲突：返回 `{ outcome: 'conflict', operation: 'merge', autoStashed: true }` 且 `git stash list` 仍保留 `antigravity-update-autostash` 未被 pop；
  - 仓库**仅有未跟踪文件且预先存在一个无关手动 Stash**时执行 `merge + autoStash: true`：不得将 `autoStashed` 置为 `true`，也不得误 pop 用户的原有 Stash（**Review Focus #4**）；
  - `strategy: 'rebase'` + `autoStash: true` 成功变基且不产生多余 merge commit；
  - `strategy: 'ff-only'` 分叉时仍抛 `NON_FAST_FORWARD`；
  - `syncBranch` 在分叉仓库使用默认 `merge` 时完成更新并推送领先提交，在冲突时停止推送并返回 `{ outcome: 'conflict' }`。
- `continueConflict` / `abortConflict`：
  - Merge 冲突时 `continueConflict` 抛 `CONFLICT_BLOCKED`；手动 `stageChanges` 后 `continueConflict` 成功 `{ outcome: 'completed' }`；`abortConflict` 恢复干净；
  - `stash-pop` 态调用 `continueConflict` / `abortConflict` 抛 `INVALID_REQUEST`；无进行中操作抛 `NO_CONFLICT_IN_PROGRESS`。
- `resolveConflictWithAi`：Sidecar 模式注入 mock `runAgentApiFn` 验证参数为 `['send-message', conversationId, prompt]` 返回 `mode: 'sent'`；Standalone 或 `runAgentApiFn` 返回 `ok: false` 时优雅降级返回 `mode: 'clipboard_fallback'` 与完整 prompt。
- `removeWorktree` / `pruneWorktrees`：
  - 拒绝移除主工作树、对话工作树、锁定工作树、脏工作树（`WORKTREE_NOT_CLEAN`）、未合入工作树；
  - **含空格与中文目录名**的 `safe_to_clean` Worktree 通过 `toPathKey` 校验成功移除，且 `deleteBranch: true` 安全执行 `git branch -d`（**Review Focus #2**）；
  - 删除一个外部目录模拟 `prunable` 后，`pruneWorktrees` 成功清除元数据。

- [ ] **Step 2: 运行测试验证失败**

Run: `node --test tests/integration/v2-workbench-git-http.test.mjs`
Expected: FAIL。

- [ ] **Step 3: 实现 Task 4 全部函数并升级 `git-mutations.mjs`**

关键逻辑：`merge` + `autoStash` 仅在 `status.changes.staged.length > 0 || status.changes.unstaged.some((f) => !f.untracked)` 时记录 `beforeStashOid = git rev-parse --verify -q refs/stash` → 执行 `git stash push -m "${AUTO_STASH_MESSAGE}"` → 重新读取 `afterStashOid`，仅当 `afterStashOid && afterStashOid !== beforeStashOid` 才置 `autoStashed = true`。`removeWorktree` 后端独立重新执行 `detectBaseBranch` + `queryWorktreesOverview` 复核 `canRemove` 与 `toPathKey` 匹配，严禁传 `--force`。

- [ ] **Step 4: 运行测试验证通过**

Run: `node --test tests/integration/v2-workbench-git-http.test.mjs tests/integration/m2-mutations-watch-http.test.mjs`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add sidecars/panel/backend/git-workbench-mutations.mjs sidecars/panel/backend/git-mutations.mjs tests/integration/v2-workbench-git-http.test.mjs
git commit -m "feat(backend): add IDEA update/auto-stash, conflict lifecycle, AI resolve, and safe worktree removal"
```

---

### Task 5: API 路由扩展、多 Worktree 授权、Watcher 联动与 V2 Mock Fixture

**Files:**
- Modify: `sidecars/panel/backend/api-router.mjs`
- Modify: `sidecars/panel/backend/watcher.mjs`
- Modify: `sidecars/panel/backend/mock-fixture.mjs`
- Modify: `sidecars/panel/main.mjs`
- Test: `tests/integration/v2-workbench-git-http.test.mjs`
- Test: `tests/integration/m2-mutations-watch-http.test.mjs`

**Interfaces:**
- Consumes: Tasks 1–4 所有后端函数。
- Produces:
  - `API_ROUTES` 新增 13 个端点：`/api/branches`, `/api/branch/checkout`, `/api/branch/create`, `/api/branch/delete`, `/api/branch/merge`, `/api/commit/cherry-pick`, `/api/remote/update`, `/api/conflict/continue`, `/api/conflict/abort`, `/api/conflict/ai-resolve`, `/api/conflict/dismiss-stash`, `/api/worktree/remove`, `/api/worktree/prune`。
  - `api-router.mjs` 内部维护 `lastFetchedAtByRepo`（按 `gitCommonDir` 键）、`stashPopWorktreeKeys`（按 `toPathKey(wtPath)` 键）与 `dismissedAutoStashKeys`（按 `toPathKey(wtPath)` 键，下次 `update` 产生新 stash 时清除）。
  - `mock-fixture.mjs` 导出完整的上述端点内存模拟方法（含 `main` / `feat/auth` / `fix/gap` 三个 Worktree、`origin/V1` 与 `origin/feature/v1-auth` 分支、冲突与 AI 降级、移除/Prune）。
  - `main.mjs` 移除 `FILE_ICON_ROUTE_PREFIX`、`readFileIcon` 及启动时的 `file-icons` 路由注册循环。

- [ ] **Step 1: 编写失败的 HTTP 路由与 Watcher 集成测试**

- `tests/integration/v2-workbench-git-http.test.mjs`：
  - 验证全部 13 个新端点经 HTTP `POST` 正常鉴权、拒绝非法字段、拒绝越界外部路径（`409 NO_REPOSITORY`）；
  - 验证 `cacheDiscoveredRepos` 授权同仓所有非裸 linked worktree，且 `POST /api/snapshot` 传入已删除或失效的 `selectedWorktreePath` 时优雅回退至默认 `Worktree` 而非报 `409`（**Review Focus #5**）；
  - 验证 `POST /api/snapshot` 切换至含空格/中文路径的 linked worktree 时成功返回该 worktree 的状态与 `worktrees` 列表（**Review Focus #2**）；
  - 验证 `POST /api/remote/fetch` 更新 `lastFetchedAt` 且在 `POST /api/snapshot` / `/api/status` 中回传；
  - 验证 `POST /api/conflict/dismiss-stash` 清除 `stashPop` 内存态与 `hasAutoStash` 提示；
  - 验证 `?fixture=mock` 下多 Worktree、分支列表、远端检出 `origin/V1`、合并冲突、AI 解冲突降级、Worktree 移除可用。
- `tests/integration/m2-mutations-watch-http.test.mjs`：
  - 将原检查 `/file-icons/file_type_js.svg` 的 2 处断言更新为确认 `/file-icons/*` 返回 `404` / 未注册（因为已在 V2 设计中退役）；
  - 追加 Watcher 测试：切换目标至 linked worktree 后，向其 `.git/worktrees/<name>/MERGE_HEAD` 写入内容能触发 `metadata` 刷新事件（**Review Focus #3**）。

- [ ] **Step 2: 运行测试验证失败**

Run: `node --test tests/integration/v2-workbench-git-http.test.mjs tests/integration/m2-mutations-watch-http.test.mjs`
Expected: FAIL。

- [ ] **Step 3: 修改 `api-router.mjs`、`watcher.mjs`、`mock-fixture.mjs` 与 `main.mjs`**

- `api-router.mjs`：`cacheDiscoveredRepos` 遍历每个已发现 `Repository` 的 `worktrees`（非裸、非 `prunable`）逐一登记入 `authorizedByWorktreeKey`；`buildSnapshotCacheKey` 纳入 `selectedWorktreePath`；`/api/remote/sync` 未显式传 `strategy` / `autoStash` 时从 `preferencesStore.load()` 读取；所有冲突/分支/Worktree 写操作后触发 `bumpRepoRevision(repo, { repositoryWide: true })`。
- `watcher.mjs`：确认 `buildWatcherTargetKey` 包含 `gitDir` 与 `worktreePath`，确保切换同仓不同 Worktree 时重建工作区与 `gitDir` 监听。
- `mock-fixture.mjs`：实现 3 Worktree（`main`、`feat/auth` 含脏改动与待合并提交、`fix/gap` 干净已合入可清理）、`origin/V1` / `origin/feature/v1-auth` 与全部新操作内存状态机（含一个可触发冲突的 mock 分支/提交，便于 E2E 完整演练冲突横幅与 AI 解冲突降级）。
- `main.mjs`：删除 `FILE_ICON_ROUTE_PREFIX`、`FILE_ICON_HEADERS`、`readFileIcon` 及 Sidecar/Standalone 中的 `/file-icons/` 分发代码。

- [ ] **Step 4: 运行测试验证通过**

Run: `node --test tests/integration/v2-workbench-git-http.test.mjs tests/integration/m2-mutations-watch-http.test.mjs`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add sidecars/panel/backend/api-router.mjs sidecars/panel/backend/watcher.mjs sidecars/panel/backend/mock-fixture.mjs sidecars/panel/main.mjs tests/integration/v2-workbench-git-http.test.mjs tests/integration/m2-mutations-watch-http.test.mjs
git commit -m "feat(api): wire V2 workbench routes, multi-worktree auth, linked gitDir watcher, and mock fixture"
```

---

### Task 6: 前端视觉基础设施——`1.5px` 线性图标、12 类文件图标、字体栈、i18n、API Client 与 `26px` 泳道几何

**Files:**
- Create: `sidecars/panel/public/modules/icons.js`
- Modify: `sidecars/panel/public/modules/file-icons.js`
- Modify: `sidecars/panel/public/modules/theme.js`
- Modify: `sidecars/panel/public/modules/i18n.js`
- Modify: `sidecars/panel/public/modules/api-client.js`
- Modify: `sidecars/panel/public/modules/graph-layout.js`
- Modify: `sidecars/panel/public-bundle.mjs`
- Modify: `THIRD_PARTY_NOTICES.md`
- Delete: `sidecars/panel/public/modules/codicons.js`, `sidecars/panel/public/modules/file-icon-map.js`, `sidecars/panel/public/file-icons/`, `scripts/gen-codicons.mjs`, `scripts/gen-file-icons.mjs`
- Test: `tests/unit/m4-frontend-pure.test.mjs`
- Test: `tests/unit/v2-workbench-pure.test.mjs`

**Interfaces:**
- Consumes: Task 1 新错误码与偏好键名，Task 5 全部 API 路由路径。
- Produces:
  - `icons.js`: `ICON_SVG_SPECS`（24×24 viewBox、`stroke-width="1.5"`、圆角端点）、`createIcon(doc, name, className = '')` 返回 `<svg>` 元素（无 `innerHTML` 字符串拼接，用 `createElementNS` 创建节点）。
  - `file-icons.js`: `FILE_CATEGORIES`（12 类：`code`, `script`, `style`, `doc`, `config`, `shell`, `test`, `image`, `git`, `binary`, `folder`, `file`）、`resolveFileCategory(relPath)`、`createFileIcon(doc, relPath, className = '')`。
  - `theme.js`: 更新 `DEFAULT_UI_FONT_STACK`（含 `"Inter", "PingFang SC", "Segoe UI Variable", "Segoe UI", "Microsoft YaHei UI", "Microsoft YaHei"`）与 `DEFAULT_MONO_FONT_STACK`（含 `"JetBrains Mono", "Cascadia Mono", "SF Mono"`）。
  - `i18n.js`: 中英双语全对称词典，覆盖所有 V2 顶栏/Worktree/分支/冲突/设置/错误码文案。
  - `api-client.js`: 新增 `fetchBranches`, `checkoutBranch`, `createBranch`, `deleteBranch`, `mergeBranch`, `cherryPickCommit`, `updateBranch`, `continueConflict`, `abortConflict`, `resolveConflictWithAi`, `dismissStashConflict`, `removeWorktree`, `pruneWorktrees`。
  - `graph-layout.js`: `SWIMLANE_HEIGHT = 26`，同步 `SWIMLANE_CURVE_RADIUS`、`CIRCLE_RADIUS` 与纵向连线中点坐标。

- [ ] **Step 1: 编写失败的单元测试**

- `tests/unit/v2-workbench-pure.test.mjs`：
  - 验证 `icons.js` 中每个图标均使用 `24×24` viewBox、`stroke-width="1.5"` 且无未知图标报错；
  - 验证 `resolveFileCategory` 准确将 `app.ts` → `code`、`index.mjs` → `script`、`styles.css` → `style`、`README.md` → `doc`、`package.json`/`.env.local` → `config`、`install.sh`/`install.ps1` → `shell`、`foo.test.mjs` → `test`、`logo.png` → `image`、`.gitignore` → `git`、`font.woff2`/`a.zip` → `binary`、`tests/` → `folder`、`unknown.zzq`/`constructor` → `file`；
  - 验证 `api-client.js` 全部 13 个新方法以 `POST` + 自动透传 `workspaceUris`（仓库级方法）调用对应路径；
  - 验证 `graph-layout.js` 中 `SWIMLANE_HEIGHT === 26`，单线、分叉、多父 Merge 与传入/传出虚拟行坐标连续且垂直中点为 `13`。
- 更新 `tests/unit/m4-frontend-pure.test.mjs`：验证 `i18n` 中英词典对称且覆盖 4 个新错误码；移除已退役 `codicons`/`vscode-icons` 5 层映射断言，替换为新图标与 `file-icons.js` 断言；更新依赖 `SWIMLANE_HEIGHT = 22` 的旧断言为 `26`。

- [ ] **Step 2: 运行测试验证失败**

Run: `node --test tests/unit/v2-workbench-pure.test.mjs tests/unit/m4-frontend-pure.test.mjs`
Expected: FAIL。

- [ ] **Step 3: 实现基础设施模块并清理旧图标资产**

- 严格遵守 `public-bundle.mjs` 具名导出语法规范；在 `PANEL_APP_MODULES` 中移除 `modules/codicons.js`、`modules/file-icon-map.js` 并加入 `modules/icons.js`。
- 删除 `codicons.js`、`file-icon-map.js`、`sidecars/panel/public/file-icons/`、`scripts/gen-codicons.mjs`、`scripts/gen-file-icons.mjs`。
- 更新 `THIRD_PARTY_NOTICES.md`：移除已删除的 `vscode-codicons` 与 `vscode-icons` 资产声明，保留 VS Code 泳道算法归属声明。

- [ ] **Step 4: 运行测试验证通过**

Run: `node --test tests/unit/v2-workbench-pure.test.mjs tests/unit/m4-frontend-pure.test.mjs`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add -A sidecars/panel/public/modules/icons.js sidecars/panel/public/modules/file-icons.js sidecars/panel/public/modules/theme.js sidecars/panel/public/modules/i18n.js sidecars/panel/public/modules/api-client.js sidecars/panel/public/modules/graph-layout.js sidecars/panel/public-bundle.mjs THIRD_PARTY_NOTICES.md tests/unit/v2-workbench-pure.test.mjs tests/unit/m4-frontend-pure.test.mjs sidecars/panel/public/modules/codicons.js sidecars/panel/public/modules/file-icon-map.js sidecars/panel/public/file-icons scripts/gen-codicons.mjs scripts/gen-file-icons.mjs
git commit -m "feat(ui-core): migrate to 1.5px linear icons, 12 file categories, V2 fonts/i18n/api-client, and 26px graph geometry"
```

---

### Task 7: 前端新视图组件——紧凑顶栏、冲突横幅与智能 Worktree 态势条

**Files:**
- Create: `sidecars/panel/public/modules/header-view.js`
- Create: `sidecars/panel/public/modules/conflict-banner.js`
- Create: `sidecars/panel/public/modules/worktrees-view.js`
- Delete: `sidecars/panel/public/modules/repos-view.js`
- Modify: `sidecars/panel/public-bundle.mjs`
- Test: `tests/unit/v2-workbench-pure.test.mjs`

**Interfaces:**
- Consumes: Task 6 `icons.js`、`i18n.js`，Task 2 `WorktreeSummary` 结构。
- Produces:
  - `header-view.js`:
    - `describeHeaderState({ repositories, activeRepo, selectedWorktreePath, preferences, isFetching, isSyncing, pendingOp, t })`（纯函数：计算仓库列表、角色徽标、`showReturnToConversation`、`behindChip` / `aheadChip`、更新按钮禁用态与文案、`lastFetchedLabel`、`showPublish`）
    - `createHeaderView(elements, deps)` -> `{ render(state), closeMenus() }`
  - `conflict-banner.js`:
    - `describeConflictBanner({ conflictedCount, inProgressOp, hasAutoStash, t })`（纯函数：返回 `{ visible, variant: 'conflict' | 'resolved' | 'stash', message, showAiResolve, showContinue, continueEnabled, showAbort, showDismiss }`）
    - `createConflictBanner(containerEl, deps)` -> `{ render(state) }`
  - `worktrees-view.js`:
    - `describeWorktreeSummaryBar(worktrees, t)`（纯函数：计算 `{ visible, total, unmergedCount, cleanableCount, prunableCount, summaryText }`，当 `worktrees.length <= 1` 时 `visible: false`）
    - `describeWorktreeRow(wt, t)`（纯函数：返回主状态胶囊、脏态补充 `+N 待合并` 徽标、`showMergeBtn`、`showCleanBtn`、不可删除原因 `title`）
    - `createWorktreesView(elements, deps)` -> `{ render(state) }`

- [ ] **Step 1: 编写失败的单元测试**

在 `tests/unit/v2-workbench-pure.test.mjs` 测试：
- `describeHeaderState`：单仓静态/多仓下拉、查看非对话 Worktree 时 `showReturnToConversation: true`、`behind: 3, ahead: 2` 各自生成可点击胶囊、无上游且有远端时 `showPublish: true`、冲突态下禁用更新；
- `describeConflictBanner`：
  - `merge` 有冲突时显示 `✦ AI 解决` + 禁用 `继续` + `中止`；
  - `merge` 无冲突时隐藏 AI 按钮、`继续` 可点；
  - `stash-pop` 无冲突时隐藏 `继续`/`中止`、显示 `关闭提示`；
  - 仅 `hasAutoStash: true` 且无冲突时显示低干扰 `variant: 'stash'` + `关闭提示`；
- `describeWorktreeSummaryBar` 与 `describeWorktreeRow`：
  - 1 个 Worktree 时 `visible: false`；3 个 Worktree（1 脏+待合并、1 可清理、1 主）时 `visible: true` 且汇总准确；
  - `active_dirty` 且 `unmergedCommits: 3` 的行主胶囊为 `active_dirty`，同时次行补充 `+3 待合并` 且 `showMergeBtn: true`。

- [ ] **Step 2: 运行测试验证失败**

Run: `node --test tests/unit/v2-workbench-pure.test.mjs`
Expected: FAIL。

- [ ] **Step 3: 实现 3 个新视图组件并更新 `PANEL_APP_MODULES`**

- 删除 `repos-view.js`，在 `PANEL_APP_MODULES` 中用 `header-view.js`、`conflict-banner.js`、`worktrees-view.js` 替换。
- 所有 DOM 操作使用 `createElement` + `textContent` + `createIcon`（严禁 `innerHTML` 拼接用户/Git 数据），保留键盘导航与 `:focus-visible` 标识。

- [ ] **Step 4: 运行测试验证通过**

Run: `node --test tests/unit/v2-workbench-pure.test.mjs`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add -A sidecars/panel/public/modules/header-view.js sidecars/panel/public/modules/conflict-banner.js sidecars/panel/public/modules/worktrees-view.js sidecars/panel/public/modules/repos-view.js sidecars/panel/public-bundle.mjs tests/unit/v2-workbench-pure.test.mjs
git commit -m "feat(ui): add compact header, conflict banner, and smart worktrees dock views"
```

---

### Task 8: 前端三标签视图——分支管理视图、升级变更视图与升级图谱视图

**Files:**
- Create: `sidecars/panel/public/modules/branches-view.js`
- Modify: `sidecars/panel/public/modules/changes-view.js`
- Modify: `sidecars/panel/public/modules/graph-view.js`
- Modify: `sidecars/panel/public-bundle.mjs`
- Test: `tests/unit/m4-frontend-pure.test.mjs`
- Test: `tests/unit/v2-workbench-pure.test.mjs`

**Interfaces:**
- Consumes: Task 6 `icons.js`、`file-icons.js`、`i18n.js`、`graph-layout.js`（`SWIMLANE_HEIGHT = 26`）。
- Produces:
  - `branches-view.js`:
    - `filterBranches(data, query)`: 即时按分支名大小写不敏感过滤 `local` 与 `remote`。
    - `resolveRemoteCheckoutAction(remoteBranch, localBranches)`: 返回 `{ kind: 'create_tracking' | 'switch_existing' | 'view_worktree' | 'prompt_name', localName, remoteRef, worktreePath? }`（兼容 `origin/feature/v1-auth` 含斜杠分支名，**Review Focus #1**）。
    - `createBranchesView(containerEl, deps)` -> `{ render(state), focusSearch() }`
  - `changes-view.js`: 移除外层重复 `更改` 标题栏；`26px` 行高与 `createFileIcon`；`合并冲突` 行新增 **`标记为已解决`** 按钮调用 `deps.onStage({ worktreePath, all: false, paths: [file.path] })`；保留 `>500` 行虚拟滚动（行高常数改为 `26`）。
  - `graph-view.js`: `26px` 行高与 `createFileIcon`；悬停动作区与提交详情卡底部新增 `Cherry-pick` 按钮（调用 `deps.onCherryPick(commit)`；对 `HEAD`、多父合并提交、冲突/游离/unborn 态禁用并设置 `title` 原因）。

- [ ] **Step 1: 编写失败的单元测试**

- `tests/unit/v2-workbench-pure.test.mjs`：
  - `filterBranches` 大小写不敏感过滤并保留空态计数；
  - `resolveRemoteCheckoutAction` 覆盖 4 个分支：无同名本地分支 → `create_tracking`（含 `origin/feature/v1-auth` → `localName: 'feature/v1-auth'`）；有同名且跟踪同远端且未占用 → `switch_existing`；有同名且被其他 Worktree 占用 → `view_worktree`；有同名但跟踪不同/未跟踪 → `prompt_name`。
- `tests/unit/m4-frontend-pure.test.mjs`：确认 `changes-view.js` 导出 `describePrimaryAction` 与新行高、冲突行不再纯只读且不污染 `autoStageAll` 文案；确认 `graph-view.js` 导出 `canCherryPickCommit(commit, activeRepo)` 纯判断函数并覆盖所有禁用条件（HEAD、merge commit、detached、unborn、conflicted）。

- [ ] **Step 2: 运行测试验证失败**

Run: `node --test tests/unit/v2-workbench-pure.test.mjs tests/unit/m4-frontend-pure.test.mjs`
Expected: FAIL。

- [ ] **Step 3: 实现 `branches-view.js` 并更新 `changes-view.js`、`graph-view.js` 与 `PANEL_APP_MODULES`**

- 确保 `changes-view.js` 虚拟滚动行高常量与 CSS 严格一致（`26px`）。
- 确保 `graph-view.js` 展开文件行 SVG 竖线、虚线行与详情卡锚点严格对齐 `SWIMLANE_HEIGHT = 26`。
- 在 `PANEL_APP_MODULES` 注册 `modules/branches-view.js`。

- [ ] **Step 4: 运行测试验证通过**

Run: `node --test tests/unit/v2-workbench-pure.test.mjs tests/unit/m4-frontend-pure.test.mjs`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add sidecars/panel/public/modules/branches-view.js sidecars/panel/public/modules/changes-view.js sidecars/panel/public/modules/graph-view.js sidecars/panel/public-bundle.mjs tests/unit/v2-workbench-pure.test.mjs tests/unit/m4-frontend-pure.test.mjs
git commit -m "feat(ui): add branches tab, mark-resolved conflict action, and cherry-pick UI at 26px row density"
```

---

### Task 9: 前端总装、A+C 紧凑视觉样式重构与 GitToolBox 定时后台 Fetch

**Files:**
- Modify: `sidecars/panel/public/index.html`
- Modify: `sidecars/panel/public/styles.css`
- Modify: `sidecars/panel/public/app.js`
- Test: `tests/unit/v2-workbench-pure.test.mjs`
- Test: `tests/unit/m4-frontend-pure.test.mjs`

**Interfaces:**
- Consumes: Tasks 6–8 全部模块与 `api-client.js`。
- Produces:
  - `app.js` 导出 `createPeriodicAutoFetchController({ getIntervalSec, isVisible, isBusy, triggerFetch, setTimeoutFn, clearTimeoutFn })` -> `{ schedule(), stop(), reschedule() }`（当 `intervalSec === 0` 或页面不可见时不触发，写操作忙碌时顺延）。
  - `index.html`: A+C 紧凑工作台 DOM 骨架（`#header-bar`、`#conflict-banner`、`#section-worktrees`、`#workbench-tabs` 三标签、各标签面板、下拉/悬浮详情卡/确认弹窗/轻提示层）。
  - `styles.css`: 全套柔和现代设计系统（`26px` 列表行、`44px` 双行 Worktree、`6px–8px` 圆角、极淡 `1px` 分界、`color-mix` 13% 底/28% 框状态胶囊、`28px` 克制主提交按钮、`tabular-nums`、容器查询兼容 `320px–560px` 零横向溢出）。

- [ ] **Step 1: 编写失败的单元测试**

- `tests/unit/v2-workbench-pure.test.mjs`：
  - `createPeriodicAutoFetchController` 使用假定时器验证：设为 `180` 秒定时触发；设为 `0` 立即停止；页面不可见暂停、切回恢复；写操作忙碌期间跳过本次并重新调度；
  - 验证 `m4-frontend-pure.test.mjs` 中的 `public-bundle` classic-script 编译测试覆盖全部新模块且不含残留 ESM `import`/`export`、HTML 不含 `type="module"`；
  - 追加图标引用一致性校验（替代旧 `codicons` 测试）：扫描 `sidecars/panel/public/**/*.js` 引用的每个 `createIcon(doc, '...')` 名称均存在于 `ICON_SVG_SPECS` 中，且无未引用死图标。

- [ ] **Step 2: 运行测试验证失败**

Run: `node --test tests/unit/v2-workbench-pure.test.mjs tests/unit/m4-frontend-pure.test.mjs`
Expected: FAIL。

- [ ] **Step 3: 重构 `index.html`、`styles.css` 与 `app.js`**

- `app.js` 核心联动：
  1. 维护 `selectedWorktreePath`：点击 Worktree 条目更新并重新 `loadSnapshot`；收到宿主 `workspace-change` 时立即置 `null` 恢复跟随新对话；当后端返回快照中的 `activeRepo.worktreePath` 与请求失效的 `selectedWorktreePath` 不一致时自动同步清空 `selectedWorktreePath`（**Review Focus #5**）。
  2. 切换至 `branches` 标签（或点击顶栏分支胶囊）时按需调用 `apiClient.fetchBranches` 并缓存，仓库 `revision` 变动或切换 Worktree 时重新加载。
  3. 三标签键盘 `ArrowLeft` / `ArrowRight` 切换与 `savePreferences({ activeTab })`。
  4. 弹窗编排：Worktree `↗ 合并`（脏工作树额外警示仅合并已提交内容）、Worktree `✕ 清理`（默认勾选安全删除本地分支 `-d`）、新建分支、远端同名冲突自定义分支名、强制删除分支 `-D` 二次红字确认、Cherry-pick 确认、中止冲突确认。
  5. `✦ AI 解决冲突` 调用 `apiClient.resolveConflictWithAi({ worktreePath, conversationId: window.sidecar?.conversationId, locale })`；`mode === 'clipboard_fallback'` 时写入剪贴板并轻提示。
  6. `update` / `sync` / `merge` / `cherry-pick` 返回 `outcome === 'conflict'` 时不弹错误红框，而是立即刷新快照亮出顶部冲突横幅并定位提示。
  7. 切仓/切 Worktree 清空提交输入框草稿；点击文件统一调用宿主原生 `toggleAuxPane({ tabType: 'fileView', uri })`。

- [ ] **Step 4: 运行全部单元测试与集成测试验证通过**

Run: `node --test tests/unit/*.test.mjs tests/integration/*.test.mjs`
Expected: PASS（含 `public-bundle` `vm.Script` 编译校验）。

- [ ] **Step 5: 提交**

```bash
git add sidecars/panel/public/index.html sidecars/panel/public/styles.css sidecars/panel/public/app.js tests/unit/v2-workbench-pure.test.mjs tests/unit/m4-frontend-pure.test.mjs
git commit -m "feat(panel): assemble A+C compact V2 workbench UI, styles overhaul, and periodic auto-fetch"
```

---

### Task 10: 无头浏览器 E2E 回归、包装测试与文档/ADR 同步

**Files:**
- Create: `tests/browser/v2-workbench-e2e.test.mjs`
- Modify: `tests/browser/m5-e2e-browser.test.mjs`
- Modify: `tests/unit/m5-packaging-install.test.mjs`
- Modify: `docs/adr/0001-pure-official-sidecar-and-scope-focus.md`
- Modify: `docs/spec.md`
- Modify: `README.md`
- Modify: `README.en.md`

**Interfaces:**
- Consumes: Tasks 1–9 完整前后端实现与 Mock Fixture。
- Produces:
  - `tests/browser/v2-workbench-e2e.test.mjs`（驱动本机 `/usr/bin/google-chrome` 验证 Standalone + `iframe` 注入模式下的 V2 核心旅程）。
  - 同步更新后的旧浏览器测试、安装打包测试、ADR-0001、规格与双语 README（含 Git Flow TODO 章节）。

- [ ] **Step 1: 编写 `tests/browser/v2-workbench-e2e.test.mjs` 与更新 `m5-packaging-install.test.mjs` / `m5-e2e-browser.test.mjs`**

E2E 必测断言：
1. 在 `320px`、`360px`、`420px`、`560px` 四档宽度及深/浅双主题下：零横向溢出（`scrollWidth <= clientWidth`）、`0` 控制台报错、`0` 失败网络请求。
2. `?fixture=mock` 多 Worktree 态势条：默认显示 3 个 Worktree，支持折叠为单行摘要并刷新保留偏好；单 Worktree 真实仓模式下自动隐藏（高度 `0`）。
3. 切换查看 `feat/auth` Worktree → 顶部显示 `↩ 回对话` → 点击回到 `main`；对 `fix/gap` 执行安全清理并确认移除成功；当 `selectedWorktreePath` 失效时页面自动回退不报错（**Review Focus #5**）。
4. 切至 `分支` 标签：搜索 `V1` → 检出远端分支 `origin/V1` 为本地跟踪分支 `V1` 并自动切换；检出 `origin/feature/v1-auth` 校验完整本地分支名 `feature/v1-auth`（**Review Focus #1**）；测试 `+ 新建分支`。
5. 切至 `图谱` 标签：行高 `26px` SVG 连续无断口，悬停提交与打开详情卡可见 `Cherry-pick` 按钮。
6. 触发合并冲突 → 冲突横幅自动出现 → 点击 `✦ AI 解决冲突` 走剪贴板降级提示 → 逐文件点击 `标记为已解决` → `继续` 变为可点并完成收尾；另外演练 `中止` 恢复干净。
7. 顶栏 `更新 ▾` 策略下拉切换与 `⚙` 偏好菜单调整自动 Fetch 间隔并验证持久化。
8. `tests/browser/m5-e2e-browser.test.mjs` 中依赖旧双区/旧 DOM 选择器或 `22px` 行高的断言按 V2 结构更新（保留对核心安全、主题对比度、键盘保焦、长列表预加载、详情卡最小遮挡与零溢出的回归验证）。
9. `tests/unit/m5-packaging-install.test.mjs` 确认不再依赖已删除的 `file-icons/` 与 `codicons.js`，并验证 `sidecar.json` 不含 `agent_permissions` 或 `disable_sandbox`。

- [ ] **Step 2: 运行新增 E2E 测试确认按预期暴露差异或直接通过**

Run: `node --test tests/browser/v2-workbench-e2e.test.mjs tests/unit/m5-packaging-install.test.mjs`
Expected: 若发现任何窄栏溢出、图标漏配或交互缺陷，就地修复对应模块并重跑直至 PASS。

- [ ] **Step 3: 更新文档与 ADR**

- `docs/adr/0001-pure-official-sidecar-and-scope-focus.md`：记录 V2 扩展为 A+C 紧凑 Git & Worktree 工作台的演进背景，同时明确继续严守「纯官方 Sidecar 规范、零 CDP 注入、不侵入宿主 Overview 面板、文件查看统一交由宿主 `fileView`」。
- `docs/spec.md`：增补 V2 核心能力、API 路由、偏好字段与 `Git Flow` 延后说明，或引用 [V2 设计规格](./superpowers/specs/2026-12-25-git-workbench-v2-design.md) 保持单一事实来源。
- `README.md` 与 `README.en.md`：同步 V2 能力介绍（Worktree 态势与清理、本地/远端分支检出、Merge/Cherry-pick、IDEA/GitToolBox 更新引擎与 AI 解冲突），移除不再存在的图标生成脚本说明，并将 **Git Flow** 明确列于 Roadmap / TODO。

- [ ] **Step 4: 运行全部三层测试套件**

Run: `node --test tests/unit/*.test.mjs tests/integration/*.test.mjs tests/browser/*.test.mjs`
Expected: PASS（0 fail）。

- [ ] **Step 5: 提交**

```bash
git add tests/browser/v2-workbench-e2e.test.mjs tests/browser/m5-e2e-browser.test.mjs tests/unit/m5-packaging-install.test.mjs docs/adr/0001-pure-official-sidecar-and-scope-focus.md docs/spec.md README.md README.en.md
git commit -m "test+docs: add V2 headless E2E coverage, update packaging tests, ADR-0001, and bilingual docs"
```
