'use strict';

// Zotero Cite Links — Cmd-click a Pandoc @citekey to open the cited PDF in
// Zotero at the cited page; type @ to autocomplete citekeys.
//
// Layout of this file (Obsidian loads main.js only, so it's one file):
//   1. Constants and citation parsing
//   2. Localhost HTTP (Zotero's local API and Better BibTeX JSON-RPC)
//   3. Attachment choice (Better BibTeX path)
//   4. Page locators (printed page → PDF page)
//   5. Autocomplete helpers
//   6. ZoteroClient — all Zotero lookups; no Obsidian dependencies
//   7. Obsidian UI: autocomplete, editor/reading-mode rendering, plugin, settings

const {
  Plugin, PluginSettingTab, Setting, Notice, MarkdownView, Platform, EditorSuggest, loadPdfJs,
} = require('obsidian');
const { Decoration, ViewPlugin } = require('@codemirror/view');
const { RangeSetBuilder } = require('@codemirror/state');
const { syntaxTree, tokenClassNodeProp } = require('@codemirror/language');
const http = require('http');
const fs = require('fs');
const { fileURLToPath } = require('url');

// --- 1. Constants and citation parsing ------------------------------------------

const NOTICE_PREFIX = 'Zotero Cite Links: ';
const DEFAULT_SETTINGS = {
  zoteroPort: 23119,
  modifier: 'mod',
  autocomplete: true,
  localApiHintShown: false,
};

const HTTP_TIMEOUT_MS = 2000;
const PDF_READ_TIMEOUT_MS = 3000;
const SUGGEST_DEBOUNCE_MS = 150;
const SUGGEST_CACHE_SIZE = 100;
const SUGGEST_CACHE_TTL_MS = 60000;
const BBT_PATH = '/better-bibtex/json-rpc';

const CITE_RX = /(?<![A-Za-z0-9_@.])@([A-Za-z][A-Za-z0-9_:.\-]*[A-Za-z0-9])/g;
// Locator right after a citekey: ", p. 5", ", pp. 5", ", 5", or ", p. xiv".
// Roman numerals need "p."/"pp." so prose like ", i.e." or ", civil" isn't a page.
const LOCATOR_RX = /^\s*,\s*(?:(?:pp?\.\s*)?(\d+)|pp?\.\s*([ivxlcdm]+))(?![\w:])/i;
const IGNORE_TOKENS = /code|math|templater|hashtag/;

// Zotero item keys and group IDs, checked before going into URLs and API paths.
const ITEM_KEY_RX = /^[A-Z0-9]{8}$/;
const GROUP_ID_RX = /^\d+$/;
const SAFE_ZOTERO_URL = /^zotero:\/\/(open-pdf|select)\/(library|groups\/\d+)\/items\/[A-Z0-9]{8}(\?page=\d+)?$/;

function isValidPort(n) {
  return Number.isInteger(n) && n >= 1 && n <= 65535;
}

function extractLocator(text, after) {
  const m = text.slice(after, after + 80).match(LOCATOR_RX);
  return m ? m[1] || m[2] : null;
}

// Every citekey in `text`: { key, start, end, page }.
function* citations(text) {
  for (const m of String(text).matchAll(CITE_RX)) {
    const start = m.index;
    const end = start + m[0].length;
    yield { key: m[1], start, end, page: extractLocator(text, end) };
  }
}

// --- 2. Localhost HTTP ----------------------------------------------------------
// Node `http` (not Obsidian's `requestUrl`): Better BibTeX closes connections
// made through Electron's `net` module. Desktop-only, so Node is available.
// Resolves { status, text, json }, or null when Zotero can't be reached; never
// rejects (bad ports and paths make http.request throw synchronously).

function httpRequest(port, { method = 'GET', path, body }) {
  return new Promise((resolve) => {
    try {
      const headers = { Accept: 'application/json', 'Zotero-API-Version': '3' };
      if (body != null) {
        headers['Content-Type'] = 'application/json';
        headers['Content-Length'] = Buffer.byteLength(body);
      }
      const req = http.request(
        { hostname: '127.0.0.1', port, path, method, headers, timeout: HTTP_TIMEOUT_MS },
        (res) => {
          let text = '';
          res.on('data', (chunk) => { text += chunk; });
          res.on('end', () => {
            let json = null;
            try { json = JSON.parse(text); } catch { /* plain-text body */ }
            resolve({ status: res.statusCode, text, json });
          });
          res.on('error', () => resolve(null));
        }
      );
      req.on('error', () => resolve(null));
      req.on('timeout', () => { req.destroy(); resolve(null); });
      if (body != null) req.write(body);
      req.end();
    } catch {
      resolve(null);
    }
  });
}

// Zotero's local API (Zotero 7+; off unless the user enables Settings →
// Advanced → "Allow other applications on this computer to communicate with
// Zotero", answering 403 until then).
function localApiGet(port, path) {
  return httpRequest(port, { path });
}

