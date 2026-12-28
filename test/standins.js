// Imitates Potato, GitHub, Claude, OpenAI and Gemini, so the tests need no accounts, keys or internet.
const http = require('node:http'), crypto = require('node:crypto');
const REPOS = { 'coditas/ledger': ['README.md', 'src/approval.ts', 'src/auth.ts', '.env', 'src/hostile.ts', 'deploy.yml', '.npmrc'], 'coditas/portal': ['README.md', 'src/guard.ts'], 'asha/empty': [] };
const feature = (name, file) => ({ name, description: 'Does one job.', category: 'Auth', stack: ['TypeScript'], dependencies: ['jose'], files: [file, 'invented.ts'], effort: 'copy', effort_reason: 'No project imports.', caveats: '', tests: true });

module.exports = () => {
  const ctl = { email: 'asha@coditas.com', verified: true, credit: true, seen: [] }, challenges = {};
  const server = http.createServer((req, res) => {
    let raw = ''; req.on('data', d => { raw += d; }).on('end', () => {
      const url = new URL(req.url, 'http://x'), p = url.pathname, auth = req.headers.authorization || '';
      const json = (code, body, headers = {}) => { res.writeHead(code, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(body)); };
      // Potato
      if (p === '/auth') { const code = crypto.randomUUID(); challenges[code] = url.searchParams.get('code_challenge'); res.writeHead(302, { location: `${url.searchParams.get('redirect_uri')}?code=${code}&state=${url.searchParams.get('state')}` }); return res.end(); }
      if (p === '/auth/token') { const b = JSON.parse(raw), ok = crypto.createHash('sha256').update(b.code_verifier).digest('base64url') === challenges[b.code] && b.client_secret === 'test-secret'; return json(ok ? 200 : 400, { access_token: 'a', refresh_token: 'r' }); }
      if (p === '/auth/userinfo') return json(200, { email: ctl.email, email_verified: ctl.verified, sub: ctl.sub || 'id-' + ctl.email, name: 'Asha Rao' });
      if (p === '/auth/logout') return json(200, {});
      // AI services
      const kind = p === '/v1/messages' ? 'claude' : p === '/oa/v1/responses' ? 'openai' : p.endsWith(':streamGenerateContent') ? 'gemini' : '';
      if (/\/models\//.test(p) && !kind) return (auth + req.headers['x-api-key'] + req.headers['x-goog-api-key']).includes('good') ? json(200, {}) : json(401, { error: { message: 'bad key' } });
      if (kind) {
        const b = JSON.parse(raw); ctl.seen.push({ kind, body: raw });
        if (!ctl.credit) return json(400, { error: { message: 'Your credit balance is too low.' } });
        const system = b.system || b.instructions || b.systemInstruction.parts[0].text, user = b.input || b.messages?.[0].content || b.contents[0].parts[0].text;
        const ids = [...user.matchAll(/^([\w-]{8}) \| (\S+) \|/gm)].map(m => m[1]);
        const out = system.includes('cataloguing one') ? { features: [feature(user.includes('coditas/ledger') ? 'Refresh tokens' : 'Session guard', user.includes('coditas/ledger') ? 'src/auth.ts' : 'src/guard.ts')] }
          : system.includes('across several') ? { groups: [{ name: 'Sessions', summary: 'Both check a session.', card_ids: ids, best_id: ids[0], best_reason: 'Simple.' }] }
          : system.includes('You choose which') ? { ids: ids.slice(0, 1) } : null, text = out ? JSON.stringify(out) : 'Use the refresh token code.';
        res.writeHead(200, { 'content-type': 'text/event-stream' }); const ev = e => res.write(`data: ${JSON.stringify(e)}\n\n`);
        if (kind === 'claude') { ev({ type: 'message_start', message: { usage: { input_tokens: 10 } } }); ev({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }); ev({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } }); ev({ type: 'message_stop' }); }
        if (kind === 'openai') { ev({ type: 'response.output_text.delta', delta: text }); ev({ type: 'response.completed', response: { usage: { input_tokens: 10, output_tokens: 5 } } }); }
        if (kind === 'gemini') ev({ candidates: [{ content: { parts: [{ text }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 } });
        return res.end();
      }
      // GitHub
      if (!auth.includes('good')) return json(401, {});
      if (p === '/user') return json(200, { login: 'asha' });
      if (p === '/user/repos') return json(200, Object.keys(REPOS).map(n => ({ full_name: n, private: true, language: 'TypeScript', description: '', pushed_at: '2026-01-01', owner: { login: n.split('/')[0] } })));
      const m = p.match(/^\/repos\/([^/]+\/[^/]+)(.*)$/), files = m && REPOS[m[1]]; if (!files) return json(404, {});
      if (!m[2]) return json(200, { default_branch: 'main' });
      if (m[2].startsWith('/git/trees')) return files.length ? json(200, { tree: [...files, '../../user'].map(path => ({ type: 'blob', size: 10, path })) }) : json(409, {});
      if (m[2].startsWith('/commits')) return json(200, [{ commit: { author: { name: 'Ravi', date: '2026-05-01T00:00:00Z' } } }]);
      if (m[2].startsWith('/contents/deploy.yml')) { res.writeHead(200); return res.end('db:\n  password: hunter2secret\n  DB_PASSWORD=hunter2secret\n'); }
      if (m[2].startsWith('/contents')) { res.writeHead(200); return res.end(m[2].includes('hostile') ? 'a'.repeat(190000) + 'eyJ'.repeat(3000) + '-----BEGIN PRIVATE KEY-----'.repeat(500) : `const password = "hunter2hunter2";\nconst url = 'postgres://app:pa55word@db/x';\nexport function rotate() {}\nconst aws_secret_access_key = "hunter2hunter2";\nconst pay = 'sk_live_hunter2hunter2hunter2';\n`); }
      json(404, {});
    });
  });
  return new Promise(ok => server.listen(0, '127.0.0.1', () => ok({ ctl, url: `http://127.0.0.1:${server.address().port}`, close: () => { server.closeAllConnections(); server.close(); } })));
};
