/**
 * Antigravity Git Graph 面板双语国际化词典与时间格式化纯函数模块。
 * 完整覆盖架构规格第 4.3、5.1 与 7.1–7.6 节的全部界面文案与错误码提示。
 */

/** @type {readonly ['zh-CN', 'en']} 面板支持的界面语言列表 */
export const SUPPORTED_LOCALES = Object.freeze(['zh-CN', 'en']);

/** @type {Readonly<Record<'zh-CN' | 'en', Readonly<Record<string, string>>>>} 中英双语完整词典 */
export const MESSAGES = Object.freeze({
  'zh-CN': Object.freeze({
    // 面板空态与存储库列表
    'loading.repository': '正在加载 Git 仓库…',
    'error.bootFailed': '面板初始化失败',
    'empty.noRepo.title': '当前工作区未发现 Git 仓库',
    'empty.noRepo.description': '请在 Antigravity 中打开包含 Git 仓库的本地目录后自动同步。',
    'repo.switcherAria': '选择要查看的 Git 仓库',
    'repo.currentBranch': '当前分支：{branch}',
    'repo.bareLabel': '裸仓库',

    // 特殊仓库与监听状态横幅
    'watch.tooManyChangesBanner': '变更超过 {count} 条，只显示前 {count} 条；文件改动的自动刷新已放慢',
    'watch.errorBanner': '文件监听出错，已暂停自动刷新，请手动刷新',
    'repo.detachedBanner': '当前处于游离 HEAD（Detached HEAD）状态：可正常提交，但无法直接推送或拉取。',
    'repo.bareNotice': '裸仓库不支持工作区修改，可在下方浏览提交图表或执行提取（Fetch）。',
    'repo.unbornNotice': '当前分支尚无任何提交记录，完成首次提交后将生成提交图表。',
    'changes.conflictBanner': '存在 {count} 个未解决合并冲突，请先在编辑器中解决并暂存后再提交。',

    // 区域标题与分隔条
    'section.repositories': '存储库',
    'section.changes': '更改',
    'section.graph': '图表',
    'section.collapse': '折叠 {section}',
    'section.expand': '展开 {section}',
    'section.resizeSash': '拖动调整上下区域高度',

    // 上区：Commit 草稿、校验与智能主按钮
    'commit.placeholder': '输入提交说明（留空自动生成，{shortcut} 提交）',
    'commit.placeholderWithBranch': '在 {branch} 上提交（留空自动生成，{shortcut}）',
    'commit.inputAria': '提交说明输入框',
    'commit.emptyMessageError': '请先输入提交说明',
    'commit.generateTitle': '根据当前改动自动生成提交说明',
    'commit.generating': '正在生成提交说明…',
    'commit.autoCommittedToast': '已自动生成说明并提交：{message}',
    'primary.conflictBlocked': '存在冲突，请先解决',
    'primary.conflictBlockedTitle': '工作区存在未解决的合并冲突，解决前禁止提交',
    'primary.commit': '提交',
    'primary.commitTitle': '提交已暂存更改（Ctrl/Cmd+Enter）',
    'primary.commitUnstagedTitle': '当前无已暂存更改，点击可选择自动暂存全部并提交',
    'primary.commitCleanDisabledTitle': '工作区没有待提交或待同步的更改',
    'primary.committing': '正在提交更改...',
    'primary.publishBranch': '发布分支',
    'primary.publishBranchWithName': '发布分支 ({branch})',
    'primary.publishBranchTitle': '将本地分支 {branch} 发布并关联上游远端',
    'primary.publishing': '正在发布分支…',
    'primary.syncChanges': '同步更改',

    // 同步状态悬停提示（文案沿用 VS Code 简体中文语言包）
    'sync.title': '同步更改',
    'sync.syncing': '正在同步更改...',
    'sync.pullTitle': '从 {upstream} 拉取 {count} 个提交',
    'sync.pushTitle': '将 {count} 个提交推送到 {upstream}',
    'sync.pullPushTitle': '在 {upstream} 之间拉取 {behind} 个提交并推送 {ahead} 个提交',

    // 上区：变更文件分组与行操作
    'changes.conflictedGroup': '合并冲突',
    'changes.stagedGroup': '暂存的更改',
    'changes.unstagedGroup': '更改',
    'action.openFile': '打开文件',
    'action.stage': '暂存更改',
    'action.stageAll': '全部暂存',
    'action.unstage': '取消暂存',
    'action.unstageAll': '全部取消暂存',
    'action.discard': '放弃更改',
    'action.discardAll': '全部放弃更改',
    'action.deleteUntracked': '永久删除未跟踪文件',
    'status.M': '已修改',
    'status.A': '已新增',
    'status.D': '已删除',
    'status.R': '已重命名',
    'status.C': '已复制',
    'status.U': '未跟踪',
    'status.conflicted': '冲突',

    // 上区：全部确认弹窗
    'modal.cancel': '取消',
    'modal.autoStageCommit.title': '没有要提交的暂存更改',
    'modal.autoStageCommit.body': '没有要提交的暂存更改。是否自动暂存全部 {count} 个更改并直接提交？',
    'modal.autoStageAutoMsg.body': '当前没有已暂存的更改。是否自动暂存全部 {count} 项更改，并自动生成提交说明完成提交？',
    'modal.autoStageCommit.confirm': '暂存全部并提交',
    'modal.chooseRemote.title': '选择发布目标远端',
    'modal.chooseRemote.body': '当前仓库配置了多个远端，请选择分支 {branch} 要发布到的目标远端：',
    'modal.chooseRemote.confirm': '发布分支',
    'modal.discardFile.title': '放弃更改',
    'modal.discardFile.body': '确定要放弃工作区文件「{path}」的未暂存修改吗？此操作无法撤销。',
    'modal.discardFile.confirm': '放弃更改',
    'modal.deleteUntracked.title': '永久删除未跟踪文件',
    'modal.deleteUntracked.body': '高危操作：将从磁盘永久删除未跟踪文件「{path}」，删除后无法恢复！',
    'modal.deleteUntracked.confirm': '永久删除',
    'modal.discardAll.title': '全部放弃更改',
    'modal.discardAll.body': '确定要还原全部 {count} 个已跟踪文件的未暂存修改吗？此操作不会删除未跟踪文件，但已跟踪修改将无法恢复。',
    'modal.discardAll.confirm': '全部放弃',

    // 下区：图表顶栏、⋯ 菜单、本地搜索与分页
    'graph.scopeAuto': '自动',
    'graph.scopeAll': '全部',
    'graph.scopeToggleTitle': '切换分支显示范围：自动（当前分支及上游） / 全部（所有分支与标签）',
    'graph.action.fetch': '提取',
    'graph.action.fetchTitle': '提取所有远端引用并清理已删除分支（git fetch --all --prune）',
    'graph.action.pull': '拉取',
    'graph.action.pullTitle': '快进拉取上游更改（git pull --ff-only）',
    'graph.action.push': '推送',
    'graph.action.pushTitle': '推送本地提交到上游远端（git push）',
    'graph.action.publishTitle': '发布当前分支到远端并设置上游（git push -u）',
    'graph.action.refresh': '刷新',
    'graph.action.refreshTitle': '刷新工作区更改与提交图表（同时尝试恢复文件监听）',
    'graph.action.more': '更多操作',
    'graph.action.goToCurrent': '转到当前历史记录项',
    'graph.headNotLoaded': '当前提交还不在已加载的历史中，请先加载更多',
    'graph.menu.toggleSearch': '显示/隐藏提交搜索栏',
    'graph.menu.collapseAll': '折叠全部已展开提交',
    'graph.menu.switchLanguage': '切换界面语言（中文 / English）',
    'graph.menu.optimizeGit': '开启 Git fsmonitor 加速',
    'graph.menu.optimizeGitDone': '已开启 Git fsmonitor 加速',
    'graph.menu.engineRust': '只读引擎：Rust (gix)',
    'graph.menu.engineCli': '只读引擎：Git CLI',
    'optimizeGit.successToast': '已为当前仓库启用 core.fsmonitor 与 untrackedCache',
    'graph.search.placeholder': '搜索提交标题、短 SHA、作者或分支…',
    'graph.search.inputAria': '按提交信息或分支本地过滤已加载提交',
    'graph.search.clear': '清除搜索',
    'graph.search.noMatches': '没有匹配当前筛选条件的已加载提交',
    'graph.empty': '当前范围内暂无提交记录',
    'graph.emptyUnborn': '当前分支尚无提交记录',
    'graph.loadingDetail': '正在加载提交文件清单…',
    'graph.emptyFiles': '该提交未包含文件改动',
    'graph.loadMore': '加载更多...',
    'graph.loadingMore': '正在加载更多提交…',
    'graph.softLimitNotice': '已达到 2000 条单次展示上限；如需查看特定历史，建议切换为「自动」范围或缩小仓库检查',
    'graph.deletedFileDisabled': '该文件在当前工作区已不存在',
    'graph.standaloneFilePreviewNotice': '文件预览仅在 Antigravity 桌面端辅助栏内可用',
    'graph.openDetailCard': '查看提交详情',
    'graph.expandCommit': '展开或收起提交文件列表',
    'graph.incomingChanges': '传入的更改',
    'graph.outgoingChanges': '传出的更改',

    // 提交详情卡（改动统计文案沿用 VS Code 简体中文语言包）
    'popover.close': '关闭提交详情',
    'popover.loading': '正在加载提交详情…',
    'popover.coAuthor': '共同作者',
    'popover.fileChanged': '已更改 {count} 个文件',
    'popover.filesChanged': '已更改 {count} 个文件',
    'popover.insertion': '{count} 行插入(+)',
    'popover.insertions': '{count} 行插入(+)',
    'popover.deletion': '{count} 行删除(-)',
    'popover.deletions': '{count} 行删除(-)',
    'popover.copySha': '复制完整 SHA',
    'popover.copiedSha': '已复制完整 SHA：{sha}',

    // 后端标准错误码映射（docs/spec.md 5.1）
    'error.INVALID_REQUEST': '请求参数无效或包含非法字符，请刷新后重试。',
    'error.OUT_OF_WORKTREE': '文件路径试图越出当前工作树目录范围，操作已被安全拦截。',
    'error.NO_REPOSITORY': '当前工作区未找到对应的 Git 仓库或工作树。',
    'error.CONFLICT_BLOCKED': '工作区存在未解决的合并冲突，操作已阻断，请先解决冲突。',
    'error.EMPTY_COMMIT_MESSAGE': '提交说明不能为空，请先填写提交说明。',
    'error.NOTHING_TO_COMMIT': '当前暂存区与工作区没有可提交的更改。',
    'error.GIT_LOCKED': 'Git 锁文件（.lock）正被其他进程占用，经重试后仍未释放，请稍后再试或检查终端中的 Git 操作。',
    'error.GIT_TIMEOUT': 'Git 命令执行超时，请检查网络连通性或仓库体积。',
    'error.AUTH_REQUIRED': '远端身份验证失败，请在系统终端完成 Git 凭据登录或配置 SSH 密钥后重试。',
    'error.NON_FAST_FORWARD': '远程分支已领先或与本地分叉，无法快进拉取或直接推送，请在终端手动合并或变基。',
    'error.NO_REMOTE': '当前仓库尚未配置任何远端仓库，无法执行远程同步。',
    'error.GIT_ERROR': 'Git 命令执行失败，请检查详细信息或在终端重试。',
    'error.BRANCH_IN_OTHER_WORKTREE': '该分支已在其他工作树中检出，请直接切换到对应工作树查看。',
    'error.BRANCH_NOT_MERGED': '该分支尚有未合并提交，无法安全删除。',
    'error.WORKTREE_NOT_CLEAN': '目标工作树存在未提交或未跟踪改动，无法安全清理。',
    'error.NO_CONFLICT_IN_PROGRESS': '当前没有进行中的合并、变基或 Cherry-pick 操作。',

    // V2 紧凑顶栏与设置
    'header.repoSwitcherAria': '切换当前查看的仓库',
    'header.roleMain': '主',
    'header.roleConversation': '对话',
    'header.roleViewing': '查看中',
    'header.roleMainConversation': '主·对话',
    'header.returnToConversation': '回对话',
    'header.returnToConversationTitle': '切回当前对话关联的工作树',
    'header.behindChip': '↓{count}',
    'header.behindChipTitle': '上游领先 {count} 个提交，点击更新代码',
    'header.aheadChip': '↑{count}',
    'header.aheadChipTitle': '本地领先 {count} 个提交，点击推送到上游',
    'header.update': '更新',
    'header.updating': '更新中…',
    'header.updateMenuAria': '选择更新策略',
    'header.updateDisabledNoUpstream': '当前分支未关联上游分支，无法更新',
    'header.updateDisabledDetached': '游离 HEAD 状态无法直接更新代码',
    'header.updateDisabledConflict': '存在未解决冲突，请先处理冲突后再更新',
    'header.updateDisabledUnborn': '当前分支尚无提交，无法更新代码',
    'header.strategyMerge': '使用 Merge 更新',
    'header.strategyRebase': '使用 Rebase 更新',
    'header.strategyFfOnly': '仅快进 (ff-only)',
    'header.autoStashToggle': 'Auto-Stash 自动暂存/恢复',
    'header.autoStashDesc': '更新前自动暂存已跟踪改动，完成后恢复',
    'header.settings': '偏好设置',
    'header.settingsAria': '打开工作台偏好设置菜单',
    'header.autoFetchLabel': '后台自动 Fetch 间隔',
    'header.autoFetchOff': '关闭',
    'header.autoFetch1m': '1 分钟',
    'header.autoFetch3m': '3 分钟',
    'header.autoFetch5m': '5 分钟',
    'header.autoFetch10m': '10 分钟',
    'header.defaultStrategyLabel': '默认更新策略',
    'header.languageLabel': '界面语言',
    'header.langAuto': '自动',
    'header.langZh': '简体中文',
    'header.langEn': 'English',
    'header.branchSwitcherTitle': '点击直接切换当前仓库分支',
    'header.lastFetchedNever': '未检测',
    'header.lastFetchedLabel': '上次检测：{time}',
    'header.fetchNowTitle': '点击立即执行 git fetch --all --prune',
    'header.fetching': '正在检测远端更新…',
    'header.publishShort': '发布',

    // V2 冲突横幅与 AI 解冲突
    'conflict.opMerge': '合并冲突',
    'conflict.opCherryPick': 'Cherry-pick 冲突',
    'conflict.opRebase': '变基冲突',
    'conflict.opStashPop': 'Stash 恢复冲突',
    'conflict.opGeneric': '冲突',
    'conflict.bannerCount': '{op} · {count} 个文件',
    'conflict.bannerResolved': '{op}已全部解决，可点击继续完成',
    'conflict.stashPopResolved': 'Stash 恢复冲突已全部解决，可关闭此提示。',
    'conflict.autoStashNotice': '此前更新已将本地改动暂存至 Stash（antigravity-update-autostash），请在终端执行 git stash pop 恢复。',
    'conflict.autoStashAfterConflict': '本地改动已暂存至 Stash，冲突解决后可在终端执行 git stash pop 恢复。',
    'conflict.aiResolve': 'AI 解决',
    'conflict.aiResolveTitle': '将冲突上下文发送给 AI 协助解决',
    'conflict.aiSentToast': '已发送冲突上下文到当前对话',
    'conflict.aiCopiedToast': '已复制冲突解决提示词，请粘贴到对话中',
    'conflict.aiCopyFailedToast': '复制提示词失败，请手动复制',
    'conflict.continue': '继续',
    'conflict.continueDisabledTitle': '请先解决并标记所有冲突文件后再继续',
    'conflict.abort': '中止',
    'conflict.abortTitle': '中止当前进行中的操作并恢复',
    'conflict.dismiss': '关闭提示',
    'conflict.dismissTitle': '忽略当前 Stash 恢复提示',
    'conflict.markResolved': '标记为已解决',
    'conflict.markResolvedTitle': '将此冲突文件暂存为已解决（git add）',
    'conflict.modalAbortTitle': '中止 {op}',
    'conflict.modalAbortBody': '确定要中止当前的「{op}」并丢弃进行中的操作状态吗？',
    'conflict.modalAbortConfirm': '中止操作',

    // V2 智能 Worktree 态势条
    'worktrees.title': 'Worktrees',
    'worktrees.summary': 'Worktrees ({count})',
    'worktrees.unmergedSummary': '{count} 待合并',
    'worktrees.cleanableSummary': '{count} 可清理',
    'worktrees.prunableSummary': '{count} 已失效',
    'worktrees.prune': 'Prune',
    'worktrees.pruneTitle': '清理已失效的 Worktree 元数据（git worktree prune）',
    'worktrees.prunedToast': '已清理失效的 Worktree 元数据',
    'worktrees.collapse': '折叠 Worktrees 列表',
    'worktrees.expand': '展开 Worktrees 列表',
    'worktrees.badgeMain': '主',
    'worktrees.badgeConversation': '对话',
    'worktrees.badgeMainConversation': '主·对话',
    'worktrees.badgeLocked': '已锁定',
    'worktrees.status.prunable': '已失效',
    'worktrees.status.conflicted': '冲突中',
    'worktrees.status.main': '主工作树',
    'worktrees.status.active_dirty': '进行中 · {count} 改动',
    'worktrees.status.unmerged': '待合并 +{count}',
    'worktrees.status.unpushed': '待上传 ↑{count}',
    'worktrees.status.safe_to_clean': '可清理',
    'worktrees.status.clean_active': '干净',
    'worktrees.status.clean_conversation': '当前对话',
    'worktrees.status.clean_locked': '已锁定',
    'worktrees.unmergedExtra': '+{count} 待合并',
    'worktrees.dirtyCount': '{count} 改动',
    'worktrees.noBaseRef': '—',
    'worktrees.actionMerge': '合并',
    'worktrees.actionMergeTitle': '将此工作树分支合并到当前查看分支',
    'worktrees.actionClean': '清理',
    'worktrees.actionCleanTitle': '安全移除已合入且干净的工作树',
    'worktrees.cannotRemoveMain': '主工作树不可移除',
    'worktrees.cannotRemoveConversation': '当前对话正在使用此工作树，不可移除',
    'worktrees.cannotRemoveLocked': '该工作树已被锁定，不可移除',
    'worktrees.cannotRemoveDirty': '存在未提交或未跟踪改动，不可移除',
    'worktrees.cannotRemoveUnmerged': '存在尚未合并的提交，不可移除',
    'worktrees.cannotRemoveNoBase': '无法确定基准分支，暂不允许移除',
    'worktrees.cannotRemoveUnpushed': '存在未推送到上游的提交，不可移除',
    'worktrees.cannotRemovePrunable': '目录已缺失，请使用标题栏 Prune 清理元数据',
    'worktrees.modalMergeTitle': '合并工作树分支',
    'worktrees.modalMergeBody': '确定将「{source}」合并到当前分支「{target}」吗？',
    'worktrees.modalMergeDirtyWarning': '注意：仅合并已提交内容，不包含该工作树中尚未提交的 {count} 个改动。',
    'worktrees.modalMergeConfirm': '确认合并',
    'worktrees.modalCleanTitle': '安全清理工作树',
    'worktrees.modalCleanBody': '确定要移除已合并的干净工作树「{name}」（{path}）吗？',
    'worktrees.modalCleanDeleteBranch': '同时安全删除已合并本地分支「{branch}」（git branch -d）',
    'worktrees.modalCleanConfirm': '确认清理',
    'worktrees.cleanedToast': '已移除工作树：{name}',
    'worktrees.cleanBranchWarningToast': '工作树已移除，但分支删除提示：{warning}',
    'worktrees.detachedHead': '游离 HEAD',
    'worktrees.staleFallbackToast': '原查看的工作树已不可用，已自动切回当前对话工作树',

    // V2 三标签工作区
    'tabs.ariaLabel': '工作台视图切换',
    'tabs.changes': '变更',
    'tabs.graph': '图谱',
    'tabs.branches': '分支',

    // V2 分支标签页
    'branches.searchPlaceholder': '搜索本地或远端分支…',
    'branches.searchAria': '按名称过滤本地与远端分支',
    'branches.clearSearch': '清除分支搜索',
    'branches.newBranch': '新建分支',
    'branches.localGroup': '本地分支',
    'branches.remoteGroup': '远端分支',
    'branches.emptyLocal': '暂无本地分支',
    'branches.emptyRemote': '暂无远端分支',
    'branches.noMatches': '没有匹配「{query}」的分支',
    'branches.loading': '正在加载分支列表…',
    'branches.currentBadge': '当前',
    'branches.checkedOutBadge': 'wt: {name}',
    'branches.actionCheckout': '切换',
    'branches.actionCheckoutRemote': '检出到本地',
    'branches.actionViewWorktree': '查看 Worktree',
    'branches.actionMerge': '合并',
    'branches.actionDelete': '删除',
    'branches.deleteDisabledCurrent': '不能删除当前检出的分支',
    'branches.deleteDisabledWorktree': '该分支已被其他工作树占用，请先清理对应工作树',
    'branches.mergeDisabledCurrent': '不能合并当前分支到自身',
    'branches.mergeDisabledConflict': '存在未解决冲突，请先解决后再合并',
    'branches.checkoutDisabledConflict': '存在未解决冲突，请先解决后再切换分支',
    'branches.modalCreateTitle': '新建分支',
    'branches.modalCreateNameLabel': '分支名称',
    'branches.modalCreateNamePlaceholder': '例如：feat/my-change',
    'branches.modalCreateStartPointLabel': '起点（默认 HEAD）',
    'branches.modalCreateCheckoutLabel': '创建后立即切换到该分支',
    'branches.modalCreateConfirm': '创建分支',
    'branches.modalCreateInvalidName': '请输入合法的分支名称',
    'branches.modalRemoteNameTitle': '指定本地跟踪分支名',
    'branches.modalRemoteNameBody': '本地已存在同名分支「{existing}」且未跟踪「{remoteRef}」，请指定新的本地分支名：',
    'branches.modalRemoteNameLabel': '新本地分支名',
    'branches.modalRemoteNameConfirm': '创建并检出',
    'branches.modalDeleteTitle': '删除本地分支',
    'branches.modalDeleteBody': '确定要安全删除本地分支「{branch}」（git branch -d）吗？',
    'branches.modalDeleteConfirm': '删除分支',
    'branches.modalForceDeleteTitle': '强制删除未合并分支',
    'branches.modalForceDeleteBody': '警示：分支「{branch}」尚有未合并提交！确定执行强制删除（git branch -D）吗？',
    'branches.modalForceDeleteConfirm': '强制删除 (-D)',
    'branches.modalMergeTitle': '合并分支',
    'branches.modalMergeBody': '确定将「{source}」合并到当前分支「{target}」吗？',
    'branches.modalMergeRemoteHint': '提示：建议先点击顶栏检测图标提取远端最新提交。',
    'branches.modalMergeConfirm': '确认合并',
    'branches.switchedToast': '已切换到分支：{branch}',
    'branches.createdToast': '已创建分支：{branch}',
    'branches.deletedToast': '已删除分支：{branch}',
    'branches.mergedToast': '已将「{source}」合并到当前分支',
    'branches.mergedFfToast': '已快进合并「{source}」',
    'branches.alreadyUpToDateToast': '当前分支已是最新，无需合并',

    // V2 Cherry-pick 与更新结果
    'cherryPick.action': '拣选',
    'cherryPick.actionDetail': 'Cherry-pick 到当前分支',
    'cherryPick.disabledConflict': '存在未解决冲突，无法执行 Cherry-pick',
    'cherryPick.disabledDetached': '游离 HEAD 状态无法执行 Cherry-pick',
    'cherryPick.disabledUnborn': '当前分支尚无提交，无法执行 Cherry-pick',
    'cherryPick.disabledHead': '不能拣选当前 HEAD 提交',
    'cherryPick.disabledMergeCommit': '暂不支持多父合并提交的 Cherry-pick',
    'cherryPick.modalTitle': 'Cherry-pick 提交',
    'cherryPick.modalBody': '确定将提交 {sha}（{subject}）拣选到当前分支「{branch}」吗？',
    'cherryPick.modalConfirm': '执行 Cherry-pick',
    'cherryPick.appliedToast': '已将 {sha} 拣选到当前分支',
    'cherryPick.conflictToast': 'Cherry-pick 产生冲突，请在顶部横幅处理',
    'update.updatedToast': '代码已更新',
    'update.upToDateToast': '已是最新，无需更新',
    'update.conflictToast': '更新产生冲突，请在顶部横幅处理',
    'update.stashPopConflictToast': '拉取已完成，但恢复 Stash 时产生冲突，请在顶部横幅处理',

    // V2 Agy Powertools 可选联动检测
    'powertools.sectionLabel': '对话分支联动 (Agy Powertools)',
    'powertools.status.active': '已联动 · 分支提示已开启',
    'powertools.status.feature_disabled': '已安装 · 分支提示未开启',
    'powertools.status.plugin_disabled': '已安装 · 插件已停用',
    'powertools.status.unsupported_version': '版本不支持分支提示',
    'powertools.status.not_installed': '未检测到 · 独立运行',
    'powertools.status.unavailable': '状态不可读 · 独立运行',
    'powertools.hint.active': '对话输入框上方显示当前分支，右侧 Git Graph 负责完整工作台。',
    'powertools.hint.feature_disabled': '在 Powertools → 设置中开启「输入框工作树与分支提示 (Beta)」即可联动。',
    'powertools.hint.plugin_disabled': '请先在 Powertools → 设置中开启总开关及分支提示；不影响本插件独立使用。',
    'powertools.hint.unsupported_version': '需要 Agy Powertools ≥ v2.20.0-beta.14；本插件已自动独立运行。',
    'powertools.hint.not_installed': '未安装 Agy Powertools，全部功能独立运行；可右键本标签选择 Pin 固定。',
    'powertools.hint.unavailable': '读取 Powertools 配置失败，已安全降级为独立运行模式。',
    'powertools.recheck': '重新检测',
    'powertools.rechecking': '检测中…',
    'powertools.recheckTitle': '重新检测本机 Agy Powertools 安装与分支提示开关状态',
    'powertools.settingsTitleActive': '偏好设置 · 已与 Agy Powertools 分支提示联动',
    'powertools.settingsTitleAvailable': '偏好设置 · 检测到 Agy Powertools（可开启分支提示）',

    // V2.1 多仓库常驻工作条、行内分支选择器与图谱合并分支
    'repos.title': '仓库',
    'repos.summary': '仓库 ({count})',
    'repos.collapse': '折叠仓库列表',
    'repos.expand': '展开仓库列表',
    'repos.batchCheckout': '同步切分支',
    'repos.batchCheckoutTitle': '将多个仓库同步切换到同名本地或远端分支',
    'repos.batchUpdate': '全部更新',
    'repos.batchUpdateTitle': '按默认策略批量更新所有可更新仓库',
    'repos.branchSelectTitle': '直接切换 {repo} 的分支',
    'repos.batchCheckoutToast': '批量切换「{branch}」：已切 {switched} · 原已在此 {already} · 跳过 {skipped}',
    'repos.batchCheckoutFailedSuffix': ' · 失败 {failed}',
    'repos.batchUpdateToast': '全部更新完成：已更新 {updated} · 最新 {upToDate} · 跳过 {skipped}',
    'repos.batchUpdateConflictSuffix': ' · 冲突 {conflict}',
    'repos.batchUpdateFailedSuffix': ' · 失败 {failed}',
    'branchPicker.searchPlaceholder': '搜索 {repo} 分支…',
    'branchPicker.batchSearchPlaceholder': '按名称筛选跨仓库分支…',
    'branchPicker.batchHeader': '同步切换多个仓库到同名分支',
    'branchPicker.batchHitCount': '{hit}/{total} 仓',
    'branchPicker.loading': '正在读取分支…',
    'branchPicker.empty': '暂无可用分支',
    'branchPicker.noMatches': '未匹配到「{query}」',
    'branchPicker.checkoutLocal': '检出本地',
    'branchPicker.switchAction': '切换',
    'branchPicker.viewWorktree': '查看',
    'branchPicker.repoSwitchedToast': '{repo}：已切换到分支 {branch}',
    'graph.branchesToggle': '分支',
    'graph.branchesToggleWithCount': '分支 ({count})',
    'graph.branchesToggleTitle': '展开或收起图谱内分支管理区',
    'graph.refMenu.current': '当前所在分支',
    'graph.refMenu.checkoutLocal': '切换到 {branch}',
    'graph.refMenu.checkoutRemote': '检出为本地分支 {branch}',
    'graph.refMenu.viewWorktree': '查看所在 Worktree',
    'graph.refMenu.merge': '合并到当前分支 ({target})',
    'graph.refMenu.createBranch': '基于此新建分支…',
    'graph.refMenu.deleteBranch': '删除本地分支…',
    'graph.refMenu.badgeTitle': '点击操作分支或引用：{name}',

    // V2.2 multi-repo overview, inline peek, composer context & ignore popover
    'repos.onlyDirty': '仅变动',
    'repos.onlyDirtyTitle': '仅显示有变更、冲突或待同步的仓库',
    'repos.onlyDirtyEmpty': '当前全部仓库均干净且已同步',
    'repos.showAll': '显示全部',
    'repos.collapsedDirtyRepos': '●{count} 仓',
    'repos.collapsedClean': '✓ 均干净',
    'repos.peekBadgeTitle': '点击快览 {repo} 的变更文件（不切换当前仓库）',
    'repos.peekHeader': '行内快览',
    'repos.peekSwitchRepo': '切换到该仓',
    'repos.peekClose': '收起快览',
    'repos.peekMoreHint': '仅展示前 {shown}/{total} 个文件 · 切换查看全部',
    'repos.peekEmpty': '暂无变更文件',
    'composer.stagedRatio': '暂存 {staged}/{total}',
    'composer.unstagedCount': '待提交 {count}',
    'composer.conflictedCount': '冲突 {count}',
    'composer.clean': '工作区干净',
    'composer.otherReposActive': '另 {count} 仓有变动',
    'composer.otherReposActiveTitle': '点击展开并定位到其他有变动的仓库',
    'ignore.actionTitle': '添加到忽略规则（.gitignore / info/exclude）',
    'ignore.popoverTitle': '添加到 Ignore · {repo}',
    'ignore.patternLabel': '忽略规则',
    'ignore.customPlaceholder': '支持自定义 glob，如 *.log 或 temp/',
    'ignore.optionExact': '仅忽略该文件',
    'ignore.optionExt': '同类扩展名',
    'ignore.optionDir': '所在目录',
    'ignore.targetLabel': '写入位置',
    'ignore.targetGitignore': '.gitignore',
    'ignore.targetExclude': 'info/exclude',
    'ignore.targetExcludeTitle': '写入共享 .git/info/exclude（仅本机生效，不提交）',
    'ignore.untrackLabel': '该文件已被 Git 跟踪：同时停止跟踪（git rm --cached，保留本地文件）',
    'ignore.cancel': '取消',
    'ignore.confirm': '确认添加',
    'ignore.addedToast': '已将 {pattern} 写入 {repo}/{target}',
    'ignore.addedUntrackedToast': '已将 {pattern} 写入 {repo}/{target}（已停止跟踪 {count} 项，保留本地文件）',
    'ignore.alreadyExistsToast': '{repo}/{target} 中已存在规则 {pattern}',
    'ignore.undo': '撤销',
    'ignore.undoneToast': '已撤销忽略规则：{pattern}',

    // V3.1 一键批量提交与自动生成说明
    'repos.batchCommit': '全部提交',
    'repos.batchCommitWithCount': '全部提交 ({count})',
    'repos.batchCommitTitle': '一键暂存并提交所有有变动仓库的当前分支',
    'repos.batchCommitEmpty': '当前没有可提交的仓库（无改动、冲突或游离 HEAD 将自动跳过）',
    'worktrees.batchCommit': '提交全部',
    'worktrees.batchCommitWithCount': '提交全部 ({count})',
    'worktrees.batchCommitTitle': '一键暂存并提交当前仓库下所有有变动的 Worktree 分支',
    'worktrees.batchCommitEmpty': '当前没有可提交的 Worktree（无改动、冲突或游离 HEAD 将自动跳过）',
    'modal.batchCommitRepos.title': '批量提交仓库 ({count})',
    'modal.batchCommitWorktrees.title': '提交所有 Worktree ({count})',
    'modal.batchCommit.body': '将对以下目标自动暂存全部变动并提交（无改动/冲突/游离 HEAD 已自动跳过）：',
    'modal.batchCommit.messageLabel': '统一提交说明（可选）',
    'modal.batchCommit.messagePlaceholder': '留空则逐个目标按改动自动生成说明',
    'modal.batchCommit.pushCheckbox': '提交后同时推送（无上游且单远端时自动发布）',
    'modal.batchCommit.confirm': '确认提交',
    'modal.batchCommit.filesCount': '{count} 项变动',
    'modal.batchCommit.skipConflict': '已跳过 · 存在冲突',
    'modal.batchCommit.skipDetached': '已跳过 · 游离 HEAD',
    'modal.batchCommit.skipBare': '已跳过 · 裸仓库',
    'modal.batchCommit.skipPrunable': '已跳过 · 已失效',
    'modal.batchCommit.skipClean': '已跳过 · 无变动',
    'batchCommit.toastSummary': '批量提交完成：已提交 {committed}',
    'batchCommit.toastPushedSuffix': ' · 已推送 {pushed}',
    'batchCommit.toastPushFailedSuffix': ' · 推送失败 {pushFailed}',
    'batchCommit.toastSkippedSuffix': ' · 跳过 {skipped}',
    'batchCommit.toastFailedSuffix': ' · 失败 {failed}',
  }),
  en: Object.freeze({
    // Panel empty state & repository list
    'loading.repository': 'Loading Git repository…',
    'error.bootFailed': 'Panel initialization failed',
    'empty.noRepo.title': 'No Git Repository Found',
    'empty.noRepo.description': 'Open a local folder containing a Git repository in Antigravity to sync automatically.',
    'repo.switcherAria': 'Select active Git repository',
    'repo.currentBranch': 'Current branch: {branch}',
    'repo.bareLabel': 'Bare repository',

    // Special repository & file-watch banners
    'watch.tooManyChangesBanner': 'More than {count} changes; only the first {count} are shown. Auto refresh on file edits is slowed down.',
    'watch.errorBanner': 'File watching failed; auto refresh is paused. Please refresh manually.',
    'repo.detachedBanner': 'HEAD is detached: you can still commit, but push and pull are disabled.',
    'repo.bareNotice': 'Bare repositories do not support working tree modifications. You can still browse the Commit Graph and fetch.',
    'repo.unbornNotice': 'This branch has no commits yet. Make an initial commit to populate the Commit Graph.',
    'changes.conflictBanner': '{count} unresolved merge conflict(s). Resolve and stage them in the editor before committing.',

    // Section headers & resize sash
    'section.repositories': 'Repositories',
    'section.changes': 'Changes',
    'section.graph': 'Graph',
    'section.collapse': 'Collapse {section}',
    'section.expand': 'Expand {section}',
    'section.resizeSash': 'Drag to resize Changes and Graph panes',

    // Top section: commit message, validation & smart primary button
    'commit.placeholder': 'Message (blank to auto-generate, {shortcut})',
    'commit.placeholderWithBranch': 'Commit on {branch} (blank to auto-generate, {shortcut})',
    'commit.inputAria': 'Commit message input',
    'commit.emptyMessageError': 'Please enter a commit message',
    'commit.generateTitle': 'Auto-generate commit message from current changes',
    'commit.generating': 'Generating commit message…',
    'commit.autoCommittedToast': 'Auto-generated message and committed: {message}',
    'primary.conflictBlocked': 'Resolve conflicts first',
    'primary.conflictBlockedTitle': 'Unresolved merge conflicts must be resolved before committing',
    'primary.commit': 'Commit',
    'primary.commitTitle': 'Commit staged changes (Ctrl/Cmd+Enter)',
    'primary.commitUnstagedTitle': 'No staged changes; click to confirm staging all changes and committing',
    'primary.commitCleanDisabledTitle': 'No pending changes to commit or sync',
    'primary.committing': 'Committing Changes...',
    'primary.publishBranch': 'Publish Branch',
    'primary.publishBranchWithName': 'Publish Branch ({branch})',
    'primary.publishBranchTitle': 'Publish local branch {branch} and set upstream',
    'primary.publishing': 'Publishing Branch…',
    'primary.syncChanges': 'Sync Changes',

    // Sync status tooltips (wording follows VS Code)
    'sync.title': 'Synchronize Changes',
    'sync.syncing': 'Synchronizing Changes...',
    'sync.pullTitle': 'Pull {count} commits from {upstream}',
    'sync.pushTitle': 'Push {count} commits to {upstream}',
    'sync.pullPushTitle': 'Pull {behind} and push {ahead} commits between {upstream}',

    // Top section: change groups & file actions
    'changes.conflictedGroup': 'Merge Conflicts',
    'changes.stagedGroup': 'Staged Changes',
    'changes.unstagedGroup': 'Changes',
    'action.openFile': 'Open File',
    'action.stage': 'Stage Changes',
    'action.stageAll': 'Stage All Changes',
    'action.unstage': 'Unstage Changes',
    'action.unstageAll': 'Unstage All Changes',
    'action.discard': 'Discard Changes',
    'action.discardAll': 'Discard All Changes',
    'action.deleteUntracked': 'Delete Untracked File',
    'status.M': 'Modified',
    'status.A': 'Added',
    'status.D': 'Deleted',
    'status.R': 'Renamed',
    'status.C': 'Copied',
    'status.U': 'Untracked',
    'status.conflicted': 'Conflicted',

    // Top section: confirmation modals
    'modal.cancel': 'Cancel',
    'modal.autoStageCommit.title': 'No Staged Changes to Commit',
    'modal.autoStageCommit.body': 'There are no staged changes to commit. Would you like to automatically stage all {count} change(s) and commit directly?',
    'modal.autoStageAutoMsg.body': 'There are no staged changes to commit. Would you like to stage all {count} change(s) and commit with an auto-generated message?',
    'modal.autoStageCommit.confirm': 'Stage All & Commit',
    'modal.chooseRemote.title': 'Select Remote to Publish',
    'modal.chooseRemote.body': 'Multiple remotes are configured. Choose the target remote for branch {branch}:',
    'modal.chooseRemote.confirm': 'Publish Branch',
    'modal.discardFile.title': 'Discard Changes',
    'modal.discardFile.body': 'Discard unstaged working tree changes to "{path}"? This cannot be undone.',
    'modal.discardFile.confirm': 'Discard Changes',
    'modal.deleteUntracked.title': 'Delete Untracked File Permanently',
    'modal.deleteUntracked.body': 'Warning: Untracked file "{path}" will be permanently deleted from disk and cannot be recovered!',
    'modal.deleteUntracked.confirm': 'Delete Permanently',
    'modal.discardAll.title': 'Discard All Tracked Changes',
    'modal.discardAll.body': 'Discard unstaged changes across all {count} tracked file(s)? Untracked files will not be deleted, and tracked changes cannot be undone.',
    'modal.discardAll.confirm': 'Discard All',

    // Bottom section: graph toolbar, overflow menu, local search & pagination
    'graph.scopeAuto': 'Auto',
    'graph.scopeAll': 'All',
    'graph.scopeToggleTitle': 'Toggle commit scope: Auto (current branch & upstream) / All (all branches & tags)',
    'graph.action.fetch': 'Fetch',
    'graph.action.fetchTitle': 'Fetch all remotes and prune deleted branches (git fetch --all --prune)',
    'graph.action.pull': 'Pull',
    'graph.action.pullTitle': 'Fast-forward pull from upstream (git pull --ff-only)',
    'graph.action.push': 'Push',
    'graph.action.pushTitle': 'Push local commits to upstream (git push)',
    'graph.action.publishTitle': 'Publish current branch and set upstream (git push -u)',
    'graph.action.refresh': 'Refresh',
    'graph.action.refreshTitle': 'Refresh working tree changes and Commit Graph (and attempt to restore watching)',
    'graph.action.more': 'More Actions',
    'graph.action.goToCurrent': 'Go to Current History Item',
    'graph.headNotLoaded': 'The current commit is not in the loaded history yet. Load more to reach it.',
    'graph.menu.toggleSearch': 'Toggle Commit Search',
    'graph.menu.collapseAll': 'Collapse All Expanded Commits',
    'graph.menu.switchLanguage': 'Switch Language (中文 / English)',
    'graph.menu.optimizeGit': 'Enable Git fsmonitor Acceleration',
    'graph.menu.optimizeGitDone': 'Git fsmonitor Acceleration Enabled',
    'graph.menu.engineRust': 'Read Engine: Rust (gix)',
    'graph.menu.engineCli': 'Read Engine: Git CLI',
    'optimizeGit.successToast': 'Enabled core.fsmonitor and untrackedCache for this repository',
    'graph.search.placeholder': 'Filter loaded commits by subject, SHA, author, or ref…',
    'graph.search.inputAria': 'Filter loaded commits locally',
    'graph.search.clear': 'Clear Search',
    'graph.search.noMatches': 'No loaded commits match the current filter.',
    'graph.empty': 'No commits in the current scope.',
    'graph.emptyUnborn': 'No commits yet on this branch.',
    'graph.loadingDetail': 'Loading commit file list…',
    'graph.emptyFiles': 'No changed files in this commit.',
    'graph.loadMore': 'Load More...',
    'graph.loadingMore': 'Loading more commits…',
    'graph.softLimitNotice': 'Reached the 2,000-commit display limit. Switch to "Auto" scope to focus on the current branch.',
    'graph.deletedFileDisabled': 'This file no longer exists in the current worktree',
    'graph.standaloneFilePreviewNotice': 'File preview is only available inside the Antigravity desktop Auxiliary Pane',
    'graph.openDetailCard': 'View Commit Details',
    'graph.expandCommit': 'Expand or collapse commit files',
    'graph.incomingChanges': 'Incoming Changes',
    'graph.outgoingChanges': 'Outgoing Changes',

    // Commit detail popover (change statistics wording follows VS Code)
    'popover.close': 'Close Commit Details',
    'popover.loading': 'Loading commit details…',
    'popover.coAuthor': 'Co-author',
    'popover.fileChanged': '{count} file changed',
    'popover.filesChanged': '{count} files changed',
    'popover.insertion': '{count} insertion(+)',
    'popover.insertions': '{count} insertions(+)',
    'popover.deletion': '{count} deletion(-)',
    'popover.deletions': '{count} deletions(-)',
    'popover.copySha': 'Copy Full SHA',
    'popover.copiedSha': 'Copied SHA: {sha}',

    // Backend canonical error code messages (docs/spec.md 5.1)
    'error.INVALID_REQUEST': 'Invalid request parameters or disallowed characters. Please refresh and try again.',
    'error.OUT_OF_WORKTREE': 'File path escapes the active worktree directory boundary and was blocked.',
    'error.NO_REPOSITORY': 'Target Git repository or worktree could not be found in the current workspace.',
    'error.CONFLICT_BLOCKED': 'Operation blocked by unresolved merge conflicts in the working tree. Resolve conflicts first.',
    'error.EMPTY_COMMIT_MESSAGE': 'Commit message cannot be empty.',
    'error.NOTHING_TO_COMMIT': 'No staged or working tree changes to commit.',
    'error.GIT_LOCKED': 'A Git lock file (.lock) is still held by another process after retries. Wait a moment or check active Git commands in your terminal.',
    'error.GIT_TIMEOUT': 'Git command timed out. Check network connectivity or repository size.',
    'error.AUTH_REQUIRED': 'Remote authentication failed in non-interactive mode. Sign in to Git or configure SSH keys in your terminal and retry.',
    'error.NON_FAST_FORWARD': 'Remote branch has diverged and cannot fast-forward. Merge or rebase manually in a terminal.',
    'error.NO_REMOTE': 'No remote repository is configured for this repository.',
    'error.GIT_ERROR': 'Git command failed. Check details or retry in a terminal.',
    'error.BRANCH_IN_OTHER_WORKTREE': 'This branch is already checked out in another worktree. Switch to that worktree to view it.',
    'error.BRANCH_NOT_MERGED': 'This branch still has unmerged commits and cannot be safely deleted.',
    'error.WORKTREE_NOT_CLEAN': 'The target worktree has uncommitted or untracked changes and cannot be safely removed.',
    'error.NO_CONFLICT_IN_PROGRESS': 'There is no merge, rebase, or cherry-pick operation in progress.',

    // V2 compact header & settings
    'header.repoSwitcherAria': 'Switch active repository',
    'header.roleMain': 'Main',
    'header.roleConversation': 'Chat',
    'header.roleViewing': 'Viewing',
    'header.roleMainConversation': 'Main · Chat',
    'header.returnToConversation': 'Back to chat',
    'header.returnToConversationTitle': 'Return to the worktree associated with this conversation',
    'header.behindChip': '↓{count}',
    'header.behindChipTitle': 'Upstream is ahead by {count} commit(s). Click to update',
    'header.aheadChip': '↑{count}',
    'header.aheadChipTitle': 'Local branch is ahead by {count} commit(s). Click to push',
    'header.update': 'Update',
    'header.updating': 'Updating…',
    'header.updateMenuAria': 'Choose update strategy',
    'header.updateDisabledNoUpstream': 'No upstream branch configured for update',
    'header.updateDisabledDetached': 'Cannot update while HEAD is detached',
    'header.updateDisabledConflict': 'Resolve conflicts before updating',
    'header.updateDisabledUnborn': 'Cannot update a branch with no commits yet',
    'header.strategyMerge': 'Update with Merge',
    'header.strategyRebase': 'Update with Rebase',
    'header.strategyFfOnly': 'Fast-forward only (ff-only)',
    'header.autoStashToggle': 'Auto-Stash before update',
    'header.autoStashDesc': 'Automatically stash tracked changes before update and restore after',
    'header.settings': 'Preferences',
    'header.settingsAria': 'Open workbench preferences menu',
    'header.autoFetchLabel': 'Background Auto-Fetch',
    'header.autoFetchOff': 'Off',
    'header.autoFetch1m': '1 min',
    'header.autoFetch3m': '3 min',
    'header.autoFetch5m': '5 min',
    'header.autoFetch10m': '10 min',
    'header.defaultStrategyLabel': 'Default Update Strategy',
    'header.languageLabel': 'Language',
    'header.langAuto': 'Auto',
    'header.langZh': '简体中文',
    'header.langEn': 'English',
    'header.branchSwitcherTitle': 'Click to switch branch directly',
    'header.lastFetchedNever': 'Never fetched',
    'header.lastFetchedLabel': 'Last fetched: {time}',
    'header.fetchNowTitle': 'Click to run git fetch --all --prune now',
    'header.fetching': 'Checking remote updates…',
    'header.publishShort': 'Publish',

    // V2 conflict banner & AI resolve
    'conflict.opMerge': 'Merge conflict',
    'conflict.opCherryPick': 'Cherry-pick conflict',
    'conflict.opRebase': 'Rebase conflict',
    'conflict.opStashPop': 'Stash pop conflict',
    'conflict.opGeneric': 'Conflict',
    'conflict.bannerCount': '{op} · {count} file(s)',
    'conflict.bannerResolved': '{op} resolved. Click Continue to finish',
    'conflict.stashPopResolved': 'Stash pop conflicts resolved. You can dismiss this notice.',
    'conflict.autoStashNotice': 'A previous update stashed local changes (antigravity-update-autostash). Run git stash pop in your terminal to restore.',
    'conflict.autoStashAfterConflict': 'Local changes were saved in Stash. Run git stash pop in your terminal after resolving conflicts.',
    'conflict.aiResolve': 'AI Resolve',
    'conflict.aiResolveTitle': 'Send conflict context to AI to help resolve',
    'conflict.aiSentToast': 'Sent conflict context to the current conversation',
    'conflict.aiCopiedToast': 'Copied conflict prompt. Paste it into your conversation',
    'conflict.aiCopyFailedToast': 'Failed to copy prompt. Please copy it manually',
    'conflict.continue': 'Continue',
    'conflict.continueDisabledTitle': 'Resolve and mark all conflicted files before continuing',
    'conflict.abort': 'Abort',
    'conflict.abortTitle': 'Abort the in-progress operation and restore',
    'conflict.dismiss': 'Dismiss',
    'conflict.dismissTitle': 'Dismiss this stash notice',
    'conflict.markResolved': 'Mark Resolved',
    'conflict.markResolvedTitle': 'Stage this conflicted file as resolved (git add)',
    'conflict.modalAbortTitle': 'Abort {op}',
    'conflict.modalAbortBody': 'Abort the current "{op}" and discard the in-progress state?',
    'conflict.modalAbortConfirm': 'Abort Operation',

    // V2 smart worktrees bar
    'worktrees.title': 'Worktrees',
    'worktrees.summary': 'Worktrees ({count})',
    'worktrees.unmergedSummary': '{count} unmerged',
    'worktrees.cleanableSummary': '{count} cleanable',
    'worktrees.prunableSummary': '{count} prunable',
    'worktrees.prune': 'Prune',
    'worktrees.pruneTitle': 'Prune stale worktree metadata (git worktree prune)',
    'worktrees.prunedToast': 'Pruned stale worktree metadata',
    'worktrees.collapse': 'Collapse worktrees list',
    'worktrees.expand': 'Expand worktrees list',
    'worktrees.badgeMain': 'Main',
    'worktrees.badgeConversation': 'Chat',
    'worktrees.badgeMainConversation': 'Main · Chat',
    'worktrees.badgeLocked': 'Locked',
    'worktrees.status.prunable': 'Prunable',
    'worktrees.status.conflicted': 'Conflicted',
    'worktrees.status.main': 'Main',
    'worktrees.status.active_dirty': 'Active · {count} changed',
    'worktrees.status.unmerged': 'Unmerged +{count}',
    'worktrees.status.unpushed': 'Unpushed ↑{count}',
    'worktrees.status.safe_to_clean': 'Safe to clean',
    'worktrees.status.clean_active': 'Clean',
    'worktrees.status.clean_conversation': 'Current chat',
    'worktrees.status.clean_locked': 'Locked',
    'worktrees.unmergedExtra': '+{count} unmerged',
    'worktrees.dirtyCount': '{count} changed',
    'worktrees.noBaseRef': '—',
    'worktrees.actionMerge': 'Merge',
    'worktrees.actionMergeTitle': 'Merge this worktree branch into the currently viewed branch',
    'worktrees.actionClean': 'Clean',
    'worktrees.actionCleanTitle': 'Safely remove this merged and clean worktree',
    'worktrees.cannotRemoveMain': 'The main worktree cannot be removed',
    'worktrees.cannotRemoveConversation': 'This worktree is used by the current conversation',
    'worktrees.cannotRemoveLocked': 'This worktree is locked and cannot be removed',
    'worktrees.cannotRemoveDirty': 'Uncommitted or untracked changes prevent removal',
    'worktrees.cannotRemoveUnmerged': 'Unmerged commits prevent removal',
    'worktrees.cannotRemoveNoBase': 'Cannot determine base branch; removal is disabled',
    'worktrees.cannotRemoveUnpushed': 'Unpushed commits prevent removal',
    'worktrees.cannotRemovePrunable': 'Directory is missing; use Prune in the header to remove metadata',
    'worktrees.modalMergeTitle': 'Merge Worktree Branch',
    'worktrees.modalMergeBody': 'Merge "{source}" into the current branch "{target}"?',
    'worktrees.modalMergeDirtyWarning': 'Note: only committed changes will be merged; {count} uncommitted change(s) in that worktree are excluded.',
    'worktrees.modalMergeConfirm': 'Merge',
    'worktrees.modalCleanTitle': 'Remove Clean Worktree',
    'worktrees.modalCleanBody': 'Remove the merged, clean worktree "{name}" ({path})?',
    'worktrees.modalCleanDeleteBranch': 'Also safely delete merged local branch "{branch}" (git branch -d)',
    'worktrees.modalCleanConfirm': 'Remove',
    'worktrees.cleanedToast': 'Removed worktree: {name}',
    'worktrees.cleanBranchWarningToast': 'Worktree removed, branch deletion warning: {warning}',
    'worktrees.detachedHead': 'Detached HEAD',
    'worktrees.staleFallbackToast': 'The previously viewed worktree is no longer available. Returned to the current conversation worktree.',

    // V2 three-tab workbench
    'tabs.ariaLabel': 'Workbench views',
    'tabs.changes': 'Changes',
    'tabs.graph': 'Graph',
    'tabs.branches': 'Branches',

    // V2 branches tab
    'branches.searchPlaceholder': 'Filter local or remote branches…',
    'branches.searchAria': 'Filter local and remote branches by name',
    'branches.clearSearch': 'Clear branch search',
    'branches.newBranch': 'New Branch',
    'branches.localGroup': 'Local Branches',
    'branches.remoteGroup': 'Remote Branches',
    'branches.emptyLocal': 'No local branches',
    'branches.emptyRemote': 'No remote branches',
    'branches.noMatches': 'No branches match "{query}"',
    'branches.loading': 'Loading branches…',
    'branches.currentBadge': 'Current',
    'branches.checkedOutBadge': 'wt: {name}',
    'branches.actionCheckout': 'Switch',
    'branches.actionCheckoutRemote': 'Checkout Local',
    'branches.actionViewWorktree': 'View Worktree',
    'branches.actionMerge': 'Merge',
    'branches.actionDelete': 'Delete',
    'branches.deleteDisabledCurrent': 'Cannot delete the currently checked out branch',
    'branches.deleteDisabledWorktree': 'Checked out in another worktree; clean that worktree first',
    'branches.mergeDisabledCurrent': 'Cannot merge the current branch into itself',
    'branches.mergeDisabledConflict': 'Resolve conflicts before merging',
    'branches.checkoutDisabledConflict': 'Resolve conflicts before switching branches',
    'branches.modalCreateTitle': 'New Branch',
    'branches.modalCreateNameLabel': 'Branch name',
    'branches.modalCreateNamePlaceholder': 'e.g. feat/my-change',
    'branches.modalCreateStartPointLabel': 'Start point (default HEAD)',
    'branches.modalCreateCheckoutLabel': 'Switch to branch immediately after creating',
    'branches.modalCreateConfirm': 'Create Branch',
    'branches.modalCreateInvalidName': 'Please enter a valid branch name',
    'branches.modalRemoteNameTitle': 'Choose Local Branch Name',
    'branches.modalRemoteNameBody': 'A local branch named "{existing}" already exists and does not track "{remoteRef}". Enter a new local branch name:',
    'branches.modalRemoteNameLabel': 'New local branch name',
    'branches.modalRemoteNameConfirm': 'Create & Checkout',
    'branches.modalDeleteTitle': 'Delete Local Branch',
    'branches.modalDeleteBody': 'Safely delete local branch "{branch}" (git branch -d)?',
    'branches.modalDeleteConfirm': 'Delete Branch',
    'branches.modalForceDeleteTitle': 'Force Delete Unmerged Branch',
    'branches.modalForceDeleteBody': 'Warning: branch "{branch}" still has unmerged commits. Force delete it (git branch -D)?',
    'branches.modalForceDeleteConfirm': 'Force Delete (-D)',
    'branches.modalMergeTitle': 'Merge Branch',
    'branches.modalMergeBody': 'Merge "{source}" into the current branch "{target}"?',
    'branches.modalMergeRemoteHint': 'Tip: consider fetching remote updates first.',
    'branches.modalMergeConfirm': 'Merge',
    'branches.switchedToast': 'Switched to branch: {branch}',
    'branches.createdToast': 'Created branch: {branch}',
    'branches.deletedToast': 'Deleted branch: {branch}',
    'branches.mergedToast': 'Merged "{source}" into the current branch',
    'branches.mergedFfToast': 'Fast-forwarded "{source}"',
    'branches.alreadyUpToDateToast': 'Already up to date',

    // V2 cherry-pick & update outcomes
    'cherryPick.action': 'Cherry-pick',
    'cherryPick.actionDetail': 'Cherry-pick onto current branch',
    'cherryPick.disabledConflict': 'Resolve conflicts before cherry-picking',
    'cherryPick.disabledDetached': 'Cannot cherry-pick while HEAD is detached',
    'cherryPick.disabledUnborn': 'Cannot cherry-pick onto an unborn branch',
    'cherryPick.disabledHead': 'Cannot cherry-pick the current HEAD commit',
    'cherryPick.disabledMergeCommit': 'Cherry-picking merge commits is not supported',
    'cherryPick.modalTitle': 'Cherry-pick Commit',
    'cherryPick.modalBody': 'Cherry-pick commit {sha} ({subject}) onto branch "{branch}"?',
    'cherryPick.modalConfirm': 'Cherry-pick',
    'cherryPick.appliedToast': 'Cherry-picked {sha} onto the current branch',
    'cherryPick.conflictToast': 'Cherry-pick resulted in conflicts. Resolve them in the top banner',
    'update.updatedToast': 'Code updated',
    'update.upToDateToast': 'Already up to date',
    'update.conflictToast': 'Update resulted in conflicts. Resolve them in the top banner',
    'update.stashPopConflictToast': 'Pull completed, but restoring Stash caused conflicts. Resolve them in the top banner',

    // V2 Agy Powertools optional companion detection
    'powertools.sectionLabel': 'Chat Branch Sync (Agy Powertools)',
    'powertools.status.active': 'Active · Git Bar enabled',
    'powertools.status.feature_disabled': 'Installed · Git Bar off',
    'powertools.status.plugin_disabled': 'Installed · Plugin disabled',
    'powertools.status.unsupported_version': 'Version lacks Git Bar',
    'powertools.status.not_installed': 'Not installed · Standalone',
    'powertools.status.unavailable': 'Unreadable · Standalone',
    'powertools.hint.active': 'Composer shows the active branch; Git Graph handles the full workbench.',
    'powertools.hint.feature_disabled': 'Enable "Composer Git Bar (Beta)" in Powertools → Settings to pair.',
    'powertools.hint.plugin_disabled': 'Enable Powertools and its Composer Git Bar in Settings; standalone works normally.',
    'powertools.hint.unsupported_version': 'Requires Agy Powertools ≥ v2.20.0-beta.14; running cleanly in standalone mode.',
    'powertools.hint.not_installed': 'Agy Powertools not detected. All features work standalone; right-click tab to Pin.',
    'powertools.hint.unavailable': 'Could not read Powertools config; safely running in standalone mode.',
    'powertools.recheck': 'Re-check',
    'powertools.rechecking': 'Checking…',
    'powertools.recheckTitle': 'Re-check local Agy Powertools installation and Composer Git Bar setting',
    'powertools.settingsTitleActive': 'Preferences · Paired with Agy Powertools Git Bar',
    'powertools.settingsTitleAvailable': 'Preferences · Agy Powertools detected (Git Bar available)',

    // V2.1 multi-repo dock, inline branch picker & merged graph branches
    'repos.title': 'Repositories',
    'repos.summary': 'Repositories ({count})',
    'repos.collapse': 'Collapse repositories list',
    'repos.expand': 'Expand repositories list',
    'repos.batchCheckout': 'Sync Branch',
    'repos.batchCheckoutTitle': 'Switch multiple repositories to a shared local or remote branch',
    'repos.batchUpdate': 'Update All',
    'repos.batchUpdateTitle': 'Update all eligible repositories using the default strategy',
    'repos.branchSelectTitle': 'Switch branch for {repo}',
    'repos.batchCheckoutToast': 'Batch switch "{branch}": {switched} switched · {already} already · {skipped} skipped',
    'repos.batchCheckoutFailedSuffix': ' · {failed} failed',
    'repos.batchUpdateToast': 'Update all: {updated} updated · {upToDate} up to date · {skipped} skipped',
    'repos.batchUpdateConflictSuffix': ' · {conflict} conflict',
    'repos.batchUpdateFailedSuffix': ' · {failed} failed',
    'branchPicker.searchPlaceholder': 'Filter branches in {repo}…',
    'branchPicker.batchSearchPlaceholder': 'Filter branches across repos…',
    'branchPicker.batchHeader': 'Switch multiple repos to branch',
    'branchPicker.batchHitCount': '{hit}/{total} repos',
    'branchPicker.loading': 'Loading branches…',
    'branchPicker.empty': 'No branches available',
    'branchPicker.noMatches': 'No branches match "{query}"',
    'branchPicker.checkoutLocal': 'Checkout',
    'branchPicker.switchAction': 'Switch',
    'branchPicker.viewWorktree': 'View',
    'branchPicker.repoSwitchedToast': '{repo}: switched to {branch}',
    'graph.branchesToggle': 'Branches',
    'graph.branchesToggleWithCount': 'Branches ({count})',
    'graph.branchesToggleTitle': 'Toggle inline branches panel',
    'graph.refMenu.current': 'Current branch',
    'graph.refMenu.checkoutLocal': 'Switch to {branch}',
    'graph.refMenu.checkoutRemote': 'Checkout local {branch}',
    'graph.refMenu.viewWorktree': 'View worktree',
    'graph.refMenu.merge': 'Merge into {target}',
    'graph.refMenu.createBranch': 'New branch from here…',
    'graph.refMenu.deleteBranch': 'Delete local branch…',
    'graph.refMenu.badgeTitle': 'Click for branch/ref actions: {name}',

    // V2.2 multi-repo overview, inline peek, composer context & ignore popover
    'repos.onlyDirty': 'Changed',
    'repos.onlyDirtyTitle': 'Show only repositories with changes, conflicts, or pending sync',
    'repos.onlyDirtyEmpty': 'All repositories are clean and up to date',
    'repos.showAll': 'Show all',
    'repos.collapsedDirtyRepos': '●{count} repos',
    'repos.collapsedClean': '✓ All clean',
    'repos.peekBadgeTitle': 'Peek changed files in {repo} without switching active repo',
    'repos.peekHeader': 'Quick Peek',
    'repos.peekSwitchRepo': 'Switch repo',
    'repos.peekClose': 'Close peek',
    'repos.peekMoreHint': 'Showing {shown}/{total} files · Switch to view all',
    'repos.peekEmpty': 'No changed files',
    'composer.stagedRatio': 'Staged {staged}/{total}',
    'composer.unstagedCount': '{count} pending',
    'composer.conflictedCount': '{count} conflicted',
    'composer.clean': 'Working tree clean',
    'composer.otherReposActive': '{count} other repo(s) active',
    'composer.otherReposActiveTitle': 'Click to expand and inspect other repositories with changes',
    'ignore.actionTitle': 'Add to ignore rules (.gitignore / info/exclude)',
    'ignore.popoverTitle': 'Add to Ignore · {repo}',
    'ignore.patternLabel': 'Ignore pattern',
    'ignore.customPlaceholder': 'Custom glob, e.g. *.log or temp/',
    'ignore.optionExact': 'Exact file',
    'ignore.optionExt': 'Same extension',
    'ignore.optionDir': 'Parent folder',
    'ignore.targetLabel': 'Target file',
    'ignore.targetGitignore': '.gitignore',
    'ignore.targetExclude': 'info/exclude',
    'ignore.targetExcludeTitle': 'Write to shared .git/info/exclude (local only, uncommitted)',
    'ignore.untrackLabel': 'Tracked by Git: also untrack (git rm --cached, keep local file)',
    'ignore.cancel': 'Cancel',
    'ignore.confirm': 'Add Rule',
    'ignore.addedToast': 'Added {pattern} to {repo}/{target}',
    'ignore.addedUntrackedToast': 'Added {pattern} to {repo}/{target} (untracked {count}, local kept)',
    'ignore.alreadyExistsToast': '{pattern} already exists in {repo}/{target}',
    'ignore.undo': 'Undo',
    'ignore.undoneToast': 'Undid ignore rule: {pattern}',

    // V3.1 auto-generated commit message & batch commit
    'repos.batchCommit': 'Commit All',
    'repos.batchCommitWithCount': 'Commit All ({count})',
    'repos.batchCommitTitle': 'Stage and commit current branches across all changed repositories',
    'repos.batchCommitEmpty': 'No eligible repositories to commit (clean, conflicted, or detached HEAD repos are skipped)',
    'worktrees.batchCommit': 'Commit All',
    'worktrees.batchCommitWithCount': 'Commit All ({count})',
    'worktrees.batchCommitTitle': 'Stage and commit all changed worktree branches in this repository',
    'worktrees.batchCommitEmpty': 'No eligible worktrees to commit (clean, conflicted, or detached HEAD worktrees are skipped)',
    'modal.batchCommitRepos.title': 'Commit All Repositories ({count})',
    'modal.batchCommitWorktrees.title': 'Commit All Worktrees ({count})',
    'modal.batchCommit.body': 'Stage all changes and commit the following targets (clean/conflicted/detached HEAD are skipped):',
    'modal.batchCommit.messageLabel': 'Unified commit message (optional)',
    'modal.batchCommit.messagePlaceholder': 'Leave blank to auto-generate per target',
    'modal.batchCommit.pushCheckbox': 'Push after commit (auto-publish if no upstream and single remote)',
    'modal.batchCommit.confirm': 'Commit All',
    'modal.batchCommit.filesCount': '{count} change(s)',
    'modal.batchCommit.skipConflict': 'Skipped · conflict',
    'modal.batchCommit.skipDetached': 'Skipped · detached HEAD',
    'modal.batchCommit.skipBare': 'Skipped · bare repo',
    'modal.batchCommit.skipPrunable': 'Skipped · prunable',
    'modal.batchCommit.skipClean': 'Skipped · clean',
    'batchCommit.toastSummary': 'Batch commit done: {committed} committed',
    'batchCommit.toastPushedSuffix': ' · {pushed} pushed',
    'batchCommit.toastPushFailedSuffix': ' · {pushFailed} push failed',
    'batchCommit.toastSkippedSuffix': ' · {skipped} skipped',
    'batchCommit.toastFailedSuffix': ' · {failed} failed',
  }),
});

