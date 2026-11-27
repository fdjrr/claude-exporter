const fs = require('fs');
const path = require('path');

require('../src/export-core.js');
const X = globalThis.ClaudeExporter;

const snapshot = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/sample-share.json'), 'utf8'));

const md = X.snapshotToMarkdown(snapshot, {
  shareUrl: 'https://claude.ai/share/6e51f8b0-56b3-4160-a91d-ed8c6a319247',
});
const filename = X.buildFilename(snapshot);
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
check('filename sane', /^[a-z0-9-]+-[0-9a-f]{8}\.md$/.test(filename));
check('no empty tool names', !md.includes('<code></code>'));
check('parseShareUrl bare uuid', X.parseShareUrl('6E51F8B0-56B3-4160-A91D-ED8C6A319247') === '6e51f8b0-56b3-4160-a91d-ed8c6a319247');
check('parseShareUrl rejects chat url', X.parseShareUrl('https://claude.ai/chat/6e51f8b0-56b3-4160-a91d-ed8c6a319247') === null);
check('parseShareUrl rejects evil host', X.parseShareUrl('https://claude.ai.evil.com/share/6e51f8b0-56b3-4160-a91d-ed8c6a319247') === null);
check('fence survives embedded backticks', X.fence('a\n```\nb') === '````\na\n```\nb\n````');

const body = fs.readFileSync(path.join(__dirname, 'output.md'), 'utf8');

// No emoji anywhere in the rendered document.
check('output is emoji-free', !/\p{Extended_Pictographic}/u.test(body));

// Demotion: message-internal headings must sit at h3+, code fences untouched.
const outside = body.split('\n').filter((l) => /^#{1,2} /.test(l));
check('only conversation/message headings at h1-h2',
  outside.every((l) => /^# /.test(l) || /^## (Human|Claude)/.test(l)));
check('demote skips fenced code',
  X.demoteHeadings('# t\n```sh\n# comment\n```').includes('# comment'));

console.log(`bytes=${md.length} tools=${tools.length} results=${results.length} file=${filename}`);
if (fails.length) {
  console.error('FAILED:', fails.join(', '));
  process.exit(1);
}
console.log('all checks passed');

