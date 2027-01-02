/* Rehearsal Planner: static pages from ./public, plus a shared store under /api.
   The store is one Durable Object with SQLite storage, so it needs no database to create or bind:
   the class is declared in wrangler.jsonc and made on the first deploy. One instance serves everyone, one request at a time. */
import { DurableObject } from 'cloudflare:workers';

const COLS = new Set(['people', 'productions', 'plan']);
const ID = /^[A-Za-z0-9_-]{1,80}$/;
const MAX = 1500000;

const json = (o, status = 200, more = {}) => {
  const h = new Headers({ 'content-type': 'application/json', 'cache-control': 'no-store' });
  Object.entries(more).forEach(([k, v]) => [].concat(v).forEach(x => h.append(k, x)));
  return new Response(JSON.stringify(o), { status, headers: h });
};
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

/* the deadlines: a whole day that does not make anybody busy. They are not part of what is published: they are there as soon as they are saved */
function deadlines(plan) {
  return (Array.isArray(plan && plan.dues) ? plan.dues : []).filter(x => x && x.id)
    .map(x => ({ id: 'due-' + x.id, date: x.date, time: '', title: '⏰ Deadline' + (x.time ? ' ' + x.time : '') + ': ' + (x.title || ''), note: x.note || '', who: x.who, at: x.at, due: true }));
}

function buildFeed(prodId, events, now) {
  const tz0 = (events.find(e => e.tz) || {}).tz || DEFAULT_TZ;
  const L = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Hiluzon Hazman//EN', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH',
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
    if (e.due) L.push('TRANSP:TRANSPARENT');
    L.push('SUMMARY:' + icsEsc(pre + (e.title || 'Rehearsal')));
    if (e.loc) L.push('LOCATION:' + icsEsc(e.loc + (e.addr ? ', ' + e.addr : '')));
    /* several parts in one event are rehearsed together, not one after the other: the calendar says so */
    const parts = e.kind !== 'orch' && e.type === 'rehearsal' && e.req && Array.isArray(e.req.parts) ? e.req.parts.map(x => x.t).filter(Boolean) : [];
    const descr = [parts.length > 1 ? 'Group rehearsal: ' + parts.join(' + ') : '', e.note || ''].filter(Boolean).join('\n');
    if (descr) L.push('DESCRIPTION:' + icsEsc(descr));
    L.push('END:VEVENT');
  });
  L.push('END:VCALENDAR');
  return L.map(icsFold).join('\r\n') + '\r\n';
}

/* ---------- who may enter ----------
   Everything under /api is private unless it is listed here: a request without a valid login gets 401.
   Somebody enters with their email and a sign-up link of a production. The browser then gets a long random key in a cookie
   (page scripts cannot read it), and only its SHA-256 is kept here. */
