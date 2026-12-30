import {
  Archive, ChevronRight, FileDiff, FolderOpen, GitBranch, GitMerge, LayoutGrid, ScrollText, Settings2, Tag, Wrench,
} from 'lucide-react';
import type { ViewKey } from '../../view-types';
import { SmLogo } from './SmLogo';
import type { SimpleViewProps } from './shared';

type MoreCard = { view: ViewKey; label: string; icon: typeof GitBranch; tone: string };

const CARDS: MoreCard[] = [
  { view: 'branches', label: '分支和版本', icon: GitBranch, tone: 'blue' },
  { view: 'tags', label: '标签', icon: Tag, tone: 'amber' },
  { view: 'stash', label: '暂存箱', icon: Archive, tone: 'purple' },
  { view: 'working', label: '文件的详细改动', icon: FileDiff, tone: 'green' },
  { view: 'conflicts', label: '冲突解决', icon: GitMerge, tone: 'red' },
  { view: 'tools', label: '高级工具', icon: Wrench, tone: 'blue' },
  { view: 'journal', label: '操作记录', icon: ScrollText, tone: 'purple' },
];

export function SimpleMoreView({ info, openPro, onSwitchRepo }: SimpleViewProps & { onSwitchRepo: () => void }) {
  return (
    <div className="sm-page">
      <div className="sm-page__head">
        <h1 className="sm-title">更多功能</h1>
      </div>

      <div className="sm-more-grid">
        <button type="button" className="sm-more-card sm-more-card--settings" onClick={onSwitchRepo}>
          <span className="sm-more-card__icon sm-more-card__icon--settings"><FolderOpen size={28} /></span>
          <span className="sm-more-card__text">
            <span className="sm-more-card__label">切换项目</span>
          </span>
          <ChevronRight size={26} className="sm-more-card__chev" />
        </button>
        {CARDS.map((c) => {
          const Icon = c.icon;
          return (
            <button key={c.view} type="button" className="sm-more-card" onClick={() => openPro(c.view)}>
              <span className={'sm-more-card__icon sm-more-card__icon--' + c.tone}><Icon size={28} /></span>
              <span className="sm-more-card__text">
                <span className="sm-more-card__label">{c.label}</span>
              </span>
              <ChevronRight size={26} className="sm-more-card__chev" />
            </button>
          );
        })}
      </div>

      <section className="sm-card sm-more-pro">
        <div className="sm-more-pro__brand">
          <SmLogo size={40} id="sm-more-logo" />
          <h2 className="sm-more-pro__title">专业模式</h2>
        </div>
        <button type="button" className="sm-btn sm-btn--primary sm-btn--xl sm-btn--block" onClick={() => openPro('working')}>
          <Settings2 size={26} /> 进入专业模式
        </button>
      </section>

      <details className="sm-tech">
        <summary>技术细节</summary>
        <dl>
          <dt>项目文件夹</dt><dd>{info.path}</dd>
          <dt>当前版本</dt><dd>{info.branch || '未命名版本'}{info.headSha ? ' · ' + info.headSha.slice(0, 7) : ''}</dd>
          <dt>网上版本</dt><dd>{info.upstream || '还没有连接'}</dd>
          <dt>网上位置</dt><dd>{info.remotes.length === 0 ? '无' : info.remotes.map((r) => r.name + ' · ' + (r.pushUrl || r.fetchUrl)).join('； ')}</dd>
        </dl>
      </details>
      <div className="sm-more-foot" aria-hidden="true">
        <LayoutGrid size={16} /><span>GitAtlas</span>
      </div>
    </div>
  );
}
