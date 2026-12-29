# Changelog

所有值得记录的变更都会写在这里。格式参考 Keep a Changelog，版本号遵循 SemVer。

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
