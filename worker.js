// Cloudflare-Worker für die Bücher-App. Braucht eine D1-Datenbank mit dem Bindungsnamen DB.
//   POST /sync         gleicht ein Regal ab. Der Sync-Code im Authorization-Header bestimmt, welches.
//   POST /share        Ansehen-Link abfragen, einschalten oder abschalten ({"action":"get|on|off"}).
//   GET  /shared/<T>   liefert nur die Bücher, die ins geteilte Regal gestellt wurden, ohne Notizen.
//   POST /delete       löscht das Online-Regal samt Ansehen-Link.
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
  db.prepare('CREATE TABLE IF NOT EXISTS shares (shelf TEXT PRIMARY KEY, token TEXT UNIQUE)'),
  // Gelöschte Regale: Andere verbundene Geräte sollen sie nicht versehentlich neu anlegen.
  db.prepare('CREATE TABLE IF NOT EXISTS gone (shelf TEXT PRIMARY KEY)'),
]).catch(e => { ready = null; throw e; });

// Liefert das Regal zum Sync-Code oder null.
async function shelfOf(request) {
  const code = (request.headers.get('Authorization') || '').replace('Bearer ', '');
  if (!/^[0-9A-HJKMNP-TV-Z]{24}$/.test(code)) return null;
  // Gespeichert wird nur der Hash. Aus der Datenbank lässt sich kein Code zurückrechnen.
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(code));
  return [...new Uint8Array(hash)].map(b => b.toString(16).padStart(2, '0')).join('');
}
const isGone = async (db, shelf) => !!await db.prepare('SELECT 1 FROM gone WHERE shelf = ?').bind(shelf).first();

async function sync(request, db, shelf) {
  if (Number(request.headers.get('Content-Length')) > MAX_BODY) return fail(413, 'Zu groß');
  const text = await request.text();
  if (new TextEncoder().encode(text).length > MAX_BODY) return fail(413, 'Zu groß');
  let body;
  try { body = JSON.parse(text); } catch { return fail(400, 'Kein JSON'); }
  const { since = 0, books = [] } = body ?? {};
  if (!Number.isSafeInteger(since) || !Array.isArray(books) ||
      !books.every(b => b && typeof b.id === 'string' && b.id.length <= 100 && Number.isFinite(b.updated))) return fail(400, 'Ungültige Daten');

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

async function share(request, db, shelf) {
  const { action } = await request.json().catch(() => ({})) ?? {};
  if (action === 'on') {
    const token = [...crypto.getRandomValues(new Uint8Array(16))].map(b => b.toString(16).padStart(2, '0')).join('');
    await db.prepare('INSERT INTO shares (shelf, token) VALUES (?, ?) ON CONFLICT (shelf) DO NOTHING').bind(shelf, token).run();
  } else if (action === 'off') {
    await db.prepare('DELETE FROM shares WHERE shelf = ?').bind(shelf).run();
  } else if (action !== 'get') return fail(400, 'Ungültige Daten');
  const row = await db.prepare('SELECT token FROM shares WHERE shelf = ?').bind(shelf).first();
  return json(JSON.stringify({ token: row?.token ?? null }));
}

// Nur diese Felder verlassen den Server. Notizen, Lesedatum und ISBN gehören bewusst nicht dazu.
const PUBLIC = ['id', 'title', 'author', 'rating', 'status', 'desc', 'blurb', 'cover'];
async function shared(token, since, db) {
  const row = await db.prepare('SELECT shelf FROM shares WHERE token = ?').bind(token).first();
  if (!row) return fail(404, 'Link nicht aktiv');
  const { results } = await db.prepare('SELECT rev, data FROM books WHERE shelf = ? AND rev > ? ORDER BY rev LIMIT ?').bind(row.shelf, since, PAGE).all();
  const books = results.map(r => JSON.parse(r.data)).filter(b => b.shared === true && !b.deleted)
    .map(b => Object.fromEntries(PUBLIC.filter(k => b[k] !== undefined).map(k => [k, b[k]])));
  return json(JSON.stringify({ rev: results.at(-1)?.rev ?? since, more: results.length === PAGE, books }));
}

const remove = async (db, shelf) => {
  await db.batch([
    db.prepare('INSERT OR IGNORE INTO gone (shelf) VALUES (?)').bind(shelf),
    db.prepare('DELETE FROM shares WHERE shelf = ?').bind(shelf),
    db.prepare('DELETE FROM books WHERE shelf = ?').bind(shelf),
  ]);
  return json('{"deleted":true}');
};

async function blurb(idn) {
  const r = await fetch(`https://services.dnb.de/plus/idn/${idn}/blurb/`, { cf: { cacheTtl: 86400, cacheEverything: true } });
  return new Response(r.body, { status: r.status, headers: { ...CORS, 'Content-Type': 'text/html; charset=utf-8' } });
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    const { pathname, searchParams } = new URL(request.url);
    try {
      const action = { '/sync': sync, '/share': share, '/delete': (_, db, shelf) => remove(db, shelf) }[pathname];
      if (request.method === 'POST' && action) {
        const shelf = await shelfOf(request);
        if (!shelf) return fail(401, 'Ungültiger Code');
        await setup(env.DB);
        if (await isGone(env.DB, shelf)) return fail(410, 'Regal wurde gelöscht');
        return await action(request, env.DB, shelf);
      }
      const token = pathname.match(/^\/shared\/([0-9a-f]{32})$/)?.[1];
      if (request.method === 'GET' && token) {
        await setup(env.DB);
        return await shared(token, Math.max(0, parseInt(searchParams.get('since')) || 0), env.DB);
      }
      const idn = pathname.match(/^\/blurb\/(\d{8,10}[\dX])$/)?.[1];
      if (request.method === 'GET' && idn) return await blurb(idn);
      return fail(404, 'Nicht gefunden');
    } catch (e) {
      console.error(e);
      return fail(500, 'Serverfehler');
    }
  },
};