// Better BibTeX JSON-RPC: the `result`, or null on any failure.
async function bbtRpc(port, method, params) {
  const body = JSON.stringify({ jsonrpc: '2.0', method, params, id: 1 });
  const r = await httpRequest(port, { method: 'POST', path: BBT_PATH, body });
  return r && r.json && r.json.result !== undefined ? r.json.result : null;
}

// --- 3. Attachment choice (Better BibTeX path) ----------------------------------
// BBT's item.attachments gives only { open, path, annotations? } per attachment,
// in Zotero's order. The main document is chosen by, in priority order:
//   1. the file exists on this machine (`path` is null if never downloaded;
//      the caller also checks the disk), else the item is selected instead
//   2. the filename doesn't look like supplementary material
//   3. it has annotations (likely the copy being read)
//   4. it's a PDF (page locators only apply to PDFs)
//   5. Zotero's original order

const SUPP_RX = /supp(?:l|lements?|lementary)?(?![a-z])|appendix|(?:^|[^a-z])(?:esm|mmc)\d*(?![a-z])/i;
const SI_RX = /(?:^|[^A-Za-z])SI(?:[^A-Za-z]|$)/;

function isSupplementary(path) {
  const base = String(path).split(/[\\/]/).pop().replace(/\.[^.]*$/, '');
  return SUPP_RX.test(base) || SI_RX.test(base);
}

function pickAttachment(attachments) {
  if (!Array.isArray(attachments)) return null;
  const ranked = attachments
    .map((a, i) => ({ a, i }))
    .filter(({ a }) => a && a.open && a.path)
    .map(({ a, i }) => ({
      a,
      rank: [
        isSupplementary(a.path) ? 1 : 0,
        Array.isArray(a.annotations) && a.annotations.length ? 0 : 1,
        /\.pdf$/i.test(a.path) ? 0 : 1,
        i,
      ],
    }));
  ranked.sort((x, y) => {
    for (let k = 0; k < x.rank.length; k++) {
      if (x.rank[k] !== y.rank[k]) return x.rank[k] - y.rank[k];
    }
    return 0;
  });
  return ranked.length ? ranked[0].a : null;
}

// --- 4. Page locators -----------------------------------------------------------
// A locator is the page number printed in the source ("p. 85"), which often
// differs from the PDF page. computePageParam maps it to a 1-based PDF page via:
//   1. an annotation on a page with that label (exact, from Zotero)
//   2. the PDF's own page labels (exact; ignored when they're just 1..N)
//   3. the offset between label and PDF page implied by the annotations
//   4. the offset implied by page numbers printed in headers/footers
//   5. the locator as a plain PDF page number
// and returns null (open without a page) when nothing lands in range.

const NUMERIC = /^\d+$/;
const PRINTED_NUM = /^[\s\-–—]*(\d{1,4})[\s\-–—]*$/;

// Zotero annotation items (local API) → { annotationPageLabel, annotationPosition },
// the shape Better BibTeX returns. annotationPosition arrives as a JSON string.
function toPageAnnotations(children) {
  if (!Array.isArray(children)) return [];
  const out = [];
  for (const c of children) {
    const d = c && c.data;
    if (!d || d.itemType !== 'annotation') continue;
    let pos = d.annotationPosition;
    if (typeof pos === 'string') {
      try { pos = JSON.parse(pos); } catch { pos = null; }
    }
    out.push({ annotationPageLabel: d.annotationPageLabel, annotationPosition: pos });
  }
  return out;
}

function annotationPage(annotations, label) {
  for (const a of Array.isArray(annotations) ? annotations : []) {
    const idx = a && a.annotationPosition && a.annotationPosition.pageIndex;
    if (a && a.annotationPageLabel != null && String(a.annotationPageLabel) === String(label)
        && typeof idx === 'number') {
      return idx + 1;
    }
  }
  return null;
}

// Most common (label - PDF page) among numerically labelled annotations.
function offsetFromAnnotations(annotations) {
  const counts = new Map();
  for (const a of Array.isArray(annotations) ? annotations : []) {
    const label = a && a.annotationPageLabel != null ? String(a.annotationPageLabel) : '';
    const idx = a && a.annotationPosition && a.annotationPosition.pageIndex;
    if (!NUMERIC.test(label) || typeof idx !== 'number') continue;
    const off = Number(label) - (idx + 1);
    counts.set(off, (counts.get(off) || 0) + 1);
  }
  let best = null;
  let bestN = 0;
  for (const [off, n] of counts) if (n > bestN) { best = off; bestN = n; }
  return best;
}

// PDF page labels are only informative if they differ from plain 1..N.
function meaningfulLabels(labels) {
  if (!Array.isArray(labels) || labels.length === 0) return null;
  return labels.every((l, i) => String(l) === String(i + 1)) ? null : labels;
}

