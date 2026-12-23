#!/usr/bin/env node
/* 夸夸瓶 API — 零依赖 Node 22 + node:sqlite
 * 对应设计方案 13.4 表结构 / 13.5 API 契约 / 13.10 时区处理
 * 启动: node --experimental-sqlite server.js    (systemd 见 kuakua.service)
 * 初始化: node --experimental-sqlite server.js --init
 */
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const CFG = {
  host: process.env.KUAKUA_HOST || '127.0.0.1',
  port: Number(process.env.KUAKUA_PORT || 3000),
  db: process.env.KUAKUA_DB || '/var/lib/kuakua/kuakua.sqlite',
  web: process.env.KUAKUA_WEB || '/opt/kuakua/web',
  tokenFile: process.env.KUAKUA_TOKEN_FILE || '/etc/kuakua/family_token',
  tokenValue: process.env.KUAKUA_TOKEN_VALUE || '',
  backupDir: process.env.KUAKUA_BACKUP_DIR || '/var/backups/kuakua',
  tzHours: 8,             // 固定 Asia/Shanghai，不依赖宿主时区
  gold: 30,
  family: 'main'
};
const MEMBERS = ['dad', 'baby', 'mom'];
const NAME = { dad: '爸爸', baby: '宝宝', mom: '妈妈' };

const SCHEMA = `
PRAGMA journal_mode=WAL;
PRAGMA busy_timeout=5000;
CREATE TABLE IF NOT EXISTS notes(
  id TEXT PRIMARY KEY, client_id TEXT NOT NULL UNIQUE, family_id TEXT NOT NULL DEFAULT 'main',
  seq INTEGER NOT NULL, from_id TEXT NOT NULL, to_id TEXT NOT NULL, content TEXT NOT NULL,
  tag TEXT NOT NULL DEFAULT '暖心', created_at INTEGER NOT NULL, created_local TEXT NOT NULL,
  day_key TEXT NOT NULL, device TEXT, visibility TEXT NOT NULL DEFAULT 'family',
  edited_at INTEGER, deleted_at INTEGER, schema_version INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_notes_to ON notes(family_id,to_id,created_at DESC);
CREATE INDEX IF NOT EXISTS idx_notes_from ON notes(family_id,from_id,created_at DESC);
CREATE INDEX IF NOT EXISTS idx_notes_day ON notes(family_id,day_key,created_at);
CREATE INDEX IF NOT EXISTS idx_notes_deleted ON notes(family_id,deleted_at);
CREATE TABLE IF NOT EXISTS counters(
  family_id TEXT NOT NULL, dim TEXT NOT NULL, key TEXT NOT NULL,
  value INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(family_id,dim,key)
);
CREATE TABLE IF NOT EXISTS audit_log(
  id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL,
  note_id TEXT, action TEXT NOT NULL, field TEXT, old_value TEXT, new_value TEXT
);
CREATE TABLE IF NOT EXISTS backups(
  id TEXT PRIMARY KEY, at INTEGER NOT NULL, note_count INTEGER NOT NULL,
  checksum TEXT NOT NULL, verified INTEGER NOT NULL DEFAULT 0
);
`;

function token() {
  if (CFG.tokenValue) return CFG.tokenValue;
  try { return fs.readFileSync(CFG.tokenFile, 'utf8').trim(); } catch (e) { return ''; }
}
function openDb() {
  fs.mkdirSync(path.dirname(CFG.db), { recursive: true });
  const db = new DatabaseSync(CFG.db);
  db.exec(SCHEMA);
  return db;
}
const db = openDb();
if (process.argv.includes('--init')) {
  console.log('initialized:', CFG.db);
  process.exit(0);
}

