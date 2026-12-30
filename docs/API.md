# GitAtlas API 契约

- 服务地址：`http://127.0.0.1:3210`（`PORT` 可覆盖）；开发期 Vite 在 5174 代理 `/api`。
- 所有接口前缀 `/api`，JSON 请求/响应，UTF-8。
- 仓库定位：GET 用 query `?repo=<绝对路径>`；POST 用 body 里的 `repo` 字段（所有输入类型见 `shared/types.ts`）。
- 路径参数是**仓库内相对路径**（posix 分隔符）。
- 错误响应：HTTP 400/404/409/422/500 + `{ "error": string, "detail"?: string, "command"?: string, "code"?: string }`。
- 可能冲突的操作（merge/rebase/cherry-pick/revert/pull/ops continue/rebase-interactive）遇到冲突时返回 **HTTP 200** 且 `OpResult { ok: true, conflicted: true, output }`；真正失败才抛错（HTTP 422，`error` 为 git stderr 首行）。
- 所有 git 调用都通过 `runGit` 记入 journal（`/api/journal`）。
- 禁止 shell 拼接：参数一律数组传入；外部输入不得以 `-` 开头作为 ref（服务端校验，`--` 分隔路径）。
- 写操作（worktree 变更、ops、save 等 POST 路由）在同一仓库内通过仓库级写锁串行执行；并发写返回 409 `REPO_BUSY`。
- 文件路径参数拒绝绝对路径、`..` 逃逸、`.git` 元数据路径、NUL / 换行与以 `-` 开头的相对路径，并解析符号链接 / junction 确认落在仓库内。
- 跨站防护：非 loopback `Host` 的请求被拒绝；带跨站 `Origin` / `Sec-Fetch-Site` 的写请求返回 403；要求 `Content-Type: application/json`（写接口拒绝 `text/plain` 等简单请求）。

## 系统
- `GET /api/health` → `{ ok: true, name: "git-atlas", version: string, hasWeb: boolean }`
- `GET /api/journal?limit=200&repo=?` → `{ entries: JournalEntry[] }`（最新在前；可按 repo 过滤）
- `DELETE /api/journal` → `{ ok: true }`
- `GET /api/events?repo=` → SSE 流（`text/event-stream`）：`event: change` 带 `{ at, version, partitions, watcherEvents }`，工作区或 `.git` 状态变化时推送（约 180ms 防抖、250ms 最小间隔）；`version` 为 RepoActor 当前分区版本，可回传 `expectedVersion`；`initial: connected` 与 20 秒一次的 `: ping` 保活。前端用它替代纯轮询，同时保留 12 秒轮询作为回退。
- `GET /api/repo/partitions?repo=` → `{ repo, version, partitions: { status, refs, ops, logHead, meta }, updatedAt, watcherEvents }`（只读；供诊断与前置版本校验）。
- 读取加速开关（默认安全）：`GIT_ATLAS_CATFILE=1` 启用常驻 `git cat-file --batch` 进程池（`readObject` 接口；默认关闭走一次性调用）；仓库存在 commit-graph 时 log 自动只读启用（不写 config / 不修改 graph）；`GIT_ATLAS_SCAN_INCREMENTAL=0` 关闭全盘扫描增量指纹缓存。
- `GET /api/cache/stats` → `{ entries, bytes, maxBytes, hits, misses, evictions, hitRate }`（只读缓存状态；`no-store`；`GIT_ATLAS_CACHE_BYTES` 可覆盖默认 64MB）。
- 只读查询（log、提交详情、diff、blame、file history）使用带仓库状态签名的内存缓存，同一 key 的并发请求 single-flight，失败不缓存；提交详情 / 文件 diff 按不可变 SHA 缓存，不随工作区变化失效。
- 写入动作统一经 `POST /api/actions/:id` → `server/git/actions.ts` 的 `runAction`：仓库写锁、`expectedHead`/`expectedBranch`/`expectedVersion` 前置校验（不匹配 409 `STALE_STATE`）、`clientRequestId` 幂等回放（同 id 同参返回首次结果，同 id 不同参 409）、操作前后状态捕获（head/branch/indexTree/refs/stash）与 oplog。旧 POST 写路由委托同一实现。

## 仓库管理
- `GET /api/repos` → `ReposResponse { recent: RecentRepo[], pinned: PinnedRepo[] }`
- `POST /api/repos/open { path }` → `{ repo: RepoInfo }`（校验是 git 仓库，记入最近列表，同路径去重）
- `POST /api/repos/init { path, bare?, initialBranch? }` → `{ repo: RepoInfo }`（目录不存在则 mkdir -p）
- `POST /api/repos/clone { url, path, branch? }` → `{ repo: RepoInfo }`
- `POST /api/repos/remove-recent { path }` → `{ ok: true }`
- `GET /api/fs/list?path=` → `FsListResult`（目录浏览器；默认用户主目录；不显示隐藏目录；每个子目录带 isRepo）

