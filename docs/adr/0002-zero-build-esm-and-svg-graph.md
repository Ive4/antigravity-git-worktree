# 0002: 零构建纯 Node.js ESM 与原生 ES2022 + SVG 主架构（含可选 Rust 只读加速引擎）

- Status: accepted (amended for optional Rust `gix` read-only accelerator)

作为面向 Antigravity 2.0 的 Sidecar 插件，后端由宿主使用系统 Node.js 拉起，前端通过本地 HTTP 服务运行在 Auxiliary Pane 中。我们参考同工作区 `antigrative-dashboard` 与官方内置 `swarm_board` 的架构实践，决定保持**零外部运行时依赖的纯 Node.js（`>=20`）ESM 后端 + 原生 ES2022 模块化前端 + 内联 SVG 拓扑图**作为核心与保底运行时，不引入 Vite/Webpack/React/TypeScript 编译构建链，并从架构上要求同时支持 Standalone 无宿主本地 HTTP 预览模式。

## Hybrid Performance Evolution (Amended)

为彻底消除 Windows 与多仓库场景下高频只读 `git` 子进程开销，允许在 `sidecars/panel/bin/` 中随插件安装一个**可选的常驻 Rust（`gix` / gitoxide）只读加速引擎**（`native/git-read-engine/`）：

- **只读接管范围**：仅覆盖高频只读路径（`status`、`repos_overview`、`branches_and_base`、`commit_graph`、`last_commits`），通过 stdin/stdout NDJSON 多路复用通信。
- **写操作与网络操作不变**：所有写操作与网络操作（`commit`、`stage`、`merge`、`rebase`、`cherry-pick`、`fetch`、`pull`、`push`、worktree 管理）继续走系统原生 `git` CLI，确保 SSH、凭证助手、hooks、LFS 等行为 100% 一致。
- **零门槛自动回退**：二进制缺失、设置了 `AG_GIT_ENGINE=cli`、或单仓遇到暂不支持特性（如 `.gitmodules`、非 SHA-1 仓库、`core.sparseCheckout`）时，自动按仓/按次无感回退至系统 `git` CLI，安装与运行绝不依赖本地编译环境。

## Considered Options

- Vite + React/Preact + TypeScript 构建型前端（被拒绝：需要维护编译流水线及提交或安装打包产物，增加插件分发和调试摩擦；对于窄幅辅助栏内的工作区变更列表与分页式 Git 拓扑图属于过度工程）。
- 将整个 Sidecar 全量重写为 Rust（被拒绝：写操作与网络鉴权仍需调用系统 `git`，且会失去纯源码零依赖兜底与快速迭代能力）。

## Consequences

- 插件在无原生二进制时仍无需 `npm install` 即可直接运行，跨平台安装门槛极低；
- 存在对应平台 Rust 预编译二进制时（经 GitHub Actions 跨平台构建或本地 `cargo build --release`），高频只读刷新免除 `git` 子进程创建开销，编译产物通过 `.gitignore` 排除，不提交进 Git 仓库；
- 前端坚持轻量模块化与按需/虚拟化渲染（拆分状态、SVG 拓扑车道、悬浮详情定位与 i18n 词典模块），并保持主题仅依赖宿主注入 CSS 变量与本地回退变量。
