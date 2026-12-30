import test from 'node:test';
import assert from 'node:assert/strict';
import { diffWords, joinWordDiff, wordPartsForSide } from '../web/src/lib/wordDiff.ts';

test('pure replacement: highlights the changed word between shared text', () => {
  const parts = diffWords('hello world', 'hello there');
  assert.deepEqual(parts, [
    { type: 'same', text: 'hello ' },
    { type: 'del', text: 'world' },
    { type: 'add', text: 'there' },
  ]);
  assert.deepEqual(joinWordDiff(parts), { oldText: 'hello world', newText: 'hello there' });
});

test('common prefix and suffix are kept as single same spans', () => {
  const parts = diffWords('const value = oldName;', 'const value = newName;');
  assert.deepEqual(parts, [
    { type: 'same', text: 'const value = ' },
    { type: 'del', text: 'old' },
    { type: 'add', text: 'new' },
    { type: 'same', text: 'Name;' },
  ]);
});

test('common suffix survives an insertion', () => {
  const parts = diffWords('a b', 'a x b');
  assert.deepEqual(parts, [
    { type: 'same', text: 'a ' },
    { type: 'add', text: 'x ' },
    { type: 'same', text: 'b' },
  ]);
});

test('empty strings: both empty, added from empty, deleted to empty', () => {
  assert.deepEqual(diffWords('', ''), []);
  assert.deepEqual(diffWords('', 'abc'), [{ type: 'add', text: 'abc' }]);
  assert.deepEqual(diffWords('abc', ''), [{ type: 'del', text: 'abc' }]);
  assert.deepEqual(joinWordDiff(diffWords('', '新内容')), { oldText: '', newText: '新内容' });
});

test('Chinese text diffs at character granularity', () => {
  const parts = diffWords('今天天气很好', '今天天气不错');
  assert.deepEqual(parts, [
    { type: 'same', text: '今天天气' },
    { type: 'del', text: '很好' },
    { type: 'add', text: '不错' },
  ]);
  const parts2 = diffWords('提交历史搜索', '提交内容搜索');
  assert.deepEqual(parts2, [
    { type: 'same', text: '提交' },
    { type: 'del', text: '历史' },
    { type: 'add', text: '内容' },
    { type: 'same', text: '搜索' },
  ]);
});

test('mixed Chinese/ASCII insertion keeps the shared tail', () => {
  const parts = diffWords('恢复文件到版本', '恢复文件到当前版本');
  assert.deepEqual(parts, [
    { type: 'same', text: '恢复文件到' },
    { type: 'add', text: '当前' },
    { type: 'same', text: '版本' },
  ]);
});

test('identical non-empty text returns one same part and round-trips', () => {
  assert.deepEqual(diffWords('same text', 'same text'), [{ type: 'same', text: 'same text' }]);
  for (const [a, b] of [
    ['foo(bar, baz)', 'foo(qux, baz)'],
    ['line one\nline two', 'line one\nline 2'],
    ['', ''],
    ['x', 'y'],
  ]) {
    const parts = diffWords(a, b);
    assert.deepEqual(joinWordDiff(parts), { oldText: a, newText: b });
    for (let i = 0; i + 1 < parts.length; i++) assert.notEqual(parts[i].type, parts[i + 1].type);
  }
});

test('each side of a replacement renders only its own text', () => {
  const parts = diffWords('支持搜索。', '电脑上补充了一句。');
  assert.equal(wordPartsForSide(parts, 'del').map((p) => p.text).join(''), '支持搜索。');
  assert.equal(wordPartsForSide(parts, 'add').map((p) => p.text).join(''), '电脑上补充了一句。');
  const mixed = diffWords('const value = oldName;', 'const value = newName;');
  assert.deepEqual(wordPartsForSide(mixed, 'del'), [
    { type: 'same', text: 'const value = ' },
    { type: 'del', text: 'old' },
    { type: 'same', text: 'Name;' },
  ]);
  assert.deepEqual(wordPartsForSide(mixed, 'add'), [
    { type: 'same', text: 'const value = ' },
    { type: 'add', text: 'new' },
    { type: 'same', text: 'Name;' },
  ]);
});
