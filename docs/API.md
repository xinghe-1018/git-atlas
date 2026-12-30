# GitAtlas API 契约

- 服务地址：`http://127.0.0.1:3210`（`PORT` 可覆盖）；开发期 Vite 在 5174 代理 `/api`。
- 所有接口前缀 `/api`，JSON 请求/响应，UTF-8。
- 仓库定位：GET 用 query `?repo=<绝对路径>`；POST 用 body 里的 `repo` 字段（所有输入类型见 `shared/types.ts`）。
- 路径参数是**仓库内相对路径**（posix 分隔符）。
- 错误响应：HTTP 400/404/409/422/500 + `{ "error": string, "detail"?: string, "command"?: string, "code"?: string }`。
- 可能冲突的操作（merge/rebase/cherry-pick/revert/pull/ops continue/rebase-interactive）遇到冲突时返回 **HTTP 200** 且 `OpResult { ok: true, conflicted: true, output }`；真正失败才抛错（HTTP 422，`error` 为 git stderr 首行）。
- 所有 git 调用都通过 `runGit` 记入 journal（`/api/journal`）。
- 禁止 shell 拼接：参数一律数组传入；外部输入不得以 `-` 开头作为 ref（服务端校验，`--` 分隔路径）。

## 系统
- `GET /api/health` → `{ ok: true, name: "git-atlas", version: string, hasWeb: boolean }`
- `GET /api/journal?limit=200&repo=?` → `{ entries: JournalEntry[] }`（最新在前；可按 repo 过滤）
- `DELETE /api/journal` → `{ ok: true }`

## 仓库管理
- `GET /api/repos` → `ReposResponse { recent: RecentRepo[], pinned: PinnedRepo[] }`
- `POST /api/repos/open { path }` → `{ repo: RepoInfo }`（校验是 git 仓库，记入最近列表，同路径去重）
- `POST /api/repos/init { path, bare?, initialBranch? }` → `{ repo: RepoInfo }`（目录不存在则 mkdir -p）
- `POST /api/repos/clone { url, path, branch? }` → `{ repo: RepoInfo }`
- `POST /api/repos/remove-recent { path }` → `{ ok: true }`
- `GET /api/fs/list?path=` → `FsListResult`（目录浏览器；默认用户主目录；不显示隐藏目录；每个子目录带 isRepo）

### 本地仓库目录与发现
- `GET /api/repos/catalog?refresh=0|1` → `RepoCatalogView { entries: CatalogEntry[], scanRoots: string[], scannedAt: string | null, truncated: boolean, errors: ScanError[] }`（最近 + 固定 + 扫描发现的合并视图；条目含 `kind: worktree|bare|other|missing`、`openable`、`pinned`、`lastOpened`、`sources`；`refresh=1` 重读磁盘存在性/元数据，不重新扫描）
- `POST /api/repos/pin { path }` → `PinResult { ok: true, entry: CatalogEntry }`
- `POST /api/repos/unpin { path }` → `UnpinResult { ok: true, entry: CatalogEntry | null }`
- `POST /api/repos/scan { roots?, depth?, mode?: "quick"|"full", waitMs? }` → `ScanState`（默认扫描记录过的根目录；`waitMs` 内同步等待，超时返回 `status: "running"` 的 scanId，后续用 GET 轮询）
- `GET /api/repos/scan/:scanId` → `ScanState { scanId, status: "running"|"done"|"cancelled", roots, repos: ScannedRepo[], visitedDirs, skipped, complete, truncated, stoppedBy?, errors, elapsedMs, scannedAt, added, reused? }`
- `DELETE /api/repos/scan/:scanId` → `ScanState`（取消进行中的扫描；已结束的扫描原样返回）
- `POST /api/repos/scan-roots/remove { root }` → `ScanRootsResult { ok: true, scanRoots: string[] }`（只移除扫描位置，不删除仓库记录）

## 仓库信息
- `GET /api/repo/info?repo=` → `RepoInfo`（branch/detached/headSha/upstream/ahead/behind/operation/bisectActive/remotes/user/stashCount/branchCount/tagCount/lastCommit）

