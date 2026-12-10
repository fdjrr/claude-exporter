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

  function setStatus(kind, message) {
    statusEl.className = `show ${kind}`;
    statusEl.textContent = message;
  }

  function setBusy(busy) {
    for (const b of [btnCurrent, btnPaste]) b.disabled = busy;
  }

  // --------------------------------------------------------------- tab flow

  function isShareUrl(u) {
    return !!X.parseShareUrl(u);
  }

  async function getActiveTab() {
    const [tab] = await api.tabs.query({ active: true, currentWindow: true });
    return tab;
  }

  /**
   * Return a claude.ai tab whose content script is alive, opening the URL in a
   * new tab when it isn't already open anywhere.
   *
   * `active: false` is deliberate: making a new tab active closes the popup and
   * its JS context with it, so the awaited export below would never finish.
   */
  async function ensureTab(url) {
    if (url) {
      const uuid = X.parseShareUrl(url);
      const target = X.canonicalShareUrl(url) || url;
      const tabs = await api.tabs.query({ url: '*://*.claude.ai/*' });
      const match = tabs.find((t) => t.url && X.parseShareUrl(t.url) === uuid);
      if (match) {
        await api.tabs.update(match.id, { active: true });
        await waitForReady(match.id);
        return match.id;
      }
      const created = await api.tabs.create({ url: target, active: false });
      await waitForReady(created.id);
      return created.id;
    }

    const active = await getActiveTab();
    if (active && active.id && active.url && isShareUrl(active.url)) {
      await waitForReady(active.id);
      return active.id;
    }

    const [tab] = await api.tabs.query({ url: '*://*.claude.ai/share/*' });
    if (tab) {
      await api.tabs.update(tab.id, { active: true });
      await waitForReady(tab.id);
      return tab.id;
    }
    throw new Error('Open a claude.ai share link first — none was found.');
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
      await api.scripting.executeScript({ target: { tabId }, files: ['export-core.js'] });
      await api.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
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
    const uuid = targetUrl ? X.parseShareUrl(targetUrl) : null;
    if (targetUrl && !uuid) {
      setStatus('err', 'That link is not a claude.ai/share/… URL.');
      return;
    }

    setBusy(true);
    setStatus('busy', 'Preparing the Claude tab…');
    try {
      const tabId = await ensureTab(uuid ? targetUrl : null);
      setStatus('busy', 'Exporting conversation…');
      const result = await exportInTab(tabId);
      setStatus('ok', `Saved “${result.title}” (${result.messages} messages) → ${result.filename}`);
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

  // Pre-fill with a share URL from the current tab when possible.
  (async () => {
    try {
      const tab = await getActiveTab();
      if (tab?.url && isShareUrl(tab.url)) {
        urlInput.value = tab.url.split('?')[0];
        btnCurrent.textContent = 'Export this tab';
        return;
      }
      const [shareTab] = await api.tabs.query({ url: '*://*.claude.ai/share/*' });
      if (shareTab?.url) urlInput.value = shareTab.url.split('?')[0];
      btnCurrent.disabled = !(tab && tab.url && isShareUrl(tab.url));
    } catch {
      /* ignore */
    }
  })();
})();
