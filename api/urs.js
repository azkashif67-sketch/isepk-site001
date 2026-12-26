// ───────────────────────────────────────────────────────────
//  URS Volunteer Attendance API: https://isepk.com.pk/api/urs/...
//  One function serves every route (vercel.json rewrites
//  /api/urs/<route> here as ?route=<route>).
//
//  Android app (X-API-Key header on all):
//    GET  members · POST attendance · POST attendance/batch · POST committee/login · GET admin/summary
//    POST photo-checkin
//    POST device/heartbeat · GET admin/devices · GET admin/device-scans?deviceId=
//  Web portal at /urs (session cookie): everything under web/
// ───────────────────────────────────────────────────────────
import { db } from './_lib.js';
import {
  HttpError, BUMP, broadcast, checkDevice, clean, cleanGender, clearAlert, clearSession, decodePhoto, deviceScans, env, exportXlsx, getSession, hashPassword, headcount,
  listDevices, live, logLogin, loginAdmin, loginCommittee, makePassword, monitor, parseMembers, photos, photoVersion, readPhoto, ready, records,
  requireApiKey, requireSession, resetAll, saveDevice, saveMembers, setBlocked, setLabel, setSession, summary, versionOf,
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

const MAX_BATCH = 2000;

function checkWhoWhen(x) {
  if (!x.uniqueId) throw new HttpError(400, 'uniqueId is required');
  if (!realDate(x.date)) throw new HttpError(400, 'date must be dd/MM/yyyy');
  if (!/^([01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(x.time)) throw new HttpError(400, 'time must be HH:mm:ss (24-hour)');
}

// Checks one scan from the app and returns the statement that stores it
function scan(b) {
  const x = {
    uniqueId: clean(b.uniqueId, 64), date: clean(b.date, 10), time: clean(b.time, 8), name: clean(b.name),
    fatherName: clean(b.fatherName), gender: cleanGender(b.gender), committeeName: clean(b.committeeName),
    operator: clean(b.operator), deviceId: clean(b.deviceId, 64),
  };
  checkWhoWhen(x);
  const sNo = Number.isInteger(Number(b.sNo)) && b.sNo !== null && b.sNo !== '' && b.sNo !== undefined ? Number(b.sNo) : null;
  return {
    // Blank details are filled from the member list; committee spelling follows the committees table
    sql: `INSERT INTO attendance_records (sNo, date, time, uniqueId, name, fatherName, gender, committeeName, operator, createdAt, deviceId)
          VALUES (?, ?, ?, ?,
            COALESCE(NULLIF(?, ''), (SELECT name FROM members WHERE uniqueId = ?), ''),
            COALESCE(NULLIF(?, ''), (SELECT fatherName FROM members WHERE uniqueId = ?), ''),
            COALESCE(NULLIF(?, ''), (SELECT gender FROM members WHERE uniqueId = ?), ''),
            COALESCE((SELECT committeeName FROM committees WHERE committeeName = ?), NULLIF(?, ''), (SELECT committeeName FROM members WHERE uniqueId = ?), ''),
            ?, ?, ?)
          ON CONFLICT(uniqueId, date, time, operator) DO NOTHING`,
    args: [sNo, x.date, x.time, x.uniqueId, x.name, x.uniqueId, x.fatherName, x.uniqueId, x.gender, x.uniqueId,
      x.committeeName, x.committeeName, x.uniqueId, x.operator, new Date().toISOString(), x.deviceId],
  };
}

const routes = {
  // ── Android app ──
  'GET members': async (req, res) => {
    requireApiKey(req); await ready();
    res.json([...(await live()).members.values()]);
  },

  'POST attendance': async (req, res) => {
    requireApiKey(req); await ready();
    await db().execute(scan(await json(req)));
    res.json({ status: 'success' });
  },

  // Scans queued while a phone was offline. Safe to send twice: known scans are skipped.
  // A bad record is reported and left out, so it can't hold up the rest of the queue.
  'POST attendance/batch': async (req, res) => {
    requireApiKey(req); await ready();
    const b = await json(req);
    if (!Array.isArray(b.records)) throw new HttpError(400, 'records must be a list of scans');
    if (b.records.length > MAX_BATCH) throw new HttpError(400, `Send at most ${MAX_BATCH} records at a time`);
    const good = [], rejected = [];
    b.records.forEach((x, index) => {
      try {
        if (!x || typeof x !== 'object' || Array.isArray(x)) throw new HttpError(400, 'record must be an object');
        good.push(scan({ ...x, deviceId: x.deviceId || b.deviceId }));
      } catch (e) {
        if (!(e instanceof HttpError)) throw e;
        rejected.push({ index, uniqueId: clean(x?.uniqueId, 64), error: e.message });
      }
    });
    let saved = 0;
    for (let i = 0; i < good.length; i += 250) {
      const done = await db().batch(good.slice(i, i + 250), 'write');
      saved += done.reduce((n, d) => n + d.rowsAffected, 0);
    }
    res.json({ status: 'success', received: b.records.length, saved, duplicates: good.length - saved, rejected });
  },

  // A photo taken at check-in. It doesn't count as attendance: the scan is sent separately.
  // Safe to send twice. Only a logged-in admin can view it; the API key can't read photos back.
  'POST photo-checkin': async (req, res) => {
    requireApiKey(req); await ready();
    const b = await json(req);
    const x = { uniqueId: clean(b.uniqueId, 64), date: clean(b.date, 10), time: clean(b.time, 8) };
    checkWhoWhen(x);
    const { data, mime } = decodePhoto(b.photoBase64);
    await db().execute({
      sql: `INSERT INTO checkin_photos (uniqueId, name, committeeName, date, time, operator, deviceId, createdAt, mime, bytes, photo)
            VALUES (?, COALESCE(NULLIF(?, ''), (SELECT name FROM members WHERE uniqueId = ?), ''),
              COALESCE((SELECT committeeName FROM committees WHERE committeeName = ?), NULLIF(?, ''), (SELECT committeeName FROM members WHERE uniqueId = ?), ''),
              ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(uniqueId, date, time, operator) DO NOTHING`,
      args: [x.uniqueId, clean(b.name), x.uniqueId, clean(b.committeeName), clean(b.committeeName), x.uniqueId,
        x.date, x.time, clean(b.operator), clean(b.deviceId, 64), new Date().toISOString(), mime, data.length, data],
    });
    res.json({ status: 'success' });
  },

  'POST committee/login': async (req, res) => {
    requireApiKey(req); await ready();
    const b = await json(req);
    const phone = clean(b.deviceId || req.headers['x-device-id'], 64);
    await checkDevice(phone); // optional: lets a blocked phone be refused here too
    const c = await loginCommittee(req, b.committeeName, b.password);
    await logLogin(c.committeeName, 'App', phone);
    const s = await live(), r = records(s, { committee: c.committeeName }, 10000);
    res.json({ status: 'success', committeeName: c.committeeName, uniqueHeadcount: headcount(s, c.committeeName).uniqueHeadcount, records: r.rows.map(({ listed, deviceId, ...x }) => x) });
  },

  'GET admin/summary': async (req, res) => {
    requireApiKey(req); await ready();
    const s = summary(await live(), clean(req.query.date, 10));
    res.json({ grandTotal: s.grandTotal, committees: s.committees.map(({ committeeName, uniqueHeadcount }) => ({ committeeName, uniqueHeadcount })) });
  },

  'POST device/heartbeat': async (req, res) => {
    requireApiKey(req); await ready();
    res.json(await saveDevice(await json(req)));
  },

  'GET admin/devices': async (req, res) => {
    requireApiKey(req); await ready();
    res.json(await listDevices());
  },

  'GET admin/device-scans': async (req, res) => {
    requireApiKey(req); await ready();
    res.json(await deviceScans(clean(req.query.deviceId, 64), 10000));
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
    await logLogin(c.committeeName, 'Website');
    setSession(res, { role: 'committee', committee: c.committeeName }, c.password);
    res.json({ role: 'committee', committee: c.committeeName });
  },
  'POST web/logout': async (req, res) => { clearSession(res); res.json({ status: 'success' }); },

  'GET web/data': async (req, res) => {
    await ready();
    const s = await requireSession(req);
    const now = await live(), v = versionOf(now);
    if (req.query.v === v) return res.json({ unchanged: true, v });
    const f = filters(req.query);
    if (s.role !== 'admin') { f.committee = s.committee; f.locked = true; } // a committee can only ever see itself
    const page = Math.max(0, parseInt(req.query.page, 10) || 0);
    const r = records(now, f, 100, page * 100);
    const out = { v, page, total: r.total, records: r.rows, dates: r.dates, operators: r.operators };
    if (s.role === 'admin') Object.assign(out, summary(now, f.date));
    else {
      const own = headcount(now, s.committee, f.date);
      out.uniqueHeadcount = own.uniqueHeadcount; out.registered = own.registered;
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
    res.json({ status: 'success', saved: members.length, totalMembers: Number(t.rows[0].n), duplicates, genderMissing: members.filter((m) => !m.gender).length, skippedCount: skipped.length, skipped: skipped.slice(0, 20), newCommittees: created });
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
    res.json(await monitor());
  },
  'POST web/device/label': async (req, res) => {
    await ready(); await requireSession(req, 'admin');
    const b = await json(req);
    await setLabel(clean(b.deviceId, 64), clean(b.deviceLabel, 40));
    res.json({ status: 'success' });
  },
  'GET web/device/scans': async (req, res) => {
    await ready(); await requireSession(req, 'admin');
    res.json(await deviceScans(clean(req.query.deviceId, 64), 5000));
  },
  'POST web/broadcast': async (req, res) => {
    await ready(); await requireSession(req, 'admin');
    const b = await json(req);
    await broadcast(clean(b.message, 300), clean(b.messageUrdu, 300), clean(b.target, 20) || 'all', clean(b.value, 80));
    res.json({ status: 'success' });
  },
  'POST web/broadcast/clear': async (req, res) => {
    await ready(); await requireSession(req, 'admin');
    await clearAlert(Number((await json(req)).id) || 0);
    res.json({ status: 'success' });
  },
  'POST web/device/block': async (req, res) => {
    await ready(); await requireSession(req, 'admin');
    const b = await json(req);
    await setBlocked('device', clean(b.deviceId, 64), b.blocked);
    res.json({ status: 'success', isBlocked: b.blocked });
  },
  'POST web/committee/block': async (req, res) => { // also signs that committee out of the website
    await ready(); await requireSession(req, 'admin');
    const b = await json(req);
    await setBlocked('committee', clean(b.committeeName, 80), b.blocked);
    res.json({ status: 'success', isBlocked: b.blocked });
  },
  'GET web/photos': async (req, res) => {
    await ready(); await requireSession(req, 'admin');
    const s = await live(), v = photoVersion(s);
    if (req.query.v === v) return res.json({ unchanged: true, v });
    const page = Math.max(0, parseInt(req.query.page, 10) || 0);
    res.json({ v, page, ...photos(s, filters(req.query), 48, page * 48) });
  },
  'GET web/photo': async (req, res) => {
    await ready(); await requireSession(req, 'admin');
    const { mime, data } = await readPhoto(Number(req.query.id) || 0);
    res.setHeader('Content-Type', mime);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, max-age=3600'); // this browser only, never a shared cache
    res.status(200).send(data);
  },
  'POST web/photo/delete': async (req, res) => {
    await ready(); await requireSession(req, 'admin');
    await db().batch([{ sql: `DELETE FROM checkin_photos WHERE id = ?`, args: [Number((await json(req)).id) || 0] }, BUMP], 'write');
    res.json({ status: 'success' });
  },
  'POST web/reset': async (req, res) => { // clears members, scans, photos, phones and the audit log; committees and their passwords stay
    await ready(); await requireSession(req, 'admin');
    try { await loginAdmin(req, String((await json(req)).password ?? '').trim()); }
    catch (e) { if (e.status === 401) e.status = 403; throw e; } // 401 would read as "session ended"
    res.json({ status: 'success', ...(await resetAll()) });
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
