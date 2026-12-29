# GitAtlas · 可视化 Git 工作台

> 把 Git 的日常流程变成看得见、点得动的图形界面：提交图、工作区暂存、分支 / 远程 / 标签 / 储藏、三方冲突解决、交互式变基，以及 worktree、子模块、bisect、reflog 等高级工具。

![提交历史与可视化提交图](docs/screenshots/history.png)

GitAtlas 是一个本地 Web 应用：后端（Express + TypeScript）直接调用系统 `git` 命令并把结果结构化，前端（React + Vite）用深色为主、暖炭黑 × 余烬橙的 Atlas Ember 界面呈现（另附暖纸浅色主题）。它不替代 Git，也不碰 `.git` 内部对象格式——所有操作都是真实执行的 Git 命令，并且每一次调用都会写入可审计的**操作日志**。

## 功能一览

| 模块 | 能力 |
| --- | --- |
| 仓库管理 | 打开本机已有仓库（路径输入 + 目录树浏览，自动标记 Git 仓库）、`git init` 新建、`git clone` 克隆；记住最近打开的仓库；每 12 秒自动刷新状态，也可手动刷新 |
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

环境要求：Node.js ≥ 20、pnpm、系统可用的 `git`（2.28+ 建议，部分功能依赖较新的 `git worktree` / `git rebase --autostash` 等）；Windows / macOS / Linux 均可。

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

可用环境变量：`PORT`（默认 `3210`）、`HOST`（默认 `127.0.0.1`，只监听本机回环）。

首次打开会进入欢迎页：输入仓库路径，或在目录树中进入 Git 仓库后点击「打开仓库」；也可以当场 `git init` 新仓库或 `git clone` 远程仓库。仓库路径会保存在浏览器 `localStorage`，下次打开自动恢复。

## 截图

| 工作台：逐块暂存与提交 | 冲突解决：三方对照与策略 |
| --- | --- |
| ![工作台](docs/screenshots/working.png) | ![冲突解决](docs/screenshots/conflicts.png) |
| **分支管理** | **远程同步** |
| ![分支](docs/screenshots/branches.png) | ![远程](docs/screenshots/remotes.png) |
| **储藏列表与预览** | **引用日志** |
| ![储藏](docs/screenshots/stash.png) | ![高级工具](docs/screenshots/tools-reflog.png) |

![操作日志](docs/screenshots/journal.png)

浅色主题（暖纸 × 焦橙）：

| 提交历史 | 工作台 |
| --- | --- |
| ![浅色历史](docs/screenshots/light-history.png) | ![浅色工作台](docs/screenshots/light-working.png) |

移动端（390×844，侧栏收起为抽屉；截图由 Headless Edge 在 2× DPR 下实测生成）：

