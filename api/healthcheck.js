import { db, requireAuth } from './_lib.js';

// Read-only database health report. Admin login required.
export default async function handler(req, res) {
  if (!requireAuth(req, res)) return;
  res.setHeader('Cache-Control', 'no-store');

  const out = { result: 'OK', checked_at: new Date().toISOString(), checks: {} };
  const c = out.checks;
  c.env_url_present = !!process.env.TURSO_URL;
  c.env_token_present = !!process.env.TURSO_TOKEN;

  try {
    const database = db();
    const t0 = Date.now();
    await database.execute('SELECT 1');
    c.connect_ms = Date.now() - t0;

    const probe = async (sql, pick) => {
      const s = Date.now();
      try {
        const r = await database.execute(sql);
        return { value: pick(r.rows), ms: Date.now() - s };
      } catch (e) {
        out.result = 'CONNECTED, BUT SOME QUERIES FAILED';
        return { error: String(e.message || e), ms: Date.now() - s };
      }
    };
    const first = (rows) => (rows.length ? Object.values(rows[0])[0] : null);

    const tables = ['leads', 'pageviews', 'events', 'sessions'];
    const counts = await Promise.all(tables.map((t) => probe(`SELECT COUNT(*) AS v FROM ${t}`, first)));
    c.row_counts = Object.fromEntries(tables.map((t, i) => [t, counts[i]]));
    c.latest_lead_ref = await probe('SELECT ref AS v FROM leads ORDER BY id DESC LIMIT 1', first);
    c.latest_pageview = await probe('SELECT MAX(ts) AS v FROM pageviews', (rows) => {
      const v = first(rows);
      return v ? new Date(Number(v)).toISOString() : null;
    });
    c.indexes = await probe(
      "SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'idx_%'",
      (rows) => rows.map((r) => r.name)
    );
    return res.status(200).json(out);
  } catch (e) {
    out.result = 'DB CONNECTION FAILED';
    c.error = String(e.message || e);
    return res.status(500).json(out);
  }
}
