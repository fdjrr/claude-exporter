/**
 * Claude Exporter — toolbar popup.
 *
 * Strategy: the Markdown is always produced by the content script running in a
 * claude.ai tab (same origin → no Cloudflare friction, Blob download survives
 * popup close). The popup only ensures such a tab exists and relays the command.
 */
(function () {
  'use strict';

  const X = globalThis.ClaudeExporter;
  // Firefox exposes `browser.*` returning promises; Chromium's `chrome.*`
  // returns promises for tabs.query/create/update too, but prefers the
  // callback form. Using `api` keeps one await-based code path on both.
  const api = globalThis.browser || globalThis.chrome;
  const $ = (id) => document.getElementById(id);
  const urlInput = $('url');
  const btnCurrent = $('current');
  const btnPaste = $('paste');
  const statusEl = $('status');

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  /** Must match the `js` order in manifest.json's content_scripts block. */
  const MODULES = [
    'vendor/fflate.umd.js',
    'export-core.js',
    'extract.js',
    'files.js',
    'archive.js',
    'content.js',
  ];

  function setStatus(kind, message) {
    statusEl.className = `show ${kind}`;
    statusEl.textContent = message;
  }

  function setBusy(busy) {
    for (const b of [btnCurrent, btnPaste]) b.disabled = busy;
  }

  // --------------------------------------------------------------- tab flow

  function isConversationUrl(u) {
    return !!X.parseConversationRef(u);
  }

  function canonicalUrl(ref) {
    return ref.surface === 'chat'
      ? X.canonicalChatUrl(ref.uuid)
      : X.canonicalShareUrl(ref.uuid);
  }

  async function getActiveTab() {
    const [tab] = await api.tabs.query({ active: true, currentWindow: true });
    return tab;
  }

  /**
   * Return a claude.ai tab whose content script is alive, opening the URL in a
   * new tab when it isn't already open anywhere.
   *
   * No tab is ever activated here. Activating a tab dismisses the popup in
   * Chromium, taking this JS context and the pending `await` with it, so the
   * export would silently never fire. A background tab runs the content
   * script and its Blob download perfectly well — that is exactly how the
   * paste-a-link flow already works.
   */
  async function ensureTab(ref) {
    if (ref) {
      const target = canonicalUrl(ref);
      const tabs = await api.tabs.query({ url: '*://*.claude.ai/*' });
      // Same UUID on the other surface is a different page; match both.
      const match = tabs.find((t) => {
        const r = t.url && X.parseConversationRef(t.url);
        return r && r.uuid === ref.uuid && r.surface === ref.surface;
      });
      if (match) {
        await waitForReady(match.id);
        return match.id;
      }
      const created = await api.tabs.create({ url: target, active: false });
      await waitForReady(created.id);
      return created.id;
    }

    const active = await getActiveTab();
    if (active && active.id && active.url && isConversationUrl(active.url)) {
      await waitForReady(active.id);
      return active.id;
    }

    const [tab] = await api.tabs.query({
      url: ['*://*.claude.ai/chat/*', '*://*.claude.ai/share/*'],
    });
    if (tab) {
      await waitForReady(tab.id);
      return tab.id;
    }
    throw new Error('Open a claude.ai conversation first — none was found.');
  }

  /** Poll until the content script answers `ce:ping` (with a timeout). */
  async function waitForReady(tabId) {
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      try {
        const reply = await api.tabs.sendMessage(tabId, { type: 'ce:ping' });
        if (reply && reply.ok) return tabId;
      } catch {
        /* content script not injected yet */
      }
      await sleep(350);
    }
    throw new Error('The Claude tab did not load in time. Reload it and try again.');
  }

  async function ensureContentScript(tabId) {
    // A page opened before the extension was installed won't have the content
    // script. Inject it once manually, then ping again.
    try {
      // Order matters: each module reads the global the previous one defines.
      // content.js guards itself with `__ceAttached`, so re-injecting the set
      // is safe — the second pass leaves the original listener in place.
      for (const file of MODULES) {
        await api.scripting.executeScript({ target: { tabId }, files: [file] });
      }
    } catch (err) {
      throw new Error(`Could not attach to the page: ${err.message}`);
    }
  }

  // ----------------------------------------------------------------- export

  async function exportInTab(tabId) {
    let reply;
    try {
      reply = await api.tabs.sendMessage(tabId, { type: 'ce:export' });
    } catch {
      // No receiver → stale tab. Inject and retry once.
      await ensureContentScript(tabId);
      reply = await api.tabs.sendMessage(tabId, { type: 'ce:export' });
    }
    if (!reply) throw new Error('No response from the Claude tab.');
    if (!reply.ok) throw new Error(reply.error || 'Export failed.');
    return reply;
  }

  async function run(targetUrl) {
    const ref = targetUrl ? X.parseConversationRef(targetUrl) : null;
    if (targetUrl && !ref) {
      setStatus('err', 'That is not a claude.ai/chat/… or /share/… link.');
      return;
    }

    setBusy(true);
    setStatus('busy', 'Preparing the Claude tab…');
    try {
      const tabId = await ensureTab(ref);
      setStatus('busy', 'Exporting conversation…');
      const result = await exportInTab(tabId);
      const extra = result.missing ? `, ${result.missing} file(s) unavailable` : '';
      setStatus(
        'ok',
        `Saved “${result.title}” — ${result.messages} messages, ${result.files} file(s)${extra} → ${result.filename}`,
      );
    } catch (err) {
      setStatus('err', err.message || String(err));
    } finally {
      setBusy(false);
    }
  }

  // ------------------------------------------------------------------- wire

  btnCurrent.addEventListener('click', () => run(null));
  btnPaste.addEventListener('click', () => run(urlInput.value.trim()));
  urlInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') run(urlInput.value.trim());
  });

  // Pre-fill with a conversation URL from the current tab when possible.
  (async () => {
    try {
      const tab = await getActiveTab();
      if (tab?.url && isConversationUrl(tab.url)) {
        urlInput.value = tab.url.split('?')[0];
        btnCurrent.textContent = 'Export this tab';
        return;
      }
      const [convTab] = await api.tabs.query({
        url: ['*://*.claude.ai/chat/*', '*://*.claude.ai/share/*'],
      });
      if (convTab?.url) urlInput.value = convTab.url.split('?')[0];
      // Leave the button enabled: `ensureTab` finds the open conversation tab
      // on any window, and reports a clear error when there is none. Disabling
      // it here hid a capability the click handler already has.
    } catch {
      /* ignore */
    }
  })();
})();
