# Changelog

所有值得记录的变更都会写在这里。格式参考 Keep a Changelog，版本号遵循 SemVer。

## [Unreleased]

### Added
- 体验升级准备：`docs/EXPERIENCE-UPGRADE.md`（P0 / P1 / P2 大纲、8 条原则 × 状态矩阵验收、100× 定义与风险对策）。
- 可重复性能基准：`scripts/bench/fixtures.mjs`（bench-big 1250 提交 / 80 文件 / 10k 行 diff；bench-ui 大 diff + 5k 行 blame）、`run-api.mjs`（延迟 / 载荷 / git 进程数两遍法）、`run-ui.mjs`（无头 Edge CDP：启动、diff、blame、刷新、DOM、longtask、进程数）。
- 改造前基线数据与说明：`docs/bench/BASELINE.md`、`api-baseline.json`、`ui-baseline.json`。
- npm 脚本 `bench:fixtures` / `bench:api` / `bench:ui` / `bench`。
- 极简模式（默认）：紧凑的单屏工作台——顶栏只有项目 / 分支 / 同步 / 刷新 / 更多，主区是当前状态、单行保存与版本时间线；历史记录内联展开文件与逐文件 diff，无需切换页面。
- 极简模式覆盖常用流程：打开 / 新建 / 从网上下载项目、连接远端并上传、拉取、冲突三选一解决、继续 / 取消操作、加载更早版本；更多菜单可进入分支、标签、暂存箱、逐文件改动、冲突处理、高级工具、操作记录与专业模式，专业模式侧栏可一键「返回极简模式」，模式选择写入 localStorage。

### Changed
- 未保存过模式偏好的用户默认进入极简模式；专业模式保留原有全部 Git 视图与操作。
- 推送被拒（例如网上有新提交）后自动补一次 fetch，让顶栏从「上传」切到「下载」，不再卡在没有下载入口的提示上；合并 / 变基等进行中时同步按钮显示「合并中」并禁用。
- 欢迎页移除功能说明卡片与底部说明文字，保留主操作与最近项目。

### Fixed
- 修复从 Git Bash / MSYS 启动服务时 `TMPDIR`/`TMP`/`TEMP` 为 `/tmp` 导致 Windows 原生 git 提交报 `could not create temporary file` 的问题；检测到无效临时目录时回退到系统临时目录。
- 修复视图显式刷新后仍命中旧快照 TTL、导致 fetch/pull 后的 ahead/behind 状态不更新的问题。
- 修复简单模式上传被拒时的错误提示退化为兜底文案的问题，改为显示完整的远端拒绝原因。
- 修复解决合并冲突后继续提交时，合并提交说明里残留 `# Conflicts:` 注释行的问题（继续合并时使用 `git commit --cleanup=strip`）。
- 修复拉取或刷新后，版本时间线的 HEAD 圆点错标在远端新提交上的问题（改为按引用的 `isHead` 判定）。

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
