# GitAtlas · 可视化 Git 工作台

[![npm version](https://img.shields.io/npm/v/@xinghe-1018/git-atlas.svg)](https://www.npmjs.com/package/@xinghe-1018/git-atlas)

> 把 Git 的日常流程变成看得见、点得动的图形界面：提交图、工作区暂存、分支 / 远程 / 标签 / 储藏、三方冲突解决、交互式变基，以及 worktree、子模块、bisect、reflog 等高级工具。

![极简模式工作台：状态、单行保存与版本时间线](docs/screenshots/workbench.png)

GitAtlas 是一个本地 Web 应用：后端（Express + TypeScript）直接调用系统 `git` 命令并把结果结构化，前端（React + Vite）用深色为主、暖炭黑 × 余烬橙的 Atlas Ember 界面呈现（另附暖纸浅色主题）。它不替代 Git，也不碰 `.git` 内部对象格式——所有操作都是真实执行的 Git 命令，并且每一次调用都会写入可审计的**操作日志**。

## 功能一览

| 模块 | 能力 |
| --- | --- |
| 极简模式（默认） | 紧凑的单屏工作台：顶栏只有项目 / 分支 / 同步 / 刷新 / 更多，主区是状态、单行保存与版本时间线；内联展开文件与逐文件 diff；支持保存并上传、撤销这次保存、一键下载 / 上传、dirty 时切换分支的三选一、冲突三选一处理。欢迎页可打开本机 / 新建 / 从网上下载 / 从 GitHub 导入；可在「更多」进入专业模式，随时返回 |
| 仓库管理 | 本机仓库目录：最近打开 + 固定 + 自动扫描发现（默认目录、可过滤、可取消）合并在一个列表里；支持全盘扫描（所有磁盘根，扫描中实时逐行显示新发现的仓库）；`Ctrl+K` 快速切换项目；打开本机已有仓库（路径输入 + 目录树浏览，自动标记 Git 仓库）、`git init` 新建、`git clone` 克隆；每 12 秒自动刷新状态，也可手动刷新 |
| GitHub 导入 | 用个人访问令牌登录 GitHub（`repo` 权限），列出 / 搜索账号可见仓库，点一行直接克隆到 `~/GitAtlas/<repo>` 并打开，同时自动进入「项目数据」；登录后 fetch / pull / push 等自动带上仅对 `github.com` 生效的认证；git 网络操作自动走 Windows 系统代理（或已有 `HTTPS_PROXY` 等环境变量）；令牌只保存在本机状态目录，不写进仓库配置、URL 或操作日志 |
| 项目数据 | 每个仓库的全局仪表盘（极简顶栏的脉冲图标 / 「更多 → 项目数据」，专业模式侧栏「项目数据」）：Stars / Forks / Watchers / Issue / PR、本机提交 / 贡献者 / 分支 / 标签 / 文件 / 大小等 KPI；近 52 周提交与代码增删图；语言构成、贡献者、Issue 与 PR 开闭、发布版本、分支、标签、最近提交。GitHub 数据与本机 Git 统计合并展示；自动识别仓库对应的公开 npm 包（优先根 `package.json`；没有时用 `manifest.json` 的 `id`、目录名或远端仓库名，并经 npm registry 的 `repository` 校验归属），额外展示 npm 近 7 天 / 近 30 天 / 昨日下载量与近 30 天每日柱状图（无公开包或确认未发布不显示；包刚发布、统计尚未生成时保留卡片并提示）；未连 GitHub 或部分接口失败时自动降级到本地数据 |
| 项目对比 | 对比本地项目与云端同名项目（优先当前仓库的远端，其次自动匹配同 URL / 同名远端）：结论卡（一致 / 云端领先 / 本地领先 / 已分叉）、分支与提交对比、云端与本地工作区文件差异（新增 / 删除 / 修改 / 大小）；极简模式顶栏图标与「更多 → 项目对比」可直接进入，未连接云端时可一键去连接远端 |
| 工作台 | 冲突 / 已暂存 / 更改 / 未跟踪分组；单文件暂存 / 取消暂存 / 丢弃；**逐 hunk 暂存与取消暂存**；提交（支持 `--amend`、`--signoff`、`--allow-empty`、`--no-verify`，`Ctrl+Enter` 提交）；未跟踪文件清理；diff 预览 |
| 提交历史 | 可视化提交图（多泳道、合并环、HEAD / 分支 / 远程 / 标签引用徽章）；按消息、作者、路径、引用筛选；提交详情与文件 diff；**行级追溯（Blame）**；从任意提交新建分支 / 打标签 / cherry-pick / revert / reset（soft / mixed / hard） |
| 分支 | 本地 / 远程分支列表；新建并检出、检出、重命名、删除（强制删除确认）；合并（`--no-ff`、`--squash`、自定义提交信息）；变基到指定分支 |
| 远程仓库 | 同步状态卡（ahead / behind、上游分支）；`fetch`（可 prune）、`pull`（ff-only / merge / rebase + autostash）、`push`（set-upstream、`--force-with-lease`、推送标签、删除远程分支）；远程的新增 / 改名 / 修改地址 / 移除 |
| 标签 | 轻量标签与附注标签创建、查看、推送单条或全部、删除本地标签或同时删除远端标签 |
| 储藏 | `stash push`（自定义说明、包含未跟踪文件、仅已暂存）；列表、diff 预览、apply / pop / drop；冲突时保留条目并提示 |
| 冲突解决 | 进行中的 merge / rebase / cherry-pick / revert 状态横幅；三方内容对照（base / ours / theirs）；采用我方、采用对方、保留双方、手动编辑合并结果；标记已解决（`git add`）；continue / skip / abort |
| 交互式变基 | 输入 base 读取提交计划；调整顺序，逐条选择 `pick` / `reword` / `edit` / `squash` / `fixup` / `drop`；生成等价 todo 预览并执行 `git rebase -i`；执行后可继续 / 跳过 / 中止 |
| 工作树 | 列出全部 worktree（分支、路径、主工作树标记）；添加（新分支或检出已有分支 / 提交）；移除（可强制）、`worktree prune` |
| 子模块 | 读取 `.gitmodules` 与子模块状态；初始化并更新全部、同步 URL、添加子模块 |
| 二分调试 | 开始 bisect（指定 bad / good）、标记 good / bad / skip、查看 bisect 日志、重置 |
| 清理未跟踪 | `git clean -nd` 预览、执行清理（可选包含被忽略文件，带醒目危险提示与确认） |
| 引用日志 | `git reflog` 列表；一键把 HEAD 硬重置到某条记录（带确认） |
| 操作日志 | 记录 GitAtlas 执行过的每条 Git 命令、stdout / stderr、退出码、耗时；按仓库范围 / 仅写操作 / 关键词筛选；展开查看完整输出；清空日志 |
| 界面 | Atlas Ember 深 / 浅双主题（暖炭黑 × 余烬橙 / 暖纸 × 焦橙）；磨砂弹窗；危险操作二次确认；快捷键 `Ctrl+Enter` 提交；toast 结果反馈；统一动效节奏与移动端响应式布局（见下文） |

## 快速开始

环境要求：Node.js ≥ 22、系统可用的 `git`（2.28+ 建议，部分功能依赖较新的 `git worktree` / `git rebase --autostash` 等）；Windows / macOS / Linux 均可。

### 通过 npm 运行（无需克隆仓库）

```bash
npx @xinghe-1018/git-atlas
# 打开 http://127.0.0.1:3210（默认自动打开浏览器）

# 常用选项
npx @xinghe-1018/git-atlas --port 3456      # 指定端口
npx @xinghe-1018/git-atlas --no-open        # 不自动打开浏览器
npx @xinghe-1018/git-atlas --help           # 查看用法
```

也可以全局安装：`npm install -g @xinghe-1018/git-atlas`，之后直接运行 `git-atlas`。包内已包含构建好的前端与后端源码，运行时只需要系统 `git` 与 Node.js ≥ 22。

### 从源码运行

环境要求：Node.js ≥ 22、pnpm、系统可用的 `git`（2.28+ 建议）；Windows / macOS / Linux 均可。

```bash
# 安装依赖
pnpm install

# 生产模式：构建前端并用 Express 同时托管 API 与静态资源
pnpm build
pnpm start
# 打开 http://127.0.0.1:3210

# 开发模式：后端 tsx watch（3210）+ Vite 开发服务器（5174，代理 /api 到 3210）
pnpm dev
```

可用环境变量：`PORT`（默认 `3210`）、`HOST`（默认 `127.0.0.1`，只监听本机回环）、`GIT_ATLAS_HOME`（状态目录，默认 `~/.git-atlas`，保存仓库目录索引与 GitHub 登录凭据）。联调 / 测试 GitHub 导入时可用 `GIT_ATLAS_GITHUB_API` 与 `GIT_ATLAS_GITHUB_CLONE_BASE` 指向本地模拟 API 与仓库目录；`GIT_ATLAS_NPM_API` / `GIT_ATLAS_NPM_REGISTRY` 可覆盖 npm 下载量接口与 registry 基地址。

首次打开默认进入**极简模式**（模式记在 `localStorage` 的 `gitatlas.mode`，未设置时即极简）：欢迎页列出最近打开与本机扫描到的项目，可以直接打开，也可以当场新建项目或从网上下载。仓库路径保存在浏览器 `localStorage`，下次打开自动恢复。任何页面按 `Ctrl+K`（macOS 为 `Cmd+K`）可快速搜索并切换本机项目。

## 极简模式（默认）

极简模式把日常 Git 流程压缩到一个屏幕里，不需要理解暂存区、分支模型或提交图：

- **顶栏**：项目（切换 / 新建 / 打开）、分支（切换 / 新建；有未保存修改时提供「先保存再切换 / 暂存改动再切换 / 取消」）、同步（已同步时点击即检查远端；显示「上传 N 次」或「下载 N 次」时点击执行 push / pull）、刷新、更多。
- **主区**：顶部状态行（有改动 / 已保存 / 没有未保存的修改）；有改动时显示文件列表和单行提交说明，**保存**（Enter）只提交到本地，**保存并上传**一次完成提交与推送；推送被拒时保留本地提交并自动检查远端，顶栏切到「下载 N 次」。保存后可直接**撤销这次保存**（改动回到未保存）；历史记录行内展开查看提交信息、文件列表与逐文件 diff；一次只加载 20 条，可继续加载更早版本。
- **更多**：打开另一个项目、切换分支、分支和版本、标签、暂存箱、逐文件改动、冲突处理、高级工具、操作记录，以及进入**专业模式**（完整的 Git 功能界面，侧栏底部可返回极简模式）。

极简模式的设计取向参考了 Lazygit / Magit 的单屏多面板、Gitless 的「保存 / 发布」去暂存概念、Google Docs 版本历史与 Time Machine 的「时间线 + 就地预览」，以及 Things 3 的「一屏一个主要动作」。代价是合并提交本身不展示 diff（沿用 `git show --first-parent` 语义，文件列表显示相对第一父提交的改动），复杂的重写历史、逐 hunk 暂存、交互式变基等仍留在专业模式。

架构取舍：极简模式的「保存」走后端 `POST /api/worktree/save` 的单请求管线（一次 git 锁内完成暂存 → 提交 → 可选推送），撤销走 `POST /api/worktree/undo-save`（只允许撤销最近一次非合并保存且保留工作区改动）；其余检查、切换分支、冲突解决复用现有 API。

## 从 GitHub 导入

1. 在欢迎页点「从 GitHub 导入」，粘贴一个有 `repo` 权限的个人访问令牌（可在弹窗里的「去 GitHub 创建令牌」直接打开创建页）。
2. 登录成功后列出账号可见仓库，可直接搜索仓库名；点一行即克隆到 `~/GitAtlas/<repo>`（重名自动加序号），打开后直接进入该仓库的「项目数据」页，随时可点顶栏脉冲图标或返回箭头回到工作台。
3. 登录状态下，GitHub 仓库的 clone / fetch / pull / push / 标签 / 子模块也会自动带上认证；认证只对 `https://github.com/` 生效。
4. 克隆 / 拉取 / 推送会自动走代理：已有 `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY` 环境变量时优先使用；否则在 Windows 上读取「系统代理」（Internet 选项里的代理，`127.0.0.1:7890` 这类，含绕过列表）。这样即使从桌面或服务启动、没有环境变量，导入也不会因为连不上 github.com 而报 `Connection reset`。

令牌只保存在状态目录的 `credentials.json`（接口响应、仓库 `.git/config`、远程 URL 与操作日志都不会出现令牌）；在弹窗里点「退出登录」即删除本机保存的令牌。本机只在登录时把令牌发送给 GitHub API，默认使用 `https://api.github.com`。

## 动效与响应式

- **统一的节奏令牌**：所有过渡共用 `styles.css` 顶部的 `--dur-1..4` 与一条主曲线 `--ease-out: cubic-bezier(0.23, 1, 0.32, 1)`，抽屉使用 `--ease-sheet`；动效只作用于 `transform` / `opacity` / 颜色等可被合成器加速的属性，按压反馈为 0.97 缩放，进入/离开有明确因果（菜单从触发器方向展开，面板从右侧轻推入）。
- **按状态变化审查**：导航指示条、列表选中条、按钮 hover/active、输入框 focus ring、卡片进入、collapse 展开（`grid-template-rows` 补间）、弹窗与遮罩、toast、危险操作确认、操作横幅等，均有对应的进入、退出与进行中状态；长列表行（提交行、reflog 行）只在 hover 背景上做 120ms 过渡，不抢注意力。
- **视图切换**：支持 View Transitions 的浏览器使用 `document.startViewTransition` 做 180ms 交叉淡入 + 8px 上移，并在切换时把内容区滚动复位到顶部；不支持时退化为普通切换。主题切换**不使用** View Transition（144Hz 屏实测每次 70–97ms 卡顿），改为直接换色 + 图标 240ms 旋入；实测换主题 avg 6.9ms / max 7ms，视图切换 avg 7.1ms / max 28ms（173 帧 rAF 采样，仅 1 帧 >20ms）。
- **Atlas Ember 配色**：深色以暖炭黑 `#100e0c` 为底、余烬橙 `#ff6a3a` 为主强调色，浅色切换为暖纸 `#f7f2ea` + 焦橙 `#c94a18`；绿色只保留给 diff 新增，警告改用琥珀黄、危险改用玫红，提交图 8 条泳道统一为暖色系。半透明描边、光晕与选区一律用 `color-mix()` 绑定语义 token，换主题自动跟随，不再散落写死的旧主题色。
- **浮层定位**：`Menu` 通过 Portal 渲染到 `document.body` 并 `position: fixed`，在 `useLayoutEffect` 中按触发器位置计算、空间不足时自动向上翻转、水平夹在视口内，解决了被卡片 `overflow: hidden` 裁剪的问题。
- **减少动态**：`prefers-reduced-motion: reduce` 下禁用所有过渡/动画（全局 `transition-duration: 0.001ms`）、关闭 View Transitions（`documentElement.dataset.vtOk` 不再设置）、滚动立刻到位；实测导航仍正常、过渡耗时 ≈1e-06s。另对 `prefers-reduced-transparency` 关闭顶栏/侧栏/弹窗的毛玻璃。
- **响应式**：`1100px` / `900px` / `760px` / `480px` 四档断点。`≤900px` 侧栏收窄；`≤760px` 侧栏变为可滑出的抽屉（带遮罩、点击导航后自动收起），工作台与提交历史改为上下堆叠、工具卡片与表单改为单列、顶栏精简。在 390×844 下实测 `innerWidth = scrollWidth = 390`、无横向溢出，工作台/历史/工具页均正常。

## 项目结构

```
git-atlas/
├─ server/                 # Express 5 后端（TypeScript，tsx 直接运行）
│  ├─ index.ts             # 应用入口：注册路由、静态托管、统一错误处理
│  ├─ errors.ts            # HttpError 及错误码
│  ├─ git/                 # Git 能力层，全部通过系统 git CLI 执行
│  │  ├─ exec.ts           # 子进程封装、超时/编码处理、操作日志记录
│  │  ├─ paths.ts          # 仓库内相对路径校验（防目录穿越 / junction 逃逸 / .git 写入）
│  │  ├─ read-cache.ts     # 只读查询缓存：single-flight、字节预算 LRU、命中统计
│  │  ├─ repo.ts           # 仓库识别、info、init、clone、recent
│  │  ├─ history.ts        # log、commit 详情、blame、file history 等
│  │  ├─ worktree.ts       # 工作区状态、diff、暂存/提交/丢弃、clean
│  │  ├─ ops.ts            # 分支、远程、标签、储藏、冲突、变基、bisect、reflog…
│  │  ├─ actions.ts        # 动作注册表执行内核：前置校验、幂等、写锁、oplog、WIP 救援、撤销矩阵
│  │  ├─ actor.ts          # 仓库分区版本（status / refs / ops / logHead / meta）
│  │  ├─ log-index.ts      # 提交历史索引（游标分页与无 ref 查询免 git 调用）
│  │  ├─ catfile.ts        # 持久 git cat-file --batch 进程池（GIT_ATLAS_CATFILE=1 启用）
│  │  ├─ commit-graph.ts   # 只读 commit-graph 检测与 log 启用
│  │  ├─ save-pipeline.ts  # 原子保存 / 撤销保存 / 保存并推送
│  │  ├─ catalog.ts        # 本机仓库目录（最近 / 固定 / 发现）、固定与扫描位置
│  │  ├─ scanner.ts        # 有界目录扫描（quick / full、排除规则、取消、缓存）
│  │  ├─ discovery-service.ts # 扫描任务生命周期、进度与取消（roots / 全盘 all）
│  │  ├─ github.ts          # GitHub 登录、仓库列表/搜索、导入（克隆并打开）
│  │  ├─ github-auth.ts     # 本机凭据存储与仅对 github.com 生效的 git 认证环境
│  │  ├─ proxy.ts           # 代理解析：环境变量优先，其次 Windows 系统代理（WinINET）
│  │  ├─ insights.ts        # 项目数据：本地 git 统计 + GitHub API 统计与 60s 缓存
│  │  └─ project-compare.ts # 项目对比：本地与云端分支 / 提交 / 工作区文件差异
│  ├─ routes/core.ts       # /api/repos /worktree /history /branches /tags…
│  ├─ routes/ops.ts        # /api/ops /remotes /tags /stash /conflicts /advanced…
│  ├─ routes/repos.ts      # /api/repos/catalog /pin /unpin /scan…
│  ├─ routes/github.ts     # /api/github/status /login /logout /repos /import /insights
│  ├─ routes/save.ts       # /api/worktree/save /undo-save
│  ├─ routes/actions.ts    # /api/actions、/api/oplog、/api/repo/partitions
│  └─ routes/events.ts     # /api/events（SSE：工作区 / .git 变更推送）
├─ shared/types.ts         # 前后端共享的请求 / 响应类型契约
├─ shared/actions.ts       # 动作注册表元数据（id / 区域 / 风险 / 可撤销 / 参数）
├─ web/                    # React 19 + Vite 7 前端
│  ├─ index.html
│  └─ src/
│     ├─ App.tsx           # 应用外壳：仓库切换、导航、轮询、主题、操作横幅
│     ├─ api.ts            # 类型化 API 客户端
│     ├─ components/       # 提交图、Diff 视图、弹窗、确认框、Toast、RepoModal、QuickSwitcher、RepoCatalogPanel、ErrorBoundary、VirtualList…
│     ├─ views/            # 专业模式各视图 + InsightsView（项目数据）+ ProjectCompareView（项目对比）+ simple/ 极简工作台（App / Welcome / Composer / Timeline / ConflictPanel / BranchPanel / GithubImportModal / 弹窗）
│     ├─ lib/              # 提交图布局算法、格式化工具、QueryClient/useQuery（SWR 缓存）、hash 路由
│     ├─ styles.css        # 设计令牌、布局、通用组件样式
│     ├─ views.css         # 各视图专有样式
│     ├─ simple.css        # 极简工作台（紧凑单屏）样式
│     └─ catalog.css / quick-switcher.css / insights.css # 仓库目录面板、快速切换与项目数据样式
├─ tests/                  # node:test 测试：core / ops / graph / scanner / repos / save / github / proxy / insights / project-compare / actions / phase3 / query / security / catalog-perf 等
├─ scripts/bench/          # 可重复基准：夹具、API 延迟/进程/载荷、无头 Edge UI 指标（输出到 .out/bench）
├─ scripts/acceptance/     # 端到端验收脚本（真实 HTTP + 临时仓库，67 项检查）
└─ docs/                   # API 参考、功能契约与界面截图
```

## 设计与安全边界

- **命令透明**：所有变更操作都调用真实 `git` 子进程；不直接改写 `.git` 索引或对象库。每条命令与输出都进入操作日志（内存保留最近 500 条，重启后清空；不落盘）。
- **危险操作有确认**：丢弃更改、删除分支 / 标签 / 储藏 / 工作树 / 未跟踪文件、硬重置、强制推送、变基、clean 等均弹出确认；`clean` 另有不可恢复警告。
- **本地优先**：默认只绑定 `127.0.0.1` 且没有账户鉴权，设计为单人本机工具，请勿直接暴露到公网或不可信网络。远程操作使用系统 Git 的凭据配置（SSH agent / credential helper）；另可选登录 GitHub，令牌只落盘在状态目录 `credentials.json`，通过进程环境注入仅对 `https://github.com/` 生效的认证头，不写进仓库配置、远程 URL 或操作日志；`.git-atlas` 为状态目录，请勿提交或共享。代理配置只从环境变量或本机系统代理读取并传给 git 子进程，不落盘。
- **参数安全**：路径与用户输入均作为独立 argv 传给 `git`，不拼接 shell；仓库路径要求是真实目录并会被规范化。工作区路径参数拒绝绝对路径、`..`、`.git` 元数据、NUL / 换行、`-` 开头，并解析符号链接 / junction 确认真实路径仍在仓库内。
- **本机接口防护**：仅监听回环地址；校验 `Host` 仅允许 loopback，拒绝跨站写请求（`Origin` / `Sec-Fetch-Site`），写接口要求 `Content-Type: application/json`；CSP 禁止页面被外站内嵌、`connect-src` 仅允许自身；写操作在仓库级锁内串行执行。
- **刷新机制**：服务端通过 `/api/events`（SSE）监听工作区与 `.git` 变化，约 180ms 防抖后通知前端刷新；SSE 在线时不做周期轮询，断开时回退 12 秒轮询，窗口聚焦仍会刷新。外部终端改仓库后几乎立即可见，也可手动刷新。

## 测试

```bash
pnpm test          # 仅测试
pnpm typecheck     # Web + Server TypeScript 检查
pnpm verify        # typecheck + build + 全量测试
```

使用 Node 内置测试运行器（`node --import tsx --test tests/*.test.ts`），会在临时目录创建一次性仓库并跑真实 Git 命令：

- `tests/core.test.ts`：仓库识别 / init / clone、日志与提交详情、工作区状态与 diff、hunk 暂存、提交、search、branches 等核心路径。
- `tests/ops.test.ts`：分支合并 / 变基 / 删除 / 重命名、标签、储藏、冲突解决与 continue / abort（含 GBK 文本解码、二进制判定与合并说明清理）、交互式变基（含冲突后保留 reword 消息）、worktree、bisect、远程（本地裸仓库作远端）、clean（含 ignored 预览与执行一致）、reflog、子模块列表、HTTP 路由校验。
- `tests/security.test.ts`：路径穿越 / junction 逃逸拒绝、缓存 single-flight 与失败不缓存、服务端 loopback Host / 跨站写拒绝 / Content-Type / CSP / API 404 / 缓存统计。
- `tests/graph.test.ts`：提交图泳道布局（线性历史、合并分配泳道、并行分支不共道）。
- `tests/scanner.test.ts`：有界目录扫描（深度、排除规则、符号链接/junction 防环、取消、缓存复用、错误汇总）。
- `tests/repos.test.ts`：仓库目录（最近/固定/发现合并、pin/unpin、forget、扫描位置、缺失路径与裸仓库识别）。
- `tests/save.test.ts`：原子保存管线（自动/手写说明、无改动、未跟踪文件、保存并推送、部分失败、撤销保存的各种拒绝条件、HEAD 移动与跨分支撤销保护）。
- `tests/catalog-perf.test.ts`：1000 仓库目录合并 / 视图性能与顺序保持（mergeScan < 20ms、view < 1.5s）。
- `tests/github.test.ts`：GitHub 登录 / 退出、仓库列表与搜索、导入到指定目录、失败清理、令牌不落盘到仓库配置与响应；用本地 mock API 与裸仓库覆盖全链路。
- `tests/proxy.test.ts`：Windows 注册表代理输出解析、单地址与分协议代理写法、NO_PROXY 归一化、已有代理环境变量不被覆盖。
- `tests/insights.test.ts`：GitHub 远端 URL 解析、本机周统计解析、项目数据聚合（KPI / 语言 / 贡献者 / 周活跃 / Issue 与 PR 计数 / 发布 / npm 下载量 / 缓存）、部分接口失败降级与无远端 / API 失败回退。
- `tests/actions.test.ts`：动作注册表元数据一致性、前置条件 STALE_STATE、clientRequestId 幂等、oplog 持久化/脱敏/WIP 救援、15+ 动作撤销矩阵与 NOT_UNDOABLE、`undo-last` 动作。
- `tests/phase3.test.ts`：cat-file 持久进程池（读取、并发、崩溃重启、退出清理）、commit-graph 检测、增量扫描指纹缓存与回退、游标分页与历史索引。
- `tests/query.test.ts`：QueryClient SWR 缓存、去重、防乱序、AbortController、LRU 淘汰与失效；hash 路由解析与格式化。
- `tests/project-compare.test.ts`：项目对比（本地 / 云端同名远端解析、分支与提交比较、工作区文件差异、未连接云端与空差异）；`tests/word-diff.test.ts`：词级差异分段与替换两侧文本拆分。

完整跑完约需 2–3 分钟（ops / save 测试会真实执行多次克隆、推送、合并与 rebase）。仓库目录与扫描相关测试使用临时 `GIT_ATLAS_HOME`，不会污染真实的最近列表。

后端端到端验收（独立进程，在空闲端口临时起服务、用临时 `GIT_ATLAS_HOME`，不会碰 3210 或真实的 `~/.git-atlas`）：

```bash
node scripts/acceptance/run.mjs    # 67 项：启动与目录、扫描发现、pin/固定/移除、保存与撤销、失败保护、保存并推送、并发锁
# 只跑某组：ACCEPT_ONLY=SCAN-,SAVE- node scripts/acceptance/run.mjs；保留临时夹具加 --keep
```

## 性能与基准

性能改造已落地：只读查询缓存（`GET /api/cache/stats` 可观测）、游标分页、只读 commit-graph 检测、`git cat-file` 进程池（`GIT_ATLAS_CATFILE=1` 启用）、无头 Edge UI 指标与基准脚本可重复运行。接口细节见 [docs/API.md](docs/API.md)。

```bash
pnpm bench:fixtures   # 首次生成夹具（仓库下 .out/bench，可用 GITATLAS_BENCH_DIR 覆盖；--force 重置）
pnpm bench:api        # API 延迟 / 载荷 / git 进程数 → .out/bench/api-baseline.json
pnpm bench:ui         # 无头 Edge：启动、10k diff、5k blame、刷新 → .out/bench/ui-baseline.json
pnpm bench            # 依次运行 API 与 UI 基准
```

- API 基准跑两遍：独立服务测 5 次中位数延迟与响应体；另一个带 `GIT_TRACE2_EVENT` 的服务只统计每个请求实际启动的 git 进程数。
- UI 基准用 CDP 驱动真实构建产物，记录等待、DOM 节点数、同源请求、longtask 与 git 进程数；大 diff / blame 走真实点击路径。
- 基准脚本结束时会把临时夹具仓库从 3210 日常服务的“最近仓库”里移除，不影响现有工作区。
- 写操作统一走 `POST /api/actions/:id`；操作记录在 `GET /api/oplog`，可撤销动作经 `POST /api/oplog/undo` 或 `undo-last` 回滚（已推送的保存、合并/变基等涉及重写历史的动作按撤销矩阵拒绝）。
- 前端用 hash 路由保存当前模式/仓库/视图，支持刷新恢复与前进后退；`Ctrl+K` 命令面板可切换项目、跳转视图、执行动作。
- 提交历史与差异查询有服务端只读缓存（`GET /api/cache/stats` 可观测）与游标分页；blame 在前端按行虚拟化。

## 已知边界（未覆盖的 Git 能力）

- 暂存支持逐 hunk 与行级选择，但不提供完整 patch 文本编辑器；冲突解决提供三选一、保留双方与手动编辑，不内置独立三方合并工具。
- 提交签名通过本机 `git config` 与 `-S` 使用已有 OpenPGP / SSH / X.509 密钥，不负责生成或管理密钥；附注标签签名跟随 `tag.gpgsign` 配置。
- Git LFS 只提供状态查看与拉取（需本机安装 `git lfs`），不提供 track / 迁移 / 推送管理；不支持 sparse-checkout、submodule deinit、`git notes`、hooks 编辑器、`.git/config` 全量编辑、`rebase --autosquash` / `--update-refs`。
- 引用日志只读取 `HEAD` reflog，不按任意分支 / 标签查询。
- 不提供 GitHub / GitLab / Gitee 的 PR / Issue / 评审流程；GitHub 集成限于导入仓库与项目数据。
- 子模块添加 / 更新以及远端 fetch / pull / push 依赖网络与系统 Git 的鉴权，失败信息会原样展示在操作日志中。
- 大型仓库的提交图按页读取但未做虚拟滚动；极简时间线每次加载 20 条，专业历史分页加载；blame 行使用虚拟列表；超长提交 diff 自动分页并折叠未改动行。
- 持久 cat-file 进程池默认关闭（`GIT_ATLAS_CATFILE=1` 启用），目前供接口 / 测试使用；两阶段增量快照与跨标签页 SSE 尚未成为业务默认路径。
- 所有操作都调用系统 `git` 命令，不直接读写 `.git` 对象库。

## 文档

- `docs/API.md`：后端 HTTP 接口说明；实际字段与路由以 `shared/types.ts`、`server/routes/*.ts` 为准（如 reflog 实际端点为 `GET /api/reflog`）。
- `docs/FEATURE-CONTRACT.md`：工作台、对比、文件编辑、设置、LFS 等新增接口的字段与行为契约。

## 许可

[![License: MITNC-1.1](https://img.shields.io/badge/License-MITNC--1.1-red.svg)](https://github.com/the-shop/mitnc/blob/v1.1/LICENSE)

本项目采用 [MITNC-1.1](LICENSE)（MIT + No Capture License，source-available，非 OSI 开源）：保留 MIT 的使用、修改与分发权利，同时对「Excluded Party」排除授权——即对公众限制合法研究、或仅向受限群体提供前沿能力而内部保留不受限模型的通用 AI 实体——并保留对其的文本与数据挖掘权利。© 2026 xinghe-1018。许可文本来自 [the-shop/mitnc](https://github.com/the-shop/mitnc)（created by [@lotar_vk](https://x.com/lotar_vk)）。