// samples: [{ pageNumber (1-based), height, items: [{ str, y }] }]. A page
// number is a lone number in the header or footer band; vote on the offset
// (printed - PDF page) it implies and accept a clear winner.
function offsetFromPageText(samples) {
  const votes = new Map();
  for (const s of Array.isArray(samples) ? samples : []) {
    const seen = new Set();
    for (const it of s.items || []) {
      const m = String(it.str).match(PRINTED_NUM);
      if (!m || !s.height) continue;
      const rel = it.y / s.height;
      if (rel > 0.12 && rel < 0.88) continue;
      const off = Number(m[1]) - s.pageNumber;
      if (seen.has(off)) continue;
      seen.add(off);
      votes.set(off, (votes.get(off) || 0) + 1);
    }
  }
  const ranked = [...votes].sort((a, b) => b[1] - a[1]);
  if (!ranked.length) return null;
  const [off, n] = ranked[0];
  const runnerUp = ranked[1] ? ranked[1][1] : 0;
  const needed = Math.min(3, Math.max(2, Math.ceil(samples.length / 3)));
  return n >= needed && n > runnerUp ? off : null;
}

function computePageParam(requestedPage, info = {}) {
  if (!requestedPage) return null;
  const req = String(requestedPage).trim();
  const n = Number(req);
  const { annotations, labels, textOffset, numPages } = info;
  const inRange = (p) => Number.isInteger(p) && p >= 1 && (!numPages || p <= numPages);

  const viaAnnotation = annotationPage(annotations, req);
  if (viaAnnotation) return String(viaAnnotation);

  const pdfLabels = meaningfulLabels(labels);
  if (pdfLabels) {
    const i = pdfLabels.findIndex((l) => l != null && String(l).toLowerCase() === req.toLowerCase());
    if (i >= 0) return String(i + 1);
  }

  if (!Number.isFinite(n)) return null;
  for (const off of [offsetFromAnnotations(annotations), textOffset]) {
    if (off != null && inRange(n - off)) return String(n - off);
  }
  return inRange(n) ? String(n) : null;
}

// What computePageParam needs from the PDF itself. `pdfjs` is the pdf.js module
// (Obsidian's bundled copy via loadPdfJs, or pdfjs-dist in tests). Reads only.
// `onTask` receives pdf.js's loading task so a caller can cancel it (destroy()).
async function readPdfPageInfo(pdfjs, filePath, { maxSamples = 12, onTask } = {}) {
  const buf = await fs.promises.readFile(filePath);
  const data = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  // isEvalSupported: false keeps pdf.js from compiling font code with eval.
  const task = pdfjs.getDocument({ data, isEvalSupported: false });
  if (onTask) onTask(task);
  const doc = await task.promise;
  try {
    const numPages = doc.numPages;
    let labels = null;
    try { labels = meaningfulLabels(await doc.getPageLabels()); } catch { /* none */ }
    let textOffset = null;
    if (!labels) {
      const step = Math.max(1, Math.floor(numPages / maxSamples));
      const samples = [];
      for (let p = 1; p <= numPages && samples.length < maxSamples; p += step) {
        const page = await doc.getPage(p);
        const height = page.getViewport({ scale: 1 }).height;
        const tc = await page.getTextContent();
        samples.push({
          pageNumber: p,
          height,
          items: tc.items.filter((it) => it && typeof it.str === 'string')
            .map((it) => ({ str: it.str, y: it.transform ? it.transform[5] : 0 })),
        });
        page.cleanup();
      }
      textOffset = offsetFromPageText(samples);
    }
    return { numPages, labels, textOffset };
  } finally {
    await doc.destroy();
  }
}

function withTimeout(promise, ms, fallback) {
  let timer;
  const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(fallback), ms); });
  return Promise.race([promise.catch(() => fallback), timeout]).finally(() => clearTimeout(timer));
}

// --- 5. Autocomplete helpers ----------------------------------------------------
// Typing @ plus two or more characters after a space, "[", "(", ";" or ","
// (so email addresses don't trigger it) suggests matching citekeys.

const SUGGEST_TRIGGER = /(?:^|[\s[(;,])@([A-Za-z0-9_:.\-]{2,})$/;
// Rest of a key after the cursor; like CITE_RX, it ends on a letter or digit so
// trailing punctuation ("@Sla.") isn't swallowed.
const KEY_TAIL = /^(?:[A-Za-z0-9_:.\-]*[A-Za-z0-9])?/;

// Plain-text check for code: inside a fenced block (an odd number of ``` or ~~~
// fences above) or an inline code span (an odd number of backticks before the
// cursor on its line). Backup for when the editor's syntax tree isn't available.
const FENCE_RX = /^\s*(```|~~~)/;
function looksLikeCode(linesAbove, textBeforeCursor) {
  const fences = linesAbove.filter((l) => FENCE_RX.test(l)).length;
  const ticks = (String(textBeforeCursor).match(/`/g) || []).length;
  return fences % 2 === 1 || ticks % 2 === 1;
}

function suggestQuery(textBeforeCursor) {
  const m = String(textBeforeCursor).match(SUGGEST_TRIGGER);
  return m ? m[1] : null;
}

function fromLocalItem(it) {
  const d = (it && it.data) || {};
  const meta = (it && it.meta) || {};
  return {
    citekey: d.citationKey || '',
    title: d.title || '',
    authors: (d.creators || []).map((c) => c.lastName || c.name).filter(Boolean),
    year: String(meta.parsedDate || d.date || '').match(/\d{4}/)?.[0] || '',
  };
}