const interpolateTemplate = (template, params) => {
  if (!params || typeof params !== 'object') return template;
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (fullMatch, tokenName) => {
    const replacement = params[tokenName];
    return replacement === undefined || replacement === null ? fullMatch : String(replacement);
  });
};

/**
 * 根据用户偏好语言与宿主浏览器 `navigator.language` 解析最终生效的界面语言标识。
 * 当 `prefLocale` 为 `'auto'`、空值或未受支持时，按 `navigatorLanguage` 的 `zh` 前缀匹配 `'zh-CN'`，其余回退 `'en'`。
 *
 * @param {string | null | undefined} prefLocale 持久化偏好语言（`'auto' | 'zh-CN' | 'en'`）
 * @param {string | null | undefined} [navigatorLanguage] 浏览器语言标识（未传入时自动安全探测 `globalThis.navigator?.language`）
 * @returns {'zh-CN' | 'en'} 规范化后的语言标识（无副作用）
 */
export const resolveLocale = (prefLocale, navigatorLanguage) => {
  if (typeof prefLocale === 'string') {
    const normalizedPref = prefLocale.trim().toLowerCase();
    if (normalizedPref === 'zh-cn' || normalizedPref.startsWith('zh')) {
      return 'zh-CN';
    }
    if (normalizedPref === 'en' || normalizedPref.startsWith('en-')) {
      return 'en';
    }
  }

  const fallbackNavigatorLang = navigatorLanguage !== undefined
    ? navigatorLanguage
    : (typeof navigator !== 'undefined' ? navigator.language : '');

  if (typeof fallbackNavigatorLang === 'string' && fallbackNavigatorLang.trim().toLowerCase().startsWith('zh')) {
    return 'zh-CN';
  }

  return 'en';
};