### 本地仓库目录与发现
- `GET /api/repos/catalog?refresh=0|1` → `RepoCatalogView { entries: CatalogEntry[], scanRoots: string[], scannedAt: string | null, scanScope?: "roots"|"all"|null, truncated: boolean, errors: ScanError[] }`（最近 + 固定 + 扫描发现的合并视图；条目含 `kind: worktree|bare|other|missing`、`openable`、`pinned`、`lastOpened`、`sources`；`refresh=1` 重读磁盘存在性/元数据，不重新扫描）
- `POST /api/repos/pin { path }` → `PinResult { ok: true, entry: CatalogEntry }`
- `POST /api/repos/unpin { path }` → `UnpinResult { ok: true, entry: CatalogEntry | null }`
- `POST /api/repos/scan { roots?, depth?, mode?: "quick"|"full", scope?: "roots"|"all", waitMs? }` → `ScanState`（默认 `scope: "roots"` 扫描记录过的根目录；`scope: "all"` 扫描本机所有磁盘根，固定 `mode: "full"`、预算 300000 目录 / 120s / 5000 仓库、深度上限 8，且不能同时指定 `roots`；`waitMs` 内同步等待，超时返回 `status: "running"` 的 scanId，后续用 GET 轮询。`scope: "all"` 成功完成后整体替换 discovered，普通 roots 扫描只替换该根下的 discovered）
- `GET /api/repos/scan/:scanId` → `ScanState { scanId, status: "running"|"done"|"cancelled", scope?, roots, repos: ScannedRepo[], visitedDirs, skipped, complete, truncated, stoppedBy?, errors, elapsedMs, scannedAt, added, reused? }`（扫描进行中 `repos` 会随轮询增长，前端据此逐行显示新发现的仓库）
- `DELETE /api/repos/scan/:scanId` → `ScanState`（取消进行中的扫描；已结束的扫描原样返回）
- `POST /api/repos/scan-roots/remove { root }` → `ScanRootsResult { ok: true, scanRoots: string[] }`（只移除扫描位置，不删除仓库记录）

