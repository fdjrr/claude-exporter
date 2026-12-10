# Claude Exporter

A small browser extension for **Chrome, Edge and Firefox** that saves a Claude
conversation — and every file attached to it — as **one ZIP archive**.

Works on both surfaces:

| Page | What it is | Needs sign-in |
| --- | --- | --- |
| `https://claude.ai/chat/<uuid>` | Your own conversation | yes |
| `https://claude.ai/share/<uuid>` | A public share link | no |

No build step. The only third-party code is [fflate](https://github.com/101arrowz/fflate)
(0.8.2, MIT, 32 KB) vendored under `src/vendor/` so the extension stays MV3-legal
— manifest v3 forbids loading code from a CDN.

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

Two ways, both produce the same archive:

- **On the page** — open a conversation; a floating **Export ZIP** button
  appears in the bottom-right corner. While files download the label counts
  them (`Files 2/6 …`), then becomes *Saved* or *Export failed*, and a toast
  confirms the filename.
- **From the toolbar** — click the extension icon. *Export current tab* uses
  the active conversation, or any other claude.ai conversation tab that is
  open; or paste a link and choose *Export this link*. If the conversation
  isn't open in a tab yet, it is opened in the background automatically.

The `.zip` lands in your normal Downloads folder.

---

## What's in the archive

```
maksud-isi-file-d28aace7.zip
├── conversation.md      full transcript — text, thinking, tool calls and results
├── manifest.json        what each file is, where it came from, whether it made it
└── files/               every attachment, flat, one folder
    ├── dashboard.html
    ├── data.json
    ├── template.html
    ├── build_data.py
    └── build_html.py
```

`conversation.md` opens as plain Markdown anywhere: the conversation title as
`h1`, then `## Human` / `## Claude` sections in order. Tool calls and their
results are collapsed into `<details>` blocks, one per call, paired across
messages by `tool_use_id`. HTML tags inside prose are escaped so a share link cannot inject
live markup into a viewer, while fenced code stays byte-for-byte. Fenced code
picks a fence longer than anything it
contains, and headings inside a message are demoted to `h3` so only the
conversation's own structure sits at `h1`/`h2`.

`manifest.json` looks like:

```json
{
  "generator": "claude-exporter",
  "version": "2.0.0",
  "conversation": {
    "uuid": "d28aace7-ffcc-4c44-a2ca-6032b9b8e4b8",
    "title": "Maksud isi file",
    "url": "https://claude.ai/chat/d28aace7-ffcc-4c44-a2ca-6032b9b8e4b8",
    "messages": 4,
    "model": ""
  },
  "exported_at": "2026-12-10T03:41:22.118Z",
  "files": [
    {
      "path": "files/dashboard.html",
      "kind": "artifact",
      "source": "/mnt/user-data/outputs/dashboard.html",
      "bytes": 2250929,
      "status": "ok"
    }
  ]
}
```

`kind` is one of `upload` (you attached it), `attachment` (a snippet claude.ai
inlined in the conversation JSON) or `artifact` (a file Claude produced).

A file that cannot be fetched does **not** abort the export: it is recorded
with `"status": "unavailable"` and an `error`, kept out of the ZIP, and counted
in the toast (*3 file(s) unavailable*). A partial archive beats no archive.

### Name collisions

Everything is flattened into one `files/` folder, so the second `data.json`
becomes `data-2.json`, the third `data-3.json`. Names are also made
filesystem-safe: path separators become `-`, leading dots are dropped,
Windows-reserved stems (`con`, `nul`, `com1`, …) get a `_` prefix, and names
over 120 characters are truncated with their extension kept.

---

## How it works

Both pages are client-rendered — **the HTML contains no conversation text**. The
extension calls the same JSON APIs the page itself calls:

**Share** — no session needed:

```
GET /api/chat_snapshots/<uuid>?rendering_mode=messages&render_all_tools=true&…
```

**Chat** — uses the tab's existing signed-in cookies:

```
GET /api/organizations
GET /api/organizations/<org>/chat_conversations/<uuid>?tree=False&rendering_mode=messages&render_all_tools=true
GET /api/organizations/<org>/conversations/<uuid>/wiggle/download-file?path=<path>
```

Both conversation endpoints return the same shape, so one renderer handles
both:

```
chat_messages[] → { sender, created_at, content[] }
content[]       → text | thinking | tool_use | tool_result
```

Every request is a plain same-origin `fetch` from the claude.ai tab's own
content script, with `credentials: 'include'`. There is no token handling, no
HTML scraping, and no CORS problem — the browser's own Cloudflare cookie
answers for us.

Attachments come from four places, all already in that JSON:

| Source | Field | Getting the bytes |
| --- | --- | --- |
| Your uploads | `msg.files[] → { file_name, path }` | HTTP (download route) |
| Inlined snippets | `msg.attachments[] → extracted_content` | already text, no call |
| Claude's output files | `tool_result.structured_content.path` | HTTP (download route) |
| Pasted images and PDFs | `image` / `document` blocks with `source.type === 'base64'` | decoded locally |

Base64 media is decoded in the tab and written straight into the archive as
`files/message-<n>-<image|document>-<k>.<ext>`. The Markdown links to exactly
that name, so the transcript never carries raw base64 and the file it points at
is always there. A block with an `http(s)` source is inlined as a remote image
instead, since there is nothing to save.

The ZIP is built **in the content script**, not in the service worker — MV3
service workers have no DOM and no easily-usable `Blob` download path here.
`fflate.zipSync` runs over `{ 'conversation.md': …, 'manifest.json': …, 'files/…': … }`
and one `Blob` URL is handed to an `<a download>`.

| File | Role |
| --- | --- |
| `src/export-core.js` | JSON → Markdown, URL parsing, filename, download helper. No dependencies; runs in Node for the tests. |
| `src/extract.js` | Chooses the share or chat API, resolves the org, returns `{snapshot, surface, download}`. |
| `src/files.js` | Enumerates the three attachment sources, makes names safe and unique, downloads with bounded concurrency. Transport-agnostic. |
| `src/archive.js` | Builds `manifest.json` and the ZIP bytes. |
| `src/content.js` | Floating button, toast, `ce:ping` / `ce:export` message handling, pipeline orchestration. |
| `src/popup.js` / `popup.html` | Finds or opens the right claude.ai tab, then sends `ce:export`. |
| `src/manifest.json` | MV3 manifest for Chrome **and** Firefox. |
| `src/vendor/fflate.umd.js` | fflate 0.8.2, MIT. |

The popup has no network access of its own: it only ensures a tab exists and
relays the command, so the export always runs in the origin that owns the
session.

---

## Tests

```bash
npm test
```

That runs four suites, with no dependencies to install:

| Suite | Covers |
| --- | --- |
| `tests/run.js` | Renderer against a real snapshot: message counts, cross-message tool pairing, reverse-order results, image blocks, fence safety, heading demotion, raw-HTML neutralisation, URL parsing for both surfaces. Writes `tests/output.md`. |
| `tests/files.test.js` | All four attachment sources found; duplicate paths fetched once; inline base64 decoded and named to match the Markdown; `../` traversal and reserved names sanitised; a 404 marks one file `unavailable` without failing the run. |
| `tests/archive.test.js` | Manifest shape and deterministic ordering; ZIP entries flat under `files/`; unavailable files absent from the ZIP but present in the manifest; bytes round-trip through `unzipSync`. |
| `tests/extract.test.js` | Both surfaces against a fake `fetch`: exact request URLs and query strings, credential posture, org resolution (first hit wins, per-conversation caching, fall-through when an org cannot see the chat), path encoding for file downloads, and the 401/403/404/5xx/non-JSON error mapping. |

---

## Known limitations

- **Share links and files.** File download from a share uses the snapshot's
  file route, which claude.ai only serves when the sharer allowed file access.
  When it doesn't, files are listed in the manifest as `unavailable` — this is
  a server-side permission, not something the extension can work around.
  Exporting from `/chat/` while signed in has no such restriction.
- **One conversation at a time.** No batch export of many links.
- **Extended thinking** appears only when claude.ai includes it in the snapshot
  JSON; shares usually omit it.
- **Very large archives** are held in memory before download. A conversation
  with a few hundred MB of attachments may take a while and needs the RAM.
- **claude.ai can change its private APIs.** If every request starts returning
  404, the routes in `src/extract.js` are the first thing to check.

---

## Privacy

The extension talks only to `claude.ai` and writes only to your Downloads
folder. No analytics, no external servers, no stored credentials, no
third-party network requests.
