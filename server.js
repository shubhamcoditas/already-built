// Already Built: find features already built in your own repositories. Node 22+, no dependencies.
// Each person signs in with Potato, then brings their own GitHub token and their own AI key
// (Claude, OpenAI or Gemini; see ai.js) or their Claude plan (see plan.js).
const http = require('node:http'), fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const P = require('./prompts.js');

// ---------- config ----------
const envFile = path.join(__dirname, '.env');
if (!process.env.NO_ENV_FILE && fs.existsSync(envFile)) for (const line of fs.readFileSync(envFile, 'utf8').split('\n')) {
  const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/); if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
}
const E = process.env;
const PORT = Number(E.PORT || 3000);
const BASE_URL = (E.BASE_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
const POTATO = E.POTATO_URL || 'https://potato.coditas.org';
const GITHUB = E.GITHUB_API || 'https://api.github.com';
const DATA = E.DATA_DIR || path.join(__dirname, 'data');
const { PROVIDERS, AiError, ask, checkKey } = require('./ai.js'); // after .env is loaded
const MAX_REPOS = 30, MAX_PATHS = 8000, MAX_FILES = 60, MAX_FILE_CHARS = 20000, MAX_CORPUS_CHARS = 500000;
const LOCAL = ['localhost', '127.0.0.1'].includes(new URL(BASE_URL).hostname), HTTPS = BASE_URL.startsWith('https:');
if (!LOCAL) { // hosted for other people: refuse to start in an unsafe way
  const wrong = [!HTTPS && 'BASE_URL must start with https://', !(E.ENCRYPTION_KEY?.length >= 32) && 'ENCRYPTION_KEY must be set to at least 32 random characters', !(E.POTATO_CLIENT_ID && E.POTATO_CLIENT_SECRET) && 'POTATO_CLIENT_ID and POTATO_CLIENT_SECRET must be set'].filter(Boolean);
  if (wrong.length) { console.error(`Not starting:\n- ${wrong.join('\n- ')}`); process.exit(1); }
}
const potatoReady = !!(E.POTATO_CLIENT_ID && E.POTATO_CLIENT_SECRET);
if (!potatoReady) console.warn('[config] POTATO_CLIENT_ID or POTATO_CLIENT_SECRET is not set: nobody can sign in yet');

// ---------- storage ----------
const { users, add, save, remove, flush, audit, seal, unseal: open } = require('./store.js')(DATA, E.ENCRYPTION_KEY); // users: email -> { name, lastLogin, github: [], ai: { kind, key, last4, addedAt } or { kind: 'plan' }, plan: { hash, createdAt }, repos: [], cards: [], common: [], questions: [], usage }
const unseal = text => { try { return open(text); } catch { throw new UserError('A saved token or key can no longer be opened. Remove it in Setup, then add it again.'); } };
const rand = (n = 32) => crypto.randomBytes(n).toString('base64url');

// ---------- helpers ----------
class UserError extends Error { constructor(message, status = 400) { super(message); this.status = status; } }
// Every pattern has a length limit, so a file made to be slow to scan cannot hold up the server.
const redact = (s, name = '') => (CONFIG.test(name) ? s.replace(/^([ \t]*(?:- )?[\w.-]{0,60}(?:secret|password|passwd|api[_-]?key|token|private[_-]?key)[\w.-]{0,30}[ \t]{0,20}[:=][ \t]{0,20})(?!["'\s])[^\r\n]{4,}/gim, '$1[REDACTED]') : s)
  .replace(/-----BEGIN [A-Z ]{0,30}PRIVATE KEY(?: BLOCK)?-----[\s\S]{0,12000}?(?:-----END [A-Z ]{0,30}PRIVATE KEY(?: BLOCK)?-----|$)/g, '[REDACTED KEY]')
  .replace(/\b(sk-[A-Za-z0-9_-]{16,300}|[sr]k_(?:live|test)_[A-Za-z0-9]{16,200}|whsec_[A-Za-z0-9]{16,200}|xox[a-z]-[A-Za-z0-9-]{10,300}|glpat-[A-Za-z0-9_-]{16,100}|npm_[A-Za-z0-9]{30,100}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|AIza[A-Za-z0-9_-]{30,}|(?<!-)eyJ[A-Za-z0-9_-]{20,3000}\.[A-Za-z0-9_-]{1,8000}\.[A-Za-z0-9_-]{1,1000})\b/g, '[REDACTED]')
  .replace(/((?:secret|password|passwd|api[_-]?key|token|private[_-]?key)[\w-]{0,30}["']?\s{0,20}[:=]\s{0,20}["'])[^"'\n]{6,5000}(["'])/gi, '$1[REDACTED]$2')
  .replace(/([a-z][a-z0-9+.-]{0,20}:\/\/[^\s:@/]{0,200}:)[^\s@/]{1,500}@/gi, '$1[REDACTED]@');
const CONFIG = /\.(ya?ml|properties|ini|conf|cfg|toml|tf|tfvars|sh)$|(^|\/)dockerfile/i;
const SKIP = /(^|\/)(node_modules|vendor|dist|build|target|coverage|\.git|\.next|__pycache__)\/|\.(env|pem|key|p12|pfx|jks|keystore|lock|min\.js|map|png|jpe?g|gif|svg|ico|woff2?|ttf|pdf|zip|jar|class|exe|bin|mp4|csv|sql\.gz)$|(^|\/)\.env|credentials|secrets?\.|\.(tfvars|tfstate|kdbx|asc|gpg)$|(^|\/)(\.npmrc|\.netrc|\.pypirc|\.htpasswd|id_(rsa|dsa|ecdsa|ed25519))$/i;
const KEY_FILE = /^(readme(\.\w+)?|package\.json|requirements\.txt|pyproject\.toml|go\.mod|pom\.xml|build\.gradle(\.kts)?|gemfile|composer\.json|cargo\.toml)$/i;
const encPath = p => p.split('/').map(encodeURIComponent).join('/');
const cut = (s, n) => String(s ?? '').slice(0, n), few = (list, n, size) => list.slice(0, n).map(x => cut(x, size));
// Readable source files only. A path that tries to climb out of the repository is ignored.
const sources = tree => tree.tree.filter(t => t.type === 'blob' && t.size > 0 && t.size < 200000 && !SKIP.test(t.path) && !/(^|\/)\.{0,2}(\/|$)/.test(t.path) && !/[\0-\x1f]/.test(t.path)).map(t => t.path);
const clip = (s, n) => s.length > n ? s.slice(0, n) + '\n[file cut here because it is long]' : s;

async function ghFetch(token, p, raw) {
  let r;
  try { r = await fetch(GITHUB + p, { signal: AbortSignal.timeout(30000), headers: { Authorization: `Bearer ${token}`, Accept: raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'already-built' } }); }
  catch { throw new UserError('Could not reach GitHub. Try again in a moment.', 502); }
  if (r.ok) return r;
  if (r.status === 401) throw new UserError('GitHub did not accept this token. It may be mistyped, expired or revoked.');
  if ((r.status === 403 || r.status === 429) && (r.headers.get('x-ratelimit-remaining') === '0' || r.headers.get('retry-after'))) throw new UserError('GitHub rate limit reached. Try again in an hour.', 429);
  if (r.status === 403 || r.status === 404) throw new UserError('Your GitHub token cannot read this repository. Check that it is selected on the token, has "Contents: Read-only", and is approved by the organisation.');
  if (r.status === 409) throw new UserError('This repository is empty.');
  throw new UserError(`GitHub returned an error (${r.status}). Try again in a moment.`, 502);
}
const gh = async (token, p, raw) => {
  const r = await ghFetch(token, p, raw); if (!raw) return r.json();
  const parts = []; let size = 0; // a file can have grown since it was listed, so stop at the limit
  for await (const d of r.body) { parts.push(d); if ((size += d.length) >= 200000) break; }
  return Buffer.concat(parts).toString('utf8');
};
const tokenFor = (u, conn) => { const c = u.github.find(x => x.id === conn); if (!c) throw new UserError('The GitHub connection for this repository was removed.'); return unseal(c.token); };

// ---------- the person's own AI ----------
const hasKey = u => !!u.ai?.key; // false for people who use their Claude plan, whose own Claude Code does the work
async function think(u, request) {
  if (!hasKey(u)) throw new UserError('Add your AI key first.', 403);
  try { return await ask(u.ai.kind, unseal(u.ai.key), request, (i, o) => { u.usage.input += i; u.usage.output += o; }); }
  catch (e) { throw e instanceof AiError ? Object.assign(new UserError(redact(e.message), e.status), { account: e.account }) : e; }
}

// ---------- finding features ----------
async function indexRepo(u, entry) {
  const setStep = (r, step) => { r.step = step; save(u); };
  const token = tokenFor(u, entry.conn), name = entry.repo;
  setStep(entry, 'Listing files');
  const meta = await gh(token, `/repos/${name}`), branch = meta.default_branch, ref = encodeURIComponent(branch);
  const tree = await gh(token, `/repos/${name}/git/trees/${ref}?recursive=1`);
  const paths = sources(tree);
  if (!paths.length) throw new UserError('No readable source files in this repository.');
  const known = new Set(paths), listing = paths.slice(0, MAX_PATHS).join('\n');

  let picked = paths;
  if (paths.length > MAX_FILES) {
    setStep(entry, 'Choosing the files that matter');
    const out = await think(u, { system: P.SURVEY, schema: P.SCHEMAS.survey, effort: 'medium', maxTokens: 32000,
      user: `Repository: ${name}\nBudget: ${MAX_FILES} files\n\n<file_list>\n${listing}\n</file_list>` });
    picked = [...new Set([...paths.filter(p => !p.includes('/') && KEY_FILE.test(p)), ...out.files.filter(p => known.has(p))])].slice(0, MAX_FILES);
  }

  setStep(entry, `Reading ${picked.length} files`);
  let corpus = '', read = 0;
  for (let i = 0; i < picked.length && corpus.length < MAX_CORPUS_CHARS; i += 6) {
    const group = picked.slice(i, i + 6);
    const texts = await Promise.all(group.map(p => gh(token, `/repos/${name}/contents/${encPath(p)}?ref=${ref}`, true).catch(e => { if (e.status === 429) throw e; return null; })));
    texts.forEach((t, j) => { if (t != null && !t.includes('\0') && corpus.length < MAX_CORPUS_CHARS) { read++; corpus += `\n<file path=${JSON.stringify(group[j])}>\n${clip(redact(t, group[j]), MAX_FILE_CHARS)}\n</file>\n`; } });
  }
  if (!read) throw new UserError('None of the files in this repository could be read.');

  setStep(entry, `Finding features in ${read} files`);
  const out = await think(u, { system: P.EXTRACT, schema: P.SCHEMAS.extract, effort: 'high', maxTokens: 64000,
    user: `Repository: ${name}\nDescription: ${meta.description || 'none'}\n\n<file_list>\n${listing}\n</file_list>\n\n<opened_files>${corpus}</opened_files>` });

  setStep(entry, 'Finding who built them');
  const cards = [];
  for (const f of out.features.slice(0, 80)) {
    const files = f.files.filter(p => known.has(p)).slice(0, 8);
    if (!files.length || !f.name) continue; // every feature must point to a real file
    const [c] = await gh(token, `/repos/${name}/commits?per_page=1&path=${encodeURIComponent(files[0])}`).catch(() => []);
    cards.push({
      id: u.cards.find(x => x.repo === name && x.name === f.name)?.id || rand(6), repo: name, branch, name: cut(f.name, 120), description: cut(f.description, 1000),
      category: cut(f.category, 60), stack: few(f.stack, 15, 60), dependencies: few(f.dependencies, 30, 100), files, effort: f.effort, effortReason: cut(f.effort_reason, 500), caveats: cut(f.caveats, 1000), tests: f.tests,
      lastCommit: c?.commit?.author?.date || null, builder: c?.commit?.author?.name || null,
    });
  }
  return { cards, read, total: paths.length };
}

const cardLine = c => `${c.id} | ${c.repo} | ${c.name} | ${c.category} | ${c.description} | stack: ${c.stack.join(', ')} | reuse: ${c.effort} (${c.effortReason}) | tests: ${c.tests ? 'yes' : 'no'} | caveats: ${c.caveats || 'none seen'} | last change: ${c.lastCommit?.slice(0, 10) || 'unknown'} | main file: ${c.files[0]}`;
const catalogue = u => `<catalogue>\nid | repository | feature | category | description | details\n${u.cards.map(cardLine).join('\n')}\n</catalogue>`;

async function findCommon(u) {
  if (!hasKey(u) || new Set(u.cards.map(c => c.repo)).size < 2) return [];
  const { groups } = await think(u, { system: P.COMMON, schema: P.SCHEMAS.common, effort: 'medium', maxTokens: 32000, user: catalogue(u) });
  const repoOf = id => u.cards.find(c => c.id === id)?.repo;
  return groups.map(g => ({ name: g.name, summary: g.summary, bestReason: g.best_reason, bestId: g.best_id, cardIds: [...new Set(g.card_ids)].filter(repoOf) }))
    .filter(g => new Set(g.cardIds.map(repoOf)).size >= 2)
    .map(g => g.cardIds.includes(g.bestId) ? g : { ...g, bestId: null, bestReason: '' });
}

// One repository at a time per person, to stay inside their rate limits.
const running = new Set();
async function work(email) {
  const u = users[email];
  if (running.has(email) || !hasKey(u)) return;
  running.add(email);
  try {
    for (let entry; hasKey(u) && (entry = u.repos.find(r => r.state === 'queued'));) {
      entry.state = 'indexing'; entry.error = '';
      try {
        const out = await indexRepo(u, entry);
        if (!u.repos.includes(entry)) continue; // removed while we were reading it
        u.cards = u.cards.filter(c => c.repo !== entry.repo).concat(out.cards);
        Object.assign(entry, { state: 'ready', read: out.read, total: out.total, found: out.cards.length, indexedAt: new Date().toISOString() });
      } catch (e) {
        entry.state = 'error'; entry.error = e instanceof UserError ? e.message : 'Something went wrong while reading this repository.';
        if (!(e instanceof UserError)) console.error(e);
        // A problem with the account would fail every repository the same way, so stop here.
        if (e.account) for (const r of u.repos) if (r.state === 'queued') { r.state = 'error'; r.error = e.message; }
      }
      entry.step = ''; save(u);
    }
    if (!hasKey(u)) return; // the AI was removed or changed part-way: keep the earlier comparison
    u.commonState = 'working'; u.commonError = ''; save(u);
    try { const found = await findCommon(u); if (hasKey(u)) u.common = found; }
    catch (e) { u.commonError = e instanceof UserError ? e.message : 'Could not compare your repositories.'; if (!(e instanceof UserError)) console.error(e); }
  } finally {
    u.commonState = ''; running.delete(email); save(u);
    if (hasKey(u) && u.repos.some(r => r.state === 'queued')) start(email);
  }
}
const start = email => work(email).catch(e => console.error(e));
const queue = (u, entries) => { for (const r of entries) if (r.state !== 'indexing') { r.state = hasKey(u) ? 'queued' : 'waiting'; r.error = ''; } };
function dropRepos(u, gone) {
  u.repos = u.repos.filter(r => !gone(r));
  const left = new Set(u.repos.map(r => r.repo));
  u.cards = u.cards.filter(c => left.has(c.repo));
  const ids = new Set(u.cards.map(c => c.id));
  u.common = u.common.map(g => ({ ...g, cardIds: g.cardIds.filter(id => ids.has(id)) })).filter(g => new Set(g.cardIds.map(id => u.cards.find(c => c.id === id).repo)).size >= 2);
}
// Nothing restarts by itself after a restart, because it spends the person's own credit.
for (const u of Object.values(users)) {
  if (u.claude?.key) u.ai ||= { kind: 'claude', ...u.claude }; // saved by an earlier version
  for (const k of ['claude', 'agent', 'compared']) delete u[k]; u.questions ||= [];
  u.usage ||= { input: 0, output: 0 }; u.lastLogin ||= new Date().toISOString(); for (const r of u.repos) delete r.checked;
  u.commonState = ''; for (const r of u.repos) if (['indexing', 'queued'].includes(r.state) && hasKey(u)) { r.state = 'error'; r.step = ''; r.error = 'Interrupted by a server restart. Read it again to continue.'; }
  save(u);
}

// ---------- ask ----------
async function chat(u, history, question) {
  if (!u.cards.length) return { answer: 'There are no features to search yet. Ask again once a repository has been read.', matches: [] };
  const past = history.length ? `<conversation_so_far>\n${history.map(t => `Developer: ${t.question}\nYou: ${t.answer}`).join('\n\n')}\n</conversation_so_far>\n\n` : '';
  const list = catalogue(u);
  const { ids } = await think(u, { system: P.PICK, schema: P.SCHEMAS.pick, effort: 'low', maxTokens: 8000, user: `${list}\n\n${past}<message>\n${question}\n</message>` });
  const matches = [...new Set(ids)].map(id => u.cards.find(c => c.id === id)).filter(Boolean).slice(0, 4);
  const code = await Promise.all(matches.flatMap(m => m.files.slice(0, 3).map(async p => {
    try { return `<file repository=${JSON.stringify(m.repo)} path=${JSON.stringify(p)}>\n${clip(redact(await gh(tokenFor(u, u.repos.find(r => r.repo === m.repo)?.conn), `/repos/${m.repo}/contents/${encPath(p)}?ref=${encodeURIComponent(m.branch)}`, true), p), 12000)}\n</file>`; }
    catch { return `<file repository=${JSON.stringify(m.repo)} path=${JSON.stringify(p)}>could not be opened</file>`; }
  })));
  const answer = await think(u, { system: P.CHAT, effort: 'medium', maxTokens: 16000,
    user: `${list}\n\n${past}<opened_code>\n${code.join('\n') || 'none'}\n</opened_code>\n\n<message>\n${question}\n</message>` });
  return { answer, matches: matches.map(m => m.id) };
}

// ---------- web ----------
const sessions = new Map(), logins = new Map(), asking = new Set();
const SID = HTTPS ? '__Host-sid' : 'sid', ST = HTTPS ? '__Host-st' : 'st'; // the prefix stops other coditas.org sites from setting these
// How often something may happen: `max` times a minute for each name. Kept in memory, because there is one server.
const hits = new Map();
const limit = (name, max) => { const h = hits.get(name); if (!h || h.until < Date.now()) { hits.set(name, { n: 1, until: Date.now() + 60000 }); return; } if (++h.n > max) throw new UserError('Too many requests. Wait a minute, then try again.', 429); };
setInterval(() => { const now = Date.now(); for (const [k, v] of hits) if (v.until < now) hits.delete(k); for (const m of [sessions, logins]) for (const [k, v] of m) if (v.expires < now) m.delete(k); }, 60000).unref();
// Behind a proxy, the last address in X-Forwarded-For is the one the proxy itself saw. The rest can be made up.
const ipOf = req => (E.TRUST_PROXY === '1' && String(req.headers['x-forwarded-for'] || '').split(',').pop().trim()) || req.socket.remoteAddress;
const cookies = req => Object.fromEntries((req.headers.cookie || '').split(';').map(c => c.trim().split('=')).filter(c => c[1]));
const cookie = (name, val, age) => `${name}=${val}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${age}${HTTPS ? '; Secure' : ''}`;
// Sent with every reply. Only this site's own script may run, plus the one small theme script in index.html, allowed by its fingerprint.
const themeScript = fs.readFileSync(path.join(__dirname, 'public/index.html'), 'utf8').match(/<script>([\s\S]*?)<\/script>/)[1];
const SAFE = {
  'Content-Security-Policy': `default-src 'none'; script-src 'self' 'sha256-${crypto.createHash('sha256').update(themeScript).digest('base64')}'; style-src 'self' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data: https://coditas-brand-assets.web.app; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`,
  'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'same-origin', 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Resource-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()', ...(HTTPS && { 'Strict-Transport-Security': 'max-age=31536000' }),
};
const send = (res, code, body, headers = {}) => { res.writeHead(code, { ...SAFE, 'Content-Type': 'application/json', ...headers }); res.end(typeof body === 'string' ? body : JSON.stringify(body)); };
const redirect = (res, to, headers = {}) => { res.writeHead(302, { ...SAFE, Location: to, ...headers }); res.end(); };
const readBody = (req, max = 50000) => new Promise((ok, no) => {
  const parts = []; let size = 0;
  req.on('data', d => { size += d.length; if (size > max) { parts.length = 0; no(new UserError('Request too large', 413)); } else parts.push(d); });
  req.on('error', () => no(new UserError('The connection dropped'))); req.on('close', () => no(new UserError('The connection dropped')));
  req.on('end', () => { try { const v = size ? JSON.parse(Buffer.concat(parts).toString('utf8')) : {}; if (!v || typeof v !== 'object') throw 0; ok(v); } catch { no(new UserError('Invalid JSON')); } });
});
// Answers that take minutes. A space is sent every 15 seconds so that proxies do not drop the connection; JSON ignores it.
async function slowly(res, job) {
  res.writeHead(200, { ...SAFE, 'Content-Type': 'application/json', 'X-Accel-Buffering': 'no' }); const beat = setInterval(() => res.write(' '), 15000);
  try { res.end(JSON.stringify(await job())); }
  catch (e) { if (!(e instanceof UserError)) console.error(e); res.end(JSON.stringify({ error: e instanceof UserError ? e.message : 'Something went wrong. Try again.' })); }
  finally { clearInterval(beat); }
}
const session = req => { const s = sessions.get(cookies(req)[SID]); return s && s.expires > Date.now() ? s : null; };

async function listRepos(u) {
  const found = new Map(), warnings = [];
  for (const c of u.github) {
    try {
      const token = unseal(c.token);
      for (let page = 1; page <= 10; page++) {
        const list = await gh(token, `/user/repos?per_page=100&sort=pushed&page=${page}`);
        for (const r of list) if (!found.has(r.full_name)) found.set(r.full_name, { repo: r.full_name, conn: c.id, private: r.private, language: r.language, description: r.description, pushedAt: r.pushed_at });
        if (list.length < 100) break;
        if (page === 10) warnings.push(`Showing the 1,000 most recently updated repositories for ${c.label}.`);
      }
    } catch (e) { if (!(e instanceof UserError)) throw e; warnings.push(`${c.label}: ${e.message}`); }
  }
  return { repos: [...found.values()], warnings };
}

const forget = email => { remove(email); for (const [k, v] of sessions) if (v.email === email) sessions.delete(k); };
// Tokens and keys of people who have not signed in for 90 days are deleted, which covers people who have left. Their features stay.
const tidy = () => { for (const [email, u] of Object.entries(users)) if (Date.now() - Date.parse(u.lastLogin) > 90 * 86400000 && (u.github.length || u.ai || u.plan)) { u.github = []; u.ai = null; u.plan = null; save(u); audit(email, 'unused-tokens-deleted'); } };
tidy(); setInterval(tidy, 86400000).unref();

const plan = require('./plan.js')({ sources, cut, few, limit, ipOf, users, save, audit, rand, UserError, redact, clip, encPath, gh, tokenFor, MAX_PATHS, MAX_FILE_CHARS, BASE_URL, cardLine, dropRepos, send, readBody });
// The page files are read once. In a local copy they are read each time, so edits show on reload.
const kept = new Map(), pageText = n => { if (LOCAL || !kept.has(n)) kept.set(n, fs.readFileSync(path.join(__dirname, 'public', n), 'utf8')); return kept.get(n); };
const PAGES = { '/': ['index.html', 'text/html'], '/app.css': ['app.css', 'text/css'], '/app.js': ['app.js', 'text/javascript'] };

async function handle(req, res) {
  let url; try { url = new URL(BASE_URL + req.url); } catch { throw new UserError('Invalid address'); }
  const p = url.pathname;
  if (p === '/healthz') return send(res, 200, { ok: true });
  if (req.method === 'GET' && Object.hasOwn(PAGES, p)) return send(res, 200, pageText(PAGES[p][0]), { 'Content-Type': PAGES[p][1] + '; charset=utf-8' });

  if (p === '/mcp') return plan.mcp(req, res);

  if (p === '/login') {
    if (!potatoReady) return redirect(res, '/?error=config');
    limit('login ' + ipOf(req), 60);
    if (logins.size > 20000) throw new UserError('Too many people are signing in. Try again in a few minutes.', 503);
    const state = rand(), verifier = rand();
    logins.set(state, { verifier, expires: Date.now() + 600000 });
    const q = new URLSearchParams({ client_id: E.POTATO_CLIENT_ID, redirect_uri: BASE_URL + '/callback', response_type: 'code', scope: 'openid profile email', state, code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256' });
    return redirect(res, `${POTATO}/auth?${q}`, { 'Set-Cookie': cookie(ST, state, 600) });
  }

  // Potato sends the person back here; they are only signed in once Potato confirms who they are.
  if (p === '/callback') {
    const state = url.searchParams.get('state'), login = logins.get(state); logins.delete(state);
    if (!login || login.expires < Date.now() || cookies(req)[ST] !== state || !url.searchParams.get('code')) return redirect(res, '/?error=login');
    const t = await fetch(POTATO + '/auth/token', { signal: AbortSignal.timeout(15000), method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ grant_type: 'authorization_code', code: url.searchParams.get('code'), redirect_uri: BASE_URL + '/callback', client_id: E.POTATO_CLIENT_ID, client_secret: E.POTATO_CLIENT_SECRET, code_verifier: login.verifier }) }).catch(() => null);
    if (!t?.ok) { console.error('Potato token exchange failed', t?.status || 'unreachable'); return redirect(res, '/?error=login'); }
    const tokens = await t.json().catch(() => ({}));
    const r = await fetch(POTATO + '/auth/userinfo', { signal: AbortSignal.timeout(15000), headers: { Authorization: `Bearer ${tokens.access_token}` } }).catch(() => null);
    if (!r?.ok) { console.error('Potato userinfo failed', r?.status || 'unreachable'); return redirect(res, '/?error=login'); }
    const who = await r.json().catch(() => ({})), email = String(who.email || '').toLowerCase();
    if (!/^[^\s@]+@coditas\.com$/.test(email)) return redirect(res, '/?error=domain');
    if (String(who.email_verified) === 'false') return redirect(res, '/?error=unverified');
    const old = users[email]; // the same address with a different Potato id is a different person, who must not inherit anything
    if (old?.sub && who.sub && old.sub !== String(who.sub)) { forget(email); audit(email, 'reset-for-new-person'); }
    const u = users[email] || add(email, { github: [], ai: null, repos: [], cards: [], common: [], questions: [], usage: { input: 0, output: 0 } });
    u.name = cut(who.name || email, 100); u.lastLogin = new Date().toISOString(); if (who.sub) u.sub = String(who.sub); save(u);
    const sid = rand(); sessions.set(sid, { email, tokens: { access_token: tokens.access_token, refresh_token: tokens.refresh_token }, chat: [], expires: Date.now() + 8 * 3600000 });
    audit(email, 'login');
    return redirect(res, '/', { 'Set-Cookie': [cookie(SID, sid, 8 * 3600), cookie(ST, '', 0)] });
  }

  if (!p.startsWith('/api/')) return send(res, 404, { error: 'Not found' });
  const s = session(req);
  if (!s) return send(res, 401, { error: 'Sign in first' });
  const u = users[s.email];
  limit('api ' + s.email, 300);
  if (['/api/github', '/api/github/repos', '/api/repos', '/api/ai', '/api/chat', '/api/file'].includes(p)) limit('heavy ' + s.email, 40); // these call GitHub or an AI

  if (req.method === 'GET' && p === '/api/state') return send(res, 200, {
    user: { name: u.name, email: s.email }, maxRepos: MAX_REPOS, providers: Object.fromEntries(Object.entries(PROVIDERS).map(([k, p]) => [k, { name: p.name, model: p.model }])),
    github: u.github.map(({ token, ...c }) => c), ai: u.ai && { kind: u.ai.kind, last4: u.ai.last4 }, plan: u.plan && { createdAt: u.plan.createdAt }, planPrompt: plan.prompt,
    // Claude Code can be closed part-way, so ten quiet minutes means it has stopped.
    repos: u.repos.map(({ opened, seen, ...r }) => u.ai?.kind === 'plan' && r.state === 'indexing' ? { ...r, state: Date.now() - seen > 600000 ? 'paused' : 'indexing', step: opened?.length ? `Claude has opened ${opened.length} of ${r.total} files` : 'Claude is choosing files' } : r),
    cards: u.cards, common: u.common, commonState: u.commonState || '', commonError: u.commonError || '', usage: u.usage,
    chat: u.ai?.kind === 'plan' ? u.questions.map(q => ({ ...q, prompt: plan.askPrompt(q.id) })) : s.chat,
  });
  // Code preview. Only files that belong to one of the person's own features can be opened.
  if (req.method === 'GET' && p === '/api/file') {
    const c = u.cards.find(x => x.id === url.searchParams.get('id')), name = url.searchParams.get('path');
    if (!c || !c.files.includes(name)) throw new UserError('File not found', 404);
    const text = await gh(tokenFor(u, u.repos.find(r => r.repo === c.repo)?.conn), `/repos/${c.repo}/contents/${encPath(name)}?ref=${encodeURIComponent(c.branch)}`, true);
    const lines = redact(text, name).split('\n');
    return send(res, 200, { text: lines.slice(0, 800).join('\n').slice(0, 200000), total: lines.length });
  }
  if (req.method === 'GET' && p === '/api/github/repos') return send(res, 200, await listRepos(u));

  if (req.method !== 'POST') return send(res, 404, { error: 'Not found' });
  if (req.headers.origin !== new URL(BASE_URL).origin || !String(req.headers['content-type']).startsWith('application/json')) return send(res, 403, { error: 'Request blocked' });
  const body = await readBody(req);

  if (p === '/api/logout') {
    sessions.delete(cookies(req)[SID]);
    await fetch(POTATO + '/auth/logout', { signal: AbortSignal.timeout(5000), method: 'POST', headers: { Authorization: `Bearer ${s.tokens.access_token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ refresh_token: s.tokens.refresh_token }) }).catch(() => {});
    return send(res, 200, {}, { 'Set-Cookie': cookie(SID, '', 0) });
  }

  if (p === '/api/github') {
    const token = String(body.token || '').trim();
    if (!/^(github_pat_|ghp_)[A-Za-z0-9_]{20,}$/.test(token)) throw new UserError('That does not look like a GitHub token. It should start with github_pat_');
    if (u.github.length >= 10) throw new UserError('You can connect up to 10 tokens. Remove one first.');
    if (u.github.some(c => { try { return unseal(c.token) === token; } catch { return false; } })) throw new UserError('This token is already connected.');
    const r = await ghFetch(token, '/user'), me = await r.json(), scopes = r.headers.get('x-oauth-scopes') || '';
    const list = await gh(token, '/user/repos?per_page=100&sort=pushed');
    if (!list.length) throw new UserError('The token works, but it cannot see any repositories. Edit it on GitHub, select the repositories, and check whether your organisation still has to approve it.');
    const id = rand(6), seen = new Set(list.map(x => x.full_name)); // repositories left behind by an expired token move to the new one
    for (const r of u.repos) if (seen.has(r.repo) && !u.github.some(c => c.id === r.conn)) r.conn = id;
    const owners = [...new Set(list.map(x => x.owner.login))];
    u.github.push({ id, login: me.login, label: owners.length > 2 ? `${me.login} (${owners.length} owners)` : owners.join(', '), canWrite: /\brepo\b|\bpublic_repo\b/.test(scopes), token: seal(token), addedAt: new Date().toISOString() });
    save(u); audit(s.email, 'github-connected', me.login); return send(res, 200, {});
  }
  if (p === '/api/github/remove') {
    const c = u.github.find(x => x.id === body.id); if (!c) throw new UserError('Connection not found', 404);
    u.github = u.github.filter(x => x !== c); dropRepos(u, r => r.conn === c.id); s.chat = [];
    save(u); audit(s.email, 'github-removed', c.login); return send(res, 200, {});
  }

  if (p === '/api/repos') {
    const wanted = [].concat(body.repos || []);
    if (!wanted.length) throw new UserError('Choose at least one repository.');
    if (wanted.length > MAX_REPOS) throw new UserError(`Choose at most ${MAX_REPOS} repositories.`);
    // Only what the person's own tokens can see may be selected.
    const { repos: visible } = await listRepos(u), chosen = [];
    for (const name of new Set(wanted)) {
      const hit = visible.find(v => v.repo === name) || u.repos.find(r => r.repo === name);
      if (!hit || !/^[\w.-]+\/[\w.-]+$/.test(name)) throw new UserError(`Your GitHub token cannot see ${String(name).slice(0, 100)}.`);
      chosen.push({ repo: name, conn: hit.conn });
    }
    dropRepos(u, r => !chosen.some(c => c.repo === r.repo));
    const added = chosen.filter(c => !u.repos.some(r => r.repo === c.repo)); u.repos.push(...added); queue(u, added);
    save(u); audit(s.email, 'repos-selected', chosen.map(c => c.repo)); if (added.length) start(s.email);
    return send(res, 200, {});
  }
  if (p === '/api/repos/read') {
    const list = u.repos.filter(x => body.failed ? x.state === 'error' : x.repo === body.repo); if (!list.length) throw new UserError('Repository not found', 404);
    if (!u.ai) throw new UserError('Add your AI key first.', 403);
    if (hasKey(u)) queue(u, list); else for (const r of list) { r.state = 'waiting'; r.error = ''; }
    save(u); start(s.email); return send(res, 200, {});
  }

  if (p === '/api/ai') {
    const kind = String(body.kind), key = String(body.key || '').trim();
    if (!Object.hasOwn(PROVIDERS, kind)) throw new UserError('Choose which AI the key is for.');
    try { await checkKey(kind, key); } catch (e) { throw e instanceof AiError ? new UserError(redact(e.message), e.status) : e; }
    u.ai = { kind, key: seal(key), last4: key.slice(-4), addedAt: new Date().toISOString() }; u.plan = null;
    if (!running.has(s.email)) for (const r of u.repos) if (r.state === 'indexing') r.state = 'waiting'; // left behind by Claude Code
    queue(u, u.repos.filter(r => r.state !== 'ready')); save(u); audit(s.email, 'ai-connected', kind); start(s.email);
    return send(res, 200, {});
  }
  if (p === '/api/plan') { // a private key that lets this person's Claude Code use the tools in plan.js, and nothing else
    const token = 'abk_' + rand(); u.plan = { hash: plan.hash(token), createdAt: new Date().toISOString() }; if (u.ai?.kind === 'plan') u.ai = null;
    save(u); audit(s.email, 'plan-command-created'); return send(res, 200, { token, url: BASE_URL + '/mcp' });
  }
  if (p === '/api/ai/remove') {
    u.ai = null; u.plan = null; for (const r of u.repos) if (r.state === 'queued') r.state = 'waiting';
    s.chat = []; save(u); audit(s.email, 'ai-removed'); return send(res, 200, {});
  }

  if (p === '/api/chat') {
    if (!u.ai) throw new UserError('Ask unlocks once you connect your AI.', 403);
    const question = String(body.question || '').trim().slice(0, 2000);
    if (!question) throw new UserError('Type a question.');
    if (u.ai.kind === 'plan') { // answered on the spot from what Claude saved; Claude can check it against the code afterwards
      if (!u.cards.length) throw new UserError('There are no features to search yet. Let Claude read your repositories first.');
      u.questions = [...u.questions, { id: rand(6), question, ...plan.instant(u, question), quick: true }].slice(-50); save(u); return send(res, 200, {});
    }
    if (asking.has(s.email)) throw new UserError('Still answering your last question.', 409);
    asking.add(s.email);
    try { return await slowly(res, async () => { const out = await chat(u, s.chat.slice(-6), question); s.chat = [...s.chat, { question, ...out }].slice(-50); audit(s.email, 'chat'); return out; }); }
    finally { asking.delete(s.email); save(u); }
  }
  if (p === '/api/erase') { forget(s.email); audit(s.email, 'account-deleted'); return send(res, 200, {}, { 'Set-Cookie': cookie(SID, '', 0) }); }
  if (p === '/api/chat/clear') { s.chat = []; u.questions = []; save(u); return send(res, 200, {}); }
  send(res, 404, { error: 'Not found' });
}

const server = http.createServer((req, res) => handle(req, res).catch(e => {
  if (!(e instanceof UserError)) console.error(e);
  if (res.headersSent) return res.end();
  const status = e instanceof UserError ? e.status : 500;
  send(res, status, { error: e instanceof UserError ? e.message : 'Something went wrong. Try again.' }, status === 413 ? { Connection: 'close' } : {});
}));
server.requestTimeout = 30000; server.headersTimeout = 15000; // time allowed to send a request, not to answer it
server.listen(PORT, E.HOST || (LOCAL ? '127.0.0.1' : '0.0.0.0'), () => console.log(`Already Built running at ${BASE_URL}  (Potato callback URL: ${BASE_URL}/callback)`));

// Save everything before stopping. A repository being read at that moment has to be read again.
const stop = code => { flush(); server.close(() => process.exit(code)); setTimeout(() => process.exit(code), 3000).unref(); };
process.on('SIGTERM', () => stop(0)); process.on('SIGINT', () => stop(0));
process.on('unhandledRejection', e => console.error('Unhandled:', e));
process.on('uncaughtException', e => { console.error('Stopping after an unexpected error:', e); stop(1); });
