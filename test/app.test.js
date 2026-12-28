// Runs the real server against the stand-ins in standins.js.  npm test
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path'), net = require('node:net');
const { spawn, spawnSync } = require('node:child_process');
const root = path.join(__dirname, '..'), data = fs.mkdtempSync(path.join(os.tmpdir(), 'already-built-'));
const GITHUB_TOKEN = 'github_pat_good' + 'x'.repeat(30), KEYS = { claude: 'sk-ant-api03-good' + 'x'.repeat(30), openai: 'sk-good' + 'x'.repeat(30), gemini: 'AQ.good' + 'x'.repeat(30) };
let fake, base, child, log = '';

const freePort = () => new Promise(ok => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => ok(port)); }); });
const env = extra => ({ PATH: process.env.PATH, NO_ENV_FILE: '1', ...extra });
async function boot() {
  const port = Number(new URL(base).port);
  child = spawn(process.execPath, ['server.js'], { cwd: root, env: env({ PORT: port, BASE_URL: base, DATA_DIR: data, POTATO_URL: fake.url, GITHUB_API: fake.url, ANTHROPIC_URL: fake.url, OPENAI_URL: fake.url + '/oa', GEMINI_URL: fake.url, POTATO_CLIENT_ID: 'id', POTATO_CLIENT_SECRET: 'test-secret' }) });
  for (const s of [child.stdout, child.stderr]) s.on('data', d => { log += d; });
  for (let i = 0; i < 100; i++) { if (await fetch(base + '/healthz').then(r => r.ok, () => false)) return; await new Promise(r => setTimeout(r, 50)); }
  throw new Error('The server did not start: ' + log);
}
const halt = () => new Promise(ok => { child.once('exit', ok); child.kill('SIGTERM'); });

