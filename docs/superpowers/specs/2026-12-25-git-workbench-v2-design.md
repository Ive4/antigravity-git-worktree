# Antigravity 2.0 Git & Worktree 紧凑工作台设计规格（V2）

> 状态：待用户审批（设计阶段）
> 领域词汇与工程约定对齐：[GLOSSARY.md](../../../GLOSSARY.md)、[AGENTS.md](../../../AGENTS.md)、[ADR-0001](../../adr/0001-pure-official-sidecar-and-scope-focus.md)、[ADR-0002](../../adr/0002-zero-build-esm-and-svg-graph.md)。

---

## 1. 背景、目标与动机（Intent & Why）

V1 将面板范围刻意收窄为极简 VS Code 风格只读/提交侧栏（详见 [docs/spec.md](../../spec.md) 与 [ADR-0001](../../adr/0001-pure-official-sidecar-and-scope-focus.md)）。在 Antigravity 2.0 多对话、多 Worktree 并发开发的实际使用中，这一边界暴露出四类核心痛点：

1. **多 Worktree 态势不可见**：面板仅展示当前 `Workspace` 命中的单个 `Worktree`，其余同仓 `Worktree` 被丢弃；用户无法一眼区分当前在哪个 `Worktree`、各 `Worktree` 在干什么、是否有待合并内容、何时可以安全清理，也无法在面板内切换视角查看其他 `Worktree` 的 `Working Tree Changes` 与 `Commit Graph`。
2. **分支与集成工作流缺失**：没有本地与远端分支切换能力（例如无法将仅存在于 `origin` 的 `origin/V1` 检出为本地跟踪分支 `V1`），缺少新建/删除分支、`Merge`、`Cherry-pick` 以及冲突态收尾和 AI 辅助解冲突入口。
3. **代码更新体验薄弱**：后端 `pull` 与 `sync` 写死 `git pull --ff-only`，只要本地与上游分叉或存在冲突的未提交改动即中止报错、本地完全不更新；缺少 GitToolBox 式定时后台 `fetch` 与醒目的 `↓N 有更新 / ↑M 待上传` 实时提示。
4. **UI 视觉陈旧且拥挤**：Codicons 与高饱和杂乱文件图标混用、中英混排字体层级平淡、`22px` 行高与重复的「更改 / 更改」双标题拥挤、大面积刺眼纯色主按钮在宿主深浅主题下不够协调。

**V2 目标**：在严守纯官方 Sidecar 规范与零构建技术栈的前提下，将插件升级为面向 `320px–560px` 窄幅 `Auxiliary Pane` 的 **Git & Worktree 紧凑工作台**，做到多 Worktree 态势清晰、高频 Git 操作闭环、视觉现代克制。

---

## 2. 目标、非目标、反目标与约束

### 2.1 目标（Goals）

- **Multi-Worktree 态势总览与治理**：清晰标识主工作树、当前对话 `Worktree` 与其他关联 `Worktree`，回答「在干啥 / 有没有待合并 / 能不能清理」；支持切换查看视角、一键回到当前对话、快捷合并以及安全清理/Prune。
- **完整分支管理与集成工作流**：浏览与搜索本地/远端分支，切本地分支，将远端分支（如 `origin/V1`）一键检出为本地跟踪分支，新建/删除分支，识别分支的 Worktree 占用状态；支持 `Merge`、在 `Commit Graph` 行与详情卡上执行 `Cherry-pick`。
- **IDEA / GitToolBox 风格更新引擎**：定时后台静默 `git fetch --all --prune`（默认每 3 分钟，可配置开关与间隔），在顶栏醒目提示 `↓N 有更新` 与 `↑M 待上传`；提供支持 `Merge / Rebase + Auto-Stash` 的真正「更新代码（Update）」。
- **冲突处理闭环与 AI 解冲突**：检测合并、Cherry-pick 与变基中间态，弹出冲突横幅，提供 **「✦ AI 解决冲突」**（官方 `agentapi send-message` 发入当前对话，不可用时降级一键复制提示词）、`继续` 与 `中止`。
- **视觉系统全面重构**：统一 `1.5px` 圆角线性图标与低噪文件类别图标，升级中英混排字体栈与 `tabular-nums` 等宽数字，放宽至 `26px` 紧凑舒适行高，融入 Antigravity 原生柔和圆角与低饱和语义色阶。

### 2.2 非目标（Non-Goals / Deferred）

- **Git Flow**：初始化 `gitflow.*` 及 `feature / release / hotfix` 的 start/finish 明确延后至 TODO 路线图（见第 8 节），本次不纳入实施。
- **面板内新建 Worktree**：继续由 Antigravity 开新对话承担（Designer Call；若审批时有诉求可补充）。
- **强制推送（`--force` / `--force-with-lease`）**、交互式 Rebase、Hunk/行级局部暂存、以及插件内自建 Diff 查看器（打开文件继续统一调用宿主原生 `window.sidecar.ui.toggleAuxPane({ tabType: 'fileView', uri })`）。
- **向 Antigravity 宿主自带「概括（Overview）」面板插入自定义窗口或提醒**：官方 Sidecar 与 MCP App 接口不支持修改宿主固定 Overview 区块，插件仍作为右侧 `Auxiliary Pane` 独立标签页运行（用户可在宿主右键标签页选 **Pin Tab** 常驻）。

### 2.3 反目标（Anti-Goals）

以下情况即使技术上能够跑通，也视为设计失败：

- 通过 CDP（`DevToolsActivePort`）或任何非公开渠道探测、注入 Antigravity 宿主渲染进程。
- 破坏零构建、零外部运行时依赖约束（引入 Vite/React/TypeScript 编译链或 `npm` 运行时依赖）。
- 在 `320px–560px` 窄栏内产生页面级横向滚动条、卡片臃肿挤占操作空间，或在未合并、有未提交改动、被锁定或当前对话所在的 `Worktree` 上提供危险一键删除。
- 「更新代码（Update）」或冲突操作静默丢失用户未提交改动，或使 Git 子进程卡在交互式编辑器、凭据提示中。

### 2.4 硬性工程约束（Hard Engineering Constraints）

