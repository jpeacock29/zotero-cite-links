// Run with: node --test test/*.test.js
// Exercises the local-API path against a fake Zotero HTTP server.
const Module = require('module');
const path = require('path');
const http = require('http');
const notices = [];
const realLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === 'obsidian') {
    return {
      Plugin: class {}, PluginSettingTab: class {}, EditorSuggest: class {}, Platform: {},
      Notice: class { constructor(msg) { notices.push(msg); } },
    };
  }
  if (request.startsWith('@codemirror/')) return {};
  return realLoad.call(this, request, ...rest);
};
const ZCL = require(path.join(__dirname, '..', 'main.js'));
const { computePageParam, toPageAnnotations } = ZCL._test;
const test = require('node:test');
const assert = require('node:assert');

const GROUP = 5071152;
const att = (key, size) => ({
  href: `http://localhost:23119/api/groups/${GROUP}/items/${key}`,
  type: 'application/json',
  attachmentType: 'application/pdf',
  ...(size == null ? {} : { attachmentSize: size }),
});
const ITEMS = {
  Gifford: [
    { key: 'DECOY001', data: { citationKey: 'Gifford2019' }, links: { attachment: att('DECOYATT', 1) } },
    { key: '4NRHEZ3S', data: { citationKey: 'Gifford' }, links: { attachment: att('YGTSGDFR', 1234) } },
  ],
  Missing2020: [{ key: 'MISSING1', data: { citationKey: 'Missing2020' }, links: { attachment: att('NOFILE01') } }],
  NoAtt2020: [{ key: 'NOATT001', data: { citationKey: 'NoAtt2020' }, links: {} }],
};
const CHILDREN = {
  YGTSGDFR: [
    { data: { itemType: 'annotation', annotationPageLabel: '93',
      annotationPosition: JSON.stringify({ pageIndex: 23, rects: [] }) } },
    { data: { itemType: 'note' } },
  ],
};

function fakeZotero(mode) {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://x');
      const send = (code, body) => {
        res.writeHead(code, { 'Content-Type': 'application/json' });
        res.end(typeof body === 'string' ? body : JSON.stringify(body));
      };
      if (mode === 'disabled' && u.pathname.startsWith('/api/')) return send(403, 'Local API is not enabled');
      if (u.pathname === '/connector/ping') { res.writeHead(200); return res.end('Zotero is running'); }
      if (u.pathname === '/api/users/0/groups') return send(200, [{ id: GROUP, data: { id: GROUP, name: 'Main' } }]);
      if (u.pathname === '/api/users/0/items/top') return send(200, []);
      if (u.pathname === `/api/groups/${GROUP}/items/top`) return send(200, ITEMS[u.searchParams.get('q')] || []);
      const kids = u.pathname.match(/\/items\/([A-Z0-9]+)\/children$/);
      if (kids) return send(200, CHILDREN[kids[1]] || []);
      send(404, 'No endpoint found');
    });
    srv.listen(0, '127.0.0.1', () => resolve(srv));
  });
}

async function plugin(mode) {
  const srv = await fakeZotero(mode);
  const p = new ZCL();
  p.settings = { zoteroPort: srv.address().port, modifier: 'mod' };
  return { p, srv };
}

test('exact citekey match in a group library opens its best attachment, page-corrected', async () => {
  const { p, srv } = await plugin('enabled');
  try {
    const r = await p.resolveOpenUrl('Gifford');
    assert.strictEqual(r.openUrl, `zotero://open-pdf/groups/${GROUP}/items/YGTSGDFR`);
    assert.strictEqual(computePageParam('93', { annotations: r.annotations }), '24');
  } finally { srv.close(); }
});

test('best attachment not on this machine selects the item instead (issue #2)', async () => {
  const { p, srv } = await plugin('enabled');
  try {
    const r = await p.resolveOpenUrl('Missing2020');
    assert.strictEqual(r.openUrl, `zotero://select/groups/${GROUP}/items/MISSING1`);
  } finally { srv.close(); }
});

test('item without attachments selects the item', async () => {
  const { p, srv } = await plugin('enabled');
  try {
    const r = await p.resolveOpenUrl('NoAtt2020');
    assert.strictEqual(r.openUrl, `zotero://select/groups/${GROUP}/items/NOATT001`);
  } finally { srv.close(); }
});

