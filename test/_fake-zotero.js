// A fake Zotero HTTP server: connector ping, the local API (searching the way
// Zotero does: title and creators, plus the Citation Key field on Zotero 9+ or
// with qmode=everything), and Better BibTeX JSON-RPC.
const http = require('http');
const { pathToFileURL } = require('url');

function matches(item, q, includeKey) {
  const d = item.data || {};
  const fields = [d.title, ...(d.creators || []).map((c) => c.lastName)];
  if (includeKey) fields.push(d.citationKey);
  return fields.some((f) => f && String(f).toLowerCase().includes(q.toLowerCase()));
}

// opts: { localApi: true|false, zoteroVersion: 8|9, libs: { 'users/0': [items], 'groups/7': [items] },
//         children: { attKey: [...] }, files: { attKey: path },
//         bbt: { groups: [{ name }], attachments: { citekey: [...] }, search: [cslItems] } }
function startFakeZotero(opts = {}) {
  const o = { localApi: true, zoteroVersion: 9, libs: { 'users/0': [] }, children: {}, files: {}, bbt: {}, ...opts };
  const log = [];
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://x');
      log.push(`${req.method} ${u.pathname}${u.search}`);
      const send = (code, body, type = 'application/json') => {
        res.writeHead(code, { 'Content-Type': type });
        res.end(typeof body === 'string' ? body : JSON.stringify(body));
      };
      if (u.pathname === '/connector/ping') return send(200, '<html><body>Zotero is running</body></html>', 'text/html');

      if (req.method === 'POST' && u.pathname === '/better-bibtex/json-rpc') {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
          const { method, params } = JSON.parse(body);
          const ok = (result) => send(200, { jsonrpc: '2.0', id: 1, result });
          const b = o.bbt;
          if (method === 'user.groups') return ok(b.groups || [{ name: 'My Library' }]);
          if (method === 'item.attachments') {
            const a = (b.attachments || {})[params[0]];
            return a ? ok(a) : send(200, { jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'not found' } });
          }
          if (method === 'item.search') {
            const q = String(params[0]).toLowerCase();
            return ok((b.search || []).filter((it) =>
              [it.citekey, it.title].some((f) => f && f.toLowerCase().includes(q))));
          }
          return send(200, { jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'no method' } });
        });
        return undefined;
      }

      if (u.pathname.startsWith('/api/')) {
        if (!o.localApi) return send(403, 'Local API is not enabled', 'text/plain');
        if (u.pathname === '/api/users/0/groups') {
          const ids = Object.keys(o.libs).filter((k) => k.startsWith('groups/')).map((k) => Number(k.split('/')[1]));
          return send(200, ids.map((id) => ({ id, data: { id, name: `Group ${id}` } })));
        }
        let m = u.pathname.match(/^\/api\/(users\/0|groups\/\d+)\/items\/top$/);
        if (m) {
          const q = u.searchParams.get('q') || '';
          const includeKey = o.zoteroVersion >= 9 || u.searchParams.get('qmode') === 'everything';
          return send(200, (o.libs[m[1]] || []).filter((it) => matches(it, q, includeKey)));
        }
        m = u.pathname.match(/\/items\/([A-Z0-9]+)\/children$/);
        if (m) return send(200, o.children[m[1]] || []);
        m = u.pathname.match(/\/items\/([A-Z0-9]+)\/file\/view\/url$/);
        if (m && o.files[m[1]]) return send(200, pathToFileURL(o.files[m[1]]).href, 'text/plain');
        return send(404, 'Not found', 'text/plain');
      }
      return send(404, 'No endpoint found', 'text/plain');
    });
    srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port, log, close: () => srv.close() }));
  });
}

// A local-API item with a best attachment (size omitted = file missing).
function localItem(key, citationKey, { title = '', lastName = '', attKey, attSize = 1000, type = 'application/pdf', group } = {}) {
  const prefix = group ? `groups/${group}` : 'users/0';
  const links = {};
  if (attKey) {
    links.attachment = {
      href: `http://localhost:23119/api/${prefix}/items/${attKey}`,
      type: 'application/json',
      attachmentType: type,
      ...(attSize == null ? {} : { attachmentSize: attSize }),
    };
  }
  return { key, data: { key, citationKey, title, creators: lastName ? [{ lastName }] : [] }, links };
}

module.exports = { startFakeZotero, localItem };
