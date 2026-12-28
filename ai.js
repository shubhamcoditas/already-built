// The only file that talks to an AI. Each person's own key is used, with whichever service they chose.
const E = process.env;
class AiError extends Error { constructor(message, status = 502, account = false) { super(message); this.status = status; this.account = account; } } // account: every request would fail the same way
const wait = ms => new Promise(r => setTimeout(r, ms));
const CLAUDE = E.ANTHROPIC_URL || 'https://api.anthropic.com', OPENAI = E.OPENAI_URL || 'https://api.openai.com', GEMINI = E.GEMINI_URL || 'https://generativelanguage.googleapis.com';

// event(e, out) reads one streamed message into out: text, stop ('end', 'length', 'refusal' or 'schema'), input and output tokens.
const PROVIDERS = {
  claude: {
    name: 'Claude', model: E.CLAUDE_MODEL || 'claude-sonnet-5-6', looks: /^sk-ant-[\w-]{20,}$/, hint: 'It should start with sk-ant-api',
    headers: key => ({ 'x-api-key': key, 'anthropic-version': '2026-10-21' }),
    check: m => `${CLAUDE}/v1/models/${m}`,
    url: () => `${CLAUDE}/v1/messages`, extra: { 'anthropic-beta': 'server-side-fallback-2026-07-01' },
    body: (m, q) => ({ model: m, max_tokens: q.maxTokens, stream: true, system: q.system, fallbacks: 'default', output_config: { effort: q.effort, ...(q.schema && { format: { type: 'json_schema', schema: q.schema } }) }, messages: [{ role: 'user', content: q.user }] }),
    event(e, out) {
      if (e.type === 'message_start') { const n = e.message.usage || {}; out.input = (n.input_tokens || 0) + (n.cache_creation_input_tokens || 0) + (n.cache_read_input_tokens || 0); }
      else if (e.type === 'content_block_start' && e.content_block.type === 'text') out.text += e.content_block.text || '';
      else if (e.type === 'content_block_delta' && e.delta.type === 'text_delta') out.text += e.delta.text;
      else if (e.type === 'message_delta') { const r = e.delta.stop_reason; if (r) out.reason = { max_tokens: 'length', refusal: 'refusal', schema_enforcement_failed: 'schema' }[r] || 'end'; out.output = e.usage?.output_tokens || out.output; }
      else if (e.type === 'message_stop') out.stop = out.reason || 'end';
      else if (e.type === 'error') out.error = e.error?.message || 'unknown error';
    },
  },
  openai: {
    name: 'OpenAI', model: E.OPENAI_MODEL || 'gpt-6.2-sol', looks: /^sk-(?!ant-)[\w-]{20,}$/, hint: 'It should start with sk-',
    headers: key => ({ Authorization: `Bearer ${key}` }),
    check: m => `${OPENAI}/v1/models/${m}`,
    url: () => `${OPENAI}/v1/responses`,
    // store: false, because OpenAI otherwise keeps the request, which contains code, for at least 30 days.
    body: (m, q) => ({ model: m, store: false, stream: true, max_output_tokens: q.maxTokens, reasoning: { effort: q.effort }, instructions: q.system, input: q.user, ...(q.schema && { text: { format: { type: 'json_schema', name: 'result', strict: true, schema: q.schema } } }) }),
    event(e, out) {
      if (e.type === 'response.output_text.delta') out.text += e.delta;
      else if (e.type === 'response.refusal.delta') out.reason = 'refusal';
      else if (e.type === 'response.completed' || e.type === 'response.incomplete') {
        const why = e.response?.incomplete_details?.reason;
        out.input = e.response?.usage?.input_tokens || 0; out.output = e.response?.usage?.output_tokens || 0;
        out.stop = out.reason || (why === 'content_filter' ? 'refusal' : e.type === 'response.incomplete' ? 'length' : 'end');
      } else if (e.type === 'response.failed' || e.type === 'error') out.error = e.response?.error?.message || e.message || 'unknown error';
    },
  },
  gemini: {
    name: 'Gemini', model: E.GEMINI_MODEL || 'gemini-helium', looks: /^(?!sk-)[\w.-]{20,}$/, hint: 'Copy the whole key from Google AI Studio.',
    headers: key => ({ 'x-goog-api-key': key }),
    check: m => `${GEMINI}/v1beta/models/${m}`,
    url: m => `${GEMINI}/v1beta/models/${m}:streamGenerateContent?alt=sse`,
    body: (m, q) => ({ store: false, systemInstruction: { parts: [{ text: q.system }] }, contents: [{ role: 'user', parts: [{ text: q.user }] }], generationConfig: { maxOutputTokens: Math.min(q.maxTokens, 60000), ...(q.schema && { responseFormat: { text: { mimeType: 'APPLICATION_JSON', schema: q.schema } } }) } }),
    event(e, out) {
      const c = e.candidates?.[0], n = e.usageMetadata;
      if (e.error) out.error = e.error.message || 'unknown error';
      if (e.promptFeedback?.blockReason) out.stop = 'refusal';
      for (const p of c?.content?.parts || []) if (p.text && !p.thought) out.text += p.text;
      if (n) { out.input = n.promptTokenCount || 0; out.output = (n.candidatesTokenCount || 0) + (n.thoughtsTokenCount || 0); }
      if (c?.finishReason) out.stop = { STOP: 'end', MAX_TOKENS: 'length' }[c.finishReason] || 'refusal';
    },
  },
};