/* 时间：全部按 +08:00 显式计算，UTC getter 保证不受宿主时区影响 */
function pad(n) { return String(n).padStart(2, '0'); }
function localOf(ms) {
  const d = new Date(ms + CFG.tzHours * 3600 * 1000);
  const y = d.getUTCFullYear(), mo = pad(d.getUTCMonth() + 1), da = pad(d.getUTCDate());
  return {
    createdLocal: `${y}-${mo}-${da}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}+08:00`,
    dayKey: `${y}-${mo}-${da}`
  };
}
function nowMs() { return Date.now(); }
function bump(dim, key, delta) {
  db.prepare(`INSERT INTO counters(family_id,dim,key,value) VALUES(?,?,?,?)
    ON CONFLICT(family_id,dim,key) DO UPDATE SET value=value+excluded.value`)
    .run(CFG.family, dim, key, delta);
}
function recalc() {
  db.exec(`DELETE FROM counters`);
  const rows = db.prepare(`SELECT * FROM notes WHERE deleted_at IS NULL AND visibility!='private'`).all();
  const map = new Map();
  const add = (dim, key) => { const k = dim + '|' + key; map.set(k, (map.get(k) || 0) + 1); };
  rows.forEach(n => {
    add('to', n.to_id); add('from', n.from_id); add('pair', n.from_id + '>' + n.to_id);
    add('tag', n.tag); add('day', n.day_key); add('seq', 'total');
  });
  const ins = db.prepare(`INSERT INTO counters(family_id,dim,key,value) VALUES(?,?,?,?)`);
  for (const [k, v] of map) { const [dim, key] = k.split('|'); ins.run(CFG.family, dim, key, v); }
}
function audit(action, noteId, field, oldV, newV) {
  db.prepare(`INSERT INTO audit_log(at,note_id,action,field,old_value,new_value) VALUES(?,?,?,?,?,?)`)
    .run(nowMs(), noteId || null, action, field || null,
      oldV == null ? null : String(oldV), newV == null ? null : String(newV));
}
function noteView(r) {
  return {
    id: r.id, clientId: r.client_id, seq: r.seq, from: r.from_id, to: r.to_id,
    content: r.content, tag: r.tag, createdAt: r.created_at, createdLocal: r.created_local,
    dayKey: r.day_key, device: r.device, visibility: r.visibility,
    editedAt: r.edited_at, deletedAt: r.deleted_at, schemaVersion: r.schema_version
  };
}
function stats() {
  const live = `deleted_at IS NULL AND visibility!='private'`;
  const count = dim => Object.fromEntries(MEMBERS.map(m =>
    [m, (db.prepare(`SELECT value FROM counters WHERE dim=? AND key=?`).get(dim, m) || { value: 0 }).value]));
  const recv = count('to'), sent = count('from');
  const total = (db.prepare(`SELECT value FROM counters WHERE dim='seq' AND key='total'`).get() || { value: 0 }).value;
  const days = db.prepare(`SELECT DISTINCT day_key FROM notes WHERE ${live} ORDER BY day_key DESC`).all().map(r => r.day_key);
  const set = new Set(days);
  let d = new Date(nowMs() + CFG.tzHours * 3600 * 1000);
  const fmt = x => `${x.getUTCFullYear()}-${pad(x.getUTCMonth() + 1)}-${pad(x.getUTCDate())}`;
  if (!set.has(fmt(d))) d = new Date(d.getTime() - 86400000);
  let streak = 0;
  while (set.has(fmt(d))) { streak++; d = new Date(d.getTime() - 86400000); }
  const mon = localOf(nowMs()).dayKey.slice(0, 7);
  const monthly = db.prepare(`SELECT to_id,COUNT(*) c FROM notes WHERE ${live} AND substr(day_key,1,7)=? GROUP BY to_id`).all(mon);
  const top = Math.max(0, ...monthly.map(r => r.c));
  const winners = monthly.filter(r => r.c === top).map(r => NAME[r.to_id] || r.to_id);
  return {
    total, recv, sent, streak, month: mon,
    champion: top ? winners : [], championCount: top,
    bottles: Object.fromEntries(MEMBERS.map(m => [m, recv[m] >= CFG.gold ? 'golden' : 'normal'])),
    goldThreshold: CFG.gold,
    relation: Object.fromEntries(db.prepare(`SELECT key,value FROM counters WHERE dim='pair'`).all().map(r => [r.key, r.value]))
  };
}
function backupPayload() {
  const notes = db.prepare(`SELECT * FROM notes ORDER BY created_at`).all().map(noteView);
  const body = {
    format: 'family-praise-backup', schemaVersion: 1, familyId: CFG.family,
    exportedAt: localOf(nowMs()).createdLocal, appVersion: '1.5.0', timezone: 'Asia/Shanghai',
    noteCount: notes.length,
    includes: ['notes', 'members', 'milestones', 'settings'],
    members: MEMBERS.map((id, i) => ({ id, name: NAME[id], bottleTheme: id, order: i + 1 })),
    settings: { defaultVisibility: 'family', goldThreshold: CFG.gold, chimeEnabled: true },
    milestones: [], notes
  };
  body.checksum = crypto.createHash('sha256').update(JSON.stringify(notes)).digest('hex');
  return body;
}
function snapshot() {
  try {
    fs.mkdirSync(CFG.backupDir, { recursive: true });
    const f = path.join(CFG.backupDir, `before-restore-${Date.now()}.sqlite`);
    db.exec(`PRAGMA wal_checkpoint(TRUNCATE)`);
    fs.copyFileSync(CFG.db, f);
    return f;
  } catch (e) { return null; }
}