const OPEN = new Set(['me', 'login', 'signup', 'logout', 'adopt', 'link', 'cal']);
/* the admin's person id. It is public, so it opens nothing by itself: the admin enters with her own link, whose SHA-256 is ADMIN_LINK. A browser where she did that once is remembered (the devices table), and there the link of any production opens her account too. Anywhere else it does not, because every member has such a link and can see her email */
const ADMIN = 'pag11e9z';
const ADMIN_LINK = 'b24726b92d2ec884fc40a527085e19bd94c37d0e35be2fa2a2914e78bfe67eaa';
/* browsers that were logged in before there were links keep their login, once each, until this date (the admin's never) */
const ADOPT_UNTIL = Date.parse('2027-01-04T00:00:00Z');
const ADOPT_MAX = 6;
const COOKIE = 'rp_s', DEVICE = 'rp_a';
const COOKIE_AGE = 400 * 86400; /* the longest that browsers allow; it is renewed on every visit */
const DAY = 864e5;
const TRIES = 30, TRIES_MS = 10 * 60000; /* failed attempts from one address */
const EMAIL = /^[^\s@]{1,100}@[^\s@]{1,100}\.[^\s@]{1,40}$/;
const isProducerPos = x => /^producer$/i.test(x);
const lower = x => String(x || '').trim().toLowerCase();
const randomId = n => { const a = crypto.getRandomValues(new Uint8Array(n)); return btoa(String.fromCharCode(...a)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, ''); };
const sha = async t => [...new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(t)))].map(b => b.toString(16).padStart(2, '0')).join('');
/* the token out of whatever was pasted: the whole link, or only its end */
const linkToken = v => { const t = String(v || '').trim(), m = t.match(/[#?&]join=([A-Za-z0-9_-]+)/); return m ? m[1] : t; };
/* a calendar month later (31 January becomes 28 February), at the end of that day */
const monthAfter = d => { const [y, m, x] = d.split('-').map(Number), last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate(); return Date.UTC(y, m, Math.min(x, last)) + DAY; };

export class Store extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec('CREATE TABLE IF NOT EXISTS docs (col TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, rev INTEGER NOT NULL DEFAULT 1, updated INTEGER NOT NULL, PRIMARY KEY (col, id))');
    /* when each ככהלנדר link was last fetched, so producers can see who subscribed */
    this.sql.exec('CREATE TABLE IF NOT EXISTS feeds (token TEXT PRIMARY KEY, person TEXT NOT NULL, prod TEXT NOT NULL, last INTEGER NOT NULL, n INTEGER NOT NULL DEFAULT 0)');
    /* sign-up links, one or more for each production; off = when the admin turned it off */
    this.sql.exec('CREATE TABLE IF NOT EXISTS links (token TEXT PRIMARY KEY, prod TEXT NOT NULL, note TEXT NOT NULL DEFAULT \'\', created INTEGER NOT NULL, off INTEGER NOT NULL DEFAULT 0, uses INTEGER NOT NULL DEFAULT 0, last INTEGER NOT NULL DEFAULT 0)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS sessions (hash TEXT PRIMARY KEY, person TEXT NOT NULL, created INTEGER NOT NULL)');
    /* productions a person may open before they have a position there: through a link, or because they created it */
    this.sql.exec('CREATE TABLE IF NOT EXISTS access (person TEXT NOT NULL, prod TEXT NOT NULL, PRIMARY KEY (person, prod))');
    /* ids of people whose record was deleted, so that open pages drop them too; nothing else about them is kept */
    this.sql.exec('CREATE TABLE IF NOT EXISTS forgotten (id TEXT PRIMARY KEY, at INTEGER NOT NULL)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS devices (hash TEXT PRIMARY KEY, created INTEGER NOT NULL)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS adopted (person TEXT PRIMARY KEY, n INTEGER NOT NULL)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS done (what TEXT PRIMARY KEY, at INTEGER NOT NULL, n INTEGER NOT NULL)');
    this.fails = new Map();
    this.lastShow = new Map();
    this.clearRemoved();
  }
  read(col, id) { const r = this.q('SELECT data FROM docs WHERE col = ? AND id = ?', col, id)[0]; return r ? JSON.parse(r.data) : null; }
/* who has this email. A record that belongs to no production any more (somebody who was removed before their record was deleted with it) does not hold the email: whoever signs up with it replaces it. */
  byEmail(email) {
    const all = this.q("SELECT id, data FROM docs WHERE col = 'people' AND lower(trim(json_extract(data, '$.email'))) = ? ORDER BY updated DESC", lower(email)).map(r => ({ id: r.id, data: JSON.parse(r.data) }));
    return all.find(p => p.id === ADMIN || this.allowed(p.id, p.data).size) || null;
  }
  /* whoever is in no production any more: no position anywhere, and no link or production that lets them in. Very old records keep their positions outside "roles"; those are members. */
  belongsNowhere(id, p) { return id !== ADMIN && !(p.positions || []).length && !this.allowed(id, p).size; }
  /* once: the records of people who were removed before removing also deleted the record (Build 148) */
  clearRemoved() {
    try {
      if (this.q("SELECT what FROM done WHERE what = 'removed-people'").length) return;
      const out = this.q("SELECT id, data FROM docs WHERE col = 'people'").map(r => ({ id: r.id, p: JSON.parse(r.data) })).filter(x => this.belongsNowhere(x.id, x.p));
      out.forEach(x => { this.outOfPlans(x.id, x.p.name); this.forget(x.id); });
      this.sql.exec("INSERT INTO done (what, at, n) VALUES ('removed-people', ?, ?)", Date.now(), out.length);
    } catch (e) { console.error('clearRemoved', e && e.message); }
  }
  /* takes a person out of every plan: parts, sections, events and the published schedule (the page's dropFromPlan does the same for the open production) */
  outOfPlans(id, name) {
    const alone = !!name && !this.q("SELECT id FROM docs WHERE col = 'people' AND id <> ? AND json_extract(data, '$.name') = ?", id, name).length;
    const not = x => x !== id, mine = n => n === name || n === name + ' (assistant)';
    this.q("SELECT id, data FROM docs WHERE col = 'plan' AND instr(data, ?) > 0", '"' + id + '"').forEach(r => {
      const plan = JSON.parse(r.data);
      ((plan.script || {}).scenes || []).forEach(x => { if (Array.isArray(x.staff)) x.staff = x.staff.filter(y => y.pid !== id); });
      (plan.sections || []).forEach(x => { if (x.cof === id) x.cof = ''; });
      (plan.events || []).forEach(e => {
        if (e.ad === id) delete e.ad;
        ['people', 'exclude', 'insts'].forEach(k => { if (Array.isArray(e[k])) e[k] = e[k].filter(not); });
        if (alone && e.mgr === name) e.mgr = '';
      });
      ['cast', 'orch'].forEach(k => (((plan.pub || {})[k] || {}).events || []).forEach(e => {
        if (Array.isArray(e.who)) e.who = e.who.filter(not);
        if (!alone || !e.req) return;
        (e.req.parts || []).forEach(x => { if (Array.isArray(x.inst)) x.inst = x.inst.filter(n => !mine(n)); (x.roles || []).forEach(q => { if (Array.isArray(q.p)) q.p = q.p.filter(n => !mine(n)); }); });
        if (e.req.ad === name) e.req.ad = '';
      }));
      const data = JSON.stringify(plan);
      if (data !== r.data) this.sql.exec("UPDATE docs SET data = ?, rev = rev + 1, updated = ? WHERE col = 'plan' AND id = ?", data, Date.now(), r.id);
    });
  }
  /* everything the server keeps about a person: their record, logins, access and calendar link */
  forget(id) {
    this.sql.exec("DELETE FROM docs WHERE col = 'people' AND id = ?", id);
    ['sessions', 'access', 'adopted', 'feeds'].forEach(t => this.sql.exec(`DELETE FROM ${t} WHERE person = ?`, id));
    /* producers keep a list of who they last saw in each production (the page's peopleSnapshot): out of there too */
    this.q("SELECT id, data FROM docs WHERE col = 'people' AND instr(data, ?) > 0", '"' + id + '"').forEach(r => {
      const p = JSON.parse(r.data); let hit = false;
      Object.values(p.seen || {}).forEach(x => { if (x && x[id]) { delete x[id]; hit = true; } });
      if (hit) this.sql.exec("UPDATE docs SET data = ?, rev = rev + 1, updated = ? WHERE col = 'people' AND id = ?", JSON.stringify(p), Date.now(), r.id);
    });
    this.sql.exec('INSERT OR REPLACE INTO forgotten (id, at) VALUES (?, ?)', id, Date.now());
  }

  /* the productions this person may open */
  allowed(id, p) {
    if (id === ADMIN) return new Set(this.q("SELECT id FROM docs WHERE col = 'productions'").map(r => r.id));
    const s = new Set(this.q('SELECT prod FROM access WHERE person = ?', id).map(r => r.prod));
    Object.keys((p && p.roles) || {}).forEach(k => { if (positions(p, k).length) s.add(k); });
    return s;
  }
  /* the date of the last performance of a production, kept until its plan is saved again */
  lastPerformance(prod) {
    if (!this.lastShow.has(prod)) {
      const plan = this.read('plan', prod) || {};
      const ds = Object.keys(plan.days || {}).filter(d => plan.days[d] === 'perf').concat((plan.events || []).filter(e => e && e.type === 'show').map(e => e.date)).filter(d => DATE.test(d || '')).sort();
      this.lastShow.set(prod, ds.length ? ds[ds.length - 1] : '');
    }
    return this.lastShow.get(prod);
  }
  /* a login ends a month after the last performance of the person's last production. Whoever logs in again after that gets a month. A production without performances yet keeps it open. */
  ended(s, prods, now) {
    let end = 0;
    for (const x of prods) { const d = this.lastPerformance(x); if (!d) return false; end = Math.max(end, monthAfter(d)); }
    if (!end || now < end) return false;
    return s.created < end || now > s.created + 30 * DAY;
  }
  async session(request) {
    const m = (request.headers.get('cookie') || '').match(/(?:^|;\s*)rp_s=([A-Za-z0-9_-]{20,100})/);
    if (!m) return null;
    const hash = await sha(m[1]), s = this.q('SELECT person, created FROM sessions WHERE hash = ?', hash)[0];
    if (!s) return null;
    const person = this.read('people', s.person);
    const prods = person ? this.allowed(s.person, person) : null;
    if (!person || this.ended(s, prods, Date.now())) { this.sql.exec('DELETE FROM sessions WHERE hash = ?', hash); return null; }
    return { id: s.person, person, prods, admin: s.person === ADMIN, hash, key: m[1] };
  }
  cookie(url, key, age, name = COOKIE) { return `${name}=${key}; Path=/; Max-Age=${age}; HttpOnly; SameSite=Lax${url.protocol === 'https:' ? '; Secure' : ''}`; }
  async open(url, id, more = []) {
    const key = randomId(32);
    this.sql.exec('INSERT INTO sessions (hash, person, created) VALUES (?, ?, ?)', await sha(key), id, Date.now());
    return json({ me: id }, 200, { 'set-cookie': [this.cookie(url, key, COOKIE_AGE), ...more] });
  }
  /* the admin's own browser: remembered when she enters with her own link, also after she logs out */
  async device(request) {
    const m = (request.headers.get('cookie') || '').match(/(?:^|;\s*)rp_a=([A-Za-z0-9_-]{20,100})/);
    return m && this.q('SELECT hash FROM devices WHERE hash = ?', await sha(m[1])).length ? m[1] : '';
  }
  async deviceCookie(request, url) {
    let key = await this.device(request);
    if (!key) { key = randomId(32); this.sql.exec('INSERT INTO devices (hash, created) VALUES (?, ?)', await sha(key), Date.now()); }
    return this.cookie(url, key, COOKIE_AGE, DEVICE);
  }
  tooMany(ip) { const f = (this.fails.get(ip) || []).filter(t => t > Date.now() - TRIES_MS); this.fails.set(ip, f); return f.length >= TRIES; }
  fail(ip, code, status = 403) { if (this.fails.size > 5000) this.fails.clear(); this.fails.set(ip, (this.fails.get(ip) || []).concat(Date.now())); return json({ error: code }, status); }
  link(token) { return TOKEN.test(token) ? this.q('SELECT token, prod, off FROM links WHERE token = ?', token)[0] || null : null; }
  used(l, person) {
    this.sql.exec('INSERT OR IGNORE INTO access (person, prod) VALUES (?, ?)', person, l.prod);
    this.sql.exec('UPDATE links SET uses = uses + 1, last = ? WHERE token = ?', Date.now(), l.token);
  }

  /* logging in, signing up, logging out, and the admin's links. Returns null for the other addresses. */
  async account(request, url, parts, method, me) {
    const ip = request.headers.get('cf-connecting-ip') || '-';
    let body = {};
    if (method === 'POST') { try { body = await request.json(); } catch (e) { body = {}; } if (!body || typeof body !== 'object') body = {}; }

    if (parts[0] === 'me' && method === 'GET')
      return json({ me: me ? me.id : null, admin: !!me && me.admin }, 200, me ? { 'set-cookie': [this.cookie(url, me.key, COOKIE_AGE), ...(me.admin ? [await this.deviceCookie(request, url)] : [])] } : {});

    if (parts[0] === 'logout' && method === 'POST') {
      if (me) this.sql.exec('DELETE FROM sessions WHERE hash = ?', me.hash);
      return json({ ok: true }, 200, { 'set-cookie': this.cookie(url, '', 0) });
    }

    if (parts[0] === 'adopt' && method === 'POST') {
      const id = String(body.id || ''), n = (this.q('SELECT n FROM adopted WHERE person = ?', id)[0] || {}).n || 0;
      if (this.tooMany(ip)) return json({ error: 'too_many' }, 429);
      const p = ID.test(id) ? this.read('people', id) : null;
      if (Date.now() > ADOPT_UNTIL || id === ADMIN || !p || !this.allowed(id, p).size || n >= ADOPT_MAX) return this.fail(ip, 'login_needed', 401);
      this.sql.exec('INSERT INTO adopted (person, n) VALUES (?, 1) ON CONFLICT(person) DO UPDATE SET n = adopted.n + 1', id);
      return this.open(url, id);
    }

    /* what a link opens: only the name of its production, for the screen that the link leads to */
    if (parts[0] === 'link' && method === 'POST') {
      if (this.tooMany(ip)) return json({ error: 'too_many' }, 429);
      const token = linkToken(body.link), l = this.link(token);
      if (TOKEN.test(token) && await sha(token) === ADMIN_LINK) return json({ admin: true });
      if (!l) return this.fail(ip, 'bad_link');
      if (l.off) return this.fail(ip, 'link_off');
      return json({ name: (this.read('productions', l.prod) || {}).name || '' });
    }

    if ((parts[0] === 'login' || parts[0] === 'signup') && method === 'POST') {
      if (this.tooMany(ip)) return json({ error: 'too_many' }, 429);
      const token = linkToken(body.link);
      if (TOKEN.test(token) && await sha(token) === ADMIN_LINK) {
        const a = this.read('people', ADMIN);
        return a && parts[0] === 'login' && lower(a.email) === lower(body.email) ? this.open(url, ADMIN, [await this.deviceCookie(request, url)]) : this.fail(ip, 'bad_link');
      }
      const l = this.link(token);
      if (!l) return this.fail(ip, 'bad_link');
      if (l.off) return this.fail(ip, 'link_off');
      if (!EMAIL.test(lower(body.email))) return json({ error: 'bad_email' }, 400);
      const p = this.byEmail(body.email);
      if (parts[0] === 'login') {
        if (!p) return json({ signup: true, name: (this.read('productions', l.prod) || {}).name || '' });
        if (p.id === ADMIN) return await this.device(request) ? this.open(url, ADMIN, [await this.deviceCookie(request, url)]) : this.fail(ip, 'admin_link');
        this.used(l, p.id);
        return this.open(url, p.id);
      }
      if (p) return json({ error: 'dup_email' }, 409);
      this.q("SELECT id FROM docs WHERE col = 'people' AND lower(trim(json_extract(data, '$.email'))) = ?", lower(body.email)).forEach(r => this.forget(r.id));
      const name = String(body.name || '').trim().slice(0, 120), phone = String(body.phone || '').trim().slice(0, 40);
      if (!name || phone.replace(/\D/g, '').length < 7) return json({ error: 'bad_body' }, 400);
      const id = 'p' + randomId(9);
      this.sql.exec("INSERT INTO docs (col, id, data, rev, updated) VALUES ('people', ?, ?, 1, ?)", id,
        JSON.stringify({ id, name, phone, email: String(body.email).trim(), producer: body.producer === true, limits: [], roles: {}, ts: Date.now() }), Date.now());
      this.used(l, id);
      return this.open(url, id);
    }

    /* somebody who is logged in opens the link of another production */
    if (parts[0] === 'join' && method === 'POST') {
      const l = this.link(linkToken(body.link));
      if (!l) return this.fail(ip, 'bad_link');
      if (l.off) return this.fail(ip, 'link_off');
      if (!me.admin && !me.prods.has(l.prod)) this.used(l, me.id);
      return json({ prod: l.prod });
    }

    /* a producer removes somebody from a production. Whoever is in no other production is forgotten completely, so their email is free for a new sign-up. */
    if (parts[0] === 'remove' && method === 'POST') {
      const id = String(body.id || ''), prod = String(body.prod || ''), old = ID.test(id) && ID.test(prod) ? this.read('people', id) : null;
      if (!old) return json({ error: 'not_found' }, 404);
      if (!me.prods.has(prod) || (!me.admin && !positions(me.person, prod).some(isProducerPos)) || !this.sees(me, id, old)) return json({ error: 'forbidden' }, 403);
      const p = { ...old, roles: { ...(old.roles || {}) } };
      delete p.roles[prod]; delete p.positions;
      if (p.assist) { p.assist = { ...p.assist }; delete p.assist[prod]; }
      this.sql.exec('DELETE FROM access WHERE person = ? AND prod = ?', id, prod);
      if (id !== ADMIN && !this.allowed(id, p).size) { this.forget(id); return json({ forgotten: true }); }
      this.sql.exec("UPDATE docs SET data = ?, rev = rev + 1, updated = ? WHERE col = 'people' AND id = ?", JSON.stringify(p), Date.now(), id);
      return json({ forgotten: false });
    }

    if (parts[0] === 'links') {
      if (!me.admin) return json({ error: 'forbidden' }, 403);
      const prod = parts[1] || '';
      if (!ID.test(prod) || !this.read('productions', prod)) return json({ error: 'bad_path' }, 400);
      if (method === 'POST' && parts.length === 2)
        this.sql.exec('INSERT INTO links (token, prod, note, created) VALUES (?, ?, ?, ?)', randomId(18), prod, String(body.note || '').trim().slice(0, 80), Date.now());
      else if (method === 'POST' && parts[2] === 'off')
        this.sql.exec('UPDATE links SET off = ? WHERE token = ? AND prod = ? AND off = 0', Date.now(), String(body.token || ''), prod);
      else if (method !== 'GET') return json({ error: 'not_found' }, 404);
      return json({ links: this.q('SELECT token, note, created, off, uses, last FROM links WHERE prod = ? ORDER BY created DESC, rowid DESC', prod) });
    }
    return null;
  }

  /* a person is seen by whoever shares a production with them */
  sees(me, id, p) { return id === me.id || me.admin || Object.keys((p && p.roles) || {}).some(k => me.prods.has(k) && positions(p, k).length); }

  /* may this person save this document? Returns the reason when not */
  refuse(me, col, id, next) {
    if (me.admin) return '';
    const roleIn = (prod, re) => positions(me.person, prod).some(x => re.test(x));
    if (col === 'plan') return me.prods.has(id) && (positions(me.person, id).length || (this.read('productions', id) || {}).by === me.id) ? '' : 'forbidden';
    const old = this.read(col, id);
    if (col === 'productions') {
      if (!old) return next.by === me.id && this.isAnyProducer(me) ? '' : 'only_producer';
      if (!me.prods.has(id)) return 'forbidden';
      return (old.name !== next.name || old.by !== next.by) && !roleIn(id, /^producer$/i) ? 'forbidden' : '';
    }
    /* people: everybody edits themselves; a producer edits the members of their production, and an orchestra producer too. New people come only through a link. */
    if (!old || !this.sees(me, id, old)) return 'forbidden';
    const self = id === me.id, shared = [...me.prods].filter(k => positions(old, k).length);
    if (!self && !shared.some(k => roleIn(k, /^(orchestra )?producer$/i))) return 'forbidden';
    if (id === ADMIN && lower(old.email) !== lower(next.email)) return 'forbidden';
    if (lower(old.email) !== lower(next.email)) { const d = this.byEmail(next.email); if (d && d.id !== id) return 'dup_email'; }
    /* positions change only in productions the editor may change, and only a producer makes somebody else a producer. Members are trusted to say it about themselves. */
    const a = old.roles || {}, b = next.roles || {};
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (JSON.stringify(a[k] || []) === JSON.stringify(b[k] || [])) continue;
      if (!Array.isArray(b[k] || [])) return 'forbidden';
      if (self ? !me.prods.has(k) : !roleIn(k, /^(orchestra )?producer$/i)) return 'forbidden';
      if (!self && (b[k] || []).some(isProducerPos) && !(a[k] || []).some(isProducerPos) && !roleIn(k, /^producer$/i)) return 'only_producer';
    }
    return '';
  }
  /* who may create a production: whoever says they are in the production's UM, or is already a producer somewhere */
  isAnyProducer(me) { return me.admin || me.person.producer === true || Object.keys(me.person.roles || {}).some(k => positions(me.person, k).some(isProducerPos)); }
  /* what follows a save */
  saved(me, col, id, next, old) {
    if (col === 'plan') this.lastShow.delete(id);
    if (col === 'productions' && !old) this.sql.exec('INSERT OR IGNORE INTO access (person, prod) VALUES (?, ?)', me.id, id);
    /* somebody who was taken out of a production needs a link to come back */
    if (col === 'people' && old) Object.keys(old.roles || {}).forEach(k => { if (positions(old, k).length && !positions(next, k).length) this.sql.exec('DELETE FROM access WHERE person = ? AND prod = ?', id, k); });
    /* a page that was opened before Build 148 removes people this way */
    if (col === 'people' && id !== me.id && this.belongsNowhere(id, next)) this.forget(id);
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
      const me = parts[0] === 'cal' ? null : await this.session(request);
      if (!me && !OPEN.has(parts[0])) return json({ error: 'login_needed' }, 401);
      const acc = await this.account(request, url, parts, method, me);
      if (acc) return acc;

      /* everything that changed since a time, in one request: people, productions, and the plan being worked on */
      if (parts[0] === 'sync' && method === 'GET') {
        const since = Math.max(0, Number(url.searchParams.get('since')) || 0);
        const plan = url.searchParams.get('plan') || '';
        const force = url.searchParams.get('force') === '1' ? 1 : 0;
        const now = Date.now();
        const docs = [], gone = [];
        this.q("SELECT col, id, data, rev FROM docs WHERE col IN ('people','productions') AND updated > ?", since).map(asDoc)
          .forEach(d => { if (d.col === 'productions' ? me.prods.has(d.id) : this.sees(me, d.id, d.data)) docs.push(d); else if (since && d.col === 'people') gone.push(d.id); });
        if (since) this.q('SELECT id FROM forgotten WHERE at > ?', since).forEach(r => gone.push(r.id));
        if (plan && ID.test(plan) && me.prods.has(plan)) {
          const r = this.q("SELECT col, id, data, rev FROM docs WHERE col = 'plan' AND id = ? AND (updated > ? OR ? = 1)", plan, since, force)[0];
          if (r) docs.push(asDoc(r));
        }
        /* gone: people who are no longer in a production of this person; prods: the productions they may open now */
        return json({ now, docs, gone, prods: [...me.prods] });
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
            if (plan) { const pl = JSON.parse(plan.data); events = [...published(pl), ...deadlines(pl)].filter(e => Array.isArray(e.who) && e.who.includes(pr.id)); }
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
        if (!me.prods.has(prod)) return json({ error: 'forbidden' }, 403);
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
          if (r && !(col === 'people' ? this.sees(me, id, JSON.parse(r.data)) : me.prods.has(id))) return json({ error: 'forbidden' }, 403);
          return json(r ? { exists: true, ...asDoc(r) } : { exists: false });
        }

        if (method === 'PUT') {
          let body;
          try { body = await request.json(); } catch (e) { return json({ error: 'bad_json' }, 400); }
          if (!body || typeof body.data !== 'object' || body.data === null) return json({ error: 'bad_body' }, 400);
          const data = JSON.stringify(body.data);
          if (data.length > MAX) return json({ error: 'too_large' }, 413);
          const no = this.refuse(me, col, id, body.data);
          if (no) return json({ error: no }, no === 'dup_email' ? 409 : 403);
          const old = this.read(col, id);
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
          if (row) { this.saved(me, col, id, body.data, old); return json({ rev: row.rev }); }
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