- **规范与 ADR**：严守 [AGENTS.md](../../../AGENTS.md)、[ADR-0002](../../adr/0002-zero-build-esm-and-svg-graph.md) 与 [ADR-0001](../../adr/0001-pure-official-sidecar-and-scope-focus.md) 中的纯官方 Sidecar 与零宿主注入红线（实施阶段需同步修订 ADR-0001 中关于「V1 仅只读/不切分支/无 Worktree 管理」的功能范围条款）。
- **零构建经典脚本约束（`sidecars/panel/public-bundle.mjs`）**：
  - `sidecars/panel/public/modules/*.js` 保持原生 ES2022 模块便于 `node:test` 导入，但运行时由 `public-bundle.mjs` 装配为单个 classic script。
  - 模块仅允许顶层具名 `import { ... } from './...'` 与具名 `export function/class/const/let/var`（**禁止** `export default`、`import * as`、`export { ... }`）。
  - 所有新增前端模块必须按依赖拓扑顺序注册到 `PANEL_APP_MODULES`。
- **运行时安全边界**：
  - 全部 `/api/*` 端点仅接受 `POST` JSON；Sidecar 模式由 `SidecarApp` 强制校验 `X-Sidecar-Token`；Standalone 模式强制校验 `Host` 白名单、`Origin === http://${host}`、`Content-Type: application/json` 与 `1 MiB` 请求体上限。
  - 所有 Git 与 `agentapi` 命令必须使用 `spawn` / `execFile` 参数数组（无 shell），引用与分支参数配合 `--end-of-options`，注入 `GCM_INTERACTIVE=never`、`GIT_TERMINAL_PROMPT=0`；`--continue` 类命令注入 `GIT_EDITOR=true` 阻止拉起交互编辑器。
  - 所有写操作走 `enqueueWorktreeWrite` / `enqueueRepositoryWrite` 串行队列，沿用 `.git/index.lock` 退避重试与 `createWorktreePathResolver` 越界防护。

---

## 3. 方案对比与最终选型（Approaches）

在头脑风暴阶段对比了三套工作台布局方案：

| 方案 | 核心形态 | 优点 | 代价 / 取舍 |
| --- | --- | --- | --- |
| **方案 A** | 顶部常驻态势卡 + 四标签专注工作台（`变更 / 图谱 / 分支 / Worktree`） | 窄栏留白最舒展，每个视图独享整屏高度 | 需切标签才能看到其他 Worktree 态势；变更与图谱不同屏 |
| **方案 B** | IDEA 风格紧凑顶栏 + 分支/Worktree 弹窗抽屉 + 保留「变更 / 图谱」上下双区 | 贴近 IntelliJ IDEA 肌肉记忆，可同屏边看图谱边提交 | Worktree 态势隐藏在弹窗里不够直观；矮窗口上下双区仍局促 |
| **方案 C** | 上半区常驻 Worktree 看板 + 下半区三标签（`变更 / 图谱 / 分支`） | 多 Worktree 态势永远一眼可见，切换与清理最直接 | Worktree 数量较多时上半区容易挤占下方操作空间 |

**最终选定（用户拍板）：A + C 紧凑融合方案**

- 融合 **方案 A** 的紧凑顶栏与三标签专注工作区（`变更` / `图谱` / `分支`），让主要工作区在 `320px–560px` 窄栏下保持充足可读高度与清爽视觉。
- 融合 **方案 C** 的智能 Worktree 态势条：单 Worktree 仓库自动隐藏（`0px` 占用）；多 Worktree 仓库默认紧凑展示最多 3–4 行并内部滚动，同时支持一键折叠为 `28px` 单行摘要（`Worktrees (3) · 1 待合并 · 1 可清理`）。

---

## 4. 核心交互与界面设计（UI / UX Specification）

### 4.1 整体线框图

```text
┌──────────────────────────────────────────────┐
│ [仓] my-app ▾  [主]        ↓3  ↑2  [更新 ▾]  │  ← 1. 紧凑顶栏（~56px，2 行）
│ [⎇] main ▾                ↻ 2m前         ⚙   │     分支速切 + GitToolBox 实时提醒
├──────────────────────────────────────────────┤
│ ⚠ 合并冲突 · 2 个文件  [✦ AI 解决] [继续] [中止]│  ← 2. 冲突横幅（仅冲突/中间态显示）
├──────────────────────────────────────────────┤
│ ▾ Worktrees (3) · 1 待合并 · 1 可清理    清理 │  ← 3. 智能 Worktree 态势条
│ ● main        [主·对话]             干净      │     · 单 Worktree 自动隐藏（0px）
│   feat/auth   [进行中·2] +3待合并   ↗合并     │     · 多 Worktree max-height 156px
│   fix/gap     [可清理] 已合入       ✕清理     │     · 可折叠为 28px 单行摘要
├──────────────────────────────────────────────┤
│ [ 变更 4 ]      [ 图谱 ]      [ 分支 12 ]     │  ← 4. 三标签专注工作区（32px）
├──────────────────────────────────────────────┤
│  变更：紧凑提交框 + 暂存 / 未暂存文件列表      │
│  图谱：26px SVG 泳道 + 行内展开 + Cherry-pick │
│  分支：搜索 + 新建 + 本地/远端检出 + Merge    │
└──────────────────────────────────────────────┘
```

### 4.2 紧凑顶栏（约 `54–58px`，两行排布）

- **第 1 行**：
  - **Repository 选择器**：单仓库静态展示仓库图标与名称；多仓库提供下拉菜单切换当前 `Repository`（选中后立即高亮并显示标题栏底边 `2px` 无限进度条）。
  - **Worktree 角色徽标**：显示当前所处 `Worktree` 身份（`主` / `对话` / `查看中`）。当用户手动切换视角查看非当前对话关联的 `Worktree` 时，角色徽标旁出现 **`↩ 回对话`** 快捷胶囊，一键切回当前对话的 `Worktree`。
  - **GitToolBox 实时同步胶囊**：存在上游且 `behind > 0` 时显示醒目 `↓N`（点击触发更新），`ahead > 0` 时显示 `↑M`（点击触发推送，工作区有未提交改动亦可安全推送）。
  - **紧凑「更新 ▾」分体按钮**：左侧点击按当前偏好策略执行 `POST /api/remote/update`；右侧 `▾` 弹出选项：`使用 Merge 更新`、`使用 Rebase 更新`、`仅快进 (ff-only)` 及 `Auto-Stash 自动暂存/恢复` 复选开关（修改后持久化并作为下次默认策略）。无上游或游离 HEAD 时禁用并说明原因。
  - **`⚙` 偏好菜单**：收纳后台自动 Fetch 间隔（`1 分钟` / `3 分钟` / `5 分钟` / `10 分钟` / `关闭`）、默认更新策略、Auto-Stash 开关、界面语言切换（`自动 / 简体中文 / English`）。
