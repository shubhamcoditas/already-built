const $ = id => document.getElementById(id), root = document.documentElement;
const EFFORT = { copy: 'Copy as is', changes: 'Needs changes', reference: 'Reference only' };
const VIEWS = ['features', 'rebuilt', 'ask', 'setup'];
let state = null, skipped = false, editing = {}, repoFilter = '', selected = null, fileAt = 0, pending = null, kind = localStorage.ai || 'plan', command = null, windows = /win/i.test(navigator.platform);
let timer, available = [], picked = new Set(), pickerOpen = false, drawn = '';
const files = new Map(); // code already opened, so going back to a feature is instant

// All repository and AI text becomes text nodes here, never HTML.
function h(tag, props, ...kids) {
  const [name, ...cls] = tag.split('.'), e = document.createElement(name); if (cls.length) e.className = cls.join(' ');
  for (const [k, v] of Object.entries(props || {})) if (v != null && v !== false) k.startsWith('on') ? e[k] = v : e.setAttribute(k, v === true ? '' : v);
  e.append(...kids.flat().filter(k => k != null && k !== false)); return e;
}
const plural = (n, one, many = one + 's') => `${(n || 0).toLocaleString('en-IN')} ${n === 1 ? one : many}`;
const repos = n => plural(n, 'repository', 'repositories');
const day = d => d ? new Date(d).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }) : 'Unknown';
const cardOf = id => state.cards.find(c => c.id === id);
const working = r => r.state === 'indexing' || r.state === 'queued';
const github = (c, f) => `https://github.com/${c.repo}/blob/${encodeURIComponent(c.branch)}/${f.split('/').map(encodeURIComponent).join('/')}`;
const outside = { target: '_blank', rel: 'noopener' };

function toast(text) {
  const t = h('div.toast', null, text); $('toasts').append(t); while ($('toasts').children.length > 3) $('toasts').firstChild.remove();
  setTimeout(() => { t.classList.add('bye'); setTimeout(() => t.remove(), 200); }, Math.max(2200, text.length * 60));
}
const copy = (text, what = 'Path') => navigator.clipboard.writeText(text).then(() => toast(what + ' copied'), () => toast('Your browser blocked copying'));
function sure(title, text, yes) {
  $('confirmTitle').textContent = title; $('confirmText').textContent = text; $('confirmYes').textContent = yes; $('confirm').returnValue = 'no'; $('confirm').showModal();
  return new Promise(ok => $('confirm').onclose = () => ok($('confirm').returnValue === 'yes'));
}
async function api(path, body) {
  let r;
  try { r = await fetch(path, body && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); } catch { throw new Error('Could not reach the server. Check that it is running.'); }
  const j = await r.json().catch(() => ({ error: 'The server took too long or sent an unexpected reply. Try again.' }));
  if (r.status === 401) { state = null; draw(); }
  if (!r.ok || j.error) throw new Error(j.error);
  return j;
}
const fail = (id, message) => { $(id).textContent = message || ''; $(id).hidden = !message; };
const attempt = fn => async e => { const b = e?.currentTarget; if (b) b.disabled = true; try { await fn(); } catch (err) { toast(err.message); } if (b) b.disabled = false; };

// ---------- the AI services a person can bring a key for ----------
const AIS = {
  plan: { name: 'Claude plan', tag: 'No extra cost', about: 'Uses your Claude Pro, Max or Team plan through Claude Code on your computer.' },
  claude: { tag: 'Pay as you go', about: 'Billed by Anthropic. A Claude Pro or Max plan does not cover this.', site: 'Claude Console', url: 'https://platform.claude.com/settings/keys', billing: 'https://platform.claude.com/settings/billing', start: 'sk-ant-api...',
    create: ['Sign in, select ', 'Create key', ' and copy it. New accounts also need to add credit under Billing.'] },
  openai: { tag: 'Pay as you go', about: 'Billed by OpenAI. A ChatGPT plan does not cover this.', site: 'OpenAI Platform', url: 'https://platform.openai.com/api-keys', billing: 'https://platform.openai.com/settings/organization/billing/overview', start: 'sk-...',
    create: ['Sign in, select ', 'Create new secret key', ' and copy it. New accounts also need to add credit under Billing.'] },
  gemini: { tag: 'Free tier', about: 'Free with limits, or pay as you go.', site: 'Google AI Studio', url: 'https://aistudio.google.com/apikey', billing: 'https://aistudio.google.com/api-keys', start: 'Paste your key',
    create: ['Sign in with Google, select ', 'Create API key', ' and copy it.'], warn: 'Do not use a free key for client or confidential code. Google can use what is sent on the free tier to improve its products. Paid keys are not used that way.' },
};
const nameOf = k => AIS[k].name || state.providers[k].name, aiName = () => nameOf(state.ai?.kind || kind), onPlan = () => state.ai?.kind === 'plan';
// Runs the person's own Claude Code, without its tools for this computer or the web, so text hidden in a repository cannot use them. The prompts have no quotes, $ or backticks, so this is safe in every shell.
const run = prompt => `claude "${prompt}" --allowedTools mcp__already-built --disallowedTools Bash,PowerShell,Edit,Write,NotebookEdit,Read,Glob,Grep,WebFetch,WebSearch`;
const cmd = text => h('div.cmd', null, h('code', null, text), h('button.second.small', { type: 'button', onclick: () => copy(text, 'Command') }, 'Copy'));
const toRead = () => state.repos.filter(r => r.state === 'waiting' || r.state === 'paused').length;
const readWithClaude = () => h('div.handover', null, h('p', null, `Paste this into a terminal to read ${repos(toRead())}:`), cmd(run(state.planPrompt)));

