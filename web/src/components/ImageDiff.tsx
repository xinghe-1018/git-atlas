import { useEffect, useState } from 'react';
import { api } from '../api';

export interface ImageDiffInfo {
  repo: string;
  oldSha?: string | null;
  newSha: string;
  path: string;
  oldPath?: string | null;
  binary: boolean;
  /** True when the file was deleted on the new side (then the new blob does not exist). */
  deleted?: boolean;
}

function shortSha(sha?: string | null): string {
  return sha ? sha.slice(0, 7) : '';
}

/**
 * Side-by-side image diff used by DiffView when a binary diff is an image.
 * Loads blobs through api.blobUrl(repo, sha, path); missing old blob shows "新增图片",
 * and decode/load errors fall back to a readable text placeholder.
 */
export function ImageDiff({ repo, oldSha, newSha, path, oldPath, deleted }: ImageDiffInfo) {
  const oldUrl = oldSha ? api.blobUrl(repo, oldSha, oldPath || path) : null;
  const newUrl = deleted ? null : (newSha ? api.blobUrl(repo, newSha, path) : null);
  const [oldErr, setOldErr] = useState(false);
  const [newErr, setNewErr] = useState(false);

  useEffect(() => {
    setOldErr(false);
    setNewErr(false);
  }, [oldUrl, newUrl]);

  if ((oldUrl && oldErr) || (newUrl && newErr)) {
    return <div className="diff-empty">图片无法加载，无法以文本方式显示该二进制差异。</div>;
  }

  const oldLabel = oldUrl ? '旧版本 · ' + shortSha(oldSha) : deleted ? '旧版本' : '旧版本';
  const newLabel = deleted ? '已删除' : '当前版本 · ' + shortSha(newSha);

  return (
    <div className="imgdiff">
      <div className="imgdiff__pane">
        <div className="imgdiff__label"><span>旧版本</span>{oldSha && <span className="imgdiff__sha">{shortSha(oldSha)}</span>}</div>
        <div className="imgdiff__frame">
          {oldUrl ? (
            <img className="imgdiff__img" src={oldUrl} alt={'旧版本 ' + (oldPath || path)} loading="lazy" onError={() => setOldErr(true)} />
          ) : (
            <div className="imgdiff__ph">{deleted ? '旧版本' : '新增图片'}</div>
          )}
        </div>
        {oldUrl && oldPath && oldPath !== path && <div className="imgdiff__path" title={oldPath}>{oldPath}</div>}
      </div>
      <div className="imgdiff__pane">
        <div className="imgdiff__label"><span>{deleted ? '当前版本' : '当前版本'}</span>{deleted ? <span className="imgdiff__sha">已删除</span> : <span className="imgdiff__sha">{shortSha(newSha)}</span>}</div>
        <div className="imgdiff__frame">
          {newUrl ? (
            <img className="imgdiff__img" src={newUrl} alt={'当前版本 ' + path} loading="lazy" onError={() => setNewErr(true)} />
          ) : (
            <div className="imgdiff__ph">{deleted ? '已删除' : '新增图片'}</div>
          )}
        </div>
        {!deleted && <div className="imgdiff__path" title={path}>{path}</div>}
      </div>
    </div>
  );
}

export default ImageDiff;