- **第 2 行**：
  - **当前分支胶囊**：`⎇ <branch> ▾`（游离 HEAD 显示短 SHA，unborn 显示初始分支名）；点击直接切换至「分支」标签并聚焦搜索框。
  - **检测状态**：显示距上次 Fetch 的相对时间（如 `↻ 2m前`），点击立即手动触发 `fetch --all --prune`；后台 Fetch 进行中仅旋转该图标，**不**显示顶部进度条或打扰提示。
  - **辅助快捷动作**：无上游且有远端时显示紧凑「发布分支」按钮；有未提交冲突时同步禁用相关远端写操作。
- **进度条规则**：沿用 `progress-bar.js` 的 `2px` 贴底边无限横条，仅在用户主动发起的写操作、手动刷新与切仓/切 Worktree 时显示（结束后留存 `300ms`）；文件监听、定时 Fetch 与状态轮询均不闪烁。

### 4.3 冲突横幅

当 `changes.conflicted.length > 0 || activeRepo.inProgressOp !== null || activeRepo.hasAutoStash === true` 时紧贴顶栏下方显示（仅 `hasAutoStash === true` 且无冲突/进行中操作时显示低干扰提示条，避免遮挡）：

- **信息展示**：左侧警示图标 + 当前中间态类型（`合并冲突` / `Cherry-pick 冲突` / `变基冲突` / `Stash 恢复冲突` / `冲突`）与剩余冲突文件数（若无进行中操作且 `conflictedCount === 0` 仅剩 `hasAutoStash` 时，提示「此前更新已将本地改动暂存至 Stash（`antigravity-update-autostash`），请在终端执行 `git stash pop` 恢复」并提供「关闭提示」）。
- **操作按钮**：
  - **`✦ AI 解决冲突`**（主视觉动作，仅 `conflicted.length > 0` 时显示）：调用 `POST /api/conflict/ai-resolve`。若后端成功经 `agentapi send-message` 发送到当前对话，轻提示「已发送冲突上下文到当前对话」；若处于 Standalone、`conversationId` 缺失或 `agentapi` 不可用导致降级，前端自动复制结构化提示词到剪贴板并轻提示「已复制冲突解决提示词，请粘贴到对话中」。
  - **`继续`**：仅当 `inProgressOp?.type` 为 `merge / cherry-pick / rebase` 且 `conflicted.length === 0` 时可点击；点击调用 `POST /api/conflict/continue`。（`stash-pop` 无 `--continue` 语义，解决完冲突后由用户自行确认或关闭提示。）
  - **`中止`**：仅当 `inProgressOp?.type` 属于 `merge / cherry-pick / rebase` 时显示，点击弹轻量二次确认后调用 `POST /api/conflict/abort`。
  - **`关闭提示`**：当仅剩 `stash-pop` 提示或 `hasAutoStash` 提醒且 `conflicted.length === 0` 时显示，点击后调用/标记本地已忽略直至下一次 `update` 生成新 Stash。

### 4.4 智能 Worktree 态势条（A + C 融合核心）

- **显隐与折叠**：
  - `worktrees.length <= 1` 时自动隐藏（占 `0px` 高度）。
  - `worktrees.length >= 2` 时显示。标题栏显示 `▾ Worktrees (N)` 及非零汇总（`X 待合并`、`Y 可清理`）；存在 `prunable` 记录时在标题栏右侧显示 **`Prune`** 按钮（执行 `git worktree prune`）。点击标题栏可折叠为 `28px` 单行摘要，折叠态持久化至 `worktreesCollapsed`。
- **列表布局**：
  - `max-height: 156px`（约 3.5 行可见高度，超出内部纵向滚动，`scrollbar-gutter: stable`）。
  - 每项为紧凑双行条目（约 `44px` 高）：
    - **首行**：左侧 `2px` 选中指示条（当前面板正在查看的 `Worktree` 高亮）+ 等宽分支名（`12px 500`，游离 HEAD 显示短 SHA）+ 角色微标（`主`、`对话`）+ 主生命周期状态胶囊（见下表）+ 紧凑快捷按钮（`↗ 合并`：独立于主状态胶囊，只要 `!isSelected && branch && baseBranch !== null && unmergedCommits > 0` 即显示，即使该 Worktree 当前是 `active_dirty`；`✕ 清理`：仅在 `safe_to_clean` 时显示）。
    - **次行**（`11px` 淡色单行省略）：最新提交摘要 + 相对时间 + 未提交改动数（如有，如 `2 改动`）+ 待合并补充徽标（当主状态为 `active_dirty` 且 `unmergedCommits > 0` 时显示 `+N 待合并`）+ 上游计数（如有，如 `↓1 ↑2`）。
  - 点击条目切换面板查看视角（通过 `selectedWorktreePath` 调用 `POST /api/snapshot`）；切换对话（宿主 `workspace-change`）时前端自动重置 `selectedWorktreePath = null`，恢复跟随新对话关联的 `Worktree`。点击 `↗ 合并` 时弹出确认框（目标为当前 `activeRepo` 正在查看的分支；若源 Worktree 存在未提交改动，确认框明示「仅合并已提交内容，不包含该 Worktree 中尚未提交的 N 个改动」）。

- **Worktree 生命周期状态判定状态机（严格按以下优先级取首个命中项，仅决定主状态胶囊）**：

