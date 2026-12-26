// ───────────────────────────────────────────────────────────
//  URS Volunteer Attendance: shared helpers (db schema, auth,
//  member-list parsing, headcount queries). Used by api/urs.js.
//  No secrets in this file: the repo is public. Everything
//  sensitive comes from environment variables.
// ───────────────────────────────────────────────────────────
import crypto from 'crypto';
import { promisify } from 'util';
import { db } from './_lib.js';

const scrypt = promisify(crypto.scrypt);
// Loaded only for uploads and exports: it adds about 250 ms, which scans shouldn't pay
const excel = async () => { const m = await import('exceljs'); return m.default || m; };

export const FROZEN = 'Access frozen by Admin';

export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

export function env(name) {
  const v = (process.env[name] || '').trim(); // a pasted value may carry a space or line break
  if (!v) throw new HttpError(503, `Server not configured: ${name} is not set`);
  return v;
}

export const clean = (v, max = 200) =>
  (v === null || v === undefined ? '' : String(v)).replace(/\s+/g, ' ').trim().slice(0, max);

// M, male, F, FEMALE... all become Male or Female. Anything else is kept as typed.
export function cleanGender(v) {
  const g = clean(v, 20);
  if (/^(m|male|man|boy|مرد)$/i.test(g)) return 'Male';
  if (/^(f|female|woman|girl|lady|عورت|خاتون)$/i.test(g)) return 'Female';
  return g;
}

