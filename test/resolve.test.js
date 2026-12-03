// Run with: node --test test/*.test.js
// ZoteroClient.resolve against a fake Zotero.
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert');
const { T } = require('./_stub');
const { startFakeZotero, localItem } = require('./_fake-zotero');

const client = (z) => new T.ZoteroClient(() => z.port);
const GIFFORD_ANNOTS = [
  { data: { itemType: 'annotation', annotationPageLabel: '93', annotationPosition: JSON.stringify({ pageIndex: 23 }) } },
  { data: { itemType: 'note' } },
];

test('local API: group-library item opens its best attachment, with annotations and file path', async () => {
  const z = await startFakeZotero({
    libs: { 'users/0': [], 'groups/7': [localItem('4NRHEZ3S', 'Gifford', { lastName: 'Gifford', attKey: 'YGTSGDFR', group: 7 })] },
    children: { YGTSGDFR: GIFFORD_ANNOTS },
    files: { YGTSGDFR: path.join(os.tmpdir(), 'Gifford.pdf') },
  });
  try {
    const r = await client(z).resolve('Gifford');
    assert.strictEqual(r.kind, 'open');
    assert.strictEqual(r.url, 'zotero://open-pdf/groups/7/items/YGTSGDFR');
    assert.strictEqual(r.filePath, path.join(os.tmpdir(), 'Gifford.pdf'));
    assert.strictEqual(r.isPdf, true);
    assert.strictEqual(T.computePageParam('93', { annotations: r.annotations }), '24');
  } finally { z.close(); }
});

test('local API on Zotero 8: key not in title/creator is found via qmode=everything', async () => {
  const z = await startFakeZotero({
    zoteroVersion: 8,
    libs: { 'users/0': [localItem('WRC7X926', 'slade2018ifyou', { title: 'If you build it', lastName: 'Slade', attKey: 'QFYWRY4L' })] },
  });
  try {
    const r = await client(z).resolve('slade2018ifyou');
    assert.strictEqual(r.url, 'zotero://open-pdf/library/items/QFYWRY4L');
    assert.ok(z.log.some((l) => l.includes('qmode=everything')));
  } finally { z.close(); }
});

test('local API: exact key only (Gifford2019 is not Gifford)', async () => {
  const z = await startFakeZotero({
    libs: { 'users/0': [localItem('DECOY001', 'Gifford2019', { lastName: 'Gifford', attKey: 'DECOYATT' })] },
  });
  try {
    assert.strictEqual((await client(z).resolve('Gifford')).kind, 'notFound');
  } finally { z.close(); }
});

test('local API: file not on this machine, or no attachment → select the item (issue #2)', async () => {
  const z = await startFakeZotero({
    libs: { 'users/0': [
      localItem('MISSING1', 'Missing2020', { title: 'Missing2020', attKey: 'NOFILE01', attSize: null }),
      localItem('NOATT001', 'NoAtt2020', { title: 'NoAtt2020' }),
    ] },
  });
  try {
    assert.deepStrictEqual(await client(z).resolve('Missing2020'),
      { kind: 'select', url: 'zotero://select/library/items/MISSING1', localApiDisabled: false });
    assert.strictEqual((await client(z).resolve('NoAtt2020')).url, 'zotero://select/library/items/NOATT001');
  } finally { z.close(); }
});

test('local API off → Better BibTeX: skips files gone from disk, flags localApiDisabled', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zcl-'));
  const present = path.join(dir, 'Smith 2020 (1).pdf');
  fs.writeFileSync(present, '%PDF');
  const z = await startFakeZotero({
    localApi: false,
    bbt: { attachments: { Smith2020: [
      { open: 'zotero://open-pdf/library/items/GONE0001', path: path.join(dir, 'Smith 2020.pdf') },
      { open: 'zotero://open-pdf/library/items/HERE0001', path: present },
    ] } },
  });
  try {
    const r = await client(z).resolve('Smith2020');
    assert.strictEqual(r.url, 'zotero://open-pdf/library/items/HERE0001');
    assert.strictEqual(r.localApiDisabled, true);
  } finally { z.close(); fs.rmSync(dir, { recursive: true }); }
});

test('Better BibTeX: no usable attachment → select by exact citekey match', async () => {
  const z = await startFakeZotero({
    localApi: false,
    bbt: { attachments: { Chong2024: [] }, search: [
      { citekey: 'Chong2024x', id: 'http://zotero.org/users/1/items/AAAAAAAA', title: 'decoy' },
      { citekey: 'Chong2024', id: 'http://zotero.org/groups/5071152/items/EYAJJYIK', title: 'On-Site' },
    ] },
  });
  try {
    assert.strictEqual((await client(z).resolve('Chong2024')).url, 'zotero://select/groups/5071152/items/EYAJJYIK');
  } finally { z.close(); }
});

test('not found anywhere, and Zotero unreachable', async () => {
  const z = await startFakeZotero({ localApi: false });
  try {
    assert.strictEqual((await client(z).resolve('NoSuchKey2099')).kind, 'notFound');
  } finally { z.close(); }
  assert.deepStrictEqual(await new T.ZoteroClient(() => 1).resolve('Gifford'), { kind: 'unreachable' });
});

test('unsafe values from Zotero never reach a URL', async () => {
  const z = await startFakeZotero({
    libs: { 'users/0': [localItem('BAD/KEY!', 'Evil2020', { title: 'Evil2020', attKey: 'AAAAAAAA' })] },
  });
  try {
    assert.strictEqual((await client(z).resolve('Evil2020')).kind, 'notFound');
  } finally { z.close(); }
  assert.ok(T.SAFE_ZOTERO_URL.test('zotero://open-pdf/groups/7/items/YGTSGDFR?page=24'));
  assert.ok(!T.SAFE_ZOTERO_URL.test('javascript:alert(1)'));
  assert.ok(!T.SAFE_ZOTERO_URL.test('zotero://open-pdf/library/items/../../x'));
});

test('refresh reports which source is in use, or why none is', async () => {
  const z = await startFakeZotero({ localApi: false, bbt: { groups: [] } });
  try {
    assert.strictEqual((await client(z).refreshLibraries()).bbt.length, 1); // BBT answered
  } finally { z.close(); }
  const off = await startFakeZotero({ localApi: false });
  // No BBT on this fake: make user.groups fail.
  try {
    const c = client(off);
    c.refreshBbtLibraries = async () => false;
    assert.deepStrictEqual(await c.refreshLibraries(), { local: null, localStatus: 'disabled', bbt: null });
  } finally { off.close(); }
});
