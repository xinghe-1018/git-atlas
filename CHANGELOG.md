# Changelog

所有值得记录的变更都会写在这里。格式参考 Keep a Changelog，版本号遵循 SemVer。

## [Unreleased]

## [1.0.2] - 2026-12-31

### Fixed
- 项目数据 npm 识别加固：无根 `package.json` 的仓库并行探测最多 4 个候选包名（单个 5 秒超时），npm 查询与 GitHub 数据并行，避免慢 registry 拖慢整个页面；包未发布且 registry 失败时静默不展示 npm 卡片，不再误报接口错误；GitLab 多级子组保留完整路径避免同名仓库碰撞，SSH 别名不再把 `github.com.evil.com` 误认成 `github.com`。
- `/api/health` 的版本号改为读取 `package.json`，与 CLI `--version` 及 npm 包版本保持一致（此前硬编码 1.0.0）。

## [1.0.1] - 2026-12-31

### Fixed
- 项目数据 npm 下载量：没有根 `package.json` 的仓库（如 Obsidian 插件读取 `manifest.json` 的 `id`）也会识别 npm 包，并用 npm registry 的 `repository` 字段与本地 git 远端核对归属；刚发布、下载统计尚未生成的包保留卡片并显示“npm 尚未生成下载统计。”。

## [1.0.0] - 2026-12-30

