# 用户友好功能实施契约（2026-12）

> 本文件是前后端并行实施时的接口契约，实现完成后保留作为开发参考。

## 后端新增端点

### 历史对比 / 搜索（server/routes/ops.ts，后台 ops agent 负责）
- `GET /api/history/compare?repo&base=<ref>&head=<ref>&mode=branch|commit`
  - branch（默认）：`merge-base(base, head)..head`，即 head 相对分叉点的变化；commit：`base..head` 直接两点 diff。
  - 返回 `CompareResult`（见 web/src/api.ts）：base/head {ref,sha}、mergeBase、mode、files[{path,oldPath?,status:'added'|'modified'|'deleted'|'renamed'|'copied'|'typechange'|'binary',additions,deletions,binary}]、patch（完整统一 diff）、binary、stats{files,additions,deletions,commits}、commits（head 相对 base 的提交，最多 200 条，CommitSummary 结构）。
- `GET /api/history/compare-file?repo&base&head&path&mode` → `CompareFileResult`（path, oldPath?, status, unified, binary, additions, deletions）。
- `GET /api/history/grep?repo&q&ref?` → `GrepResult`（query, ref|null, matches[{path,line,text}], truncated；最多 200 条；固定字符串搜索 `git grep -n -I -F -e`）。
- `POST /api/worktree/stage-lines {repo,path,hunkIndex,lines,staged?}` → OpResult。lines 为 hunk body 的 0-based 行索引；staged=true 表示从已暂存 diff 反选（取消暂存所选行）。动作 id `stage-lines` 可撤销。
- `POST /api/worktree/restore-file {repo,path,sha,all?}` → OpResult。默认只把工作区文件恢复为 sha 的版本（index 不动）；`all:true` 时同时覆盖暂存区与工作区（界面上的「恢复此文件 / 恢复到此版本」用此模式）。改动前保存 WIP 快照可撤销；动作 id `restore-file`。
- `GET /api/repo/signing?repo` → `SigningInfo` {configured,enabled,format,key}；`POST /api/repo/signing {repo,enabled?,key?,format?}` 写本仓库 git config（commit.gpgsign/user.signingkey/gpg.format）并返回最新 SigningInfo。
- `POST /api/worktree/commit` 新增 `sign?:boolean`：为 true 时使用 `-S`；未配置密钥返回 400 code SIGNING_NOT_CONFIGURED。

### 身份 / 文件 / 外部打开 / LFS / 批量状态（routes/core.ts、routes/repos.ts，后台 core agent 负责）
- `GET /api/settings/identity?repo` → `IdentityInfo` {repo,global,effective 各{name,email},complete}。
- `POST /api/settings/identity {repo,name,email,global?:boolean}` → IdentityInfo；写本仓库或全局 git config，并让仓库元数据缓存立即失效（repoInfo 下次返回新值）。
- `GET /api/fs/read?repo&path` → `FileReadResult` {path,content,size,binary,truncated}（相对仓库路径；上限 512KB，超出 truncated=true；二进制 binary=true 且 content 为空）。
- `POST /api/fs/write {repo,path,content,create?:boolean}` → `FileWriteResult` {path,size,created}；路径必须在仓库内（拒绝绝对路径、`..`、.git 内部）；create=true 时文件已存在报 400 FILE_EXISTS。
- `POST /api/repo/open-external {repo,path?,target:'explorer'|'editor'}` → `OpenExternalResult` {ok:true,opened:string}；explorer 选中文件/打开目录；editor 优先 code 再退回 notepad；环境变量 `GIT_ATLAS_EXTERNAL_DRY_RUN=1` 时不真正启动进程（测试用）。
- `GET /api/lfs?repo` → `LfsInfo` {installed,tracked,attributes:string[],pointers:string[]}；`POST /api/lfs/pull {repo}` → OpResult（未安装 LFS 报 400 code LFS_NOT_INSTALLED；未跟踪返回 {ok:true,skipped:true}）。
- `POST /api/repos/statuses {paths:string[],fetch?:boolean}` → `RepoStatusesResult` {checkedAt,statuses:RepoStatusEntry[]}；按传入顺序返回；fetch=true 时并行（≤4）执行静默 fetch，单仓库失败写入 fetched=false/fetchError 不抛整体错误。

### 撤销（后端已有，前端补 api 方法）
- `POST /api/oplog/undo {repo,opId?}` → `UndoLastResult`；`GET /api/oplog?repo&limit`。
- Toast 撤销 API（FE-1 实现）：`toast.success(message, detail?, { label: '撤销', onClick: () => Promise<void> | void })`，error/info 同签名。
- 错误下一步组件（FE-1 创建 `web/src/components/ErrorNextSteps.tsx`）：`<ErrorNextSteps error={err} repo={repo} onDone={() => refresh()} onRetry? onNavigate? />`，自动识别 non-fast-forward / 无身份 / 冲突 / index.lock / 认证 / 钩子；其他视图可直接导入。

## 前端文件归属（避免并行冲突）
- FE-1（shell）：App.tsx、Toast.tsx、Welcome.tsx、RepoCatalogPanel.tsx、QuickSwitcher.tsx、catalog.css、quick-switcher.css、styles.css、新增 SettingsModal.tsx、ShortcutsModal.tsx、ErrorNextSteps.tsx、lib/errorGuide.ts。
- FE-2（history/compare/diff）：HistoryView.tsx、DiffView.tsx、views.css、新增 CompareView/ComparePanel.tsx、compare.css、FileHistory.tsx、lib/wordDiff.ts、ImageDiff.tsx。
- FE-3（working/simple）：WorkingView.tsx、views/simple/*、simple.css、main.tsx、workbench.css（新）、FileEditorModal.tsx。
- FE-4（branches/remotes/stash）：BranchesView.tsx、RemotesView.tsx、StashView.tsx、TagsView.tsx、新增 sync.css。
- 公共：web/src/api.ts、web/src/lib/settings.ts、docs/FEATURE-CONTRACT.md 由 lead 维护，agent 不要改（缺方法请告知 lead）。
