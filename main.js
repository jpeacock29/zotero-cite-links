'use strict';

const {
  Plugin, PluginSettingTab, Setting, Notice, MarkdownView, Platform, EditorSuggest, loadPdfJs,
} = require('obsidian');
const { Decoration, ViewPlugin } = require('@codemirror/view');
const { RangeSetBuilder } = require('@codemirror/state');
const { syntaxTree, tokenClassNodeProp } = require('@codemirror/language');
const http = require('http');
const fs = require('fs');
const { fileURLToPath } = require('url');

const CITE_RX = /(?<![A-Za-z0-9_@.])@([A-Za-z][A-Za-z0-9_:.\-]*[A-Za-z0-9])/g;
const LOCATOR_RX = /^\s*,\s*(?:pp?\.\s*)?(\d+)(?![\d:])/;
const IGNORE_TOKENS = /code|math|templater|hashtag/;
const BBT_PATH = '/better-bibtex/json-rpc';
const RPC_TIMEOUT_MS = 2000;

const DEFAULT_SETTINGS = {
  zoteroPort: 23119,
  modifier: 'mod',
  autocomplete: true,
};

// Node `http` is used (not Obsidian's `requestUrl`) because Better BibTeX's
// JSON-RPC endpoint closes the connection with ERR_EMPTY_RESPONSE when called
// via Electron's `net` module — a known incompatibility with `requestUrl`.
// This plugin is desktop-only, so Node modules are available.
function bbtRpc(port, method, params) {
  return new Promise((resolve) => {
    const body = JSON.stringify({ jsonrpc: '2.0', method, params, id: 1 });
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: BBT_PATH,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          Accept: 'application/json',
        },
        timeout: RPC_TIMEOUT_MS,
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => {
          try { resolve(JSON.parse(data).result); }
          catch { resolve(null); }
        });
      }
    );
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.write(body);
    req.end();
  });
}

// Zotero's own local API (Zotero 7+; must be enabled under Settings →
// Advanced → "Allow other applications on this computer to communicate with
// Zotero", otherwise it answers 403). Preferred over Better BibTeX because
// item responses carry Zotero's own best attachment (`links.attachment`).
// Resolves { status, json } or null when Zotero isn't reachable.
function localApiGet(port, path) {
  return new Promise((resolve) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method: 'GET',
        headers: { Accept: 'application/json', 'Zotero-API-Version': '3' },
        timeout: RPC_TIMEOUT_MS,
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => {
          let json = null;
          try { json = JSON.parse(data); } catch { /* plain-text body */ }
          resolve({ status: res.statusCode, json, text: data });
        });
      }
    );
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.end();
  });
}

// Local API annotation items → the shape computePageParam expects (the same
// shape Better BibTeX returns). annotationPosition arrives as a JSON string.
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

// --- Page locators -----------------------------------------------------------
// A citation's locator is the page number printed in the source ("p. 85"),
// which often differs from the PDF page (front matter, journal pagination).
// computePageParam turns it into a 1-based PDF page using, in order:
//   1. an annotation on a page with that label (exact, from Zotero)
//   2. the PDF's own page labels (exact; ignored when they're just 1..N)
//   3. the offset between label and PDF page implied by the annotations
//   4. the offset implied by page numbers printed on the pages themselves
//   5. the locator as a plain PDF page number
// It returns null (open without a page) when none of these lands in range.

const NUMERIC = /^\d+$/;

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
  let best = null; let bestN = 0;
  for (const [off, n] of counts) if (n > bestN) { best = off; bestN = n; }
  return best;
}

// PDF page labels are only informative if they differ from plain 1..N.
function meaningfulLabels(labels) {
  if (!Array.isArray(labels) || labels.length === 0) return null;
  return labels.every((l, i) => String(l) === String(i + 1)) ? null : labels;
}

