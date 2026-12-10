/**
 * extract.js has no DOM and no chrome.* dependency — it only calls `fetch`.
 * That means the whole module can be exercised in Node by swapping in a fake
 * `fetch` that records requests and replays canned responses.
 *
 * What these tests protect: the exact URLs we send (claude.ai can change its
 * private routes without notice, and a silent 404 is the failure mode that
 * breaks every export), the credential posture, and the error mapping the user
 * actually reads in the toast.
 */
const E = require('../src/extract.js');

const fails = [];
const check = (name, cond) => { if (!cond) fails.push(name); };

// ------------------------------------------------------------------ harness

const SHARE_UUID = '6e51f8b0-56b3-4160-a91d-ed8c6a319247';
const CHAT_UUID = 'd28aace7-ffcc-4c44-a2ca-6032b9b8e4b8';
const ORG_A = 'org-aaaa-0000';
// Each chat scenario needs its own uuid: resolveOrg caches per conversation,
// so reusing one would let an earlier scenario's org answer for a later one.
const CHAT_UUID_2 = '11111111-2222-3333-4444-555555555555';
const CHAT_UUID_3 = '22222222-3333-4444-5555-666666666666';
const CHAT_UUID_4 = '33333333-4444-5555-6666-777777777777';
const CHAT_UUID_5 = '44444444-5555-6666-7777-888888888888';
const ORG_B = 'org-bbbb-1111';

/**
 * Install a fake fetch. `routes` maps a predicate-or-prefix to a response.
 * Every call is recorded in `calls` as { url, opts } for URL assertions.
 */
function fakeFetch(routes) {
  const calls = [];
  globalThis.fetch = async (url, opts = {}) => {
    calls.push({ url, opts });
    // Route keys: RegExp → test the full URL; function → predicate; string →
    // exact URL; array of strings → prefix set. Plain strings are exact
    // because prefix-matching would let '/api/organizations' swallow the
    // conversation URL that starts with it.
    for (const [match, respond] of routes) {
      let hit;
      if (match instanceof RegExp) hit = match.test(url);
      else if (typeof match === 'function') hit = match(url);
      else if (Array.isArray(match)) hit = match.some((p) => url.startsWith(p));
      else hit = url === match;
      if (hit) return respond(url, opts);
    }
    return jsonResponse(404, { error: 'not found' });
  };
  return calls;
}

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
    arrayBuffer: async () => new TextEncoder().encode(String(body)).buffer,
  };
}

const SHARE_SNAPSHOT = {
  uuid: SHARE_UUID,
  snapshot_name: 'Shared thing',
  created_by: 'Someone',
  chat_messages: [{ sender: 'human', content: [{ type: 'text', text: 'hi' }] }],
};

const CHAT_SNAPSHOT = {
  uuid: CHAT_UUID,
  name: 'My chat',
  chat_messages: [{ sender: 'human', content: [{ type: 'text', text: 'yo' }] }],
};

// ------------------------------------------------------------- share surface