### Added
- npm 包与命令行入口：`npx @xinghe-1018/git-atlas`（或全局安装后运行 `git-atlas`）即可启动本地工作台并自动打开浏览器；支持 `--port` / `--no-open` / `--help` / `--version`，包内包含构建后的前端与后端源码，依赖系统 `git`。
- 动作注册表与统一写内核：`shared/actions.ts` 定义 47+ 动作元数据（id / 区域 / 风险 / 是否可撤销 / 参数），`POST /api/actions/:id` 经 `runAction` 统一加锁执行，旧 POST 写路由委托同一实现；支持 `expectedHead` / `expectedBranch` / `expectedVersion` 前置校验（不匹配 409 `STALE_STATE`）与 `clientRequestId` 幂等回放；`GET /api/actions` 供命令面板使用。
- 操作记录与撤销：`GET /api/oplog`、`POST /api/oplog/undo`、`DELETE /api/oplog` 与 `undo-last` 动作；JSONL 持久化、参数/输出脱敏；破坏性动作执行前保存 WIP 救援快照；15+ 动作撤销矩阵（暂存/丢弃/清理/保存/提交/分支新建切换改名删除/标签/合并/拣选/还原/变基/拉取/重置/储藏/工作树/二分）；已推送保存等明确 `NOT_UNDOABLE`。新增 `tests/actions.test.ts`。
- 游标分页提交历史：`GET /api/history/log` 支持 `before=<sha>` 并返回 `nextCursor`（无重漏翻页）；全量 log 索引（按仓库状态签名缓存）让无 ref 的 search / author / path 查询 0 次 git spawn，并同时检索提交正文；`--follow` 文件历史保留。
- 前端 QueryClient（`web/src/lib/query.ts` + `useQuery`）：SWR、AbortController、请求序号防乱序、并发去重、前缀/单键失效、150 条 / 3MB LRU；已接入历史视图（log / 详情 / 文件 diff / blame）与项目数据视图；`tests/query.test.ts`。
- URL hash 路由（`#/simple?repo=…`、`#/pro?repo=…&view=…&ref=…&path=…`）支持刷新恢复、前进后退与非法地址回退；localStorage 模式/仓库偏好保留。ErrorBoundary 包裹专业视图与极简容器，新增跳转到主内容链接与图标按钮 aria-label。
- 命令面板升级：除项目切换外新增视图跳转与动作执行分区；极简模式只暴露低风险子集（save / remote-fetch / remote-pull / remote-push / undo-save / undo-last / branch-create / stash-push），带必填参数的动作显示禁用原因。
- 历史视图 blame 改为固定行高虚拟列表（只渲染可见行与缓冲行，支持横向滚动）；修复日期列宽度不足导致换行重叠。
- RepoActor 分区版本（status / refs / ops / logHead / meta）与 `GET /api/repo/partitions`；SSE change 事件带 `version` 与分区。
- Phase 3：持久 `git cat-file --batch` 进程池（`GIT_ATLAS_CATFILE=1` 启用，默认一次性调用；超时/崩溃重启、字节上限、退出清理；`readObject` 接口与测试）；只读 commit-graph 检测并在 log 中进程内强制启用；全盘扫描目录指纹增量缓存（默认开启，`GIT_ATLAS_SCAN_INCREMENTAL=0` 关闭，损坏/版本不符/失败自动回退全扫）。
- 性能与稳定性改造：只读查询缓存（仓库状态签名 key、不可变提交详情按 SHA 缓存、single-flight、失败不缓存、64MB 字节预算 LRU，`GIT_ATLAS_CACHE_BYTES` 可调）与 `GET /api/cache/stats`。
- 大 diff / 大 blame 渐进披露：DiffView 默认只渲染前 240 行（每次再显示 480 行或全部），暂存块按钮仍在块头；`GET /api/history/blame` 新增 `offset` / `limit` 窗口参数（服务端 `git blame -L` 只输出有界窗口并返回 `hasMore`），历史视图追溯默认取前 300 行、可继续加载 500 行或全部。
- 新增 `tsconfig.server.json` 与 `npm run typecheck` / `npm run verify`（Web+Server 类型检查、构建、全量测试）。
- 实时刷新：`GET /api/events` SSE 监听工作区与 `.git` 变化（180ms 防抖、250ms 最小间隔、20s ping），前端即时刷新；SSE 在线时不再周期轮询（空闲 0 次 git 快照），连接断开/未连上时回退 12 秒轮询，切走或关闭自动清理。
- 写操作安全边界：仓库级写锁串行化并发写（冲突返回 409 `REPO_BUSY`）；工作区路径守卫拒绝绝对路径 / `..` / `.git` / NUL / 换行 / `-` 开头，并解析符号链接与 junction 确认真实路径在仓库内；服务端校验 loopback `Host`、跨站 `Origin` / `Sec-Fetch-Site` 与 JSON `Content-Type`，CSP 收紧。
- GitHub 认证改用 `GIT_ASKPASS` 辅助脚本注入，令牌不再出现在子进程环境变量；项目数据接口支持 ETag / 304、single-flight、60 秒缓存与刷新失败回退 stale 数据；GitHub 并发受限。
- 仓库目录 1000 仓库合并与视图改为线性复杂度并缓存已知集合（冷 7.0s → 44ms，热 4.5ms）；项目数据聚合合并 git 根提交 / 作者日期查询、GitHub 请求 10 → 9。
- 前端修复：冲突编辑草稿按仓库持久化并在刷新 / 切换文件后保留、变基计划与 reword 消息持久化、历史选择跨轮询保留、极简保存撤销按钮在 HEAD 变化后清理、工作台写操作串行；专业视图与分析页改懒加载分包。
- 全盘仓库扫描：`POST /api/repos/scan` 支持 `scope: "all"`（扫描本机所有磁盘根，预算 300000 目录 / 120s / 5000 仓库、深度 8）；扫描中仓库目录实时逐行显示新发现的项目，切走页面或打开仓库不取消扫描；成功后整体替换 discovered，并把上次扫描范围记入 `RepoCatalogView.scanScope`。
- GitHub 登录与导入：欢迎页新增「从 GitHub 导入」，用个人访问令牌登录后列出 / 搜索账号可见仓库，点一行克隆到 `~/GitAtlas/<repo>` 并直接打开；登录后 clone / fetch / pull / push 等自动注入仅对 `https://github.com/` 生效的认证；令牌只保存在状态目录 `credentials.json`，可一键退出登录。
- GitHub 相关 API：`GET /api/github/status`、`POST /api/github/login`、`POST /api/github/logout`、`GET /api/github/repos`、`POST /api/github/import`；新增 `tests/github.test.ts` 用本地 mock API 与裸仓库覆盖登录、列表、搜索、导入、失败清理与令牌隔离。
- 项目数据仪表盘：GitHub 导入完成后自动打开，也可从极简顶栏脉冲图标、「更多 → 项目数据」或专业模式侧栏「项目数据」进入；展示 Stars / Forks / Watchers / Issue / PR、本机提交 / 贡献者 / 分支 / 标签 / 文件 / 大小等 KPI、近 52 周提交与代码增删折线图（可切换）、语言构成环形图、贡献者条形图、Issue 与 PR 开闭圆环、发布版本、分支与标签、最近提交；桌面压缩到一屏到一屏半，窄屏单列；GitHub 与本机数据合并，部分接口失败或无远端时降级。新 API：`GET /api/github/insights`。
- 新增 `server/git/proxy.ts`（代理解析）与 `tests/proxy.test.ts`、`tests/insights.test.ts`。
- 可重复性能基准：`scripts/bench/fixtures.mjs`（bench-big 1250 提交 / 80 文件 / 10k 行 diff；bench-ui 大 diff + 5k 行 blame）、`run-api.mjs`（延迟 / 载荷 / git 进程数两遍法）、`run-ui.mjs`（无头 Edge CDP：启动、diff、blame、刷新、DOM、longtask、进程数）。
- npm 脚本 `bench:fixtures` / `bench:api` / `bench:ui` / `bench`。
- 项目对比：本地项目与云端同名项目的分支 / 提交 / 工作区文件差异（结论卡、双栏对照、文件差异列表）；极简模式顶栏图标与「更多 → 项目对比」、专业模式侧栏「项目对比」均可进入；未连接远端时提供「连接远端」，本地与云端一致时显示一致状态；新 API `GET /api/project-compare`，新增 `tests/project-compare.test.ts`。
- 许可协议改为 MITNC-1.1（MIT + No Capture License，source-available，非 OSI 开源），`package.json` 标记 `SEE LICENSE IN LICENSE`，README 增加许可徽标与归属说明。
- 极简模式（默认）：紧凑的单屏工作台——顶栏只有项目 / 分支 / 同步 / 刷新 / 更多，主区是当前状态、单行保存与版本时间线；历史记录内联展开文件与逐文件 diff，无需切换页面。
- 极简模式覆盖常用流程：打开 / 新建 / 从网上下载项目、连接远端并上传、拉取、冲突三选一解决、继续 / 取消操作、加载更早版本；更多菜单可进入分支、标签、暂存箱、逐文件改动、冲突处理、高级工具、操作记录与专业模式，专业模式侧栏可一键「返回极简模式」，模式选择写入 localStorage。
- 本机仓库目录与发现：把最近打开、固定与自动扫描发现的项目合并成一个列表（全部 / 固定 / 最近 / 本机筛选、裸仓库徽标、缺失路径提示）；欢迎页直接列出本机项目，支持固定 / 取消固定 / 忘记、添加或移除扫描位置、`quick` / `full` 扫描与取消（新 API：`GET /api/repos/catalog`、`POST /api/repos/pin|unpin|scan`、`GET|DELETE /api/repos/scan/:id`、`POST /api/repos/scan-roots/remove`）；`GET /api/repos` 现返回 `{ recent, pinned }`。
- 快速切换项目：任意页面按 `Ctrl+K` / `Cmd+K` 搜索并打开本机项目，显示可打开数量与不可用项目数。
- 原子保存流程：`POST /api/worktree/save` 一次请求完成暂存 → 提交 → 可选推送（自动 / 手写说明、包含未跟踪文件、无改动不提交、推送被拒保留本地提交并返回可读原因）；`POST /api/worktree/undo-save` 撤销最近一次保存且改动回到未保存（推送过、合并、根提交、HEAD 已移动或操作进行中时拒绝）。极简工作台提供「保存」「保存并上传」与「撤销这次保存」。
- 极简分支面板：切换 / 搜索 / 新建并切换分支；有未保存修改时提供「先保存再切换 / 暂存改动再切换 / 取消」，暂存后提示已放进暂存箱。
- 专业模式全功能工具集：版本对比（任意两分支 / 标签 / 提交 / 当前版本，按分叉点或直接比较，词级高亮、统一 / 并排、图片差异）、文件编辑器（读 / 写 / 新建、Ctrl+S、资源管理器 / 本机编辑器打开）、文件历史与恢复、行级暂存、内容与作者搜索、文件内容 grep、提交 / 分支差异导出、LFS 状态与拉取、Git 身份与提交签名设置、快捷键说明（`?`）、命令面板文件查找（`Ctrl+P`）与带参动作弹窗。
- 欢迎页与仓库状态：批量检查各项目状态并在行内显示「未保存 / 待上传 / 待下载 / 冲突 / 操作中」徽标，新增「需处理」筛选与「检查更新」；新 API `POST /api/repos/statuses`、`GET|POST /api/settings/identity`、`GET|POST /api/repo/signing`、`GET /api/compare`、`/api/compare/file`、`GET /api/fs/read|files`、`POST /api/fs/write`、`POST /api/open-external`、LFS 与文件历史 / blob 接口（详见 `docs/API.md` 与 `docs/FEATURE-CONTRACT.md`）。
- 分支视图显示相对当前分支的领先 / 落后与「先看差异」，合并支持保留合并记录 / 压缩 / 变基三种策略；移植 / 暂存 / 丢弃 / 提交等写操作提供撤销上一步，推送前显示待上传提交清单与冲突下载引导；错误提示统一附带可执行下一步。
- 项目数据新增 npm 下载量：自动识别仓库对应的公开 npm 包（优先根 `package.json`；没有时回退 `manifest.json` 的 `id`、目录名与远端仓库名，经 npm registry 的 `repository` 校验归属），展示近 7 天 / 近 30 天 / 昨日下载量与近 30 天每日柱状图；无公开包或确认未发布时不显示该卡片，包已发布但下载统计尚未生成时保留卡片并提示，接口失败时保留包信息并提示暂时取不到。`RepoInsights` 新增 `npm` / `npmError`，测试与文档同步更新。