| 优先级 | `status` | 判定条件 | 展示文案与色彩语义 | 主状态关联动作 |
| :---: | --- | --- | --- | --- |
| 1 | `prunable` | `worktree.prunable === true`（目录已缺失） | 灰/红「已失效」 | 标题栏 `Prune` 清理元数据 |
| 2 | `conflicted` | `conflictedCount > 0 \|\| inProgressOp !== null` | 红「冲突中」 | 点击查看并处理冲突 |
| 3 | `main` | `isMain === true` | 中性「主工作树」 | 查看视角（不可清理） |
| 4 | `active_dirty` | `dirtyCount > 0` | 蓝「进行中 · N 改动」 | 查看视角（若同时 `unmergedCommits > 0`，仍额外展示 `+N 待合并` 与 `↗ 合并`） |
| 5 | `unmerged` | `baseBranch !== null && unmergedCommits > 0` | 琥珀「待合并 +N」 | 查看、`↗ 合并`（不可清理） |
| 6 | `unpushed` | `upstream !== null && ahead > 0` | 琥珀「待上传 ↑M」 | 查看（不可清理） |
| 7 | `safe_to_clean` | `!isMain && !isConversation && !isLocked && dirtyCount === 0 && baseBranch !== null && isMergedIntoBase && ahead === 0` | 绿「可清理」 | 查看、`✕ 清理`（弹确认框，默认勾选同时安全删除已合并本地分支 `git branch -d`） |
| 8 | `clean_active` | 以上皆不满足（干净且已合入或无 `baseBranch`，或被对话/锁占用） | 淡蓝「当前对话」 / 中性「已锁定」 / 灰「干净」 | 查看（悬停 `title` 说明不可移除原因） |

  > 注：即使 `isConversation` 或 `isLocked` 为真且工作区存在改动或待合并提交，主状态仍优先反映真实工作状态（冲突/进行中/待合并/待上传），同时角色微标或锁图标明示不可清理；只有干净且合入后才落入 `safe_to_clean` 或 `clean_active`。

- **基准分支（`baseBranch` / `baseRef`）推断顺序（Designer Call）**：
  1. `refs/remotes/origin/HEAD` 符号引用指向的目标分支名（如 `origin/main` → `baseBranch: 'main'`）。
  2. 首个远端的 `refs/remotes/<remote>/HEAD` 符号引用目标分支名。
  3. 主工作树当前分支（若名称属于 `main` / `master` / `develop` / `trunk`）。
  4. 本地存在的 `refs/heads/main` 或 `refs/heads/master`。
  5. 主工作树当前非游离分支。
  6. 若均未命中（如无提交 unborn 仓或游离主工作树且无 `main`/`master`），返回 `baseBranch: null, baseRef: null`——此时待合并数显示 `—`，**绝不**将任何 `Worktree` 判定为 `safe_to_clean`。

  **`baseRef` 比对基准（唯一确定规则）**：确定 `baseBranch` 后，**始终优先使用本地 `refs/heads/<baseBranch>`**（若存在）；仅当本地不存在同名分支时才回退为 `refs/remotes/<remote>/<baseBranch>`（都不存在则 `baseRef = null`）。后端统一基于 `baseRef` 执行 `git merge-base --is-ancestor <wtHead> <baseRef>` 与 `git rev-list --count <baseRef>..<wtHead>` 计算 `isMergedIntoBase` 与 `unmergedCommits`——避免远端已合入但本地基准分支尚未拉取时误判为「可清理」或导致 `git branch -d` 失败。

### 4.5 三标签专注工作区

`32px` 紧凑分段标签栏，展示 `变更 N`、`图谱`、`分支 M`，支持 `ArrowLeft` / `ArrowRight` 键盘切换，选中态持久化至 `activeTab`（默认值 `'changes'`）。

#### 1. `变更` 标签（Working Tree Changes）
- **去掉重复的「更改 / 更改」双标题**：顶部直接放置紧凑提交输入卡（自适应高度 `<textarea>` + 右侧或底边克制的 `28px` 高智能主按钮）。
- 保留 `Ctrl/Cmd + Enter` 提交、不跨 Worktree 保留草稿、以及智能主按钮状态机（冲突阻断 → 有改动可提交 / 未暂存时确认自动暂存全部 → 干净且无上游时「发布分支」 → 干净且有上游更新/领先时「同步更改 ↓N ↑M」（调用已升级的 `POST /api/remote/sync`，使用用户配置的 `defaultUpdateStrategy` 与 `autoStashOnUpdate`）→ 其余禁用态「提交」）。
- 文件分组：`合并冲突`（置顶警示组，点击文件名打开宿主 `fileView`，行尾提供 **`标记为已解决`** 按钮调用 `POST /api/changes/stage` 执行 `git add`，供用户在编辑器手动解完冲突后无需切终端即可解锁顶栏 `继续`；冲突文件绝不参与提交时的自动暂存或批量放弃）、`暂存的更改`、`更改`（未暂存 + 未跟踪）。行高 **`26px`**，保持单行左右对称圆角高亮、`MM` 双态保护（放弃未暂存不伤暂存区）、单文件与批量暂存/取消暂存/确认放弃、未跟踪文件红字确认删除、以及 `>500` 行虚拟滚动。

#### 2. `图谱` 标签（Commit Graph）
- 紧凑单行工具栏：`自动 / 全部` 范围切换、转到 `HEAD`、本地搜索栏显隐、全部折叠、刷新。
- **SVG 提交拓扑图行高升级为 `26px`**（同步更新 `graph-layout.js` 的泳道间距、节点半径与贝塞尔/圆弧几何参数，确保节点、合并线、展开文件竖线与「传入/传出的更改」虚线行对齐无断口）。
- 保留点击提交行原地展开改动文件列表（点击打开宿主 `fileView`，不存在的文件置灰禁用）、最小遮挡提交详情卡（Markdown 说明、作者/共同作者、相对与绝对时间、增删统计、复制完整 SHA）、滚动预加载（`hasMore`）与软上限 `2000` 提示。
- **新增 Cherry-pick 入口**：
  - 提交行悬停/聚焦动作区增加「拣选（Cherry-pick）」图标按钮；
  - 提交详情卡底部（SHA 旁）同步增加「Cherry-pick 到当前分支」按钮。
  - 若当前处于冲突态、游离 HEAD、unborn、该提交为当前 `HEAD` 或目标为多父合并提交（`parents.length > 1`），按钮禁用并在 `title` 中说明原因；点击有效按钮弹轻量确认框（展示短 SHA、提交标题与当前目标分支），确认后调用 `POST /api/commit/cherry-pick`。

