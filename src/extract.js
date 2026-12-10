/**
 * Fetch a conversation from claude.ai, from whichever surface the tab is on.
 *
 * Two APIs, one shape. Both return `{ chat_messages: [...] }` with the same
 * text / tool_use / tool_result / thinking blocks, so the renderer never needs
 * to know which one was used.
 *
 *   share  GET /api/chat_snapshots/<uuid>
 *          No account needed. Files are not downloadable by guests unless the
 *          sharer allowed it, so `downloadFile` is often a no-op.
 *
 *   chat   GET /api/organizations                       (find the org)
 *          GET /api/organizations/<org>/chat_conversations/<uuid>
 *          GET /api/organizations/<org>/conversations/<uuid>/wiggle/download-file?path=…
 *          Requires the signed-in session in this tab.
 *
 * Everything goes through `fetch` with `credentials: 'include'`, so the
 * browser's own cookies answer for us — no token handling anywhere.
 */
(function (root) {
  'use strict';

  const SHARE_QUERY =
    '?rendering_mode=messages&render_all_tools=true&renders_source_card=true&renders_tally_table_bars=true';
  const CHAT_QUERY = '?tree=False&rendering_mode=messages&render_all_tools=true';

  function httpError(status, what) {
    if (status === 404) return new Error(`${what} not found — it may have been deleted, or the link revoked.`);
    if (status === 401) return new Error('Not signed in. Open claude.ai and sign in, then try again.');
    if (status === 403) return new Error(`Access denied by claude.ai while loading the ${what.toLowerCase()}.`);
    return new Error(`claude.ai returned HTTP ${status} while loading the ${what.toLowerCase()}.`);
  }

  async function getJson(url, what) {
    const res = await fetch(url, {
      credentials: 'include',
      headers: { Accept: 'application/json' },
      cache: 'no-store',
    });
    if (!res.ok) throw httpError(res.status, what);
    const text = await res.text();
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(`claude.ai returned a non-JSON response for the ${what.toLowerCase()}.`);
    }
  }

  // ------------------------------------------------------------------ share

  async function fetchShare(uuid) {
    const snapshot = await getJson(`/api/chat_snapshots/${encodeURIComponent(uuid)}${SHARE_QUERY}`, 'Conversation');
    if (!Array.isArray(snapshot.chat_messages)) {
      throw new Error('That share link returned no messages.');
    }
    // `conversation_uuid` is the underlying chat; `uuid` here is the snapshot.
    snapshot.conversation_uuid = snapshot.conversation_uuid || snapshot.uuid || uuid;
    return {
      snapshot,
      surface: 'share',
      // Guests can only reach files the sharer published for them.
      download: async (path) => {
        const res = await fetch(`/api/chat_snapshots/${encodeURIComponent(uuid)}/files?path=${encodeURIComponent(path)}`, {
          credentials: 'include',
          cache: 'no-store',
        });
        if (!res.ok) throw httpError(res.status, 'File');
        return new Uint8Array(await res.arrayBuffer());
      },
    };
  }

  // ------------------------------------------------------------------- chat

  // Keyed by conversation uuid: a module-level "last org" would make the first
  // chat in a tab answer for every later one, so a chat in a different org
  // would silently 404. The map is small and per-tab, so it is not pruned.
  const orgCache = new Map();

  async function resolveOrg(uuid) {
    if (orgCache.has(uuid)) return orgCache.get(uuid);
    const orgs = await getJson('/api/organizations', 'Organizations');
    const list = Array.isArray(orgs) ? orgs : [];
    if (!list.length) throw new Error('No claude.ai organization found for this account.');

    // A chat belongs to exactly one org; find it rather than guessing when the
    // account is in several. The first hit wins and is remembered for the tab.
    for (const org of list) {
      const id = org.uuid || org.id;
      if (!id) continue;
      const res = await fetch(
        `/api/organizations/${id}/chat_conversations/${encodeURIComponent(uuid)}${CHAT_QUERY}`,
        { credentials: 'include', headers: { Accept: 'application/json' }, cache: 'no-store' },
      );
      if (res.ok) {
        orgCache.set(uuid, id);
        return id;
      }
    }
    throw new Error('This conversation was not found in any of your organizations.');
  }

  async function fetchChat(uuid) {
    const org = await resolveOrg(uuid);
    const snapshot = await getJson(
      `/api/organizations/${org}/chat_conversations/${encodeURIComponent(uuid)}${CHAT_QUERY}`,
      'Conversation',
    );
    if (!Array.isArray(snapshot.chat_messages)) {
      throw new Error('That conversation returned no messages.');
    }
    snapshot.conversation_uuid = snapshot.conversation_uuid || snapshot.uuid || uuid;

    return {
      snapshot,
      surface: 'chat',
      download: async (path) => {
        const url =
          `/api/organizations/${org}/conversations/${encodeURIComponent(uuid)}` +
          `/wiggle/download-file?path=${encodeURIComponent(path)}`;
        const res = await fetch(url, { credentials: 'include', cache: 'no-store' });
        if (!res.ok) throw httpError(res.status, 'File');
        return new Uint8Array(await res.arrayBuffer());
      },
    };
  }

  // ----------------------------------------------------------------- entry

  /**
   * @param {{uuid: string, surface: 'share'|'chat'}} ref
   * @returns {Promise<{snapshot, surface, download}>}
   */
  async function fetchConversation(ref) {
    if (!ref || !ref.uuid) throw new Error('Not a Claude conversation URL.');
    return ref.surface === 'chat' ? fetchChat(ref.uuid) : fetchShare(ref.uuid);
  }

  const api = { fetchConversation, fetchShare, fetchChat, resolveOrg };

  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.CEExtract = api;
})(typeof globalThis !== 'undefined' ? globalThis : self);