// samples: [{ pageNumber (1-based), height, items: [{ str, y }] }] from a few
// pages. Page numbers sit in the header or footer as a lone number; vote on
// the offset (printed - PDF page) they imply and accept a clear winner.
const PRINTED_NUM = /^[\s\-–—]*(\d{1,4})[\s\-–—]*$/;
function offsetFromPageText(samples) {
  const votes = new Map();
  for (const s of Array.isArray(samples) ? samples : []) {
    const seen = new Set();
    for (const it of s.items || []) {
      const m = String(it.str).match(PRINTED_NUM);
      if (!m || !s.height) continue;
      const rel = it.y / s.height;
      if (rel > 0.12 && rel < 0.88) continue; // not in a header/footer band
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

// Reads what computePageParam needs from the PDF itself. `pdfjs` is the
// pdf.js module (Obsidian's bundled copy via loadPdfJs, or pdfjs-dist in tests).
async function readPdfPageInfo(pdfjs, filePath, maxSamples = 12) {
  const data = new Uint8Array(await fs.promises.readFile(filePath));
  const doc = await pdfjs.getDocument({ data, isEvalSupported: false }).promise;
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

// Better BibTeX's item.attachments returns only { open, path, annotations? }
// per attachment, in Zotero's order, with no content type or date added. So
// the main document is chosen by heuristic, in priority order:
//   1. the file exists on this machine (`path` is null when it isn't, and an
//      open-pdf link to it fails silently, so such attachments are skipped and
//      the caller falls back to selecting the item; issue #2)
//   2. the filename doesn't look like supplementary material
//   3. it has annotations (likely the copy actually being read; annotations
//      are also what page-locator correction relies on)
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
      key: [
        isSupplementary(a.path) ? 1 : 0,
        Array.isArray(a.annotations) && a.annotations.length ? 0 : 1,
        /\.pdf$/i.test(a.path) ? 0 : 1,
        i,
      ],
    }));
  ranked.sort((x, y) => {
    for (let k = 0; k < x.key.length; k++) {
      if (x.key[k] !== y.key[k]) return x.key[k] - y.key[k];
    }
    return 0;
  });
  return ranked.length ? ranked[0].a : null;
}

