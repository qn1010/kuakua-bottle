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

const VERSION = '1.7.0';
const CFG = {
  host: process.env.KUAKUA_HOST || '127.0.0.1',
  port: Number(process.env.KUAKUA_PORT || 3000),
  db: process.env.KUAKUA_DB || '/var/lib/kuakua/kuakua.sqlite',
  web: process.env.KUAKUA_WEB || '/opt/kuakua/web',
  tokenFile: process.env.KUAKUA_TOKEN_FILE || '/etc/kuakua/family_token',
  tokenValue: process.env.KUAKUA_TOKEN_VALUE || '',
  backupDir: process.env.KUAKUA_BACKUP_DIR || '/var/backups/kuakua',
  tzHours: 8,             // 固定 Asia/Shanghai，不依赖宿主时区
  gold: 50,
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

class HttpError extends Error {
  constructor(status, code) { super(code); this.status = status; }
}

function token() {
  if (CFG.tokenValue) return CFG.tokenValue;
  try { return fs.readFileSync(CFG.tokenFile, 'utf8').trim(); } catch (e) { return ''; }
}
function tokenOk(given) {
  const expected = token();
  if (!expected) return false;
  const a = Buffer.from(String(given || ''));
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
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
function dayKeyOffset(dayKey, deltaDays) {
  const [y, m, d] = dayKey.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d) + deltaDays * 86400000);
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
}
/* 解析编辑后的时间输入：无时区后缀按 +08:00 解释，支持 Z / ±HH:MM */
function parseCreatedLocal(s) {
  const str = String(s == null ? '' : s).trim();
  const m = str.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(Z|[+-]\d{2}:\d{2})?$/);
  if (!m) return null;
  const y = +m[1], mo = +m[2], da = +m[3], h = +m[4], mi = +m[5], se = +(m[6] || 0);
  if (y < 1970 || y > 2100 || mo < 1 || mo > 12 || da < 1 || da > 31 || h > 23 || mi > 59 || se > 59) return null;
  const base = Date.UTC(y, mo - 1, da, h, mi, se);
  const chk = new Date(base);
  if (chk.getUTCFullYear() !== y || chk.getUTCMonth() !== mo - 1 || chk.getUTCDate() !== da) return null;
  let offMin = CFG.tzHours * 60;
  const tz = m[7];
  if (tz) {
    if (tz === 'Z') offMin = 0;
    else {
      const sign = tz[0] === '-' ? -1 : 1;
      const oh = +tz.slice(1, 3), om = +tz.slice(4, 6);
      if (oh > 14 || om > 59) return null;
      offMin = sign * (oh * 60 + om);
    }
  }
  return base - offMin * 60000;
}
function nowMs() { return Date.now(); }
function bump(dim, key, delta) {
  db.prepare(`INSERT INTO counters(family_id,dim,key,value) VALUES(?,?,?,?)
    ON CONFLICT(family_id,dim,key) DO UPDATE SET value=value+excluded.value`)
    .run(CFG.family, dim, key, delta);
}
function recalc() {
  db.prepare(`DELETE FROM counters WHERE family_id=?`).run(CFG.family);
  const rows = db.prepare(`SELECT * FROM notes WHERE family_id=? AND deleted_at IS NULL AND visibility!='private'`).all(CFG.family);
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
function validMonth(m) { return /^\d{4}-(0[1-9]|1[0-2])$/.test(String(m || '')); }
function currentMonth() { return localOf(nowMs()).dayKey.slice(0, 7); }
function liveRows() {
  return db.prepare(`SELECT from_id,to_id,tag,day_key,created_at FROM notes
    WHERE family_id=? AND deleted_at IS NULL AND visibility!='private' ORDER BY created_at`).all(CFG.family);
}
/* 统计直接从纸条表计算，避免 counters 漂移；按月统计，连续天数按全量记录 */
function statsForMonth(month, rows) {
  const today = localOf(nowMs()).dayKey;
  const curMonth = today.slice(0, 7);
  month = validMonth(month) ? month : curMonth;
  rows = rows || liveRows();
  const mrows = rows.filter(r => r.day_key.slice(0, 7) === month);
  const recv = Object.fromEntries(MEMBERS.map(m => [m, 0]));
  const sent = Object.fromEntries(MEMBERS.map(m => [m, 0]));
  const relation = {};
  for (const r of mrows) {
    if (Object.prototype.hasOwnProperty.call(recv, r.to_id)) recv[r.to_id]++;
    if (Object.prototype.hasOwnProperty.call(sent, r.from_id)) sent[r.from_id]++;
    const pk = r.from_id + '>' + r.to_id;
    relation[pk] = (relation[pk] || 0) + 1;
  }
  const total = mrows.length;
  const days = new Set(rows.map(r => r.day_key));
  let d = days.has(today) ? today : dayKeyOffset(today, -1);
  let streak = 0;
  while (days.has(d)) { streak++; d = dayKeyOffset(d, -1); }
  const top = total ? Math.max(...MEMBERS.map(m => recv[m])) : 0;
  const championIds = top ? MEMBERS.filter(m => recv[m] === top) : [];
  const [y, mo] = month.split('-').map(Number);
  const daysInMonth = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  const isCurrentMonth = month === curMonth;
  return {
    month, isCurrentMonth,
    isLastDay: isCurrentMonth && Number(today.slice(8, 10)) === daysInMonth,
    daysInMonth,
    total, recv, sent, streak,
    champion: championIds.map(m => NAME[m] || m), championIds, championCount: top,
    bottles: Object.fromEntries(MEMBERS.map(m => [m, recv[m] >= CFG.gold ? 'golden' : 'normal'])),
    goldThreshold: CFG.gold,
    relation
  };
}
function stats() { return statsForMonth(currentMonth()); }
function monthSummaries(rows) {
  rows = rows || liveRows();
  const keys = new Set(rows.map(r => r.day_key.slice(0, 7)));
  keys.add(currentMonth());
  return Array.from(keys).filter(validMonth).sort().reverse().map(m => {
    const s = statsForMonth(m, rows);
    return {
      month: m, total: s.total, recv: s.recv, sent: s.sent,
      champion: s.champion, championIds: s.championIds, championCount: s.championCount,
      bottles: s.bottles, isCurrentMonth: s.isCurrentMonth, isLastDay: s.isLastDay, daysInMonth: s.daysInMonth
    };
  });
}
function backupPayload() {
  const notes = db.prepare(`SELECT * FROM notes WHERE family_id=? ORDER BY created_at`).all(CFG.family).map(noteView);
  const body = {
    format: 'family-praise-backup', schemaVersion: 1, familyId: CFG.family,
    exportedAt: localOf(nowMs()).createdLocal, appVersion: VERSION, timezone: 'Asia/Shanghai',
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
    let s = '', size = 0, done = false;
    const limit = 2 * 1024 * 1024;
    req.on('data', c => {
      if (done) return;
      size += c.length;
      if (size > limit) {
        done = true;
        reject(new HttpError(413, 'payload_too_large'));
        req.resume();
        return;
      }
      s += c;
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      try {
        const o = s ? JSON.parse(s) : {};
        if (!o || typeof o !== 'object' || Array.isArray(o)) throw new Error('not_object');
        resolve(o);
      } catch (e) { reject(new HttpError(400, 'bad_json')); }
    });
    req.on('error', () => { if (!done) { done = true; reject(new HttpError(400, 'bad_request')); } });
    req.on('aborted', () => { if (!done) { done = true; reject(new HttpError(400, 'aborted')); } });
  });
}
function noteInsert(data, ms) {
  const t = localOf(ms);
  const clientId = String(data.clientId).trim();
  const existing = db.prepare(`SELECT * FROM notes WHERE client_id=?`).get(clientId);
  if (existing) return { note: noteView(existing), duplicate: true };
  // seq 取全表最大（含已删除）保证单调不重用
  const seq = (db.prepare(`SELECT COALESCE(MAX(seq),0) AS m FROM notes WHERE family_id=?`).get(CFG.family).m || 0) + 1;
  const id = `n_${t.dayKey.replace(/-/g, '')}_${crypto.randomBytes(4).toString('hex')}`;
  const from = data.from, to = data.to;
  const content = String(data.content).trim().slice(0, 140);
  const tag = (String(data.tag == null ? '' : data.tag).trim() || '暖心').slice(0, 20);
  const device = (String(data.device == null ? '' : data.device).trim() || 'web').slice(0, 30);
  db.exec('BEGIN');
  try {
    db.prepare(`INSERT INTO notes(id,client_id,family_id,seq,from_id,to_id,content,tag,created_at,created_local,day_key,device)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, clientId, CFG.family, seq, from, to, content, tag, ms, t.createdLocal, t.dayKey, device);
    bump('to', to, 1); bump('from', from, 1); bump('pair', from + '>' + to, 1);
    bump('tag', tag, 1); bump('day', t.dayKey, 1); bump('seq', 'total', 1);
    audit('create', id, null, null, null);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return { note: noteView(db.prepare(`SELECT * FROM notes WHERE id=?`).get(id)), duplicate: false };
}
function validNoteInput(d) {
  return typeof d.clientId === 'string' && d.clientId.trim() && d.clientId.length <= 200 &&
    typeof d.content === 'string' && d.content.trim() && MEMBERS.includes(d.from) && MEMBERS.includes(d.to) &&
    (d.tag == null || typeof d.tag === 'string') && (d.device == null || typeof d.device === 'string');
}
function normalizedIncoming(raw, existingClientIds, nextSeq) {
  const seen = new Set(existingClientIds);
  const incoming = [];
  let skipped = 0;
  for (const n of raw) {
    if (!n || typeof n !== 'object') { skipped++; continue; }
    const clientId = typeof n.clientId === 'string' ? n.clientId.trim() : '';
    if (!clientId || clientId.length > 200 || seen.has(clientId)) { skipped++; continue; }
    if (!MEMBERS.includes(n.from) || !MEMBERS.includes(n.to)) { skipped++; continue; }
    if (typeof n.content !== 'string' || !n.content.trim()) { skipped++; continue; }
    seen.add(clientId);
    const rawMs = Number(n.createdAt);
    const ms = Number.isFinite(rawMs) && rawMs > 0 ? Math.floor(rawMs) : nowMs();
    const t = localOf(ms);
    const id = typeof n.id === 'string' && n.id.trim() && n.id.length <= 120 ? n.id.trim() : `n_${t.dayKey.replace(/-/g, '')}_${crypto.randomBytes(4).toString('hex')}`;
    const seqRaw = Number(n.seq);
    const seq = Number.isFinite(seqRaw) && seqRaw > 0 ? Math.floor(seqRaw) : nextSeq();
    incoming.push({
      id, clientId, seq, from: n.from, to: n.to,
      content: String(n.content).trim().slice(0, 140),
      tag: (String(n.tag == null ? '' : n.tag).trim() || '暖心').slice(0, 20),
      ms, createdLocal: t.createdLocal, dayKey: t.dayKey,
      device: String(n.device == null ? 'restore' : n.device).slice(0, 30),
      visibility: n.visibility === 'private' ? 'private' : 'family',
      editedAt: Number.isFinite(Number(n.editedAt)) && n.editedAt != null ? Number(n.editedAt) : null,
      deletedAt: Number.isFinite(Number(n.deletedAt)) && n.deletedAt != null ? Number(n.deletedAt) : null
    });
  }
  return { incoming, skipped };
}

const server = http.createServer(async (req, res) => {
  try {
    const u = new URL('http://localhost' + (String(req.url || '/').startsWith('/') ? req.url : '/' + req.url));
    const p = u.pathname;
    if (!p.startsWith('/api/')) {                     // 静态首页（样式/脚本/图标全部内联）
      if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'method_not_allowed' });
      // 只暴露 index.html，不按 URL 拼接任意静态文件路径，避免误配 web 目录时泄露 server.js 等文件
      if (p !== '/' && p !== '/index.html') return json(res, 404, { error: 'not_found' });
      const full = path.join(path.resolve(CFG.web), 'index.html');
      if (!fs.existsSync(full) || !fs.statSync(full).isFile()) return json(res, 404, { error: 'not_found' });
      const buf = fs.readFileSync(full);
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8', 'Content-Length': buf.length,
        'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
        'Cache-Control': 'no-cache'
      });
      return res.end(req.method === 'HEAD' ? undefined : buf);
    }
    // 所有 /api 都要 token
    if (!tokenOk(req.headers['x-family-token'])) return json(res, 401, { error: 'unauthorized' });
    const data = ['POST', 'PATCH'].includes(req.method) ? await body(req) : {};

    if (p === '/api/notes' && req.method === 'GET') {
      const limRaw = Number(u.searchParams.get('limit') || 500);
      const limit = Number.isFinite(limRaw) ? Math.min(1000, Math.max(1, Math.floor(limRaw))) : 500;
      const mp = u.searchParams.get('month');
      let monthFilter = null;
      if (mp && mp !== 'all') {
        if (mp === 'current') monthFilter = currentMonth();
        else if (validMonth(mp)) monthFilter = mp;
        else return json(res, 400, { error: 'bad_month' });
      }
      const fromF = u.searchParams.get('from') || '';
      const toF = u.searchParams.get('to') || '';
      if ((fromF && !MEMBERS.includes(fromF)) || (toF && !MEMBERS.includes(toF))) return json(res, 400, { error: 'bad_member' });
      let where = `family_id=? AND deleted_at IS NULL AND visibility!='private'`;
      const params = [CFG.family];
      if (monthFilter) { where += ` AND substr(day_key,1,7)=?`; params.push(monthFilter); }
      if (fromF) { where += ` AND from_id=?`; params.push(fromF); }
      if (toF) { where += ` AND to_id=?`; params.push(toF); }
      if (u.searchParams.has('before')) {
        const before = Number(u.searchParams.get('before'));
        if (!Number.isFinite(before)) return json(res, 400, { error: 'bad_request' });
        where += ` AND created_at<?`; params.push(before);
      } else {
        const sinceRaw = Number(u.searchParams.get('since') || 0);
        const since = Number.isFinite(sinceRaw) ? sinceRaw : 0;
        where += ` AND created_at>?`; params.push(since);
      }
      const rows = db.prepare(`SELECT * FROM notes WHERE ${where} ORDER BY created_at DESC, id DESC LIMIT ?`).all(...params, limit);
      return json(res, 200, {
        notes: rows.map(noteView),
        stats: statsForMonth(monthFilter || currentMonth()),
        months: monthSummaries(),
        hasMore: rows.length === limit
      });
    }
    if (p === '/api/notes' && req.method === 'POST') {
      if (!validNoteInput(data)) return json(res, 400, { error: 'bad_request' });
      const out = noteInsert(data, nowMs());
      return json(res, 200, { note: out.note, duplicate: out.duplicate, seq: out.note.seq, stats: stats(), months: monthSummaries() });
    }
    const m = p.match(/^\/api\/notes\/(.+)$/);
    let noteId = null;
    if (m) { try { noteId = decodeURIComponent(m[1]); } catch (e) { return json(res, 400, { error: 'bad_path' }); } }
    if (m && req.method === 'PATCH') {
      const old = db.prepare(`SELECT * FROM notes WHERE id=? AND family_id=? AND deleted_at IS NULL`).get(noteId, CFG.family);
      if (!old) return json(res, 404, { error: 'not_found' });
      if (data.content !== undefined && (typeof data.content !== 'string' || !data.content.trim())) return json(res, 400, { error: 'bad_request' });
      if (data.from !== undefined && !MEMBERS.includes(data.from)) return json(res, 400, { error: 'bad_request' });
      if (data.to !== undefined && !MEMBERS.includes(data.to)) return json(res, 400, { error: 'bad_request' });
      if (data.tag !== undefined && typeof data.tag !== 'string') return json(res, 400, { error: 'bad_request' });
      let editedMs = null;
      if (data.createdLocal !== undefined) {
        editedMs = parseCreatedLocal(data.createdLocal);
        if (editedMs == null) return json(res, 400, { error: 'bad_time' });
      }
      const allow = { content: 'content', from: 'from_id', to: 'to_id', tag: 'tag' };
      db.exec('BEGIN');
      try {
        for (const [k, col] of Object.entries(allow)) {
          if (data[k] === undefined) continue;
          let v;
          if (k === 'content') v = data.content.trim().slice(0, 140);
          else if (k === 'tag') v = (data.tag.trim() || '暖心').slice(0, 20);
          else v = data[k];
          if (v === old[col]) continue;
          db.prepare(`UPDATE notes SET ${col}=?,edited_at=? WHERE id=?`).run(v, nowMs(), old.id);
          audit('edit', old.id, k, old[col], v);
        }
        // 修改时间：同步刷新 created_at / created_local / day_key
        if (editedMs != null && editedMs !== old.created_at) {
          const lt = localOf(editedMs);
          db.prepare(`UPDATE notes SET created_at=?,created_local=?,day_key=?,edited_at=? WHERE id=?`)
            .run(editedMs, lt.createdLocal, lt.dayKey, nowMs(), old.id);
          audit('edit', old.id, 'createdLocal', old.created_local, lt.createdLocal);
        }
        recalc(); db.exec('COMMIT');
      } catch (e) { db.exec('ROLLBACK'); throw e; }
      return json(res, 200, { note: noteView(db.prepare(`SELECT * FROM notes WHERE id=?`).get(old.id)), stats: stats(), months: monthSummaries() });
    }
    if (m && req.method === 'DELETE') {
      const old = db.prepare(`SELECT * FROM notes WHERE id=? AND family_id=? AND deleted_at IS NULL`).get(noteId, CFG.family);
      if (!old) return json(res, 404, { error: 'not_found' });
      db.exec('BEGIN');
      try {
        db.prepare(`UPDATE notes SET deleted_at=? WHERE id=?`).run(nowMs(), old.id);
        audit('delete', old.id, null, null, null); recalc(); db.exec('COMMIT');
      } catch (e) { db.exec('ROLLBACK'); throw e; }
      return json(res, 200, { ok: true, stats: stats(), months: monthSummaries() });
    }
    if (p === '/api/stats' && req.method === 'GET') {
      const mp = u.searchParams.get('month');
      let month = currentMonth();
      if (mp && mp !== 'all') {
        if (mp === 'current') month = currentMonth();
        else if (validMonth(mp)) month = mp;
        else return json(res, 400, { error: 'bad_month' });
      }
      return json(res, 200, { ...statsForMonth(month), version: VERSION, months: monthSummaries() });
    }
    if (p === '/api/backup' && req.method === 'GET') {
      const b = backupPayload();
      db.prepare(`INSERT OR REPLACE INTO backups(id,at,note_count,checksum,verified) VALUES(?,?,?,?,1)`)
        .run(`b_${Date.now()}`, nowMs(), b.noteCount, b.checksum);
      return json(res, 200, b);
    }
    if (p === '/api/restore' && req.method === 'POST') {
      if (!data.notes || !Array.isArray(data.notes)) return json(res, 400, { error: 'bad_request' });
      const sums = crypto.createHash('sha256').update(JSON.stringify(data.notes)).digest('hex');
      const existingClientIds = db.prepare(`SELECT client_id FROM notes`).all().map(r => r.client_id);
      let nextSeq = (db.prepare(`SELECT COALESCE(MAX(seq),0) AS m FROM notes WHERE family_id=?`).get(CFG.family).m || 0) + 1;
      const { incoming, skipped } = normalizedIncoming(data.notes, existingClientIds, () => nextSeq++);
      if (u.searchParams.get('dry_run') === '1') {
        return json(res, 200, { dryRun: true, added: incoming.length, skipped, checksumMatch: sums === data.checksum });
      }
      const snap = snapshot();
      let added = 0;
      db.exec('BEGIN');
      try {
        const ins = db.prepare(`INSERT OR IGNORE INTO notes(id,client_id,family_id,seq,from_id,to_id,content,tag,created_at,created_local,day_key,device,visibility,edited_at,deleted_at)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
        for (const n of incoming) {
          const r = ins.run(n.id, n.clientId, CFG.family, n.seq, n.from, n.to, n.content, n.tag,
            n.ms, n.createdLocal, n.dayKey, n.device, n.visibility, n.editedAt, n.deletedAt);
          if (r.changes) added++;
        }
        recalc(); if (added) audit('restore', null, null, null, added); db.exec('COMMIT');
      } catch (e) { db.exec('ROLLBACK'); throw e; }
      return json(res, 200, { added, skipped: skipped + (incoming.length - added), snapshot: snap, stats: stats(), months: monthSummaries() });
    }
    return json(res, 404, { error: 'not_found' });
  } catch (e) {
    if (e instanceof HttpError) return json(res, e.status, { error: e.message });
    console.error(e);
    if (!res.headersSent) return json(res, 500, { error: 'server_error' });
    try { res.end(); } catch (e2) {}
  }
});
server.on('error', e => { console.error('listen error:', e.message); process.exit(1); });
server.listen(CFG.port, CFG.host, () =>
  console.log(`夸夸瓶 API ${VERSION} listening on http://${CFG.host}:${CFG.port} (db: ${CFG.db})`));

function shutdown() {
  try { server.close(); db.exec(`PRAGMA wal_checkpoint(TRUNCATE)`); db.close(); } catch (e) {}
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
