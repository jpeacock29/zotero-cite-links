# Zotero Cite Links

Cmd-click a Pandoc-style `@citekey` in an Obsidian note to open the cited PDF in Zotero — at the page from the citation's locator, matched to the page numbers printed in the source. Type `@` to autocomplete citekeys from your Zotero library.

`[@hickman1987, p. 8]` → Cmd-click `hickman1987` → Zotero opens the linked PDF at page 8.

## Why

Obsidian's citation-aware plugins (e.g. Pandoc Reference List) show a bibliography sidebar and tooltips, but their best "open" action drops you in the Zotero collection view — you still have to navigate to the PDF and the page yourself. This plugin closes the last step.

## Requirements

- Obsidian 1.4.0+ (desktop only — uses Node `http` against localhost).
- [Zotero](https://www.zotero.org/), running, and at least one of:
  - **Zotero's local API (recommended):** Zotero 8 or later, with Zotero → Settings → Advanced → *Allow other applications on this computer to communicate with Zotero* turned on. Citation keys are read from Zotero's own Citation Key field, and Zotero picks which attachment to open.
  - **[Better BibTeX](https://retorque.re/zotero-better-bibtex/)**, used automatically when the local API is off or doesn't find a key.

Better BibTeX is **optional** if the local API is on. Note that Zotero doesn't generate citation keys itself, so without Better BibTeX you'd fill in each item's Citation Key field by hand; most people use Better BibTeX to generate them, and then either setup works.

This plugin communicates only with your local Zotero (its local API and Better BibTeX's JSON-RPC endpoint) over `127.0.0.1`, to resolve citation keys to their PDF attachments and page locators — no data leaves your machine, and it makes no other network requests.

**Files outside your vault:** to map a citation's printed page number to the right PDF page, the plugin reads (never writes) the cited PDF from your Zotero storage folder, and checks that attachment files exist before opening them. Nothing is copied or sent anywhere.

## Installation

### From the community plugin directory

In Obsidian, open **Settings → Community plugins → Browse**, search for **Zotero Cite Links**, then **Install** and **Enable**. See the [directory listing](https://community.obsidian.md/plugins/zotero-cite-links).

### Manual

1. Download `main.js`, `manifest.json`, and `styles.css` from the latest [release](https://github.com/jpeacock29/zotero-cite-links/releases).
2. Place them in `<vault>/.obsidian/plugins/zotero-cite-links/`.
3. Reload Obsidian → Settings → Community plugins → enable **Zotero Cite Links**.

## Usage

- **Cmd-click** any `@citekey` in a note. If the citation includes a page locator (`[@key, p. 5]` or `[@key, 5]`), the PDF opens at that page. The locator is read as the page number printed in the source, so front matter and journal pagination are accounted for, using (in order) your Zotero annotations on that page, the PDF's own page labels, the offset implied by your other annotations, and page numbers printed in headers and footers.
- **Autocomplete:** type `@` and two characters to get matching citekeys, shown with author, year and title. **Tab** or **Enter** inserts the highlighted one.
- If a citekey isn't in Zotero, or Zotero isn't running, a notice says so.
- **Command palette** → "Zotero Cite Links: Open citation at cursor in Zotero" — opens the citekey nearest the cursor without clicking. Useful in source mode or when you'd rather use a hotkey.
- **Command palette** → "Zotero Cite Links: Refresh Zotero library list" — re-reads the list of libraries to search (your library and groups) and says whether it's using the local API or Better BibTeX. Run after adding a new Zotero group.

## Settings

- **Zotero port** — port of Zotero's local HTTP server (used by both the local API and Better BibTeX). Default `23119`.
- **Citekey autocomplete** — on by default; turn off to stop the `@` suggestions.
- **Click modifier** — choose between Cmd/Ctrl-click (default, doesn't interfere with normal editor text selection) or plain click.

## Acknowledgements

The Better BibTeX integration approach draws on patterns from [mgmeyers/obsidian-pandoc-reference-list](https://github.com/mgmeyers/obsidian-pandoc-reference-list).
