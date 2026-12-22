// ───────────────────────────────────────────────────────────
//  URS Volunteer Attendance: shared helpers (db schema, auth,
//  member-list parsing, headcount queries). Used by api/urs.js.
//  No secrets in this file: the repo is public. Everything
//  sensitive comes from environment variables.
// ───────────────────────────────────────────────────────────
import crypto from 'crypto';
import { promisify } from 'util';
import ExcelJS from 'exceljs';
import { db } from './_lib.js';

const scrypt = promisify(crypto.scrypt);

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

// ── Schema ──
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
      `INSERT OR IGNORE INTO urs_meta (k, v) VALUES ('rev', 0)`,
      `CREATE TABLE IF NOT EXISTS urs_login_attempts (k TEXT NOT NULL, ts INTEGER NOT NULL)`,
      `CREATE INDEX IF NOT EXISTS idx_urs_attempts ON urs_login_attempts(k, ts)`,
    ], 'write').catch((e) => { _ready = null; throw e; });
  }
  return _ready;
}

export const BUMP = `UPDATE urs_meta SET v = v + 1 WHERE k = 'rev'`;

// Cheap change marker, so idle dashboards don't re-read every record
export async function version() {
  const r = await db().execute(
    `SELECT (SELECT COALESCE(MAX(id),0) FROM attendance_records) AS a, (SELECT v FROM urs_meta WHERE k='rev') AS b`);
  return `${r.rows[0].a}-${r.rows[0].b}`;
}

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
    const r = await db().execute({ sql: `SELECT committeeName, password FROM committees WHERE committeeName = ?`, args: [name] });
    row = r.rows[0];
    return (await checkPassword(pw, row ? row.password : DUMMY)) && !!row;
  });
  if (!ok) throw new HttpError(401, 'Wrong committee name or password');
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
  const r = await db().execute({ sql: `SELECT password FROM committees WHERE committeeName = ?`, args: [s.committee] });
  return r.rows[0] && s.fp === fingerprint(r.rows[0].password) ? s : null;
}
export async function requireSession(req, role) {
  const s = await getSession(req);
  if (!s) throw new HttpError(401, 'Please log in');
  if (role && s.role !== role) throw new HttpError(403, 'Not allowed');
  return s;
}

// ── Headcounts ──
// Each person belongs to ONE committee: the one in the member list, or, if they
// are not on the list, the one on their latest scan. Committee totals therefore
// always add up to the grand total.
const EFF = `WITH latest AS (
    SELECT uniqueId AS uid, committeeName AS cn, MAX(id) AS mid FROM attendance_records GROUP BY uniqueId
  ), eff AS (
    SELECT r.id, r.sNo, r.date, r.time, r.uniqueId, r.name, r.fatherName, r.operator, r.createdAt,
           COALESCE(m.committeeName, NULLIF(l.cn, ''), 'Unassigned') AS committeeName,
           m.uniqueId IS NOT NULL AS listed
    FROM attendance_records r JOIN latest l ON l.uid = r.uniqueId
    LEFT JOIN members m ON m.uniqueId = r.uniqueId
  ) `;

function where(f) {
  const w = [], a = [];
  if (f.committee) { w.push(`committeeName = ? COLLATE NOCASE`); a.push(f.committee); }
  if (f.date) { w.push(`date = ?`); a.push(f.date); }
  if (f.operator) { w.push(`operator = ? COLLATE NOCASE`); a.push(f.operator); }
  if (f.q) {
    const like = `%${f.q.replace(/[\\%_]/g, '\\$&')}%`;
    w.push(`(name LIKE ? ESCAPE '\\' OR uniqueId LIKE ? ESCAPE '\\' OR fatherName LIKE ? ESCAPE '\\')`);
    a.push(like, like, like);
  }
  return { sql: w.length ? ` WHERE ${w.join(' AND ')}` : '', args: a };
}

export async function summary(date) {
  const w = where({ date });
  const [counts, registered, all] = await db().batch([
    { sql: `${EFF} SELECT committeeName, COUNT(DISTINCT uniqueId) AS n FROM eff${w.sql} GROUP BY committeeName COLLATE NOCASE`, args: w.args },
    `SELECT committeeName, COUNT(*) AS n FROM members GROUP BY committeeName`,
    `SELECT committeeName FROM committees`,
  ], 'read');
  const map = new Map();
  const slot = (name) => {
    const k = name.toLowerCase();
    if (!map.has(k)) map.set(k, { committeeName: name, uniqueHeadcount: 0, registered: 0 });
    return map.get(k);
  };
  all.rows.forEach((r) => slot(r.committeeName));
  registered.rows.forEach((r) => { slot(r.committeeName).registered = Number(r.n); });
  counts.rows.forEach((r) => { slot(r.committeeName).uniqueHeadcount = Number(r.n); });
  const committees = [...map.values()].sort((a, b) => a.committeeName.localeCompare(b.committeeName));
  return { grandTotal: committees.reduce((t, c) => t + c.uniqueHeadcount, 0), committees };
}

export async function headcount(committee, date) {
  const w = where({ committee, date });
  const r = await db().execute({ sql: `${EFF} SELECT COUNT(DISTINCT uniqueId) AS n FROM eff${w.sql}`, args: w.args });
  return Number(r.rows[0].n);
}

