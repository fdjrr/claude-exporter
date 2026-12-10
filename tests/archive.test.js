const A = require('../src/archive.js');
const fflate = require('../src/vendor/fflate.umd.js');

const fails = [];
const check = (name, cond) => { if (!cond) fails.push(name); };

const snapshot = {
  model: 'claude-opus-5-5',
  chat_messages: [{ sender: 'human', content: [] }, { sender: 'assistant', content: [] }],
};

const enc = (s) => new TextEncoder().encode(s);

const files = [
  {
    name: 'data.json', path: 'files/data.json', kind: 'upload',
    source: '/mnt/user-data/uploads/data.json', bytes: enc('{"a":1}'), status: 'ok', error: null,
  },
  {
    name: 'data-2.json', path: 'files/data-2.json', kind: 'artifact',
    source: '/mnt/user-data/outputs/data.json', bytes: enc('{"b":2}'), status: 'ok', error: null,
  },
  {
    name: 'gone.csv', path: 'files/gone.csv', kind: 'upload',
    source: '/mnt/user-data/uploads/gone.csv', bytes: null, status: 'unavailable',
    error: '404 Not Found',
  },
];

// Read from package.json rather than repeating a literal: a release bump must
// not leave the suite asserting last release's number.
const pkgVersion = require('../package.json').version;

const meta = {
  uuid: 'd28aace7-ffcc-4c44-a2ca-6032b9b8e4b8',
  title: 'Maksud isi file',
  url: 'https://claude.ai/chat/d28aace7-ffcc-4c44-a2ca-6032b9b8e4b8',
  version: pkgVersion,
};

// --- manifest --------------------------------------------------------------

const manifest = A.buildManifest(snapshot, files, meta);

check('manifest is tagged with the generator',
  manifest.generator === 'claude-exporter' && manifest.version === pkgVersion);
check('manifest falls back to the package version',
  A.buildManifest(snapshot, []).version === pkgVersion);
check('manifest records conversation identity',
  manifest.conversation.uuid === meta.uuid &&
  manifest.conversation.title === meta.title &&
  manifest.conversation.url === meta.url &&
  manifest.conversation.messages === 2 &&
  manifest.conversation.model === 'claude-opus-5-5');
check('manifest lists every file', manifest.files.length === files.length);
check('manifest carries status per file',
  manifest.files.some((f) => f.status === 'ok') &&
  manifest.files.some((f) => f.status === 'unavailable'));
check('unavailable entry keeps its error',
  manifest.files.find((f) => f.path === 'files/gone.csv').error === '404 Not Found');
check('unavailable entry reports zero bytes',
  manifest.files.find((f) => f.path === 'files/gone.csv').bytes === 0);
check('byte counts are real',
  manifest.files.find((f) => f.path === 'files/data.json').bytes === 7);
check('manifest is sorted by path', (() => {
  const paths = manifest.files.map((f) => f.path);
  return paths.join('\n') === [...paths].sort().join('\n');
})());

// Determinism: the same conversation rendered twice must produce the same
// manifest body apart from the timestamp.
{
  const a = A.buildManifest(snapshot, files, meta);
  const b = A.buildManifest(snapshot, [...files].reverse(), meta);
  check('manifest ordering is input-order independent',
    JSON.stringify({ ...a, exported_at: '' }) === JSON.stringify({ ...b, exported_at: '' }));
  check('exported_at is ISO-8601', /^\d{4}-\d{2}-\d{2}T.*Z$/.test(a.exported_at));
}

// --- archive ---------------------------------------------------------------

const zip = A.buildArchive({ markdown: '# hello\n', snapshot, files, meta });
check('archive is a zip', zip[0] === 0x50 && zip[1] === 0x4b);
check('archive is non-empty', zip.length > 100);

const unzipped = fflate.unzipSync(zip);
const names = Object.keys(unzipped).sort();
const decode = (n) => fflate.strFromU8(unzipped[n]);

check('archive has conversation.md', names.includes('conversation.md'));
check('archive has manifest.json', names.includes('manifest.json'));
check('conversation.md round-trips', decode('conversation.md') === '# hello\n');
check('every ok file is archived',
  names.includes('files/data.json') && names.includes('files/data-2.json'));
check('unavailable file is not archived', !names.includes('files/gone.csv'));
check('file bytes round-trip', decode('files/data-2.json') === '{"b":2}');
check('entries are flat under files/', names
  .filter((n) => n.startsWith('files/'))
  .every((n) => n.split('/').length === 2));
check('no absolute or traversal paths', names.every((n) => !n.startsWith('/') && !n.includes('..')));

{
  const inZip = JSON.parse(decode('manifest.json'));
  check('manifest inside the zip matches', inZip.generator === 'claude-exporter' &&
    inZip.conversation.uuid === meta.uuid &&
    inZip.files.length === 3);
}

// An export with no attachments is still a valid archive.
{
  const bare = A.buildArchive({ markdown: 'x', snapshot, files: [], meta: {} });
  const names2 = Object.keys(fflate.unzipSync(bare));
  check('attachment-free export still zips', names2.length === 2);
}

console.log(`archive: ${names.length} entries, ${zip.length} bytes`);
if (fails.length) {
  console.error('FAILED:', fails.join(', '));
  process.exit(1);
}
console.log('all checks passed');