| 提交历史 | 抽屉导航 | 工作台 | 高级工具 |
| --- | --- | --- | --- |
| ![移动端历史](docs/screenshots/mobile-history.png) | ![移动端抽屉](docs/screenshots/mobile-drawer.png) | ![移动端工作台](docs/screenshots/mobile-working.png) | ![移动端工具](docs/screenshots/mobile-tools.png) |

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
│  │  ├─ repo.ts           # 仓库识别、info、init、clone、recent
│  │  ├─ history.ts        # log、commit 详情、blame、file history 等
│  │  ├─ worktree.ts       # 工作区状态、diff、暂存/提交/丢弃、clean
│  │  └─ ops.ts            # 分支、远程、标签、储藏、冲突、变基、bisect、reflog…
│  ├─ routes/core.ts       # /api/repos /worktree /history /branches /tags…
│  └─ routes/ops.ts        # /api/ops /remotes /tags /stash /conflicts /advanced…
├─ shared/types.ts         # 前后端共享的请求 / 响应类型契约
├─ web/                    # React 19 + Vite 7 前端
│  ├─ index.html
│  └─ src/
│     ├─ App.tsx           # 应用外壳：仓库切换、导航、轮询、主题、操作横幅
│     ├─ api.ts            # 类型化 API 客户端
│     ├─ components/       # 提交图、Diff 视图、弹窗、确认框、Toast、RepoModal…
│     ├─ views/            # 工作台 / 历史 / 分支 / 远程 / 标签 / 储藏 / 冲突 / 工具 / 日志 / 欢迎页
│     ├─ lib/              # 提交图布局算法、格式化工具
│     ├─ styles.css        # 设计令牌、布局、通用组件样式
│     └─ views.css         # 各视图专有样式
├─ tests/                  # node:test 测试：core / ops / graph
├─ scripts/bench/          # 可重复基准：夹具、API 延迟/进程/载荷、无头 Edge UI 指标
└─ docs/                   # API 参考、体验升级大纲、基准基线与原始数据
```

## 设计与安全边界

- **命令透明**：所有变更操作都调用真实 `git` 子进程；不直接改写 `.git` 索引或对象库。每条命令与输出都进入操作日志（内存保留最近 500 条，重启后清空；不落盘）。
- **危险操作有确认**：丢弃更改、删除分支 / 标签 / 储藏 / 工作树 / 未跟踪文件、硬重置、强制推送、变基、clean 等均弹出确认；`clean` 另有不可恢复警告。
- **本地优先**：默认只绑定 `127.0.0.1` 且没有账户鉴权，设计为单人本机工具，请勿直接暴露到公网或不可信网络。远程操作使用系统 Git 的凭据配置（SSH agent / credential helper）。
- **参数安全**：路径与用户输入均作为独立 argv 传给 `git`，不拼接 shell；仓库路径要求是真实目录并会被规范化。
- **刷新机制**：前端定时轮询（12 秒）并在窗口获得焦点时刷新；不监听文件系统事件，外部终端改仓库后最迟一个轮询周期可见，也可点右上角手动刷新。

## 测试

```bash
pnpm test
```

使用 Node 内置测试运行器（`node --import tsx --test tests/*.test.ts`），会在临时目录创建一次性仓库并跑真实 Git 命令：

- `tests/core.test.ts`：仓库识别 / init / clone、日志与提交详情、工作区状态与 diff、hunk 暂存、提交、search、branches 等核心路径。
- `tests/ops.test.ts`：分支合并 / 变基 / 删除 / 重命名、标签、储藏、冲突解决与 continue / abort、交互式变基、worktree、bisect、远程（本地裸仓库作远端）、clean、reflog、子模块列表、HTTP 路由校验。
- `tests/graph.test.ts`：提交图泳道布局（线性历史、合并分配泳道、并行分支不共道）。

完整跑完约需 1.5 分钟（ops 测试会真实执行多次克隆、推送和 rebase）。

## 基准与体验升级

准备阶段已完成可重复的性能基准与改造前基线，详见 [体验升级大纲](docs/EXPERIENCE-UPGRADE.md) 与 [基准与改造前基线](docs/bench/BASELINE.md)：

```bash
pnpm bench:fixtures   # 首次生成夹具（E:/git-atlas-data/cache/git-atlas-bench；--force 重置）
pnpm bench:api        # API 延迟 / 载荷 / git 进程数 → docs/bench/api-baseline.json
pnpm bench:ui         # 无头 Edge：启动、10k diff、5k blame、刷新 → docs/bench/ui-baseline.json
pnpm bench            # 依次运行 API 与 UI 基准
```

- API 基准跑两遍：独立服务测 5 次中位数延迟与响应体；另一个带 `GIT_TRACE2_EVENT` 的服务只统计每个请求实际启动的 git 进程数。
- UI 基准用 CDP 驱动真实构建产物，记录等待、DOM 节点数、同源请求、longtask 与 git 进程数；大 diff / blame 走真实点击路径。
- 当前基线中最突出的问题：启动 65 个 git 进程、刷新 67 个（`repo/info` / `worktree/status` 各重复两次）、提交详情 462KB 含未使用 diff、journal 300 条 635KB、10k 行 diff 50,970 个 DOM 节点、5k 行 blame 30,311 个 DOM 节点。
- 基准脚本结束时会把临时夹具仓库从 3210 日常服务的“最近仓库”里移除，不影响现有工作区。

## 已知边界（未覆盖的 Git 能力）

- 只做到 **hunk 级**暂存，不提供行级 / 交互式 `git add -p`。
- 提交签名只支持 `--signoff`，不提供 GPG / SSH 签名开关（`-S`）。
- 不支持 Git LFS、sparse-checkout、submodule deinit、`git notes`、hooks 编辑器、`.git/config` 全量编辑、rebase --autosquash / --update-refs、三方合并工具之外的冲突编辑器。
- 引用日志只读取 `HEAD` reflog，不按任意分支 / 标签查询 reflog。
- 不提供托管平台（GitHub / GitLab / Gitee）的 PR / Issue / 评审流程，只做本地 Git 操作。
- 子模块的添加 / 更新依赖网络与远端可达；所有远程操作使用系统 Git 的鉴权方式，失败信息会原样呈现在操作日志中。
- 未跟踪文件在右侧只有占位提示，不提供全文预览（可先暂存后查看已暂存 diff）。
- 大型仓库（十万级提交）的提交图使用全量 `git log` 渲染，尚未做虚拟滚动与分页。

## 文档

- `docs/API.md`：后端 HTTP 接口说明；实际字段与路由以 `shared/types.ts`、`server/routes/*.ts` 为准（如 reflog 实际端点为 `GET /api/reflog`）。
- `docs/EXPERIENCE-UPGRADE.md`：按 8 条体验原则与第一性原理制定的 P0 / P1 / P2 升级大纲、验收线与风险对策。
- `docs/bench/BASELINE.md`：基准夹具、方法、改造前数据、与上一轮审查的差异说明及改造目标；原始数据在 `docs/bench/*-baseline.json`。
