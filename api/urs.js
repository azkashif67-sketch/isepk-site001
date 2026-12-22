// ───────────────────────────────────────────────────────────
//  URS Volunteer Attendance API: https://isepk.com.pk/api/urs/...
//  One function serves every route (vercel.json rewrites
//  /api/urs/<route> here as ?route=<route>).
//
//  Android app (X-API-Key header on all):
//    GET  members · POST attendance · POST committee/login · GET admin/summary
//    POST device/heartbeat · GET admin/devices
//  Web portal at /urs (session cookie): everything under web/
// ───────────────────────────────────────────────────────────
import { db } from './_lib.js';
import {
  HttpError, BUMP, clean, clearSession, env, exportXlsx, getSession, hashPassword, headcount, listDevices,
  loginAdmin, loginCommittee, makePassword, parseMembers, ready, records, requireApiKey, requireSession, saveDevice, saveMembers,
  setSession, summary, version,
} from './_urs.js';

async function rawBody(req) {
  if (Buffer.isBuffer(req.body)) return req.body;
  if (typeof req.body === 'string') return Buffer.from(req.body, 'utf8');
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return Buffer.concat(chunks);
}
async function json(req) {
  let b;
  try { b = req.body; if (typeof b === 'string' || Buffer.isBuffer(b)) b = JSON.parse(b.toString()); }
  catch { throw new HttpError(400, 'Body is not valid JSON'); }
  if (!b || typeof b !== 'object' || Array.isArray(b)) throw new HttpError(400, 'Send a JSON object with Content-Type: application/json');
  return b;
}

function filters(q) {
  return { date: clean(q.date, 10), committee: clean(q.committee), operator: clean(q.operator), q: clean(q.q, 80) };
}

function realDate(s) {
  const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(s);
  if (!m) return false;
  const d = new Date(Date.UTC(+m[3], +m[2] - 1, +m[1]));
  return d.getUTCDate() === +m[1] && d.getUTCMonth() === +m[2] - 1;
}

