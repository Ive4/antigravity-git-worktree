# V2.1 设计规格：多仓库常驻工作条、行内分支选择器与图谱合并分支

- 日期：2026-12-25
- 状态：approved（用户已审阅交互原型并确认采用方案 2）
- 前置约束：严守 [ADR-0001](../../adr/0001-pure-official-sidecar-and-scope-focus.md)（纯官方 Sidecar、零 CDP / 宿主注入）与 [ADR-0002](../../adr/0002-zero-build-esm-and-svg-graph.md)（零构建、零外部运行时依赖、原生 ES2022 模块）

## 目标

1. **解决多仓库切换低效问题（方案 2）**：在多仓库工作区下（`repositories.length > 1`），于双行顶栏下方展示可折叠的「仓库」常驻条（单仓库自动隐藏 `0px`），每行直接显示仓库名、当前仓库的 `↓N / ↑M` 同步计数（遵循现有约束，非当前未监听仓库不显示可能过时的 `ahead`/`behind`），以及**行内分支选择按钮**；标题栏提供 **`同步切分支`** 与 **`全部更新`** 两个跨仓库批量操作。
2. **仓库行与顶栏自带即时可搜索分支选择器**：点击任意仓库行（或顶栏）的 `[⎇ 分支 ▾]` 按钮直接弹出按需加载、支持搜索过滤的浮动下拉框（涵盖本地分支、`wt:` 占用标识及远端分支检出如 `origin/V1`），不强制先切换下方视图即可修改目标仓库分支。
3. **将「分支」合并进「图谱」标签页**：移除第 3 个独立 `分支` 标签，回归 **`变更 | 图谱`** 双标签；在图谱工具栏左侧放置可折叠 **`分支 (N) ▾`** 抽屉开关（默认收起，保持图谱最大视野，偏好持久化），并在图谱提交行上的分支徽标（`.gw-ref-badge`）支持直接点击弹出快捷操作菜单（切换 / 检出本地 / 合并到当前 / 基于此新建分支 / 删除本地分支）。

## 非目标与约束

- 不向 `toRepositorySummary` 添加非当前仓库的 `ahead`/`behind`（避免显示未监听的过期同步状态，保持既有集成测试契约）。
- 不使用原生 `<select>`（避免深色主题样式割裂及无法懒加载/搜索远端分支），统一采用自定义零 `innerHTML` 可搜索浮动弹出层。
- 不改变既有单仓库行为与顶栏 `header-repo-btn`（供折叠态及现有测试兼容）。
- 旧偏好中持久化的 `activeTab: "branches"` 在读取时平滑迁移为 `"graph"`。

## 方案对比

- **方案 1**：仅提供多仓库常驻列表 + 每行独立分支下拉框，不含批量操作。
- **方案 2（已选）**：在方案 1 基础上增加 `同步切分支`（跨多仓统一切换到同名本地或远端分支，按仓库返回 `switched / already / skipped / failed` 汇总）与 `全部更新`（批量按默认更新策略与 `Auto-Stash` 更新所有可更新仓库，按仓库汇总 `updated / upToDate / conflict / skipped / failed`）。

## 关键接口与模块

- **后端**：
  - `sidecars/panel/backend/preferences.mjs`：`ALLOWED_TABS = ['changes', 'graph']`，新增 `reposCollapsed: false` 与 `graphBranchesOpen: false`。
  - `sidecars/panel/backend/git-workbench-mutations.mjs`：新增 `batchCheckoutRepos`、`batchUpdateRepos`（单仓失败隔离不中断其余仓库）。
  - `sidecars/panel/backend/api-router.mjs`：新增 `POST /api/repos/batch-checkout` 与 `POST /api/repos/batch-update`，白名单校验并复用 `resolveAuthorizedRepo`。
  - `sidecars/panel/backend/mock-fixture.mjs`：为 `docs-portal` 增加 `origin/V1` 以演示跨仓库同步切换，并实现 `batchCheckout` / `batchUpdate`。
- **前端**：
  - 新增 `sidecars/panel/public/modules/branch-picker.js`（单仓分支选择器 & 跨仓同步切分支弹出层）
  - 新增 `sidecars/panel/public/modules/repos-dock.js`（多仓库常驻折叠条与行内分支选择按钮）
  - 更新 `header-view.js`、`graph-view.js`、`api-client.js`、`i18n.js`、`public-bundle.mjs`、`index.html`、`app.js`、`styles.css`。