/**
 * 创建指定语言的双语翻译函数，支持 `{param}` 占位符插值与缺省英文兜底。
 *
 * @param {string | null | undefined} locale 目标语言标识（支持 `'zh-CN'`、`'en'` 或 `'auto'`）
 * @returns {((key: string, params?: Record<string, unknown>) => string) & { locale: 'zh-CN' | 'en' }} 附带 `.locale` 属性的翻译函数（无副作用）
 */
export const createTranslator = (locale) => {
  const resolvedLocale = resolveLocale(locale);
  const activeDict = MESSAGES[resolvedLocale] ?? MESSAGES.en;
  const fallbackDict = MESSAGES.en;

  const translate = (key, params = {}) => {
    const template = activeDict[key] ?? fallbackDict[key];
    if (typeof template !== 'string') {
      return String(key ?? '');
    }
    return interpolateTemplate(template, params);
  };

  translate.locale = resolvedLocale;
  return translate;
};

/**
 * 根据后端错误对象与目标语言生成用户可读的本地化错误提示文本。
 *
 * @param {{ code?: string, message?: string } | null | undefined} error 后端返回的错误对象
 * @param {string | null | undefined} [locale='en'] 目标语言标识
 * @returns {string} 本地化后的错误说明文案（无副作用）
 */
