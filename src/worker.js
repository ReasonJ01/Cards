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

const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);
const escapeLike = s => s.replace(/[\\%_]/g, '\\$&');
const likePrefix = s => escapeLike(s) + ' › %';
const validState = s => isObj(s) && Number.isFinite(s.s) && s.s > 0 && Number.isFinite(s.d) && s.d >= 1 && s.d <= 10
  && Number.isSafeInteger(s.last) && s.last > 0 && Number.isFinite(s.due) && s.due > 0
  && Number.isSafeInteger(s.reps) && s.reps >= 0 && Number.isSafeInteger(s.lapses) && s.lapses >= 0;
function sanitizeStats(raw) {
  if (!isObj(raw)) return null;
  const out = {};
  for (const k of ['xp', 'streak', 'newCount', 'pot', 'freezes', 'goalCount', 'statsAt']) {
    if (k in raw && Number.isFinite(raw[k]) && raw[k] >= 0) out[k] = raw[k];
  }
  for (const k of ['lastDay', 'newDay', 'goalDay']) {
    if (k in raw && (raw[k] === null || typeof raw[k] === 'string')) out[k] = raw[k];
  }
  if ('goalPaid' in raw && typeof raw.goalPaid === 'boolean') out.goalPaid = raw.goalPaid;
  if ('wager' in raw) {
    if (raw.wager === null) out.wager = null;
    else if (isObj(raw.wager) && Number.isFinite(raw.wager.stake) && Number.isFinite(raw.wager.payout) && Number.isFinite(raw.wager.startStreak)) {
      out.wager = { stake: raw.wager.stake, payout: raw.wager.payout, startStreak: raw.wager.startStreak };
    }
  }
  return out;
}
async function batchAll(db, stmts) {
  const out = [];
  for (let i = 0; i < stmts.length; i += 100) out.push(...await db.batch(stmts.slice(i, i + 100)));
  return out;
}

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
      if (typeof body?.key !== 'string' || body.key.trim().length < 12) return json({ error: 'key must be at least 12 characters' }, 400);
      const r = await db.prepare('INSERT OR IGNORE INTO meta (k, v) VALUES (?, ?)').bind('key_hash', await sha(body.key)).run();
      if (!r.meta.changes) return json({ error: 'already claimed' }, 409);
      return json({ ok: true });
    }
    const auth = req.headers.get('authorization')?.replace(/^Bearer\s+/i, '');
    if (!env[MCP_INTERNAL] && (!keyHash || !auth || await sha(auth) !== keyHash)) return json({ error: 'unauthorized' }, 401);

    // App sync: everything changed since `since` (ms), including deletions.
    if (path === '/api/sync' && M === 'GET') {
      const since = +url.searchParams.get('since') || 0;
      const { results } = await db.prepare('SELECT * FROM cards WHERE updated > ? ORDER BY updated').bind(since).all();
      const stats = sanitizeStats(JSON.parse(await getMeta(db, 'stats') || '{}')) || {};
      const links = await db.prepare('SELECT topic, requires FROM links ORDER BY topic').all();
      return json({ cards: results, stats, links: links.results, now: Date.now() });
    }

    if (path === '/api/stats' && M === 'PUT') {
      const incoming = sanitizeStats(body);
      if (!incoming) return json({ error: 'invalid stats payload' }, 400);
      const cur = sanitizeStats(JSON.parse(await getMeta(db, 'stats') || '{}')) || {};
      const curAt = cur.statsAt || 0, inAt = incoming.statsAt || 0;
      let next;
      if (inAt > curAt) next = { ...cur, ...incoming };
      else if (inAt < curAt) next = cur;
      else next = { ...cur, ...incoming, xp: incoming.wager && !cur.wager ? (incoming.xp ?? cur.xp ?? 0) : Math.max(cur.xp || 0, incoming.xp || 0) };
      await db.prepare('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').bind('stats', JSON.stringify(next)).run();
      return json(next);
    }

    if (path === '/api/reviews' && M === 'POST') {
      const list = Array.isArray(body) ? body : [];
      if (list.length > 100 || list.some(r => !r || typeof r.id !== 'string' || !Number.isSafeInteger(r.ts) || r.ts <= 0 || ![1, 2, 3, 4].includes(r.grade) || !validState(r.state) || (r.duration != null && (!Number.isSafeInteger(r.duration) || r.duration < 0 || r.duration > 3600000)) || (r.shown != null && (!Number.isSafeInteger(r.shown) || r.shown <= 0 || r.shown > r.ts)))) return json({ error: 'invalid review batch' }, 400);
      const now = Date.now();
      if (list.length) await db.batch(list.flatMap(r => [
        db.prepare(`UPDATE cards SET ${STATE.map(k => `${k} = ?`).join(', ')}, updated = ? WHERE id = ? AND deleted = 0 AND (last IS NULL OR last <= ?)`).bind(...STATE.map(k => r.state[k]), now, r.id, r.ts),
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
      const from = normTopic(body?.from), to = normTopic(body?.to);
      if (!from || !to) return json({ error: 'send {from, to}' }, 400);
      if (from === to) return json({ ok: true, moved: 0 });
      // Verify remapped prerequisite links preserve the DAG before mutating.
      const existingLinks = (await db.prepare('SELECT topic, requires FROM links').all()).results;
      const move = t => (t === from || t.startsWith(from + ' › ')) ? to + t.slice(from.length) : t;
      const nextLinks = [];
      for (const l of existingLinks) {
        const topic = move(l.topic), requires = move(l.requires);
        const c = checkLink(nextLinks, topic, requires);
        if (c.error) return json({ error: 'rename would break prerequisite links: ' + c.error }, 409);
        if (c.warning !== 'already linked') nextLinks.push({ topic, requires });
      }
      const prefix = likePrefix(from);
      const [r] = await db.batch([
        db.prepare("UPDATE cards SET topic = ? || substr(topic, ?), updated = ? WHERE deleted = 0 AND (topic = ? OR topic LIKE ? ESCAPE '\\')")
          .bind(to, from.length + 1, Date.now(), from, prefix),
        ...['topic', 'requires'].map(col => db.prepare(`UPDATE OR REPLACE links SET ${col} = ? || substr(${col}, ?) WHERE ${col} = ? OR ${col} LIKE ? ESCAPE '\\'`).bind(to, from.length + 1, from, prefix)),
      ]);
      return json({ ok: true, moved: r.meta.changes });
    }

    // Optional domain model: "topic requires topic". Only drawn on the map.
    if (path === '/api/links' && M === 'GET') return json((await db.prepare('SELECT topic, requires FROM links ORDER BY topic').all()).results);
    if (path === '/api/links' && (M === 'POST' || M === 'DELETE')) {
      const list = (Array.isArray(body) ? body : body?.links || [body]).map(l => ({ topic: normTopic(l?.topic), requires: normTopic(l?.requires) }));
      if (!list.length || list.some(l => !l.topic || !l.requires)) return json({ error: 'send {links: [{topic, requires}]}' }, 400);
      if (M === 'DELETE') {
        await batchAll(db, list.map(l => db.prepare('DELETE FROM links WHERE topic = ? AND requires = ?').bind(l.topic, l.requires)));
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
      if (added.length) await batchAll(db, added.map(l => db.prepare('INSERT OR IGNORE INTO links (topic, requires) VALUES (?, ?)').bind(l.topic, l.requires)));
      return json({ added, skipped, warnings }, added.length ? 201 : 200);
    }

    if (path === '/api/cards' && M === 'GET') {
      const topic = normTopic(url.searchParams.get('topic')), q = url.searchParams.get('q');
      let sql = 'SELECT id, topic, q, a, explanation, source, reps, due, flagged FROM cards WHERE deleted = 0', args = [];
      if (url.searchParams.get('flagged') === '1') sql += ' AND flagged = 1';
      if (topic) { sql += " AND (topic = ? OR topic LIKE ? ESCAPE '\\')"; args.push(topic, likePrefix(topic)) }
      if (q) { const pat = `%${escapeLike(q)}%`; sql += " AND (q LIKE ? ESCAPE '\\' OR a LIKE ? ESCAPE '\\')"; args.push(pat, pat) }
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
        if (!isObj(c)) { skipped.push({ reason: 'needs topic, q and a' }); continue }
        const topic = typeof c.topic === 'string' ? normTopic(c.topic) : '';
        const q = typeof c.q === 'string' ? c.q.trim() : '';
        const a = typeof c.a === 'string' ? c.a.trim() : '';
        if (!topic || !q || !a) { skipped.push({ ...c, reason: 'needs topic, q and a' }); continue }
        // Clients may supply their own id so retries are idempotent.
        if (c.id != null && (typeof c.id !== 'string' || !/^[\w-]{6,40}$/.test(c.id))) { skipped.push({ id: c.id, q, reason: 'bad id' }); continue }
        if (c.id != null && ids.has(c.id)) { skipped.push({ id: c.id, q, reason: 'already added' }); continue }
        const k = topic + '\n' + norm(q);
        if (seen.has(k)) { skipped.push({ id: c.id, q, reason: 'duplicate question in this topic' }); continue }
        let cardId = c.id || id();
        while (ids.has(cardId)) cardId = id();
        ids.add(cardId);
        seen.add(k);
        added.push({ id: cardId, topic, q, a, explanation: typeof c.explanation === 'string' && c.explanation.trim() || null, source: typeof c.source === 'string' && c.source.trim() || null });
      }
      if (added.length) await batchAll(db, added.map(c => db.prepare('INSERT INTO cards (id, topic, q, a, explanation, source, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').bind(c.id, c.topic, c.q, c.a, c.explanation, c.source, now, now)));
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
      const res = await batchAll(db, ids.map(id => db.prepare(sql).bind(...vals, now, id)));
      return json({ ok: true, changed: res.reduce((n, r) => n + r.meta.changes, 0) });
    }

    const m = path.match(/^\/api\/cards\/([\w-]+)$/);
    if (m && M === 'PATCH') {
      if (!isObj(body)) return json({ error: 'nothing to update' }, 400);
      const fields = [], values = [];
      if ('topic' in body) {
        const topic = typeof body.topic === 'string' ? normTopic(body.topic) : '';
        if (!topic) return json({ error: 'topic cannot be empty' }, 400);
        fields.push('topic'); values.push(topic);
      }
      for (const k of ['q', 'a']) if (k in body) {
        const v = typeof body[k] === 'string' ? body[k].trim() : '';
        if (!v) return json({ error: `${k} cannot be empty` }, 400);
        fields.push(k); values.push(v);
      }
      for (const k of ['explanation', 'source']) if (k in body) {
        if (body[k] !== null && typeof body[k] !== 'string') return json({ error: `invalid ${k}` }, 400);
        fields.push(k); values.push(body[k]?.trim() || null);
      }
      if ('flagged' in body) { fields.push('flagged'); values.push(body.flagged ? 1 : 0) }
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