/* HTTP */
function json(res, code, obj) {
  const b = Buffer.from(JSON.stringify(obj));
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': b.length, 'Cache-Control': 'no-store' });
  res.end(b);
}
function body(req) {
  return new Promise((resolve, reject) => {
    let s = ''; req.on('data', c => { s += c; if (s.length > 2e6) req.destroy(); });
    req.on('end', () => { try { resolve(s ? JSON.parse(s) : {}); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}
function noteInsert(data, ms) {
  const t = localOf(ms);
  const existing = db.prepare(`SELECT * FROM notes WHERE client_id=?`).get(data.clientId);
  if (existing) return { note: noteView(existing), duplicate: true };
  const seq = (db.prepare(`SELECT value FROM counters WHERE dim='seq' AND key='total'`).get() || { value: 0 }).value + 1;
  const id = `n_${t.dayKey.replace(/-/g, '')}_${crypto.randomBytes(3).toString('hex')}`;
  const from = MEMBERS.includes(data.from) ? data.from : 'dad';
  const to = MEMBERS.includes(data.to) ? data.to : 'baby';
  const content = String(data.content || '').slice(0, 140);
  const tag = String(data.tag || '暖心').slice(0, 20);
  const device = String(data.device || 'web').slice(0, 30);
  db.exec('BEGIN');
  try {
    db.prepare(`INSERT INTO notes(id,client_id,family_id,seq,from_id,to_id,content,tag,created_at,created_local,day_key,device)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, data.clientId, CFG.family, seq, from, to, content, tag, ms, t.createdLocal, t.dayKey, device);
    bump('to', to, 1); bump('from', from, 1); bump('pair', from + '>' + to, 1);
    bump('tag', tag, 1); bump('day', t.dayKey, 1); bump('seq', 'total', 1);
    audit('create', id, null, null, null);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return { note: noteView(db.prepare(`SELECT * FROM notes WHERE id=?`).get(id)), duplicate: false };
}
const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, 'http://localhost');
    const p = u.pathname;
    if (!p.startsWith('/api/')) {                     // 静态首页
      const f = p === '/' ? 'index.html' : p.replace(/^\//, '');
      const full = path.join(CFG.web, f);
      if (!full.startsWith(path.resolve(CFG.web)) || !fs.existsSync(full) || !fs.statSync(full).isFile()) {
        res.writeHead(404); return res.end('404');
      }
      const ext = path.extname(full);
      const mime = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml' }[ext] || 'application/octet-stream';
      const buf = fs.readFileSync(full);
      res.writeHead(200, { 'Content-Type': mime, 'Content-Length': buf.length });
      return res.end(buf);
    }
    // 所有 /api 都要 token
    if (!token() || (req.headers['x-family-token'] || '') !== token()) return json(res, 401, { error: 'unauthorized' });
    const data = ['POST', 'PATCH'].includes(req.method) ? await body(req) : {};

    if (p === '/api/notes' && req.method === 'GET') {
      const since = Number(u.searchParams.get('since') || 0);
      const limit = Math.min(500, Number(u.searchParams.get('limit') || 500));
      const rows = db.prepare(`SELECT * FROM notes WHERE deleted_at IS NULL AND created_at>? ORDER BY created_at DESC LIMIT ?`).all(since, limit);
      return json(res, 200, { notes: rows.map(noteView), stats: stats() });
    }
    if (p === '/api/notes' && req.method === 'POST') {
      if (!data.clientId || !data.content || !data.content.trim()) return json(res, 400, { error: 'bad_request' });
      const out = noteInsert(data, nowMs());
      return json(res, 200, { note: out.note, duplicate: out.duplicate, seq: out.note.seq, stats: stats() });
    }
    const m = p.match(/^\/api\/notes\/(.+)$/);
    if (m && req.method === 'PATCH') {
      const old = db.prepare(`SELECT * FROM notes WHERE id=? AND deleted_at IS NULL`).get(m[1]);
      if (!old) return json(res, 404, { error: 'not_found' });
      const allow = { content: 'content', from: 'from_id', to: 'to_id', tag: 'tag' };
      db.exec('BEGIN');
      try {
        for (const [k, col] of Object.entries(allow)) {
          if (data[k] == null) continue;
          let v = String(data[k]).slice(0, k === 'content' ? 140 : 20);
          if ((k === 'from' || k === 'to') && !MEMBERS.includes(v)) continue;
          if (v === old[col]) continue;
          db.prepare(`UPDATE notes SET ${col}=?,edited_at=? WHERE id=?`).run(v, nowMs(), old.id);
          audit('edit', old.id, k, old[col], v);
        }
        // 修改时间：按 +08:00 解释输入，同步刷新 created_at / created_local / day_key
        if (data.createdLocal != null) {
          const mt = String(data.createdLocal).trim().match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?/);
          if (mt) {
            const ms = Date.UTC(+mt[1], +mt[2] - 1, +mt[3], +mt[4], +mt[5], +(mt[6] || 0)) - CFG.tzHours * 3600 * 1000;
            if (Number.isFinite(ms)) {
              const lt = localOf(ms);
              if (lt.createdLocal !== old.created_local) {
                db.prepare(`UPDATE notes SET created_at=?,created_local=?,day_key=?,edited_at=? WHERE id=?`)
                  .run(ms, lt.createdLocal, lt.dayKey, nowMs(), old.id);
                audit('edit', old.id, 'createdLocal', old.created_local, lt.createdLocal);
              }
            }
          }
        }
        recalc(); db.exec('COMMIT');
      } catch (e) { db.exec('ROLLBACK'); throw e; }
      return json(res, 200, { note: noteView(db.prepare(`SELECT * FROM notes WHERE id=?`).get(old.id)), stats: stats() });
    }
    if (m && req.method === 'DELETE') {
      const old = db.prepare(`SELECT * FROM notes WHERE id=? AND deleted_at IS NULL`).get(m[1]);
      if (!old) return json(res, 404, { error: 'not_found' });
      db.exec('BEGIN');
      try { db.prepare(`UPDATE notes SET deleted_at=? WHERE id=?`).run(nowMs(), old.id); audit('delete', old.id, null, null, null); recalc(); db.exec('COMMIT'); }
      catch (e) { db.exec('ROLLBACK'); throw e; }
      return json(res, 200, { ok: true, stats: stats() });
    }
    if (p === '/api/stats' && req.method === 'GET') return json(res, 200, stats());
    if (p === '/api/backup' && req.method === 'GET') {
      const b = backupPayload();
      db.prepare(`INSERT OR REPLACE INTO backups(id,at,note_count,checksum,verified) VALUES(?,?,?,?,1)`)
        .run(`b_${Date.now()}`, nowMs(), b.noteCount, b.checksum);
      return json(res, 200, b);
    }
    if (p === '/api/restore' && req.method === 'POST') {
      if (!data.notes || !Array.isArray(data.notes)) return json(res, 400, { error: 'bad_request' });
      const sums = crypto.createHash('sha256').update(JSON.stringify(data.notes)).digest('hex');
      const exists = new Set(db.prepare(`SELECT client_id FROM notes`).all().map(r => r.client_id));
      const incoming = data.notes.filter(n => n.clientId && !exists.has(n.clientId));
      const skipped = data.notes.length - incoming.length;
      if (u.searchParams.get('dry_run') === '1') {
        return json(res, 200, { dryRun: true, added: incoming.length, skipped, checksumMatch: sums === (data.checksum || sums) });
      }
      const snap = snapshot();
      db.exec('BEGIN');
      try {
        for (const n of incoming) {
          const ms = Number(n.createdAt || nowMs());
          const t = localOf(ms);
          const id = n.id || `n_${t.dayKey.replace(/-/g, '')}_${crypto.randomBytes(3).toString('hex')}`;
          db.prepare(`INSERT OR IGNORE INTO notes(id,client_id,family_id,seq,from_id,to_id,content,tag,created_at,created_local,day_key,device,visibility,edited_at,deleted_at)
            VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, n.clientId, CFG.family, Number(n.seq || 0), n.from, n.to,
              String(n.content || ''), n.tag || '暖心', ms, n.createdLocal || t.createdLocal, n.dayKey || t.dayKey,
              n.device || 'restore', n.visibility || 'family', n.editedAt || null, n.deletedAt || null);
        }
        recalc(); audit('restore', null, null, null, incoming.length); db.exec('COMMIT');
      } catch (e) { db.exec('ROLLBACK'); throw e; }
      return json(res, 200, { added: incoming.length, skipped, snapshot: snap, stats: stats() });
    }
    return json(res, 404, { error: 'not_found' });
  } catch (e) {
    console.error(e);
    return json(res, 500, { error: 'server_error', message: String(e.message || e) });
  }
});
server.listen(CFG.port, CFG.host, () =>
  console.log(`夸夸瓶 API listening on http://${CFG.host}:${CFG.port} (db: ${CFG.db})`));
