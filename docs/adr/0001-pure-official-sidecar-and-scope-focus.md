# 0001: 采用纯官方 Sidecar 规范与宿主工作区被动跟随模型

- Status: accepted (revised after #7; extended in V2)

在 Antigravity 2.0 桌面端中，辅助栏 Web UI 运行在受控的 `iframe` 内。官方 `sidecar_sdk` 提供 `workspace-change`、`theme-change`、`conversationId` 与 `toggleAuxPane(fileView)` 接口，不提供改写对话框上方原生分支控件的接口，也不提供独立的 `gitDiff` 视图类型或按目录创建新对话的参数。

经 `#7` 交互原型评审，我们决定严格使用纯官方 Sidecar 规范与本地文件系统监听，不引入通过 CDP（`DevToolsActivePort`）向 Electron 渲染进程探测或注入脚本的宿主侵入层。在 V1 阶段，面板采用极简上下双区（`Working Tree Changes` + `Commit Graph`）被动跟随模型。

随着多对话、多 Worktree 并发开发的深入，V2（见 [V2 设计规格](../superpowers/specs/2026-12-25-git-workbench-v2-design.md)）将功能范围演进为面向 `320px–560px` 窄栏的 **A + C 紧凑融合 Git & Worktree 工作台**：在严守纯官方 Sidecar 红线的前提下，纳入智能折叠多 Worktree 态势条（查看视角切换、一键回对话、快捷合并、安全清理与 Prune）、三标签工作区（`变更 / 图谱 / 分支`）、本地与远端分支检出/新建/删除、`Merge` 与 `Cherry-pick`、IDEA / GitToolBox 风格更新与定时后台 `fetch`，以及基于官方 `agentapi send-message`（带剪贴板降级）的 AI 解冲突闭环。点击任意改动文件或历史提交展开的文件，仍统一调用宿主原生 `window.sidecar.ui.toggleAuxPane({ tabType: 'fileView', uri })` 打开，不在插件内自建 Diff 查看器；也不向宿主自带「概括（Overview）」面板注入自定义窗口。

## Considered Options

- 引入 CDP 渲染进程注入层强行驱动对话框原生控件或向宿主 Overview 面板插入自定义窗口（被拒绝：跨 Antigravity 版本脆弱，破坏安全边界，且官方 Sidecar 接口不支持修改固定 Overview 区块）。
- V1 阶段曾撤回三 Tab 多 Worktree 作用域切换与 CRUD（在 `#7` 原型评审后暂缓，当时优先轻量验证核心图谱体验）。
- V2 阶段评估了三种布局：纯四标签专注工作台（方案 A）、IDEA 顶栏+弹窗抽屉双区（方案 B）、常驻 Worktree 看板+三标签（方案 C），最终选定 A + C 紧凑融合方案（单 Worktree 自动隐藏 `0px`，多 Worktree 可折叠为 `28px` 摘要栏），既保证多 Worktree 态势一眼可见，又避免窄栏拥挤。
- 在面板内自建 Unified Diff 抽屉以补充历史提交差异查看（被拒绝：文件查看统一交给宿主原生 `fileView`）。
- 在 V2 中提供危险的 `--force` 删除 Worktree、强制推送（`--force` / `--force-with-lease`）或面板内新建 Worktree（被拒绝/延后：新建 Worktree 继续由 Antigravity 对话承担，清理仅面向干净、已合并、非主、非当前对话、未锁定的安全状态）。

## Consequences

- **不变的安全与架构红线**：插件继续仅依赖官方 Sidecar 机制、`sidecar_sdk`（含 `agentapi send-message` 官方 CLI 与剪贴板降级）及本地 `fs.watch`；零 CDP、零宿主渲染进程注入、不侵入 Overview 面板、不自建 Diff 查看器、零构建且零外部运行时依赖。
- **V2 演进后的交互模型**：默认仍通过 `workspace-change` 自动跟随当前对话的 `Worktree`（切换对话时自动重置 `selectedWorktreePath`），同时允许在多 Worktree 仓库内临时切换视角查看其他 `Worktree` 并通过顶栏 `↩ 回对话` 一键返回；外部删除当前正在查看的 `Worktree` 时优雅回退至默认对话 `Worktree`。
- **Git 工作流边界**：新增分支切换（含远端分支如 `origin/V1`、`origin/feature/v1-auth` 检出为完整本地跟踪分支）、新建/删除分支、`Merge`、`Cherry-pick`、支持 `Merge / Rebase / ff-only + Auto-Stash` 的更新引擎、冲突横幅（`AI 解决 / 继续 / 中止`）与冲突行「标记为已解决」；**Git Flow** 明确延后至路线图 TODO。