#### 3. `分支` 标签（Branches）
- 顶部搜索过滤输入框（即时按名称过滤本地与远端分支，不发后端请求）+ **`+ 新建分支`** 按钮（弹窗输入分支名，可选起点默认为当前 `HEAD`，默认创建后立即检出）。
- 下分两组可折叠列表：**`本地分支 (N)`** 与 **`远端分支 (M)`**（自动过滤 `refs/remotes/*/HEAD` 符号引用）。
- 每行高度 `26–28px`，展示等宽分支名、当前分支勾选/圆点标记、相对上游 `↓N ↑M`、`wt: <dirName>` 占用微标（当该分支已被其他 Worktree 检出时）：
  - **本地分支操作**：
    - `切换`（非当前分支）：若未被其他 Worktree 占用，调用 `POST /api/branch/checkout`；若已被其他 Worktree 占用，按钮文案改为 **`查看 Worktree`**，点击直接切换到对应 Worktree 视角，避免直接触发 Git checkout 报错。
    - `合并`：将此分支合并到当前分支（当前分支自身禁用；弹出轻量确认，调用 `POST /api/branch/merge`）。
    - `删除`：当前分支或其他 Worktree 占用的分支禁用；默认执行安全删除 `git branch -d`，若后端返回 `BRANCH_NOT_MERGED`，弹窗以红字警示「该分支尚有未合并提交」并提供「强制删除（`-D`）」二次确认。
  - **远端分支操作**（例如 `origin/V1`）：
    - `检出到本地`：前端与后端校验是否存在同名本地分支（去掉 `<remote>/` 前缀后的部分，如 `V1`）：
      - **不存在**：直接调用 `POST /api/branch/checkout`（`isRemote: true, remoteRef: 'origin/V1', localName: 'V1'`）执行 `git switch -c V1 --track origin/V1`；
      - **存在且跟踪同一远端分支**：弹窗提示或直接切换至本地分支 `V1`（若 `V1` 已被其他 Worktree 占用则引导查看对应 Worktree）；
      - **存在但未跟踪或跟踪其他远端**：弹窗提供输入框让用户指定新的本地分支名后再创建跟踪分支。
    - `合并`：直接将远端引用（如 `origin/V1`）合并到当前分支（建议提示是否先提取远端最新提交）。

### 4.6 视觉设计系统（Icon / 字体 / 间距 / 表面色）

1. **统一图标体系（Designer Call）**：
   - 新增 `sidecars/panel/public/modules/icons.js`，采用 **1.5px 圆角描边线性内联 SVG（24×24 viewBox，Lucide 风格）**，完全替代现有 Codicons。
   - 文件图标同步切换为 **12 类克制低饱和的线性文件图标**（`code` / `script` / `style` / `doc` / `config` / `shell` / `test` / `image` / `git` / `binary` / `folder` / `file`），与全局 UI 线条风格高度统一并消除主题切换时 `<img src>` 闪烁。
   - **资产清理口径**：直接移除不再使用的 `codicons.js`、`file-icon-map.js`、`sidecars/panel/public/file-icons/`（1,320 个 SVG）、`scripts/gen-codicons.mjs`、`scripts/gen-file-icons.mjs`、`main.mjs` 启动时的 `/file-icons/*` 路由注册循环以及 `THIRD_PARTY_NOTICES.md` 中已退役的图标声明（保留 VS Code 泳道算法归属声明），不新增多余的图标主题切换开关。（若用户审批时仍偏好多彩 `vscode-icons`，可改为保留原资产并挂入 `⚙` 偏好开关。）
2. **中英混排字体与数字排版**：
   - 更新 `theme.js` 回退字体栈：
     - UI：`--gw-font-ui`: `-apple-system, BlinkMacSystemFont, "Inter", "PingFang SC", "Segoe UI Variable", "Segoe UI", "Microsoft YaHei UI", "Microsoft YaHei", sans-serif`
     - 等宽：`--gw-font-mono`: `"JetBrains Mono", "Cascadia Mono", "SF Mono", ui-monospace, "Consolas", monospace`
   - 字级与字重梯队：主标题/提交信息 `13px`（常规 `400` / 强调 `600`）；按钮/标签/等宽分支 `12px`（`500`）；状态胶囊/元信息/相对时间 `11px`（`500` / `400`）；所有计数与 SHA 统一启用 `font-variant-numeric: tabular-nums`。
3. **间距、圆角与柔和表面色**：
   - 列表行高从 `22px` 放宽至 **`26px`**（分支/文件/图谱统一节奏），Worktree 双行项约 `44px`，标签栏 `32px`，区块标题 `28px`。
   - 卡片与输入框圆角 `6px–8px`，按钮与胶囊 `4px–6px` / 全圆角 `999px`。
   - 严格仅消费宿主语义 CSS 变量（`--background` / `--card` / `--foreground` / `--muted-foreground` / `--primary` / `--error` / `--ring` 等），配合 `MutationObserver` + 1×1 Canvas 亮度检测与 WCAG `4.5:1` 运行时对比度校正。
   - 消除刺眼的大面积纯色主按钮：提交按钮收紧为 `28px` 高、圆角 `6px`、带轻柔边界；状态胶囊统一使用 `color-mix(in srgb, <semantic> 13%, transparent)` 淡底 + `color-mix(in srgb, <semantic> 28%, transparent)` 细边框 + WCAG 达标前景文字。

---

## 5. 后端架构、API 契约与 Git 执行规范

### 5.1 新增错误码（`sidecars/panel/backend/git-runner.mjs`）

| 错误码 | HTTP 状态码 | 触发场景与 `detail` 约定 |
| --- | :---: | --- |
| `BRANCH_IN_OTHER_WORKTREE` | `409` | 试图检出或删除已在其他 `Worktree` 检出的分支；`detail` 返回占用 Worktree 路径 |
| `BRANCH_NOT_MERGED` | `409` | `git branch -d` 因目标分支尚有未合并提交而拒绝删除 |
| `WORKTREE_NOT_CLEAN` | `409` | 试图清理存在未提交/未跟踪改动或冲突的 `Worktree` |
| `NO_CONFLICT_IN_PROGRESS` | `409` | 无进行中的 Merge / Cherry-pick / Rebase 却调用 `continue` / `abort` |

> **关键约定**：`update`、`merge`、`cherry-pick` 发生**正常 Git 内容冲突**时，后端视为可预期的业务分支结果，返回 **`HTTP 200` + `{ ok: true, data: { outcome: 'conflict', ... } }`** 并触发仓库级 `full` revision 刷新，而不是返回 `500 GIT_ERROR`。

### 5.2 API 路由契约（全部 `POST` JSON）

#### A. 扩展已有端点

