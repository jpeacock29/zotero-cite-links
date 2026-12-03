// Shared test setup: stubs the Obsidian and CodeMirror modules so main.js can
// be loaded under plain Node, and records notices.
const Module = require('module');
const path = require('path');

const notices = [];

class FakeEditorSuggest {
  constructor(app) {
    this.app = app;
    this.keys = {};
    this.scope = { register: (mods, key, fn) => { this.keys[key] = fn; } };
  }
  setInstructions(i) { this.instructions = i; }
  close() { this.closed = true; }
}

const obsidian = {
  Plugin: class {
    loadData() { return Promise.resolve(this.savedData || null); }
    saveData(d) { this.savedData = JSON.parse(JSON.stringify(d)); return Promise.resolve(); }
  },
  PluginSettingTab: class {},
  Setting: class {},
  EditorSuggest: FakeEditorSuggest,
  MarkdownView: class {},
  Platform: {},
  Notice: class { constructor(msg) { notices.push(msg); } },
  loadPdfJs: async () => { throw new Error('pdf.js is not available in tests'); },
};

const realLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === 'obsidian') return obsidian;
  if (request.startsWith('@codemirror/')) return {};
  return realLoad.call(this, request, ...rest);
};

const ZCL = require(path.join(__dirname, '..', 'main.js'));
const T = ZCL._test;

// A plugin instance wired to `port`, without Obsidian's onload.
async function makePlugin(port, settings = {}) {
  const p = new ZCL();
  await p.loadSettings();
  Object.assign(p.settings, { zoteroPort: port }, settings);
  p.client = new T.ZoteroClient(() => p.settings.zoteroPort);
  return p;
}

module.exports = { ZCL, T, notices, makePlugin };
