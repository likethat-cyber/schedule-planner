/* Shared store for the Rehearsal Planner: a Cloudflare Pages Function backed by one D1 table.
   Needs a D1 database bound to the Pages project under the variable name DB. The table is created on first use. */
const COLS = new Set(['people', 'productions', 'plan']);
const ID = /^[A-Za-z0-9_-]{1,80}$/;
const MAX = 1500000;
let ready = null;

const json = (o, status = 200) =>
  new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
const asDoc = r => ({ col: r.col, id: r.id, data: JSON.parse(r.data), rev: r.rev });

function schema(db) {
  if (!ready) {
    ready = db
      .prepare('CREATE TABLE IF NOT EXISTS docs (col TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, rev INTEGER NOT NULL DEFAULT 1, updated INTEGER NOT NULL, PRIMARY KEY (col, id))')
      .run();
  }
  return ready;
}

export async function onRequest({ request, env }) {
  if (!env.DB) return json({ error: 'no_db' }, 503);
  try { await schema(env.DB); } catch (e) { ready = null; return json({ error: 'db_error' }, 500); }

  const url = new URL(request.url);
  const parts = url.pathname.replace(/^\/api\/?/, '').split('/').filter(Boolean);
  const method = request.method;

  if (method !== 'GET') {
    const origin = request.headers.get('origin');
    if (origin) { try { if (new URL(origin).host !== url.host) return json({ error: 'forbidden' }, 403); } catch (e) { return json({ error: 'forbidden' }, 403); } }
  }

  try {
    /* everything that changed since a time, in one request: people, productions, and the plan being worked on */
    if (parts[0] === 'sync' && method === 'GET') {
      const since = Math.max(0, Number(url.searchParams.get('since')) || 0);
      const plan = url.searchParams.get('plan') || '';
      const force = url.searchParams.get('force') === '1' ? 1 : 0;
      const now = Date.now();
      const rs = await env.DB.prepare("SELECT col, id, data, rev FROM docs WHERE col IN ('people','productions') AND updated > ?").bind(since).all();
      const docs = (rs.results || []).map(asDoc);
      if (plan && ID.test(plan)) {
        const r = await env.DB.prepare("SELECT col, id, data, rev FROM docs WHERE col = 'plan' AND id = ? AND (updated > ? OR ? = 1)").bind(plan, since, force).first();
        if (r) docs.push(asDoc(r));
      }
      return json({ now, docs });
    }

    if (parts[0] === 'doc' && parts.length === 3) {
      const col = parts[1], id = parts[2];
      if (!COLS.has(col) || !ID.test(id)) return json({ error: 'bad_path' }, 400);

      if (method === 'GET') {
        const r = await env.DB.prepare('SELECT col, id, data, rev FROM docs WHERE col = ? AND id = ?').bind(col, id).first();
        return json(r ? { exists: true, ...asDoc(r) } : { exists: false });
      }

      if (method === 'PUT') {
        let body;
        try { body = await request.json(); } catch (e) { return json({ error: 'bad_json' }, 400); }
        if (!body || typeof body.data !== 'object' || body.data === null) return json({ error: 'bad_body' }, 400);
        const data = JSON.stringify(body.data);
        if (data.length > MAX) return json({ error: 'too_large' }, 413);
        const now = Date.now();
        const base = body.base;

        let row;
        if (base === undefined || base === null) {
          row = await env.DB.prepare('INSERT INTO docs (col, id, data, rev, updated) VALUES (?, ?, ?, 1, ?) ON CONFLICT(col, id) DO UPDATE SET data = excluded.data, rev = docs.rev + 1, updated = excluded.updated RETURNING rev')
            .bind(col, id, data, now).first();
        } else if (base === 0) {
          row = await env.DB.prepare('INSERT INTO docs (col, id, data, rev, updated) VALUES (?, ?, ?, 1, ?) ON CONFLICT(col, id) DO NOTHING RETURNING rev')
            .bind(col, id, data, now).first();
        } else {
          row = await env.DB.prepare('UPDATE docs SET data = ?, rev = rev + 1, updated = ? WHERE col = ? AND id = ? AND rev = ? RETURNING rev')
            .bind(data, now, col, id, base).first();
        }
        if (row) return json({ rev: row.rev });
        /* someone saved first: hand back their version so the page can merge */
        const cur = await env.DB.prepare('SELECT col, id, data, rev FROM docs WHERE col = ? AND id = ?').bind(col, id).first();
        return json({ conflict: true, ...(cur ? { rev: cur.rev, data: JSON.parse(cur.data) } : { rev: 0, data: null }) }, 409);
      }
    }
    return json({ error: 'not_found' }, 404);
  } catch (e) {
    return json({ error: 'db_error' }, 500);
  }
}