### Changed
- 提交历史列表重排：去掉会打断泳道线的按分钟日期分组头，改为每行固定列显示完整日期时间（等宽数字、右对齐）；引用标签独立成行，超长分支名截断、超过 4 个折叠为 `+N`；提交者与短 SHA 对齐成列；合并徽标收进标题行；选中行只保留背景与左侧色条，不再叠加「已选中」徽标；带引用的行自动增高，泳道线保持连续。
- 写路由统一委托 Action Registry；命令面板标题改为「命令面板」，同时承载项目、视图与动作。
- 欢迎页新增第四个入口「从 GitHub 导入」；专业模式「打开仓库」弹窗也接入本机仓库目录面板，并精简其中的说明文字。
- 网络类 Git 操作（克隆 / 拉取 / 推送 / 标签 / 子模块）自动走代理：已有代理环境变量时优先使用，否则在 Windows 上读取系统代理（如 `127.0.0.1:7890`）并注入 git 子进程，修复令牌已登录但导入仍报 `Recv failure: Connection reset` 的问题。
- 仓库目录全盘扫描结果会随扫描进度流式出现；扫描任务改为全局后台任务，离开欢迎页后继续完成并自动合并。
- 未保存过模式偏好的用户默认进入极简模式；专业模式保留原有全部 Git 视图与操作。
- 推送被拒（例如网上有新提交）后自动补一次 fetch，让顶栏从「上传」切到「下载」，不再卡在没有下载入口的提示上；合并 / 变基等进行中时同步按钮显示「合并中」并禁用。
- 欢迎页移除功能说明卡片与底部说明文字，保留主操作与最近项目。
- 欢迎页改为仓库目录面板（最近 / 固定 / 本机扫描结果），继续保留新建项目、从网上下载、选择文件夹与直接输入路径。
- 极简工作台改为紧凑单屏信息架构：顶栏承载项目 / 分支 / 同步 / 刷新 / 更多，主区由状态行、单行保存、版本时间线与内联详情组成，同步与更多不再占用底部标签栏。
- 欢迎页「检查更新」改为并发 8、单仓库 fetch 超时 8 秒：本机 52 个项目的完整检查从约 141 秒缩短到约 30 秒；确认框、输入框与空态文案精简为状态 / 后果短句。