## 工作区 Working Tree
- `GET /api/worktree/status?repo=` → `WorktreeStatus`（解析 `git status --porcelain=v2 -b -z --untracked-files=all`）
- `GET /api/worktree/diff?repo=&path=&staged=0|1` → `DiffResult`（staged=0 工作区 vs index；staged=1 index vs HEAD；未跟踪文件构造全新增 unified diff；binary 时 unified 为空、oldText/newText 为 null）
- `POST /api/worktree/stage { repo, paths[] }` → `OpResult`（`git add -- <paths>`）
- `POST /api/worktree/unstage { repo, paths[] }` → `OpResult`（`git restore --staged -- <paths>`；无 HEAD 时用 `git rm --cached -r -- <paths>`）
- `POST /api/worktree/discard { repo, paths[] }` → `OpResult`（已跟踪：`git restore --staged --worktree --source=HEAD -- <paths>`；未跟踪文件：`git clean -fd -- <paths>`）
- `POST /api/worktree/save { repo, message?, includeUntracked?, push?, remote? }` → `SaveResult { ok: true, created, commit: SaveCommitInfo | null, push?: SavePushResult, status: WorktreeStatus }`
  - 一次请求完成「暂存全部修改（含未跟踪）→ 提交 →（可选）推送」；`message` 为空时生成自动提交说明（`autoMessage: true`）；无改动时 `created: false`。
  - `commit.undo` 给出能否撤销（`available` / `reason: pushed|root|merge|detached|operation|not-last-save`）。
  - `push` 是部分成功语义：提交已产生后推送失败仍返回 HTTP 200，`push.ok: false` 并带 `code: PUSH_REJECTED|PUSH_AUTH_FAILED|PUSH_NETWORK|PUSH_FAILED`、`skipped: NO_REMOTE|NO_BRANCH|DETACHED_HEAD|BEHIND|AMBIGUOUS_REMOTE`、`message`、`detail`。
- `POST /api/worktree/undo-save { repo, sha, allowPushed? }` → `UndoSaveResult { ok: true, undoneSha, head: string | null, subject, status: WorktreeStatus }`（仅撤销最近一次保存且改动保留在工作区；拒绝时为 HTTP 409/422，`code` 为 `HEAD_MOVED`、`UNDO_NOT_SAVE`、`UNDO_ROOT_COMMIT`、`UNDO_MERGE_COMMIT`、`UNDO_PUSHED` 或 `REPO_BUSY`）
- `POST /api/worktree/stage-hunk { repo, path, hunkIndex, staged?: boolean }`：
  - `staged=false`（默认）：从 `git diff -- path` 取第 hunkIndex 个 hunk，构造单 hunk patch，`git apply --cached --whitespace=nowarn` 暂存该 hunk。
  - `staged=true`：从 `git diff --cached -- path` 取第 hunkIndex 个 hunk，反向 `git apply --cached -R` 取消暂存该 hunk。
  - 返回 `OpResult`；hunk 解析失败返回 400。
- `POST /api/worktree/commit { repo, message, amend?, signoff?, allowEmpty?, noVerify? }` → `{ sha, subject, output }`

## 历史 History
- `GET /api/history/log?repo=&limit=100&skip=0&ref=&search=&author=&path=` → `LogResult`
  - 默认 `git log --all --date-order`（图视图用）；给 `ref` 则从该 ref 起；`search` → `--grep -i --fixed-strings`；`author` → `--author`；`path` → `-- <path>`。
  - `%x00` 字段分隔：sha、parents、authorName、authorEmail、authorDate ISO、subject、refs(%D)。
  - refs 解析 `%D`：`HEAD -> main`→ head+branch；`origin/main`→ remote；`tag: v1`→ tag。
- `GET /api/history/commit?repo=&sha=` → `CommitDetail`（`git show --format=... --numstat --name-status --patch` 或分多次；`files` 含每文件增删行数；`diff` 为 unified 文本；合并提交 `git show -m --first-parent` 取第一父 diff 或 `--cc` 均可，保证有内容即可）
- `GET /api/history/file-diff?repo=&sha=&path=` → `{ path, unified, binary }`（`git show <sha> --format= -- <path>`）
- `GET /api/history/blame?repo=&path=&rev=` → `{ lines: BlameLine[] }`（`git blame --line-porcelain [rev] -- path`）
- `GET /api/history/file-history?repo=&path=&limit=50` → `LogResult`（`git log --follow -- path`，可选）

