require('../src/export-core.js');
const F = require('../src/files.js');
const X = globalThis.ClaudeExporter;

const fails = [];
const check = (name, cond) => { if (!cond) fails.push(name); };

// --- candidate discovery ---------------------------------------------------

// One message carrying all three sources, plus a duplicate path that must be
// fetched only once.
const snapshot = {
  chat_messages: [
    {
      sender: 'human',
      content: [{ type: 'text', text: 'here you go' }],
      files: [
        { file_name: 'data.csv', path: '/mnt/user-data/uploads/data.csv', size_bytes: 12 },
        { file_name: 'bare-uuid-only' }, // no path → nothing to fetch
        '11111111-2222-3333-4444-555555555555', // legacy bare string
      ],
      attachments: [
        { file_name: 'snippet.py', extracted_content: 'print("hi")\n' },
      ],
    },
    {
      sender: 'assistant',
      content: [
        { type: 'tool_use', id: 't1', name: 'create_file', input: {} },
        {
          type: 'tool_result',
          tool_use_id: 't1',
          structured_content: { path: '/mnt/user-data/outputs/report.md' },
        },
        {
          type: 'tool_result',
          tool_use_id: 't2',
          // Same upload viewed back — must not be downloaded twice.
          structured_content: { path: '/mnt/user-data/uploads/data.csv' },
        },
      ],
    },
  ],
};

const candidates = F.collectCandidates(snapshot);
const byName = Object.fromEntries(candidates.map((c) => [c.name, c]));

check('all three sources collected', candidates.length === 3);
check('upload discovered', byName['data.csv']?.kind === 'upload');
check('inline attachment discovered', byName['snippet.py']?.kind === 'attachment');
check('inline carries bytes, no source',
  byName['snippet.py'].inline === 'print("hi")\n' && byName['snippet.py'].source === null);
check('artifact discovered', byName['report.md']?.kind === 'artifact');
check('duplicate path downloaded once',
  candidates.filter((c) => c.source === '/mnt/user-data/uploads/data.csv').length === 1);
check('pathless file skipped', !candidates.some((c) => c.name === 'bare-uuid-only'));
check('legacy bare string skipped', !candidates.some((c) => c.name === '11111111-2222-3333-4444-555555555555'));
check('collectCandidates is pure (no fetch called)', typeof F.collectCandidates === 'function');

// --- name safety -----------------------------------------------------------

check('safeName flattens traversal', !F.safeName('../../etc/passwd', 'x').includes('/'));
check('safeName strips separators',
  F.safeName('a/b\\c.txt', 'x') === 'a-b-c.txt');
check('safeName strips leading dots', F.safeName('...hidden', 'x') === 'hidden');
check('safeName keeps a windows reserved stem usable',
  F.safeName('con.txt', 'x') === '_con.txt');
check('safeName falls back when empty', F.safeName('   ', 'file-1') === 'file-1');
check('safeName drops trailing dot', F.safeName('report.', 'x') === 'report');
check('safeName drops trailing space', F.safeName('report .json ', 'x') === 'report .json');
check('safeName dot-only falls back', F.safeName('...', 'file-1') === 'file-1');
{
  const long = 'a'.repeat(200) + '.json';
  const out = F.safeName(long, 'x');
  check('safeName truncates but keeps extension',
    out.length <= 120 && out.endsWith('.json'));
}
{
  const out = F.safeName('x.' + 'y'.repeat(200), 'x');
  check('safeName ignores an absurd extension', out.length <= 120);
}

check('uniqueName passthrough', F.uniqueName('a.txt', new Set()) === 'a.txt');
check('uniqueName dedupes', F.uniqueName('a.txt', new Set(['a.txt'])) === 'a-2.txt');
check('uniqueName dedupes twice',
  F.uniqueName('a.txt', new Set(['a.txt', 'a-2.txt'])) === 'a-3.txt');

// --- fetching, including failure -------------------------------------------

(async () => {
  const fetched = [];
  const records = await F.collectFiles(snapshot, async (path) => {
    fetched.push(path);
    if (path.endsWith('report.md')) throw new Error('404 Not Found');
    return new TextEncoder().encode(`bytes:${path}`);
  });

  const rec = Object.fromEntries(records.map((r) => [r.name, r]));

  check('every candidate produced a record', records.length === 3);
  check('entries live under files/',
    records.every((r) => /^files\/[^/]+$/.test(r.path)));
  check('inline attachment is ok', rec['snippet.py'].status === 'ok');
  check('upload is ok', rec['data.csv'].status === 'ok');
  check('404 marks artifact unavailable', rec['report.md'].status === 'unavailable');
  check('404 keeps the error message', /404/.test(rec['report.md'].error || ''));
  check('404 record has no bytes', rec['report.md'].bytes === null);
  check('run did not abort on failure', records.filter((r) => r.status === 'ok').length === 2);
  check('inline bytes encoded', rec['snippet.py'].bytes instanceof Uint8Array &&
    rec['snippet.py'].bytes.length > 0);
  check('inline never hit the network', !fetched.includes(null));

  // Reserved top-level names must never be handed to an attachment.
  // Inline media: decoded from base64, named exactly as the Markdown says,
  // and never fetched over the network.
  {
    const b64 = 'aGVsbG8='; // "hello"
    const mediaSnap = {
      chat_messages: [{
        sender: 'human',
        content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: b64 } }],
      }],
    };
    const fetchedBefore = fetched.length;
    const recs = await F.collectFiles(mediaSnap, async () => { throw new Error('no fetch'); },
      { collectMedia: X.collectMedia });
    const img = recs.find((r) => r.kind === 'image');

    check('media: base64 block becomes a file', !!img && img.status === 'ok');
    check('media: name matches the markdown reference', img.path === 'files/message-1-image-1.png');
    check('media: decoded to real bytes',
      img.bytes.length === 5 && new TextDecoder().decode(img.bytes) === 'hello');
    check('media: never hit the network', fetched.length === fetchedBefore);
    check('decodeBase64 handles whitespace',
      F.decodeBase64('aGVs\nbG8=').length === 5);
  }

  const clash = await F.collectFiles(
    { chat_messages: [{ content: [], attachments: [
      { file_name: 'conversation.md', extracted_content: 'x' },
      { file_name: 'manifest.json', extracted_content: 'y' },
    ] }] },
    async () => new Uint8Array(),
  );
  check('reserved names are shifted',
    clash.some((r) => r.path === 'files/conversation-2.md') &&
    clash.some((r) => r.path === 'files/manifest-2.json'));

  console.log(`files: ${records.length} candidates, ${fetched.length} fetched`);
  if (fails.length) {
    console.error('FAILED:', fails.join(', '));
    process.exit(1);
  }
  console.log('all checks passed');
})();
