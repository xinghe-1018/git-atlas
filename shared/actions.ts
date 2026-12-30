/**
 * Action Registry 的共享定义：服务端 /api/actions、命令面板和快捷键共用同一份 id/标题/风险/参数。
 * 只声明元数据；执行在 server/git/actions.ts（动作 id 与旧 POST 路由一一对应，旧路由委托同一实现）。
 */
export type ActionArea = 'save' | 'working' | 'branches' | 'remotes' | 'tags' | 'stash' | 'conflicts' | 'advanced' | 'maintenance';
export type ActionRisk = 'read' | 'reversible' | 'destructive' | 'remote';

export interface ActionParam {
  name: string;
  type: 'string' | 'boolean' | 'number' | 'paths';
  required?: boolean;
  label?: string;
  placeholder?: string;
}

export interface ActionDef {
  id: string;
  area: ActionArea;
  title: string;
  description?: string;
  risk: ActionRisk;
  undoable: boolean;
  params?: ActionParam[];
}

export const ACTION_DEFS: ActionDef[] = [
  { id: 'save', area: 'save', title: '保存并上传', description: '保存所有改动到当前分支，并尝试上传到远端', risk: 'remote', undoable: true, params: [{ name: 'message', type: 'string', label: '说明' }, { name: 'push', type: 'boolean' }, { name: 'remote', type: 'string' }] },
  { id: 'undo-save', area: 'save', title: '撤销上次保存', description: '把刚保存的提交收回，改动回到工作区', risk: 'reversible', undoable: true, params: [{ name: 'sha', type: 'string', required: true, label: '提交' }] },
  { id: 'stage', area: 'working', title: '暂存文件', risk: 'reversible', undoable: true, params: [{ name: 'paths', type: 'paths', required: true, label: '文件' }] },
  { id: 'unstage', area: 'working', title: '取消暂存', risk: 'reversible', undoable: true, params: [{ name: 'paths', type: 'paths', required: true, label: '文件' }] },
  { id: 'stage-hunk', area: 'working', title: '暂存代码块', risk: 'reversible', undoable: true, params: [{ name: 'path', type: 'string', required: true }, { name: 'hunkIndex', type: 'number', required: true }, { name: 'staged', type: 'boolean' }] },
  { id: 'discard', area: 'working', title: '丢弃文件改动', description: '丢弃前会保存工作区救援快照，可撤销', risk: 'destructive', undoable: true, params: [{ name: 'paths', type: 'paths', required: true, label: '文件' }] },
  { id: 'commit', area: 'working', title: '提交（专业）', risk: 'reversible', undoable: true, params: [{ name: 'message', type: 'string', required: true }, { name: 'amend', type: 'boolean' }] },
  { id: 'clean', area: 'maintenance', title: '清理未跟踪文件', description: '清理前保存救援快照，可撤销', risk: 'destructive', undoable: true, params: [{ name: 'includeIgnored', type: 'boolean' }] },
  { id: 'branch-create', area: 'branches', title: '新建分支', risk: 'reversible', undoable: true, params: [{ name: 'name', type: 'string', required: true, label: '分支名' }, { name: 'startPoint', type: 'string' }, { name: 'checkout', type: 'boolean' }] },
  { id: 'branch-checkout', area: 'branches', title: '切换分支', risk: 'reversible', undoable: true, params: [{ name: 'name', type: 'string', required: true, label: '分支名' }] },
  { id: 'branch-delete', area: 'branches', title: '删除分支', risk: 'destructive', undoable: true, params: [{ name: 'name', type: 'string', required: true }, { name: 'force', type: 'boolean' }, { name: 'remote', type: 'boolean' }] },
  { id: 'branch-rename', area: 'branches', title: '重命名分支', risk: 'reversible', undoable: true, params: [{ name: 'oldName', type: 'string', required: true }, { name: 'newName', type: 'string', required: true }, { name: 'force', type: 'boolean' }] },
  { id: 'branch-merge', area: 'branches', title: '合并分支', risk: 'reversible', undoable: true, params: [{ name: 'branch', type: 'string', required: true }, { name: 'noFf', type: 'boolean' }, { name: 'squash', type: 'boolean' }, { name: 'message', type: 'string' }] },
  { id: 'branch-rebase', area: 'branches', title: '变基', risk: 'reversible', undoable: true, params: [{ name: 'onto', type: 'string', required: true }] },
  { id: 'branch-cherry-pick', area: 'branches', title: '拣选提交', risk: 'reversible', undoable: true, params: [{ name: 'sha', type: 'string', required: true }, { name: 'noCommit', type: 'boolean' }] },
  { id: 'branch-reset', area: 'branches', title: '重置分支', risk: 'destructive', undoable: true, params: [{ name: 'sha', type: 'string', required: true }, { name: 'mode', type: 'string' }] },
  { id: 'branch-revert', area: 'branches', title: '还原提交', risk: 'reversible', undoable: true, params: [{ name: 'sha', type: 'string', required: true }, { name: 'noCommit', type: 'boolean' }] },
  { id: 'ops-continue', area: 'advanced', title: '继续当前操作', risk: 'reversible', undoable: false },
  { id: 'ops-abort', area: 'advanced', title: '中止当前操作', risk: 'destructive', undoable: false },
  { id: 'ops-skip', area: 'advanced', title: '跳过当前提交', risk: 'reversible', undoable: false },
  { id: 'remote-add', area: 'remotes', title: '添加远端', risk: 'reversible', undoable: false, params: [{ name: 'name', type: 'string', required: true }, { name: 'url', type: 'string', required: true }] },
  { id: 'remote-remove', area: 'remotes', title: '移除远端', risk: 'reversible', undoable: false, params: [{ name: 'name', type: 'string', required: true }] },
  { id: 'remote-rename', area: 'remotes', title: '重命名远端', risk: 'reversible', undoable: false, params: [{ name: 'oldName', type: 'string', required: true }, { name: 'newName', type: 'string', required: true }] },
  { id: 'remote-set-url', area: 'remotes', title: '修改远端地址', risk: 'reversible', undoable: false, params: [{ name: 'name', type: 'string', required: true }, { name: 'url', type: 'string', required: true }] },
  { id: 'remote-fetch', area: 'remotes', title: '获取远端更新', risk: 'remote', undoable: false, params: [{ name: 'remote', type: 'string' }, { name: 'prune', type: 'boolean' }] },
  { id: 'remote-pull', area: 'remotes', title: '拉取并合并', risk: 'remote', undoable: true, params: [{ name: 'remote', type: 'string' }, { name: 'branch', type: 'string' }, { name: 'mode', type: 'string' }, { name: 'autostash', type: 'boolean' }] },
  { id: 'remote-push', area: 'remotes', title: '推送到远端', risk: 'remote', undoable: false, params: [{ name: 'remote', type: 'string' }, { name: 'branch', type: 'string' }, { name: 'setUpstream', type: 'boolean' }, { name: 'forceWithLease', type: 'boolean' }, { name: 'tags', type: 'boolean' }, { name: 'delete', type: 'boolean' }] },
  { id: 'tag-create', area: 'tags', title: '新建标签', risk: 'reversible', undoable: true, params: [{ name: 'name', type: 'string', required: true }, { name: 'target', type: 'string' }, { name: 'message', type: 'string' }, { name: 'force', type: 'boolean' }] },
  { id: 'tag-delete', area: 'tags', title: '删除标签', risk: 'destructive', undoable: true, params: [{ name: 'name', type: 'string', required: true }, { name: 'remoteName', type: 'string' }] },
  { id: 'tag-push', area: 'tags', title: '推送标签', risk: 'remote', undoable: false, params: [{ name: 'name', type: 'string', required: true }, { name: 'remote', type: 'string' }] },
  { id: 'stash-push', area: 'stash', title: '放进暂存箱', risk: 'reversible', undoable: true, params: [{ name: 'message', type: 'string' }, { name: 'includeUntracked', type: 'boolean' }, { name: 'stagedOnly', type: 'boolean' }] },
  { id: 'stash-apply', area: 'stash', title: '取出暂存内容', risk: 'reversible', undoable: false, params: [{ name: 'index', type: 'number' }, { name: 'pop', type: 'boolean' }] },
  { id: 'stash-drop', area: 'stash', title: '删除暂存', risk: 'destructive', undoable: true, params: [{ name: 'index', type: 'number' }] },
  { id: 'conflict-resolve', area: 'conflicts', title: '解决冲突', risk: 'reversible', undoable: false, params: [{ name: 'path', type: 'string', required: true }, { name: 'strategy', type: 'string', required: true }, { name: 'content', type: 'string' }] },
  { id: 'conflict-mark-resolved', area: 'conflicts', title: '标记冲突已解决', risk: 'reversible', undoable: false, params: [{ name: 'path', type: 'string', required: true }] },
  { id: 'rebase-interactive', area: 'advanced', title: '交互式变基', risk: 'reversible', undoable: true, params: [{ name: 'base', type: 'string', required: true }, { name: 'steps', type: 'paths', required: true }] },
  { id: 'worktree-add', area: 'advanced', title: '添加工作树', risk: 'reversible', undoable: true, params: [{ name: 'path', type: 'string', required: true }, { name: 'branch', type: 'string' }, { name: 'newBranch', type: 'string' }, { name: 'commitish', type: 'string' }] },
  { id: 'worktree-remove', area: 'advanced', title: '移除工作树', risk: 'destructive', undoable: false, params: [{ name: 'path', type: 'string', required: true }, { name: 'force', type: 'boolean' }] },
  { id: 'worktree-prune', area: 'advanced', title: '清理失效工作树', risk: 'destructive', undoable: false },
  { id: 'submodule-update', area: 'advanced', title: '更新子模块', risk: 'reversible', undoable: false, params: [{ name: 'init', type: 'boolean' }, { name: 'recursive', type: 'boolean' }, { name: 'path', type: 'string' }] },
  { id: 'submodule-sync', area: 'advanced', title: '同步子模块地址', risk: 'reversible', undoable: false, params: [{ name: 'recursive', type: 'boolean' }] },
  { id: 'submodule-add', area: 'advanced', title: '添加子模块', risk: 'reversible', undoable: false, params: [{ name: 'url', type: 'string', required: true }, { name: 'path', type: 'string', required: true }] },
  { id: 'bisect-start', area: 'advanced', title: '开始二分查找', risk: 'reversible', undoable: true, params: [{ name: 'bad', type: 'string' }, { name: 'good', type: 'string' }] },
  { id: 'bisect-mark', area: 'advanced', title: '标记二分结果', risk: 'reversible', undoable: false, params: [{ name: 'term', type: 'string', required: true }] },
  { id: 'bisect-reset', area: 'advanced', title: '结束二分查找', risk: 'reversible', undoable: false },
  { id: 'undo-last', area: 'maintenance', title: '撤销上一步', description: '撤销最近一次可撤销的操作', risk: 'reversible', undoable: false, params: [{ name: 'opId', type: 'string', label: '操作记录' }] },
  { id: 'stage-lines', area: 'working', title: '暂存所选行', description: '按行暂存或取消暂存工作区/暂存区改动，可撤销', risk: 'reversible', undoable: true, params: [{ name: 'path', type: 'string', required: true, label: '文件' }, { name: 'hunkIndex', type: 'number', required: true, label: '代码块索引' }, { name: 'lines', type: 'paths', required: true, label: '行索引' }, { name: 'staged', type: 'boolean', label: '从暂存区取消' }] },
  { id: 'restore-file', area: 'working', title: '恢复文件到指定版本', description: '把文件恢复为指定提交的版本（all=true 同时覆盖暂存区与工作区）；恢复前保存救援快照，可撤销', risk: 'destructive', undoable: true, params: [{ name: 'path', type: 'string', required: true, label: '文件' }, { name: 'sha', type: 'string', required: true, label: '提交' }] },
];

export const ACTION_BY_ID: Record<string, ActionDef> = Object.fromEntries(ACTION_DEFS.map((a) => [a.id, a]));

/** 极简模式命令面板只暴露低风险常用动作。 */
export const SIMPLE_ACTION_IDS = ['save', 'remote-fetch', 'remote-pull', 'remote-push', 'undo-save', 'branch-create', 'stash-push', 'undo-last'] as const;