1. **`POST /api/snapshot`**
   - 新增入参：`selectedWorktreePath?: string | null`（当用户点击 Worktree 态势条切换视角时传入；必须属于当前已发现 `Repository` 的非裸 `Worktree` 列表，否则回退为会话命中的默认 `Worktree` 并校验授权）。
   - `buildSnapshotCacheKey` 必须纳入 `selectedWorktreePath`。
   - 响应 `data` 新增/扩展字段：
     - `activeRepo`: 新增 `baseBranch: string | null`, `baseRef: string | null`, `isMainWorktree: boolean`, `conversationWorktreePath: string | null`, `inProgressOp: { type: 'merge' | 'cherry-pick' | 'rebase' | 'stash-pop', targetSha?: string | null } | null`, `hasAutoStash: boolean`（存在内存态记录或 `git stash list` 含 `antigravity-update-autostash` 时为 `true`）, `lastFetchedAt: number | null`, `branchCounts: { local: number, remote: number }`。
     - `worktrees`: `Array<WorktreeSummary>`，包含同仓全部 `git worktree list` 项（含 `prunable`）：
       ```ts
       {
         path: string,
         gitDir: string | null,
         name: string,           // 目录 basename
         branch: string | null,
         headOid: string | null,
         isDetached: boolean,
         isMain: boolean,
         isConversation: boolean,
         isSelected: boolean,
         isLocked: boolean,
         prunable: boolean,
         lockReason: string | null,
         lastCommitSubject: string | null,
         lastCommitTime: number | null,
         dirtyCount: number,
         conflictedCount: number,
         inProgressOp: { type: 'merge' | 'cherry-pick' | 'rebase' | 'stash-pop' } | null,
         upstream: string | null,
         ahead: number,
         behind: number,
         unmergedCommits: number | null,
         isMergedIntoBase: boolean | null,
         status: 'prunable' | 'conflicted' | 'main' | 'active_dirty' | 'unmerged' | 'unpushed' | 'safe_to_clean' | 'clean_active',
         canRemove: boolean
       }
       ```
2. **`POST /api/status`**
   - 响应补充当前 `Worktree` 的 `inProgressOp`、`hasAutoStash`、`lastFetchedAt` 与轻量 `worktreesSummary`（变更状态签名变化时前端触发完整刷新）。
3. **`POST /api/remote/fetch`**
   - 成功后记录 `lastFetchedAt`（按 `gitCommonDir` 键存储在后端内存 Map 中）并在响应返回 `lastFetchedAt`。
   - 兼容 `background: true` 定时静默检测；远端 refs 有实际变化时触发仓库级 `full` revision 刷新。
4. **`POST /api/remote/pull` 与 `POST /api/remote/sync`（现有端点兼容与升级口径）**
   - **`POST /api/remote/sync`（主按钮联动升级）**：不再写死 `--ff-only`，改为读取可选入参 `strategy` / `autoStash`（未传时读取用户偏好 `defaultUpdateStrategy` 与 `autoStashOnUpdate`），复用 `POST /api/remote/update` 的拉取策略；拉取成功后仅当重新读取的 `ahead > 0` 时执行 `git push`；若拉取或 `stash pop` 发生冲突，停止推送并返回 `HTTP 200 { ok: true, data: { outcome: 'conflict', operation, conflictedFiles, autoStashed } }`（仅显式选择 `ff-only` 且分叉时返回 `409 NON_FAST_FORWARD`）。
   - **`POST /api/remote/pull`（向后兼容保留）**：未传 `strategy` 时保持默认 `--ff-only` 以兼容旧调用方与 V1 集成测试；传入 `strategy` / `autoStash` 时委托统一更新逻辑。
5. **`POST /api/preferences`**
   - 白名单扩展字段：
     - `activeTab`: `'changes' | 'graph' | 'branches'`（默认 `'changes'`）
     - `worktreesCollapsed`: `boolean`（默认 `false`）
     - `defaultUpdateStrategy`: `'merge' | 'rebase' | 'ff-only'`（默认 `'merge'`）
     - `autoStashOnUpdate`: `boolean`（默认 `true`）
     - `autoFetchIntervalSec`: `0 | 60 | 180 | 300 | 600`（默认 `180`，`0` 表示关闭）

#### B. 新增端点

1. **`POST /api/branches`**
   - 入参：`{ worktreePath, repoId?, workspaceUris? }`
   - 实现：单次 `git for-each-ref --format=... refs/heads refs/remotes` + 当前仓库 `git worktree list` 占用映射，自动过滤 `*/HEAD`。
   - 返回：`{ baseBranch, local: Array<{ name, fullRef, oid, upstream, ahead, behind, isCurrent, checkedOutWorktreePath, lastCommitSubject, lastCommitTime, isMergedIntoBase }>, remote: Array<{ name, remote, shortName, fullRef, oid, matchingLocalBranch, lastCommitSubject, lastCommitTime }> }`。
2. **`POST /api/branch/checkout`**
   - 入参：`{ worktreePath, branch, isRemote?: boolean, localName?: string, remoteRef?: string }`
   - 前置校验：拒绝存在冲突/进行中操作或目标分支被其他 Worktree 占用（返回 `BRANCH_IN_OTHER_WORKTREE`）。
   - 执行：
     - 本地分支：`git switch --end-of-options <branch>`
     - 远端分支：`git check-ref-format --branch <localName>` 后执行 `git switch -c <localName> --track --end-of-options <remoteRef>`（若 `localName` 已存在且跟踪同一 `remoteRef`，则直接 `git switch <localName>`）。
   - 刷新：触发仓库级 `full` revision 刷新。
3. **`POST /api/branch/create`**
   - 入参：`{ worktreePath, name, startPoint?: string, checkout?: boolean }`（`checkout` 默认 `true`）。
   - 校验 `git check-ref-format --branch <name>`；执行 `git switch -c <name> [startPoint]` 或 `git branch <name> [startPoint]`。
4. **`POST /api/branch/delete`**
   - 入参：`{ worktreePath, name, force?: boolean }`（`force` 默认 `false`）。
   - 拒绝删除当前分支或任何其他 Worktree 占用的分支；执行 `git branch -d` / `-D`，stderr 含未合并提示且 `!force` 时映射为 `BRANCH_NOT_MERGED`。
5. **`POST /api/branch/merge`**
   - 入参：`{ worktreePath, sourceRef, noFf?: boolean }`
   - 前置校验：无进行中冲突、非 unborn。
   - 执行：`git merge [--no-ff] --end-of-options <sourceRef>`（注入 `GIT_EDITOR=true` 防止弹出编辑合并信息窗口）。
   - 返回：
     - 成功：`{ outcome: 'fast-forward' | 'merged' | 'already-up-to-date' }`
     - 冲突：`{ outcome: 'conflict', operation: 'merge', conflictedFiles }`（HTTP 200）。