const routes = {
  // ── Android app ──
  'GET members': async (req, res) => {
    requireApiKey(req); await ready();
    const r = await db().execute(`SELECT uniqueId, name, fatherName, committeeName FROM members ORDER BY committeeName, name`);
    res.json(r.rows.map((m) => ({ uniqueId: m.uniqueId, name: m.name, fatherName: m.fatherName, committeeName: m.committeeName })));
  },

  'POST attendance': async (req, res) => {
    requireApiKey(req); await ready();
    const b = await json(req);
    const x = {
      uniqueId: clean(b.uniqueId, 64), date: clean(b.date, 10), time: clean(b.time, 8), name: clean(b.name),
      fatherName: clean(b.fatherName), committeeName: clean(b.committeeName), operator: clean(b.operator),
    };
    if (!x.uniqueId) throw new HttpError(400, 'uniqueId is required');
    if (!realDate(x.date)) throw new HttpError(400, 'date must be dd/MM/yyyy');
    if (!/^([01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(x.time)) throw new HttpError(400, 'time must be HH:mm:ss (24-hour)');
    const sNo = Number.isInteger(Number(b.sNo)) && b.sNo !== null && b.sNo !== '' && b.sNo !== undefined ? Number(b.sNo) : null;
    await db().execute({
      // Blank details are filled from the member list; committee spelling follows the committees table
      sql: `INSERT INTO attendance_records (sNo, date, time, uniqueId, name, fatherName, committeeName, operator, createdAt)
            VALUES (?, ?, ?, ?,
              COALESCE(NULLIF(?, ''), (SELECT name FROM members WHERE uniqueId = ?), ''),
              COALESCE(NULLIF(?, ''), (SELECT fatherName FROM members WHERE uniqueId = ?), ''),
              COALESCE((SELECT committeeName FROM committees WHERE committeeName = ?), NULLIF(?, ''), (SELECT committeeName FROM members WHERE uniqueId = ?), ''),
              ?, ?)
            ON CONFLICT(uniqueId, date, time, operator) DO NOTHING`,
      args: [sNo, x.date, x.time, x.uniqueId, x.name, x.uniqueId, x.fatherName, x.uniqueId,
        x.committeeName, x.committeeName, x.uniqueId, x.operator, new Date().toISOString()],
    });
    res.json({ status: 'success' });
  },

  'POST committee/login': async (req, res) => {
    requireApiKey(req); await ready();
    const b = await json(req);
    const c = await loginCommittee(req, b.committeeName, b.password);
    const [n, r] = await Promise.all([headcount(c.committeeName), records({ committee: c.committeeName }, 10000)]);
    res.json({ status: 'success', committeeName: c.committeeName, uniqueHeadcount: n, records: r.rows.map(({ listed, ...x }) => x) });
  },

  'GET admin/summary': async (req, res) => {
    requireApiKey(req); await ready();
    const s = await summary(clean(req.query.date, 10));
    res.json({ grandTotal: s.grandTotal, committees: s.committees.map(({ committeeName, uniqueHeadcount }) => ({ committeeName, uniqueHeadcount })) });
  },

  'POST device/heartbeat': async (req, res) => {
    requireApiKey(req); await ready();
    await saveDevice(await json(req));
    res.json({ status: 'success' });
  },

  'GET admin/devices': async (req, res) => {
    requireApiKey(req); await ready();
    res.json(await listDevices());
  },

  // ── Web portal ──
  'GET web/me': async (req, res) => {
    await ready();
    const s = await getSession(req);
    res.json(s ? { role: s.role, committee: s.committee || null } : { role: null });
  },
  'GET web/committees': async (req, res) => { // names for the login menu
    await ready();
    const r = await db().execute(`SELECT committeeName FROM committees ORDER BY committeeName`);
    res.json(r.rows.map((c) => c.committeeName));
  },
  'POST web/login': async (req, res) => {
    await ready();
    const b = await json(req);
    if (b.role === 'admin') {
      await loginAdmin(req, String(b.password ?? '').trim());
      setSession(res, { role: 'admin' }, env('URS_ADMIN_PASSWORD'));
      return res.json({ role: 'admin', committee: null });
    }
    const c = await loginCommittee(req, b.committeeName, b.password);
    setSession(res, { role: 'committee', committee: c.committeeName }, c.password);
    res.json({ role: 'committee', committee: c.committeeName });
  },
  'POST web/logout': async (req, res) => { clearSession(res); res.json({ status: 'success' }); },

  'GET web/data': async (req, res) => {
    await ready();
    const s = await requireSession(req);
    const v = await version();
    if (req.query.v === v) return res.json({ unchanged: true, v });
    const f = filters(req.query);
    if (s.role !== 'admin') f.committee = s.committee; // a committee can only ever see itself
    const page = Math.max(0, parseInt(req.query.page, 10) || 0);
    const scope = s.role === 'admin' ? '' : ` WHERE uniqueId IN (SELECT uniqueId FROM members WHERE committeeName = ?)
      OR (committeeName = ? AND uniqueId NOT IN (SELECT uniqueId FROM members))`;
    const args = s.role === 'admin' ? [] : [s.committee, s.committee];
    const [sum, rec, opts] = await Promise.all([
      summary(f.date), records(f, 100, page * 100),
      db().batch([
        { sql: `SELECT DISTINCT date FROM attendance_records${scope}`, args },
        { sql: `SELECT DISTINCT operator FROM attendance_records${scope} ORDER BY operator`, args },
      ], 'read'),
    ]);
    const key = (d) => d.split('/').reverse().join('');
    const out = {
      v, page, total: rec.total, records: rec.rows,
      dates: opts[0].rows.map((r) => r.date).sort((a, b) => key(b).localeCompare(key(a))),
      operators: opts[1].rows.map((r) => r.operator).filter(Boolean),
    };
    if (s.role === 'admin') { out.grandTotal = sum.grandTotal; out.committees = sum.committees; }
    else {
      const own = sum.committees.find((c) => c.committeeName.toLowerCase() === s.committee.toLowerCase());
      out.uniqueHeadcount = own ? own.uniqueHeadcount : 0; out.registered = own ? own.registered : 0;
    }
    res.json(out);
  },
  'GET web/export': async (req, res) => {
    await ready(); await requireSession(req, 'admin');
    const buf = await exportXlsx(filters(req.query));
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="URS-attendance-${new Date(Date.now() + 5 * 3600e3).toISOString().slice(0, 10)}.xlsx"`);
    res.status(200).send(buf);
  },
  'POST web/upload': async (req, res) => {
    await ready(); await requireSession(req, 'admin');
    const { members, skipped, duplicates } = await parseMembers(await rawBody(req));
    const created = await saveMembers(members);
    const t = await db().execute(`SELECT COUNT(*) AS n FROM members`);
    res.json({ status: 'success', saved: members.length, totalMembers: Number(t.rows[0].n), duplicates, skippedCount: skipped.length, skipped: skipped.slice(0, 20), newCommittees: created });
  },
  'POST web/committee': async (req, res) => { // add a committee, or set a new password for one
    await ready(); await requireSession(req, 'admin');
    const b = await json(req);
    const name = clean(b.committeeName, 80), password = String(b.password ?? '').trim() || makePassword();
    if (!name) throw new HttpError(400, 'Committee name is required');
    if (password.length < 8) throw new HttpError(400, 'Use at least 8 characters for the password');
    await db().batch([{
      sql: `INSERT INTO committees (committeeName, password) VALUES (?, ?) ON CONFLICT(committeeName) DO UPDATE SET password = excluded.password`,
      args: [name, await hashPassword(password)],
    }, BUMP], 'write');
    res.json({ status: 'success', committeeName: name, password });
  },
  'POST web/committee/delete': async (req, res) => {
    await ready(); await requireSession(req, 'admin');
    const name = clean((await json(req)).committeeName, 80);
    const r = await db().execute({ sql: `SELECT COUNT(*) AS n FROM members WHERE committeeName = ?`, args: [name] });
    if (Number(r.rows[0].n)) throw new HttpError(409, `${name} still has ${r.rows[0].n} members on the list`);
    await db().batch([{ sql: `DELETE FROM committees WHERE committeeName = ?`, args: [name] }, BUMP], 'write');
    res.json({ status: 'success' });
  },
  'GET web/devices': async (req, res) => {
    await ready(); await requireSession(req, 'admin');
    const now = Date.now();
    // Judged on the server's clock, so a wrong clock on the viewer's PC doesn't matter
    res.json((await listDevices()).map((d) => {
      const ago = Math.max(0, Math.round((now - Date.parse(d.lastActiveAt)) / 1000));
      return { ...d, secondsAgo: ago, online: ago <= 300 };
    }));
  },
  'POST web/reset': async (req, res) => { // clears members, scans and phones; committees and their passwords stay
    await ready(); await requireSession(req, 'admin');
    try { await loginAdmin(req, String((await json(req)).password ?? '').trim()); }
    catch (e) { if (e.status === 401) e.status = 403; throw e; } // 401 would read as "session ended"
    const [m, a, d] = await db().batch([`DELETE FROM members`, `DELETE FROM attendance_records`, `DELETE FROM devices`, BUMP], 'write');
    res.json({ status: 'success', membersDeleted: m.rowsAffected, recordsDeleted: a.rowsAffected, devicesDeleted: d.rowsAffected });
  },
  'POST web/record/delete': async (req, res) => { // e.g. remove a test scan
    await ready(); await requireSession(req, 'admin');
    const id = Number((await json(req)).id);
    if (!Number.isInteger(id)) throw new HttpError(400, 'id is required');
    await db().batch([{ sql: `DELETE FROM attendance_records WHERE id = ?`, args: [id] }, BUMP], 'write');
    res.json({ status: 'success' });
  },
};

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const route = String(req.query.route || '').replace(/^\/+|\/+$/g, '');
  try {
    const fn = routes[`${req.method} ${route}`];
    if (!fn) {
      const known = Object.keys(routes).some((k) => k.split(' ')[1] === route);
      throw new HttpError(known ? 405 : 404, known ? 'Method not allowed' : 'Not found');
    }
    await fn(req, res);
  } catch (e) {
    if (e instanceof HttpError) return res.status(e.status).json({ status: 'error', error: e.message });
    console.error('urs error:', route, e);
    res.status(500).json({ status: 'error', error: 'Server error. Please try again.' });
  }
}
