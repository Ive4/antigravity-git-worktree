<div align="center">

<h1>Git Graph</h1>

<p>
  <strong>Antigravity 2.0 右侧辅助栏里的 VS Code 风格源代码管理与 SVG 提交图表。</strong><br/>
  当前对话在哪个 Worktree，面板就自动跟到哪个。无需构建，零运行时依赖。
</p>

<p>
  <a href="./README.en.md">English</a> · <strong>简体中文</strong>
</p>

<p>
  <a href="./plugin.json"><img src="https://img.shields.io/badge/version-0.1.0-3794ff?style=flat-square" alt="版本 0.1.0" /></a>
  <a href="./sidecars/panel/package.json"><img src="https://img.shields.io/badge/node-%E2%89%A520-339933?style=flat-square" alt="Node.js 20 及以上" /></a>
  <a href="./docs/adr/0002-zero-build-esm-and-svg-graph.md"><img src="https://img.shields.io/badge/runtime%20deps-0-6e7681?style=flat-square" alt="零运行时依赖" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-b180d7?style=flat-square" alt="MIT 许可证" /></a>
</p>

<img src="./docs/images/hero-zh.svg" width="100%" alt="Git Graph：Antigravity 2.0 右侧辅助栏插件，自动跟随当前对话的 Worktree，提供常驻存储库列表与 VS Code 风格 SVG 提交图表" />

</div>

## 快速开始

**前置条件：** 安装 Node.js `>= 20`，并确保 `PATH` 中有可用的 `git`。

克隆仓库并运行对应平台的安装脚本：

```powershell
# Windows（PowerShell）
git clone https://github.com/Lynn-zy/antigravity-git-worktree.git
cd antigravity-git-worktree
powershell -ExecutionPolicy Bypass -File .\scripts\install.ps1
```

```bash
# macOS / Linux
git clone https://github.com/Lynn-zy/antigravity-git-worktree.git
cd antigravity-git-worktree
bash ./scripts/install.sh
```

脚本会把运行时文件复制到 `~/.gemini/config/plugins/antigravity-git-worktree`，不会修改 `~/.gemini/config/config.json`。安装后打开 Antigravity 的 **Customizations** 页面启用 **Git Graph**。更新或卸载运行中的插件时，脚本会读取 `.sidecar.pid` 自动重启或停止 Sidecar，不需要手动开关插件。

**想先在浏览器里体验？** 不打开 Antigravity 也能直接启动独立预览服务：

```bash
node sidecars/panel/main.mjs
# [antigravity-git-worktree] Standalone server listening at http://127.0.0.1:17892
```

访问 <http://127.0.0.1:17892/> 可直接查看当前真实仓库，访问 <http://127.0.0.1:17892/?fixture=mock&theme=dark> 则加载内置演示数据，暂存、提交和查看提交图表都在内存中完整运行。

<details>
<summary>安装脚本参数说明（拷贝安装、开发链接、卸载）</summary>

| 用途                                                                  | Windows                                                   | macOS / Linux                                   |
| --------------------------------------------------------------------- | --------------------------------------------------------- | ----------------------------------------------- |
| 拷贝安装或更新运行文件（`plugin.json`、`assets/`、`sidecars/panel/`） | `.\scripts\install.ps1`                                   | `bash ./scripts/install.sh`                     |
| 开发时让安装目录直接指向源码仓库                                      | `.\scripts\install.ps1 -Link`（Junction，无需管理员权限） | `bash ./scripts/install.sh --link`（符号链接）  |
| 指定安装目录                                                          | `.\scripts\install.ps1 -TargetDir <目录>`                 | `bash ./scripts/install.sh --target-dir <目录>` |
| 卸载（仅删除安装目录或链接本身，不触碰源码）                          | `.\scripts\install.ps1 -Uninstall`                        | `bash ./scripts/install.sh --uninstall`         |

</details>

## 宿主界面实拍

在 Antigravity 2.0 桌面端右侧辅助栏（Auxiliary Pane）中运行时的完整效果：左侧为项目与对话列表，右侧固定显示当前对话所属 Worktree 的存储库列表、更改区与实时 SVG 提交图表。

<p align="center">
  <img src="./docs/images/screenshot.png" width="100%" alt="Antigravity 2.0 桌面端实拍：左侧为项目与对话列表，右侧辅助栏运行 Git Graph 面板，显示常驻存储库列表、更改区与实时 SVG 提交图表" />
</p>

## 为什么选 Git Graph

同时开启多个 Antigravity 对话，且每个 Agent 在同一个 Repository 的不同 Worktree 上修改代码时，切去外部 IDE 或终端反复确认目录很容易打断节奏。Git Graph 固定在右侧 Auxiliary Pane 里，始终与当前对话打开的目录保持一致。