### Fixed
- 修复项目数据里没有根 `package.json` 的仓库（如 Obsidian 插件 `kb-workbench`）不显示 npm 下载量卡的问题：回退读取 `manifest.json` 的 `id`、目录名与远端仓库名，并用 npm registry 的 `repository` 字段核对归属，避免同名包误关联；已发布但下载统计尚未生成的包（如刚发布的 `@xinghe-1018/git-atlas`）现在保留卡片并显示「npm 尚未生成下载统计。」；新增 `GIT_ATLAS_NPM_REGISTRY` 与对应测试。
- 修复词级差异中替换段落的两侧渲染了同一段文本的问题：新增 `wordPartsForSide`，删除侧只显示旧文本、新增侧只显示新文本；`tests/word-diff.test.ts` 增补用例。
- 修复项目数据里 GitHub 代码增删统计把 API 返回的负删除行数直接相加、导致删除合计与图表提示出现双重负号的问题（服务端统一转为非负行数）；少于 0.1% 的语言占比显示为 `<0.1%` 而不是 `0.0%`。
- 修复项目数据页在极简模式下同时显示顶栏返回按钮与页头返回箭头的问题。
- 修复提交详情里「作者时间」「提交时间」重复显示一次 HH:mm 的问题（现为 `YYYY-MM-DD HH:mm:ss`）。
- 修复历史视图 blame 日期列宽不足（16 字符时间戳换行）导致相邻行文字重叠的问题。
- 修复交互式变基在冲突后继续时自定义 reword / squash 消息错位或被原始消息覆盖的问题（消息编辑器按被编辑的原始说明匹配事件，commit 注释不参与匹配）。
- 修复解决冲突后 `both` 仍按 UTF-8 写出导致 GBK 文本丢失、以及 GBK 文本被误判为二进制的问题（严格 UTF-8 解码失败时回退 GB18030，NUL 仍判二进制）。
- 修复并发写同一仓库时快照 / 提交互相踩踏、部分 POST 路由未加仓库锁的问题。
- 修复 `git stash push -u` 在全局 `GIT_LITERAL_PATHSPECS=1` 下不清走未跟踪文件的问题（仅对显式路径参数设置字面量 pathspec）。
- 修复跨分支撤销保存会错误撤回其他分支提交的问题（返回 409 `BRANCH_CHANGED` 并保留 HEAD 与保存标记）。
- 修复 `clean` 预览不包含 ignored 文件、与执行参数不一致的问题（统一使用 `-ndx` 预览并校验请求路径在预览范围内）。
- GitHub 导入 / 登录错误在极简模式下直接显示服务端可读原因，不再叠加重复详情或显示无关的权限说明。
- 修复 GitHub 弹窗搜索框的放大镜图标压住 placeholder 的样式问题，搜索框恢复常规字体（等宽字体只用于令牌输入框）。
- 修正仓库扫描测试中全盘预算的过时断言（与新预算 300000 / 120s / 5000 对齐）。
- 修复从 Git Bash / MSYS 启动服务时 `TMPDIR`/`TMP`/`TEMP` 为 `/tmp` 导致 Windows 原生 git 提交报 `could not create temporary file` 的问题；检测到无效临时目录时回退到系统临时目录。
- 修复视图显式刷新后仍命中旧快照 TTL、导致 fetch/pull 后的 ahead/behind 状态不更新的问题。
- 修复简单模式上传被拒时的错误提示退化为兜底文案的问题，改为显示完整的远端拒绝原因。
- 修复解决合并冲突后继续提交时，合并提交说明里残留 `# Conflicts:` 注释行的问题（继续合并时使用 `git commit --cleanup=strip`）。
- 修复拉取或刷新后，版本时间线的 HEAD 圆点错标在远端新提交上的问题（改为按引用的 `isHead` 判定）。
- 修复提交历史使用 `git log --all` 时把 `refs/stash` 及其内部提交（`index on main…` / `untracked files on main…`）显示成历史版本的问题（改为 `--exclude=refs/stash --all`）。
- 修复拉取、合并或切换分支后极简工作台仍显示上一次「撤销这次保存」的问题（仅当当前 HEAD 等于刚保存的提交时才提供撤销，HEAD 变化后自动清除）。
- 修复欢迎页扫描进行中刷新后不再自动扫描、只显示 6 条旧快照的问题（改为每次页面加载最多自动扫描一次，刷新后重新接入）。
- 修复附注标签显示 tag 对象 SHA 而非其指向提交 SHA 的问题（`listTags` 优先使用 peeled commit）；修复关闭提交签名时未同步写 `tag.gpgsign` 导致新建附注标签仍尝试 GPG 签名失败的问题。
- 修复「恢复此文件到当前版本」只覆盖工作区、已暂存改动仍残留的问题（新增 `all` 参数同时恢复暂存区与工作区；文件历史恢复同样生效）；修复远端推送预览把已合并的第二父提交错列为待上传提交的问题。

