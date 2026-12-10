/**
 * Claude Exporter — content script.
 *
 * Runs on claude.ai/share/<uuid> (public link) and claude.ai/chat/<uuid> (the
 * signed-in user's own conversation). Three jobs:
 *   1. Inject a floating "Export ZIP" button.
 *   2. Answer messages from the popup: {type:'ce:ping'} and {type:'ce:export'}.
 *   3. Run the export: fetch → render → collect files → zip → download.
 *
 * All fetching happens here, in the tab's own origin, so Cloudflare's __cf_bm
 * cookie is already present and every request is a plain same-origin GET.
 */
(function () {
  "use strict";

  const X = globalThis.ClaudeExporter;
  if (!X) {
    console.warn("[claude-exporter] export-core.js did not load");
    return;
  }

  // Set when this file first runs. The popup injects the module set into tabs
  // that predate the extension; without this marker a second injection would
  // add a second onMessage listener and run every export twice.
  if (globalThis.__ceAttached) return;
  globalThis.__ceAttached = true;

  const BUTTON_ID = "claude-exporter-btn";
  const TOAST_ID = "claude-exporter-toast";
  const VERSION = chrome.runtime.getManifest().version;

  let busy = false;

  // ----------------------------------------------------------------- export

  /** Stage name rides along with the error so the toast says what broke. */
  function stageError(stage, err) {
    const detail = err && err.message ? err.message : String(err);
    const out = new Error(`${stage}: ${detail}`);
    out.stage = stage;
    return out;
  }

  async function exportCurrentPage() {
    const ref = X.parseConversationRef(location.href);
    if (!ref) throw new Error("This page is not a Claude conversation.");

    let extracted;
    try {
      extracted = await CEExtract.fetchConversation(ref);
    } catch (err) {
      throw stageError("Loading the conversation failed", err);
    }
    const { snapshot, download } = extracted;

    const sourceUrl = location.href.split("?")[0];
    const title = X.conversationTitle(snapshot);
    const markdown = X.snapshotToMarkdown(snapshot, {
      sourceUrl,
      // A private chat has no author field; the reader is the owner.
      authorFallback: extracted.surface === "chat" ? "You" : "Unknown",
    });

    let files;
    try {
      files = await CEFiles.collectFiles(snapshot, download, {
        collectMedia: X.collectMedia,
        onProgress: (done, total, name) => setButtonState("exporting", `${done}/${total} ${name}`),
      });
    } catch (err) {
      throw stageError("Collecting files failed", err);
    }

    let zip;
    try {
      zip = CEArchive.buildArchive({
        markdown,
        snapshot,
        files,
        meta: {
          uuid: X.conversationUuid(snapshot),
          title,
          url: sourceUrl,
          version: VERSION,
        },
      });
    } catch (err) {
      throw stageError("Building the archive failed", err);
    }

    const filename = X.buildZipName(snapshot);
    X.downloadBlob(new Blob([zip], { type: "application/zip" }), filename);

    const saved = files.filter((f) => f.status === "ok").length;
    return {
      filename,
      title,
      messages: snapshot.chat_messages.length,
      files: saved,
      missing: files.length - saved,
    };
  }

  // ---------------------------------------------------------------- message

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || typeof msg.type !== "string") return;

    if (msg.type === "ce:ping") {
      sendResponse({ ok: true, ref: X.parseConversationRef(location.href) });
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
      const extra = result.missing ? ` (${result.missing} file(s) unavailable)` : "";
      toast(`Saved ${result.filename} — ${result.files} file(s)${extra}`, "ok");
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
    if (!X.parseConversationRef(location.href)) return;

    const btn = document.createElement("button");
    btn.id = BUTTON_ID;
    btn.type = "button";
    btn.textContent = "Export ZIP";
    btn.title = "Download this conversation and its files as a ZIP archive";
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
    idle: { text: "Export ZIP", opacity: "1" },
    exporting: { text: "Exporting…", opacity: "0.75" },
    done: { text: "Saved", opacity: "1" },
    error: { text: "Export failed", opacity: "1" },
  };

  function setButtonState(name, progress) {
    const btn = document.getElementById(BUTTON_ID);
    const s = STATES[name] || STATES.idle;
    if (!btn) return;
    // A file name can be long; the button stays a fixed width so it does not
    // reflow the page under the user's cursor while files stream in.
    const text = progress ? `Files ${progress}` : s.text;
    btn.textContent = text.length > 40 ? text.slice(0, 39) + "…" : text;
    btn.title = progress ? `Collecting ${progress}` : btn.title;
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