export const translateApiError = (error, locale = 'en') => {
  const translate = createTranslator(locale);
  const errorCode = typeof error?.code === 'string' ? error.code.trim() : '';
  if (errorCode && Object.prototype.hasOwnProperty.call(MESSAGES.en, `error.${errorCode}`)) {
    return translate(`error.${errorCode}`);
  }
  if (typeof error?.message === 'string' && error.message.trim()) {
    return error.message.trim();
  }
  return translate('error.GIT_ERROR');
};

/**
 * 生成同步状态的悬停提示，规则同 VS Code Git 扩展的 `syncTooltip`：只落后时说拉取、只领先时说推送、分叉时两者都说。
 *
 * @param {{ upstream?: string | null, ahead?: number, behind?: number }} repo 仓库的上游与领先、落后提交数
 * @param {(key: string, params?: Record<string, unknown>) => string} t 翻译函数
 * @returns {string} 本地化的提示文案；没有上游或与上游一致时为「同步更改」（无副作用）
 */
export const formatSyncTitle = ({ upstream, ahead = 0, behind = 0 }, t) => {
  if (!upstream || (!ahead && !behind)) return t('sync.title');
  if (!ahead) return t('sync.pullTitle', { count: behind, upstream });
  if (!behind) return t('sync.pushTitle', { count: ahead, upstream });
  return t('sync.pullPushTitle', { behind, ahead, upstream });
};

