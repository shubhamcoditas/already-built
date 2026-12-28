// "Use my Claude plan": the person's own Claude Code, on their own computer, reads the repositories and saves what it finds.
// It connects to /mcp with a private key and can only use the tools below. This server never sees a Claude login.
const crypto = require('node:crypto');
const P = require('./prompts.js');
const hash = t => crypto.createHash('sha256').update(t).digest('hex');

// ---------- instant answers: matched from what Claude saved while reading, so they need no AI ----------
const STOP = new Set('a an and any are as at be been before by can code did do does easiest easy ever existing feature features for from had has have how i if in is it its me my need of on or our project projects repo repos repositories repository reuse should some something that the there this to use want was we what when where which who with would you your already build building built made make create'.split(' '));
const stem = w => w.length > 4 ? w.replace(/(ations?|ings?|als?|ies|ers?|ed|es|s|e|y)$/, '') : w.replace(/s$/, '');
const words = s => [...new Set(String(s).replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().replace(/\bpeople\b/g, 'person').match(/[a-z0-9]+/g) || [])].filter(w => w.length > 1 && !STOP.has(w)).map(stem);
const EFFORT = { copy: 'Copy as is', changes: 'Needs changes', reference: 'Reference only' };
function instant(u, question) {
  const where = c => `${c.name} in ${c.repo}`;
  if (/\b(in common|twice|duplicat\w*|more than one repo\w*|across (my|our) repo\w*)\b/i.test(question)) {
    if (!u.common.length) return { answer: 'No feature has been found in more than one of your repositories.', matches: [] };
    return { answer: `${u.common.length === 1 ? 'One feature exists' : `${u.common.length} features exist`} in two or more of your repositories:\n${u.common.map(g => `- ${g.name}. ${g.summary}`).join('\n')}\n\nThe versions to start from are below.`, matches: u.common.map(g => g.bestId || g.cardIds[0]).slice(0, 6) };
  }
  const asked = [...new Set(words(question))], index = u.cards.map(c => {
    const w = new Map(), put = (s, n) => { for (const x of words(s)) w.set(x, Math.max(w.get(x) || 0, n)); };
    put(c.files.join(' '), 1); put(c.repo.split('/')[1], 1); put(c.description, 1.5); put([...c.stack, ...c.dependencies].join(' '), 2); put(c.category, 2); put((c.terms || []).join(' '), 3); put(c.name, 4); return w;
  });
  const rare = w => Math.log(1 + (u.cards.length + 1) / (1 + index.filter(m => m.has(w)).length)), total = asked.reduce((n, w) => n + rare(w), 0) || 1;
  const ranked = u.cards.map((c, i) => ({ c, score: asked.reduce((n, w) => n + rare(w) * (index[i].get(w) || 0), 0), cover: asked.reduce((n, w) => n + (index[i].has(w) ? rare(w) : 0), 0) / total }))
    .filter(x => x.cover >= .25).sort((x, y) => y.score - x.score || Object.keys(EFFORT).indexOf(x.c.effort) - Object.keys(EFFORT).indexOf(y.c.effort));
  if (!ranked.length) return { answer: 'Nothing in your features matches this. Large repositories are sampled, so it could still exist. Ask Claude to check if you expected a result.', matches: [] };
  const best = ranked[0], c = best.c, more = ranked.slice(1).filter(x => x.score >= best.score * .5).slice(0, 3);
  return {
    answer: `${best.cover >= .6 ? 'Closest match: ' : 'No close match. The nearest is '}${where(c)}.\n${c.description}\n\nReuse: ${EFFORT[c.effort]}. ${c.effortReason}\nOpen first: ${c.files[0]}${c.caveats ? `\nWatch out: ${c.caveats}` : ''}${more.length ? `\n\nAlso worth a look: ${more.map(x => where(x.c)).join('; ')}.` : ''}`,
    matches: [c.id, ...more.map(x => x.c.id)],
  };
}

