// Cloudflare-Worker für die Bücher-App. Braucht eine D1-Datenbank mit dem Bindungsnamen DB.
//   POST /sync         gleicht ein Regal ab. Der Sync-Code im Authorization-Header bestimmt, welches.
//   GET  /blurb/<IDN>  reicht den Klappentext der Deutschen Nationalbibliothek weiter.
const ORIGIN = 'https://d5nyyprj25-spec.github.io';
const MAX_BODY = 1_900_000; // D1 erlaubt höchstens 2 MB pro Wert
const MAX_BOOKS = 5000;     // pro Regal
const PAGE = 40;

const CORS = {
  'Access-Control-Allow-Origin': ORIGIN,
  'Access-Control-Allow-Headers': 'Authorization, Content-Type',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Max-Age': '86400',
};
const json = (text, status = 200) => new Response(text, { status, headers: { ...CORS, 'Content-Type': 'application/json' } });
const fail = (status, error) => json(JSON.stringify({ error }), status);

let ready;
const setup = db => ready ??= db.batch([
  db.prepare('CREATE TABLE IF NOT EXISTS books (shelf TEXT, id TEXT, updated INTEGER, rev INTEGER, data TEXT, PRIMARY KEY (shelf, id))'),
  db.prepare('CREATE INDEX IF NOT EXISTS books_rev ON books (shelf, rev)'),
]).catch(e => { ready = null; throw e; });

async function sync(request, db) {
  const code = (request.headers.get('Authorization') || '').replace('Bearer ', '');
  if (!/^[0-9A-HJKMNP-TV-Z]{24}$/.test(code)) return fail(401, 'Ungültiger Code');
  // Gespeichert wird nur der Hash. Aus der Datenbank lässt sich kein Code zurückrechnen.
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(code));
  const shelf = [...new Uint8Array(hash)].map(b => b.toString(16).padStart(2, '0')).join('');

  if (Number(request.headers.get('Content-Length')) > MAX_BODY) return fail(413, 'Zu groß');
  const text = await request.text();
  if (new TextEncoder().encode(text).length > MAX_BODY) return fail(413, 'Zu groß');
  let body;
  try { body = JSON.parse(text); } catch { return fail(400, 'Kein JSON'); }
  const { since = 0, books = [] } = body ?? {};
  if (!Number.isSafeInteger(since) || !Array.isArray(books) ||
      !books.every(b => b && typeof b.id === 'string' && b.id.length <= 100 && Number.isFinite(b.updated))) return fail(400, 'Ungültige Daten');

  await setup(db);
  if (books.length) {
    const { n } = await db.prepare('SELECT count(*) AS n FROM books WHERE shelf = ?').bind(shelf).first();
    if (n + books.length > MAX_BOOKS * 2) return fail(413, 'Regal ist voll');
    // Ein einziger Befehl, damit sich zwei Geräte nicht in die Quere kommen. Der neuere Stand gewinnt.
    await db.prepare(`
      INSERT INTO books (shelf, id, updated, rev, data)
      SELECT ?1, value ->> '$.id', value ->> '$.updated',
             (SELECT coalesce(max(rev), 0) FROM books WHERE shelf = ?1) + key + 1, value
      FROM json_each(?2) WHERE true
      ON CONFLICT (shelf, id) DO UPDATE SET updated = excluded.updated, rev = excluded.rev, data = excluded.data
      WHERE excluded.updated > books.updated`).bind(shelf, JSON.stringify(books)).run();
  }
  const { results } = await db.prepare('SELECT rev, data FROM books WHERE shelf = ? AND rev > ? ORDER BY rev LIMIT ?').bind(shelf, since, PAGE).all();
  return json(`{"rev":${results.at(-1)?.rev ?? since},"more":${results.length === PAGE},"books":[${results.map(r => r.data).join(',')}]}`);
}

async function blurb(idn) {
  const r = await fetch(`https://services.dnb.de/plus/idn/${idn}/blurb/`, { cf: { cacheTtl: 86400, cacheEverything: true } });
  return new Response(r.body, { status: r.status, headers: { ...CORS, 'Content-Type': 'text/html; charset=utf-8' } });
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    const { pathname } = new URL(request.url);
    try {
      if (request.method === 'POST' && pathname === '/sync') return await sync(request, env.DB);
      const idn = pathname.match(/^\/blurb\/(\d{8,10}[\dX])$/)?.[1];
      if (request.method === 'GET' && idn) return await blurb(idn);
      return fail(404, 'Nicht gefunden');
    } catch (e) {
      console.error(e);
      return fail(500, 'Serverfehler');
    }
  },
};
