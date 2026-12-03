'use strict';

const { Plugin, PluginSettingTab, Setting, Notice, MarkdownView, Platform } = require('obsidian');
const { Decoration, ViewPlugin } = require('@codemirror/view');
const { RangeSetBuilder } = require('@codemirror/state');
const { syntaxTree, tokenClassNodeProp } = require('@codemirror/language');
const http = require('http');
const fs = require('fs');

const CITE_RX = /(?<![A-Za-z0-9_@.])@([A-Za-z][A-Za-z0-9_:.\-]*[A-Za-z0-9])/g;
const LOCATOR_RX = /^\s*,\s*(?:pp?\.\s*)?(\d+)(?![\d:])/;
const IGNORE_TOKENS = /code|math|templater|hashtag/;
const BBT_PATH = '/better-bibtex/json-rpc';
const RPC_TIMEOUT_MS = 2000;

const DEFAULT_SETTINGS = {
  zoteroPort: 23119,
  modifier: 'mod',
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
          try { json = JSON.parse(data); } catch { /* non-JSON error body */ }
          resolve({ status: res.statusCode, json });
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

function computePageParam(annotations, requestedPage) {
  if (!requestedPage) return null;
  const n = Number(requestedPage);
  if (!Number.isFinite(n)) return null;
  if (!Array.isArray(annotations) || annotations.length === 0) {
    return String(requestedPage);
  }
  const labelToIdx = new Map();
  let maxIdx = -1;
  for (const a of annotations) {
    const label = a && a.annotationPageLabel;
    const idx = a && a.annotationPosition && a.annotationPosition.pageIndex;
    if (label != null && typeof idx === 'number') {
      labelToIdx.set(String(label), idx);
      if (idx > maxIdx) maxIdx = idx;
    }
  }
  const exact = labelToIdx.get(String(requestedPage));
  if (typeof exact === 'number') return String(exact + 1);
  if (maxIdx >= 0 && n > maxIdx + 1) return '1';
  return String(requestedPage);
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
      return { openUrl: `zotero://open-pdf/${lib.zotero}/items/${attKey}`, annotations };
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
      return { openUrl: attachment.open, annotations: attachment.annotations || [] };
    }
    const selectUrl = await this.findSelectUrl(citekey);
    return selectUrl ? { openUrl: selectUrl, annotations: null } : null;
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
    const { openUrl, annotations } = resolved;
    let finalUrl = openUrl;
    if (openUrl.includes('open-pdf')) {
      const pageParam = computePageParam(annotations, page);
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
module.exports._test = { pickAttachment, isSupplementary, computePageParam, toPageAnnotations };
