// Saves each person in their own file under data/users/, so one change never rewrites everyone's data.
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');

module.exports = (dir, encryptionKey) => {
  fs.mkdirSync(path.join(dir, 'users'), { recursive: true, mode: 0o700 }); fs.chmodSync(dir, 0o700);
  const file = n => path.join(dir, n), fileOf = email => file(`users/${crypto.createHash('sha256').update(email).digest('hex').slice(0, 40)}.json`);
  const write = (to, text) => { // written beside the old file, flushed, then swapped in, so a crash never leaves half a file
    const tmp = to + '.tmp', fd = fs.openSync(tmp, 'w', 0o600);
    try { fs.writeFileSync(fd, text); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, to);
  };

  const users = Object.create(null), emails = new WeakMap(), changed = new Set(); let timer = null;
  const add = (email, u) => { users[email] = u; emails.set(u, email); return u; };
  for (const n of fs.readdirSync(file('users'))) if (n.endsWith('.json')) { const { email, ...u } = JSON.parse(fs.readFileSync(file('users/' + n), 'utf8')); add(email, u); }

  const flush = () => {
    clearTimeout(timer); timer = null;
    for (const u of changed) { try { write(fileOf(emails.get(u)), JSON.stringify({ email: emails.get(u), ...u })); changed.delete(u); } catch (e) { console.error('Could not save data:', e.code || e.message); } }
    if (changed.size) timer = setTimeout(flush, 5000).unref();
  };
  const save = u => { if (!emails.has(u)) return; changed.add(u); timer ||= setTimeout(flush, 150); };

  const remove = email => { const u = users[email]; delete users[email]; changed.delete(u); emails.delete(u); fs.rmSync(fileOf(email), { force: true }); };

  // Earlier versions kept everyone in one file. Move it across once.
  if (fs.existsSync(file('users.json'))) {
    for (const [email, u] of Object.entries(JSON.parse(fs.readFileSync(file('users.json'), 'utf8')))) if (!users[email]) { add(email, u); changed.add(u); }
    flush(); if (!changed.size) fs.unlinkSync(file('users.json'));
  }

  // Who did what, never what the tokens were. Kept to two files of 5 MB.
  const audit = (user, action, detail) => {
    const line = JSON.stringify({ at: new Date().toISOString(), user, action, detail }) + '\n';
    try { if (fs.existsSync(file('audit.log')) && fs.statSync(file('audit.log')).size > 5e6) fs.renameSync(file('audit.log'), file('audit.1.log')); fs.appendFileSync(file('audit.log'), line, { mode: 0o600 }); }
    catch (e) { console.error('Could not write the audit log:', e.code || e.message); }
  };

  // Tokens and keys are encrypted before they reach the disk, and are never sent back to the browser.
  const secret = (() => {
    if (encryptionKey) return crypto.createHash('sha256').update(encryptionKey).digest();
    if (!fs.existsSync(file('secret.key'))) fs.writeFileSync(file('secret.key'), crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
    return Buffer.from(fs.readFileSync(file('secret.key'), 'utf8').trim(), 'hex');
  })();
  const seal = text => { const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', secret, iv, { authTagLength: 16 }); return Buffer.concat([iv, c.update(text, 'utf8'), c.final(), c.getAuthTag()]).toString('base64'); };
  const unseal = sealed => { const b = Buffer.from(sealed, 'base64'), d = crypto.createDecipheriv('aes-256-gcm', secret, b.subarray(0, 12), { authTagLength: 16 }); d.setAuthTag(b.subarray(-16)); return d.update(b.subarray(12, -16), undefined, 'utf8') + d.final('utf8'); };

  return { users, add, save, remove, flush, audit, seal, unseal };
};
