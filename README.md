# Claude Exporter

A small browser extension for **Chrome, Edge and Firefox** that saves a shared
Claude.ai conversation (`https://claude.ai/share/<uuid>`) as one readable
Markdown file — including tool calls, tool results, artifacts and citations.

No build step, no dependencies, no account. Anyone can install it and export
any public share link.

---

## Install

### Chrome / Edge / Brave / Opera

1. Download or clone this repository.
2. Open `chrome://extensions` (Edge: `edge://extensions`).
3. Turn on **Developer mode**.
4. Click **Load unpacked** and select the `src/` folder.

### Firefox

1. Open `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on…** and pick `src/manifest.json`.

Firefox temporary add-ons disappear when the browser closes. For a permanent
install, package the extension as an `.xpi` and sign it on
[addons.mozilla.org](https://addons.mozilla.org/developers/addon/submit/) (or
use Firefox Developer Edition with `xpinstall.signatures.required = false`).

```bash
# zip for the Web Store / AMO
cd src && zip -r ../claude-exporter.zip . -x '.*'
```

---

## Use

Two ways, both produce the same file:

- **On the page** — open any share link; a floating **Export Markdown** button
  appears in the bottom-right corner. Click it. Its label changes to
  *Exporting…*, then *Saved* or *Export failed*, and a short toast confirms the
  filename.
- **From the toolbar** — click the extension icon. *Export current tab* works
  when the active tab is a share link; or paste a link and choose
  *Export this link*. If the link isn't open in a tab yet, it is opened
  automatically.

The file lands in your normal Downloads folder.

---

## How it works

`claude.ai/share/<uuid>` is a client-rendered page — **the HTML contains no
conversation text at all**. The conversation is loaded from:

```
GET https://claude.ai/api/chat_snapshots/<uuid>
    ?rendering_mode=messages&render_all_tools=true&renders_source_card=true&renders_tally_table_bars=true
```

That endpoint returns structured JSON:

```
chat_messages[] → { sender, created_at, content[] }
content[]       → text | tool_use | tool_result | thinking
```

The extension performs this request **from a claude.ai tab** (content script),
so it is a same-origin call with the visitor's normal Cloudflare cookies —
no login, no token, no scraping of HTML.

| File | Role |
| --- | --- |
| `src/export-core.js` | JSON → Markdown, filename, URL parsing. Shared by content script, popup and tests. |
| `src/content.js` | Floating button, `fetch` of the snapshot, download trigger, popup messaging. |
| `src/popup.js` / `popup.html` | Finds or opens the right claude.ai tab, then sends `ce:export`. |
| `src/manifest.json` | MV3 manifest for Chrome **and** Firefox. |

---

## Tests

```bash
node tests/run.js
```

Runs the renderer against a real exported snapshot (`tests/fixtures/sample-share.json`)
and asserts message counts, tool pairing, fence safety and URL parsing.
The rendered sample is written to `tests/output.md`.

---

## Known limitations

- **Attachments**: if the share was created with `viewer_can_access_files: false`,
  attached files are listed by name/link but may not be downloadable by guests.
- **Artifacts** are linked, not embedded — the artifact lives at its own URL.
- **Extended thinking** blocks appear only if claude.ai includes them in the
  snapshot; public shares usually omit them.
- Batch export of many links at once is not included in v1.

---

## Privacy

The extension talks only to `claude.ai` and writes only to your Downloads
folder. No analytics, no external servers, no stored credentials.
