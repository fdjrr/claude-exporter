const fs = require('fs');
const path = require('path');

require('../src/export-core.js');
const X = globalThis.ClaudeExporter;

const snapshot = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/sample-share.json'), 'utf8'));

const md = X.snapshotToMarkdown(snapshot, {
  shareUrl: 'https://claude.ai/share/6e51f8b0-56b3-4160-a91d-ed8c6a319247',
});
const filename = X.buildZipName(snapshot);
fs.writeFileSync(path.join(__dirname, 'output.md'), md);

// --- assertions -----------------------------------------------------------
const fails = [];
const check = (name, cond) => { if (!cond) fails.push(name); };

const messages = snapshot.chat_messages;
const tools = messages.flatMap((m) => m.content.filter((b) => b.type === 'tool_use'));
const results = messages.flatMap((m) => m.content.filter((b) => b.type === 'tool_result'));

check('frontmatter delimited', md.startsWith('---\n') && md.includes('\ngenerator: claude-exporter\n---\n'));
check('title present', md.includes(`# ${X.conversationTitle(snapshot)}`));
check("every human message rendered", (md.match(/^## Human/gm) || []).length === messages.filter((m) => m.sender === "human").length);
check("every assistant message rendered", (md.match(/^## Claude/gm) || []).length === messages.filter((m) => m.sender === "assistant").length);
check('one details block per tool call', (md.match(/<summary>Tool call: /g) || []).length === tools.length);
check('details blocks balanced', (md.match(/<details>/g) || []).length === (md.match(/<\/details>/g) || []).length);
check('no orphan results rendered twice', md.includes('_(no result captured)_') === false);
check('artifact link present', md.includes('https://claude.ai/artifact/'));
check('filename sane', /^[a-z0-9-]+-[0-9a-f]{8}\.zip$/.test(filename));
check('no empty tool names', !md.includes('<code></code>'));
check('parseShareUrl bare uuid', X.parseShareUrl('6E51F8B0-56B3-4160-A91D-ED8C6A319247') === '6e51f8b0-56b3-4160-a91d-ed8c6a319247');
check('parseShareUrl rejects chat url', X.parseShareUrl('https://claude.ai/chat/6e51f8b0-56b3-4160-a91d-ed8c6a319247') === null);
check('parseShareUrl rejects evil host', X.parseShareUrl('https://claude.ai.evil.com/share/6e51f8b0-56b3-4160-a91d-ed8c6a319247') === null);
check('fence survives embedded backticks', X.fence('a\n```\nb') === '````\na\n```\nb\n````');
check('uuid shape enforced in paths',
  X.parseShareUrl(`https://claude.ai/share/${'-'.repeat(36)}`) === null &&
  X.parseChatUrl(`https://claude.ai/chat/${'-'.repeat(36)}`) === null);

const body = fs.readFileSync(path.join(__dirname, 'output.md'), 'utf8');

// No emoji anywhere in the rendered document.
check('output is emoji-free', !/\p{Extended_Pictographic}/u.test(body));

// Cross-message pairing: a tool_use whose result sits in the NEXT message must
// still render its result (and not as a duplicate standalone block).
{
  const snap = {
    snapshot_name: 'pairing',
    chat_messages: [
      { sender: 'human', created_at: '2026-01-01T00:00:00Z', content: [{ type: 'text', text: 'go' }] },
      { sender: 'assistant', created_at: '2026-01-01T00:00:01Z',
        content: [{ type: 'tool_use', id: 'tu1', name: 'bash', input: { cmd: 'ls' } }] },
      { sender: 'human', created_at: '2026-01-01T00:00:02Z',
        content: [{ type: 'tool_result', tool_use_id: 'tu1', name: 'bash', content: 'a.txt' }] },
    ],
  };
  const out = X.snapshotToMarkdown(snap);
  check('cross-message result attached to its call', out.includes('a.txt') && !out.includes('_(no result captured)_'));
  check('cross-message result not duplicated', (out.match(/a\.txt/g) || []).length === 1);
}

// Reverse order: a result that precedes its call stays a standalone block and
// is NOT rendered a second time inside the call.
{
  const snap = {
    snapshot_name: 'reverse',
    chat_messages: [
      { sender: 'human', created_at: '2026-01-01T00:00:00Z',
        content: [{ type: 'tool_result', tool_use_id: 'tu1', name: 'bash', content: 'zzz' }] },
      { sender: 'assistant', created_at: '2026-01-01T00:00:01Z',
        content: [{ type: 'tool_use', id: 'tu1', name: 'bash', input: { cmd: 'ls' } }] },
    ],
  };
  const out = X.snapshotToMarkdown(snap);
  check('reverse-order result emitted exactly once', (out.match(/zzz/g) || []).length === 1);
  check('reverse-order call renders without its result', out.includes('_(no result captured)_'));
}

// Image blocks: nested source URL, bare url, and unusable inline data.
{
  const withImg = (blocks) => X.snapshotToMarkdown({
    snapshot_name: 'img',
    chat_messages: [{ sender: 'assistant', created_at: '2026-01-01T00:00:00Z',
      content: [{ type: 'tool_use', id: 'a', name: 'shot', input: {} },
                { type: 'tool_result', tool_use_id: 'a', content: blocks }] }],
  });
  check('image: nested source.url inlines',
    withImg([{ type: 'image', source: { url: 'https://x/a.png' } }]).includes('![](https://x/a.png)'));
  check('image: bare url inlines',
    withImg([{ type: 'image', url: 'https://x/b.png' }]).includes('![](https://x/b.png)'));
  // Inline bytes are saved to the archive now, so the Markdown names the file.
  check('image: inline base64 is referenced by name',
    withImg([{ type: 'image', source: { data: 'AAAA' } }]).includes('](files/message-1-image-1.'));
}

// Inline media: images and documents become archive entries, named in the
// Markdown exactly as files.js will write them.
{
  const b64 = 'iVBORw0KGgo=';
  const snap = {
    snapshot_name: 'media',
    chat_messages: [
      { sender: 'human', created_at: '2026-01-01T00:00:00Z', content: [
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: b64 } },
        { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: b64 } },
      ] },
      { sender: 'assistant', created_at: '2026-01-01T00:00:01Z', content: [
        { type: 'tool_use', id: 't1', name: 'shot', input: {} },
        { type: 'tool_result', tool_use_id: 't1', content: [
          { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: b64 } },
        ] },
      ] },
    ],
  };
  const media = X.collectMedia(snap);
  check('media: images and documents enumerated', media.length === 3);
  check('media: names carry the right extension',
    media[0].name === 'message-1-image-1.png' &&
    media[1].name === 'message-1-document-1.pdf' &&
    media[2].name === 'message-2-image-1.jpg');
  check('media: unknown types fall back to a sane extension',
    X.mediaExt('application/x-thing') === 'xthing' && X.mediaExt('') === 'bin');

  const md2 = X.snapshotToMarkdown(snap);
  check('media: markdown references every saved name',
    media.every((m) => md2.includes(`](files/${m.name})`)));
  check('media: no base64 leaks into the markdown', !md2.includes(b64));
}

// Canonical URL: www host is normalized so manifests/tab queries match.
check('canonicalShareUrl strips www',
  X.canonicalShareUrl('https://www.claude.ai/share/6e51f8b0-56b3-4160-a91d-ed8c6a319247') ===
  'https://claude.ai/share/6e51f8b0-56b3-4160-a91d-ed8c6a319247');
check('canonicalShareUrl null on bad input', X.canonicalShareUrl('https://example.com/share/x') === null);

// Chat surface: same UUID syntax, different route.
const CHAT_UUID = 'd28aace7-ffcc-4c44-a2ca-6032b9b8e4b8';
check('parseChatUrl accepts a chat url',
  X.parseChatUrl(`https://claude.ai/chat/${CHAT_UUID}`) === CHAT_UUID);
check('parseChatUrl accepts trailing slash',
  X.parseChatUrl(`https://claude.ai/chat/${CHAT_UUID}/`) === CHAT_UUID);
check('parseChatUrl rejects a share url',
  X.parseChatUrl(`https://claude.ai/share/${CHAT_UUID}`) === null);
check('parseChatUrl rejects evil host',
  X.parseChatUrl(`https://claude.ai.evil.com/chat/${CHAT_UUID}`) === null);
check('canonicalChatUrl normalises www',
  X.canonicalChatUrl(`https://www.claude.ai/chat/${CHAT_UUID}`) === `https://claude.ai/chat/${CHAT_UUID}`);

// parseConversationRef tells the two surfaces apart; a bare UUID stays a share.
check('ref: chat url is surface chat',
  JSON.stringify(X.parseConversationRef(`https://claude.ai/chat/${CHAT_UUID}`)) ===
  JSON.stringify({ uuid: CHAT_UUID, surface: 'chat' }));
check('ref: share url is surface share',
  JSON.stringify(X.parseConversationRef('https://claude.ai/share/6e51f8b0-56b3-4160-a91d-ed8c6a319247')) ===
  JSON.stringify({ uuid: '6e51f8b0-56b3-4160-a91d-ed8c6a319247', surface: 'share' }));
check('ref: bare uuid defaults to share',
  X.parseConversationRef('6e51f8b0-56b3-4160-a91d-ed8c6a319247').surface === 'share');
check('ref: unrelated url is null', X.parseConversationRef('https://example.com/chat/x') === null);

// Demotion: message-internal headings must sit at h3+, code fences untouched.
const outside = body.split('\n').filter((l) => /^#{1,2} /.test(l));
check('only conversation/message headings at h1-h2',
  outside.every((l) => /^# /.test(l) || /^## (Human|Claude)/.test(l)));
check('demote skips fenced code',
  X.demoteHeadings('# t\n```sh\n# comment\n```').includes('# comment'));
// A shorter backtick run inside a longer fence must not close it.
check('demote longer fence survives shorter inner run',
  X.demoteHeadings('````\n```\n# still code\n````\n# prose').endsWith('### prose'));

// Raw HTML from a share must not survive as live markup; fences stay literal.
{
  const out = X.sanitizeProse('# t\n<img src=x onerror=alert(1)>\n> quote\n<script>x</script>');
  check('prose HTML tags neutralised',
    !/<img|<script/.test(out) && out.includes('&lt;img') && out.includes('&lt;script'));
  check('prose keeps blockquote markers', out.includes('> quote'));
  // Code spans are inert in every renderer — escaping inside them would only
  // corrupt what the model actually wrote.
  check('prose leaves inline code alone', X.sanitizeProse('use `a<b` here').includes('`a<b`'));
  check('prose leaves generics alone', X.sanitizeProse('`List<int>` and `<div>`').startsWith('`List<int>`'));
  // Only `<` is escaped — a bare `>` is needed for blockquotes.
  check('prose escapes text around code',
    X.sanitizeProse('<b>x</b> `a<b`') === '&lt;b>x&lt;/b> `a<b`');
  check('prose leaves fenced code alone',
    X.sanitizeProse('```html\n<script>x</script>\n```').includes('<script>x</script>'));
  check('prose still demotes headings', X.sanitizeProse('# t').endsWith('### t'));

  check('prose keeps autolinks', X.sanitizeProse('see <https://x.y/z>') === 'see <https://x.y/z>');
  check('prose escapes script-scheme autolink', X.sanitizeProse('<script:alert(1)>').includes('&lt;script:'));
  check('prose keeps comparison operators', X.sanitizeProse('if a < b and c > d') === 'if a < b and c > d');
  check('prose does not double-escape entities', X.sanitizeProse('&amp; and &copy;') === '&amp; and &copy;');
  check('prose escapes a bare ampersand', X.sanitizeProse('AT&T') === 'AT&amp;T');

  // The share owner controls the title and author, so those are sanitised too.
  const hostile = X.snapshotToMarkdown({
    snapshot_name: '<img src=x onerror=alert(1)>',
    created_by: '<script>bad()</script>',
    chat_messages: [{ sender: '<b>r</b>', created_at: '2026-01-01T00:00:00Z',
      content: [{ type: 'text', text: 'hi' }] }],
  });
  check('title HTML neutralised', !hostile.includes('<img') && hostile.includes('&lt;img'));
  check('author HTML neutralised', !hostile.includes('<script>bad'));
  check('unknown sender HTML neutralised', !hostile.includes('<b>r</b>'));
}

// Only http(s) targets are emitted as links or images.
{
  const out = X.snapshotToMarkdown({
    snapshot_name: 'u',
    chat_messages: [{ sender: 'assistant', created_at: '2026-01-01T00:00:00Z',
      content: [
        { type: 'tool_use', id: 'a', name: 'shot', input: {} },
        { type: 'tool_result', tool_use_id: 'a', content: [
          { type: 'image', source: { url: 'javascript:alert(1)' } },
        ] },
      ] }],
  });
  check('javascript: image url dropped', !out.includes('javascript:') && out.includes('_(image attachment)_'));
}

// Attachment objects and bare-UUID file lists both survive.
{
  const snap = {
    snapshot_name: 'att',
    chat_messages: [{
      sender: 'human', created_at: '2026-01-01T00:00:00Z',
      content: [{ type: 'text', text: 'see files' }],
      files: ['11111111-2222-3333-4444-555555555555'],
    }],
  };
  check('bare-uuid file listed', X.snapshotToMarkdown(snap).includes('11111111-2222-3333-4444-555555555555'));
}

console.log(`bytes=${md.length} tools=${tools.length} results=${results.length} file=${filename}`);
if (fails.length) {
  console.error('FAILED:', fails.join(', '));
  process.exit(1);
}
console.log('all checks passed');

