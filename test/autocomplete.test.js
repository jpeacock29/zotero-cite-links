// Run with: node --test test/*.test.js
const test = require('node:test');
const assert = require('node:assert');
const { T } = require('./_stub');
const { startFakeZotero, localItem } = require('./_fake-zotero');
const { suggestQuery, looksLikeCode, rankSuggestions, fromLocalItem, fromCsl, describeSuggestion, CitekeySuggest, ZoteroClient } = T;

test('trigger: @ plus 2+ characters after a boundary, not in emails', () => {
  assert.strictEqual(suggestQuery('as argued by @Sl'), 'Sl');
  assert.strictEqual(suggestQuery('[@Slade20'), 'Slade20');
  assert.strictEqual(suggestQuery('[@Gifford, p. 3; @Ch'), 'Ch');
  assert.strictEqual(suggestQuery('@Wi'), 'Wi');
  assert.strictEqual(suggestQuery('as argued by @S'), null);
  assert.strictEqual(suggestQuery('someone@example'), null);
  assert.strictEqual(suggestQuery('@Slade2018 and more'), null);
});

test('ranking: exact, prefix, contains, then other matches; deduped', () => {
  const s = (citekey) => ({ citekey });
  const out = rankSuggestions('slade', [s('Jones2020'), s('ReSlade2019'), s('Slade2018'), s('slade'), s('Slade2018')]);
  assert.deepStrictEqual(out.map((x) => x.citekey), ['slade', 'Slade2018', 'ReSlade2019', 'Jones2020']);
});

test('item shapes from the local API and Better BibTeX', () => {
  assert.deepStrictEqual(
    fromLocalItem({ meta: { parsedDate: '2018-06' }, data: { citationKey: 'Slade2018', title: 'If you build it',
      creators: [{ lastName: 'Slade' }] } }),
    { citekey: 'Slade2018', title: 'If you build it', authors: ['Slade'], year: '2018' }
  );
  assert.deepStrictEqual(
    fromCsl({ citekey: 'Chong2024', title: 'On-Site', author: [{ family: 'Chong' }, { family: 'Leung' }, { family: 'F' }],
      issued: { 'date-parts': [[2024, 3, 6]] } }),
    { citekey: 'Chong2024', title: 'On-Site', authors: ['Chong', 'Leung', 'F'], year: '2024' }
  );
  assert.strictEqual(describeSuggestion({ authors: ['Chong', 'Leung', 'F'], year: '2024', title: 'On-Site' }), 'Chong et al. 2024 — On-Site');
  assert.strictEqual(describeSuggestion({ authors: ['A', 'B'], year: '', title: '' }), 'A & B');
});

const LIBS = { 'users/0': [], 'groups/7': [
  localItem('AAAAAAA1', 'ReSlade2019', { title: 'Other', lastName: 'Slade' }),
  localItem('AAAAAAA2', 'Slade2018', { title: 'If you build it', lastName: 'Slade' }),
  { key: 'AAAAAAA3', data: { title: 'No key, by Slade', creators: [{ lastName: 'Slade' }] }, links: {} },
] };
const BBT_SEARCH = [{ citekey: 'Slade2018', title: 'If you build it', author: [{ family: 'Slade' }], issued: { 'date-parts': [[2018]] } }];

test('suggestions from the local API (all libraries at once), best match first, cached', async () => {
  const z = await startFakeZotero({ libs: LIBS });
  try {
    const c = new ZoteroClient(() => z.port);
    const out = await c.searchCitekeys('Slade');
    assert.deepStrictEqual(out.map((x) => x.citekey), ['Slade2018', 'ReSlade2019']);
    const before = z.log.length;
    await c.searchCitekeys('Slade');
    assert.strictEqual(z.log.length, before, 'second identical query is served from cache');
  } finally { z.close(); }
});

test('suggestions fall back to Better BibTeX when the local API is off or has no keys', async () => {
  for (const opts of [{ localApi: false }, { localApi: true, libs: { 'users/0': [] } }]) {
    const z = await startFakeZotero({ ...opts, bbt: { search: BBT_SEARCH } });
    try {
      const out = await new ZoteroClient(() => z.port).searchCitekeys('Slade');
      assert.deepStrictEqual(out.map((x) => x.citekey), ['Slade2018']);
    } finally { z.close(); }
  }
});

function suggestFor(line, searchCitekeys, linesAbove = []) {
  const plugin = { app: {}, settings: { autocomplete: true }, client: { searchCitekeys } };
  const all = [...linesAbove, line];
  const editor = {
    getLine: (i = all.length - 1) => all[i],
    replaceRange: (text, from, to) => { editor.inserted = { text, from, to }; },
  };
  return { sg: new CitekeySuggest(plugin), editor, plugin };
}

test('editor suggest: inserts the key, Tab accepts, setting turns it off', () => {
  const line = 'As shown [@Sla';
  const { sg, editor, plugin } = suggestFor(line);
  const ctx = sg.onTrigger({ line: 0, ch: line.length }, editor);
  assert.deepStrictEqual(ctx, { start: { line: 0, ch: 11 }, end: { line: 0, ch: 14 }, query: 'Sla' });
  sg.context = { ...ctx, editor };
  sg.selectSuggestion({ citekey: 'Slade2018' });
  assert.deepStrictEqual(editor.inserted, { text: 'Slade2018', from: { line: 0, ch: 11 }, to: { line: 0, ch: 14 } });

  let used = false;
  sg.suggestions = { useSelectedItem: () => { used = true; } };
  assert.strictEqual(sg.keys.Tab({}), false);
  assert.ok(used);

  plugin.settings.autocomplete = false;
  assert.strictEqual(sg.onTrigger({ line: 0, ch: line.length }, editor), null);
});