6. **`POST /api/commit/cherry-pick`**
   - 入参：`{ worktreePath, sha }`
   - 校验 `sha` 格式与目标非合并提交（`git rev-list --parents -n 1 <sha>` 返回 >2 个 hash 时抛出 `INVALID_REQUEST` 并提示暂不支持合并提交 Cherry-pick）。
   - 执行：`git cherry-pick --end-of-options <sha>`；返回 `{ outcome: 'applied' | 'conflict', conflictedFiles? }`。
7. **`POST /api/remote/update`**
   - 入参：`{ worktreePath, strategy?: 'merge' | 'rebase' | 'ff-only', autoStash?: boolean }`（默认取偏好设置）。
   - 前置校验：有远端、有 upstream、非 unborn、非 detached、无未解决冲突或进行中操作。
   - 执行策略（在仓库级串行写队列内运行）：
     - `rebase` + `autoStash === true`：`git pull --rebase --autostash`
     - `rebase` + `autoStash === false`：`git pull --rebase`
     - `merge` + `autoStash === true`：
       1. 检查是否存在已跟踪更改（含暂存与未暂存，不含未跟踪文件）；若有，执行 `git stash push -m "antigravity-update-autostash"` 并记录 `autoStashed = true`（以及 stash oid/ref）。
       2. 执行 `git pull --no-rebase`（注入 `GIT_EDITOR=true`）。
       3. 若 `pull` 发生冲突：**不要**执行 `stash pop`，在后端按 `worktreePath` 内存态记录该 `autoStash` 条目并保留 Git stash，返回 `{ outcome: 'conflict', operation: 'merge', conflictedFiles, autoStashed: true }`，让用户先解冲突，前端横幅提示「本地改动已暂存至 Stash，冲突解决后可在终端执行 `git stash pop` 恢复」。
       4. 若 `pull` 成功且 `autoStashed === true`：执行 `git stash pop`；若 `pop` 冲突，在内存态记录 `inProgressOp = { type: 'stash-pop' }` 并返回 `{ outcome: 'conflict', operation: 'stash-pop', conflictedFiles, autoStashed: true }`（若成功则清除该记录并正常返回）。
     - `merge` + `autoStash === false`：`git pull --no-rebase`
     - `ff-only`：`git pull --ff-only`（分叉仍返回 `NON_FAST_FORWARD`）。
8. **`POST /api/conflict/continue`**
   - 入参：`{ worktreePath }`
   - 校验存在 `inProgressOp` 且其类型为 `merge / cherry-pick / rebase`（`stash-pop` 返回 `INVALID_REQUEST`）、同时 `conflicted.length === 0`；注入 `GIT_EDITOR=true` 执行 `git <merge|cherry-pick|rebase> --continue`；若产生新一轮冲突（如 multi-commit rebase），返回 `{ outcome: 'conflict', operation, conflictedFiles }`；否则 `{ outcome: 'completed' }`。
9. **`POST /api/conflict/abort`**
   - 入参：`{ worktreePath }`
   - 校验存在 `inProgressOp` 且其类型为 `merge / cherry-pick / rebase`；执行 `git <merge|cherry-pick|rebase> --abort`；返回 `{ outcome: 'aborted' }`。
10. **`POST /api/conflict/ai-resolve`**
    - 入参：`{ worktreePath, conversationId?: string, locale?: 'zh-CN' | 'en' }`
    - 校验 `conflicted.length > 0`（或存在 `inProgressOp`）；读取最新冲突文件清单与操作类型，组装简洁清晰、含绝对 Worktree 路径、分支、操作类型、冲突文件路径列表及解决/验证要求的结构化 prompt。
    - **官方 CLI 契约说明**：根据 Antigravity 官方 Sidecars 文档，`agentapi` 由桌面端宿主自动加入 Sidecar 进程 `PATH`，子命令签名为 `agentapi send-message <conversation_id> <prompt>`；且 `sidecar.json` 的 `agent_permissions` 仅作用域于 `agentapi new-conversation` 创建的新代理，**不需要**为 `send-message` 声明 `agent_permissions` 或 `disable_sandbox`。
    - 发送逻辑：
      - 若非 Standalone 模式且传入合法 `conversationId`（非空且不含控制字符/`-` 开头）：调用 `execFile('agentapi', ['send-message', conversationId, prompt], { timeout: 10_000 })`（无 shell）；成功返回 `{ mode: 'sent', prompt }`。
      - 若 Standalone 模式、无 `conversationId`、或 `agentapi` 不存在/超时/失败：优雅降级返回 `{ mode: 'clipboard_fallback', prompt, reason }`（HTTP 200），前端复制至剪贴板并轻提示。真机验收时同步验证桌面端 `agentapi send-message` 实测投递效果。
11. **`POST /api/worktree/remove`**
    - 入参：`{ worktreePath, targetWorktreePath, deleteBranch?: boolean }`
    - 安全校验（后端独立复核，绝不盲信前端）：
      - `targetWorktreePath` 必须存在于当前授权 `Repository` 的 `git worktree list` 列表中；
      - 禁止移除主工作树（`isMain`）、当前请求所属的会话工作树、锁定工作树（`isLocked`）或存在未提交/未跟踪改动的工作树（`WORKTREE_NOT_CLEAN`）；
      - 禁止使用 `--force`；仅当 `isMergedIntoBase === true` 且 `ahead === 0` 时允许移除。
    - 执行：`git worktree remove --end-of-options <targetWorktreePath>`；若 `deleteBranch === true` 且原分支非游离非主，随后执行安全 `git branch -d --end-of-options <branch>`（失败不回滚已完成的 Worktree 移除，仅在响应 `warnings` 中提示）。
    - 若被移除的正是用户当前查看的 `selectedWorktreePath`，前端自动切回对话 Worktree。
12. **`POST /api/worktree/prune`**
    - 入参：`{ worktreePath }`
    - 执行 `git worktree prune`，触发仓库级 `full` revision 刷新。

### 5.3 授权、监听与并发细节

