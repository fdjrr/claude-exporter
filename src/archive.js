/**
 * Assemble the export archive.
 *
 * Layout:
 *   <slug>-<uuid8>.zip
 *   ├── conversation.md
 *   ├── manifest.json
 *   └── files/<one flat folder, names already de-duplicated by files.js>
 *
 * fflate is loaded as a classic script before this file in the extension, and
 * required() in Node by the tests.
 */
(function (root) {
  'use strict';

  function getZip() {
    if (root.fflate && typeof root.fflate.zipSync === 'function') return root.fflate;
    if (typeof require === 'function') return require('./vendor/fflate.umd.js');
    throw new Error('ZIP library not loaded.');
  }

  /**
   * The extension's own version. In the browser this is the manifest's; in
   * Node it comes from package.json. `buildManifest` is the only place that
   * stamps it, so a release bump touches manifest.json and package.json and
   * nothing else — an archive never claims a version its code does not have.
   */
  function ownVersion() {
    try {
      if (root.chrome?.runtime?.getManifest) return root.chrome.runtime.getManifest().version;
      if (typeof require === 'function') return require('../package.json').version;
    } catch {
      /* fall through — the caller's meta.version still wins */
    }
    return '';
  }

  /**
   * Manifest describes what is in the archive without the reader having to open
   * every file: where each one came from and whether it made it in.
   */
  function buildManifest(snapshot, fileRecords, meta = {}) {
    return {
      generator: 'claude-exporter',
      version: meta.version || ownVersion(),
      conversation: {
        uuid: meta.uuid || '',
        title: meta.title || '',
        url: meta.url || '',
        messages: Array.isArray(snapshot.chat_messages) ? snapshot.chat_messages.length : 0,
        model: snapshot.model || '',
      },
      exported_at: new Date().toISOString(),
      files: fileRecords
        .map((r) => ({
          path: r.path,
          kind: r.kind,
          source: r.source,
          bytes: r.bytes ? r.bytes.length : 0,
          status: r.status,
          ...(r.error ? { error: r.error } : {}),
        }))
        // Stable order keeps re-exports of an unchanged conversation identical.
        .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
    };
  }

  /**
   * @param {object} input
   * @param {string} input.markdown     rendered conversation
   * @param {object} input.snapshot     source conversation JSON
   * @param {Array}  input.files        records from files.js
   * @param {object} [input.meta]       { uuid, title, url, version }
   * @returns {Uint8Array} zip bytes
   */
  function buildArchive(input) {
    const zip = getZip();
    const { markdown, snapshot, files = [], meta = {} } = input;
    const enc = zip.strToU8;

    const manifest = buildManifest(snapshot, files, meta);
    const entries = {
      'conversation.md': enc(markdown),
      'manifest.json': enc(JSON.stringify(manifest, null, 2)),
    };
    for (const f of files) {
      if (f.bytes) entries[f.path] = f.bytes;
    }

    // Level 6: default balance. Already-compressed uploads gain little from 9.
    return zip.zipSync(entries, { level: 6 });
  }

  const api = { buildArchive, buildManifest };

  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.CEArchive = api;
})(typeof globalThis !== 'undefined' ? globalThis : self);
