// Run with: node --test test/*.test.js
// The plugin's openCitation: what gets opened and what the user is told.
const test = require('node:test');
const assert = require('node:assert');
const { notices, makePlugin } = require('./_stub');
const { startFakeZotero, localItem } = require('./_fake-zotero');

const opened = [];
global.window = { open: (u) => opened.push(u) };
const reset = () => { opened.length = 0; notices.length = 0; };

test('found: opens the page-corrected URL', async () => {
  reset();
  const z = await startFakeZotero({
    libs: { 'users/0': [localItem('4NRHEZ3S', 'Gifford', { lastName: 'Gifford', attKey: 'YGTSGDFR' })] },
    children: { YGTSGDFR: [{ data: { itemType: 'annotation', annotationPageLabel: '93',
      annotationPosition: JSON.stringify({ pageIndex: 23 }) } }] },
  });
  try {
    const p = await makePlugin(z.port);
    await p.openCitation('Gifford', '93');
    assert.deepStrictEqual(opened, ['zotero://open-pdf/library/items/YGTSGDFR?page=24']);
  } finally { z.close(); }
});

test('page from the PDF itself when no annotation is on that page', async () => {
  const p = await makePlugin(1);
  p.pdfPageInfo = async () => ({ numPages: 10, labels: null, textOffset: 427 });
  const r = { url: 'zotero://open-pdf/library/items/QFYWRY4L', annotations: [], isPdf: true, filePath: '/x/Slade.pdf' };
  assert.strictEqual(await p.withPage(r, '433'), 'zotero://open-pdf/library/items/QFYWRY4L?page=6');
  assert.strictEqual(await p.withPage({ ...r, isPdf: false }, '433'), 'zotero://open-pdf/library/items/QFYWRY4L?page=433');
  assert.strictEqual(await p.withPage(r, null), 'zotero://open-pdf/library/items/QFYWRY4L');
});

test('not found: notice, nothing opened', async () => {
  reset();
  const z = await startFakeZotero();
  try {
    await (await makePlugin(z.port)).openCitation('NoSuchKey2099', null);
    assert.deepStrictEqual(opened, []);
    assert.deepStrictEqual(notices, ['Zotero Cite Links: citation key @NoSuchKey2099 not found in Zotero.']);
  } finally { z.close(); }
});

test('unreachable: notice names the port only when it is not the default', async () => {
  reset();
  // These tests assume nothing listens on port 1.
  await (await makePlugin(1)).openCitation('Gifford', null);
  assert.deepStrictEqual(opened, []);
  assert.match(notices[0], /couldn't reach Zotero on port 1 \(set in this plugin's settings\)/);
  const p = await makePlugin(23119);
  assert.strictEqual(p.unreachableMessage(), "couldn't reach Zotero. Is it running?");
});

test('local API off: one-time tip, remembered across sessions', async () => {
  reset();
  const z = await startFakeZotero({ localApi: false });
  try {
    const p = await makePlugin(z.port);
    await p.openCitation('NoSuchKey2099', null);
    await p.openCitation('NoSuchKey2099', null);
    assert.strictEqual(notices.filter((n) => n.includes('local API is off')).length, 1);
    assert.strictEqual(p.savedData.localApiHintShown, true);
  } finally { z.close(); }
});

test('an unexpected error becomes a notice, not an unhandled rejection', async () => {
  reset();
  const p = await makePlugin(1);
  p.client.resolve = async () => { throw new Error('boom'); };
  const orig = console.error;
  console.error = () => {};
  try {
    assert.strictEqual(await p.openCitation('Gifford', null), null);
  } finally { console.error = orig; }
  assert.match(notices[0], /couldn't open @Gifford/);
});

test('a PDF that fails to read is remembered, not re-read on every click', async () => {
  const fs = require('fs'); const os = require('os'); const path = require('path');
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'zcl-')), 'bad.pdf');
  fs.writeFileSync(file, 'not a pdf');
  const p = await makePlugin(1);
  let reads = 0;
  p.pdfjs = { getDocument: () => { reads++; return { promise: Promise.reject(new Error('bad PDF')), destroy() {} }; } };
  assert.deepStrictEqual(await p.pdfPageInfo(file), {});
  assert.deepStrictEqual(await p.pdfPageInfo(file), {});
  assert.strictEqual(reads, 1);
  fs.rmSync(path.dirname(file), { recursive: true });
});