- **多 Worktree 授权（`api-router.mjs`）**：`discoverRepositories` 返回同仓全部非裸 Worktree 列表（`linkedWorktrees`），`cacheDiscoveredRepos` 将每个已发现 `Repository` 下的**所有同仓非裸 Worktree** 一并登记入 `authorizedByWorktreeKey`（仍严格拒绝不在 `git worktree list` 中的任意外部路径）。
- **中间态与 Auto-Stash 探测（`git-queries.mjs`）**：通过检查当前 Worktree 的 `gitDir`（兼容 linked worktree 的 `.git/worktrees/<name>`）下是否存在 `MERGE_HEAD`、`CHERRY_PICK_HEAD`、`rebase-merge` / `rebase-apply` 判定 `merge / cherry-pick / rebase`；对于无硬盘标记文件的 `stash-pop`，结合后端内存记录（且当 `conflicted.length === 0` 并被用户关闭提示或执行后续操作时清理），同时通过 `git stash list --format=%gs` 检查是否存在 `antigravity-update-autostash` 派生 `hasAutoStash`（重启后仍能提示遗留 Stash，不会静默丢失）。
- **冲突文件单行标记已解决（`git-mutations.mjs`）**：`stageChanges` 允许调用方传入 `conflicted` 组中的具体相对路径执行 `git add -- <path>`，但 `autoStageAll` 提交路径仍排除冲突文件；`changes.conflicted` 非空期间持续阻断提交、拉取与推送。
- **文件监听（`watcher.mjs`）**：切换查看目标 `Worktree` 时，`watcher.setTarget` 同步切换工作区监听目录至目标 `worktreePath`，同时监听 `gitCommonDir`（捕捉 refs、worktrees 目录与 stash 变化）及目标 `worktree.gitDir`（捕捉 `HEAD`、`index`、`MERGE_HEAD`、`CHERRY_PICK_HEAD`、`rebase-merge` 变化）。
- **Mock Fixture（`mock-fixture.mjs`）**：内置完整多 Worktree 场景（主工作树 `main` + 待合并 `feat/auth` + 可安全清理 `fix/gap`）、本地/远端分支（含 `origin/V1`）、Update / Merge / Cherry-pick / 冲突 / AI 解冲突剪贴板降级 / Worktree 安全移除与 Prune，确保 Standalone `?fixture=mock` 与无头浏览器 E2E 完整可测。

---

## 6. 留给实施者的自主空间（What's Left to the Builder）

以下实现细节不在本设计文档中硬性锁定，交由实施阶段合理决策：

- 前端新模块的内部拆分粒度与命名（例如 `icons.js`、`header-view.js`、`conflict-banner.js`、`worktrees-view.js`、`branches-view.js`），前提是满足 `public-bundle.mjs` 语法限制与 `PANEL_APP_MODULES` 拓扑顺序。
- 精确的 CSS 变量命名、动效曲线、过渡时长以及 `320px / 360px / 420px / 560px` 容器查询微调（满足零横向溢出、WCAG `4.5:1` 对比度与紧凑美观即可）。
- 多 Worktree 状态批量查询的并发调度与缓存粒度（需受 `READ_POOL_CONCURRENCY` 约束，避免在 Worktree 较多时阻塞主线程或引发子进程风暴）。
- 后端 `git-queries.mjs` / `git-mutations.mjs` 的内部函数拆分与单元测试、真实临时多 Worktree 集成测试、无头浏览器 E2E 测试的具体用例组织方式。

---

## 7. 设计师拍板清单（Designer Calls Summary）

以下默认决定由设计师在本规格中代为拟定，审阅时如希望调整请直接指出：

1. **暂不在面板内提供「新建 Worktree」**：新建继续由 Antigravity 对话创建；Worktree 清理仅对安全状态开放（干净、已合并、非主、非当前对话、未锁定），不提供危险 `--force` 强删。
2. **「更新代码」默认策略为 `Merge + Auto-Stash`**：最安全且不改写历史；按钮旁下拉菜单可切换 `Rebase + Auto-Stash` 或 `仅快进` 并记住偏好。主按钮调用的 `POST /api/remote/sync` 同步升级为使用该配置策略（冲突时不推送并返回 `outcome: 'conflict'`）；`POST /api/remote/pull` 未传 `strategy` 时保留 `--ff-only` 以兼容旧调用方。
3. **后台静默 Auto-Fetch 默认每 `3 分钟` 一次**：可在右上角 `⚙` 菜单调整为 `1m / 3m / 5m / 10m / 关闭`。
4. **基准分支 `baseBranch` 自动推断与本地优先比对**：`baseBranch` 按 `origin/HEAD` → 首个远端 `HEAD` → 主工作树常见默认名 → 本地 `main`/`master` → 主工作树非游离分支顺序推断；`baseRef` 始终优先取本地 `refs/heads/<baseBranch>`（不存在才回退远端），确保与 `git branch -d` 一致，不误标未拉回本地的分支为「可清理」。
5. **脏 Worktree 仍展示待合并数与 `↗ 合并`**：主状态胶囊仍优先显示 `进行中 · N 改动`，同时次行补充 `+N 待合并` 并保留 `↗ 合并` 入口（确认框明示仅合并已提交内容）。
6. **冲突文件行新增 `标记为已解决`（`git add`）**：供用户在宿主编辑器手动解完冲突后无需切终端即可解锁顶栏 `继续`（提交/拉取/推送仍阻断至冲突清零，且自动暂存/批量放弃绝不碰冲突文件）。
7. **彻底替换为 `1.5px` 圆角线性图标 + 12 类克制低饱和线性文件图标**：移除不再使用的 `codicons.js`、`file-icon-map.js`、`file-icons/`（1,320 个 SVG）、相关生成脚本与 `/file-icons/*` 启动路由（如仍偏好多彩 `vscode-icons`，审批时可提出保留并做成 `⚙` 切换项）。
8. **Cherry-pick 仅支持非合并提交**：遇多父合并提交返回明确提示，暂不引入选择 `-m` 父提交的复杂弹窗。
9. **分支列表通过独立端点 `POST /api/branches` 按需加载**：避免数百远端分支的大仓拖慢首屏 `/api/snapshot`。
10. **Auto-Stash 冲突保留与跨重启可见**：`merge` 冲突时不自动 `stash pop`，保留 Stash 并结合内存态 `stash-pop` 标记与 `git stash list` 的 `antigravity-update-autostash` 检测向前端输出 `hasAutoStash`，避免遗留改动丢失。

---

## 8. 后续路线图 / TODO（Deferred Roadmap）

- **Git Flow（高优先级 TODO）**：保持零外部依赖，通过纯 `git` 命令读写 `.git/config` 中的 `gitflow.*` 配置，支持仓库初始化及 `feature / release / hotfix` 分支的开始与完成，作为 V2 稳定后的独立迭代。
- **可选增强**：面板内新建 Worktree、分支批量清理、Stash 队列查看与管理、Cherry-pick 合并提交 `-m` 支持。