function fromCsl(it) {
  const parts = it && it.issued && it.issued['date-parts'];
  return {
    citekey: (it && (it.citekey || it['citation-key'])) || '',
    title: (it && it.title) || '',
    authors: ((it && it.author) || []).map((a) => a.family || a.literal).filter(Boolean),
    year: parts && parts[0] && parts[0][0] ? String(parts[0][0]) : '',
  };
}

function describeSuggestion(s) {
  const a = s.authors || [];
  const who = a.length === 0 ? '' : a.length === 1 ? a[0] : a.length === 2 ? `${a[0]} & ${a[1]}` : `${a[0]} et al.`;
  const head = [who, s.year].filter(Boolean).join(' ');
  return [head, s.title].filter(Boolean).join(' — ');
}

// Exact key, then keys starting with the query, then keys containing it, then
// the rest (title/author matches), keeping search order within each group.
function rankSuggestions(query, items, limit = 20) {
  const q = String(query).toLowerCase();
  const seen = new Set();
  const unique = [];
  for (const s of items) {
    if (!s || !s.citekey || seen.has(s.citekey)) continue;
    seen.add(s.citekey);
    unique.push(s);
  }
  const score = (k) => (k === q ? 0 : k.startsWith(q) ? 1 : k.includes(q) ? 2 : 3);
  return unique
    .map((s, i) => ({ s, i, k: score(s.citekey.toLowerCase()) }))
    .sort((x, y) => x.k - y.k || x.i - y.i)
    .slice(0, limit)
    .map((x) => x.s);
}

// --- 6. ZoteroClient ------------------------------------------------------------
// All Zotero lookups. Prefers Zotero's local API (native Citation Key field,
// Zotero's own best attachment), falls back to Better BibTeX. No Obsidian
// dependencies: callers decide what to show the user.
//
// resolve(citekey) returns one of:
//   { kind: 'open', url, annotations, filePath, isPdf, localApiDisabled }
//   { kind: 'select', url, localApiDisabled }
//   { kind: 'notFound', localApiDisabled }
//   { kind: 'unreachable' }

class ZoteroClient {
  constructor(getPort) {
    this.getPort = getPort;
    this.localLibs = null; // [{ api: 'users/0' | 'groups/<id>', zotero: 'library' | 'groups/<id>' }]
    this.bbtLibraryNames = ['My Library'];
    this.suggestCache = new Map();
  }

  get port() { return this.getPort(); }

  async ping() {
    const r = await httpRequest(this.port, { path: '/connector/ping' });
    return !!r && r.status === 200;
  }

  async refreshLibraries() {
    this.localLibs = null;
    this.suggestCache.clear();
    const [local, bbtOk] = await Promise.all([this.localLibraries(), this.refreshBbtLibraries()]);
    return { local: local.libs, localStatus: local.status, bbt: bbtOk ? this.bbtLibraryNames : null };
  }

  async resolve(citekey) {
    if (!(await this.ping())) return { kind: 'unreachable' };
    const local = await this.localLibraries();
    const localApiDisabled = local.status === 'disabled';
    const found = (local.libs && (await this.resolveViaLocalApi(citekey, local.libs)))
      || (await this.resolveViaBbt(citekey));
    return { ...(found || { kind: 'notFound' }), localApiDisabled };
  }

  async searchCitekeys(query) {
    const cached = this.suggestCache.get(query);
    if (cached && Date.now() - cached.at < SUGGEST_CACHE_TTL_MS) return cached.ranked;
    let items = [];
    const local = await this.localLibraries();
    if (local.libs) {
      // Zotero 8 only matches Citation Key in qmode=everything (see localSearch).
      for (const everything of [false, true]) {
        const pages = await Promise.all(local.libs.map((lib) => this.localSearch(lib, query, everything)));
        items = pages.flat().map(fromLocalItem).filter((x) => x.citekey);
        if (items.length) break;
      }
    }
    if (!items.length) {
      const res = await bbtRpc(this.port, 'item.search', [query]);
      if (Array.isArray(res)) items = res.map(fromCsl).filter((x) => x.citekey);
    }
    const ranked = rankSuggestions(query, items);
    // Don't cache empty results: Zotero may just not be running yet.
    if (ranked.length) {
      this.suggestCache.delete(query);
      this.suggestCache.set(query, { at: Date.now(), ranked });
      if (this.suggestCache.size > SUGGEST_CACHE_SIZE) {
        this.suggestCache.delete(this.suggestCache.keys().next().value);
      }
    }
    return ranked;
  }

  // -- local API --

  // { status: 'ok' | 'disabled' | 'unreachable', libs }
  async localLibraries() {
    if (this.localLibs) return { status: 'ok', libs: this.localLibs };
    const r = await localApiGet(this.port, '/api/users/0/groups');
    if (!r) return { status: 'unreachable', libs: null };
    if (r.status !== 200) return { status: r.status === 403 ? 'disabled' : 'unreachable', libs: null };
    const libs = [{ api: 'users/0', zotero: 'library' }];
    for (const g of Array.isArray(r.json) ? r.json : []) {
      const id = String((g && (g.id || (g.data && g.data.id))) || '');
      if (GROUP_ID_RX.test(id)) libs.push({ api: `groups/${id}`, zotero: `groups/${id}` });
    }
    this.localLibs = libs;
    return { status: 'ok', libs };
  }

