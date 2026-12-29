// Cloudflare-Worker für die Bücher-App. Braucht eine D1-Datenbank mit dem Bindungsnamen DB.
//   POST /sync         gleicht ein Regal ab. Der Sync-Code im Authorization-Header bestimmt, welches.
//   POST /devices      listet verbundene Geräte, benennt sie um oder entfernt sie ({"action":"get|rename|remove","id":…,"name":…}).
//   POST /share        verwaltet geteilte Regale ({"action":"get|on|off|rename|delete","id":…,"name":…}).
//   GET  /shared/<T>   liefert nur die Bücher des geteilten Regals zu diesem Link, ohne Notizen.
//   POST /gift/<T>     reserviert ein Wunschbuch als Geschenk ({"id":…,"on":true|false}). Das eigene Regal erfährt davon nichts.
//   POST /renew        zieht das Regal auf einen neuen Sync-Code um ({"code":…,"device":{…}}). Der alte Code gilt danach nicht mehr.
//   POST /delete       löscht das Online-Regal samt allen Links.
//   GET  /blurb/<IDN>  reicht den Klappentext der Deutschen Nationalbibliothek weiter.
const ORIGIN = 'https://d5nyyprj25-spec.github.io';
const MAX_BODY = 1_900_000; // D1 erlaubt höchstens 2 MB pro Wert
const MAX_BOOKS = 5000;     // pro Regal
const MAX_LISTS = 30;       // geteilte Regale pro Nutzer
const MAX_SHELF = 60_000_000; // Zeichen pro Regal, das reicht für über 1000 eigene Cover-Fotos
const PAGE = 40;