async function problem(p, r) {
  const e = (await r.json().catch(() => ({}))).error || {}, code = `${e.code || ''} ${e.type || ''} ${e.status || ''}`, message = String(e.message || 'unknown error').slice(0, 300);
  if (r.status === 401 || ([400, 403].includes(r.status) && /api key/i.test(message))) return new AiError(`${p.name} did not accept your API key. Replace it in Setup.`, 400, true);
  if (r.status === 402 || /credit_balance|insufficient_quota|(spend|usage)_limit/.test(code) || /credit balance/i.test(message)) return new AiError(`Your ${p.name} account has no API credit left, or has reached its spending limit. Add credit, then try again.`, 402, true);
  if (r.status === 429) return Object.assign(new AiError(p.name === 'Gemini' ? 'You have reached the usage limit of your Gemini key. Free keys have a daily limit, so try again tomorrow or use a paid key.' : `Your ${p.name} key has reached its rate limit. Try again in a few minutes.`, 429, true), { retry: true });
  if (r.status === 403 || r.status === 404) return new AiError(`Your ${p.name} key cannot use ${p.model}: ${message}`, 400, true);
  return Object.assign(new AiError(`${p.name} could not do this (${r.status}): ${message}`), { retry: r.status >= 500 });
}

async function once(p, key, q) {
  let r;
  for (let n = 0; ; n++) {
    r = await fetch(p.url(p.model), { method: 'POST', signal: AbortSignal.timeout(20 * 60000), headers: { ...p.headers(key), ...p.extra, 'content-type': 'application/json' }, body: JSON.stringify(p.body(p.model, q)) }).catch(() => null);
    if (r?.ok) break;
    const e = r ? await problem(p, r) : Object.assign(new AiError(`Could not reach ${p.name}. Try again in a moment.`), { retry: true });
    if (!e.retry || n >= 3) throw e;
    await wait(Math.min(Number(r?.headers.get('retry-after')) || 2 ** n * (r?.status === 429 ? 10 : 2), 60) * 1000);
  }
  // Streamed, so a long reply does not hit a connection timeout.
  const out = { text: '', stop: '', input: 0, output: 0 }, decoder = new TextDecoder(); let buffer = '';
  const line = l => { if (l.startsWith('data:') && l.slice(5).trim() !== '[DONE]') p.event(JSON.parse(l.slice(5)), out); };
  try { for await (const chunk of r.body) { buffer += decoder.decode(chunk, { stream: true }); const lines = buffer.split('\n'); buffer = lines.pop(); lines.forEach(line); } line(buffer); }
  catch { throw new AiError(`The connection to ${p.name} dropped part-way. Try again.`); }
  if (out.error) throw new AiError(`${p.name} stopped part-way: ${String(out.error).slice(0, 300)}`);
  if (!out.stop) throw new AiError(`The connection to ${p.name} dropped part-way. Try again.`);
  return out;
}

// Returns text, or an object when a schema is given. used(input, output) reports tokens.
async function ask(kind, key, q, used) {
  const p = PROVIDERS[kind];
  for (let n = 0; ; n++) {
    const out = await once(p, key, q); used(out.input, out.output);
    if (out.stop === 'refusal') throw new AiError(`${p.name} declined to answer this one.`);
    if (out.stop === 'length') throw new AiError(`${p.name} ran out of room before finishing. Try again.`);
    if (!q.schema) return out.text.trim();
    if (out.stop !== 'schema') try { const value = JSON.parse(out.text); if (fits(q.schema, value)) return value; } catch { /* ask once more */ }
    if (n) throw new AiError(`${p.name} did not return a usable result. Try again.`);
  }
}
// Not every service guarantees the shape it was asked for, so check it before anything is saved.
function fits(s, v) {
  if (s.type === 'object') return !!v && typeof v === 'object' && !Array.isArray(v) && s.required.every(k => fits(s.properties[k], v[k]));
  if (s.type === 'array') return Array.isArray(v) && v.every(x => fits(s.items, x));
  return typeof v === s.type && (!s.enum || s.enum.includes(v));
}

// A free check: it uses no credit.
async function checkKey(kind, key) {
  const p = PROVIDERS[kind];
  if (/^sk-ant-oat/.test(key)) throw new AiError('That is a Claude login token from "claude setup-token", not an API key. Anthropic does not allow other apps to use it. Create an API key in Claude Console instead.', 400);
  if (!p.looks.test(key)) { const other = Object.values(PROVIDERS).find(x => x !== p && x.name !== 'Gemini' && x.looks.test(key)); throw new AiError(other ? `That looks like a key for ${other.name}. Choose ${other.name} above, then paste it again.` : `That does not look like a ${p.name} API key. ${p.hint}`, 400); }
  const r = await fetch(p.check(p.model), { signal: AbortSignal.timeout(30000), headers: p.headers(key) }).catch(() => null);
  if (!r) throw new AiError(`Could not reach ${p.name}. Try again in a moment.`);
  if (r.ok) return;
  const e = await problem(p, r); if (r.status === 401 || /did not accept/.test(e.message)) e.message = `${p.name} did not accept this key. Check that it was copied in full and is still active.`; throw e;
}
module.exports = { PROVIDERS, AiError, ask, checkKey };