| 对比维度             | Git Graph（`antigravity-git-worktree`）               | 另开 VS Code / Git 客户端        | 终端 `git` 命令               |
| -------------------- | ----------------------------------------------------- | -------------------------------- | ----------------------------- |
| 多 Worktree 对话切换 | 监听 `workspace-change` 自动跟随当前对话的 Worktree   | 需要手动切换窗口或重新打开目录   | 需要手动 `cd` 到对应 Worktree |
| 宿主接入方式         | 仅使用官方 Sidecar SDK 与本地 `fs.watch`，无 CDP 注入 | 独立桌面窗口，游离于对话界面之外 | 独立终端标签页                |
| 安装与运行开销       | 0 个运行时依赖，无需编译构建（`Node.js >= 20` ESM）   | 完整 IDE 或 Electron 进程        | 无额外依赖，但缺少图形化泳道  |
| 窄栏适配             | 面向 `320–560px` Auxiliary Pane 设计，无横向滚动条    | 面向宽屏桌面窗口设计             | 窄宽度下日志和路径易折行      |

<p align="center">
  <img src="./docs/images/showcase-zh.png" width="100%" alt="深色主题双栏实拍：左侧为常驻存储库列表、更改区与全部分支提交图表，右侧为打开的提交详情卡" />
</p>

## 自动跟随当前对话的 Worktree

<p align="center">
  <img src="./docs/images/follow-zh.svg" width="100%" alt="工作原理图：对话 A 打开 ~/work/app，对话 B 打开 ~/work/app-feat，两个目录属于同一个 Repository 的不同 Worktree；插件通过 workspace-change 与 fs.watch 在面板 A 显示 main，在面板 B 显示 feat/graph-view" />
</p>

- **免手动选仓库：** 插件监听宿主发出的 `workspace-change` 事件，并行探测各工作区目录，用 `git rev-parse --git-common-dir` 把共享同一对象库的多个 Worktree 归到同一个 Repository，并定位当前 Worktree。
- **文件系统自动同步：** 监听 `.git` 元数据与工作区文件变更。你在终端里执行任意 Git 命令，面板都会自动刷新。
- **紧凑顶栏与多仓切换：** 双行顶栏内置 Repository 下拉选择器（单仓静态显示、多仓一键切换）、Worktree 角色徽标与可点击的 `↓N / ↑M` 同步胶囊，点击即可更新或推送，工作区未提交改动不受影响。

## 核心功能（V2.1 紧凑工作台）

面向 `320px–560px` 窄幅 `Auxiliary Pane`，V2.1 采用 **A + C 紧凑融合布局**：双行紧凑顶栏 + 冲突横幅（按需）+ **多仓库常驻折叠态势条（单仓自动隐藏）** + 智能折叠 Worktree 态势条 + **双标签专注工作区（`变更 / 图谱`，分支已合并进图谱）**。

### 紧凑顶栏与更新引擎（IDEA / GitToolBox 风格）