const CORS = {
  'Access-Control-Allow-Origin': ORIGIN,
  'Access-Control-Allow-Headers': 'Authorization, Content-Type',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Max-Age': '86400',
};
const json = (text, status = 200) => new Response(text, { status, headers: { ...CORS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
const fail = (status, error) => json(JSON.stringify({ error }), status);

let ready;
const setup = db => ready ??= db.batch([
  db.prepare('CREATE TABLE IF NOT EXISTS books (shelf TEXT, id TEXT, updated INTEGER, rev INTEGER, data TEXT, PRIMARY KEY (shelf, id))'),
  db.prepare('CREATE INDEX IF NOT EXISTS books_rev ON books (shelf, rev)'),
  db.prepare('CREATE TABLE IF NOT EXISTS lists (shelf TEXT, id TEXT, name TEXT, token TEXT UNIQUE, PRIMARY KEY (shelf, id))'),
  db.prepare('CREATE TABLE IF NOT EXISTS gifts (shelf TEXT, id TEXT, PRIMARY KEY (shelf, id))'),
  db.prepare('CREATE TABLE IF NOT EXISTS devices (shelf TEXT, id TEXT, name TEXT, seen INTEGER, removed INTEGER DEFAULT 0, PRIMARY KEY (shelf, id))'),
  // Gelöschte Regale: Andere verbundene Geräte sollen sie nicht versehentlich neu anlegen.
  db.prepare('CREATE TABLE IF NOT EXISTS gone (shelf TEXT PRIMARY KEY)'),
]).catch(e => { ready = null; throw e; });

// Kleine Anfragen (alles außer /sync). Unlesbares oder viel zu Großes gilt als leer.
async function small(request) {
  if (Number(request.headers.get('Content-Length')) > 10_000) return {};
  const text = await request.text();
  if (text.length > 10_000) return {};
  try { return JSON.parse(text) ?? {}; } catch { return {}; }
}

// Liefert das Regal zum Sync-Code oder null.
const shelfOf = request => hashOf((request.headers.get('Authorization') || '').replace('Bearer ', ''));
async function hashOf(code) {
  if (typeof code !== 'string' || !/^[0-9A-HJKMNP-TV-Z]{24}$/.test(code)) return null;
  // Gespeichert wird nur der Hash. Aus der Datenbank lässt sich kein Code zurückrechnen.
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(code));
  return [...new Uint8Array(hash)].map(b => b.toString(16).padStart(2, '0')).join('');
}
const isGone = async (db, shelf) => !!await db.prepare('SELECT 1 FROM gone WHERE shelf = ?').bind(shelf).first();

// Merkt sich, welches Gerät sich zuletzt gemeldet hat. false: Das Gerät wurde entfernt und soll sich trennen.
const isDevice = id => typeof id === 'string' && /^[\w-]{1,40}$/.test(id);
const label = name => typeof name === 'string' ? name.trim().slice(0, 40) : '';
async function checkIn(db, shelf, { id, name }) {
  if (!isDevice(id)) return true;
  const now = Date.now(), row = await db.prepare('SELECT seen, removed FROM devices WHERE shelf = ? AND id = ?').bind(shelf, id).first();
  if (row?.removed) return false;
  if (row && now - row.seen < 60000) return true;
  await db.batch([
    db.prepare('INSERT INTO devices (shelf, id, name, seen) VALUES (?, ?, ?, ?) ON CONFLICT (shelf, id) DO UPDATE SET seen = excluded.seen').bind(shelf, id, label(name) || 'Gerät', now),
    db.prepare('DELETE FROM devices WHERE shelf = ?1 AND id NOT IN (SELECT id FROM devices WHERE shelf = ?1 ORDER BY seen DESC LIMIT 100)').bind(shelf),
  ]);
  return true;
}
async function devices(request, db, shelf) {
  const { action, id, name } = await small(request);
  if (action === 'rename' && isDevice(id) && label(name)) {
    await db.prepare('UPDATE devices SET name = ? WHERE shelf = ? AND id = ?').bind(label(name), shelf, id).run();
  } else if (action === 'remove' && isDevice(id)) {
    await db.prepare('UPDATE devices SET removed = 1 WHERE shelf = ? AND id = ?').bind(shelf, id).run();
  } else if (action !== 'get') return fail(400, 'Ungültige Daten');
  const { results } = await db.prepare('SELECT id, name, seen FROM devices WHERE shelf = ? AND removed = 0 ORDER BY seen DESC').bind(shelf).all();
  return json(JSON.stringify({ devices: results }));
}

async function sync(request, db, shelf) {
  if (Number(request.headers.get('Content-Length')) > MAX_BODY) return fail(413, 'Zu groß');
  const text = await request.text();
  if (new TextEncoder().encode(text).length > MAX_BODY) return fail(413, 'Zu groß');
  let body;
  try { body = JSON.parse(text); } catch { return fail(400, 'Kein JSON'); }
  const { since = 0, books = [], device } = body ?? {};
  if (!Number.isSafeInteger(since) || !Array.isArray(books) ||
      !books.every(b => b && typeof b.id === 'string' && b.id.length <= 100 && Number.isFinite(b.updated))) return fail(400, 'Ungültige Daten');

  if (device && !await checkIn(db, shelf, device)) return fail(403, 'Gerät wurde entfernt');
  if (books.length) {
    const { n, size } = await db.prepare('SELECT count(*) AS n, coalesce(sum(length(data)), 0) AS size FROM books WHERE shelf = ?').bind(shelf).first();
    if (n + books.length > MAX_BOOKS * 2 || size + text.length > MAX_SHELF) return fail(413, 'Regal ist voll');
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

// Geteilte Regale haben eine eigene Kennung (id). Fest vergeben sind „main“ (das erste geteilte Regal) und „wish“ (die Wunschliste).
async function share(request, db, shelf) {
  const { action, id = 'main', name } = await small(request);
  if (typeof id !== 'string' || !/^[\w-]{1,40}$/.test(id)) return fail(400, 'Ungültige Daten');
  const title = typeof name === 'string' ? name.trim().slice(0, 60) : '';
  if (action === 'on') {
    const { n } = await db.prepare('SELECT count(*) AS n FROM lists WHERE shelf = ? AND id <> ?').bind(shelf, id).first();
    if (n >= MAX_LISTS) return fail(413, 'Zu viele geteilte Regale');
    const token = [...crypto.getRandomValues(new Uint8Array(16))].map(b => b.toString(16).padStart(2, '0')).join('');
    await db.prepare(`INSERT INTO lists (shelf, id, name, token) VALUES (?, ?, ?, ?)
      ON CONFLICT (shelf, id) DO UPDATE SET token = coalesce(token, excluded.token)`)
      .bind(shelf, id, title || (id === 'wish' ? 'Wunschliste' : 'Geteiltes Regal'), token).run();
  } else if (action === 'off') {
    await db.prepare('UPDATE lists SET token = NULL WHERE shelf = ? AND id = ?').bind(shelf, id).run();
  } else if (action === 'rename' && title) {
    await db.prepare('UPDATE lists SET name = ? WHERE shelf = ? AND id = ?').bind(title, shelf, id).run();
  } else if (action === 'delete') {
    await db.prepare('DELETE FROM lists WHERE shelf = ? AND id = ?').bind(shelf, id).run();
  } else if (action !== 'get') return fail(400, 'Ungültige Daten');
  const { results } = await db.prepare('SELECT id, name, token FROM lists WHERE shelf = ? ORDER BY rowid').bind(shelf).all();
  return json(JSON.stringify({ lists: results }));
}

const inList = (b, id) => !b.deleted && (
  id === 'wish' ? b.status === 'wish' :
  id === 'main' ? b.shared === true :
  Array.isArray(b.lists) && b.lists.includes(id));

// Nur diese Felder verlassen den Server. Notizen, Lesedatum und ISBN gehören bewusst nicht dazu.
const PUBLIC = ['id', 'title', 'author', 'rating', 'status', 'desc', 'blurb', 'cover'];
async function shared(token, since, db) {
  const row = await db.prepare('SELECT shelf, id, name FROM lists WHERE token = ?').bind(token).first();
  if (!row) return fail(404, 'Link nicht aktiv');
  const { results } = await db.prepare('SELECT rev, data FROM books WHERE shelf = ? AND rev > ? ORDER BY rev LIMIT ?').bind(row.shelf, since, PAGE).all();
  const gifts = new Set((await db.prepare('SELECT id FROM gifts WHERE shelf = ?').bind(row.shelf).all()).results.map(g => g.id));
  const books = results.map(r => JSON.parse(r.data)).filter(b => inList(b, row.id))
    .map(b => ({ ...Object.fromEntries(PUBLIC.filter(k => b[k] !== undefined).map(k => [k, b[k]])), ...(b.status === 'wish' && gifts.has(b.id) && { gift: true }) }));
  return json(JSON.stringify({ name: row.name, rev: results.at(-1)?.rev ?? since, more: results.length === PAGE, books }));
}

// Reservierungen stehen nur in der Antwort von /shared, nie in /sync oder /share. So bleibt das Geschenk eine Überraschung.
async function gift(token, request, db) {
  const { id, on } = await small(request);
  if (typeof id !== 'string' || id.length > 100 || typeof on !== 'boolean') return fail(400, 'Ungültige Daten');
  const row = await db.prepare('SELECT shelf, id FROM lists WHERE token = ?').bind(token).first();
  if (!row) return fail(404, 'Link nicht aktiv');
  if (!on) {
    await db.prepare('DELETE FROM gifts WHERE shelf = ? AND id = ?').bind(row.shelf, id).run();
    return json('{"gift":false}');
  }
  const found = await db.prepare('SELECT data FROM books WHERE shelf = ? AND id = ?').bind(row.shelf, id).first();
  const book = found && JSON.parse(found.data);
  if (!book || book.status !== 'wish' || !inList(book, row.id)) return fail(404, 'Kein Wunschbuch');
  const { meta } = await db.prepare('INSERT OR IGNORE INTO gifts (shelf, id) VALUES (?, ?)').bind(row.shelf, id).run();
  return meta.changes ? json('{"gift":true}') : fail(409, 'Schon vergeben');
}

// Neuer Sync-Code. Bücher, Links und Reservierungen ziehen um, verbunden bleibt nur das Gerät, das den Code erneuert.
async function renew(request, db, shelf) {
  const { code, device } = await small(request), next = await hashOf(code);
  if (!next || next === shelf || !isDevice(device?.id)) return fail(400, 'Ungültige Daten');
  if (await isGone(db, next) || await db.prepare('SELECT 1 FROM books WHERE shelf = ? LIMIT 1').bind(next).first()) return fail(409, 'Code schon vergeben');
  if (!await checkIn(db, shelf, device)) return fail(403, 'Gerät wurde entfernt');
  await db.batch([
    db.prepare('INSERT OR IGNORE INTO gone (shelf) VALUES (?)').bind(shelf),
    db.prepare('UPDATE devices SET shelf = ? WHERE shelf = ? AND id = ?').bind(next, shelf, device.id),
    ...['books', 'lists', 'gifts'].map(t => db.prepare(`UPDATE ${t} SET shelf = ? WHERE shelf = ?`).bind(next, shelf)),
    db.prepare('DELETE FROM devices WHERE shelf = ?').bind(shelf),
  ]);
  return json('{"renewed":true}');
}

const remove = async (db, shelf) => {
  await db.batch([
    db.prepare('INSERT OR IGNORE INTO gone (shelf) VALUES (?)').bind(shelf),
    db.prepare('DELETE FROM lists WHERE shelf = ?').bind(shelf),
    db.prepare('DELETE FROM gifts WHERE shelf = ?').bind(shelf),
    db.prepare('DELETE FROM devices WHERE shelf = ?').bind(shelf),
    db.prepare('DELETE FROM books WHERE shelf = ?').bind(shelf),
  ]);
  return json('{"deleted":true}');
};

async function blurb(idn) {
  const r = await fetch(`https://services.dnb.de/plus/idn/${idn}/blurb/`, { cf: { cacheTtl: 86400, cacheEverything: true } });
  // Als reiner Text, damit unter dieser Adresse nie eine fremde Seite ausgeführt wird. Die App liest den Text selbst aus.
  return new Response(r.body, { status: r.status, headers: { ...CORS, 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' } });
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    const { pathname, searchParams } = new URL(request.url);
    try {
      // Bremse gegen Massenanfragen, pro Internetanschluss. Greift nur, wenn die Bindung LIMIT eingerichtet ist.
      const limit = await env.LIMIT?.limit({ key: request.headers.get('CF-Connecting-IP') || '' });
      if (limit && !limit.success) return fail(429, 'Zu viele Anfragen');
      const action = { '/sync': sync, '/share': share, '/devices': devices, '/renew': renew, '/delete': (_, db, shelf) => remove(db, shelf) }[pathname];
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
      const wish = pathname.match(/^\/gift\/([0-9a-f]{32})$/)?.[1];
      if (request.method === 'POST' && wish) {
        await setup(env.DB);
        return await gift(wish, request, env.DB);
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
