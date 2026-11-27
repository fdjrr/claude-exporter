/**
 * Claude Exporter — content script.
 *
 * Runs on claude.ai/share/<uuid> pages. Two jobs:
 *   1. Inject a floating "Export Markdown" button.
 *   2. Answer messages from the popup: {type:'ping'} and {type:'export'}.
 *
 * All fetching happens here, in the tab's own origin, so Cloudflare's __cf_bm
 * cookie is already present and the request is a plain same-origin GET.
 */
(function () {
  "use strict";

  const X = globalThis.ClaudeExporter;
  if (!X) {
    console.warn("[claude-exporter] export-core.js did not load");
    return;
  }

  const BUTTON_ID = "claude-exporter-btn";
  const TOAST_ID = "claude-exporter-toast";
  const API_PATH = "/api/chat_snapshots/";
  const API_QUERY =
    "?rendering_mode=messages&render_all_tools=true&renders_source_card=true&renders_tally_table_bars=true";

  let busy = false;

  // ---------------------------------------------------------------- network

  async function fetchSnapshot(uuid) {
    const res = await fetch(API_PATH + encodeURIComponent(uuid) + API_QUERY, {
      credentials: "include",
      headers: { Accept: "application/json" },
      cache: "no-store",
    });
    if (res.status === 404)
      throw new Error(
        "Conversation not found — the share link may have been revoked.",
      );
    if (res.status === 403) {
      throw new Error(
        "Access denied by claude.ai. Reload this page and try again.",
      );
    }
    if (!res.ok) throw new Error(`claude.ai returned HTTP ${res.status}.`);

    const text = await res.text();
    try {
      return JSON.parse(text);
    } catch {
      throw new Error("claude.ai returned an unexpected (non-JSON) response.");
    }
  }

  // ----------------------------------------------------------------- export

  async function exportCurrentPage() {
    const uuid = X.parseShareUrl(location.href);
    if (!uuid) throw new Error("This page is not a Claude share link.");

    const snapshot = await fetchSnapshot(uuid);
    const markdown = X.snapshotToMarkdown(snapshot, {
      shareUrl: location.href.split("?")[0],
    });
    const filename = X.buildFilename(snapshot);
    X.downloadMarkdown(markdown, filename);
    return {
      filename,
      title: X.conversationTitle(snapshot),
      messages: snapshot.chat_messages.length,
    };
  }

  // ---------------------------------------------------------------- message

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || typeof msg.type !== "string") return;

    if (msg.type === "ce:ping") {
      sendResponse({ ok: true, uuid: X.parseShareUrl(location.href) });
      return;
    }

    if (msg.type === "ce:export") {
      if (busy) {
        sendResponse({ ok: false, error: "An export is already running." });
        return;
      }
      runExport().then(sendResponse);
      return true; // keep the channel open for the async response
    }
  });

  async function runExport() {
    busy = true;
    setButtonState("exporting");
    try {
      const result = await exportCurrentPage();
      setButtonState("done");
      toast(`Saved ${result.filename}`, "ok");
      return { ok: true, ...result };
    } catch (err) {
      setButtonState("error");
      toast(err.message || "Export failed", "err");
      return { ok: false, error: err.message || String(err) };
    } finally {
      busy = false;
      setTimeout(() => setButtonState("idle"), 2500);
    }
  }

  // ------------------------------------------------------------------- ui

  function injectButton() {
    if (document.getElementById(BUTTON_ID)) return;
    if (!X.parseShareUrl(location.href)) return;

    const btn = document.createElement("button");
    btn.id = BUTTON_ID;
    btn.type = "button";
    btn.textContent = "Export Markdown";
    btn.title = "Download this conversation as a Markdown file";
    Object.assign(btn.style, {
      position: "fixed",
      right: "20px",
      bottom: "20px",
      zIndex: "2147483647",
      padding: "10px 16px",
      borderRadius: "10px",
      border: "1px solid rgba(255,255,255,0.18)",
      background: "#c96442",
      color: "#fff",
      font: "600 14px/1.2 ui-sans-serif, system-ui, -apple-system, sans-serif",
      cursor: "pointer",
      boxShadow: "0 6px 20px rgba(0,0,0,0.28)",
      transition: "opacity .15s ease, transform .15s ease",
    });
    btn.addEventListener("mouseenter", () => {
      btn.style.transform = "translateY(-1px)";
    });
    btn.addEventListener("mouseleave", () => {
      btn.style.transform = "none";
    });
    btn.addEventListener("click", () => {
      if (!busy) runExport();
    });

    document.body.appendChild(btn);
  }

  const STATES = {
    idle: { text: "Export Markdown", opacity: "1" },
    exporting: { text: "Exporting…", opacity: "0.75" },
    done: { text: "Saved", opacity: "1" },
    error: { text: "Export failed", opacity: "1" },
  };

  function setButtonState(name) {
    const btn = document.getElementById(BUTTON_ID);
    const s = STATES[name] || STATES.idle;
    if (!btn) return;
    btn.textContent = s.text;
    btn.style.opacity = s.opacity;
    btn.disabled = name === "exporting";
    btn.style.cursor = name === "exporting" ? "progress" : "pointer";
  }

  function toast(message, kind) {
    const prev = document.getElementById(TOAST_ID);
    if (prev) prev.remove();

    const el = document.createElement("div");
    el.id = TOAST_ID;
    el.textContent = message;
    Object.assign(el.style, {
      position: "fixed",
      right: "20px",
      bottom: "72px",
      zIndex: "2147483647",
      maxWidth: "340px",
      padding: "10px 14px",
      borderRadius: "8px",
      background: kind === "err" ? "#7f1d1d" : "#14532d",
      color: "#fff",
      font: "500 13px/1.35 ui-sans-serif, system-ui, -apple-system, sans-serif",
      boxShadow: "0 6px 20px rgba(0,0,0,0.3)",
    });
    document.body.appendChild(el);
    setTimeout(() => el.remove(), 4000);
  }

  // ------------------------------------------------------------- lifecycle

  injectButton();

  // The share page is a client-rendered SPA: the target route may paint later
  // or be replaced by in-app navigation. Re-check, but throttle to one check
  // per frame so the streaming response doesn't turn into a busy loop.
  let scheduled = false;
  const observer = new MutationObserver(() => {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(() => {
      scheduled = false;
      injectButton();
    });
  });
  observer.observe(document.body, { childList: true, subtree: true });
})();