## 分支 Branches
- `GET /api/branches/list?repo=` → `BranchesResult`（`for-each-ref` + 每个分支的 upstream ahead/behind；remote 分支拆出 remote 名）
- `POST /api/branches/create { repo, name, startPoint?, checkout? }` → `OpResult`（checkout=true 用 `git switch -c name [start]`，否则 `git branch name [start]`）
- `POST /api/branches/checkout { repo, name }` → `OpResult`（`git switch <name>`；name 可以是远程分支名如 origin/foo → 自动 `--track` 创建本地分支；也接受 sha → detached）
- `POST /api/branches/delete { repo, name, force?, remote? }` → `OpResult`（本地 `git branch -d/-D`；remote=true 时 `git push <remote> --delete <branch>`，name 为 `origin/foo` 形式）
- `POST /api/branches/rename { repo, oldName, newName, force? }` → `OpResult`（`git branch -m [-M]`）
- `POST /api/branches/merge { repo, branch, noFf?, squash?, message? }` → `OpResult`（`git merge [--no-ff] [--squash] [-m msg] -- branch`；`--no-edit`）
- `POST /api/branches/rebase { repo, onto }` → `OpResult`（`git rebase <onto>`；`GIT_EDITOR=true` 防卡住）
- `POST /api/branches/cherry-pick { repo, sha, noCommit? }` → `OpResult`
- `POST /api/branches/reset { repo, sha, mode }` → `OpResult`（`git reset --soft|--mixed|--hard <sha>`）
- `POST /api/branches/revert { repo, sha, noCommit? }` → `OpResult`（`git revert --no-edit [--no-commit] <sha>`）
- `POST /api/ops/continue { repo }` / `POST /api/ops/abort { repo }` / `POST /api/ops/skip { repo }` → `OpResult`
  - 根据 `gitDir` 状态判断当前操作：rebase-merge / rebase-apply / MERGE_HEAD / CHERRY_PICK_HEAD / REVERT_HEAD。
  - continue: rebase → `git rebase --continue`（GIT_EDITOR=true）；merge → `git commit --no-edit`；cherry-pick/revert → `git <op> --continue`。
  - abort: `git rebase --abort` / `git merge --abort` / `git cherry-pick --abort` / `git revert --abort`。
  - skip: `git rebase --skip` / `git cherry-pick --skip` / `git revert --skip`；merge 不可 skip → 400。
  - 无操作进行中 → 400。

## 远程 Remotes
- `GET /api/remotes/list?repo=` → `{ remotes: RemoteInfo[] }`
- `POST /api/remotes/add { repo, name, url }` / `remove { repo, name }` / `rename { repo, oldName, newName }` / `set-url { repo, name, url, push? }` → `OpResult`
- `POST /api/remotes/fetch { repo, remote?, prune? }` → `OpResult`（默认 `git fetch --all --prune` 或指定 remote；超时 120s；`GIT_TERMINAL_PROMPT=0`）
- `POST /api/remotes/pull { repo, remote?, branch?, mode, autostash? }` → `OpResult`（ff-only → `--ff-only`；merge → `--no-rebase --no-edit`；rebase → `--rebase`；都加 `--autostash` 若要求；不带 remote/branch 时用当前分支的 upstream 配置）
- `POST /api/remotes/push { repo, remote?, branch?, setUpstream?, forceWithLease?, tags?, delete? }` → `OpResult`（`--set-upstream`、`--force-with-lease`、`--tags`、删除远端分支 `--delete <branch>`）

## 标签 Tags
- `GET /api/tags/list?repo=` → `{ tags: TagInfo[] }`（`for-each-ref refs/tags`，带 `%(contents:subject)` 判断 annotated：objecttype=tag）
- `POST /api/tags/create { repo, name, target?, message?, force? }` → `OpResult`（message 有则为 annotated：`git tag -a -m`；否则 lightweight）
- `POST /api/tags/delete { repo, name, remoteName? }` → `OpResult`（本地 `git tag -d`；给了 remoteName 则 `git push <remote> --delete refs/tags/<name>`；两者可同时做：先本地再远端）
- `POST /api/tags/push { repo, remote, name? }` → `OpResult`（有 name → `git push <remote> refs/tags/<name>`；无 → `git push <remote> --tags`）

## 储藏 Stash
- `GET /api/stash/list?repo=` → `{ stashes: StashEntry[] }`
- `POST /api/stash/push { repo, message?, includeUntracked?, stagedOnly? }` → `OpResult`
- `POST /api/stash/apply { repo, index, pop? }` → `OpResult`
- `POST /api/stash/drop { repo, index }` → `OpResult`
- `GET /api/stash/show?repo=&index=` → `{ unified: string, binary: boolean }`