// ── Schema ──
// Columns added after the first release. Tables created earlier are upgraded in place.
const ADDED = {
  committees: { isBlocked: 'INTEGER NOT NULL DEFAULT 0' },
  members: { gender: `TEXT NOT NULL DEFAULT ''` },
  attendance_records: { deviceId: `TEXT NOT NULL DEFAULT ''`, gender: `TEXT NOT NULL DEFAULT ''` },
  urs_alerts: {
    messageUrdu: `TEXT NOT NULL DEFAULT ''`,
    target: `TEXT NOT NULL DEFAULT 'all'`,            // all, committee or device
    targetValue: `TEXT NOT NULL DEFAULT ''`,
  },
  devices: {
    isBlocked: 'INTEGER NOT NULL DEFAULT 0',
    batteryLevel: 'INTEGER NOT NULL DEFAULT -1',     // -1 = unknown
    isCharging: 'INTEGER NOT NULL DEFAULT 0',
    networkType: `TEXT NOT NULL DEFAULT ''`,
    fakeIdCount: 'INTEGER NOT NULL DEFAULT 0',
    deviceLabel: `TEXT NOT NULL DEFAULT ''`,
    wasOnline: 'INTEGER NOT NULL DEFAULT 1',         // 0 once its Offline event is logged
    membersSeen: 'INTEGER NOT NULL DEFAULT 0',       // member list revision this phone was told to sync
    alertSeen: 'INTEGER NOT NULL DEFAULT 0',         // last announcement this phone received
  },
};
async function upgrade() {
  for (const [t, cols] of Object.entries(ADDED)) {
    try { await db().execute(`SELECT ${Object.keys(cols).join(', ')} FROM ${t} LIMIT 1`); }
    catch {
      for (const [c, type] of Object.entries(cols)) {
        try { await db().execute(`ALTER TABLE ${t} ADD COLUMN ${c} ${type}`); }
        catch (e) { if (!/duplicate column/i.test(String(e.message))) throw e; } // already there
      }
    }
  }
  // The first audit table was replaced by device_audit_logs: move its rows over, once
  const old = await db().execute(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'urs_audit'`);
  if (old.rows.length) {
    try {
      await db().batch([`INSERT INTO device_audit_logs (createdAt, eventType, subject, committeeName, details)
        SELECT at, CASE event WHEN 'Block' THEN 'BLOCKED' WHEN 'Unblock' THEN 'UNBLOCKED' WHEN 'Committee Login' THEN 'COMMITTEE_LOGIN' ELSE UPPER(event) END,
          subject, committeeName, detail FROM urs_audit ORDER BY id`, `DROP TABLE urs_audit`], 'write');
    } catch (e) { if (!/no such table/i.test(String(e.message))) throw e; } // another instance moved it
  }
}
let _ready = null;
export function ready() {
  if (!_ready) {
    _ready = db().batch([
      `CREATE TABLE IF NOT EXISTS members (
         uniqueId TEXT PRIMARY KEY,
         name TEXT NOT NULL,
         fatherName TEXT NOT NULL DEFAULT '',
         committeeName TEXT NOT NULL COLLATE NOCASE)`,
      `CREATE TABLE IF NOT EXISTS committees (
         committeeName TEXT PRIMARY KEY COLLATE NOCASE,
         password TEXT NOT NULL)`,                       // scrypt hash, never plain text
      `CREATE TABLE IF NOT EXISTS attendance_records (
         id INTEGER PRIMARY KEY AUTOINCREMENT,
         sNo INTEGER,
         date TEXT NOT NULL,
         time TEXT NOT NULL,
         uniqueId TEXT NOT NULL,
         name TEXT NOT NULL DEFAULT '',
         fatherName TEXT NOT NULL DEFAULT '',
         committeeName TEXT NOT NULL DEFAULT '' COLLATE NOCASE,
         operator TEXT NOT NULL DEFAULT '',
         createdAt TEXT NOT NULL)`,
      // The same scan re-sent after a dropped connection is stored once
      `CREATE UNIQUE INDEX IF NOT EXISTS uq_att_scan ON attendance_records(uniqueId, date, time, operator)`,
      `CREATE TABLE IF NOT EXISTS devices (
         deviceId TEXT PRIMARY KEY,
         deviceModel TEXT NOT NULL DEFAULT '',
         androidVersion TEXT NOT NULL DEFAULT '',
         appVersion TEXT NOT NULL DEFAULT '',
         operatorName TEXT NOT NULL DEFAULT '',
         committeeName TEXT NOT NULL DEFAULT '',
         totalScansOnDevice INTEGER NOT NULL DEFAULT 0,
         pendingSyncCount INTEGER NOT NULL DEFAULT 0,
         lastActiveAt TEXT NOT NULL)`,                   // server time, ISO 8601 UTC
      `CREATE TABLE IF NOT EXISTS urs_meta (k TEXT PRIMARY KEY, v INTEGER NOT NULL)`,
      `INSERT OR IGNORE INTO urs_meta (k, v) VALUES ('rev', 0), ('members', 0)`,
      `CREATE TABLE IF NOT EXISTS device_audit_logs (
         id INTEGER PRIMARY KEY AUTOINCREMENT,
         deviceId TEXT NOT NULL DEFAULT '',
         eventType TEXT NOT NULL,                        -- BLOCKED, UNBLOCKED, COMMITTEE_LOGIN, ANNOUNCEMENT, OFFLINE, RESET
         subject TEXT NOT NULL DEFAULT '',               -- the phone's label or model at the time
         committeeName TEXT NOT NULL DEFAULT '',
         details TEXT NOT NULL DEFAULT '',
         createdAt TEXT NOT NULL)`,
      `CREATE INDEX IF NOT EXISTS idx_audit_created ON device_audit_logs(createdAt)`,
      `CREATE TABLE IF NOT EXISTS urs_alerts (
         id INTEGER PRIMARY KEY AUTOINCREMENT, message TEXT NOT NULL, createdAt TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1)`,
      `CREATE TABLE IF NOT EXISTS checkin_photos (
         id INTEGER PRIMARY KEY AUTOINCREMENT,
         uniqueId TEXT NOT NULL,
         name TEXT NOT NULL DEFAULT '',
         committeeName TEXT NOT NULL DEFAULT '' COLLATE NOCASE,
         date TEXT NOT NULL,
         time TEXT NOT NULL,
         operator TEXT NOT NULL DEFAULT '',
         deviceId TEXT NOT NULL DEFAULT '',
         createdAt TEXT NOT NULL,
         mime TEXT NOT NULL,
         bytes INTEGER NOT NULL,
         photo BLOB NOT NULL)`,                          // last, so listing photos never reads the images
      `CREATE UNIQUE INDEX IF NOT EXISTS uq_photo ON checkin_photos(uniqueId, date, time, operator)`,
      `CREATE TABLE IF NOT EXISTS urs_login_attempts (k TEXT NOT NULL, ts INTEGER NOT NULL)`,
      `CREATE INDEX IF NOT EXISTS idx_urs_attempts ON urs_login_attempts(k, ts)`,
    ], 'write').then(upgrade).catch((e) => { _ready = null; throw e; });
  }
  return _ready;
}

export const BUMP = `UPDATE urs_meta SET v = v + 1 WHERE k = 'rev'`;
// Tells every phone, once, to download the member list again
export const BUMP_MEMBERS = `UPDATE urs_meta SET v = v + 1 WHERE k = 'members'`;

// ── Secrets and passwords ──
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest();
export const same = (a, b) => crypto.timingSafeEqual(sha(a), sha(b));

export function requireApiKey(req) {
  const key = env('URS_API_KEY');
  // Node lower-cases header names, so X-API-Key and x-api-key both arrive here
  if (!same(String(req.headers['x-api-key'] || '').trim(), key)) throw new HttpError(401, 'Invalid or missing X-API-Key');
}

export async function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  return `scrypt$${salt}$${(await scrypt(pw, salt, 32)).toString('hex')}`;
}
async function checkPassword(pw, stored) {
  const [, salt, hash] = String(stored).split('$');
  return same((await scrypt(pw, salt, 32)).toString('hex'), hash);
}
const DUMMY = `scrypt$${'0'.repeat(32)}$${'0'.repeat(64)}`;

export function makePassword() {
  const abc = 'abcdefghjkmnpqrstuvwxyz23456789'; // no i, l, o, 0, 1
  const s = Array.from({ length: 10 }, () => abc[crypto.randomInt(abc.length)]).join('');
  return `${s.slice(0, 5)}-${s.slice(5)}`;
}

// ── Login throttling: 10 wrong tries per account + network, per 15 minutes ──
const WINDOW = 15 * 60 * 1000;
async function throttled(req, account, attempt) {
  const ip = req.headers['x-real-ip'] || String(req.headers['x-forwarded-for'] || '').split(',')[0] || 'local';
  const k = sha(`${ip}|${account.toLowerCase()}`).toString('hex').slice(0, 32);
  const since = Date.now() - WINDOW;
  const r = await db().execute({ sql: `SELECT COUNT(*) AS n FROM urs_login_attempts WHERE k = ? AND ts > ?`, args: [k, since] });
  if (Number(r.rows[0].n) >= 10) throw new HttpError(429, 'Too many wrong passwords. Wait 15 minutes and try again.');
  const ok = await attempt();
  if (ok) await db().execute({ sql: `DELETE FROM urs_login_attempts WHERE k = ? OR ts < ?`, args: [k, since] });
  else await db().execute({ sql: `INSERT INTO urs_login_attempts (k, ts) VALUES (?, ?)`, args: [k, Date.now()] });
  return ok;
}

export async function loginAdmin(req, password) {
  const real = env('URS_ADMIN_PASSWORD');
  if (!(await throttled(req, '#admin', async () => same(password, real)))) throw new HttpError(401, 'Wrong password');
}

export async function loginCommittee(req, committeeName, password) {
  const name = clean(committeeName), pw = String(password ?? '').trim();
  if (!name || !pw) throw new HttpError(400, 'committeeName and password are required');
  let row;
  const ok = await throttled(req, name, async () => {
    const r = await db().execute({ sql: `SELECT committeeName, password, isBlocked FROM committees WHERE committeeName = ?`, args: [name] });
    row = r.rows[0];
    return (await checkPassword(pw, row ? row.password : DUMMY)) && !!row;
  });
  if (!ok) throw new HttpError(401, 'Wrong committee name or password');
  if (row.isBlocked) throw new HttpError(403, FROZEN); // told only to someone with the right password
  return row;
}

// ── Web sessions: signed cookie, 12 hours (an event day) ──
const COOKIE = 'urs_session';
const HOURS = 12;
const sign = (p) => crypto.createHmac('sha256', env('URS_SESSION_SECRET')).update(p).digest('hex');
// Changing a password changes its fingerprint, which signs out old sessions
const fingerprint = (secret) => sha(`fp|${secret}`).toString('hex').slice(0, 16);

export function setSession(res, data, secret) {
  const p = Buffer.from(JSON.stringify({ ...data, fp: fingerprint(secret), exp: Date.now() + HOURS * 3600e3 })).toString('base64url');
  res.setHeader('Set-Cookie', `${COOKIE}=${p}.${sign(p)}; HttpOnly; Secure; SameSite=Strict; Path=/api/urs; Max-Age=${HOURS * 3600}`);
}
export function clearSession(res) {
  res.setHeader('Set-Cookie', `${COOKIE}=; HttpOnly; Secure; SameSite=Strict; Path=/api/urs; Max-Age=0`);
}
export async function getSession(req) {
  const m = String(req.headers.cookie || '').match(/(?:^|;\s*)urs_session=([^;]+)/);
  if (!m) return null;
  const [p, sig] = m[1].split('.');
  if (!p || !sig || !same(sig, sign(p))) return null;
  let s;
  try { s = JSON.parse(Buffer.from(p, 'base64url').toString('utf8')); } catch { return null; }
  if (!(s.exp > Date.now())) return null;
  if (s.role === 'admin') return s.fp === fingerprint(env('URS_ADMIN_PASSWORD')) ? s : null;
  const r = await db().execute({ sql: `SELECT password, isBlocked FROM committees WHERE committeeName = ?`, args: [s.committee] });
  return r.rows[0] && !r.rows[0].isBlocked && s.fp === fingerprint(r.rows[0].password) ? s : null;
}
export async function requireSession(req, role) {
  const s = await getSession(req);
  if (!s) throw new HttpError(401, 'Please log in');
  if (role && s.role !== role) throw new HttpError(403, 'Not allowed');
  return s;
}

// ── Live data ──
// Each server instance keeps the members and scans in memory. A refresh asks the
// database only for scans newer than the last one seen; everything is reloaded
// when the revision changes (upload, delete, reset, committee change) and every
// 10 minutes as a safety net. Dashboards can poll all day at almost no cost.
const RELOAD = 10 * 60 * 1000;
const REC = 'id, sNo, date, time, uniqueId, name, fatherName, committeeName, operator, createdAt, deviceId, gender';
const PHOTO = 'id, uniqueId, name, committeeName, date, time, operator, deviceId, createdAt, bytes'; // never the image itself
const REV = `SELECT v FROM urs_meta WHERE k = 'rev'`;
let snap = null, queue = Promise.resolve();

function add(s, rows) {
  for (const r of rows) {
    const x = { id: Number(r.id), sNo: r.sNo === null ? null : Number(r.sNo), date: r.date, time: r.time, uniqueId: r.uniqueId,
      name: r.name, fatherName: r.fatherName, committeeName: r.committeeName, operator: r.operator, createdAt: r.createdAt, deviceId: r.deviceId, gender: r.gender };
    s.records.push(x);
    if (x.deviceId) s.lastScan.set(x.deviceId, x);
    s.latest.set(x.uniqueId, x.committeeName);
    s.lastId = x.id;
  }
}
function addPhotos(s, rows) {
  for (const r of rows) {
    s.photos.push({ id: Number(r.id), uniqueId: r.uniqueId, name: r.name, committeeName: r.committeeName, date: r.date, time: r.time,
      operator: r.operator, deviceId: r.deviceId, createdAt: r.createdAt, bytes: Number(r.bytes) });
    s.lastPhoto = Number(r.id);
  }
}
async function refresh() {
  if (snap && Date.now() - snap.loaded < RELOAD) {
    const [rev, fresh, pics] = await db().batch([REV,
      { sql: `SELECT ${REC} FROM attendance_records WHERE id > ? ORDER BY id`, args: [snap.lastId] },
      { sql: `SELECT ${PHOTO} FROM checkin_photos WHERE id > ? ORDER BY id`, args: [snap.lastPhoto] }], 'read');
    if (Number(rev.rows[0].v) === snap.rev) { add(snap, fresh.rows); addPhotos(snap, pics.rows); return snap; }
  }
  const [rev, members, committees, records, pics] = await db().batch([REV,
    `SELECT uniqueId, name, fatherName, gender, committeeName FROM members ORDER BY committeeName, name`,
    `SELECT committeeName, isBlocked FROM committees ORDER BY committeeName`,
    `SELECT ${REC} FROM attendance_records ORDER BY id`,
    `SELECT ${PHOTO} FROM checkin_photos ORDER BY id`], 'read');
  const s = {
    rev: Number(rev.rows[0].v), loaded: Date.now(), lastId: 0, records: [], latest: new Map(), lastScan: new Map(), photos: [], lastPhoto: 0,
    members: new Map(members.rows.map((m) => [m.uniqueId, { uniqueId: m.uniqueId, name: m.name, fatherName: m.fatherName, gender: m.gender, committeeName: m.committeeName }])),
    committees: committees.rows.map((c) => ({ committeeName: c.committeeName, blocked: !!c.isBlocked })),
  };
  add(s, records.rows);
  addPhotos(s, pics.rows);
  snap = s;
  return s;
}
// One refresh at a time per instance, so a scan is never added twice
export function live() {
  const run = queue.then(refresh);
  queue = run.catch(() => {});
  return run;
}
export const versionOf = (s) => `${s.lastId}-${s.rev}`;

// ── Headcounts ──
// Each person belongs to ONE committee: the one in the member list, or, if they
// are not on the list, the one on their latest scan. Committee totals therefore
// always add up to the grand total.
const committeeOf = (s, uid) => s.members.get(uid)?.committeeName || s.latest.get(uid) || 'Unassigned';
const low = (v) => String(v ?? '').toLowerCase();

export function summary(s, date) {
  const map = new Map();
  const slot = (name) => {
    const k = low(name);
    if (!map.has(k)) map.set(k, { committeeName: name, uniqueHeadcount: 0, registered: 0, blocked: false });
    return map.get(k);
  };
  s.committees.forEach((c) => { slot(c.committeeName).blocked = c.blocked; });
  s.members.forEach((m) => { slot(m.committeeName).registered++; });
  const present = date ? new Set(s.records.filter((r) => r.date === date).map((r) => r.uniqueId)) : s.latest.keys();
  for (const uid of present) slot(committeeOf(s, uid)).uniqueHeadcount++;
  const committees = [...map.values()].sort((a, b) => a.committeeName.localeCompare(b.committeeName));
  return { grandTotal: committees.reduce((t, c) => t + c.uniqueHeadcount, 0), committees };
}

export function headcount(s, committee, date) {
  return summary(s, date).committees.find((c) => low(c.committeeName) === low(committee)) || { uniqueHeadcount: 0, registered: 0 };
}

// Newest first. `dates` and `operators` list what this viewer may filter by.
export function records(s, f, limit, offset = 0) {
  const com = low(f.committee || ''), op = low(f.operator || ''), q = low(f.q || '');
  const rows = [], dates = new Set(), operators = new Set();
  let total = 0;
  for (let i = s.records.length - 1; i >= 0; i--) {
    const r = s.records[i], committeeName = committeeOf(s, r.uniqueId), mine = !com || low(committeeName) === com;
    if (mine || !f.locked) { dates.add(r.date); if (r.operator) operators.add(r.operator); }
    if (!mine || (f.deviceId && r.deviceId !== f.deviceId) || (f.date && r.date !== f.date) || (op && low(r.operator) !== op)) continue;
    if (q && !low(r.name).includes(q) && !low(r.uniqueId).includes(q) && !low(r.fatherName).includes(q)) continue;
    if (total >= offset && rows.length < limit) {
      const m = s.members.get(r.uniqueId);
      rows.push({ ...r, committeeName, gender: r.gender || m?.gender || '', listed: !!m }); // older scans take the gender from the member list
    }
    total++;
  }
  const key = (d) => d.split('/').reverse().join('');
  return { total, rows, dates: [...dates].sort((a, b) => key(b).localeCompare(key(a))), operators: [...operators].sort((a, b) => a.localeCompare(b)) };
}

// ── Check-in photos ──
const MAX_PHOTO = 2 * 1024 * 1024;
export function decodePhoto(v) {
  // Android's default Base64 adds line breaks, and some encoders use the URL-safe alphabet
  const b64 = String(v ?? '').replace(/^data:[^,]*,/, '').replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
  if (!b64) throw new HttpError(400, 'photoBase64 is required');
  if (!/^[A-Za-z0-9+/]+=*$/.test(b64)) throw new HttpError(400, 'photoBase64 is not valid base64');
  const data = Buffer.from(b64, 'base64');
  if (data.length > MAX_PHOTO) throw new HttpError(413, 'The photo is larger than 2 MB. Reduce its size before sending.');
  // Go by the file's own signature, so nothing but an image is ever stored or shown
  const mime = data.subarray(0, 3).toString('hex') === 'ffd8ff' ? 'image/jpeg'
    : data.subarray(0, 8).toString('hex') === '89504e470d0a1a0a' ? 'image/png'
      : data.subarray(0, 4).toString('latin1') === 'RIFF' && data.subarray(8, 12).toString('latin1') === 'WEBP' ? 'image/webp' : null;
  if (!mime) throw new HttpError(400, 'photoBase64 is not a JPEG, PNG or WebP image');
  return { data, mime };
}
export async function readPhoto(id) {
  const r = await db().execute({ sql: `SELECT mime, photo FROM checkin_photos WHERE id = ?`, args: [id] });
  if (!r.rows.length) throw new HttpError(404, 'Photo not found. It may have been deleted.');
  return { mime: r.rows[0].mime, data: Buffer.from(r.rows[0].photo) };
}
export const photoVersion = (s) => `${s.lastPhoto}-${s.rev}`;
export function photos(s, f, limit, offset) {
  const com = low(f.committee), q = low(f.q), rows = [], dates = new Set(), committees = new Map();
  let total = 0, bytes = 0;
  for (let i = s.photos.length - 1; i >= 0; i--) {
    const { bytes: size, ...p } = s.photos[i], m = s.members.get(p.uniqueId), committeeName = m?.committeeName || p.committeeName || 'Unassigned';
    dates.add(p.date); bytes += size;
    if (!committees.has(low(committeeName))) committees.set(low(committeeName), committeeName);
    if ((com && low(committeeName) !== com) || (f.date && p.date !== f.date)) continue;
    if (q && !low(p.name).includes(q) && !low(p.uniqueId).includes(q)) continue;
    if (total >= offset && rows.length < limit) rows.push({ ...p, committeeName, listed: !!m });
    total++;
  }
  const key = (d) => d.split('/').reverse().join('');
  return { total, all: s.photos.length, bytes, rows, dates: [...dates].sort((a, b) => key(b).localeCompare(key(a))), committees: [...committees.values()].sort((a, b) => a.localeCompare(b)) };
}

// ── Phones running the app ──
export const OFFLINE_AFTER = 5 * 60 * 1000;
const SAVE_EVERY = 15 * 1000;
// The app may export until the end of 28 Feb 2027, Pakistan time
const EXPORT_ENDS = Date.parse('2027-03-01T00:00:00+05:00');
const ALERT_LASTS = 60 * 60 * 1000; // a phone that connects later than this doesn't get an old announcement
const TEXT = ['deviceId', 'deviceModel', 'androidVersion', 'appVersion', 'operatorName', 'committeeName', 'networkType'];
const FLAGS = ['isCharging', 'isBlocked'];
const DEVICE_COLS = ['deviceId', 'deviceLabel', 'deviceModel', 'androidVersion', 'appVersion', 'operatorName', 'committeeName', 'batteryLevel',
  'isCharging', 'networkType', 'totalScansOnDevice', 'fakeIdCount', 'pendingSyncCount', 'lastActiveAt', 'isBlocked'];
const iso = (ms) => new Date(ms).toISOString();

// How a phone is named in the audit log, as it was at the time
const SUBJECT = `CASE WHEN deviceLabel <> '' THEN deviceLabel WHEN deviceModel <> '' THEN deviceModel ELSE deviceId END`;
// Dated when the phone passed the 5-minute mark, however much later this runs
const LOG_OFFLINE = `INSERT INTO device_audit_logs (createdAt, eventType, deviceId, subject, committeeName, details)
  SELECT strftime('%Y-%m-%dT%H:%M:%fZ', lastActiveAt, '+5 minutes'), 'OFFLINE', deviceId, ${SUBJECT}, committeeName,
    CASE WHEN pendingSyncCount > 0 THEN pendingSyncCount || ' scans not synced' ELSE '' END
  FROM devices WHERE wasOnline = 1 AND lastActiveAt < ?`;
const ALERTS = () => ({ sql: `SELECT id, message, messageUrdu, target, targetValue, createdAt FROM urs_alerts WHERE active = 1 AND createdAt > ? ORDER BY id`, args: [iso(Date.now() - ALERT_LASTS)] });
const isFor = (a, d) => a.target === 'all' || (a.target === 'device' ? a.targetValue === d.deviceId : low(a.targetValue) === low(d.committeeName));
// Oldest first, one per heartbeat, so two announcements in a row are both heard
const nextAlert = (alerts, d, seen) => alerts.find((a) => Number(a.id) > seen && isFor(a, d));

export async function saveDevice(b) {
  const deviceId = clean(b.deviceId, 64);
  if (!deviceId) throw new HttpError(400, 'deviceId is required');
  const count = (k) => {
    const n = Number(b[k] ?? 0);
    if (!Number.isInteger(n) || n < 0) throw new HttpError(400, `${k} must be a whole number, 0 or more`);
    return n;
  };
  const battery = b.batteryLevel === null || b.batteryLevel === '' ? NaN : Math.round(Number(b.batteryLevel));
  const now = Date.now();
  const row = {
    ...Object.fromEntries(TEXT.map((k) => [k, clean(b[k], 100)])), deviceId,
    batteryLevel: battery >= 0 && battery <= 100 ? battery : -1, // an odd reading must not cost us the heartbeat
    isCharging: [true, 1, 'true'].includes(b.isCharging) ? 1 : 0,
    totalScansOnDevice: count('totalScansOnDevice'), pendingSyncCount: count('pendingSyncCount'), fakeIdCount: count('fakeIdCount'),
    lastActiveAt: iso(now), wasOnline: 1,
  };
  const cols = Object.keys(row);
  const [found, meta, alerts] = await db().batch([
    { sql: `SELECT ${cols.join(', ')}, deviceLabel, isBlocked, membersSeen, alertSeen FROM devices WHERE deviceId = ?`, args: [deviceId] },
    `SELECT v FROM urs_meta WHERE k = 'members'`, ALERTS(),
  ], 'read');
  const d = found.rows[0], members = Number(meta.rows[0].v), alert = nextAlert(alerts.rows, row, Number(d?.alertSeen ?? 0));
  const reply = {
    status: 'ok', blocked: !!d?.isBlocked, forceSyncMembers: members > Number(d?.membersSeen ?? 0),
    alertMessage: alert?.message || '', alertMessageUrdu: alert?.messageUrdu || '',
    serverTimeMs: now, exportDisabled: now >= EXPORT_ENDS,
  };
  // Phones call often. If nothing changed since a write moments ago, skip the write.
  const same = d && d.wasOnline && cols.every((c) => c === 'lastActiveAt' || d[c] === row[c]);
  if (same && !alert && !reply.forceSyncMembers && now - Date.parse(d.lastActiveAt) < SAVE_EVERY) return reply;

  // isBlocked is never set from the phone, and its label only while the website has none
  await db().batch([
    { sql: `${LOG_OFFLINE} AND deviceId = ?`, args: [iso(now - OFFLINE_AFTER), deviceId] },
    { sql: `INSERT INTO devices (${cols.join(', ')}, deviceLabel, membersSeen, alertSeen) VALUES (${cols.map(() => '?').join(', ')}, ?, ?, ?)
            ON CONFLICT(deviceId) DO UPDATE SET ${cols.slice(1).map((c) => `${c} = excluded.${c}`).join(', ')},
              deviceLabel = CASE WHEN deviceLabel = '' THEN excluded.deviceLabel ELSE deviceLabel END,
              membersSeen = MAX(membersSeen, excluded.membersSeen), alertSeen = MAX(alertSeen, excluded.alertSeen)`,
      args: [...Object.values(row), clean(b.deviceLabel, 40), members, Number(alert?.id ?? 0)] },
  ], 'write');
  return reply;
}

const LIST = `SELECT ${DEVICE_COLS.join(', ')}, wasOnline, membersSeen, alertSeen FROM devices ORDER BY lastActiveAt DESC`;
const shape = (d) => ({ ...Object.fromEntries(DEVICE_COLS.map((c) => [c, FLAGS.includes(c) ? !!d[c] : d[c]])) });
const latestScan = (s, id) => {
  const x = s.lastScan.get(id);
  return x ? { memberName: x.name, committeeName: committeeOf(s, x.uniqueId), date: x.date, time: x.time } : null;
};
export async function listDevices() {
  const [s, [devices, meta, alerts]] = await Promise.all([live(), db().batch([LIST, `SELECT v FROM urs_meta WHERE k = 'members'`, ALERTS()], 'read')]);
  return devices.rows.map((d) => {
    const a = nextAlert(alerts.rows, d, Number(d.alertSeen)); // what this phone is still waiting to receive
    return { ...shape(d), forceSyncMembers: Number(meta.rows[0].v) > Number(d.membersSeen), alertMessage: a?.message || '', alertMessageUrdu: a?.messageUrdu || '', latestScan: latestScan(s, d.deviceId) };
  });
}
export async function deviceScans(deviceId, limit) {
  if (!deviceId) throw new HttpError(400, 'deviceId is required');
  const r = records(await live(), { deviceId }, limit);
  return { deviceId, total: r.total, records: r.rows.map(({ listed, ...x }) => x) };
}

// Everything the Devices tab shows, in one request
export async function monitor() {
  const now = Date.now(), cut = iso(now - OFFLINE_AFTER);
  const read = () => db().batch([LIST, `SELECT createdAt, eventType, deviceId, subject, committeeName, details FROM device_audit_logs ORDER BY createdAt DESC, id DESC LIMIT 100`, ALERTS()], 'read');
  let [s, [devices, audit, alerts]] = await Promise.all([live(), read()]);
  if (devices.rows.some((d) => d.wasOnline && d.lastActiveAt < cut)) {
    await db().batch([{ sql: LOG_OFFLINE, args: [cut] }, { sql: `UPDATE devices SET wasOnline = 0 WHERE wasOnline = 1 AND lastActiveAt < ?`, args: [cut] }], 'write');
    [devices, audit, alerts] = await read();
  }
  return {
    // Judged on the server's clock, so a wrong clock on the viewer's PC doesn't matter
    devices: devices.rows.map((d) => ({ ...shape(d), latestScan: latestScan(s, d.deviceId), secondsAgo: Math.max(0, Math.round((now - Date.parse(d.lastActiveAt)) / 1000)), online: d.lastActiveAt >= cut })),
    audit: audit.rows.map((e) => ({ ...e })),
    alerts: alerts.rows.map((a) => {
      const to = devices.rows.filter((d) => isFor(a, d));
      return { ...a, id: Number(a.id), phones: to.length, delivered: to.filter((d) => Number(d.alertSeen) >= Number(a.id)).length };
    }).reverse(),
  };
}

export async function setLabel(deviceId, label) {
  const r = await db().execute({ sql: `UPDATE devices SET deviceLabel = ? WHERE deviceId = ?`, args: [label, deviceId] });
  if (!r.rowsAffected) throw new HttpError(404, 'Not found. It may have been removed.');
}

// Replaces the earlier announcement to the same phones; one to all phones replaces every other
export async function broadcast(message, messageUrdu, target, value) {
  if (!message) throw new HttpError(400, 'Type an announcement first');
  if (!['all', 'committee', 'device'].includes(target)) throw new HttpError(400, 'target must be all, committee or device');
  if (target === 'all') value = '';
  else if (!value) throw new HttpError(400, `Choose a ${target}`);
  const at = iso(Date.now()), all = target === 'all';
  await db().batch([
    all ? `UPDATE urs_alerts SET active = 0 WHERE active = 1`
      : { sql: `UPDATE urs_alerts SET active = 0 WHERE active = 1 AND target = ? AND targetValue = ? COLLATE NOCASE`, args: [target, value] },
    { sql: `INSERT INTO urs_alerts (message, messageUrdu, target, targetValue, createdAt) VALUES (?, ?, ?, ?, ?)`, args: [message, messageUrdu, target, value, at] },
    { sql: `INSERT INTO device_audit_logs (createdAt, eventType, deviceId, subject, committeeName, details)
            VALUES (?, 'ANNOUNCEMENT', ?, ${target === 'device' ? `COALESCE((SELECT ${SUBJECT} FROM devices WHERE deviceId = ?), ?)` : '?'}, ?, ?)`,
      args: [at, target === 'device' ? value : '', ...(target === 'device' ? [value, value] : [all ? 'All phones' : 'Whole committee']), target === 'committee' ? value : '', message] },
  ], 'write');
}
export async function clearAlert(id) { // phones that haven't received it yet no longer will
  await db().execute({ sql: `UPDATE urs_alerts SET active = 0 WHERE id = ?`, args: [id] });
}

export async function setBlocked(kind, value, blocked) {
  if (typeof blocked !== 'boolean') throw new HttpError(400, 'blocked must be true or false');
  const [table, key, id, subject, details] = kind === 'device' ? ['devices', 'deviceId', 'deviceId', SUBJECT, 'operatorName'] : ['committees', 'committeeName', `''`, `'Whole committee'`, `''`];
  const b = blocked ? 1 : 0;
  const [, r] = await db().batch([
    { sql: `INSERT INTO device_audit_logs (createdAt, eventType, deviceId, subject, committeeName, details) SELECT ?, ?, ${id}, ${subject}, committeeName, ${details} FROM ${table} WHERE ${key} = ? AND isBlocked <> ?`,
      args: [iso(Date.now()), blocked ? 'BLOCKED' : 'UNBLOCKED', value, b] },
    { sql: `UPDATE ${table} SET isBlocked = ? WHERE ${key} = ?`, args: [b, value] },
    ...(kind === 'committee' ? [BUMP] : []),
  ], 'write');
  if (!r.rowsAffected) throw new HttpError(404, 'Not found. It may have been removed.');
}

export async function checkDevice(deviceId) {
  if (!deviceId) return;
  const r = await db().execute({ sql: `SELECT isBlocked FROM devices WHERE deviceId = ?`, args: [deviceId] });
  if (r.rows[0]?.isBlocked) throw new HttpError(403, FROZEN);
}

// An app screen that refreshes through the login endpoint counts as one login per 5 minutes
export async function logLogin(committeeName, source, deviceId = '') {
  const now = Date.now();
  await db().execute({
    sql: `INSERT INTO device_audit_logs (createdAt, eventType, deviceId, subject, committeeName, details)
          SELECT ?, 'COMMITTEE_LOGIN', ?, COALESCE((SELECT ${SUBJECT} FROM devices WHERE deviceId = ?), ''), ?, ?
          WHERE NOT EXISTS (SELECT 1 FROM device_audit_logs WHERE createdAt > ? AND eventType = 'COMMITTEE_LOGIN' AND deviceId = ? AND details = ? AND committeeName = ?)`,
    args: [iso(now), deviceId, deviceId, committeeName, source, iso(now - 5 * 60 * 1000), deviceId, source, committeeName],
  });
}

export async function resetAll() {
  const r = await db().batch([`DELETE FROM members`, `DELETE FROM attendance_records`, `DELETE FROM devices`, `DELETE FROM urs_alerts`, `DELETE FROM device_audit_logs`, `DELETE FROM checkin_photos`,
    { sql: `INSERT INTO device_audit_logs (createdAt, eventType, subject) VALUES (?, 'RESET', 'All data')`, args: [iso(Date.now())] }, BUMP, BUMP_MEMBERS], 'write');
  return { membersDeleted: r[0].rowsAffected, recordsDeleted: r[1].rowsAffected, devicesDeleted: r[2].rowsAffected, photosDeleted: r[5].rowsAffected };
}

// ── Member list (.xlsx / .csv) ──
function parseCsv(text) {
  const rows = []; let row = [], cell = '', quoted = false;
  text = text.replace(/^\uFEFF/, '');
  const head = text.split(/\r?\n/, 1)[0];
  const sep = [',', ';', '\t'].sort((a, b) => head.split(b).length - head.split(a).length)[0];
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === sep) { row.push(cell); cell = ''; }
    else if (c === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else if (c !== '\r') cell += c;
  }
  row.push(cell); rows.push(row);
  return rows;
}

function cellText(cell) {
  let v = cell.value;
  if (v && typeof v === 'object' && 'result' in v) v = v.result; // formula
  if (typeof v === 'number') {
    // An ID formatted as 00000000 in Excel keeps its leading zeros
    const pad = /^0+$/.test(cell.numFmt || '') ? cell.numFmt.length : 0;
    return String(v).padStart(pad, '0');
  }
  if (v === null || v === undefined || (typeof v === 'object' && 'error' in v)) return '';
  if (typeof v === 'object') return v.richText ? v.richText.map((t) => t.text).join('') : cell.text;
  return String(v);
}

const COLS = {
  uniqueId: ['uniqueid', 'id', 'uid'], name: ['name', 'fullname', 'membername'],
  fatherName: ['fathername', 'fathersname'], committeeName: ['committeename', 'committee'],
  gender: ['gender', 'sex'], // optional: older lists don't have it
};

export async function parseMembers(buf) {
  if (!buf || !buf.length) throw new HttpError(400, 'The file is empty');
  let rows;
  if (buf[0] === 0x50 && buf[1] === 0x4b) {
    const wb = new (await excel()).Workbook();
    try { await wb.xlsx.load(buf); } catch { throw new HttpError(400, 'This Excel file could not be read. Re-save it as .xlsx and try again.'); }
    const ws = wb.worksheets.find((s) => s.actualRowCount > 0);
    if (!ws) throw new HttpError(400, 'The workbook has no data');
    rows = [];
    ws.eachRow({ includeEmpty: true }, (r) => {
      const out = [];
      for (let i = 1; i <= Math.min(ws.columnCount, 50); i++) out.push(cellText(r.getCell(i)));
      rows.push(out);
    });
  } else if (buf[0] === 0xd0 && buf[1] === 0xcf) {
    throw new HttpError(400, 'This is an old .xls (or password-protected) file. Save it as .xlsx and upload again.');
  } else rows = parseCsv(buf.toString('utf8'));

  // The header may sit below a title row
  let idx = null, at = -1;
  for (let i = 0; i < Math.min(rows.length, 10) && !idx; i++) {
    const h = rows[i].map((c) => String(c).toLowerCase().replace(/[^a-z]/g, ''));
    const found = Object.fromEntries(Object.entries(COLS).map(([k, names]) => [k, h.findIndex((x) => names.includes(x))]));
    if (Object.entries(found).every(([k, n]) => n >= 0 || k === 'gender')) { idx = found; at = i; }
  }
  if (!idx) throw new HttpError(400, 'Columns not found. The sheet needs: UniqueID, Name, FatherName, CommitteeName (and Gender, if you have it)');

  const members = new Map(), skipped = []; let duplicates = 0;
  for (let i = at + 1; i < rows.length; i++) {
    const m = Object.fromEntries(Object.entries(idx).map(([k, n]) => [k, clean(rows[i][n])]));
    m.gender = cleanGender(m.gender);
    if (!Object.values(m).some(Boolean)) continue;
    const missing = ['uniqueId', 'name', 'committeeName'].filter((k) => !m[k]);
    if (missing.length) { skipped.push({ row: i + 1, reason: `missing ${missing.join(', ')}` }); continue; }
    if (members.has(m.uniqueId)) duplicates++;
    members.set(m.uniqueId, m);
  }
  if (!members.size) throw new HttpError(400, 'No valid members found in the file');
  return { members: [...members.values()], skipped, duplicates };
}

// Merges by uniqueId: known IDs are updated, new IDs are added, nobody is removed
export async function saveMembers(list) {
  const existing = await db().execute(`SELECT committeeName FROM committees`);
  const canon = new Map(existing.rows.map((r) => [r.committeeName.toLowerCase(), r.committeeName]));
  const created = [];
  for (const m of list) {
    const k = m.committeeName.toLowerCase();
    if (!canon.has(k)) { canon.set(k, m.committeeName); created.push({ committeeName: m.committeeName, password: makePassword() }); }
    m.committeeName = canon.get(k); // "health" and "Health" are one committee
  }
  const hashes = await Promise.all(created.map((c) => hashPassword(c.password)));
  const stmts = [];
  for (let i = 0; i < list.length; i += 200) {
    const part = list.slice(i, i + 200);
    stmts.push({
      sql: `INSERT INTO members (uniqueId, name, fatherName, committeeName, gender) VALUES ${part.map(() => '(?,?,?,?,?)').join(',')}
            ON CONFLICT(uniqueId) DO UPDATE SET name=excluded.name, fatherName=excluded.fatherName, committeeName=excluded.committeeName,
              gender=COALESCE(NULLIF(excluded.gender, ''), gender)`,
      args: part.flatMap((m) => [m.uniqueId, m.name, m.fatherName, m.committeeName, m.gender]),
    });
  }
  created.forEach((c, i) => stmts.push({ sql: `INSERT INTO committees (committeeName, password) VALUES (?, ?)`, args: [c.committeeName, hashes[i]] }));
  stmts.push(BUMP, BUMP_MEMBERS);
  await db().batch(stmts, 'write'); // all or nothing
  return created;
}

// ── Excel export ──
export async function exportXlsx(filters) {
  const data = await live(), s = summary(data, filters.date), r = records(data, filters, 100000);
  const wb = new (await excel()).Workbook();
  const head = (ws) => { ws.getRow(1).font = { bold: true }; ws.views = [{ state: 'frozen', ySplit: 1 }]; };
  const a = wb.addWorksheet('Headcount');
  a.columns = [{ header: 'Committee', width: 30 }, { header: 'Unique headcount', width: 18 }, { header: 'Members on list', width: 18 }];
  const list = filters.committee ? s.committees.filter((c) => c.committeeName.toLowerCase() === filters.committee.toLowerCase()) : s.committees;
  list.forEach((c) => a.addRow([c.committeeName, c.uniqueHeadcount, c.registered]));
  a.addRow(['Total', list.reduce((t, c) => t + c.uniqueHeadcount, 0), list.reduce((t, c) => t + c.registered, 0)]).font = { bold: true };
  head(a);
  const b = wb.addWorksheet('Activity log');
  b.columns = [['S.No', 8], ['Date', 12], ['Time', 10], ['Unique ID', 16], ['Name', 28], ['Father name', 28], ['Gender', 10], ['Committee', 22], ['Operator', 18], ['On member list', 15], ['Device ID', 20]]
    .map(([header, width]) => ({ header, width }));
  r.rows.slice().reverse().forEach((x) => b.addRow([x.sNo, x.date, x.time, x.uniqueId, x.name, x.fatherName, x.gender, x.committeeName, x.operator, x.listed ? 'Yes' : 'No', x.deviceId]));
  b.autoFilter = { from: 'A1', to: 'K1' };
  head(b);
  return Buffer.from(await wb.xlsx.writeBuffer());
}