- **仓库与 Worktree 角色指示：** 单仓静态展示、多仓下拉切换；显示当前 `Worktree` 身份（`主` / `对话` / `查看中`），临时查看其他 Worktree 时出现 **`↩ 回对话`** 一键返回；点击顶栏分支胶囊直接弹出**可搜索行内分支选择器**（本地/远端一键切换）。
- **GitToolBox 实时同步提醒与定时后台 Fetch：** 默认每 `3 分钟` 静默执行 `git fetch --all --prune`（可在右上角 `⚙` 菜单调整为 `1 / 3 / 5 / 10 分钟 / 关闭`），在顶栏实时展示 `↓N`（落后，点击更新）与 `↑M`（领先，点击推送）。
- **真正可用的「更新 ▾」分体按钮：** 支持 **`Merge`**、**`Rebase`**、**`仅快进 (ff-only)`** 三种策略及 **`Auto-Stash` 自动暂存/恢复** 开关并持久化偏好；无上游或游离 HEAD 时提供快捷「发布」与清晰禁用原因。
- **可选对话分支联动检测（Agy Powertools）：** 若本机已安装 [Agy Powertools](https://github.com/WhiteBr1ck/agy-powertools)（`>= v2.20.0-beta.14`）且希望在对话框上方常驻显示当前分支，可直接在 **Powertools → 设置** 中开启「输入框工作树与分支提示 (Beta)」与本面板互补使用。本插件仅以**只读方式**检测其安装状态、版本能力与开关（零 CDP、不修改对方任何文件），可在右上角 `⚙` 偏好设置菜单底部查看状态并点击「重新检测」；未安装、版本不支持或配置不可读时均安全独立运行。

### 多仓库常驻折叠态势条（V2.1）

- **单仓库自动隐藏（`0px`），多仓库一屏总览：** 支持一键折叠并记忆偏好；点击仓库行立即切换下方工作区视角。
- **行内分支选择器 `[⎇ 分支 ▾]`：** 无需切换当前活跃仓库视图，即可在任意仓库行内搜索并切换本地或远端分支（如 `origin/V1` 自动创建本地跟踪分支）。
- **跨仓库批量操作：** 标题栏提供 **`同步切分支`**（汇总多仓同名本地/远端分支，单仓冲突或被 Worktree 占用时安全跳过/隔离）与 **`全部更新`**（按当前偏好策略批量拉取，跳过无上游与冲突态仓库）。

### 智能 Worktree 态势条（A + C 融合）

- **单 Worktree 自动隐藏（`0px`），多 Worktree 紧凑展示：** 汇总 `待合并`、`可清理`、`已失效` 数量，支持一键折叠为 `28px` 单行摘要并记忆折叠偏好。
- **8 级生命周期状态机与安全清理：** 清晰区分已失效、冲突中、主工作树、进行中（含脏态补充 `+N 待合并` 与 `↗ 合并`）、待合并、待上传、可清理与干净；点击条目切换查看视角，`✕ 清理` 仅对干净、已合并、非主、非当前对话、未锁定的 Worktree 开放（默认勾选安全删除本地分支 `git branch -d`），失效条目支持标题栏 **`Prune`**。
- **失效优雅回退：** 当正在查看的 Worktree 在外部被删除后刷新，自动回退到当前对话关联的默认 Worktree 并给出轻提示。

### 双标签专注工作区（变更 | 图谱）

- **变更（Working Tree Changes）：** 去重双标题、自适应提交说明框（`Ctrl/Cmd + Enter`）、智能主按钮（提交 / 自动暂存全部并提交 / 发布分支 / 同步更改）；`合并冲突` 分组置顶并提供 **`标记为已解决`**（`git add`）；`26px` 舒适行高、`MM` 双态保护、安全放弃与未跟踪文件危险删除确认、`>500` 行虚拟滚动及 `5000` 条变更截断防护。
- **图谱（Commit Graph，已合并分支管理）：** 泳道算法移植自 VS Code `scmHistory.ts`，升级至 **`26px` 行高**；支持「自动 / 全部」范围、「传入 / 传出的更改」虚线行、原地展开文件列表、最小遮挡 Markdown 提交详情卡（含作者、共同作者、增删统计、复制完整 SHA），并在**提交行悬停与详情卡内新增 `Cherry-pick` 入口**。
  - **内置可折叠分支抽屉（默认收起，记忆偏好）：** 点击图谱工具栏 **`分支 (N)`** 展开即时搜索、**`+ 新建分支`** 弹窗、可折叠 `本地分支` / `远端分支` 分组与 `wt:` Worktree 占用标识；支持切本地分支、将远端分支（如 `origin/V1`、`origin/feature/v1-auth`）**保留完整斜杠名一键检出为本地跟踪分支**、`Merge` 与安全删除（未合并时二次确认强制删除 `-D`）。
  - **可点击提交图分支徽标：** 直接点击提交行上的分支 / 标签胶囊即可弹出快捷操作菜单（切换 / 检出到本地 / 查看 Worktree / 合并到当前分支 / 从该引用新建分支 / 删除本地分支）。

### 冲突闭环与 AI 解冲突

- 发生 `merge` / `cherry-pick` / `rebase` / `stash-pop` 冲突或遗留 `antigravity-update-autostash` 时自动弹出顶部冲突横幅。
- 提供 **`✦ AI 解决`**（优先经官方 `agentapi send-message` 发送结构化冲突上下文到当前对话，不可用或 Standalone 模式下自动复制提示词到剪贴板并轻提示）、在冲突清零后解锁 **`继续`**、以及带二次确认的 **`中止`** 恢复。

### 视觉系统与原生文件打开

<p align="center">
  <img src="./docs/images/themes-zh.png" width="100%" alt="浅色主题（左）与深色主题（右）实拍对比" />
</p>

- **统一 `1.5px` 圆角线性图标与现代排版：** 全量替换为内联 SVG `1.5px` 线性图标与 **12 类低饱和线性文件类别图标**（消除旧图标库与 `<img src>` 闪烁）；优化中英混排字体栈、`tabular-nums` 等宽数字、`6px–8px` 柔和圆角与 `color-mix` 半透明语义胶囊。
- **跟随宿主主题与 WCAG 对比度校正：** 读取宿主注入 CSS 变量并配合 1×1 Canvas 亮度检测自动同步浅色 / 深色主题，语义状态色自动校正至与背景至少 `4.5:1` 对比度。
- **宿主原生打开文件：** 点击更改区或提交展开的文件，统一调用宿主 `fileView` 在辅助栏中打开。

## 浏览器独立预览与环境变量

未注入 `ANTIGRAVITY_SIDECAR_WEB_PORT` 时，`sidecars/panel/main.mjs` 会在 `127.0.0.1:17892` 启动本地 HTTP 服务：

```bash
# 显示当前仓库，或传入一个或多个仓库目录
node sidecars/panel/main.mjs
node sidecars/panel/main.mjs /path/to/repo-a /path/to/repo-b
```

| URL 参数                    | 说明                                                                            |
| --------------------------- | ------------------------------------------------------------------------------- |
| `fixture=mock`              | 使用内置内存演示数据（多 Worktree `main` / `feat/auth` / `fix/gap`、分支与冲突演示） |
| `theme=dark`、`theme=light` | 在独立预览模式中指定深色或浅色主题                                              |
| `sdk=1`                     | 注入模拟的 `window.sidecar`，用于调试 `theme-change` 与 `workspace-change` 消息 |

| 环境变量                   | 说明                                                                               |
| -------------------------- | ---------------------------------------------------------------------------------- |
| `AG_GIT_PORT`              | 独立预览服务端口，默认 `17892`                                                     |
| `AG_GIT_PATHS`             | 指定显示的仓库目录（Windows 用 `;` 分隔，macOS / Linux 用 `:` 分隔）               |
| `AG_GIT_FIXTURE`           | 设为 `mock` 时默认返回内置演示数据                                                 |
| `AG_BROWSER_PATH`          | 浏览器端到端测试中显式指定 `msedge.exe` 或 `chrome` 路径                           |
| `AG_POWERTOOLS_PLUGIN_DIR` | 可选覆盖只读检测的 Agy Powertools 插件安装目录（默认 `~/.gemini/config/plugins/agy-powertools`） |
| `AG_POWERTOOLS_DATA_DIR`   | 可选覆盖只读检测的 Agy Powertools 数据目录（默认 `~/.gemini/antigravity/plugin_data/agy-powertools`） |

## 刻意不做的事

为了保持窄幅辅助栏的安全、轻量与可预测，以下边界持续生效（详见 [ADR 0001](./docs/adr/0001-pure-official-sidecar-and-scope-focus.md) 与 [V2 设计规格](./docs/superpowers/specs/2026-12-25-git-workbench-v2-design.md)）：

- **CDP 或非公开宿主注入：** 不连接 `DevToolsActivePort`，不修改宿主渲染进程，也不向 Antigravity 自带「概括（Overview）」面板注入自定义窗口。
- **内建 Diff 查看器：** 查看文件统一交给宿主原生 `fileView`。
- **高风险历史改写与强删：** 不支持强制推送（`--force` / `--force-with-lease`）、`--force` 移除 Worktree、交互式 Rebase 或行级/Hunk 级局部暂存。
- **面板内新建 Worktree：** 新建 Worktree 继续由 Antigravity 对话创建承担。

## 路线图 / TODO

- **Git Flow（高优先级 TODO）：** 保持零外部依赖，通过纯 `git` 命令读写 `.git/config` 中的 `gitflow.*` 配置，支持仓库初始化及 `feature / release / hotfix` 分支的开始与完成。
- **可选增强：** 面板内新建 Worktree、分支批量清理、Stash 队列查看与管理、Cherry-pick 合并提交 `-m` 支持。

## 项目状态与开发

**当前状态：** `v0.1.0` — V2 Git & Worktree 紧凑工作台已实现，包含单元测试、真实多 Worktree 后端集成测试与无头浏览器端到端测试。

<details>
<summary>运行测试（无需 npm install）</summary>

全部测试使用 Node.js 内置 `node:test`。浏览器端到端测试需要 Node.js `>= 22`（使用内置 `WebSocket` 与 `fetch`）以及本机安装的 Google Chrome 或 Microsoft Edge。

```bash
# 运行全部三层测试：单元测试、集成测试与无头浏览器端到端测试
node --test tests/unit/*.test.mjs tests/integration/*.test.mjs tests/browser/*.test.mjs

# 按层单独运行
node --test tests/unit/*.test.mjs
node --test tests/integration/*.test.mjs
node --test tests/browser/v2-workbench-e2e.test.mjs tests/browser/m5-e2e-browser.test.mjs
```

</details>

**项目文档：** [V2 设计规格](./docs/superpowers/specs/2026-12-25-git-workbench-v2-design.md) · [V1 架构规格](./docs/spec.md) · [领域词汇表](./GLOSSARY.md) · [架构决策记录](./docs/adr/) · [协作约定](./AGENTS.md)

## 许可证与第三方声明

本项目采用 [MIT 许可证](./LICENSE) 开源。

泳道布局算法移植自 Visual Studio Code，完整归属与许可证全文见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。