  // Top-level items matching `query`. Zotero 9+ searches the Citation Key field
  // in the default quick-search mode; Zotero 8 only in qmode=everything.
  async localSearch(lib, query, everything) {
    const mode = everything ? '&qmode=everything' : '';
    const r = await localApiGet(
      this.port,
      `/api/${lib.api}/items/top?q=${encodeURIComponent(query)}${mode}&limit=50`
    );
    return r && r.status === 200 && Array.isArray(r.json) ? r.json : [];
  }

  async findLocalItem(citekey, libs) {
    for (const everything of [false, true]) {
      const results = await Promise.all(libs.map((lib) => this.localSearch(lib, citekey, everything)));
      for (let i = 0; i < libs.length; i++) {
        const item = results[i].find((it) => it && it.data && it.data.citationKey === citekey);
        if (item && ITEM_KEY_RX.test(item.key)) return { lib: libs[i], item };
      }
    }
    return null;
  }

  async resolveViaLocalApi(citekey, libs) {
    const hit = await this.findLocalItem(citekey, libs);
    if (!hit) return null;
    const { lib, item } = hit;
    const best = item.links && item.links.attachment;
    const attKey = best ? String(best.href).split('/').pop() : '';
    // attachmentSize is omitted when the file isn't on this machine (issue #2).
    if (!best || best.attachmentSize == null || !ITEM_KEY_RX.test(attKey)) {
      return { kind: 'select', url: `zotero://select/${lib.zotero}/items/${item.key}` };
    }
    const [children, fileUrl] = await Promise.all([
      localApiGet(this.port, `/api/${lib.api}/items/${attKey}/children`),
      localApiGet(this.port, `/api/${lib.api}/items/${attKey}/file/view/url`),
    ]);
    return {
      kind: 'open',
      url: `zotero://open-pdf/${lib.zotero}/items/${attKey}`,
      annotations: children && children.status === 200 ? toPageAnnotations(children.json) : [],
      filePath: fileUrlToPath(fileUrl),
      isPdf: best.attachmentType === 'application/pdf',
    };
  }

  // -- Better BibTeX --

  // True if Better BibTeX answered.
  async refreshBbtLibraries() {
    const groups = await bbtRpc(this.port, 'user.groups', []);
    if (!Array.isArray(groups)) return false;
    if (groups.length) this.bbtLibraryNames = groups.map((g) => g.name).filter(Boolean);
    return true;
  }

  async resolveViaBbt(citekey) {
    let att = await this.findBbtAttachment(citekey);
    if (!att) {
      await this.refreshBbtLibraries();
      att = await this.findBbtAttachment(citekey);
    }
    if (att) {
      return {
        kind: 'open',
        url: att.open,
        annotations: att.annotations || [],
        filePath: att.path,
        isPdf: /\.pdf$/i.test(att.path),
      };
    }
    const url = await this.findBbtSelectUrl(citekey);
    return url ? { kind: 'select', url } : null;
  }

  async findBbtAttachment(citekey) {
    for (const lib of this.bbtLibraryNames) {
      const attachments = await bbtRpc(this.port, 'item.attachments', [citekey, lib]);
      if (!Array.isArray(attachments)) continue;
      // BBT gives `path: null` for never-downloaded files but may still give a
      // path for one that has since gone missing, so check the disk too.
      const onDisk = attachments.filter((a) => a && a.path && fs.existsSync(a.path));
      const best = pickAttachment(onDisk);
      if (best) return best;
    }
    return null;
  }

  async findBbtSelectUrl(citekey) {
    for (const lib of this.bbtLibraryNames) {
      const results = await bbtRpc(this.port, 'item.search', [citekey, lib]);
      if (!Array.isArray(results) || results.length === 0) continue;
      const r = results.find((x) => x && (x['citation-key'] || x.citekey) === citekey);
      if (!r) continue;
      const id = r.id || '';
      const group = id.match(/groups\/(\d+)\/items\/([A-Z0-9]{8})$/);
      if (group) return `zotero://select/groups/${group[1]}/items/${group[2]}`;
      const user = id.match(/users\/\d+\/items\/([A-Z0-9]{8})$/);
      if (user) return `zotero://select/library/items/${user[1]}`;
    }
    return null;
  }
}

function fileUrlToPath(r) {
  if (!r || r.status !== 200 || !/^file:/.test(r.text)) return null;
  try { return fileURLToPath(r.text.trim()); } catch { return null; }
}

// --- 7. Obsidian UI -------------------------------------------------------------

