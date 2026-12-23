// Muse Folder Bridge — live sync server between Sam's phone folder and Muse.
// Pure Node (no dependencies). Pairing code + bearer tokens (hashed at rest).
// State is kept in memory + data.json beside this file. On Render free tier
// the disk is ephemeral: after a restart/redeploy the phone re-syncs the
// mirror automatically; pairing may need to be done once again.
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 10000;
const DATA_FILE = path.join(__dirname, 'data.json');
const MAX_BODY = 24 * 1024 * 1024;          // per request
const MAX_FILE_BYTES = 5 * 1024 * 1024;     // per synced file
const MAX_MIRROR_BYTES = 250 * 1024 * 1024; // per pair
const CODE_TTL_MS = 15 * 60 * 1000;

let state = { pairs: {} }; // pairId -> pair
try {
  if (fs.existsSync(DATA_FILE)) state = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
} catch (e) { state = { pairs: {} }; }

let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try { fs.writeFileSync(DATA_FILE, JSON.stringify(state)); } catch (e) {}
  }, 300);
}

const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const token = () => crypto.randomBytes(24).toString('hex');
const id = () => crypto.randomBytes(8).toString('hex');
const now = () => new Date().toISOString();

function cleanPath(p) {
  if (typeof p !== 'string') return null;
  p = p.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!p || p.length > 512) return null;
  const parts = p.split('/');
  if (parts.some(x => x === '..' || x === '' || x === '.')) return null;
  return parts.join('/');
}

function findPairByToken(tok) {
  if (!tok) return null;
  const h = sha(tok);
  for (const pair of Object.values(state.pairs)) {
    if (pair.deviceTokenHash === h) return { pair, role: 'device' };
    if (pair.agentTokenHash && pair.agentTokenHash === h) return { pair, role: 'agent' };
  }
  return null;
}

function mirrorBytes(pair) {
  let n = 0;
  for (const f of Object.values(pair.files)) n += f.size || 0;
  return n;
}

function log(pair, who, action, detail) {
  pair.log.unshift({ at: now(), who, action, detail: String(detail || '').slice(0, 300) });
  if (pair.log.length > 200) pair.log.length = 200;
}

