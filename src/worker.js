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

/* ---------- ככהלנדר: a calendar feed for each person, made of the published schedule ---------- */
const TOKEN = /^[A-Za-z0-9_-]{16,64}$/;
const CAL_NAME = 'ככהלנדר';
const DEFAULT_TZ = 'Asia/Jerusalem';
const icsEsc = t => String(t == null ? '' : t).replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
/* lines longer than 75 bytes (UTF-8) are folded, never inside a character; a continuation line starts with a space */
const enc = new TextEncoder();
const icsFold = l => {
  const out = []; let cur = '', n = 0;
  for (const ch of l) { const b = enc.encode(ch).length; if (n + b > (out.length ? 74 : 75)) { out.push(cur); cur = ''; n = 0; } cur += ch; n += b; }
  out.push(cur); return out.join('\r\n ');
};
const pad = n => String(n).padStart(2, '0');
const d8 = d => d.replace(/-/g, '');
const addDays = (s, n) => { const [y, m, d] = s.split('-').map(Number); const t = new Date(Date.UTC(y, m - 1, d + n)); return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`; };
const toMin = t => { const [h, m] = String(t || '0:0').split(':').map(Number); return (h || 0) * 60 + (m || 0); };
const utcStamp = ms => new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d+/, '');
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/* a person belongs to a production when they have a position in it (the page's posOf) */
function positions(p, prod) { return p.roles ? (p.roles[prod] || []) : (p.positions || []); }

/* the published events of a production, the later publish winning for an event in both schedules (the page's pubAll) */
function published(plan) {
  const pub = (plan && plan.pub) || {}, map = new Map();
  ['cast', 'orch'].filter(k => pub[k] && Array.isArray(pub[k].events)).sort((a, b) => String(pub[a].at).localeCompare(String(pub[b].at)))
    .forEach(k => pub[k].events.forEach(e => map.set(e.id, { ...e, at: pub[k].at, tz: pub[k].tz })));
  return [...map.values()];
}

function buildFeed(prodId, events, now) {
  const tz0 = (events.find(e => e.tz) || {}).tz || DEFAULT_TZ;
  const L = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Rehearsal Planner//EN', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH',
    'X-WR-CALNAME:' + icsEsc(CAL_NAME), 'X-WR-TIMEZONE:' + tz0, 'REFRESH-INTERVAL;VALUE=DURATION:PT1H', 'X-PUBLISHED-TTL:PT1H'];
  const stamp = utcStamp(now);
  events.forEach(e => {
    if (!e || !e.id || !DATE.test(e.date || '')) return;
    const tz = e.tz || tz0;
    L.push('BEGIN:VEVENT', 'UID:' + e.id + '.' + prodId + '@rehearsal-planner', 'DTSTAMP:' + stamp);
    const mod = Date.parse(e.at || '');
    if (mod) L.push('LAST-MODIFIED:' + utcStamp(mod));
    if (e.time) {
      const s = toMin(e.time), n = s + (Number(e.len) || 120);
      L.push(`DTSTART;TZID=${tz}:${d8(e.date)}T${pad(Math.floor(s / 60))}${pad(s % 60)}00`,
        `DTEND;TZID=${tz}:${d8(addDays(e.date, Math.floor(n / 1440)))}T${pad(Math.floor(n % 1440 / 60))}${pad(n % 60)}00`);
    } else {
      L.push('DTSTART;VALUE=DATE:' + d8(e.date), 'DTEND;VALUE=DATE:' + d8(addDays(e.date, 1)));
    }
    const pre = e.kind === 'uni' ? '⊕ ' : e.kind === 'orch' ? 'Orch · ' : '';
    L.push('SUMMARY:' + icsEsc(pre + (e.title || 'Rehearsal')));
    if (e.loc) L.push('LOCATION:' + icsEsc(e.loc + (e.addr ? ', ' + e.addr : '')));
    if (e.note) L.push('DESCRIPTION:' + icsEsc(e.note));
    L.push('END:VEVENT');
  });
  L.push('END:VCALENDAR');
  return L.map(icsFold).join('\r\n') + '\r\n';
}

export class Store extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec('CREATE TABLE IF NOT EXISTS docs (col TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, rev INTEGER NOT NULL DEFAULT 1, updated INTEGER NOT NULL, PRIMARY KEY (col, id))');
    /* when each ככהלנדר link was last fetched, so producers can see who subscribed */
    this.sql.exec('CREATE TABLE IF NOT EXISTS feeds (token TEXT PRIMARY KEY, person TEXT NOT NULL, prod TEXT NOT NULL, last INTEGER NOT NULL, n INTEGER NOT NULL DEFAULT 0)');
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

      /* ככהלנדר: /api/cal/<production>/<token>.ics. Always a valid calendar: an unknown or old link, a person who left
         or nothing published gives an empty one, because a calendar app keeps its last copy when a fetch fails */
      if (parts[0] === 'cal' && parts.length === 3 && method === 'GET') {
        const prod = parts[1], token = parts[2].replace(/\.ics$/i, ''), now = Date.now();
        let events = [];
        if (ID.test(prod) && TOKEN.test(token)) {
          const pr = this.q("SELECT id, data FROM docs WHERE col = 'people' AND json_extract(data, '$.cal') = ?", token)[0];
          const person = pr && JSON.parse(pr.data);
          if (person && positions(person, prod).length) {
            const plan = this.q("SELECT data FROM docs WHERE col = 'plan' AND id = ?", prod)[0];
            if (plan) events = published(JSON.parse(plan.data)).filter(e => Array.isArray(e.who) && e.who.includes(pr.id));
            this.sql.exec('INSERT INTO feeds (token, person, prod, last, n) VALUES (?, ?, ?, ?, 1) ON CONFLICT(token) DO UPDATE SET person = excluded.person, prod = excluded.prod, last = excluded.last, n = feeds.n + 1', token, pr.id, prod, now);
          }
        }
        events.sort((a, b) => (a.date + (a.time || '')).localeCompare(b.date + (b.time || '')));
        return new Response(buildFeed(prod, events, now), {
          headers: { 'content-type': 'text/calendar; charset=utf-8', 'cache-control': 'no-store', 'content-disposition': 'inline; filename="kakalendar.ics"' },
        });
      }

      /* when each member's current ככהלנדר link was last fetched: { personId: time } */
      if (parts[0] === 'cal-status' && parts.length === 2 && method === 'GET') {
        const prod = parts[1];
        if (!ID.test(prod)) return json({ error: 'bad_path' }, 400);
        const out = {};
        this.q('SELECT f.person, f.last FROM feeds f JOIN docs d ON d.col = \'people\' AND d.id = f.person AND json_extract(d.data, \'$.cal\') = f.token WHERE f.prod = ?', prod)
          .forEach(r => { if (!out[r.person] || r.last > out[r.person]) out[r.person] = r.last; });
        return json({ status: out });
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
      /* a failed feed would leave stale events in people's calendars; keep the old copy only for a real outage */
      if (parts[0] === 'cal') return new Response('', { status: 503, headers: { 'retry-after': '3600' } });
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
