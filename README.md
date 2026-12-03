# Zotero Cite Links

Cmd-click (Ctrl-click on Windows and Linux) a Pandoc-style `@citekey` in an Obsidian note to open the cited PDF in Zotero at the cited page. Type `@` to autocomplete citekeys from your Zotero library.

`[@hickman1987, p. 8]` → Cmd-click `hickman1987` → Zotero opens the PDF at printed page 8.

## Why

Obsidian's citation plugins show bibliographies and tooltips, but opening a source still means finding the PDF in Zotero and scrolling to the page yourself. This plugin takes you straight there.

## Requirements

- Obsidian 1.4.0 or later, desktop only.
- [Zotero](https://www.zotero.org/), running.
- **Recommended setup:**
  1. Turn on Zotero's local API (Zotero 8 or later): Zotero → Settings → Advanced → *Allow other applications on this computer to communicate with Zotero*.
  2. Install [Better BibTeX](https://retorque.re/zotero-better-bibtex/) to generate citation keys.

The plugin works with just one of these. Without the local API, it falls back to Better BibTeX. Without Better BibTeX, it still works, but Zotero doesn't create citation keys on its own, so you'd have to fill in each item's Citation Key field yourself.

## Installation

### From the community plugin directory

In Obsidian, open **Settings → Community plugins → Browse**, search for **Zotero Cite Links**, then **Install** and **Enable**. See the [directory listing](https://community.obsidian.md/plugins/zotero-cite-links).

### Manual

1. Download `main.js`, `manifest.json`, and `styles.css` from the latest [release](https://github.com/jpeacock29/zotero-cite-links/releases).
2. Place them in `<vault>/.obsidian/plugins/zotero-cite-links/`.
3. Reload Obsidian → Settings → Community plugins → enable **Zotero Cite Links**.

## Usage

- **Open a citation:** Cmd-click a citekey. With a page locator (`[@key, p. 5]`, `[@key, 5]` or `[@key, p. xiv]`), the PDF opens at that page as printed in the source, even when the PDF numbers its pages differently (front matter, journal articles).
- **Autocomplete:** type `@` and two characters to see matching citekeys with author, year and title. **Tab** or **Enter** inserts one.
- **Command palette:**
  - *Open citation at cursor in Zotero* — opens the citekey nearest the cursor, for use with a hotkey.
  - *Refresh Zotero library list* — run after adding a Zotero group library.

## Settings

- **Zotero port** — default `23119`. Only change it if you've changed Zotero's.
- **Citekey autocomplete** — on by default.
- **Click modifier** — Cmd/Ctrl-click (default) or plain click.

## Privacy

- **Network:** the plugin talks only to Zotero on your own computer (`127.0.0.1`), through Zotero's local API and Better BibTeX. Nothing leaves your machine.
- **Files outside your vault:** to find the right page, the plugin reads the cited PDF from your Zotero storage folder. It never changes or copies it.

## Acknowledgements

The Better BibTeX integration approach draws on patterns from [mgmeyers/obsidian-pandoc-reference-list](https://github.com/mgmeyers/obsidian-pandoc-reference-list).
