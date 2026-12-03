// Run with: node --test test/*.test.js
// Stubs the Obsidian/CodeMirror modules so main.js can be loaded outside Obsidian.
const Module = require('module');
const path = require('path');
const realLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === 'obsidian') return { Plugin: class {}, PluginSettingTab: class {}, EditorSuggest: class {}, Platform: {} };
  if (request.startsWith('@codemirror/')) return {};
  return realLoad.call(this, request, ...rest);
};
const { pickAttachment, isSupplementary } = require(path.join(__dirname, '..', 'main.js'))._test;
const test = require('node:test');
const assert = require('node:assert');

const att = (key, p, annotations) => ({
  open: `zotero://open-pdf/library/items/${key}`,
  path: p,
  ...(annotations ? { annotations } : {}),
});
const NOTE = [{ annotationPageLabel: '5', annotationPosition: { pageIndex: 9 } }];

test('skips attachments whose file is not local (issue #2)', () => {
  assert.strictEqual(pickAttachment([att('A', null)]), null);
  assert.strictEqual(pickAttachment([att('A', null), att('B', '/z/Smith 2020.pdf')]).open.endsWith('/B'), true);
});

test('handles empty and non-array results', () => {
  assert.strictEqual(pickAttachment([]), null);
  assert.strictEqual(pickAttachment(null), null);
  assert.strictEqual(pickAttachment([null, {}]), null);
});

test('prefers the article over supplementary material listed first', () => {
  const r = pickAttachment([
    att('SI', '/z/Smith - 2020 - Supplementary Information.pdf'),
    att('MAIN', '/z/Smith - 2020 - Cage-free housing.pdf'),
  ]);
  assert.ok(r.open.endsWith('/MAIN'));
});

test('prefers the annotated copy', () => {
  const r = pickAttachment([att('A', '/z/Smith 2020.pdf'), att('B', '/z/Smith 2020 (1).pdf', NOTE)]);
  assert.ok(r.open.endsWith('/B'));
});

test('prefers a PDF over a snapshot or EPUB', () => {
  const r = pickAttachment([att('H', '/z/Snapshot.html'), att('P', '/z/Smith 2020.pdf')]);
  assert.ok(r.open.endsWith('/P'));
});

test('keeps Zotero order when nothing distinguishes them', () => {
  const r = pickAttachment([att('A', '/z/a.pdf'), att('B', '/z/b.pdf')]);
  assert.ok(r.open.endsWith('/A'));
});

test('Windows paths work', () => {
  const r = pickAttachment([att('SI', 'C:\\Zotero\\storage\\X\\mmc1.pdf'), att('MAIN', 'C:\\Zotero\\storage\\Y\\Smith.pdf')]);
  assert.ok(r.open.endsWith('/MAIN'));
});

test('supplementary filename patterns', () => {
  for (const f of ['Supplementary Information.pdf', 'smith_suppl.pdf', 'SI.pdf', 'Smith 2020 SI.pdf',
    'mmc1.pdf', '41586_2020_ESM.pdf', 'Appendix A.pdf', 'supp.pdf',
    'Supplements_Estimating_the_effect_of_introducing_modern_plant_based_analogs_in_restaurants.pdf']) {
    assert.ok(isSupplementary('/z/' + f), f);
  }
  for (const f of ['Smith 2020 - Suppression of appetite.pdf', 'Support for cage-free.pdf',
    'Esmail 2019.pdf', 'Simons 2021.pdf', 'Physics.pdf']) {
    assert.ok(!isSupplementary('/z/' + f), f);
  }
});