class CitekeySuggest extends EditorSuggest {
  constructor(plugin) {
    super(plugin.app);
    this.plugin = plugin;
    this.limit = 20;
    this.pending = [];     // callers waiting for the next search
    this.inflight = new Map(); // search number → callers it will answer
    this.searchSeq = 0;
    this.doneSeq = 0;
    this.lastResults = [];
    this.timer = null;
    this.setInstructions([
      { command: '↹ or ↵', purpose: 'insert citekey' },
      { command: 'esc', purpose: 'dismiss' },
    ]);
    // Tab accepts the highlighted suggestion, same as Enter. `suggestions` is
    // Obsidian-internal, so fall through to normal Tab if it ever goes away.
    this.scope.register([], 'Tab', (evt) => {
      const list = this.suggestions;
      if (list && typeof list.useSelectedItem === 'function') {
        list.useSelectedItem(evt);
        return false;
      }
      return true;
    });
  }

  onTrigger(cursor, editor) {
    if (!this.plugin.settings.autocomplete) return null;
    const line = editor.getLine(cursor.line);
    const query = suggestQuery(line.slice(0, cursor.ch));
    if (!query || this.inCode(editor, cursor)) return null;
    // Replace the whole key even when the cursor is inside it.
    const tail = line.slice(cursor.ch).match(KEY_TAIL)[0];
    return {
      start: { line: cursor.line, ch: cursor.ch - query.length },
      end: { line: cursor.line, ch: cursor.ch + tail.length },
      query,
    };
  }

  // No suggestions in code or math. Uses the editor's syntax tree, the same
  // check that keeps citekeys in code from being underlined (`editor.cm` is
  // Obsidian's CodeMirror view: undocumented but long stable), plus a
  // plain-text check in case the tree isn't available.
  inCode(editor, cursor) {
    const view = editor.cm;
    if (view && view.state && typeof syntaxTree === 'function') {
      try {
        const pos = editor.posToOffset(cursor);
        for (let n = syntaxTree(view.state).resolveInner(pos, -1); n; n = n.parent) {
          const cls = n.type.prop(tokenClassNodeProp) || '';
          if (/code|math/.test(cls) || /code|math/i.test(n.name)) return true;
        }
      } catch { /* fall back to the text check */ }
    }
    const above = [];
    for (let i = 0; i < cursor.line; i++) above.push(editor.getLine(i));
    return looksLikeCode(above, editor.getLine(cursor.line).slice(0, cursor.ch));
  }

  // Debounced: only the latest query hits Zotero, and every waiting caller gets
  // the newest results, even if an older, slower search finishes last.
  getSuggestions(context) {
    clearTimeout(this.timer);
    return new Promise((resolve) => {
      this.pending.push(resolve);
      this.timer = setTimeout(() => this.runSearch(context.query), SUGGEST_DEBOUNCE_MS);
    });
  }

  async runSearch(query) {
    const seq = ++this.searchSeq;
    this.inflight.set(seq, this.pending);
    this.pending = [];
    let results = [];
    try { results = await this.plugin.client.searchCitekeys(query); } catch { /* none */ }
    if (seq < this.doneSeq) {
      results = this.lastResults; // a newer search already answered
    } else {
      this.doneSeq = seq;
      this.lastResults = results;
    }
    for (const [s, waiting] of this.inflight) {
      if (s > seq) continue;
      for (const resolve of waiting) resolve(results);
      this.inflight.delete(s);
    }
  }

  renderSuggestion(s, el) {
    el.addClass('zcl-suggestion');
    el.createDiv({ text: s.citekey, cls: 'zcl-suggestion-key' });
    const desc = describeSuggestion(s);
    if (desc) el.createDiv({ text: desc, cls: 'zcl-suggestion-desc' });
  }

  selectSuggestion(s) {
    const ctx = this.context;
    if (!ctx) return;
    ctx.editor.replaceRange(s.citekey, ctx.start, ctx.end);
    this.close();
  }
}

function makeCmPlugin() {
  const citeMark = (citekey, page) => Decoration.mark({
    class: 'zcl-cite',
    attributes: page ? { 'data-citekey': citekey, 'data-page': page } : { 'data-citekey': citekey },
  });

  return ViewPlugin.fromClass(
    class {
      constructor(view) { this.decorations = this.build(view); }
      update(update) {
        if (update.docChanged || update.viewportChanged) this.decorations = this.build(update.view);
      }
      build(view) {
        const b = new RangeSetBuilder();
        let tree;
        for (const { from, to } of view.visibleRanges) {
          for (const c of citations(view.state.sliceDoc(from, to))) {
            const start = from + c.start;
            if (!tree) tree = syntaxTree(view.state);
            const props = tree.resolveInner(start, 1).type.prop(tokenClassNodeProp);
            if (props && IGNORE_TOKENS.test(props)) continue;
            // Skip the leading '@' so only AuthorYYYY is underlined.
            b.add(start + 1, from + c.end, citeMark(c.key, c.page));
          }
        }
        return b.finish();
      }
    },
    { decorations: (v) => v.decorations }
  );
}