test('editor suggest: accepting mid-key replaces the whole key', () => {
  const line = 'see @Slde2018, p. 4';
  const { sg, editor } = suggestFor(line);
  const ctx = sg.onTrigger({ line: 0, ch: 7 }, editor); // cursor after "@Sl"
  assert.deepStrictEqual(ctx, { start: { line: 0, ch: 5 }, end: { line: 0, ch: 13 }, query: 'Sl' });
  sg.context = { ...ctx, editor };
  sg.selectSuggestion({ citekey: 'Slade2018' });
  assert.strictEqual(line.slice(0, 5) + editor.inserted.text + line.slice(13), 'see @Slade2018, p. 4');
});

test('editor suggest: rapid typing makes one search; every caller gets its results', async () => {
  const calls = [];
  const { sg } = suggestFor('', async (q) => { calls.push(q); return [{ citekey: `${q}-result` }]; });
  const [a, b, c] = await Promise.all(['Sl', 'Sla', 'Slad'].map((query) => sg.getSuggestions({ query })));
  assert.deepStrictEqual(calls, ['Slad']);
  for (const r of [a, b, c]) assert.deepStrictEqual(r, [{ citekey: 'Slad-result' }]);
});

test('Zotero not running yet: empty results are not cached', async () => {
  let port = 1; // nothing listens on port 1
  const c = new ZoteroClient(() => port);
  assert.deepStrictEqual(await c.searchCitekeys('Slade'), []);
  const z = await startFakeZotero({ libs: LIBS });
  try {
    port = z.port;
    assert.deepStrictEqual((await c.searchCitekeys('Slade')).map((x) => x.citekey), ['Slade2018', 'ReSlade2019']);
  } finally { z.close(); }
});

test('cached results expire', async () => {
  const z = await startFakeZotero({ libs: LIBS });
  try {
    const c = new ZoteroClient(() => z.port);
    c.suggestCache.set('Slade', { at: 0, ranked: [{ citekey: 'Stale' }] });
    assert.deepStrictEqual((await c.searchCitekeys('Slade')).map((x) => x.citekey), ['Slade2018', 'ReSlade2019']);
  } finally { z.close(); }
});

test('Zotero 8: suggestions for a key that matches no title or author', async () => {
  const z = await startFakeZotero({ zoteroVersion: 8, libs: LIBS });
  try {
    // Both keys contain "slade20"; the prefix match ranks first.
    const out = await new ZoteroClient(() => z.port).searchCitekeys('Slade20');
    assert.deepStrictEqual(out.map((x) => x.citekey), ['Slade2018', 'ReSlade2019']);
    assert.ok(z.log.some((l) => l.includes('qmode=everything')));
  } finally { z.close(); }
});

test('editor suggest: punctuation after the cursor is kept', () => {
  for (const [line, keep] of [['as noted by @Sla.', '.'], ['see @Sla: it', ': it']]) {
    const { sg, editor } = suggestFor(line);
    const at = line.indexOf('Sla') + 3;
    const ctx = sg.onTrigger({ line: 0, ch: at }, editor);
    assert.strictEqual(ctx.end.ch, at);
    assert.strictEqual(line.slice(ctx.end.ch), keep);
  }
});

test('editor suggest: a slow older search finishing last does not overwrite newer results', async () => {
  let releaseA;
  const { sg } = suggestFor('', (q) => (q === 'Sl'
    ? new Promise((r) => { releaseA = () => r([{ citekey: 'old' }]); })
    : Promise.resolve([{ citekey: 'new' }])));
  const a = sg.getSuggestions({ query: 'Sl' });
  await new Promise((r) => setTimeout(r, 200)); // A's search starts and hangs
  const b = await sg.getSuggestions({ query: 'Sla' });
  assert.deepStrictEqual(b, [{ citekey: 'new' }]);
  assert.deepStrictEqual(await a, [{ citekey: 'new' }], 'the older caller was answered with the newer results');
  releaseA();
  await new Promise((r) => setImmediate(r));
  assert.deepStrictEqual(sg.lastResults, [{ citekey: 'new' }]);
});

test('no suggestions in inline code or fenced code blocks', () => {
  assert.ok(looksLikeCode([], 'see `[@Sla'));
  assert.ok(!looksLikeCode([], 'see `code` then [@Sla'));
  assert.ok(looksLikeCode(['text', '```js', 'x = 1'], '[@Sla'));
  assert.ok(!looksLikeCode(['```', 'x', '```'], '[@Sla'));
  assert.ok(looksLikeCode(['~~~'], '@Sla'));

  const inSpan = suggestFor('see `[@Sla', null);
  assert.strictEqual(inSpan.sg.onTrigger({ line: 0, ch: 10 }, inSpan.editor), null);
  const inFence = suggestFor('[@Sla', null, ['```']);
  assert.strictEqual(inFence.sg.onTrigger({ line: 1, ch: 5 }, inFence.editor), null);
  const afterFence = suggestFor('[@Sla', null, ['```', 'code', '```']);
  assert.strictEqual(afterFence.sg.onTrigger({ line: 3, ch: 5 }, afterFence.editor).query, 'Sla');
});