export async function records(filters, limit, offset = 0) {
  const w = where(filters);
  const [rows, total] = await db().batch([
    { sql: `${EFF} SELECT * FROM eff${w.sql} ORDER BY id DESC LIMIT ? OFFSET ?`, args: [...w.args, limit, offset] },
    { sql: `${EFF} SELECT COUNT(*) AS n FROM eff${w.sql}`, args: w.args },
  ], 'read');
  return {
    total: Number(total.rows[0].n),
    rows: rows.rows.map((r) => ({
      id: Number(r.id), sNo: r.sNo === null ? null : Number(r.sNo), date: r.date, time: r.time,
      uniqueId: r.uniqueId, name: r.name, fatherName: r.fatherName, committeeName: r.committeeName,
      operator: r.operator, createdAt: r.createdAt, listed: !!r.listed,
    })),
  };
}

// ── Phones running the app ──
const DEVICE_COLS = ['deviceId', 'deviceModel', 'androidVersion', 'appVersion', 'operatorName', 'committeeName', 'totalScansOnDevice', 'pendingSyncCount', 'lastActiveAt'];
export async function saveDevice(b) {
  const deviceId = clean(b.deviceId, 64);
  if (!deviceId) throw new HttpError(400, 'deviceId is required');
  const count = (k) => {
    const n = Number(b[k] ?? 0);
    if (!Number.isInteger(n) || n < 0) throw new HttpError(400, `${k} must be a whole number, 0 or more`);
    return n;
  };
  await db().execute({
    sql: `INSERT INTO devices (${DEVICE_COLS.join(', ')}) VALUES (${DEVICE_COLS.map(() => '?').join(', ')})
          ON CONFLICT(deviceId) DO UPDATE SET ${DEVICE_COLS.slice(1).map((c) => `${c} = excluded.${c}`).join(', ')}`,
    args: [deviceId, clean(b.deviceModel, 100), clean(b.androidVersion, 20), clean(b.appVersion, 20), clean(b.operatorName),
      clean(b.committeeName), count('totalScansOnDevice'), count('pendingSyncCount'), new Date().toISOString()],
  });
}
export async function listDevices() {
  const r = await db().execute(`SELECT ${DEVICE_COLS.join(', ')} FROM devices ORDER BY lastActiveAt DESC`);
  return r.rows.map((d) => Object.fromEntries(DEVICE_COLS.map((c) => [c, typeof d[c] === 'bigint' ? Number(d[c]) : d[c]])));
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
};

export async function parseMembers(buf) {
  if (!buf || !buf.length) throw new HttpError(400, 'The file is empty');
  let rows;
  if (buf[0] === 0x50 && buf[1] === 0x4b) {
    const wb = new ExcelJS.Workbook();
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
    if (Object.values(found).every((n) => n >= 0)) { idx = found; at = i; }
  }
  if (!idx) throw new HttpError(400, 'Columns not found. The sheet needs: UniqueID, Name, FatherName, CommitteeName');

  const members = new Map(), skipped = []; let duplicates = 0;
  for (let i = at + 1; i < rows.length; i++) {
    const m = Object.fromEntries(Object.entries(idx).map(([k, n]) => [k, clean(rows[i][n])]));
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
      sql: `INSERT INTO members (uniqueId, name, fatherName, committeeName) VALUES ${part.map(() => '(?,?,?,?)').join(',')}
            ON CONFLICT(uniqueId) DO UPDATE SET name=excluded.name, fatherName=excluded.fatherName, committeeName=excluded.committeeName`,
      args: part.flatMap((m) => [m.uniqueId, m.name, m.fatherName, m.committeeName]),
    });
  }
  created.forEach((c, i) => stmts.push({ sql: `INSERT INTO committees (committeeName, password) VALUES (?, ?)`, args: [c.committeeName, hashes[i]] }));
  stmts.push(BUMP);
  await db().batch(stmts, 'write'); // all or nothing
  return created;
}

// ── Excel export ──
export async function exportXlsx(filters) {
  const [s, r] = await Promise.all([summary(filters.date), records(filters, 100000)]);
  const wb = new ExcelJS.Workbook();
  const head = (ws) => { ws.getRow(1).font = { bold: true }; ws.views = [{ state: 'frozen', ySplit: 1 }]; };
  const a = wb.addWorksheet('Headcount');
  a.columns = [{ header: 'Committee', width: 30 }, { header: 'Unique headcount', width: 18 }, { header: 'Members on list', width: 18 }];
  const list = filters.committee ? s.committees.filter((c) => c.committeeName.toLowerCase() === filters.committee.toLowerCase()) : s.committees;
  list.forEach((c) => a.addRow([c.committeeName, c.uniqueHeadcount, c.registered]));
  a.addRow(['Total', list.reduce((t, c) => t + c.uniqueHeadcount, 0), list.reduce((t, c) => t + c.registered, 0)]).font = { bold: true };
  head(a);
  const b = wb.addWorksheet('Activity log');
  b.columns = [['S.No', 8], ['Date', 12], ['Time', 10], ['Unique ID', 16], ['Name', 28], ['Father name', 28], ['Committee', 22], ['Operator', 18], ['On member list', 15]]
    .map(([header, width]) => ({ header, width }));
  r.rows.slice().reverse().forEach((x) => b.addRow([x.sNo, x.date, x.time, x.uniqueId, x.name, x.fatherName, x.committeeName, x.operator, x.listed ? 'Yes' : 'No']));
  b.autoFilter = { from: 'A1', to: 'I1' };
  head(b);
  return Buffer.from(await wb.xlsx.writeBuffer());
}