/**
 * 将 Unix 秒级时间戳格式化为可读的相对时间字符串（如 `刚刚` / `15 分钟前` / `1 天前` 或 `just now` / `2 hours ago`）。
 *
 * @param {number} timestampSec Unix 秒级时间戳
 * @param {string | null | undefined} [locale='en'] 目标语言标识
 * @param {number} [nowMs=Date.now()] 可选当前基准毫秒时间戳（便于确定性单元测试）
 * @returns {string} 相对时间描述；时间戳无效时返回空字符串（无副作用）
 */
export const formatRelativeTime = (timestampSec, locale = 'en', nowMs = Date.now()) => {
  if (!Number.isFinite(timestampSec) || !Number.isFinite(nowMs)) {
    return '';
  }

  const resolvedLocale = resolveLocale(locale);
  const isZh = resolvedLocale === 'zh-CN';
  const elapsedSec = Math.max(0, Math.floor((nowMs - timestampSec * 1000) / 1000));

  if (elapsedSec < 60) {
    return isZh ? '刚刚' : 'just now';
  }
  if (elapsedSec < 3600) {
    const minutes = Math.floor(elapsedSec / 60);
    return isZh ? `${minutes} 分钟前` : (minutes === 1 ? '1 minute ago' : `${minutes} minutes ago`);
  }
  if (elapsedSec < 86400) {
    const hours = Math.floor(elapsedSec / 3600);
    return isZh ? `${hours} 小时前` : (hours === 1 ? '1 hour ago' : `${hours} hours ago`);
  }
  if (elapsedSec < 30 * 86400) {
    const days = Math.floor(elapsedSec / 86400);
    return isZh ? `${days} 天前` : (days === 1 ? '1 day ago' : `${days} days ago`);
  }
  if (elapsedSec < 365 * 86400) {
    const months = Math.floor(elapsedSec / (30 * 86400));
    return isZh ? `${months} 个月前` : (months === 1 ? '1 month ago' : `${months} months ago`);
  }
  const years = Math.floor(elapsedSec / (365 * 86400));
  return isZh ? `${years} 年前` : (years === 1 ? '1 year ago' : `${years} years ago`);
};

/**
 * 将 Unix 秒级时间戳格式化为本地长日期时间，格式与 VS Code 提交悬浮卡一致
 * （如 `2026年11月20日 11:17`、`November 20, 2026 at 11:17 AM`）。
 *
 * @param {number} timestampSec Unix 秒级时间戳
 * @param {string | null | undefined} [locale='en'] 目标语言标识
 * @returns {string} 本地日期时间字符串；时间戳无效时返回空字符串（无副作用）
 */
export const formatAbsoluteTime = (timestampSec, locale = 'en') => {
  const date = new Date(timestampSec * 1000);
  if (Number.isNaN(date.getTime())) {
    return '';
  }
  return date.toLocaleString(resolveLocale(locale), {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
  });
};