## [0.1.0] - 2026-12-30

### Added
- GitAtlas 首个完整版本：本地 Web Git 工作台（Express 5 + React 19 + Vite 7），全部操作通过系统 `git` CLI 执行并写入操作日志。
- 仓库管理、工作台（逐 hunk 暂存与提交）、提交历史与多泳道提交图、行级追溯（Blame）、分支、远程、标签、储藏、冲突解决（三方对照）等核心视图。
- 交互式变基、工作树、子模块、二分调试、清理未跟踪、引用日志等高级工具。
- Atlas Dark / Light 双主题、Portal 浮层菜单、弹窗、Toast 反馈与危险操作确认。
- 动效系统：统一时长与缓动令牌、View Transitions 视图切换、`prefers-reduced-motion` / `prefers-reduced-transparency` 降级。
- 移动端响应式：≤760px 抽屉侧栏与单列堆叠布局（390×844 实测无横向溢出）。
- 测试：core / ops / graph 共 22 项 `node:test` 用例；API 文档与桌面 / 移动端截图。

### Changed
- 界面配色由 Atlas Dark（海军蓝 × 翠绿）整体换为 **Atlas Ember**：深色暖炭黑 `#100e0c` + 余烬橙 `#ff6a3a`，浅色暖纸 `#f7f2ea` + 焦橙 `#c94a18`；同步更新品牌 Logo、favicon、提交图泳道与全部语义色，硬编码旧色改为随主题 token 变化的 `color-mix()`。
- 主题切换改为直接换色（移除 View Transition），144Hz 屏切换耗时从 70–97ms 降至 ≤7ms。
- 提交历史引用徽章改为与标题同行 flex 排布，修复桌面与窄屏下的行重叠。
- 修复 760px 以下侧栏媒体查询被 900px 规则覆盖导致的移动端布局挤压。

### Fixed
- 修复卡片 `overflow: hidden` 裁剪浮层菜单的问题。
