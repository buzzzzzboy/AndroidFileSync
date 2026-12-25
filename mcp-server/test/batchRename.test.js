import { test } from 'node:test';
import assert from 'node:assert/strict';
import { globToRegExp, planBatchRename, splitName } from '../src/batchRename.js';

const f = (name, extra = {}) => ({ name, path: `/sdcard/P/${name}`, isDirectory: false, modified: '2026-03-04T10:00:00Z', ...extra });
const names = (r) => r.plan.map((p) => p.newName);

test('splitName handles extensions, dotfiles and folders', () => {
  assert.deepEqual(splitName('a.tar.gz'), { stem: 'a.tar', ext: '.gz' });
  assert.deepEqual(splitName('.nomedia'), { stem: '.nomedia', ext: '' });
  assert.deepEqual(splitName('README'), { stem: 'README', ext: '' });
  assert.deepEqual(splitName('v1.2', true), { stem: 'v1.2', ext: '' });
});

test('globToRegExp is case-insensitive and anchored', () => {
  assert.ok(globToRegExp('*.jpg').test('A.JPG'));
  assert.ok(!globToRegExp('*.jpg').test('a.jpg.txt'));
  assert.ok(globToRegExp('IMG_????.*').test('IMG_0001.png'));
  assert.ok(globToRegExp('a+b(1).txt').test('a+b(1).txt'));
});

test('numbering pads to the item count and sorts naturally', () => {
  const items = Array.from({ length: 12 }, (_, i) => f(`img${i + 1}.jpg`));
  const r = planBatchRename(items, { template: 'Trip_{n}{ext}' });
  assert.equal(r.errors.length, 0);
  assert.deepEqual(names(r).slice(0, 3), ['Trip_01.jpg', 'Trip_02.jpg', 'Trip_03.jpg']);
  assert.equal(r.plan[1].oldName, 'img2.jpg'); // natural order, not img10
});

test('sort by modified date, start and pad', () => {
  const r = planBatchRename(
    [f('b.jpg', { modified: '2026-01-01T00:00:00Z' }), f('a.jpg', { modified: '2026-02-01T00:00:00Z' })],
    { template: '{n}_{name}{ext}', sort: 'modified', start: 7, pad: 3 },
  );
  assert.deepEqual(names(r), ['007_b.jpg', '008_a.jpg']);
});

test('find/replace (plain and regex), extension, case, date and parent', () => {
  assert.deepEqual(names(planBatchRename([f('My Photo (1).JPEG')], { find: ' ', replace: '_' })), ['My_Photo_(1).JPEG']);
  assert.deepEqual(names(planBatchRename([f('a.b.txt')], { find: '.', replace: '-' })), ['a-b.txt']);
  assert.deepEqual(
    names(planBatchRename([f('IMG_20260304_101500.jpg')], { find: '^IMG_(\\d{4})(\\d{2})(\\d{2})_.*$', replace: '$1-$2-$3', regex: true })),
    ['2026-03-04.jpg'],
  );
  assert.deepEqual(names(planBatchRename([f('Photo.JPEG')], { extension: '.jpg', letterCase: 'lower' })), ['photo.jpg']);
  assert.deepEqual(names(planBatchRename([f('notes.txt')], { extension: '' })), ['notes']);
  assert.deepEqual(names(planBatchRename([f('x.jpg')], { template: '{parent}_{date}{ext}' })), ['P_2026-03-04.jpg']);
  assert.deepEqual(names(planBatchRename([f('Hello.TXT')], { find: 'hello', replace: 'bye', ignoreCase: true })), ['bye.TXT']);
});

test('folders keep dots in their names and ignore extension changes', () => {
  const r = planBatchRename([f('v1.2', { isDirectory: true })], { template: 'old_{name}{ext}', extension: 'zip' });
  assert.deepEqual(names(r), ['old_v1.2']);
});

test('unchanged items are marked and collide with nothing', () => {
  const r = planBatchRename([f('a.txt'), f('b.txt')], { find: 'zzz', replace: 'y' }, new Map([['/sdcard/P', new Set(['a.txt', 'b.txt'])]]));
  assert.equal(r.errors.length, 0);
  assert.ok(r.plan.every((p) => p.unchanged));
});

test('detects duplicate targets, chains and existing siblings', () => {
  let r = planBatchRename([f('a.txt'), f('b.txt')], { template: 'same{ext}' });
  assert.equal(r.errors.length, 2);
  assert.match(r.errors[0].error, /2 items would all be named "same\.txt"/);
  assert.equal(r.plan.length, 0);

  r = planBatchRename([f('a.txt'), f('b.txt')], { find: 'a', replace: 'b' });
  assert.match(r.errors[0].error, /itself being renamed/);

  r = planBatchRename([f('a.txt')], { template: 'c{ext}' }, new Map([['/sdcard/P', new Set(['a.txt', 'c.txt'])]]));
  assert.match(r.errors[0].error, /"c\.txt" already exists/);
});

test('invalid results are reported per item', () => {
  let r = planBatchRename([f('a.txt')], { find: 'a', replace: '' , template: '{name}' });
  assert.match(r.errors[0].error, /empty/);
  r = planBatchRename([f('a.txt')], { template: 'x/{name}' });
  assert.match(r.errors[0].error, /"\/"/);
  r = planBatchRename([f('a.txt', { modified: null })], { template: '{date}{ext}' });
  assert.match(r.errors[0].error, /date unknown/);
  assert.throws(() => planBatchRename([f('a')], { find: '(', regex: true }), /Invalid regular expression/);
});