(async () => {
  // --- happy path ---------------------------------------------------------
  {
    const calls = fakeFetch([[/^\/api\/chat_snapshots\//, () => jsonResponse(200, SHARE_SNAPSHOT)]]);
    const out = await E.fetchConversation({ uuid: SHARE_UUID, surface: 'share' });

    check('share: surface reported', out.surface === 'share');
    check('share: snapshot returned', out.snapshot.snapshot_name === 'Shared thing');
    check('share: conversation_uuid backfilled from uuid', out.snapshot.conversation_uuid === SHARE_UUID);

    const req = calls[0];
    check('share: hits chat_snapshots route', req.url.startsWith(`/api/chat_snapshots/${SHARE_UUID}`));
    check('share: requests messages rendering',
      req.url.includes('rendering_mode=messages') && req.url.includes('render_all_tools=true'));
    check('share: sends credentials', req.opts.credentials === 'include');
    check('share: accepts JSON', req.opts.headers.Accept === 'application/json');
    check('share: bypasses cache', req.opts.cache === 'no-store');
  }

  // --- uuid is URL-encoded -------------------------------------------------
  {
    const odd = 'a b/c?d';
    const calls = fakeFetch([[() => true, () => jsonResponse(200, SHARE_SNAPSHOT)]]);
    try { await E.fetchConversation({ uuid: odd, surface: 'share' }); } catch { /* shape irrelevant */ }
    check('share: uuid is encoded',
      calls[0].url.includes(encodeURIComponent(odd)) && !calls[0].url.includes('a b/c?d'));
  }

  // --- file download ------------------------------------------------------
  {
    const calls = fakeFetch([
      [/\/files\?path=/, () => jsonResponse(200, 'file-bytes')],
      [/^\/api\/chat_snapshots\/[^/]+\?/, () => jsonResponse(200, SHARE_SNAPSHOT)],
    ]);
    const out = await E.fetchConversation({ uuid: SHARE_UUID, surface: 'share' });
    const bytes = await out.download('/mnt/user-data/outputs/a b.txt');

    check('share: download returns bytes', bytes instanceof Uint8Array && bytes.length > 0);
    const fileReq = calls.find((c) => c.url.includes('/files'));
    check('share: download uses the files route',
      fileReq.url.startsWith(`/api/chat_snapshots/${SHARE_UUID}/files?path=`));
    check('share: download encodes the path',
      fileReq.url.endsWith(encodeURIComponent('/mnt/user-data/outputs/a b.txt')));
  }

  // --- empty payload ------------------------------------------------------
  {
    fakeFetch([[() => true, () => jsonResponse(200, { snapshot_name: 'x' })]]);
    let err = null;
    try { await E.fetchConversation({ uuid: SHARE_UUID, surface: 'share' }); } catch (e) { err = e; }
    check('share: missing chat_messages rejects', !!err && /no messages/i.test(err.message));
  }

  // ------------------------------------------------------------ chat surface

  // --- happy path: first org wins, and is cached ---------------------------
  {
    const calls = fakeFetch([
      [/^\/api\/organizations$/, () => jsonResponse(200, [{ uuid: ORG_A }, { uuid: ORG_B }])],
      [new RegExp(`^/api/organizations/${ORG_A}/chat_conversations/${CHAT_UUID}\\?`),
        () => jsonResponse(200, CHAT_SNAPSHOT)],
    ]);
    const out = await E.fetchConversation({ uuid: CHAT_UUID, surface: 'chat' });

    check('chat: surface reported', out.surface === 'chat');
    check('chat: snapshot returned', out.snapshot.name === 'My chat');
    check('chat: conversation_uuid backfilled', out.snapshot.conversation_uuid === CHAT_UUID);

    const conv = calls.find((c) => c.url.includes('/chat_conversations/'));
    check('chat: conversation route uses the resolved org',
      conv.url.startsWith(`/api/organizations/${ORG_A}/chat_conversations/${CHAT_UUID}`));
    check('chat: asks for the tree-less rendering',
      conv.url.includes('tree=False') && conv.url.includes('render_all_tools=true'));
    check('chat: org list was fetched exactly once', calls.filter((c) => c.url === '/api/organizations').length === 1);

    // The download closures capture the resolved org, so they must still work
    // against a fresh route table that only knows the file endpoint.
    const fileCalls = fakeFetch([[() => true, () => jsonResponse(200, 'bytes')]]);
    const bytes = await out.download('/mnt/user-data/outputs/a.txt');
    check('chat: download returns bytes', bytes instanceof Uint8Array && bytes.length > 0);
    check('chat: download uses the wiggle route',
      fileCalls[0].url.startsWith(`/api/organizations/${ORG_A}/conversations/${CHAT_UUID}/wiggle/download-file`));
    check('chat: download encodes the path',
      fileCalls[0].url.endsWith(encodeURIComponent('/mnt/user-data/outputs/a.txt')));
    check('chat: download sends credentials', fileCalls[0].opts.credentials === 'include');
  }

  // --- skips an org that cannot see the conversation ------------------------
  {
    const calls = fakeFetch([
      [/^\/api\/organizations$/, () => jsonResponse(200, [{ uuid: ORG_A }, { uuid: ORG_B }])],
      [new RegExp(`^/api/organizations/${ORG_A}/chat_conversations/`), () => jsonResponse(403, {})],
      [new RegExp(`^/api/organizations/${ORG_B}/chat_conversations/`), () => jsonResponse(200, CHAT_SNAPSHOT)],
    ]);
    const out = await E.fetchConversation({ uuid: CHAT_UUID_2, surface: 'chat' });
    check('chat: falls through to a second org', out.snapshot.name === 'My chat');
    check('chat: probed both orgs',
      calls.some((c) => c.url.includes(ORG_A)) && calls.some((c) => c.url.includes(ORG_B)));
  }

  // --- nothing found -------------------------------------------------------
  {
    fakeFetch([
      [/^\/api\/organizations$/, () => jsonResponse(200, [{ uuid: ORG_A }])],
      [new RegExp(`^/api/organizations/${ORG_A}/chat_conversations/`), () => jsonResponse(404, {})],
    ]);
    let err = null;
    try { await E.fetchConversation({ uuid: CHAT_UUID_3, surface: 'chat' }); } catch (e) { err = e; }
    check('chat: not found in any org rejects', !!err && /not found in any of your organizations/.test(err.message));
  }

  // --- no organizations at all --------------------------------------------
  {
    fakeFetch([[/^\/api\/organizations$/, () => jsonResponse(200, [])]]);
    let err = null;
    try { await E.fetchConversation({ uuid: CHAT_UUID_4, surface: 'chat' }); } catch (e) { err = e; }
    check('chat: empty org list rejects', !!err && /No claude\.ai organization/.test(err.message));
  }

  // --- empty payload ------------------------------------------------------
  {
    fakeFetch([
      [/^\/api\/organizations$/, () => jsonResponse(200, [{ uuid: ORG_A }])],
      [new RegExp(`^/api/organizations/${ORG_A}/chat_conversations/`), () => jsonResponse(200, { name: 'x' })],
    ]);
    let err = null;
    try { await E.fetchConversation({ uuid: CHAT_UUID_5, surface: 'chat' }); } catch (e) { err = e; }
    check('chat: missing chat_messages rejects', !!err && /no messages/i.test(err.message));
  }

  // -------------------------------------------------------- error mapping

  const statusCases = [
    [401, /Not signed in/],
    [403, /Access denied/],
    [404, /not found/],
    [500, /HTTP 500/],
    [429, /HTTP 429/],
  ];
  for (const [status, pattern] of statusCases) {
    fakeFetch([[() => true, () => jsonResponse(status, {})]]);
    let err = null;
    try { await E.fetchConversation({ uuid: SHARE_UUID, surface: 'share' }); } catch (e) { err = e; }
    check(`error: HTTP ${status} maps to a readable message`,
      !!err && pattern.test(err.message));
  }

  // --- non-JSON body (a login wall or a Cloudflare challenge) --------------
  {
    fakeFetch([[() => true, () => jsonResponse(200, '<!doctype html><html>…')]]);
    let err = null;
    try { await E.fetchConversation({ uuid: SHARE_UUID, surface: 'share' }); } catch (e) { err = e; }
    check('error: non-JSON body reports a parse failure',
      !!err && /non-JSON response/.test(err.message));
  }

  // --- file download error keeps the status -------------------------------
  {
    fakeFetch([
      [/\/files\?path=/, () => jsonResponse(403, {})],
      [/^\/api\/chat_snapshots\//, () => jsonResponse(200, SHARE_SNAPSHOT)],
    ]);
    const out = await E.fetchConversation({ uuid: SHARE_UUID, surface: 'share' });
    let err = null;
    try { await out.download('/x'); } catch (e) { err = e; }
    check('error: file download 403 is readable', !!err && /Access denied/.test(err.message));
  }

  // ------------------------------------------------------------------ refs

  {
    let err = null;
    try { await E.fetchConversation(null); } catch (e) { err = e; }
    check('ref: null ref rejects', !!err && /Not a Claude conversation URL/.test(err.message));

    err = null;
    try { await E.fetchConversation({ uuid: '', surface: 'share' }); } catch (e) { err = e; }
    check('ref: empty uuid rejects', !!err);
  }

  // ------------------------------------------------------------------ done

  console.log(`extract: ${statusCases.length + 12} scenarios`);
  if (fails.length) {
    console.error('FAILED:', fails.join(', '));
    process.exit(1);
  }
  console.log('all checks passed');
})();
