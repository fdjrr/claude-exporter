/**
 * Collect every downloadable file that belongs to a conversation.
 *
 * Three sources, all present in the JSON the extractor already has:
 *
 *   msg.files[]                  uploads the user attached to a turn
 *   msg.attachments[]            code/text snippets, bytes inline as
 *                                `extracted_content` — no network needed
 *   tool_result.structured_content.path
 *                                files Claude produced (create_file, view)
 *
 * Chats and shares do not expose the same download route, so the caller passes
 * a `download(path)` function that knows which API to call. Everything here is
 * transport-agnostic and therefore testable in plain Node.
 *
 * A file that cannot be fetched is recorded with status 'unavailable' rather
 * than aborting the export: a partial archive beats no archive.
 */
(function (root) {
  'use strict';

  const MAX_NAME_LEN = 120;
  /** Longer than this and a "dot suffix" is a name, not an extension. */
  const MAX_EXT_LEN = 16;

  /**
   * Trim the edges that a filesystem would otherwise silently drop. Windows
   * strips trailing dots and spaces on create, so `report.` and `report` land
   * as the same file — after `uniqueName` already promised they were distinct.
   */
  function stripEdges(s) {
    return s.replace(/^[.\s]+/, '').replace(/[.\s]+$/, '');
  }

  /** Strip anything that could escape the archive's `files/` folder or upset a filesystem. */
  function safeName(name, fallback) {
    let n = stripEdges(
      String(name || '')
        .replace(/[\u0000-\u001f\u007f]/g, '')   // control chars
        .replace(/[\\/]+/g, '-'),                // path separators
    );
    // Windows reserves these stems regardless of extension.
    n = n.replace(/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i, '_$1$2');
    if (n.length > MAX_NAME_LEN) {
      // Only a real-looking extension is preserved. `data.<200 chars>` is not
      // an extension, and slicing to a negative length would grow the name.
      const dot = n.lastIndexOf('.');
      const tail = dot > 0 ? n.slice(dot) : '';
      const ext = tail.length <= MAX_EXT_LEN ? tail : '';
      const stem = ext ? n.slice(0, -ext.length) : n;
      // Re-strip: truncation can leave a dangling separator at the cut.
      n = stripEdges(stem.slice(0, MAX_NAME_LEN - ext.length)) + ext;
    }
    return n || fallback || 'file';
  }

  /**
   * Give every file a unique flat name. The archive keeps one `files/` folder,
   * so the second `data.json` becomes `data-2.json`.
   */
  function uniqueName(name, taken) {
    if (!taken.has(name)) return name;
    const dot = name.lastIndexOf('.');
    const stem = dot > 0 ? name.slice(0, dot) : name;
    const ext = dot > 0 ? name.slice(dot) : '';
    for (let i = 2; ; i += 1) {
      const candidate = `${stem}-${i}${ext}`;
      if (!taken.has(candidate)) return candidate;
    }
  }

  /**
   * base64 → bytes. `atob` exists in the browser but not in Node < 16, and
   * Node's Buffer is absent in the content script, so pick whichever is there.
   */
  function decodeBase64(data) {
    const clean = String(data).replace(/\s+/g, '');
    if (typeof atob === 'function') {
      const bin = atob(clean);
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
      return out;
    }
    return new Uint8Array(Buffer.from(clean, 'base64'));
  }

  function baseName(path) {
    const s = String(path || '');
    const cut = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
    return cut >= 0 ? s.slice(cut + 1) : s;
  }

  /**
   * Enumerate candidates without touching the network. Ordering is stable:
   * uploads and attachments are listed per message, artifacts are discovered in
   * document order, and duplicate `path`s are only downloaded once.
   */
  function collectCandidates(snapshot, options = {}) {
    const messages = Array.isArray(snapshot.chat_messages) ? snapshot.chat_messages : [];
    const seenPaths = new Set();
    const seenInline = new Set();
    const out = [];

    const pushInline = (att, index) => {
      const name = att.file_name || att.name || `attachment-${index}`;
      const key = `${name}:${att.file_size ?? ''}`;
      if (seenInline.has(key)) return;
      seenInline.add(key);
      out.push({
        kind: 'attachment',
        name,
        source: null,
        inline: String(att.extracted_content ?? ''),
      });
    };

    const pushRemote = (path, name, kind) => {
      if (!path || seenPaths.has(path)) return;
      seenPaths.add(path);
      out.push({ kind, name: name || baseName(path), source: path, inline: null });
    };

    for (const msg of messages) {
      const files = Array.isArray(msg.files) ? msg.files : [];
      for (const f of files) {
        // Older payloads carry bare UUID strings with no path — nothing to fetch.
        if (typeof f === 'string') continue;
        if (!f || typeof f !== 'object' || !f.path) continue;
        pushRemote(f.path, f.file_name, 'upload');
      }

      const atts = Array.isArray(msg.attachments) ? msg.attachments : [];
      for (const a of atts) {
        if (a && typeof a === 'object' && typeof a.extracted_content === 'string') {
          pushInline(a, out.length);
        }
      }

      for (const b of Array.isArray(msg.content) ? msg.content : []) {
        if (!b || b.type !== 'tool_result') continue;
        const sc = b.structured_content;
        const path = sc && typeof sc.path === 'string' ? sc.path : null;
        // `view` on an input file would re-download an upload we already have.
        if (path && !seenPaths.has(path)) pushRemote(path, null, 'artifact');
      }
    }

    // Inline base64 images and PDFs never touch the network. They are already
    // named by export-core's collectMedia, which the Markdown references, so
    // the name is fixed here rather than run through safeName/uniqueName.
    const collectMedia = options.collectMedia;
    if (typeof collectMedia === 'function') {
      for (const m of collectMedia(snapshot)) {
        if (!m.block.source.data || typeof m.block.source.data !== 'string') continue;
        out.push({
          kind: m.kind,
          name: m.name,
          source: null,
          type: 'base64',
          data: m.block.source.data,
          inline: null,
        });
      }
    }

    return out;
  }

  /**
   * Download every candidate. `download(path)` resolves to a Uint8Array.
   * Runs at most `concurrency` fetches at once and never rejects: failures come
   * back in the record's `status`/`error` fields.
   */
  async function collectFiles(snapshot, download, options = {}) {
    const concurrency = options.concurrency || 3;
    const onProgress = options.onProgress || (() => {});
    const candidates = collectCandidates(snapshot, { collectMedia: options.collectMedia });
    const taken = new Set(['conversation.md', 'manifest.json']);
    const records = new Array(candidates.length);
    let done = 0;

    async function run(index) {
      const c = candidates[index];
      // Media names are already unique and are referenced verbatim in the
      // Markdown; running them through safeName would break that link.
      const name = c.type === 'base64'
        ? c.name
        : uniqueName(safeName(c.name, `${c.kind}-${index + 1}`), taken);
      taken.add(name);
      const record = {
        name,
        path: `files/${name}`,
        kind: c.kind,
        source: c.source,
        bytes: null,
        status: 'ok',
        error: null,
      };
      try {
        if (c.type === 'base64') {
          record.bytes = decodeBase64(c.data);
        } else if (c.inline !== null) {
          record.bytes = new TextEncoder().encode(c.inline);
        } else {
          record.bytes = await download(c.source);
        }
      } catch (err) {
        record.status = 'unavailable';
        record.error = err && err.message ? err.message : String(err);
        record.bytes = null;
      }
      records[index] = record;
      done += 1;
      onProgress(done, candidates.length, name);
    }

    let next = 0;
    const workers = Array.from({ length: Math.min(concurrency, candidates.length) }, async () => {
      while (next < candidates.length) {
        const i = next;
        next += 1;
        await run(i);
      }
    });
    await Promise.all(workers);
    return records;
  }

  const api = { safeName, uniqueName, collectCandidates, collectFiles, decodeBase64 };

  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.CEFiles = api;
})(typeof globalThis !== 'undefined' ? globalThis : self);