class ZoteroCiteLinks extends Plugin {
  async onload() {
    await this.loadSettings();
    this.client = new ZoteroClient(() => this.settings.zoteroPort);
    this.addSettingTab(new ZCLSettingTab(this.app, this));
    this.client.refreshLibraries();

    this.registerMarkdownPostProcessor((el) => this.processReadingMode(el));
    this.registerEditorExtension([makeCmPlugin()]);
    this.registerEditorSuggest(new CitekeySuggest(this));

    this.registerDomEvent(document, 'mousedown', this.onMouseDown, { capture: true });
    this.registerDomEvent(document, 'click', this.onClick, { capture: true });
    this.registerDomEvent(window, 'keydown', this.syncModClass);
    this.registerDomEvent(window, 'keyup', this.syncModClass);
    this.registerDomEvent(window, 'blur', this.clearModClass);
    this.syncModClass();

    this.addCommand({
      id: 'open-at-cursor',
      name: 'Open citation at cursor in Zotero',
      checkCallback: (checking) => {
        const view = this.app.workspace.getActiveViewOfType(MarkdownView);
        if (!view) return false;
        if (!checking) this.openAtCursor(view);
        return true;
      },
    });

    this.addCommand({
      id: 'refresh-libraries',
      name: 'Refresh Zotero library list',
      callback: async () => {
        const { local, localStatus, bbt } = await this.client.refreshLibraries();
        if (local) this.notify(`searching via Zotero's local API (${local.length} libraries).`);
        else if (bbt) this.notify(`searching via Better BibTeX (${bbt.join(', ')}).`);
        else if (localStatus === 'disabled') {
          this.notify("Zotero's local API is off and Better BibTeX didn't answer. Enable the local API "
            + '(Zotero → Settings → Advanced) or install Better BibTeX.');
        } else this.notify(this.unreachableMessage());
      },
    });
  }

  onunload() {
    document.body.classList.remove('zcl-mod-held');
  }

  async loadSettings() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
    if (!isValidPort(this.settings.zoteroPort)) this.settings.zoteroPort = DEFAULT_SETTINGS.zoteroPort;
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }

  // Resolves the citation and opens it in Zotero, or explains why it can't.
  async openCitation(citekey, page) {
    if (!citekey) return null;
    try {
      const r = await this.client.resolve(citekey);
      if (r.localApiDisabled) this.maybeShowLocalApiHint();
      if (r.kind === 'unreachable') return this.notify(this.unreachableMessage());
      if (r.kind === 'notFound') return this.notify(`citation key @${citekey} not found in Zotero.`);
      const url = r.kind === 'open' ? await this.withPage(r, page) : r.url;
      if (!SAFE_ZOTERO_URL.test(url)) return this.notify(`unexpected link from Zotero for @${citekey}.`);
      window.open(url);
      return url;
    } catch (err) {
      console.error('Zotero Cite Links:', err);
      return this.notify(`couldn't open @${citekey} (see the developer console).`);
    }
  }

  async withPage(resolved, page) {
    if (!page) return resolved.url;
    const info = { annotations: resolved.annotations };
    if (!annotationPage(resolved.annotations, page) && resolved.isPdf && resolved.filePath) {
      Object.assign(info, await this.pdfPageInfo(resolved.filePath));
    }
    const pageParam = computePageParam(page, info);
    return pageParam ? `${resolved.url}?page=${pageParam}` : resolved.url;
  }

  // Page info for a PDF on disk, cached per file and modification time
  // (failures too, so a bad PDF isn't re-read on every click). A failed or
  // slow read just means no extra info.
  async pdfPageInfo(filePath) {
    let cacheKey = null;
    this.pdfInfoCache = this.pdfInfoCache || new Map();
    try {
      const { mtimeMs } = await fs.promises.stat(filePath);
      cacheKey = `${filePath}|${mtimeMs}`;
      if (!this.pdfInfoCache.has(cacheKey)) {
        const pdfjs = this.pdfjs || (this.pdfjs = await loadPdfJs());
        let task = null;
        const read = readPdfPageInfo(pdfjs, filePath, { onTask: (t) => { task = t; } });
        const info = await withTimeout(read, PDF_READ_TIMEOUT_MS, null);
        if (!info && task) task.destroy();
        this.pdfInfoCache.set(cacheKey, info || {});
      }
      return this.pdfInfoCache.get(cacheKey);
    } catch {
      if (cacheKey) this.pdfInfoCache.set(cacheKey, {});
      return {};
    }
  }

  unreachableMessage() {
    const port = this.settings.zoteroPort;
    return port === DEFAULT_SETTINGS.zoteroPort
      ? "couldn't reach Zotero. Is it running?"
      : `couldn't reach Zotero on port ${port} (set in this plugin's settings). Is it running?`;
  }

  notify(message, timeout) {
    new Notice(NOTICE_PREFIX + message, timeout);
    return null;
  }

  // Shown once ever, and only when opening a citation (not while typing).
  maybeShowLocalApiHint() {
    if (this.settings.localApiHintShown) return;
    this.settings.localApiHintShown = true;
    this.saveSettings().catch(() => {});
    this.notify(
      "Zotero's local API is off, so Better BibTeX is used instead. For Zotero's own attachment "
      + 'choice, enable Zotero → Settings → Advanced → "Allow other applications on this computer '
      + 'to communicate with Zotero". (This tip won\'t show again.)',
      15000
    );
  }

  processReadingMode(rootEl) {
    const doc = rootEl.doc || document;
    const walker = doc.createNodeIterator(rootEl, NodeFilter.SHOW_TEXT);
    const toReplace = [];
    let node;
    while ((node = walker.nextNode())) {
      const parent = node.parentElement;
      if (!parent) continue;
      const tag = parent.tagName;
      if (tag === 'CODE' || tag === 'PRE' || tag === 'A') continue;
      const text = node.nodeValue;
      if (text && text.includes('@') && !citations(text).next().done) toReplace.push(node);
    }
    for (const textNode of toReplace) {
      const text = textNode.nodeValue;
      const frag = doc.createDocumentFragment();
      let last = 0;
      for (const c of citations(text)) {
        if (c.start > last) frag.appendChild(doc.createTextNode(text.slice(last, c.start)));
        // Keep the '@' outside the span so only AuthorYYYY is underlined.
        frag.appendChild(doc.createTextNode('@'));
        const span = doc.createElement('span');
        span.className = 'zcl-cite';
        span.dataset.citekey = c.key;
        if (c.page) span.dataset.page = c.page;
        span.textContent = c.key;
        frag.appendChild(span);
        last = c.end;
      }
      if (last < text.length) frag.appendChild(doc.createTextNode(text.slice(last)));
      textNode.parentNode.replaceChild(frag, textNode);
    }
  }

  isOpenModifier(evt) {
    if (this.settings.modifier === 'none') return true;
    return Platform.isMacOS ? evt.metaKey : evt.ctrlKey;
  }

  syncModClass = (evt) => {
    const held = this.settings.modifier === 'none' || (evt && this.isOpenModifier(evt));
    document.body.classList.toggle('zcl-mod-held', held);
  };

  clearModClass = () => {
    document.body.classList.toggle('zcl-mod-held', this.settings.modifier === 'none');
  };

  hitFromTarget(target) {
    if (!(target instanceof Element)) return null;
    const el = target.closest('.zcl-cite[data-citekey]');
    if (!el) return null;
    const key = el.getAttribute('data-citekey');
    return key ? { key, page: el.getAttribute('data-page') || null } : null;
  }

  onMouseDown = (evt) => {
    if (evt.button !== 0 || !this.isOpenModifier(evt) || !this.hitFromTarget(evt.target)) return;
    evt.preventDefault();
    evt.stopPropagation();
  };

  onClick = (evt) => {
    if (evt.button !== 0 || !this.isOpenModifier(evt)) return;
    const hit = this.hitFromTarget(evt.target);
    if (!hit) return;
    evt.preventDefault();
    evt.stopPropagation();
    this.openCitation(hit.key, hit.page);
  };

  openAtCursor(view) {
    const editor = view.editor;
    const cursor = editor.getCursor();
    let chosen = null;
    for (const c of citations(editor.getLine(cursor.line))) {
      if (cursor.ch >= c.start && cursor.ch <= c.end + 80) {
        chosen = c;
        if (cursor.ch <= c.end) break;
      }
    }
    if (!chosen) return this.notify('no @citekey near the cursor.');
    return this.openCitation(chosen.key, chosen.page);
  }
}

class ZCLSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();

    new Setting(containerEl)
      .setName('Zotero port')
      .setDesc('Zotero local HTTP server port (local API and Better BibTeX). Default 23119.')
      .addText((t) =>
        t
          .setPlaceholder('23119')
          .setValue(String(this.plugin.settings.zoteroPort))
          .onChange(async (v) => {
            const n = Number(v);
            if (!isValidPort(n)) return;
            this.plugin.settings.zoteroPort = n;
            await this.plugin.saveSettings();
            this.plugin.client.refreshLibraries();
          })
      );

    new Setting(containerEl)
      .setName('Citekey autocomplete')
      .setDesc('Suggest citekeys from Zotero after typing @ and two characters. Tab or Enter inserts.')
      .addToggle((t) =>
        t.setValue(this.plugin.settings.autocomplete).onChange(async (v) => {
          this.plugin.settings.autocomplete = v;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName('Click modifier')
      .setDesc('Which click opens the citation in Zotero.')
      .addDropdown((d) =>
        d
          .addOption('mod', 'Cmd / Ctrl + click')
          .addOption('none', 'Plain click')
          .setValue(this.plugin.settings.modifier)
          .onChange(async (v) => {
            this.plugin.settings.modifier = v;
            await this.plugin.saveSettings();
          })
      );
  }
}

module.exports = ZoteroCiteLinks;
// Exposed for tests; not part of the plugin API.
module.exports._test = {
  isValidPort, citations, extractLocator, httpRequest, bbtRpc,
  isSupplementary, pickAttachment,
  toPageAnnotations, annotationPage, offsetFromAnnotations, meaningfulLabels, offsetFromPageText,
  computePageParam, readPdfPageInfo, withTimeout,
  suggestQuery, looksLikeCode, fromLocalItem, fromCsl, describeSuggestion, rankSuggestions,
  ZoteroClient, CitekeySuggest, SAFE_ZOTERO_URL,
};