// ---------- routing ----------
const onboarding = () => !state.github.length || !state.repos.length || (!state.ai && !skipped);
function route() { const [v, id] = location.hash.replace(/^#\/?/, '').split('/'); return { view: VIEWS.includes(v) ? v : 'features', id }; }
const go = to => { location.hash = '/' + to; };
onhashchange = () => { if (state) { draw(true); } };

async function refresh() {
  clearTimeout(timer); const was = state?.ai; state = await api('/api/state');
  if (command && state.ai?.kind === 'plan' && was?.kind !== 'plan') { command = null; editing = {}; history.replaceState(null, '', '#/features'); toast('Claude Code connected'); }
  draw(); clearTimeout(timer);
  if (state.commonState || state.repos.some(working) || state.plan) later(); // Claude Code saves its work from outside the page
}
function later() { timer = setTimeout(() => document.hidden ? later() : refresh().catch(() => state && later()), 2000); }
function draw(force) {
  $('signin').hidden = !!state; $('shell').hidden = !state; $('logout').hidden = !state; $('who').textContent = state?.user.name || '';
  if (!state) { drawn = ''; return; }
  // Skip redrawing when nothing changed, so background updates never disturb reading or typing.
  const now = JSON.stringify([state, location.hash, skipped, editing, repoFilter, pending, kind, command, windows]); if (!force && now === drawn) return; drawn = now;
  const first = onboarding(), { view, id } = first ? { view: 'setup' } : route();
  $('shell').classList.toggle('solo', first);
  for (const v of VIEWS) $('v-' + v).hidden = v !== view;
  if (!first) drawSide(view);
  if (view === 'features') { selected = cardOf(id) ? id : selected && cardOf(selected) ? selected : null; $('v-features').classList.toggle('reading', !!id && !!cardOf(id)); drawFeatures(); }
  if (view === 'rebuilt') drawRebuilt();
  if (view === 'ask') drawAsk();
  if (view === 'setup') drawSetup(first);
}
function drawSide(view) {
  const link = (v, name, n) => h('a', { href: '#/' + v, 'aria-current': v === view && 'page' }, name, n != null && h('span.n', null, n));
  const trouble = state.repos.filter(r => r.state === 'error').length;
  $('side').replaceChildren(link('features', 'Features', state.cards.length), link('rebuilt', 'Built twice', state.common.length), link('ask', 'Ask', state.ai ? null : 'Locked'), link('setup', 'Setup', trouble ? plural(trouble, 'problem') : null),
    h('div.repos', null, h('h3', null, 'Repositories'), state.repos.map(r => h('button.plain', { 'aria-pressed': String(repoFilter === r.repo), title: `${r.repo}: ${status(r)}`, onclick: () => { repoFilter = repoFilter === r.repo ? '' : r.repo; selected = null; route().view === 'features' && !route().id ? draw(true) : go('features'); } },
      working(r) && r.state === 'indexing' ? h('i.spin') : h('i.dot.' + r.state), h('span.nm', null, r.repo.split('/')[1]), r.state === 'ready' && h('span.n', null, r.found)))));
}

// ---------- features ----------
const status = r => ({ waiting: state.ai ? 'Not read yet' : 'Waiting for your AI', paused: 'Stopped part-way', queued: 'In the queue', indexing: r.step || 'Starting', ready: `${plural(r.found, 'feature')}, read ${r.read} of ${plural(r.total, 'file')}`, error: shared() === r.error ? 'Not read yet' : r.error })[r.state];
// The same problem on several repositories is shown once, above the list.
const shared = () => { const bad = state.repos.filter(r => r.state === 'error'); return bad.length > 1 && bad.every(r => r.error === bad[0].error) ? bad[0].error : ''; };
function visible() {
  const q = $('search').value.trim().toLowerCase().split(/\s+/), cat = $('category').value, ef = $('effort').value;
  return state.cards.filter(c => { const text = [c.name, c.description, c.repo, c.category, ...c.stack, ...c.dependencies, ...c.files].join(' ').toLowerCase(); return q.every(w => text.includes(w)) && (!repoFilter || c.repo === repoFilter) && (!cat || c.category === cat) && (!ef || c.effort === ef); });
}
const rowBits = c => [h('b', null, c.name), h('span.effort.' + c.effort, null, EFFORT[c.effort]), h('code', { title: `${c.repo}/${c.files[0]}` }, `${c.repo.split('/')[1]}/${c.files[0]}`)];
function drawFeatures() {
  const cats = [...new Set(state.cards.map(c => c.category))].sort(), keep = $('category').value;
  $('v-features').classList.toggle('bare', !state.cards.length);
  $('category').replaceChildren(new Option('Any category', ''), ...cats.map(c => new Option(c, c))); $('category').value = cats.includes(keep) ? keep : '';
  const list = visible(); if (!list.some(c => c.id === selected)) selected = list[0]?.id || null;
  const busy = state.repos.filter(working).length;
  $('count').textContent = [state.cards.length && (list.length === state.cards.length ? plural(list.length, 'feature') : `${list.length} of ${plural(state.cards.length, 'feature')}`), repoFilter && 'in ' + repoFilter, busy && `reading ${repos(busy)}`].filter(Boolean).join(', ');
  const top = $('list').scrollTop;
  $('list').replaceChildren(...list.map(c => h('div.row' + (c.id === selected ? '.on' : ''), { role: 'option', id: 'o-' + c.id, 'aria-selected': String(c.id === selected), onclick: () => { selected = c.id; fileAt = 0; go('features/' + c.id); } }, rowBits(c))));
  if (!list.length && state.cards.length) $('list').append(h('div.note', null, 'Nothing matches these filters. ', h('button.second.small', { onclick: clearFilters }, 'Clear filters')));
  $('list').scrollTop = top; selected ? $('list').setAttribute('aria-activedescendant', 'o-' + selected) : $('list').removeAttribute('aria-activedescendant');
  drawDetail();
}
function clearFilters() { for (const i of ['search', 'category', 'effort']) $(i).value = ''; repoFilter = ''; draw(true); }
let detailFor = '';
function drawDetail() {
  const c = selected && cardOf(selected), d = $('detail');
  if (!c) { detailFor = ''; d.replaceChildren(emptyDetail()); return; }
  const key = JSON.stringify([c, fileAt]); if (key === detailFor) return; const fresh = !detailFor.includes(`"id":"${c.id}"`); detailFor = key;
  const fact = (k, v) => v && [h('dt', null, k), h('dd', null, v)], group = state.common.find(g => g.cardIds.includes(c.id));
  d.replaceChildren(h('button.ghost.back', { onclick: () => go('features') }, 'All features'), h('h1', null, c.name),
    h('div.sub', null, h('span.path', null, c.repo), h('span', null, c.category), h('span', null, `${c.builder ? c.builder + ', ' : ''}${day(c.lastCommit)}`)),
    h('p.desc', null, c.description),
    h('dl.facts', null, fact('Reuse', [h('span.effort.' + c.effort, null, EFFORT[c.effort]), '. ', c.effortReason]), fact('Watch out', c.caveats), fact('Built with', c.stack.join(', ')), fact('Packages', c.dependencies.length ? h('span.path', null, c.dependencies.join(', ')) : 'None'), fact('Tests', c.tests ? 'Yes' : 'None seen'),
      group && fact('Built twice', h('a', { href: '#/rebuilt' }, `Compare with ${plural(group.cardIds.length - 1, 'other version')}`))),
    viewer(c));
  if (fresh) d.scrollTop = 0;
}
function viewer(c) {
  const f = c.files[fileAt] || c.files[0], src = h('pre.src', { tabindex: 0, 'aria-label': f });
  showFile(c, f, src);
  return h('div.viewer', null,
    c.files.length > 1 && h('div.tabs', { role: 'tablist', 'aria-label': 'Files' }, c.files.map((x, i) => h('button.plain', { role: 'tab', 'aria-selected': String(x === f), title: x, onclick: () => { fileAt = i; drawDetail(); } }, x.split('/').pop()))),
    h('div.fbar', null, h('code', { title: f }, f), h('button.second.small', { onclick: () => copy(f) }, 'Copy path', h('kbd', null, 'c')), h('a.btn.second.small', { href: github(c, f), ...outside }, 'GitHub', h('kbd', null, 'o'))), src);
}
async function showFile(c, f, src) {
  const key = c.id + ' ' + f;
  if (!files.has(key)) {
    const wait = setTimeout(() => src.replaceChildren(h('div.note.busy', null, h('i.spin'), 'Opening file')), 150); // no flicker when it is quick
    try { files.set(key, await api(`/api/file?${new URLSearchParams({ id: c.id, path: f })}`)); }
    catch (e) { clearTimeout(wait); src.replaceChildren(h('div.note', null, e.message)); return; }
    clearTimeout(wait);
  }
  const { text, total } = files.get(key), lines = paint(text, f);
  src.replaceChildren(...lines.map((parts, i) => h('span.ln', { 'data-n': i + 1 }, parts.length ? parts : '\n')));
  if (total > lines.length) src.append(h('div.note', null, `Showing the first ${lines.length} of ${total} lines. Open it on GitHub for the rest.`));
}
// Small, language-neutral colouring: comments, strings, numbers and common keywords.
const WORDS = 'abstract as async await break case catch class const continue def default defer del do elif else enum except export extends False final finally fn for from func function go if impl implements import in interface is lambda let match mut new nil None not null override package pass private protected pub public raise return self static struct super switch this throw throws trait True true false try type typeof undefined use var void while with yield'.split(' ');
function paint(text, name) {
  const hash = /\.(py|rb|sh|ya?ml|toml|tf|pl|r)$|(^|\/)(Dockerfile|Makefile)/i.test(name), plain = /\.(md|txt|json)$/i.test(name);
  const re = new RegExp(`(${hash ? '#.*' : '\\/\\/.*|\\/\\*[\\s\\S]*?\\*\\/'})|("""[\\s\\S]*?"""|"(?:\\\\.|[^"\\\\\\n])*"|'(?:\\\\.|[^'\\\\\\n])*'|\`(?:\\\\.|[^\`\\\\])*\`)|\\b(\\d[\\w.]*)\\b|\\b(${WORDS.join('|')})\\b`, 'g');
  const lines = [[]], put = (t, cls) => t.split('\n').forEach((part, i) => { if (i) lines.push([]); if (part) lines.at(-1).push(cls ? h('span.' + cls, null, part) : part); });
  if (plain || text.length > 50000) { put(text); return lines; }
  let at = 0; for (const m of text.matchAll(re)) { put(text.slice(at, m.index)); put(m[0], m[1] ? 'tc' : m[2] ? 'ts' : m[3] ? 'tn' : 'tk'); at = m.index + m[0].length; }
  put(text.slice(at)); return lines;
}
function emptyDetail() {
  if (state.cards.length) return h('div.empty', null, h('p.dim', null, 'Select a feature to see its code.'));
  if (!state.ai) return h('div.empty', null, h('h1', null, 'Connect your AI to find features'), h('p', null, `${repos(state.repos.length)} connected and ready to read.`), h('button', { onclick: () => { go('setup'); } }, 'Connect AI'));
  if (onPlan() && toRead() && !state.repos.some(working)) return h('div', null, h('h1', null, 'Ready to find features'), readWithClaude(), h('div', null, state.repos.map(repoLine)));
  if (state.repos.some(working)) return h('div', null, h('h1', null, 'Reading your code'), h('p.dim', null, 'Features appear here as each repository finishes.'), h('div', null, state.repos.map(repoLine)));
  return h('div', null, h('h1', null, state.repos.some(r => r.state === 'error') ? 'Some repositories could not be read' : 'No features found'), h('p.dim', null, state.repos.some(r => r.state === 'error') ? 'Fix the problem below to find features.' : 'Nothing reusable turned up in these repositories.'), h('div', null, repoList()));
}
function repoLine(r) {
  return h('div.line', null, working(r) && r.state === 'indexing' ? h('i.spin') : h('i.dot.' + r.state), h('span.nm', null, h('span.path', null, r.repo), h('span.st' + (r.state === 'error' ? '.err' : ''), null, status(r))),
    state.ai && !working(r) && !(onPlan() && (r.state === 'waiting' || r.state === 'paused')) && h('button.second.small', { onclick: attempt(async () => { await api('/api/repos/read', { repo: r.repo }); await refresh(); }) }, r.state === 'ready' ? 'Read again' : 'Try again'));
}
function repoList() { // one message and one button when several failed
  const bad = state.repos.filter(r => r.state === 'error'), same = shared(), credit = bad.some(r => /credit/i.test(r.error)) && state.ai && AIS[state.ai.kind];
  return [state.ai && bad.length > 1 && h('div.msg.bad.problem', null, h('span', null, same || `${repos(bad.length)} could not be read.`), credit && h('a.btn.second.small', { href: credit.billing, ...outside }, 'Add credit'), h('button.second.small', { onclick: attempt(async () => { await api('/api/repos/read', { failed: true }); await refresh(); }) }, 'Try all again')),
    ...state.repos.map(repoLine)].filter(Boolean);
}
for (const i of ['search', 'category', 'effort']) $(i).oninput = () => drawFeatures();

// ---------- built twice ----------
function drawRebuilt() {
  const ready = state.repos.filter(r => r.state === 'ready').length;
  const note = state.commonState ? 'Comparing your repositories.' : state.commonError || (state.common.length ? 'Features that exist in two or more of your repositories, and the version to start from.' : ready < 2 ? 'This compares repositories, so it needs at least two that have been read.' : 'No feature appears in more than one of your repositories.');
  $('v-rebuilt').replaceChildren(h('div.setup-head', null, h('h1', null, 'Built twice'), h('p.dim', null, note), !state.common.length && ready < 2 && h('div', null, h('button.second', { onclick: () => { editing = { repos: true }; go('setup'); } }, 'Add repositories'))),
    ...state.common.map(g => { const list = g.cardIds.map(cardOf).filter(Boolean).sort((a, b) => (b.id === g.bestId) - (a.id === g.bestId));
      return h('section.group', null, h('h2', null, g.name), h('p', null, g.summary), h('div.scroll', null, h('table', null, h('thead', null, h('tr', null, ['Version', 'Repository', 'Reuse', 'Tests', 'Last change'].map(t => h('th', { scope: 'col' }, t)))),
        h('tbody', null, list.map(c => h('tr', null, h('td', null, h('a', { href: '#/features/' + c.id }, c.name), c.id === g.bestId && h('span.best', null, 'Start here'), c.id === g.bestId && h('div.dim', null, g.bestReason)), h('td.path', null, c.repo), h('td', null, h('span.effort.' + c.effort, null, EFFORT[c.effort])), h('td', null, c.tests ? 'Yes' : 'None seen'), h('td', null, day(c.lastCommit)))))))); }));
}

// ---------- ask ----------
const opened = new Set();
function drawAsk() {
  $('askForm').hidden = !state.ai; const t = $('thread'), turns = [...state.chat, ...(pending ? [pending] : [])];
  if (!state.ai) return t.replaceChildren(h('div.empty', null, h('h1', null, 'Connect your AI to ask'), h('p', null, 'Answers come from your own code.'), h('button', { onclick: () => { go('setup'); } }, 'Connect AI')));
  if (!turns.length) return t.replaceChildren(h('div.empty', null, h('h1', null, 'What are you about to build?'), h('p.dim', null, 'Describe it in your own words. The answer names the repository, the files and what you would need to change.'),
    h('div.asks', null, ['Have I built login with refresh tokens before?', 'Which file upload code is easiest to reuse?', 'What do my repositories have in common?'].map(q => h('button.second', { onclick: () => ask(q) }, q)))));
  t.replaceChildren(...turns.map(x => h('div.turn', null, h('p.q', null, x.question), x.error ? h('p.msg.bad', null, x.error) : x.answer ? [h('div.a', null, x.answer), x.prompt && !x.quick && h('p.dim.checked', null, 'Checked against the code by Claude')] : h('div.busy', null, h('i.spin'), 'Checking your code'),
    x.matches?.some(cardOf) && h('div.hits', null, x.matches.map(cardOf).filter(Boolean).map(c => h('a.row', { href: '#/features/' + c.id }, rowBits(c)))),
    x.quick && h('details.deeper', { open: !!opened.has(x.id), ontoggle: e => { e.currentTarget.open ? opened.add(x.id) : opened.delete(x.id); } }, h('summary', null, 'Have Claude check the code'), h('p.dim', null, 'Paste this into a terminal. The checked answer replaces this one.'), cmd(run(x.prompt))))),
    !pending && h('div', null, h('button.ghost.flush', { onclick: attempt(async () => { await api('/api/chat/clear', {}); await refresh(); }) }, 'Clear chat')));
  t.lastElementChild.scrollIntoView({ block: 'end' });
}
async function ask(q) {
  if (!q || pending?.busy) return;
  pending = { question: q, busy: true }; $('question').value = ''; size(); draw(true);
  try { await api('/api/chat', { question: q }); pending = null; await refresh(); }
  catch (e) { pending = { question: q, error: e.message }; $('question').value = q; size(); draw(true); }
}
const size = () => { const q = $('question'); q.style.height = 'auto'; q.style.height = q.scrollHeight + 2 + 'px'; };
$('question').oninput = size;
$('question').onkeydown = e => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); ask(e.target.value.trim()); } };
$('askForm').onsubmit = e => { e.preventDefault(); ask($('question').value.trim()); };