async function signIn(email = 'asha@coditas.com') {
  fake.ctl.email = email; const jar = {};
  const keep = r => { for (const c of r.headers.getSetCookie()) { const [k, v] = c.split(';')[0].split('='); jar[k] = v; } return r; }, header = () => Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
  const a = keep(await fetch(base + '/login', { redirect: 'manual' })), b = await fetch(a.headers.get('location'), { redirect: 'manual' });
  const c = keep(await fetch(b.headers.get('location'), { redirect: 'manual', headers: { cookie: header() } }));
  const call = async (p, body, headers = {}) => { const r = await fetch(base + p, { method: body === undefined ? 'GET' : 'POST', headers: { cookie: header(), origin: base, ...(body !== undefined && { 'content-type': 'application/json' }), ...headers }, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) }); return { status: r.status, body: await r.json(), headers: r.headers }; };
  return { to: c.headers.get('location'), callback: b.headers.get('location'), cookies: c.headers.getSetCookie(), call, state: async () => (await call('/api/state')).body };
}
const until = async (person, done) => { for (let i = 0; i < 200; i++) { const s = await person.state(); if (done(s)) return s; await new Promise(r => setTimeout(r, 50)); } throw new Error('Timed out. ' + log); };
const mcp = (token, method, params = {}, headers = {}) => fetch(base + '/mcp', { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...headers }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
const tool = async (token, name, args) => (await (await mcp(token, 'tools/call', { name, arguments: args })).json()).result;

test.before(async () => { fake = await require('./standins.js')(); base = `http://localhost:${await freePort()}`; await boot(); });
test.after(async () => { await halt(); fake.close(); fs.rmSync(data, { recursive: true, force: true }); });

test('pages carry security headers and server files stay private', async () => {
  const r = await fetch(base + '/'), csp = r.headers.get('content-security-policy');
  assert.match(csp, /default-src 'none'/); assert.match(csp, /frame-ancestors 'none'/); assert.doesNotMatch(csp, /unsafe/);
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  for (const p of ['/server.js', '/.env', '/data/users.json', '/..%2f.env', '/%2e%2e/.env', '/public/app.js', '/__proto__', '//evil.example/x']) assert.equal((await fetch(base + p)).status, 404, p);
});

test('sign-in accepts only verified Coditas accounts, once', async () => {
  const ok = await signIn(); assert.equal(ok.to, '/'); assert.match(ok.cookies[0], /HttpOnly; SameSite=Lax/);
  for (const bad of ['x@gmail.com', 'x@coditas.com.evil.com', 'x@evil.com@coditas.com', '@coditas.com', '']) assert.match((await signIn(bad)).to, /error=domain/, bad);
  fake.ctl.verified = false; assert.match((await signIn()).to, /error=unverified/); fake.ctl.verified = true;
  assert.match((await fetch(ok.callback, { redirect: 'manual' })).headers.get('location'), /error=login/, 'a used link must not work again');
  assert.match((await fetch(base + '/callback?code=x&state=made-up', { redirect: 'manual' })).headers.get('location'), /error=login/);
});

test('the API refuses strangers, other sites and malformed requests', async () => {
  assert.equal((await fetch(base + '/api/state')).status, 401);
  const p = await signIn();
  assert.equal((await p.call('/api/ai/remove', {}, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await p.call('/api/ai/remove', '{}', { 'content-type': 'text/plain' })).status, 403);
  for (const b of ['null', '7', '{']) assert.equal((await p.call('/api/repos', b)).status, 400, b);
  assert.equal((await p.call('/api/chat', { question: 'x'.repeat(60000) })).status, 413);
  await p.call('/api/logout', {}); assert.equal((await p.call('/api/state')).status, 401);
});

test('an API key reads repositories, and secrets reach neither the AI nor the disk', async () => {
  const p = await signIn();
  assert.equal((await p.call('/api/github', { token: 'github_pat_' + 'x'.repeat(30) })).status, 400);
  assert.equal((await p.call('/api/github', { token: GITHUB_TOKEN })).status, 200);
  assert.equal((await p.call('/api/repos', { repos: ['someone/else'] })).status, 400);
  assert.equal((await p.call('/api/repos', { repos: ['coditas/ledger', 'coditas/portal', 'asha/empty'] })).status, 200);
  assert.match((await p.call('/api/ai', { kind: 'claude', key: 'sk-ant-oat01-' + 'x'.repeat(40) })).body.error, /login token/);
  for (const [kind, key] of Object.entries(KEYS)) {
    fake.ctl.seen = []; assert.equal((await p.call('/api/ai', { kind, key })).status, 200, kind);
    if (kind !== 'claude') for (const repo of ['coditas/ledger', 'coditas/portal']) await p.call('/api/repos/read', { repo });
    const s = await until(p, x => !x.commonState && x.repos.every(r => ['ready', 'error'].includes(r.state)));
    assert.deepEqual(s.repos.map(r => r.state), ['ready', 'ready', 'error']); assert.equal(s.cards.length, 2); assert.equal(s.common.length, 1);
    assert.ok(s.cards.every(c => !c.files.includes('invented.ts')));
    const sent = fake.ctl.seen.map(x => x.body).join(); assert.ok(sent.includes('[REDACTED]')); assert.doesNotMatch(sent, /hunter2|pa55word/); assert.ok(!sent.includes('../../user'));
    assert.equal((await p.call('/api/chat', { question: 'Do I have refresh tokens?' })).body.answer, 'Use the refresh token code.');
    const seen = JSON.stringify(await p.state()); assert.ok(!seen.includes(key) && !seen.includes(GITHUB_TOKEN));
  }
  const card = (await p.state()).cards[0];
  const code = (await p.call(`/api/file?id=${card.id}&path=${encodeURIComponent(card.files[0])}`)).body.text; assert.match(code, /rotate/); assert.doesNotMatch(code, /hunter2|pa55word/);
  assert.equal((await p.call(`/api/file?id=${card.id}&path=.env`)).status, 404);
  fake.ctl.credit = false; await p.call('/api/ai', { kind: 'claude', key: KEYS.claude }); await p.call('/api/repos/read', { repo: 'coditas/ledger' });
  assert.match((await until(p, x => !x.commonState && x.repos[0].state === 'error')).repos[0].error, /credit/); fake.ctl.credit = true;
});

test('each person sees only their own work', async () => {
  const asha = await signIn(), ravi = await signIn('ravi@coditas.com'), card = (await asha.state()).cards[0], s = await ravi.state();
  assert.deepEqual([s.cards.length, s.repos.length, s.github.length, s.ai], [0, 0, 0, null]);
  assert.equal((await ravi.call(`/api/file?id=${card.id}&path=${encodeURIComponent(card.files[0])}`)).status, 404);
  assert.equal((await ravi.call('/api/github/remove', { id: (await asha.state()).github[0].id })).status, 404);
  const { token } = (await ravi.call('/api/plan', {})).body; await mcp(token, 'initialize');
  assert.match((await tool(token, 'list_files', { repository: 'coditas/ledger' })).content[0].text, /not one of the allowed/);
  assert.match((await tool(token, 'list_features', {})).content[0].text, /empty/);
});

test('a Claude plan command works, and stops when replaced', async () => {
  const p = await signIn(), { token } = (await p.call('/api/plan', {})).body;
  assert.equal((await mcp('abk_made-up', 'initialize')).status, 401);
  assert.equal((await mcp(token, 'initialize', {}, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await mcp(token, 'initialize')).status, 200); assert.equal((await p.state()).ai.kind, 'plan');
  const files = await tool(token, 'list_files', { repository: 'coditas/ledger' }); assert.match(files.content[0].text, /src\/auth\.ts/); assert.doesNotMatch(files.content[0].text, /\.env|\.\.\//);
  const opened = await tool(token, 'read_files', { repository: 'coditas/ledger', paths: ['src/auth.ts', '../../user'] }); assert.match(opened.content[0].text, /not in the file list/); assert.doesNotMatch(opened.content[0].text, /hunter2/);
  const f = { name: 'Refresh tokens', description: 'Rotates tokens.', category: 'Auth', stack: ['TypeScript'], dependencies: [], files: ['src/auth.ts'], effort: 'copy', effort_reason: 'No imports.', caveats: '', tests: true };
  assert.equal((await tool(token, 'save_features', { repository: 'coditas/ledger', features: [f] })).isError, true);
  assert.match((await tool(token, 'save_features', { repository: 'coditas/ledger', features: [{ ...f, search_terms: ['stay signed in'] }] })).content[0].text, /Saved 1/);
  await p.call('/api/chat', { question: 'stay signed in' }); const q = (await p.state()).chat.at(-1);
  assert.match(q.answer, /^Closest match: Refresh tokens/); await tool(token, 'save_answer', { question_id: q.id, answer: 'Checked.', feature_ids: [] }); assert.equal((await p.state()).chat.at(-1).answer, 'Checked.');
  const next = (await p.call('/api/plan', {})).body.token; assert.equal((await mcp(token, 'initialize')).status, 401); assert.equal((await mcp(next, 'initialize')).status, 200);
  await p.call('/api/ai/remove', {}); assert.equal((await mcp(next, 'initialize')).status, 401);
});

test('a hostile file cannot hold up the server', async () => {
  const p = await signIn(), { token } = (await p.call('/api/plan', {})).body; await mcp(token, 'initialize'); await tool(token, 'list_files', { repository: 'coditas/ledger' });
  const reading = tool(token, 'read_files', { repository: 'coditas/ledger', paths: Array(10).fill('src/hostile.ts') }); let slowest = 0, busy = true; reading.then(() => { busy = false; });
  while (busy) { const t = performance.now(); await fetch(base + '/healthz'); slowest = Math.max(slowest, performance.now() - t); }
  assert.ok(slowest < 1500, `the server was held up for ${Math.round(slowest)} ms`);
});

test('work and logins are kept safely across a restart', async () => {
  const before = await (await signIn()).state(); await halt();
  const files = fs.readdirSync(path.join(data, 'users')), saved = files.map(n => fs.readFileSync(path.join(data, 'users', n), 'utf8')).join() + fs.readFileSync(path.join(data, 'audit.log'), 'utf8') + log;
  assert.equal(files.length, 2); for (const x of [GITHUB_TOKEN, ...Object.values(KEYS), 'abk_', 'hunter2']) assert.ok(!saved.includes(x), 'found in the clear: ' + x.slice(0, 8));
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(data, 'users', files[0])).mode & 0o77, 0);
  await boot(); const after = await (await signIn()).state(); assert.deepEqual([after.cards.length, after.github.length, after.repos.length], [before.cards.length, before.github.length, before.repos.length]);
});

test('people can delete their data, and a reused address inherits nothing', async () => {
  const one = await signIn('ravi@coditas.com'); await one.call('/api/github', { token: GITHUB_TOKEN }); assert.equal((await one.state()).github.length, 1);
  fake.ctl.sub = 'someone-new'; assert.equal((await (await signIn('ravi@coditas.com')).state()).github.length, 0); assert.equal((await one.call('/api/state')).status, 401, 'the earlier session ends'); fake.ctl.sub = undefined;
  const two = await signIn('mira@coditas.com'); await two.call('/api/github', { token: GITHUB_TOKEN }); const count = () => fs.readdirSync(path.join(data, 'users')).length;
  await new Promise(r => setTimeout(r, 400)); const n = count(); await two.call('/api/erase', {}); await new Promise(r => setTimeout(r, 400)); assert.equal(count(), n - 1); assert.equal((await two.call('/api/state')).status, 401);
});

test('too many requests are slowed down', async () => {
  const p = await signIn('busy@coditas.com'), codes = []; for (let i = 0; i < 45; i++) codes.push((await p.call('/api/github/repos')).status);
  assert.equal(codes[0], 200); assert.equal(codes.at(-1), 429); assert.equal((await (await signIn()).call('/api/github/repos')).status, 200, 'others are not affected');
});

test('older data is moved across, and an unsafe hosted setup does not start', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'already-built-')); fs.writeFileSync(path.join(dir, 'users.json'), JSON.stringify({ 'a@coditas.com': { name: 'A', cards: [1] } }));
  const { users } = require('../store.js')(dir); assert.equal(users['a@coditas.com'].name, 'A'); assert.ok(!fs.existsSync(path.join(dir, 'users.json'))); assert.equal(require('../store.js')(dir).users['a@coditas.com'].cards.length, 1); fs.rmSync(dir, { recursive: true });
  const r = spawnSync(process.execPath, ['server.js'], { cwd: root, encoding: 'utf8', timeout: 5000, env: env({ BASE_URL: 'http://app.example.com', DATA_DIR: data }) });
  assert.equal(r.status, 1); for (const w of [/https/, /ENCRYPTION_KEY/, /POTATO/]) assert.match(r.stderr, w);
});
