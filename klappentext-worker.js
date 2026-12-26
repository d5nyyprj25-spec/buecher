// Optionaler Cloudflare-Worker: reicht Klappentexte der Deutschen Nationalbibliothek an die
// Bücher-App weiter, damit sie den Text speichern kann. Aufruf: https://….workers.dev/<IDN>
const ORIGIN = 'https://d5nyyprj25-spec.github.io';

export default {
  async fetch(request) {
    const headers = { 'Access-Control-Allow-Origin': ORIGIN, 'Content-Type': 'text/html; charset=utf-8' };
    const idn = new URL(request.url).pathname.slice(1);
    if (request.method !== 'GET' || !/^\d{8,10}[\dX]$/.test(idn)) return new Response('Ungültige Anfrage', { status: 400, headers });
    const r = await fetch(`https://services.dnb.de/plus/idn/${idn}/blurb/`, { cf: { cacheTtl: 86400, cacheEverything: true } });
    return new Response(r.body, { status: r.status, headers });
  },
};
