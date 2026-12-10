/**
 * Claude Exporter — core logic shared by the content script and the popup.
 *
 * Loaded as a classic script in both contexts:
 *   - content script : listed before content.js in manifest.json (same isolated world)
 *   - popup          : <script src="export-core.js"></script>
 *
 * Exposes a single global: `ClaudeExporter`.
 *
 * Data source: /api/chat_snapshots/<uuid> on claude.ai. The shape we rely on:
 *   { snapshot_name, created_by, creator: { full_name }, conversation_uuid,
 *     created_at, updated_at, chat_messages: [
 *       { sender: 'human'|'assistant', created_at,
 *         content: [ {type:'text', text, citations}
 *                  | {type:'tool_use', id, name, input, ...}
 *                  | {type:'tool_result', tool_use_id, name, content, ...}
 *                  | {type:'thinking', ...} ],
 *         attachments: [...], files: [...] } ] }
 */
(function (root) {
  'use strict';

  const api = {};

  // ---------------------------------------------------------------- helpers

  function slugify(text, maxLen = 60) {
    return String(text || '')
      .normalize('NFKD')
      .replace(/[̀-ͯ]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, maxLen)
      .replace(/-+$/g, '');
  }

  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
                  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  function parseDate(iso) {
    if (!iso) return null;
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? null : d;
  }

  function formatDate(iso) {
    const d = parseDate(iso);
    if (!d) return '';
    return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
  }

  function formatDateTime(iso) {
    const d = parseDate(iso);
    if (!d) return '';
    const hh = String(d.getUTCHours()).padStart(2, '0');
    const mm = String(d.getUTCMinutes()).padStart(2, '0');
    return `${formatDate(iso)}, ${hh}:${mm} UTC`;
  }

  function formatTime(iso) {
    const d = parseDate(iso);
    if (!d) return '';
    return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')} UTC`;
  }

  /**
   * Wrap arbitrary text in a code fence longer than any backtick run inside it,
   * so tool output containing ``` cannot break the document structure.
   */
  function fence(content, lang = '') {
    const text = String(content == null ? '' : content).replace(/\n+$/, '');
    const runs = text.match(/`{3,}/g) || [];
    const len = Math.max(3, ...runs.map((r) => r.length + 1));
    const f = '`'.repeat(len);
    return `${f}${lang}\n${text}\n${f}`;
  }

  function jsonBlock(value) {
    return fence(JSON.stringify(value, null, 2), 'json');
  }

  /**
   * Shift every ATX heading (`#`..`######`) inside prose down by `levels`,
   * capping at h6. Lines inside fenced code blocks are left untouched, so a
   * `# comment` in shell output is never mistaken for a heading.
   *
   * This keeps the document outline coherent: h1 = conversation, h2 = message,
   * h3+ = whatever the model itself wrote.
   */
  function demoteHeadings(text, levels = 2) {
    const out = [];
    let fence = null; // { ch, len } while inside a fenced code block
    for (const line of String(text).split('\n')) {
      const m = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
      if (fence) {
        // A fence closes only with the same char, a run at least as long as the
        // opener, and no info string — matching CommonMark. A shorter inner run
        // (e.g. ``` inside a ```` block) stays literal.
        if (m && m[1][0] === fence.ch && m[1].length >= fence.len && !m[2].trim()) {
          fence = null;
        }
        out.push(line);
        continue;
      }
      if (m) {
        fence = { ch: m[1][0], len: m[1].length };
        out.push(line);
        continue;
      }
      const h = /^(#{1,6})(\s+.*)$/.exec(line);
      if (h) {
        const level = Math.min(6, h[1].length + levels);
        out.push('#'.repeat(level) + h[2]);
      } else {
        out.push(line);
      }
    }
    return out.join('\n');
  }

  // ------------------------------------------------------------ extraction

  /** Accepts a full share URL, an artifact-style URL, or a bare UUID. */
  function parseShareUrl(input) {
    const text = String(input || '').trim();
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(text)) {
      return text.toLowerCase();
    }
    let url;
    try {
      url = new URL(text);
    } catch {
      return null;
    }
    if (!/(^|\.)claude\.ai$/i.test(url.hostname)) return null;
    const m = /^\/share\/([0-9a-f-]{36})\/?$/i.exec(url.pathname);
    return m ? m[1].toLowerCase() : null;
  }

  /**
   * Canonical share URL. `www.claude.ai` resolves to the same page but sits
   * outside the manifest's `https://claude.ai/*` match patterns, so callers
   * open tabs at this normalized URL instead of whatever the user pasted.
   */
  function canonicalShareUrl(input) {
    const uuid = parseShareUrl(input);
    return uuid ? `https://claude.ai/share/${uuid}` : null;
  }

  /**
   * The user's own conversation at /chat/<uuid>. Same UUID syntax as a share
   * link, different page and different API — a chat is fetched from
   * /api/organizations/<org>/chat_conversations/<uuid> with the signed-in
   * session, while a share is fetched from /api/chat_snapshots/<uuid>.
   */
  function parseChatUrl(input) {
    const text = String(input || '').trim();
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(text)) {
      return text.toLowerCase();
    }
    let url;
    try {
      url = new URL(text);
    } catch {
      return null;
    }
    if (!/(^|\.)claude\.ai$/i.test(url.hostname)) return null;
    const m = /^\/chat\/([0-9a-f-]{36})\/?$/i.exec(url.pathname);
    return m ? m[1].toLowerCase() : null;
  }

  function canonicalChatUrl(input) {
    const uuid = parseChatUrl(input);
    return uuid ? `https://claude.ai/chat/${uuid}` : null;
  }

  /**
   * Classify whatever the user typed or opened: `{ uuid, surface: 'share'|'chat' }`
   * or null. A bare UUID is assumed to be a share link (the popup's historical
   * input) — callers that know better override the surface.
   */
  function parseConversationRef(input) {
    const text = String(input || '').trim();
    const isBare = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(text);
    if (isBare) return { uuid: text.toLowerCase(), surface: 'share' };
    const share = parseShareUrl(text);
    if (share) return { uuid: share, surface: 'share' };
    const chat = parseChatUrl(text);
    if (chat) return { uuid: chat, surface: 'chat' };
    return null;
  }

  function conversationTitle(snapshot) {
    // Share snapshots use `snapshot_name`; private chats use `name`.
    const name = (snapshot.snapshot_name || snapshot.name || '').trim();
    if (name) return name;
    const firstHuman = (snapshot.chat_messages || []).find((m) => m.sender === 'human');
    const textBlock = (firstHuman?.content || []).find((b) => b?.type === 'text' && b.text);
    if (textBlock) {
      const line = textBlock.text.replace(/\s+/g, ' ').trim();
      return line.length > 70 ? line.slice(0, 70).trimEnd() + '…' : line;
    }
    return 'Claude conversation';
  }

  function conversationAuthor(snapshot, fallback = 'Unknown') {
    // Share snapshots name the person who shared; a private chat has no
    // creator field at all because the reader is the owner.
    return snapshot.created_by || snapshot.creator?.full_name || fallback;
  }

  /** Both payload shapes carry the id under a different key. */
  function conversationUuid(snapshot) {
    return snapshot.conversation_uuid || snapshot.uuid || '';
  }

  // -------------------------------------------------------------- rendering

  function artifactLine(block) {
    const dc = block.display_content || {};
    const sc = block.structured_content || {};
    const url = dc.published_url || sc.url;
    if (!url) return '';
    const title = sc.title || dc.title || 'Artifact';
    return `**Artifact:** [${title}](${url})`;
  }

  function renderResultContent(block) {
    const c = block.content;

    if (typeof c === 'string') {
      return c.trim() ? fence(c) : '_(empty result)_';
    }

    if (Array.isArray(c) && c.length) {
      const pieces = c.map((x) => {
        if (!x || typeof x !== 'object') return fence(String(x));
        if (x.type === 'text') return fence(x.text || '');
        if (x.type === 'image') {
          // Anthropic-style `{source:{url}}`, plain `{url}` and inline
          // `{source:{data}}` all occur. Only http(s) sources render as an
          // image; base64 data has no URL to inline into Markdown.
          const src = x.source?.url || x.url;
          return src ? `![](${src})` : '_(image attachment)_';
        }
        return jsonBlock(x);
      });
      return pieces.filter(Boolean).join('\n\n');
    }

    if (block.structured_content) return jsonBlock(block.structured_content);
    return '_(empty result)_';
  }

  function renderToolCall(use, result) {
    const lines = ['<details>', `<summary>Tool call: <code>${escapeInline(use.name || 'tool')}</code></summary>`, ''];

    const artifact = artifactLine(use) || (result ? artifactLine(result) : '');
    if (artifact) lines.push(artifact, '');

    if (use.input !== null && use.input !== undefined) {
      lines.push('**Input**', '', jsonBlock(use.input), '');
    }

    if (result) {
      const err = result.is_error ? ' (error)' : '';
      lines.push(`**Result${err}**`, '', renderResultContent(result), '');
    } else {
      lines.push('_(no result captured)_', '');
    }

    lines.push('</details>');
    return lines.join('\n');
  }

  function renderStandaloneResult(result) {
    const lines = ['<details>', `<summary>Tool result: <code>${escapeInline(result.name || 'tool')}</code></summary>`, ''];
    const artifact = artifactLine(result);
    if (artifact) lines.push(artifact, '');
    const err = result.is_error ? ' (error)' : '';
    lines.push(`**Result${err}**`, '', renderResultContent(result), '', '</details>');
    return lines.join('\n');
  }

  function renderThinking(block) {
    const body = block.thinking || block.text || '';
    return ['<details>', '<summary>Thinking</summary>', '', fence(body), '', '</details>'].join('\n');
  }

  function escapeInline(text) {
    return String(text).replace(/[<>`]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '`': '&#96;' }[c]));
  }

  function renderAttachments(msg) {
    const items = []
      .concat(Array.isArray(msg.attachments) ? msg.attachments : [])
      .concat(Array.isArray(msg.files) ? msg.files : []);
    const lines = [];
    for (const f of items) {
      // `files` is sometimes an array of bare file UUIDs rather than objects.
      if (typeof f === 'string' && f.trim()) {
        lines.push(`- File \`${f.trim()}\``);
        continue;
      }
      if (!f || typeof f !== 'object') continue;
      const name = f.file_name || f.name || f.filename || 'attachment';
      const url = f.file_url || f.url || f.preview_url || f.download_url;
      lines.push(url ? `- [${name}](${url})` : `- ${name}`);
    }
    return lines.join('\n');
  }

  /**
   * Render one message. `context` lets a tool call pair with its result even
   * when claude.ai puts the `tool_result` in a later message than the
   * `tool_use` (some snapshots do). The caller passes a conversation-wide
   * `resultsById` map plus a `consumed` set so a result is rendered exactly
   * once, attached to its call instead of as a standalone block.
   */
  function renderMessage(msg, context = {}) {
    const isHuman = msg.sender === 'human';
    const role = isHuman ? 'Human' : msg.sender === 'assistant' ? 'Claude' : capitalize(msg.sender || 'message');
    const time = formatTime(msg.created_at);

    const out = [`## ${role}${time ? ` (${time})` : ''}`, ''];
    const blocks = Array.isArray(msg.content) ? msg.content : [];

    // Same-message results take priority; fall back to the conversation-wide map.
    const sameMessageResults = new Map();
    for (const b of blocks) {
      if (b && b.type === 'tool_result' && b.tool_use_id) sameMessageResults.set(b.tool_use_id, b);
    }
    const resultsById = context.resultsById || new Map();
    const consumed = context.consumed || new Set();

    for (const b of blocks) {
      if (!b || typeof b !== 'object') continue;
      switch (b.type) {
        case 'text':
          if ((b.text || '').trim()) out.push(demoteHeadings(b.text.trim()), '');
          break;
        case 'thinking':
          out.push(renderThinking(b), '');
          break;
        case 'tool_use': {
          // If the result was already emitted standalone (it appeared BEFORE
          // this call in the transcript), leave it there: keep history order
          // rather than relocating the result into the call's details block.
          const result = consumed.has(b.id)
            ? undefined
            : sameMessageResults.get(b.id) || resultsById.get(b.id);
          if (result) consumed.add(b.id);
          out.push(renderToolCall(b, result), '');
          break;
        }
        case 'tool_result':
          if (b.tool_use_id && consumed.has(b.tool_use_id)) break;
          if (b.tool_use_id) consumed.add(b.tool_use_id);
          out.push(renderStandaloneResult(b), '');
          break;
        default:
          out.push(
            `<details><summary>Block: <code>${escapeInline(String(b.type || 'block'))}</code></summary>`,
            '',
            jsonBlock(b),
            '',
            '</details>',
            '',
          );
      }
    }

    const attachments = renderAttachments(msg);
    if (attachments) out.push(attachments, '');

    if (!blocks.length && msg.text) out.push(String(msg.text).trim(), '');

    // Drop the trailing blank line so messages join cleanly.
    while (out.length && out[out.length - 1] === '') out.pop();
    // A turn whose only block was a tool_result already folded into an earlier
    // tool call has nothing left to show — skip it rather than emit a bare heading.
    if (out.length <= 1) return '';
    return out.join('\n');
  }

  function capitalize(s) {
    const t = String(s);
    return t.charAt(0).toUpperCase() + t.slice(1);
  }

  // ---------------------------------------------------------------- export

  function snapshotToMarkdown(snapshot, options = {}) {
    // `shareUrl` is the historical name; `sourceUrl` reads better for chats.
    const shareUrl = options.shareUrl || options.sourceUrl || '';
    const messages = Array.isArray(snapshot.chat_messages) ? snapshot.chat_messages : [];
    if (!messages.length) {
      throw new Error('This conversation has no messages to export.');
    }

    const title = conversationTitle(snapshot);
    const author = conversationAuthor(snapshot, options.authorFallback || 'Unknown');
    const exportedAt = new Date().toISOString();
    // snapshot.created_at is when the share was taken; the first message is the
    // real start of the conversation and is what a reader wants to see.
    const startedAt =
      snapshot.chat_messages[0]?.created_at || snapshot.created_at || '';
    const yaml = (v) => JSON.stringify(String(v ?? ''));

    const frontmatter = [
      '---',
      `title: ${yaml(title)}`,
      `author: ${yaml(author)}`,
      shareUrl ? `share_url: ${yaml(shareUrl)}` : null,
      `conversation_uuid: ${yaml(conversationUuid(snapshot))}`,
      `created_at: ${yaml(startedAt)}`,
      `updated_at: ${yaml(snapshot.updated_at || '')}`,
      `messages: ${messages.length}`,
      `exported_at: ${yaml(exportedAt)}`,
      'generator: claude-exporter',
      '---',
    ].filter(Boolean).join('\n');

    const header = [
      `# ${title}`,
      '',
      `> Shared by **${author}** on ${formatDate(startedAt) || 'unknown date'} · ${messages.length} messages`,
      shareUrl ? `> Source: ${shareUrl}` : null,
      '',
      '---',
    ].filter((l) => l !== null).join('\n');

    // Index every tool_result in the conversation so a tool_use can still show
    // its result when the two land in different messages.
    const resultsById = new Map();
    for (const m of messages) {
      for (const b of (Array.isArray(m.content) ? m.content : [])) {
        if (b && b.type === 'tool_result' && b.tool_use_id && !resultsById.has(b.tool_use_id)) {
          resultsById.set(b.tool_use_id, b);
        }
      }
    }
    const consumed = new Set();
    const body = messages
      .map((m) => renderMessage(m, { resultsById, consumed }))
      .filter(Boolean)
      .join('\n\n---\n\n');

    return `${frontmatter}\n\n${header}\n\n${body}\n`;
  }

  function buildFilename(snapshot) {
    const slug = slugify(conversationTitle(snapshot)) || 'claude-conversation';
    const id = String(conversationUuid(snapshot)).slice(0, 8);
    return id ? `${slug}-${id}.md` : `${slug}.md`;
  }

  /**
   * Trigger a browser download from the current document via a Blob + <a download>.
   * Chosen over chrome.downloads because the Blob lives in the tab (which stays
   * alive) rather than in a popup that closes the moment focus moves away.
   */
  function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.rel = 'noopener';
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }

  function downloadMarkdown(markdown, filename) {
    downloadBlob(new Blob([markdown], { type: 'text/markdown;charset=utf-8' }), filename);
  }

  /** `<slug>-<uuid8>.zip`, matching the layout the archive module builds. */
  function buildZipName(snapshot) {
    const slug = slugify(conversationTitle(snapshot)) || 'claude-conversation';
    const id = String(conversationUuid(snapshot)).slice(0, 8);
    return id ? `${slug}-${id}.zip` : `${slug}.zip`;
  }

  api.parseShareUrl = parseShareUrl;
  api.canonicalShareUrl = canonicalShareUrl;
  api.parseChatUrl = parseChatUrl;
  api.canonicalChatUrl = canonicalChatUrl;
  api.parseConversationRef = parseConversationRef;
  api.conversationUuid = conversationUuid;
  api.downloadBlob = downloadBlob;
  api.buildZipName = buildZipName;
  api.conversationTitle = conversationTitle;
  api.snapshotToMarkdown = snapshotToMarkdown;
  api.buildFilename = buildFilename;
  api.downloadMarkdown = downloadMarkdown;
  api.fence = fence;
  api.slugify = slugify;
  api.demoteHeadings = demoteHeadings;

  root.ClaudeExporter = api;
})(typeof globalThis !== 'undefined' ? globalThis : window);
