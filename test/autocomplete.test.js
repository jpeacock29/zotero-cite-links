// Run with: node --test test/*.test.js
const Module = require('module');
const path = require('path');
const http = require('http');
const realLoad = Module._load;
class FakeEditorSuggest {
  constructor(app) {
    this.app = app;
    this.keys = {};
    this.scope = { register: (mods, key, fn) => { this.keys[key] = fn; } };
  }
  setInstructions(i) { this.instructions = i; }
  close() { this.closed = true; }
}
Module._load = function (request, ...rest) {
  if (request === 'obsidian') {
    return { Plugin: class {}, PluginSettingTab: class {}, EditorSuggest: FakeEditorSuggest, Platform: {}, Notice: class {} };
  }
  if (request.startsWith('@codemirror/')) return {};
  return realLoad.call(this, request, ...rest);
};
const ZCL = require(path.join(__dirname, '..', 'main.js'));
const { suggestQuery, rankSuggestions, fromLocalItem, fromCsl, describeSuggestion, CitekeySuggest } = ZCL._test;
const test = require('node:test');
const assert = require('node:assert');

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

function fakeZotero({ localApi }) {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://x');
      const json = (code, body) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
      if (req.method === 'POST' && u.pathname === '/better-bibtex/json-rpc') {
        return json(200, { jsonrpc: '2.0', id: 1, result: [
          { citekey: 'Slade2018', title: 'If you build it', author: [{ family: 'Slade' }], issued: { 'date-parts': [[2018]] } },
        ] });
      }
      if (!localApi) return json(403, 'Local API is not enabled');
      if (u.pathname === '/api/users/0/groups') return json(200, [{ id: 7 }]);
      if (u.pathname === '/api/users/0/items/top') return json(200, []);
      if (u.pathname === '/api/groups/7/items/top') {
        return json(200, [
          { data: { citationKey: 'ReSlade2019', title: 'Other' } },
          { data: { citationKey: 'Slade2018', title: 'If you build it', creators: [{ lastName: 'Slade' }], date: '2018' } },
          { data: { title: 'No key' } },
        ]);
      }
      json(404, 'No endpoint found');
    });
    srv.listen(0, '127.0.0.1', () => resolve(srv));
  });
}

async function pluginOn(srv) {
  const p = new ZCL();
  p.settings = { zoteroPort: srv.address().port, modifier: 'mod', autocomplete: true };
  return p;
}

test('suggestions from the local API, best match first', async () => {
  const srv = await fakeZotero({ localApi: true });
  try {
    const out = await (await pluginOn(srv)).searchCitekeys('Slade');
    assert.deepStrictEqual(out.map((x) => x.citekey), ['Slade2018', 'ReSlade2019']);
  } finally { srv.close(); }
});

test('suggestions fall back to Better BibTeX when the local API is off', async () => {
  const srv = await fakeZotero({ localApi: false });
  try {
    const out = await (await pluginOn(srv)).searchCitekeys('Slade');
    assert.deepStrictEqual(out.map((x) => x.citekey), ['Slade2018']);
  } finally { srv.close(); }
});

test('editor suggest: triggers, inserts the key, Tab accepts, setting turns it off', async () => {
  const plugin = { app: {}, settings: { autocomplete: true } };
  const sg = new CitekeySuggest(plugin);
  const line = 'As shown [@Sla';
  const editor = {
    getLine: () => line,
    replaceRange: (text, from, to) => { editor.inserted = { text, from, to }; },
  };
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