module.exports = ({ users, save, audit, rand, UserError, redact, clip, encPath, gh, tokenFor, sources, cut, few, limit, ipOf, MAX_PATHS, MAX_FILE_CHARS, BASE_URL, cardLine, dropRepos, send, readBody }) => {
const ROOM = 120000, DAYS = 90, AWAY = 30; // characters per reply; days a command stays valid; days without signing in before it is paused, so it stops for people who have left
function page(lines, from = 0) {
  let size = 0, i = from; while (i < lines.length && (i === from || size + lines[i].length < ROOM)) size += lines[i++].length + 1;
  return lines.slice(from, i).join('\n') + (i < lines.length ? `\n[${lines.length - i} more lines: call the same list tool again with offset ${i}]` : '');
}
const trees = new Map(); // file lists, kept in memory so each repository is listed once
async function treeOf(email, u, entry, again) {
  const key = email + ' ' + entry.repo; const have = trees.get(key); if (!again && have && Date.now() - have.at < 3600000) return have;
  const token = tokenFor(u, entry.conn), meta = await gh(token, `/repos/${entry.repo}`);
  const tree = await gh(token, `/repos/${entry.repo}/git/trees/${encodeURIComponent(meta.default_branch)}?recursive=1`);
  const paths = sources(tree);
  if (!paths.length) throw new UserError('No readable source files in this repository.');
  const out = { at: Date.now(), paths, known: new Set(paths), branch: meta.default_branch, description: meta.description, partial: !!tree.truncated }; trees.delete(key); trees.set(key, out); if (trees.size > 200) trees.delete(trees.keys().next().value); return out;
}
const repoFor = (u, name) => { const r = u.repos.find(x => x.repo === name); if (!r) throw new UserError(`${name} is not one of the allowed repositories. Call start_reading to see them.`); return r; };
const catalogue = (u, cards = u.cards, from = 0) => cards.length ? `<catalogue>\nid | repository | feature | category | description | details\n${page(cards.map(cardLine), from)}\n</catalogue>` : 'The catalogue is empty. Repositories have to be read first: call start_reading.';

const text = { type: 'string' }, texts = { type: 'array', items: text }, shape = (properties, required = Object.keys(properties)) => ({ type: 'object', properties, required, additionalProperties: false });
const look = { readOnlyHint: true, openWorldHint: false }, write = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const TOOLS = {
  start_reading: { annotations: look, description: 'Start here to find reusable features. Returns the full method to follow and which repositories still need reading.', input: shape({}),
    run: (email, u) => `${P.GUIDE}\n\n<repositories>\n${u.repos.map(r => `${r.repo}: ${r.state === 'ready' ? `already read, ${r.found} features saved` : r.state === 'error' ? `needs reading (last try failed: ${r.error})` : 'needs reading'}`).join('\n') || 'None allowed yet. Ask the person to choose repositories in Already Built.'}\n</repositories>` },
  list_files: { annotations: look, big: true, description: 'List the readable source files of one allowed repository. A long list comes in parts: pass the offset it gives you.', input: shape({ repository: text, offset: { type: 'number' } }, ['repository']),
    async run(email, u, a) {
      const entry = repoFor(u, a.repository);
      try {
        const from = Math.max(0, Math.floor(a.offset || 0)), t = await treeOf(email, u, entry, !from);
        if (from) { entry.seen = Date.now(); return page(t.paths.slice(0, MAX_PATHS), from); }
        Object.assign(entry, { state: 'indexing', error: '', opened: [], total: t.paths.length, seen: Date.now() }); save(u);
        return `Repository: ${entry.repo}\nDescription: ${t.description || 'none'}\n${t.paths.length > MAX_PATHS || t.partial ? 'This repository is very large, so the list below is not complete.\n' : ''}\n<file_list>\n${page(t.paths.slice(0, MAX_PATHS))}\n</file_list>`;
      } catch (e) { if (e instanceof UserError) { Object.assign(entry, { state: 'error', error: e.message }); save(u); } throw e; }
    } },
  read_files: { annotations: look, big: true, description: 'Open up to 10 files of one allowed repository. Secrets are removed and very long files are cut.', input: shape({ repository: text, paths: { ...texts, maxItems: 10 } }),
    async run(email, u, a) {
      const entry = repoFor(u, a.repository), t = await treeOf(email, u, entry), token = tokenFor(u, entry.conn); let out = '', size = 0; const late = [];
      const got = await Promise.all(a.paths.map(p => t.known.has(p) ? gh(token, `/repos/${entry.repo}/contents/${encPath(p)}?ref=${encodeURIComponent(t.branch)}`, true).catch(e => { if (e.status === 429) throw e; return null; }) : undefined));
      a.paths.forEach((p, i) => {
        if (got[i] === undefined) out += `\n${p}: not in the file list\n`;
        else if (got[i] === null || got[i].includes('\0')) out += `\n${p}: could not be read as text\n`;
        else if (size > ROOM - MAX_FILE_CHARS / 2) late.push(p);
        else { const body = clip(redact(got[i], p), MAX_FILE_CHARS); size += body.length; out += `\n<file path=${JSON.stringify(p)}>\n${body}\n</file>\n`; entry.opened = [...new Set([...(entry.opened || []), p])]; }
      });
      entry.seen = Date.now(); if (entry.state !== 'ready') entry.state = 'indexing'; save(u);
      return out + (late.length ? `\nNot included because this reply is full; ask for them again: ${late.join(', ')}` : '');
    } },
  save_features: { annotations: write, description: 'Save the complete list of features found in one repository, replacing what was saved before. Follow the guide from start_reading.', input: shape({ repository: text, features: { type: 'array', items: P.PLAN_FEATURE, maxItems: 60 } }),
    async run(email, u, a) {
      const entry = repoFor(u, a.repository), t = await treeOf(email, u, entry), token = tokenFor(u, entry.conn), opened = new Set(entry.opened), no = [], cards = [];
      if (!opened.size) throw new UserError('Open the files with read_files before saving features.');
      for (const f of a.features) {
        const files = [...new Set(f.files)].filter(p => t.known.has(p)).slice(0, 8);
        if (!f.name.trim() || !files.length) { no.push(`${f.name || 'unnamed'}: none of its files exist in this repository`); continue; }
        if (!opened.has(files[0])) { no.push(`${f.name}: its main file ${files[0]} was never opened`); continue; }
        cards.push({ id: u.cards.find(x => x.repo === entry.repo && x.name === f.name)?.id || rand(6), repo: entry.repo, branch: t.branch, name: cut(f.name, 120), description: cut(f.description, 1000), category: cut(f.category, 60), stack: few(f.stack, 15, 60), dependencies: few(f.dependencies, 30, 100), files, effort: f.effort, effortReason: cut(f.effort_reason, 500), caveats: cut(f.caveats, 1000), tests: f.tests, terms: few(f.search_terms, 30, 60) });
      }
      await Promise.all(cards.map(async c => { const [k] = await gh(token, `/repos/${entry.repo}/commits?per_page=1&path=${encodeURIComponent(c.files[0])}`).catch(() => []); c.lastCommit = k?.commit?.author?.date || null; c.builder = k?.commit?.author?.name || null; }));
      if (!u.repos.includes(entry)) throw new UserError('This repository was removed from Already Built while you were reading it.');
      u.cards = u.cards.filter(c => c.repo !== entry.repo).concat(cards); dropRepos(u, () => false);
      Object.assign(entry, { state: 'ready', error: '', read: opened.size, total: t.paths.length, found: cards.length, indexedAt: new Date().toISOString() }); save(u); audit(email, 'features-saved', { repo: entry.repo, count: cards.length });
      const left = u.repos.filter(r => r.state !== 'ready' && r.state !== 'error').map(r => r.repo);
      return `Saved ${cards.length} features for ${entry.repo}.${no.length ? `\nTurned down:\n- ${no.join('\n- ')}\nFix these and save the full list again, or leave them out.` : ''}\n${left.length ? `Not finished yet: ${left.join(', ')}` : 'Every repository is done. If at least two have features, call list_features and then save_groups.'}`;
    } },
  list_features: { annotations: look, big: true, description: 'List the saved features, for all repositories or one. Use it to check whether something was built before.', input: shape({ repository: text, offset: { type: 'number' } }, []),
    run: (email, u, a) => catalogue(u, a.repository ? u.cards.filter(c => c.repo === repoFor(u, a.repository).repo) : u.cards, Math.max(0, Math.floor(a.offset || 0))) },
  save_groups: { annotations: write, description: 'Save the features that exist in two or more repositories, replacing the earlier groups. Follow how_to_group in the guide.', input: shape({ groups: { type: 'array', items: P.SCHEMAS.common.properties.groups.items, maxItems: 60 } }),
    run(email, u, a) {
      const repoOf = id => u.cards.find(c => c.id === id)?.repo, no = [];
      u.common = a.groups.flatMap(g => { const ids = [...new Set(g.card_ids)].filter(repoOf); if (new Set(ids.map(repoOf)).size < 2) { no.push(g.name); return []; } const ok = ids.includes(g.best_id); return [{ name: cut(g.name, 120), summary: cut(g.summary, 1000), cardIds: ids, bestId: ok ? g.best_id : null, bestReason: ok ? cut(g.best_reason, 500) : '' }]; });
      save(u); return `Saved ${u.common.length} groups.${no.length ? ` Turned down because they do not span two repositories: ${no.join(', ')}.` : ''}`;
    } },
  get_question: { annotations: look, big: true, description: 'Get a question the person asked in Already Built, with the catalogue needed to answer it.', input: shape({ question_id: text }),
    run(email, u, a) { const q = u.questions.find(x => x.id === a.question_id); if (!q) throw new UserError('That question no longer exists in Already Built.'); return `${P.ANSWER}\n\n<question id=${JSON.stringify(q.id)}>\n${q.question}\n</question>\n\n${catalogue(u)}`; } },
  save_answer: { annotations: write, description: 'Save the answer to a question so that it appears in Already Built.', input: shape({ question_id: text, answer: text, feature_ids: texts }),
    run(email, u, a) { const q = u.questions.find(x => x.id === a.question_id); if (!q) throw new UserError('That question no longer exists in Already Built.'); q.answer = a.answer.slice(0, 8000); q.quick = false; q.matches = a.feature_ids.filter(id => u.cards.some(c => c.id === id)).slice(0, 6); save(u); return 'Saved. It is now showing in Already Built.'; } },
};
const PROMPTS = { find_features: 'Find the reusable features in my Already Built repositories. Call the already-built start_reading tool and follow the guide it returns until every repository is saved.' };

// Claude's input is checked against the same shape it was given.
function check(s, v, at) {
  const bad = m => { throw new UserError(`${at || 'input'} ${m}`); };
  if (s.type === 'object') {
    if (!v || typeof v !== 'object' || Array.isArray(v)) bad('must be an object');
    for (const k of s.required) if (!Object.hasOwn(v, k)) bad(`is missing "${k}"`);
    for (const k of Object.keys(v)) Object.hasOwn(s.properties, k) ? check(s.properties[k], v[k], at ? `${at}.${k}` : k) : bad(`has an unknown field "${k}"`);
  } else if (s.type === 'array') { if (!Array.isArray(v)) bad('must be a list'); if (s.maxItems && v.length > s.maxItems) bad(`can hold at most ${s.maxItems} items`); if (v.length > 500) bad('is too long'); v.forEach((x, i) => check(s.items, x, `${at}[${i}]`)); }
  else if (typeof v !== s.type) bad(`must be a ${s.type}`);
  else if (typeof v === 'string' && v.length > 10000) bad('is too long');
  else if (s.enum && !s.enum.includes(v)) bad(`must be one of: ${s.enum.join(', ')}`);
}
const VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'];
async function mcp(req, res) {
  if (req.headers.origin && req.headers.origin !== new URL(BASE_URL).origin) return send(res, 403, { error: 'Request blocked' });
  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, ''), h = token && hash(token);
  const [email, u] = Object.entries(users).find(([, x]) => h && x.plan?.hash === h && Date.now() - Date.parse(x.plan.createdAt) < DAYS * 86400000 && Date.now() - Date.parse(x.lastLogin) < AWAY * 86400000) || [];
  if (!u) limit('mcp ' + ipOf(req), 60); else limit('mcp ' + email, 240);
  if (!u) return send(res, 401, { error: 'This connection is no longer valid. Create a new command in Already Built, under Setup.' });
  if (req.method !== 'POST') return send(res, 405, { error: 'Use POST' }, { Allow: 'POST' });
  const m = await readBody(req, 2000000), reply = x => send(res, 200, { jsonrpc: '2.0', id: m.id, ...x }), no = (code, message) => reply({ error: { code, message } });
  if (Array.isArray(m) || m?.jsonrpc !== '2.0' || typeof m.method !== 'string') return send(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } });
  if (m.id === undefined) { res.writeHead(202); return res.end(); } // notifications need no answer
  if (m.method === 'initialize') {
    if (u.ai?.kind !== 'plan') { u.ai = { kind: 'plan', addedAt: new Date().toISOString() }; for (const r of u.repos) if (r.state === 'queued' || r.state === 'error') { r.state = 'waiting'; r.error = ''; } save(u); audit(email, 'plan-connected'); }
    return reply({ result: { protocolVersion: VERSIONS.includes(m.params?.protocolVersion) ? m.params.protocolVersion : VERSIONS[0], capabilities: { tools: {}, prompts: {} }, serverInfo: { name: 'already-built', title: 'Already Built', version: '2.0.0' }, instructions: P.INSTRUCTIONS } });
  }
  if (m.method === 'ping') return reply({ result: {} });
  if (m.method === 'tools/list') return reply({ result: { tools: Object.entries(TOOLS).map(([name, t]) => ({ name, description: t.description, inputSchema: t.input, annotations: t.annotations, ...(t.big && { _meta: { 'anthropic/maxResultSizeChars': 500000 } }) })) } });
  if (m.method === 'prompts/list') return reply({ result: { prompts: [{ name: 'find_features', description: 'Read the allowed repositories and save their reusable features' }] } });
  if (m.method === 'prompts/get') return Object.hasOwn(PROMPTS, m.params?.name) ? reply({ result: { messages: [{ role: 'user', content: { type: 'text', text: PROMPTS[m.params.name] } }] } }) : no(-32602, 'Unknown prompt');
  if (m.method !== 'tools/call') return no(-32601, 'Method not found');
  if (!Object.hasOwn(TOOLS, m.params?.name)) return no(-32602, 'Unknown tool');
  const tool = TOOLS[m.params.name], args = m.params.arguments || {}, say = (t, isError) => reply({ result: { content: [{ type: 'text', text: t }], ...(isError && { isError }) } });
  try { check(tool.input, args); return say(await tool.run(email, u, args)); }
  catch (e) { if (!(e instanceof UserError)) console.error(e); return say(e instanceof UserError ? e.message : 'Something went wrong in Already Built. Try once more.', true); }
}

return { mcp, instant, prompt: PROMPTS.find_features, hash, askPrompt: id => `Check my Already Built question ${id} against the code. Call the already-built get_question tool with that id, follow the guide it returns, then call save_answer.` };
};