### GitHub 登录与导入
- `GET /api/github/status` → `GithubStatus { authenticated: boolean, user: GithubUser | null }`（`GithubUser { login, name, avatarUrl, htmlUrl }`；任何响应都不含令牌）
- `POST /api/github/login { token }` → `GithubStatus`（先向 `https://api.github.com/user` 校验令牌；成功写入状态目录 `credentials.json`。令牌为空或格式错误 400 `BAD_REQUEST`，GitHub 返回 401 → 401 `GITHUB_AUTH`，网络失败 502 `GITHUB_UNREACHABLE`）
- `POST /api/github/logout` → `GithubStatus`（删除本机保存的令牌；之后网络操作不再注入 GitHub 认证）
- `GET /api/github/repos?query=&page=` → `GithubReposResult { repos: GithubRepo[], page, hasMore, total? }`（未登录 401 `GITHUB_LOGIN_REQUIRED`；无 `query` 列 `/user/repos`（按更新时间倒序，每页 100）；有 `query` 走 `/search/repositories` 并限定 `user:<login>`，每页 50）
- `POST /api/github/import { fullName, path?, branch? }` → `{ repo: RepoInfo, status: WorktreeStatus }`（`fullName` 必须为 `owner/repo`；默认克隆到 `~/GitAtlas/<repo>`，重名自动加 `-2` 等序号；`path` 已存在且非空 → 400；克隆失败清理本次新建的空目录，返回 422 `GITHUB_IMPORT_FAILED`，错误中不含令牌；成功后记入最近并返回打开结果）
- `GET /api/github/insights?repo=&fresh=1` → `RepoInsights`（需要 `repo`；本地 Git 统计：提交数、分支、标签、贡献者、文件数与总字节、近期提交、近 52 周提交与增删（`deletions` 统一为非负行数）、按扩展名的语言构成；若 `origin` 等远端指向 GitHub，再并行抓取 `/repos/{full}`、languages、contributors、stats/commit_activity、stats/code_frequency、releases、issues/pulls 计数，合并为 `github` 字段。识别 npm 包时先看仓库 `HEAD` 的 `package.json`（`name` 合法且未设置 `private: true` 即采用）；若没有可用的 `package.json`，再取 `HEAD` 的 `manifest.json` 的 `id`（例如 Obsidian 插件）、目录名与远端仓库名作为候选，并请求 npm registry 的 `/{name}/latest` 校验其 `repository` 字段与本机任一 Git 远端指向同一仓库后才采用（避免同名包误关联）；随后请求 npm 下载量接口（`https://api.npmjs.org/downloads/range/last-month/{name}`，`GIT_ATLAS_NPM_API` 可覆盖；registry 可用 `GIT_ATLAS_NPM_REGISTRY` 覆盖）并返回 `npm` 字段（包名、版本、npm 链接、最近一日 / 7 天 / 30 天下载量与 30 天每日序列）；包在 npm registry 已存在但 downloads 接口暂未生成统计（404 或空序列）时仍返回包信息、下载量为空且 `npmError: null`；没有可识别的包或 registry 确认未发布时 `npm: null`；已识别到包但接口失败时保留包信息、下载量为空并设置 `npmError` 与 warning。`githubError` 表示整体失败原因，`warnings` 列出部分失败的数据源；没有 GitHub 远端或未登录时不报错、只返回本地数据。GitHub 统计接口首次 202 空体会退避重试最多 3 次。服务端缓存 60 秒（`GIT_ATLAS_INSIGHTS_TTL_MS` 可调），同一仓库并发请求 single-flight；`fresh=1|true` 绕过缓存；刷新失败时若已有缓存则返回上次数据并标记 `cached: true, stale: true` 及 warning。响应带 ETag（`Cache-Control: private, no-cache`），支持 `If-None-Match` 返回 304）
- `GET /api/project-compare?repo=&remote=&branch=&fetch=0|1` → `ProjectCompareResult`（本地与云端同名项目对比；需要 `repo`。远端默认取上游所属远端，其次 `origin`，否则第一个远端；`remote` 可显式指定。`branch` 默认依次取远端 HEAD、上游分支、本地分支、`main`/`master`、第一个分支。`fetch` 默认 `1`：先执行一次 fetch 再比较，失败不抛错而是返回 `fetched: false` 与 `fetchError`；`fetch=0` 跳过。返回 `local` / `cloud`（ref、sha、branch、commit）、`remotes`、`branches`、`ahead` / `behind`（最多 200 条提交）、`files`（云端 → 本地的文件差异）、`patch`、`stats`（files / additions / deletions / ahead / behind）、`fetched`、`fetchError`、`checkedAt`。没有远端时返回 400 `NO_REMOTE`；本地为空返回 422 `LOCAL_EMPTY`；云端没有可对比分支返回 422 `REMOTE_BRANCH_NOT_FOUND`。）
- 认证注入：登录后所有网络类 Git 操作（clone / fetch / pull / push / 标签 / 子模块）通过 `GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_0` / `GIT_CONFIG_VALUE_0` 注入 `http.https://github.com/.extraheader`，只对 `https://github.com/` 生效，不写入仓库 `.git/config`、远程 URL 或操作日志；`GIT_TERMINAL_PROMPT=0` 禁止交互提示。
- 代理：网络类 git 子进程优先继承已有的 `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY`（含小写，此时不覆盖）；否则在 Windows 上读取当前用户的系统代理（`HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings` 的 `ProxyEnable` / `ProxyServer` / `ProxyOverride`，缓存 30 秒），规范化为 `http://host:port` 注入 `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY` 与 `NO_PROXY`。非 Windows 或未启用系统代理时不注入。
- **仅用于本地联调**（测试通过后门，不是面向用户的配置）：`GIT_ATLAS_GITHUB_API` 覆盖 API 基地址（默认 `https://api.github.com`），`GIT_ATLAS_GITHUB_CLONE_BASE` 覆盖克隆 URL 前缀（默认 `https://github.com`，克隆地址为 `<base>/<owner>/<repo>.git`），`GIT_ATLAS_NPM_API` / `GIT_ATLAS_NPM_REGISTRY` 分别覆盖 npm 下载量接口（默认 `https://api.npmjs.org`）与 npm registry（默认 `https://registry.npmjs.org`）基地址。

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
- `POST /api/worktree/restore-file { repo, path, sha, all? }` → `OpResult`（`git restore --source=<sha> --worktree -- <path>`；`all:true` 追加 `--staged` 同时覆盖暂存区；改动前保存 WIP 快照，可撤销）
- `POST /api/worktree/stage-lines { repo, path, hunkIndex, lines[], staged? }` → `OpResult`（按 diff 原始行号暂存/取消暂存所选行；`staged=true` 时反向应用）