test('local API disabled: falls back to Better BibTeX path and hints once', async () => {
  notices.length = 0;
  const { p, srv } = await plugin('disabled');
  try {
    assert.strictEqual(await p.resolveViaLocalApi('Gifford'), null);
    await p.resolveViaLocalApi('Gifford');
    assert.strictEqual(notices.length, 1);
    // No BBT on the fake server either, so nothing resolves.
    assert.strictEqual(await p.resolveOpenUrl('Gifford'), null);
  } finally { srv.close(); }
});

test('Zotero not running: no hint, null result', async () => {
  notices.length = 0;
  const p = new ZCL();
  p.settings = { zoteroPort: 1, modifier: 'mod' };
  assert.strictEqual(await p.resolveViaLocalApi('Gifford'), null);
  assert.strictEqual(notices.length, 0);
});

test('toPageAnnotations keeps only annotations and parses positions', () => {
  const a = toPageAnnotations(CHILDREN.YGTSGDFR);
  assert.deepStrictEqual(a, [{ annotationPageLabel: '93', annotationPosition: { pageIndex: 23, rects: [] } }]);
  assert.deepStrictEqual(toPageAnnotations(null), []);
});

test('unknown citekey: notice says not found, nothing opened', async () => {
  notices.length = 0;
  const opened = [];
  global.window = { open: (u) => opened.push(u) };
  const { p, srv } = await plugin('enabled');
  try {
    assert.strictEqual(await p.openCitation('NoSuchKey2099', null), null);
    assert.deepStrictEqual(opened, []);
    assert.match(notices.at(-1), /@NoSuchKey2099 not found in Zotero/);
  } finally { srv.close(); }
});

test('Zotero not running: notice says so, nothing opened', async () => {
  notices.length = 0;
  const opened = [];
  global.window = { open: (u) => opened.push(u) };
  const p = new ZCL();
  p.settings = { zoteroPort: 1, modifier: 'mod' };
  assert.strictEqual(await p.openCitation('Gifford', null), null);
  assert.deepStrictEqual(opened, []);
  assert.match(notices.at(-1), /couldn't reach Zotero on port 1 /);
});

test('Zotero not running on the default port: message leaves the port out', async () => {
  notices.length = 0;
  global.window = { open: () => {} };
  const p = new ZCL();
  p.settings = { zoteroPort: 23119, modifier: 'mod' };
  const realRequest = http.request;
  // Simulate nothing listening on 23119 regardless of the test machine.
  http.request = (opts, cb) => realRequest({ ...opts, port: 1 }, cb);
  try {
    await p.openCitation('Gifford', null);
  } finally { http.request = realRequest; }
  assert.strictEqual(notices.at(-1), "Zotero Cite Links: couldn't reach Zotero. Is it running?");
});

test('found citekey opens the page-corrected URL', async () => {
  const opened = [];
  global.window = { open: (u) => opened.push(u) };
  const { p, srv } = await plugin('enabled');
  try {
    await p.openCitation('Gifford', '93');
    assert.deepStrictEqual(opened, [`zotero://open-pdf/groups/${GROUP}/items/YGTSGDFR?page=24`]);
  } finally { srv.close(); }
});

test('Better BibTeX path skips attachments whose file is gone from disk', async () => {
  const os = require('os'); const fs = require('fs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zcl-'));
  const present = path.join(dir, 'Smith 2020 (1).pdf');
  fs.writeFileSync(present, '%PDF');
  const attachments = [
    { open: 'zotero://open-pdf/library/items/GONE0001', path: path.join(dir, 'Smith 2020.pdf') },
    { open: 'zotero://open-pdf/library/items/HERE0001', path: present },
  ];
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const { method } = JSON.parse(body || '{}');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: method === 'item.attachments' ? attachments : [] }));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const p = new ZCL();
    p.settings = { zoteroPort: srv.address().port, modifier: 'mod' };
    const a = await p.findAttachment('Smith2020');
    assert.strictEqual(a.open, 'zotero://open-pdf/library/items/HERE0001');
  } finally { srv.close(); fs.rmSync(dir, { recursive: true }); }
});
