# 用户友好功能接口契约

> 工作台、对比、文件编辑、设置、LFS 等新增接口的字段与行为约定，作为开发参考；实际字段以 `shared/types.ts` 与 `server/routes/*.ts` 为准。

## 历史对比与搜索

- `GET /api/history/compare?repo&base=<ref>&head=<ref>&mode=branch|commit`
  - branch（默认）：`merge-base(base, head)..head`，即 head 相对分叉点的变化；commit：`base..head` 直接两点 diff。
  - 返回 `CompareResult`：base/head {ref,sha}、mergeBase、mode、files[{path,oldPath?,status:'added'|'modified'|'deleted'|'renamed'|'copied'|'typechange'|'binary',additions,deletions,binary}]、patch（完整统一 diff）、binary、stats{files,additions,deletions,commits}、commits（head 相对 base 的提交，最多 200 条，CommitSummary 结构）。
- `GET /api/history/compare-file?repo&base&head&path&mode` → `CompareFileResult`（path, oldPath?, status, unified, binary, additions, deletions）。
- `GET /api/history/grep?repo&q&ref?` → `GrepResult`（query, ref|null, matches[{path,line,text}], truncated；最多 200 条；固定字符串搜索 `git grep -n -I -F -e`）。
- `POST /api/worktree/stage-lines {repo,path,hunkIndex,lines,staged?}` → OpResult。lines 为 hunk body 的 0-based 行索引；staged=true 表示从已暂存 diff 反选（取消暂存所选行）。动作 id `stage-lines` 可撤销。
- `POST /api/worktree/restore-file {repo,path,sha,all?}` → OpResult。默认只把工作区文件恢复为 sha 的版本（index 不动）；`all:true` 时同时覆盖暂存区与工作区（界面上的「恢复此文件 / 恢复到此版本」用此模式）。改动前保存 WIP 快照可撤销；动作 id `restore-file`。
- `GET /api/repo/signing?repo` → `SigningInfo` {configured,enabled,format,key}；`POST /api/repo/signing {repo,enabled?,key?,format?}` 写本仓库 git config（commit.gpgsign / tag.gpgsign / user.signingkey / gpg.format）并返回最新 SigningInfo。
- `POST /api/worktree/commit` 新增 `sign?:boolean`：为 true 时使用 `-S`；未配置密钥返回 400 code SIGNING_NOT_CONFIGURED。

## 项目对比

- `GET /api/project-compare?repo=&remote=&branch=&fetch=0|1` → `ProjectCompareResult`：本地与云端同名项目的分支 / 提交 / 工作区文件差异；字段与默认值见 `docs/API.md`。

## 身份、文件、外部打开、LFS、批量状态

- `GET /api/settings/identity?repo` → `IdentityInfo` {repo,global,effective 各{name,email},complete}。
- `POST /api/settings/identity {repo,name,email,global?:boolean}` → IdentityInfo；写本仓库或全局 git config，并让仓库元数据缓存立即失效。
- `GET /api/fs/read?repo&path` → `FileReadResult` {path,content,size,binary,truncated}（相对仓库路径；上限 512KB，超出 truncated=true；二进制 binary=true 且 content 为空）。
- `POST /api/fs/write {repo,path,content,create?:boolean}` → `FileWriteResult` {path,size,created}；路径必须在仓库内（拒绝绝对路径、`..`、.git 内部）；create=true 时文件已存在报 400 FILE_EXISTS。
- `POST /api/repo/open-external {repo,path?,target:'explorer'|'editor'}` → `OpenExternalResult` {ok:true,opened:string}；explorer 选中文件/打开目录；editor 优先 code 再退回 notepad；环境变量 `GIT_ATLAS_EXTERNAL_DRY_RUN=1` 时不真正启动进程（测试用）。
- `GET /api/lfs?repo` → `LfsInfo` {installed,tracked,attributes:string[],pointers:string[]}；`POST /api/lfs/pull {repo}` → OpResult（未安装 LFS 报 400 code LFS_NOT_INSTALLED；未跟踪返回 {ok:true,skipped:true}）。
- `POST /api/repos/statuses {paths:string[],fetch?:boolean}` → `RepoStatusesResult` {checkedAt,statuses:RepoStatusEntry[]}；按传入顺序返回；fetch=true 时受限并发执行静默 fetch，单仓库失败写入 fetched=false/fetchError 不抛整体错误。

## 撤销

- `POST /api/oplog/undo {repo,opId?}` → `UndoLastResult`；`GET /api/oplog?repo&limit`。
- Toast 撤销：`toast.success(message, detail?, { label: '撤销', onClick: () => Promise<void> | void })`，error/info 同签名。
- 错误下一步组件：`<ErrorNextSteps error={err} repo={repo} onDone={() => refresh()} onRetry? onNavigate? />`，自动识别 non-fast-forward / 无身份 / 冲突 / index.lock / 认证 / 钩子。
