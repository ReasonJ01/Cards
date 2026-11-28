import { checkLink } from '../public/dag.js';
import { serveMcp } from './mcp.js';
const MCP_INTERNAL = Symbol('authenticated MCP API call');

// Bloom API. Every /api route except /api/status and /api/claim needs
// `Authorization: Bearer <key>`. The key is chosen by whoever claims the
// instance first; only its SHA-256 is stored.
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
const sha = async s => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))].map(b => b.toString(16).padStart(2, '0')).join('');
const STATE = ['s', 'd', 'last', 'due', 'reps', 'lapses'];
const norm = s => s.trim().toLowerCase().replace(/\s+/g, ' ');
const id = () => crypto.randomUUID().replace(/-/g, '').slice(0, 12);
const normTopic = t => (t || '').trim().split(/\s*(?:›|>|::|\/)\s*/).filter(Boolean).join(' › ');
const getMeta = async (db, k) => (await db.prepare('SELECT v FROM meta WHERE k = ?').bind(k).first())?.v;

const worker = {
  async fetch(req, env) {
    const url = new URL(req.url), path = url.pathname.replace(/\/+$/, ''), db = env.DB, M = req.method;
    if (path === '/mcp') {
      const token = req.headers.get('authorization')?.match(/^Bearer\s+(.+)$/i)?.[1];
      const unauthorized = () => new Response(JSON.stringify({error:'unauthorized'}), {status:401, headers:{'content-type':'application/json','www-authenticate':'Bearer realm="Bloom MCP"'}});
      if (!token) return unauthorized();
      const origin = req.headers.get('origin');
      if (origin && origin !== url.origin) return json({error:'origin not allowed'},403);
      const hash = await sha(token);
      if (hash !== await getMeta(db,'mcp_key_hash') && hash !== await getMeta(db,'key_hash')) return unauthorized();
      if (M !== 'POST') return new Response(JSON.stringify({error:'method not allowed'}), {status:405, headers:{'content-type':'application/json',allow:'POST'}});
      return serveMcp(req, (apiPath, method='GET', payload) => worker.fetch(new Request(url.origin+'/api'+apiPath, {method,headers:{'content-type':'application/json'},body:payload === undefined ? undefined : JSON.stringify(payload)}), {...env,[MCP_INTERNAL]:true}));
    }
    if (!path.startsWith('/api')) return env.ASSETS.fetch(req);
    const body = M === 'GET' ? null : await req.json().catch(() => null);
    const keyHash = await getMeta(db, 'key_hash');

    if (path === '/api/status') return json({ claimed: !!keyHash });
    if (path === '/api/claim' && M === 'POST') {
      if (keyHash) return json({ error: 'already claimed' }, 409);
      if (!body?.key || body.key.length < 12) return json({ error: 'key must be at least 12 characters' }, 400);
      await db.prepare('INSERT INTO meta (k, v) VALUES (?, ?)').bind('key_hash', await sha(body.key)).run();
      return json({ ok: true });
    }
    const auth = req.headers.get('authorization')?.replace(/^Bearer\s+/i, '');
    if (!env[MCP_INTERNAL] && (!keyHash || !auth || await sha(auth) !== keyHash)) return json({ error: 'unauthorized' }, 401);

    // App sync: everything changed since `since` (ms), including deletions.
    if (path === '/api/sync' && M === 'GET') {
      const since = +url.searchParams.get('since') || 0;
      const { results } = await db.prepare('SELECT * FROM cards WHERE updated > ? ORDER BY updated').bind(since).all();
      const stats = JSON.parse(await getMeta(db, 'stats') || '{}');
      const links = await db.prepare('SELECT topic, requires FROM links ORDER BY topic').all();
      return json({ cards: results, stats, links: links.results, now: Date.now() });
    }

    if (path === '/api/stats' && M === 'PUT') {
      const cur = JSON.parse(await getMeta(db, 'stats') || '{}');
      const next = { ...cur, ...body, xp: Math.max(cur.xp || 0, body.xp || 0) };
      await db.prepare('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').bind('stats', JSON.stringify(next)).run();
      return json(next);
    }

    if (path === '/api/reviews' && M === 'POST') {
      const list = Array.isArray(body) ? body : [];
      if (list.length > 100 || list.some(r => !r || typeof r.id !== 'string' || !Number.isSafeInteger(r.ts) || r.ts <= 0 || ![1, 2, 3, 4].includes(r.grade) || (r.duration != null && (!Number.isSafeInteger(r.duration) || r.duration < 0 || r.duration > 3600000)) || (r.shown != null && (!Number.isSafeInteger(r.shown) || r.shown <= 0 || r.shown > r.ts)))) return json({ error: 'invalid review batch' }, 400);
      const now = Date.now();
      if (list.length) await db.batch(list.flatMap(r => [
        db.prepare(`UPDATE cards SET ${STATE.map(k => `${k} = ?`).join(', ')}, updated = ? WHERE id = ? AND deleted = 0 AND (last IS NULL OR last <= ?)`).bind(...STATE.map(k => r.state?.[k] ?? null), now, r.id, r.ts),
        db.prepare('INSERT INTO reviews (card_id, ts, grade, duration, shown) SELECT ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM reviews WHERE card_id = ? AND ts = ? AND grade = ?)').bind(r.id, r.ts, r.grade, r.duration ?? null, r.shown ?? null, r.id, r.ts, r.grade),
      ]));
      return json({ ok: true, count: list.length });
    }

    // Compact history; original 3 columns retained, optional timing follows.
    if (path === '/api/history' && M === 'GET') {
      if (url.searchParams.has('after')) {
        const value = Number(url.searchParams.get('after'));
        const after = Number.isSafeInteger(value) && value >= 0 ? value : 0;
        const rows = await db.prepare('SELECT id, card_id, ts, grade, duration, shown FROM reviews WHERE id > ? ORDER BY id').bind(after).raw();
        return json({ rows: rows.map(r => r.slice(1)), cursor: rows.at(-1)?.[0] ?? after });
      }
      const value = Number(url.searchParams.get('since'));
      const since = Number.isSafeInteger(value) && value >= 0 ? value : 0;
      return json(await db.prepare('SELECT card_id, ts, grade, duration, shown FROM reviews WHERE ts >= ? ORDER BY ts, id').bind(since).raw());
    }

    if (path === '/api/topics' && M === 'GET') {
      const { results } = await db.prepare('SELECT topic, COUNT(*) AS count FROM cards WHERE deleted = 0 GROUP BY topic ORDER BY topic').all();
      return json(results);
    }

    // Moves a topic and its subtopics: "Spanish" → "Languages › Spanish".
    if (path === '/api/topics/rename' && M === 'POST') {
      const from = body?.from?.trim(), to = normTopic(body?.to);
      if (!from || !to) return json({ error: 'send {from, to}' }, 400);
      const r = await db.prepare("UPDATE cards SET topic = ? || substr(topic, ?), updated = ? WHERE deleted = 0 AND (topic = ? OR topic LIKE ?)")
        .bind(to, from.length + 1, Date.now(), from, from + ' › %').run();
      // Prerequisite links follow the topics they name.
      for (const col of ['topic', 'requires']) await db.prepare(`UPDATE OR REPLACE links SET ${col} = ? || substr(${col}, ?) WHERE ${col} = ? OR ${col} LIKE ?`).bind(to, from.length + 1, from, from + ' › %').run();
      return json({ ok: true, moved: r.meta.changes });
    }

    // Optional domain model: "topic requires topic". Only drawn on the map.
    if (path === '/api/links' && M === 'GET') return json((await db.prepare('SELECT topic, requires FROM links ORDER BY topic').all()).results);
    if (path === '/api/links' && (M === 'POST' || M === 'DELETE')) {
      const list = (Array.isArray(body) ? body : body?.links || [body]).map(l => ({ topic: normTopic(l?.topic), requires: normTopic(l?.requires) }));
      if (!list.length || list.some(l => !l.topic || !l.requires)) return json({ error: 'send {links: [{topic, requires}]}' }, 400);
      if (M === 'DELETE') {
        await db.batch(list.map(l => db.prepare('DELETE FROM links WHERE topic = ? AND requires = ?').bind(l.topic, l.requires)));
        return json({ ok: true, count: list.length });
      }
      // Links must keep the graph acyclic; check each against everything before it.
      const links = (await db.prepare('SELECT topic, requires FROM links').all()).results;
      const added = [], skipped = [], warnings = [];
      for (const l of list) {
        const c = checkLink(links, l.topic, l.requires);
        if (c.error) { skipped.push({ ...l, reason: c.error }); continue }
        if (c.warning === 'already linked') { skipped.push({ ...l, reason: c.warning }); continue }
        if (c.warning) warnings.push({ ...l, warning: c.warning });
        links.push(l); added.push(l);
      }
      if (added.length) await db.batch(added.map(l => db.prepare('INSERT OR IGNORE INTO links (topic, requires) VALUES (?, ?)').bind(l.topic, l.requires)));
      return json({ added, skipped, warnings }, added.length ? 201 : 200);
    }

    if (path === '/api/cards' && M === 'GET') {
      const topic = url.searchParams.get('topic'), q = url.searchParams.get('q');
      let sql = 'SELECT id, topic, q, a, explanation, source, reps, due, flagged FROM cards WHERE deleted = 0', args = [];
      if (url.searchParams.get('flagged') === '1') sql += ' AND flagged = 1';
      if (topic) { sql += ' AND (topic = ? OR topic LIKE ?)'; args.push(topic, topic + ' › %') }
      if (q) { sql += ' AND (q LIKE ? OR a LIKE ?)'; args.push(`%${q}%`, `%${q}%`) }
      const { results } = await db.prepare(sql + ' ORDER BY topic, created LIMIT 1000').bind(...args).all();
      return json(results);
    }

    if (path === '/api/cards' && M === 'POST') {
      const list = Array.isArray(body) ? body : body?.cards;
      if (!Array.isArray(list) || !list.length) return json({ error: 'send {cards: [{topic, q, a, explanation?, source?}]}' }, 400);
      const { results: existing } = await db.prepare('SELECT id, topic, q, deleted FROM cards').all();
      const seen = new Set(existing.filter(c => !c.deleted).map(c => c.topic + '\n' + norm(c.q)));
      const ids = new Set(existing.map(c => c.id));
      const now = Date.now(), added = [], skipped = [];
      for (const c of list) {
        const topic = c.topic?.trim().split(/\s*(?:›|>|::|\/)\s*/).filter(Boolean).join(' › ');
        if (!topic || !c.q?.trim() || !c.a?.trim()) { skipped.push({ ...c, reason: 'needs topic, q and a' }); continue }
        // Clients may supply their own id so retries are idempotent.
        if (c.id != null && !/^[\w-]{6,40}$/.test(c.id)) { skipped.push({ id: c.id, q: c.q, reason: 'bad id' }); continue }
        if (ids.has(c.id)) { skipped.push({ id: c.id, q: c.q, reason: 'already added' }); continue }
        const k = topic + '\n' + norm(c.q);
        if (seen.has(k)) { skipped.push({ id: c.id, q: c.q, reason: 'duplicate question in this topic' }); continue }
        seen.add(k); added.push({ id: c.id || id(), topic, q: c.q.trim(), a: c.a.trim(), explanation: typeof c.explanation === 'string' && c.explanation.trim() || null, source: c.source || null });
      }
      if (added.length) await db.batch(added.map(c => db.prepare('INSERT INTO cards (id, topic, q, a, explanation, source, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').bind(c.id, c.topic, c.q, c.a, c.explanation, c.source, now, now)));
      return json({ added, skipped }, added.length ? 201 : 200);
    }

    // Bulk changes: {ids, topic?, flagged?, reset?, delete?}. One request for any number of cards.
    if (path === '/api/cards/bulk' && M === 'POST') {
      const ids = Array.isArray(body?.ids) ? body.ids.filter(x => typeof x === 'string') : [];
      if (!ids.length) return json({ error: 'send {ids: [...], topic?, flagged?, reset?, delete?}' }, 400);
      const sets = [], vals = [];
      if (body.delete) sets.push('deleted = 1');
      if (typeof body.topic === 'string' && normTopic(body.topic)) { sets.push('topic = ?'); vals.push(normTopic(body.topic)) }
      if ('flagged' in body) { sets.push('flagged = ?'); vals.push(body.flagged ? 1 : 0) }
      if (body.reset) sets.push('s = NULL, d = NULL, last = NULL, due = NULL, reps = 0, lapses = 0');
      if (!sets.length) return json({ error: 'nothing to change' }, 400);
      const now = Date.now(), sql = `UPDATE cards SET ${sets.join(', ')}, updated = ? WHERE id = ? AND deleted = 0`;
      const res = await db.batch(ids.map(id => db.prepare(sql).bind(...vals, now, id)));
      return json({ ok: true, changed: res.reduce((n, r) => n + r.meta.changes, 0) });
    }

    const m = path.match(/^\/api\/cards\/([\w-]+)$/);
    if (m && M === 'PATCH') {
      const fields = ['topic', 'q', 'a', 'explanation', 'source'].filter(k => typeof body?.[k] === 'string');
      const values = fields.map(k => body[k].trim());
      if (body && 'flagged' in body) { fields.push('flagged'); values.push(body.flagged ? 1 : 0) }
      if (!fields.length) return json({ error: 'nothing to update' }, 400);
      const r = await db.prepare(`UPDATE cards SET ${fields.map(k => `${k} = ?`).join(', ')}, updated = ? WHERE id = ? AND deleted = 0`).bind(...values, Date.now(), m[1]).run();
      return r.meta.changes ? json({ ok: true }) : json({ error: 'not found' }, 404);
    }
    if (m && M === 'DELETE') {
      const r = await db.prepare('UPDATE cards SET deleted = 1, updated = ? WHERE id = ?').bind(Date.now(), m[1]).run();
      return r.meta.changes ? json({ ok: true }) : json({ error: 'not found' }, 404);
    }
    return json({ error: 'not found' }, 404);
  },
};
export default worker;