function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > MAX_BODY) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch (e) { reject(new Error('bad json')); }
    });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const route = req.method + ' ' + url.pathname;
  try {
    if (route === 'GET /healthz' || route === 'GET /') {
      return send(res, 200, { ok: true, service: 'muse-folder-bridge', pairs: Object.keys(state.pairs).length });
    }

    // --- Pairing ---
    if (route === 'POST /pair/start') {
      const body = await readBody(req);
      // One active pair per device name: drop older unclaimed pairs.
      const pairId = id();
      const code = String(crypto.randomInt(100000, 1000000));
      const deviceToken = token();
      state.pairs[pairId] = {
        pairId, code, codeExpires: Date.now() + CODE_TTL_MS,
        deviceTokenHash: sha(deviceToken), agentTokenHash: null,
        folderName: String(body.folderName || 'Folder').slice(0, 120),
        files: {}, changes: [], log: [], lastSync: null, createdAt: now(),
      };
      log(state.pairs[pairId], 'device', 'pair-start', 'Pairing code created');
      save();
      return send(res, 200, { pairId, code, deviceToken, expiresInMinutes: 15 });
    }
    if (route === 'POST /pair/claim') {
      const body = await readBody(req);
      const code = String(body.code || '').trim();
      for (const pair of Object.values(state.pairs)) {
        if (pair.code && pair.code === code && pair.codeExpires > Date.now()) {
          const agentToken = token();
          pair.agentTokenHash = sha(agentToken);
          pair.code = null;
          log(pair, 'agent', 'pair-claim', 'Muse paired with this folder');
          save();
          return send(res, 200, { pairId: pair.pairId, agentToken, folderName: pair.folderName });
        }
      }
      return send(res, 404, { error: 'code not found or expired' });
    }

    // --- Everything below needs a bearer token ---
    const auth = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const found = findPairByToken(auth);
    if (!found) return send(res, 401, { error: 'unauthorized' });
    const { pair, role } = found;
    const need = r => { if (role !== r) { send(res, 403, { error: 'wrong role: need ' + r }); return false; } return true; };

    if (route === 'GET /status') {
      return send(res, 200, {
        pairId: pair.pairId, role, folderName: pair.folderName,
        paired: !!pair.agentTokenHash, lastSync: pair.lastSync,
        fileCount: Object.keys(pair.files).length, mirrorBytes: mirrorBytes(pair),
        pendingChanges: pair.changes.filter(c => c.status === 'pending').length,
      });
    }

    // Device pushes index + changed file contents (batched).
    if (route === 'POST /sync/push') {
      if (!need('device')) return;
      const body = await readBody(req);
      if (body.folderName) pair.folderName = String(body.folderName).slice(0, 120);
      let accepted = 0, skipped = [];
      for (const f of body.files || []) {
        const p = cleanPath(f.path);
        if (!p) { skipped.push(String(f.path)); continue; }
        const size = Number(f.size) || 0;
        if (size > MAX_FILE_BYTES) { skipped.push(p); continue; }
        if (mirrorBytes(pair) + size > MAX_MIRROR_BYTES && !pair.files[p]) { skipped.push(p); continue; }
        pair.files[p] = {
          path: p, size, modified: Number(f.modified) || 0,
          hash: String(f.hash || ''), dir: !!f.dir,
          contentB64: f.dir ? null : (typeof f.contentB64 === 'string' ? f.contentB64 : null),
          updatedAt: now(),
        };
        accepted++;
      }
      for (const d of body.deleted || []) {
        const p = cleanPath(d);
        if (p && pair.files[p]) delete pair.files[p];
      }
      pair.lastSync = now();
      log(pair, 'device', 'sync-push', accepted + ' files pushed' + (skipped.length ? ', skipped ' + skipped.length : ''));
      save();
      return send(res, 200, { ok: true, accepted, skipped, lastSync: pair.lastSync });
    }

    if (route === 'GET /sync/index') {
      const files = Object.values(pair.files).map(f => ({
        path: f.path, size: f.size, modified: f.modified, hash: f.hash, dir: f.dir,
        hasContent: !!f.contentB64,
      })).sort((a, b) => a.path.localeCompare(b.path));
      return send(res, 200, { folderName: pair.folderName, lastSync: pair.lastSync, files });
    }

    if (route === 'GET /sync/file') {
      const p = cleanPath(url.searchParams.get('path') || '');
      const f = p && pair.files[p];
      if (!f) return send(res, 404, { error: 'file not in mirror (not synced or too big)' });
      return send(res, 200, { path: f.path, size: f.size, modified: f.modified, hash: f.hash, contentB64: f.contentB64 });
    }

    // Agent queues a change; device applies it under Sam's permission rules.
    if (route === 'POST /changes') {
      if (!need('agent')) return;
      const body = await readBody(req);
      const action = String(body.action || '');
      if (!['write', 'create', 'delete', 'mkdir', 'rename'].includes(action)) {
        return send(res, 400, { error: 'action must be write|create|delete|mkdir|rename' });
      }
      const p = cleanPath(body.path);
      if (!p) return send(res, 400, { error: 'bad path' });
      const change = {
        id: id(), action, path: p,
        newPath: body.newPath ? cleanPath(body.newPath) : null,
        contentB64: typeof body.contentB64 === 'string' ? body.contentB64 : null,
        note: String(body.note || '').slice(0, 300),
        status: 'pending', createdAt: now(), decidedAt: null, result: null,
      };
      if ((action === 'write' || action === 'create') && change.contentB64 == null) {
        return send(res, 400, { error: 'contentB64 required for write/create' });
      }
      if (change.contentB64 && change.contentB64.length > MAX_FILE_BYTES * 1.4) {
        return send(res, 413, { error: 'content too large (5 MB cap)' });
      }
      pair.changes.push(change);
      log(pair, 'agent', 'change-request', action + ' ' + p);
      save();
      return send(res, 200, { ok: true, id: change.id, status: 'pending' });
    }

    if (route === 'GET /changes') {
      const list = pair.changes.slice(-100).map(c => ({
        id: c.id, action: c.action, path: c.path, newPath: c.newPath,
        status: c.status, createdAt: c.createdAt, decidedAt: c.decidedAt, result: c.result,
      }));
      return send(res, 200, { changes: list });
    }

    if (route === 'GET /sync/pull') {
      if (!need('device')) return;
      const pending = pair.changes.filter(c => c.status === 'pending');
      return send(res, 200, { changes: pending });
    }

    if (route === 'POST /sync/ack') {
      if (!need('device')) return;
      const body = await readBody(req);
      const c = pair.changes.find(x => x.id === body.id);
      if (!c) return send(res, 404, { error: 'change not found' });
      c.status = ['applied', 'denied', 'failed'].includes(body.status) ? body.status : 'failed';
      c.result = String(body.note || '').slice(0, 300);
      c.decidedAt = now();
      log(pair, 'device', 'change-' + c.status, c.action + ' ' + c.path);
      save();
      return send(res, 200, { ok: true });
    }

    if (route === 'POST /log') {
      const body = await readBody(req);
      log(pair, role, String(body.action || 'note').slice(0, 60), body.detail);
      save();
      return send(res, 200, { ok: true });
    }
    if (route === 'GET /log') {
      return send(res, 200, { log: pair.log.slice(0, 100) });
    }

    return send(res, 404, { error: 'not found: ' + route });
  } catch (e) {
    return send(res, 500, { error: String(e && e.message || e) });
  }
});

server.listen(PORT, () => console.log('muse-folder-bridge listening on ' + PORT));