// ---------- setup: the same checklist serves first-time setup and later changes ----------
function drawSetup(first) {
  const has = { login: true, github: state.github.length > 0, repos: state.repos.length > 0, ai: !!state.ai }, next = ['github', 'repos', 'ai'].find(s => !has[s]);
  $('setupTitle').textContent = first ? `Hi ${state.user.name.split(' ')[0]}, let's connect your code` : 'Setup'; $('setupNote').textContent = first ? 'Three steps. You can change any of them later.' : 'What Already Built can read, and the AI it uses.';
  const left = state.repos.filter(r => r.state !== 'ready').length;
  const sums = { login: `${state.user.email}, verified by Potato`, github: has.github ? state.github.map(c => c.label).join(', ') : '', repos: has.repos ? `${state.repos.length} allowed` : '', ai: has.ai ? onPlan() ? 'Claude plan connected' : `${aiName()} key ending ${state.ai.last4}` : '' };
  for (const li of document.querySelectorAll('.steps > li')) {
    const s = li.dataset.step, now = s === next; li.className = now ? 'now' : has[s] ? 'done' : 'todo'; li.querySelector('.sum').textContent = sums[s];
    if (now) li.setAttribute('aria-current', 'step'); else li.removeAttribute('aria-current');
    const body = li.querySelector('.body'); if (body) body.hidden = first ? !(now || editing[s]) : !has[s] && !now;
  }
  $('githubForm').hidden = has.github && !editing.github; $('addToken').hidden = !has.github || !!editing.github;
  $('connections').replaceChildren(...state.github.map(c => h('div.line', null, h('span.nm', null, c.label, h('span.st' + (c.canWrite ? '.err' : ''), null, c.canWrite ? 'This token can also write. A read-only one is safer.' : `Added ${day(c.addedAt)}`)),
    h('button.second.small', { onclick: attempt(async () => { if (await sure(`Disconnect ${c.label}?`, 'Its repositories and features are removed from Already Built. Nothing changes on GitHub.', 'Disconnect')) { await api('/api/github/remove', { id: c.id }); await refresh(); } }) }, 'Disconnect'))));
  const picking = !has.repos || !!editing.repos; $('picker').hidden = !picking; $('cancelRepos').hidden = !has.repos; $('editRepos').hidden = picking; $('repoRows').hidden = picking;
  $('repoRows').replaceChildren(...repoList(), ...(onPlan() && toRead() ? [readWithClaude()] : []));
  const open = picking && has.github; if (open && !pickerOpen) loadRepos(); pickerOpen = open;
  const form = !has.ai || !!editing.ai, a = AIS[kind], used = state.usage.input + state.usage.output;
  $('aiForm').hidden = !form; $('skip').hidden = has.ai || !first; $('cancelKey').hidden = !has.ai;
  $('aiRow').replaceChildren(...(form ? [] : [h('div.line', null, h('span.nm', null, onPlan() ? 'Claude plan' : `${aiName()}, key ending ${state.ai.last4}`, h('span.st', null, onPlan() ? `Reads with Claude Code on your computer. Connected with a command from ${day(state.plan?.createdAt)}, valid for 90 days` : used ? `${state.usage.input.toLocaleString('en-IN')} tokens in, ${state.usage.output.toLocaleString('en-IN')} out so far` : 'Not used yet')),
    h('button.second.small', { onclick: () => { kind = state.ai.kind; command = null; editing.ai = true; draw(true); } }, 'Change'), h('button.second.small', { onclick: attempt(async () => { if (await sure(onPlan() ? 'Disconnect your Claude plan?' : 'Remove your AI key?', 'Ask locks and nothing new is read until you connect an AI. Your features stay.', onPlan() ? 'Disconnect' : 'Remove key')) { await api('/api/ai/remove', {}); command = null; skipped = true; await refresh(); } }) }, 'Remove'))]));
  if (!form) return;
  $('aiCards').replaceChildren(...Object.entries(AIS).map(([k, x]) => h('label.agent', null, Object.assign(h('input', { type: 'radio', name: 'ai', value: k, onchange: () => { kind = localStorage.ai = k; $('key').value = ''; fail('aiError'); draw(true); document.querySelector(`.agent input[value=${k}]`).focus(); } }), { checked: k === kind }), h('b', null, nameOf(k)), h('span.tagged', null, x.tag), h('span.dim', null, x.about))));
  $('keyPart').hidden = kind === 'plan'; $('planPart').hidden = kind !== 'plan'; $('key').disabled = kind === 'plan';
  if (kind === 'plan') return $('planPart').replaceChildren(...planSteps());
  const p = state.providers[kind];
  $('keySite').textContent = `Open ${a.site}`; $('keySite').href = a.url; $('keyCreate').replaceChildren(a.create[0], h('b', null, a.create[1]), a.create[2]);
  $('key').placeholder = a.start; $('aiWarn').textContent = a.warn || ''; $('aiWarn').hidden = !a.warn;
  $('saveKey').textContent = left ? 'Save and find features' : 'Save key'; $('aiNote').textContent = `${left ? `Saving starts reading ${repos(left)} with ${p.model}, on your key. ` : `Used with ${p.model}. `}Stored encrypted on this server, never shown again, and sent only to ${p.name}.`;
}
function planSteps() {
  const make = h('button', { type: 'button', onclick: attempt(async () => { command = await api('/api/plan', {}); await refresh(); }) }, 'Create my command');
  const quiet = windows ? '2>$null' : '2>/dev/null';
  const all = command && `claude mcp remove --scope user already-built ${quiet}; claude mcp add --transport http --scope user already-built ${command.url} --header "Authorization: Bearer ${command.token}"; ${run(state.planPrompt)}`;
  return [h('ol.guide', null,
    h('li', null, h('h3', null, 'Get Claude Code'), h('p.dim', null, 'Skip this if you already use it. Paste this into a terminal, then run ', h('code', null, 'claude'), ' once and sign in.'), cmd(windows ? 'irm https://claude.ai/install.ps1 | iex' : 'curl -fsSL https://claude.ai/install.sh | bash'),
      h('div', null, h('button.ghost.flush', { type: 'button', onclick: () => { windows = !windows; draw(true); } }, windows ? 'Show Mac and Linux commands' : 'Show Windows commands'))),
    h('li', null, h('h3', null, 'Paste one command'), command ? cmd(all) : h('div', null, make),
      h('p.dim', null, command ? 'It connects Claude Code to Already Built and starts reading. It holds a private key for your account here, so do not share it.' : `Claude then reads ${repos(state.repos.length)} and the features appear here. After that, questions are answered on the page straight away.`),
      command && h('div.busy', null, h('i.spin'), 'Waiting for Claude Code to connect')))];
}
function form(id, errorId, fn) {
  $(id).onsubmit = async e => { e.preventDefault(); const b = e.target.querySelector('button:not([type=button])'), text = b.textContent; if (b.disabled) return; fail(errorId); b.disabled = true; b.textContent = 'Checking'; try { b.textContent = await fn() || text; } catch (err) { fail(errorId, err.message); b.textContent = text; } b.disabled = false; };
}
function tokenLink() {
  const q = new URLSearchParams({ name: 'Already Built', description: 'Read-only access to find reusable features', expires_in: '90', contents: 'read' }), owner = $('owner').value.trim().replace(/^https:\/\/github\.com\//, '').replace(/\/.*$/, '');
  if (owner) q.set('target_name', owner); $('tokenLink').href = 'https://github.com/settings/personal-access-tokens/new?' + q;
}
$('owner').oninput = tokenLink; tokenLink();
form('githubForm', 'githubError', async () => { await api('/api/github', { token: $('token').value }); $('token').value = ''; editing = { repos: true }; pickerOpen = false; toast('GitHub connected'); await refresh(); });
$('token').onpaste = () => setTimeout(() => { if (/^\s*(github_pat_|ghp_)\w{20,}\s*$/.test($('token').value)) $('githubForm').requestSubmit(); }); // pasting a full token is enough
form('aiForm', 'aiError', async () => { if (kind === 'plan') return; const first = !state.ai; command = null; await api('/api/ai', { kind, key: $('key').value }); $('key').value = ''; editing = {}; toast(`${state.providers[kind].name} key saved`); if (first) history.replaceState(null, '', '#/features'); await refresh(); return $('saveKey').textContent; });
$('addToken').onclick = () => { editing.github = true; draw(true); $('owner').focus(); };
$('editRepos').onclick = () => { editing.repos = true; draw(true); };
$('cancelRepos').onclick = () => { editing = {}; draw(true); }; $('cancelKey').onclick = () => { editing = {}; $('key').value = ''; fail('aiError'); draw(true); };
$('erase').onclick = attempt(async () => { if (await sure('Delete everything saved here?', 'Your tokens, keys, features and questions are deleted from Already Built now, and you are signed out. This cannot be undone. Nothing changes on GitHub.', 'Delete my data')) { await api('/api/erase', {}); location.href = '/'; } });
$('skip').onclick = () => { skipped = true; editing = {}; history.replaceState(null, '', '#/features'); draw(true); };

async function loadRepos() {
  picked = new Set(state.repos.map(r => r.repo)); available = []; $('repoSearch').value = ''; fail('reposError'); countPicked(); $('pick').replaceChildren(h('div.note.busy', null, h('i.spin'), 'Loading repositories'));
  try {
    const out = await api('/api/github/repos'); available = out.repos; for (const r of state.repos) if (!available.some(a => a.repo === r.repo)) available.push({ repo: r.repo });
    fail('reposError', out.warnings.join(' ')); drawPick();
  } catch (e) { fail('reposError', e.message); $('pick').replaceChildren(h('div.note', null, h('button.second.small', { onclick: loadRepos }, 'Try again'))); }
}
const matching = () => { const q = $('repoSearch').value.trim().toLowerCase(); return available.filter(r => `${r.repo} ${r.description || ''} ${r.language || ''}`.toLowerCase().includes(q)); };
function drawPick() {
  const list = matching();
  $('pick').replaceChildren(...list.map(r => h('label', null, Object.assign(h('input', { type: 'checkbox', onchange: e => { e.target.checked ? picked.add(r.repo) : picked.delete(r.repo); countPicked(); } }), { checked: picked.has(r.repo) }),
    h('span', null, h('span.path', null, r.repo), h('span.dim', null, [r.private == null ? '' : r.private ? 'Private' : 'Public', r.language, r.description].filter(Boolean).join(', '))))));
  if (!list.length) $('pick').append(h('div.note', null, available.length ? 'No repository matches.' : 'This token cannot see any repositories.')); countPicked();
}
function countPicked() { const n = picked.size, over = n > state.maxRepos; $('saveRepos').textContent = over ? `${n} selected, limit is ${state.maxRepos}` : n ? `Allow ${repos(n)}` : 'Allow repositories'; $('saveRepos').disabled = !n || over; }
$('repoSearch').oninput = drawPick;
$('pickAll').onclick = () => { for (const r of matching()) if (picked.size < state.maxRepos) picked.add(r.repo); drawPick(); };
$('saveRepos').onclick = async () => { fail('reposError'); $('saveRepos').disabled = true; try { await api('/api/repos', { repos: [...picked] }); editing = {}; await refresh(); } catch (e) { fail('reposError', e.message); } if (state) countPicked(); };

// ---------- keyboard: used constantly, so everything here is instant ----------
document.onkeydown = e => {
  if (!state || onboarding() || $('confirm').open || e.metaKey || e.ctrlKey || e.altKey) return;
  const typing = e.target.closest('input,textarea,select'), { view } = route();
  if (e.target === $('search') && e.key === 'Escape') { $('search').value ? ($('search').value = '', drawFeatures()) : $('search').blur(); return; }
  if (e.target === $('search') && ['ArrowDown', 'Enter'].includes(e.key)) { e.preventDefault(); $('list').focus(); return; }
  if (typing) return;
  if (e.key === '/') { e.preventDefault(); if (view !== 'features') go('features'); setTimeout(() => $('search').focus()); return; }
  if (e.key === 'a') { e.preventDefault(); go('ask'); setTimeout(() => $('question').focus()); return; }
  if (view !== 'features') return;
  const list = visible(), i = list.findIndex(c => c.id === selected), step = { j: 1, k: -1, ...(e.target.closest('.detail') ? {} : { ArrowDown: 1, ArrowUp: -1 }) }[e.key];
  if (step && list.length) { e.preventDefault(); selected = list[Math.min(list.length - 1, Math.max(0, i + step))].id; fileAt = 0; history.replaceState(null, '', '#/features/' + selected); draw(true); $('o-' + selected).scrollIntoView({ block: 'nearest' }); return; }
  const c = cardOf(selected), f = c && (c.files[fileAt] || c.files[0]);
  if (f && e.key === 'c') copy(f);
  if (f && e.key === 'o') open(github(c, f), '_blank', 'noopener');
};
document.querySelector('.listpane').append(h('div.keys', null, ...[['j k', 'move'], ['o', 'open'], ['c', 'copy path'], ['a', 'ask']].map(([k, t]) => h('span', null, h('kbd', null, k), ' ' + t))));

const theme = () => { $('theme').textContent = root.dataset.theme === 'dark' ? 'Light' : 'Dark'; };
$('theme').onclick = () => { localStorage.theme = root.dataset.theme = root.dataset.theme === 'dark' ? 'light' : 'dark'; theme(); }; theme();
$('logout').onclick = async () => { await api('/api/logout', {}).catch(() => {}); location.href = '/'; };
const err = new URLSearchParams(location.search).get('error');
if (err) { fail('loginError', { domain: 'Use your @coditas.com account.', unverified: 'Potato has not verified this email address yet. Verify it, then sign in again.', config: 'Sign-in is not set up on this server yet. Add POTATO_CLIENT_ID and POTATO_CLIENT_SECRET to .env, then restart it.' }[err] || 'Sign-in failed. Please try again.'); history.replaceState(null, '', '/'); }
refresh().catch(() => draw());