## 历史 History
- `GET /api/history/log?repo=&limit=100&skip=0&before=&ref=&search=&author=&path=&follow=` → `LogResult`（`nextCursor` 为下一页游标；`hasMore=false` 时为 `null`）
  - 游标分页：把上一页的 `nextCursor` 作为 `before` 传入即可继续，不依赖 `skip`（`before` 忽略 `ref`/`follow`）；`ref` 非空时从该 ref 起。
  - 不带 `ref` 且非 `follow` 的过滤查询（`search`/`author`/`path`）走全量 log 索引（`server/git/log-index.ts`，按仓库状态签名缓存；`search` 同时匹配标题与正文、`path` 匹配变更文件路径或目录前缀），命中后 0 次 git spawn；已热索引的普通无 ref 分页也走索引。其余情况用 `git log --all --date-order` 并可由 `--grep -i --fixed-strings` / `--author` / `-- <path>` 过滤。
  - `%x00` 字段分隔：sha、parents、authorName、authorEmail、authorDate ISO、subject、refs(%D)。
  - refs 解析 `%D`：`HEAD -> main`→ head+branch；`origin/main`→ remote；`tag: v1`→ tag。
- `GET /api/history/commit?repo=&sha=` → `CommitDetail`（`git show --format=... --numstat --name-status --patch` 或分多次；`files` 含每文件增删行数；`diff` 为 unified 文本；合并提交 `git show -m --first-parent` 取第一父 diff 或 `--cc` 均可，保证有内容即可）
- `GET /api/history/file-diff?repo=&sha=&path=` → `{ path, unified, binary }`（`git show <sha> --format= -- <path>`）
- `GET /api/history/blame?repo=&path=&rev=&offset=&limit=` → `{ lines: BlameLine[], hasMore? }`（`git blame --line-porcelain [rev] -- path`）；带 `offset` 或 `limit` 时服务端用 `-L offset+1,+limit+1` 只计算并返回该窗口（limit 上限 2000，多取 1 行判断 `hasMore`），不带则保持旧行为返回全部行。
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

## 动作注册表与操作记录
- `GET /api/actions?repo=` → `{ actions: ActionDef[] }`（共享定义在 `shared/actions.ts`，含 47+ 个动作与 `undo-last`；每个动作有 id/area/title/risk/undoable/params）。
- `POST /api/actions/:id { repo, clientRequestId?, expectedHead?, expectedBranch?, expectedVersion?, ...参数 }` → 动作结果（save 仍返回 `SaveResult`；冲突/不可撤销等返回对应 409/422 错误码）。`undo-last` 在进入外层锁前单独执行 `undoLast`。
- `GET /api/oplog?repo=&limit=100` → `{ entries: OplogEntry[], lastUndoableId }`（`no-store`；每项含 before/after 状态、`undoable`、`inverse`、`undone`；参数与输出已脱敏）。
- `POST /api/oplog/undo { repo, opId? }` → `{ ok, undone, entry, status }`（省略 `opId` 撤销最近一条可撤销记录；`undo-last` 动作等价）。
- `DELETE /api/oplog?repo=` → `{ ok, removed }`（清空该仓库操作记录）。
- 撤销矩阵（15+）：stage/unstage/stage-hunk（恢复 index 树）、discard/clean（工作区救援快照 WIP）、save/undo-save/commit、branch-create/checkout/delete/rename、tag-create/delete、merge/cherry-pick/revert/rebase/rebase-interactive/pull（冲突时 abort，否则回滚到操作前状态）、branch-reset、stash-push/drop、worktree-add、bisect-start。`undoable:false` 的动作（fetch/push/远端/子模块/冲突解决等）明确返回 `NOT_UNDOABLE`。

## 前端路由/视图
- **极简模式（默认）**：单屏工作台（项目 / 分支 / 同步 / 刷新 / 更多；状态 + 单行保存 + 版本时间线）；`localStorage` 键 `gitatlas.mode`（`simple` | `pro`）。
- **专业模式**：工作台(working) · 历史(history) · 分支(branches) · 远程(remotes) · 标签(tags) · 储藏(stash) · 冲突(conflicts) · 高级(tools) · 命令日志(journal)；侧栏底部可返回极简模式。
- **URL hash 路由**：`#/simple?repo=<路径>`、`#/pro?repo=<路径>&view=<view>&ref=<ref>&path=<文件>`；启动时从 hash 恢复，切换项目/视图时用 `pushState`/`replaceState` 同步，支持前进后退；hash 无效或仓库不可用时回退到欢迎页并 `replaceState`。localStorage 的 `gitatlas.mode` / `gitatlas.repo` 仍保留。
- 全局快捷键 `Ctrl+K` / `Cmd+K` 打开命令面板：搜索并打开项目、跳转专业视图（极简模式仅工作台/项目数据）、执行动作注册表中的动作。极简模式只显示低风险子集（save / remote-fetch / remote-pull / remote-push / undo-save / undo-last / branch-create / stash-push）；带必填参数的动作在面板中禁用并显示需要的参数。
- 历史视图：提交列表读取走 `QueryClient`（SWR + Abort + 请求序号 + 去重 + 前缀失效），blame 使用固定行高虚拟列表；大 diff 仍为渐进渲染。