## 冲突 Conflicts
- `GET /api/conflicts/list?repo=` → `{ files: ConflictFile[], operation: OperationState | null }`（status 中 U/AA/DD 等 unmerged 条目）
- `GET /api/conflicts/file?repo=&path=` → `ConflictFileContent`（`git show :1:path` :2: :3:，不存在为 null；含工作区当前文本；二进制则 binary=true 且文本为 null）
- `POST /api/conflicts/resolve { repo, path, strategy, content? }` → `OpResult`
  - ours → `git checkout --ours -- path && git add -- path`；theirs 同理；
  - both → 工作区写 ours+"\n"+theirs（文件不存在则用另一方）+ `git add`；
  - content → 把 content 写入文件（utf8）+ `git add`。
- `POST /api/conflicts/mark-resolved { repo, path }` → `OpResult`（`git add -- path`）

## 高级工具 Advanced
- 交互式变基：
  - `GET /api/advanced/rebase-plan?repo=&base=<sha>` → `{ base, commits: RebasePlanCommit[] }`（`git log --reverse --topo-order --format=... base..HEAD`，base 也可为 `HEAD~N`）
  - `POST /api/advanced/rebase-interactive { repo, base, steps: RebaseStep[] }` → `OpResult`
    - 用 `GIT_SEQUENCE_EDITOR` 临时脚本写入 todo（`pick|reword|squash|fixup|drop <sha> <subject>`；`fixup` 可加 `-C` 无需消息）；`GIT_EDITOR` 临时脚本读取按 sha 预置的 message 映射（reword 用新消息，squash 需合并消息时用第二条的 message 或原消息拼接）写回提交消息文件；然后 `git rebase -i <base>`。临时脚本与映射写 `os.tmpdir()` 下的独立目录，用完清理。冲突返回 `conflicted: true`。
- Worktree：
  - `GET /api/worktrees?repo=` → `{ worktrees: WorktreeInfo[] }`（`git worktree list --porcelain`）
  - `POST /api/worktrees/add { repo, path, branch?, newBranch?, commitish? }` → `OpResult`（`git worktree add`：newBranch → `-b newBranch path [commitish]`；branch → `path branch`；否则 `--detach path [commitish]`）
  - `POST /api/worktrees/remove { repo, path, force? }` → `OpResult`；`POST /api/worktrees/prune { repo }`
- Submodule：
  - `GET /api/submodules?repo=` → `{ submodules: SubmoduleInfo[] }`（`git submodule status --recursive` + `git config -f .gitmodules --get-regexp`）
  - `POST /api/submodules/update { repo, init?, recursive?, path? }` / `sync { repo, recursive? }` / `add { repo, url, path }` → `OpResult`
- Bisect：
  - `GET /api/bisect?repo=` → `BisectState`（active = `BISECT_LOG` 存在于 gitDir；current = `BISECT_START`/HEAD；log 解析 BISECT_LOG；remaining 用 `git rev-list --count HEAD` 与 good/bad 区间估算可选）
  - `POST /api/bisect/start { repo, bad?, good? }` → `OpResult`（`git bisect start [bad] [good...]`）
  - `POST /api/bisect/mark { repo, term }` → `OpResult`（`git bisect good|bad|skip`；若结束则输出含第一个坏提交）
  - `POST /api/bisect/reset { repo }` → `OpResult`（`git bisect reset`）
- 清理未跟踪：
  - `GET /api/advanced/clean-preview?repo=` → `{ files: string[], dirs: string[] }`（`git clean -nd` 解析）
  - `POST /api/advanced/clean { repo, includeIgnored?, paths? }` → `OpResult`（`git clean -fd [-x] [-- paths]`）

## 前端路由/视图
- **极简模式（默认）**：单屏工作台（项目 / 分支 / 同步 / 刷新 / 更多；状态 + 单行保存 + 版本时间线）；`localStorage` 键 `gitatlas.mode`（`simple` | `pro`）。
- **专业模式**：工作台(working) · 历史(history) · 分支(branches) · 远程(remotes) · 标签(tags) · 储藏(stash) · 冲突(conflicts) · 高级(tools) · 命令日志(journal)；侧栏底部可返回极简模式。
- 全局快捷键：`Ctrl+K` / `Cmd+K` 打开快速切换面板（搜索并打开本机项目）。