// --- Citekey completion -------------------------------------------------------
// Typing @ plus two or more characters after a space, "[", "(", ";" or ","
// (so email addresses don't trigger it) suggests matching citekeys.
const SUGGEST_TRIGGER = /(?:^|[\s[(;,])@([A-Za-z0-9_:.\-]{2,})$/;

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
// the rest (title/author matches), keeping the search order within each group.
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

class CitekeySuggest extends EditorSuggest {
  constructor(plugin) {
    super(plugin.app);
    this.plugin = plugin;
    this.limit = 20;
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
    const query = suggestQuery(editor.getLine(cursor.line).slice(0, cursor.ch));
    if (!query) return null;
    return { start: { line: cursor.line, ch: cursor.ch - query.length }, end: cursor, query };
  }

  getSuggestions(context) {
    return this.plugin.searchCitekeys(context.query);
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

function extractLocator(text, after) {
  const tail = text.slice(after, after + 80);
  const m = tail.match(LOCATOR_RX);
  return m ? m[1] : null;
}

function makeCmPlugin() {
  const citeMark = (citekey, page) => Decoration.mark({
    class: 'zcl-cite',
    attributes: page
      ? { 'data-citekey': citekey, 'data-page': page }
      : { 'data-citekey': citekey },
  });

  return ViewPlugin.fromClass(
    class {
      constructor(view) { this.decorations = this.build(view); }
      update(update) {
        if (update.docChanged || update.viewportChanged) {
          this.decorations = this.build(update.view);
        }
      }
      build(view) {
        const b = new RangeSetBuilder();
        let tree;
        for (const { from, to } of view.visibleRanges) {
          const slice = view.state.sliceDoc(from, to);
          CITE_RX.lastIndex = 0;
          let m;
          while ((m = CITE_RX.exec(slice)) !== null) {
            const start = from + m.index;
            const end = start + m[0].length;
            if (!tree) tree = syntaxTree(view.state);
            const props = tree.resolveInner(start, 1).type.prop(tokenClassNodeProp);
            if (props && IGNORE_TOKENS.test(props)) continue;
            const page = extractLocator(slice, m.index + m[0].length);
            // Skip the leading '@' so only AuthorYYYY is decorated/underlined.
            b.add(start + 1, end, citeMark(m[1], page));
          }
        }
        return b.finish();
      }
    },
    { decorations: (v) => v.decorations }
  );
}

class ZoteroCiteLinks extends Plugin {
  libraryNames = ['My Library'];

  async onload() {
    await this.loadSettings();
    this.addSettingTab(new ZCLSettingTab(this.app, this));

    this.refreshLibraries();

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
        this.localLibs = null;
        await this.localLibraries();
        await this.refreshLibraries();
        new Notice(`zotero-cite-links: searching ${this.libraryNames.join(', ')}`);
      },
    });
  }

  onunload() {
    document.body.classList.remove('zcl-mod-held');
  }

  async loadSettings() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }

  async refreshLibraries() {
    const groups = await bbtRpc(this.settings.zoteroPort, 'user.groups', []);
    if (Array.isArray(groups) && groups.length) {
      this.libraryNames = groups.map((g) => g.name).filter(Boolean);
    }
  }

  async findAttachment(citekey) {
    for (const lib of this.libraryNames) {
      const attachments = await bbtRpc(this.settings.zoteroPort, 'item.attachments', [citekey, lib]);
      // BBT reports `path: null` for files never downloaded, but may still give
      // a path for a file that has since gone missing, so check the disk too.
      const onDisk = Array.isArray(attachments)
        ? attachments.filter((a) => a && a.path && fs.existsSync(a.path))
        : attachments;
      const best = pickAttachment(onDisk);
      if (best) return best;
    }
    return null;
  }

  async findSelectUrl(citekey) {
    for (const lib of this.libraryNames) {
      const results = await bbtRpc(this.settings.zoteroPort, 'item.search', [citekey, lib]);
      if (!Array.isArray(results) || results.length === 0) continue;
      const exact = results.find((r) => (r && (r['citation-key'] || r.citekey)) === citekey);
      const r = exact || results[0];
      const id = (r && r.id) || '';
      const groupMatch = id.match(/groups\/(\d+)\/items\/([A-Z0-9]+)/);
      if (groupMatch) return `zotero://select/groups/${groupMatch[1]}/items/${groupMatch[2]}`;
      const userMatch = id.match(/users\/\d+\/items\/([A-Z0-9]+)/);
      if (userMatch) return `zotero://select/library/items/${userMatch[1]}`;
    }
    return null;
  }

  // Library list for the local API: [{ api: 'users/0' | 'groups/<id>',
  // zotero: 'library' | 'groups/<id>' }], or null if the API is unavailable.
  async localLibraries() {
    if (this.localLibs) return this.localLibs;
    const port = this.settings.zoteroPort;
    const r = await localApiGet(port, '/api/users/0/groups');
    if (!r || r.status !== 200) {
      if (r && r.status === 403 && !this.localApiHintShown) {
        this.localApiHintShown = true;
        new Notice(
          'Zotero Cite Links: Zotero\'s local API is off, so Better BibTeX is used instead. ' +
          'For better attachment choice, enable Zotero → Settings → Advanced → ' +
          '"Allow other applications on this computer to communicate with Zotero".',
          15000
        );
      }
      return null;
    }
    const libs = [{ api: 'users/0', zotero: 'library' }];
    for (const g of Array.isArray(r.json) ? r.json : []) {
      const id = g && (g.id || (g.data && g.data.id));
      if (id) libs.push({ api: `groups/${id}`, zotero: `groups/${id}` });
    }
    this.localLibs = libs;
    return libs;
  }

  // Citekey suggestions: Zotero's local API, else Better BibTeX's search.
  async searchCitekeys(query) {
    let items = [];
    const libs = await this.localLibraries();
    if (libs) {
      for (const lib of libs) {
        const r = await localApiGet(
          this.settings.zoteroPort,
          `/api/${lib.api}/items/top?q=${encodeURIComponent(query)}&limit=25`
        );
        if (r && r.status === 200 && Array.isArray(r.json)) {
          items.push(...r.json.map(fromLocalItem).filter((x) => x.citekey));
        }
      }
    }
    if (!items.length) {
      const res = await bbtRpc(this.settings.zoteroPort, 'item.search', [query]);
      if (Array.isArray(res)) items = res.map(fromCsl).filter((x) => x.citekey);
    }
    return rankSuggestions(query, items);
  }

  // Returns { openUrl, annotations } or null to fall back to Better BibTeX.
  async resolveViaLocalApi(citekey) {
    const libs = await this.localLibraries();
    if (!libs) return null;
    const port = this.settings.zoteroPort;
    for (const lib of libs) {
      const r = await localApiGet(
        port,
        `/api/${lib.api}/items/top?q=${encodeURIComponent(citekey)}&limit=50`
      );
      if (!r || r.status !== 200 || !Array.isArray(r.json)) continue;
      const item = r.json.find((it) => it && it.data && it.data.citationKey === citekey);
      if (!item) continue;
      const best = item.links && item.links.attachment;
      // attachmentSize is omitted when the file isn't on this machine (issue #2):
      // select the item rather than open a file that isn't there.
      if (!best || best.attachmentSize == null) {
        return { openUrl: `zotero://select/${lib.zotero}/items/${item.key}`, annotations: null };
      }
      const attKey = String(best.href).split('/').pop();
      const kids = await localApiGet(port, `/api/${lib.api}/items/${attKey}/children`);
      const annotations = kids && kids.status === 200 ? toPageAnnotations(kids.json) : [];
      let filePath = null;
      const u = await localApiGet(port, `/api/${lib.api}/items/${attKey}/file/view/url`);
      if (u && u.status === 200 && /^file:/.test(u.text)) {
        try { filePath = fileURLToPath(u.text.trim()); } catch { /* leave null */ }
      }
      return { openUrl: `zotero://open-pdf/${lib.zotero}/items/${attKey}`, annotations, filePath };
    }
    return null;
  }

  async resolveOpenUrl(citekey) {
    const viaLocal = await this.resolveViaLocalApi(citekey);
    if (viaLocal) return viaLocal;
    let attachment = await this.findAttachment(citekey);
    if (!attachment) {
      await this.refreshLibraries();
      attachment = await this.findAttachment(citekey);
    }
    if (attachment) {
      return { openUrl: attachment.open, annotations: attachment.annotations || [], filePath: attachment.path };
    }
    const selectUrl = await this.findSelectUrl(citekey);
    return selectUrl ? { openUrl: selectUrl, annotations: null } : null;
  }

  // Cached per file and modification time; any failure just means no extra info.
  async pdfPageInfo(filePath) {
    try {
      const { mtimeMs } = await fs.promises.stat(filePath);
      const cacheKey = `${filePath}|${mtimeMs}`;
      this.pdfInfoCache = this.pdfInfoCache || new Map();
      if (!this.pdfInfoCache.has(cacheKey)) {
        const pdfjs = this.pdfjs || (this.pdfjs = await loadPdfJs());
        this.pdfInfoCache.set(cacheKey, await readPdfPageInfo(pdfjs, filePath));
      }
      return this.pdfInfoCache.get(cacheKey);
    } catch {
      return {};
    }
  }

  async openCitation(citekey, page) {
    if (!citekey) return;
    const resolved = await this.resolveOpenUrl(citekey);
    if (!resolved) {
      // Zotero answers /connector/ping whenever it's running, add-ons or not.
      const port = this.settings.zoteroPort;
      const ping = await localApiGet(port, '/connector/ping');
      new Notice(
        ping && ping.status === 200
          ? `Zotero Cite Links: citation key @${citekey} not found in Zotero.`
          : port === DEFAULT_SETTINGS.zoteroPort
            ? "Zotero Cite Links: couldn't reach Zotero. Is it running?"
            : `Zotero Cite Links: couldn't reach Zotero on port ${port} (set in this plugin's settings). Is it running?`
      );
      return null;
    }
    const { openUrl, annotations, filePath } = resolved;
    let finalUrl = openUrl;
    if (openUrl.includes('open-pdf') && page) {
      const info = { annotations };
      if (!annotationPage(annotations, page) && filePath && /\.pdf$/i.test(filePath)) {
        Object.assign(info, await this.pdfPageInfo(filePath));
      }
      const pageParam = computePageParam(page, info);
      if (pageParam) finalUrl = `${openUrl}?page=${pageParam}`;
    }
    window.open(finalUrl);
    return finalUrl;
  }

  processReadingMode(rootEl) {
    const walker = rootEl.doc.createNodeIterator(rootEl, NodeFilter.SHOW_TEXT);
    const toReplace = [];
    let node;
    while ((node = walker.nextNode())) {
      const parent = node.parentElement;
      if (!parent) continue;
      const tag = parent.tagName;
      if (tag === 'CODE' || tag === 'PRE' || tag === 'A') continue;
      const text = node.nodeValue;
      if (!text || text.indexOf('@') < 0) continue;
      CITE_RX.lastIndex = 0;
      if (!CITE_RX.test(text)) continue;
      toReplace.push(node);
    }
    for (const node of toReplace) {
      const text = node.nodeValue;
      const frag = document.createDocumentFragment();
      let last = 0;
      CITE_RX.lastIndex = 0;
      let m;
      while ((m = CITE_RX.exec(text)) !== null) {
        const start = m.index;
        const end = start + m[0].length;
        if (start > last) frag.appendChild(document.createTextNode(text.slice(last, start)));
        const page = extractLocator(text, end);
        // Keep the '@' outside the styled/clickable span so only AuthorYYYY
        // gets the underline.
        frag.appendChild(document.createTextNode('@'));
        const span = document.createElement('span');
        span.className = 'zcl-cite';
        span.dataset.citekey = m[1];
        if (page) span.dataset.page = page;
        span.textContent = m[1];
        frag.appendChild(span);
        last = end;
      }
      if (last < text.length) frag.appendChild(document.createTextNode(text.slice(last)));
      node.parentNode.replaceChild(frag, node);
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
    const page = el.getAttribute('data-page') || null;
    return key ? { key, page } : null;
  }

  onMouseDown = (evt) => {
    if (evt.button !== 0) return;
    if (!this.isOpenModifier(evt)) return;
    if (!this.hitFromTarget(evt.target)) return;
    evt.preventDefault();
    evt.stopPropagation();
  };

  onClick = (evt) => {
    if (evt.button !== 0) return;
    if (!this.isOpenModifier(evt)) return;
    const hit = this.hitFromTarget(evt.target);
    if (!hit) return;
    evt.preventDefault();
    evt.stopPropagation();
    this.openCitation(hit.key, hit.page);
  };

  openAtCursor(view) {
    const editor = view.editor;
    const cursor = editor.getCursor();
    const line = editor.getLine(cursor.line);
    CITE_RX.lastIndex = 0;
    let m;
    let chosen = null;
    while ((m = CITE_RX.exec(line)) !== null) {
      const start = m.index;
      const end = start + m[0].length;
      if (cursor.ch >= start && cursor.ch <= end + 80) {
        chosen = { key: m[1], end };
        if (cursor.ch <= end) break;
      }
    }
    if (!chosen) {
      new Notice('No @citekey near cursor.');
      return;
    }
    const page = extractLocator(line, chosen.end);
    this.openCitation(chosen.key, page);
  }
};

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
            if (Number.isFinite(n) && n > 0) {
              this.plugin.settings.zoteroPort = n;
              await this.plugin.saveSettings();
            }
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
  pickAttachment, isSupplementary, computePageParam, toPageAnnotations,
  offsetFromAnnotations, offsetFromPageText, meaningfulLabels, readPdfPageInfo,
  suggestQuery, rankSuggestions, fromLocalItem, fromCsl, describeSuggestion, CitekeySuggest,
};
