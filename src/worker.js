/* Rehearsal Planner: static pages from ./public, plus a shared store under /api.
   The store is one Durable Object with SQLite storage, so it needs no database to create or bind:
   the class is declared in wrangler.jsonc and made on the first deploy. One instance serves everyone, one request at a time. */
import { DurableObject } from 'cloudflare:workers';

const COLS = new Set(['people', 'productions', 'plan']);
const ID = /^[A-Za-z0-9_-]{1,80}$/;
const MAX = 1500000;

const json = (o, status = 200) =>
  new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
const asDoc = r => ({ col: r.col, id: r.id, data: JSON.parse(r.data), rev: r.rev });

export class Store extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec('CREATE TABLE IF NOT EXISTS docs (col TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, rev INTEGER NOT NULL DEFAULT 1, updated INTEGER NOT NULL, PRIMARY KEY (col, id))');
  }
  q(sql, ...a) { return this.sql.exec(sql, ...a).toArray(); }

  async fetch(request) {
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
        const docs = this.q("SELECT col, id, data, rev FROM docs WHERE col IN ('people','productions') AND updated > ?", since).map(asDoc);
        if (plan && ID.test(plan)) {
          const r = this.q("SELECT col, id, data, rev FROM docs WHERE col = 'plan' AND id = ? AND (updated > ? OR ? = 1)", plan, since, force)[0];
          if (r) docs.push(asDoc(r));
        }
        return json({ now, docs });
      }

      if (parts[0] === 'doc' && parts.length === 3) {
        const col = parts[1], id = parts[2];
        if (!COLS.has(col) || !ID.test(id)) return json({ error: 'bad_path' }, 400);

        if (method === 'GET') {
          const r = this.q('SELECT col, id, data, rev FROM docs WHERE col = ? AND id = ?', col, id)[0];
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
            row = this.q('INSERT INTO docs (col, id, data, rev, updated) VALUES (?, ?, ?, 1, ?) ON CONFLICT(col, id) DO UPDATE SET data = excluded.data, rev = docs.rev + 1, updated = excluded.updated RETURNING rev', col, id, data, now)[0];
          } else if (base === 0) {
            row = this.q('INSERT INTO docs (col, id, data, rev, updated) VALUES (?, ?, ?, 1, ?) ON CONFLICT(col, id) DO NOTHING RETURNING rev', col, id, data, now)[0];
          } else {
            row = this.q('UPDATE docs SET data = ?, rev = rev + 1, updated = ? WHERE col = ? AND id = ? AND rev = ? RETURNING rev', data, now, col, id, base)[0];
          }
          if (row) return json({ rev: row.rev });
          /* someone saved first: hand back their version so the page can merge */
          const cur = this.q('SELECT col, id, data, rev FROM docs WHERE col = ? AND id = ?', col, id)[0];
          return json({ conflict: true, ...(cur ? { rev: cur.rev, data: JSON.parse(cur.data) } : { rev: 0, data: null }) }, 409);
        }
      }
      return json({ error: 'not_found' }, 404);
    } catch (e) {
      return json({ error: 'db_error' }, 500);
    }
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) {
      if (!env.STORE) return json({ error: 'no_db' }, 503);
      return env.STORE.get(env.STORE.idFromName('main')).fetch(request);
    }
    return env.ASSETS ? env.ASSETS.fetch(request) : new Response('Not found', { status: 404 });
  },
};
