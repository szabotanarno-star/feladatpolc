// Feladatpolc – a szerveroldali rész (Vercel függvény + Upstash Redis)
// Szükséges környezeti változó: ADMIN_JELSZO
// Az adatbázis változóit (KV_REST_API_URL, KV_REST_API_TOKEN) az összekötéskor a Vercel hozza létre.
const crypto = require('crypto');

const DB_URL = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const DB_TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
const ADMIN = (process.env.ADMIN_JELSZO || '').trim();

const K_LISTA = 'feladatpolc:lista';
const K_KOD = 'feladatpolc:kod';
const kHtml = id => 'feladatpolc:html:' + id;

const MAX_HTML = 3.5 * 1024 * 1024; // a Vercel 4,5 MB-os kéréshatára alatt
const MAX_DB = 500;
const KORSZAKOK = ['okor', 'kozepkor', 'koraujkor', 'hosszu19', 'vilaghaboruk', 'jelenkor', 'tobb'];

class Hiba extends Error { constructor(status, uzenet) { super(uzenet); this.status = status; } }

async function db(...parancs) {
  const r = await fetch(DB_URL, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + DB_TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify(parancs)
  });
  const v = await r.json().catch(() => ({}));
  if (!r.ok || v.error) { console.error('Adatbázishiba', r.status, v.error); throw new Hiba(502, 'Az adatbázis nem válaszol. Próbálja meg később.'); }
  return v.result;
}

const hash = s => crypto.createHash('sha256').update(String(s)).digest('hex');
const egyezik = (a, b) => crypto.timingSafeEqual(Buffer.from(hash(a)), Buffer.from(hash(b)));
const kodAlak = s => String(s || '').normalize('NFC').trim().toLocaleUpperCase('hu');
const szoveg = (v, max) => String(v == null ? '' : v).normalize('NFC').replace(/[\u0000-\u0009\u000b-\u001f]/g, ' ').trim().slice(0, max);

async function szerep(req, kod) {
  const be = String(kod || '').normalize('NFC').trim().slice(0, 200);
  if (!be) throw new Hiba(401, 'Írja be a belépési kódot.');
  if (egyezik(be, ADMIN.normalize('NFC'))) return 'admin';
  const jo = await db('GET', K_KOD);
  if (jo && egyezik(kodAlak(be), jo)) return 'tanar';
  // Hibás próbálkozások fékezése címenként: 10 percenként 40
  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'ismeretlen';
  const k = 'feladatpolc:proba:' + hash(ip).slice(0, 20);
  const n = await db('INCR', k);
  if (n === 1) await db('EXPIRE', k, 600);
  if (n > 40) throw new Hiba(429, 'Túl sok hibás próbálkozás történt. Várjon tíz percet.');
  throw new Hiba(401, jo ? 'Ez a kód nem érvényes.' : 'Ez a kód nem érvényes. (Az oldal gazdája még nem állított be kódot a kollégáknak.)');
}

const fekez = async req => { // túllépés után a helyes kód is várakozik, különben a fék nem érne semmit
  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'ismeretlen';
  const n = Number(await db('GET', 'feladatpolc:proba:' + hash(ip).slice(0, 20)) || 0);
  if (n > 40) throw new Hiba(429, 'Túl sok hibás próbálkozás történt. Várjon tíz percet.');
};

function cimEllenor(v, csakHttps, sajatHost) {
  let u;
  try { u = new URL(String(v || '').trim()); } catch { throw new Hiba(400, 'Ez nem érvényes webcím. A teljes címet adja meg, https:// kezdettel.'); }
  if (u.protocol !== 'https:' && (csakHttps || u.protocol !== 'http:')) throw new Hiba(400, 'A webcím https:// kezdetű legyen.');
  if (u.username || u.password) throw new Hiba(400, 'A webcímben nem lehet felhasználónév vagy jelszó.');
  if (csakHttps && u.host === sajatHost) throw new Hiba(400, 'Ennek az oldalnak a saját címe nem ágyazható be.');
  if (u.href.length > 2000) throw new Hiba(400, 'Túl hosszú a webcím.');
  return u.href;
}

// legfeljebb 8 címke; a # jel, a vessző és a kis-nagybetűs ismétlés kiesik
function cimkek(v) {
  const m = new Map();
  for (const x of Array.isArray(v) ? v.slice(0, 50) : []) {
    const c = szoveg(x, 200).replace(/[,;#]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 30).trim(), k = c.toLocaleLowerCase('hu');
    if (c && !m.has(k) && m.size < 8) m.set(k, c);
  }
  return [...m.values()];
}

function tisztit(f, req) {
  const ki = {
    cim: szoveg(f.cim, 140),
    leiras: szoveg(f.leiras, 600),
    szerzo: szoveg(f.szerzo, 60),
    korszak: KORSZAKOK.includes(f.korszak) ? f.korszak : 'tobb',
    evf: [...new Set((Array.isArray(f.evf) ? f.evf : []).map(Number))].filter(n => n >= 5 && n <= 12).sort((a, b) => a - b),
    cimkek: cimkek(f.cimkek),
    tipus: ['link', 'beagyazas', 'html'].includes(f.tipus) ? f.tipus : 'link'
  };
  if (!ki.cim) throw new Hiba(400, 'Adjon címet a feladatnak.');
  if (!ki.szerzo) throw new Hiba(400, 'Adja meg a nevét.');
  if (ki.tipus !== 'html') ki.url = cimEllenor(f.url, ki.tipus === 'beagyazas', req.headers.host);
  return ki;
}

function htmlEllenor(h) {
  if (typeof h !== 'string' || !h.trim()) throw new Hiba(400, 'Hiányzik a HTML-kód.');
  if (Buffer.byteLength(h) > MAX_HTML) throw new Hiba(413, 'A HTML-kód nagyobb 3,5 MB-nál. Tegye fel máshová, és a linkjét adja meg.');
  return h;
}

const betolt = async id => {
  if (!/^[a-z0-9]{8,20}$/.test(String(id || ''))) throw new Hiba(404, 'Nincs ilyen feladat.');
  const s = await db('HGET', K_LISTA, id);
  if (!s) throw new Hiba(404, 'Ez a feladat nem található. Lehet, hogy a készítője törölte.');
  return JSON.parse(s);
};

async function tarol(f, html) {
  if (f.tipus === 'html') { if (html !== undefined) await db('SET', kHtml(f.id), html); }
  await db('HSET', K_LISTA, f.id, JSON.stringify(f));
  if (f.tipus !== 'html') await db('DEL', kHtml(f.id));
}

const muveletek = {
  async belep(b, r) { return { szerep: r }; },

  async lista(b, r) {
    const sor = await db('HGETALL', K_LISTA) || [];
    const ertekek = Array.isArray(sor) ? sor.filter((_, i) => i % 2) : Object.values(sor);
    const en = b.kulcs ? hash(b.kulcs) : '';
    const feladatok = ertekek.map(s => {
      const { tulaj, ...f } = JSON.parse(s);
      return { ...f, sajat: r === 'admin' || (!!en && tulaj === en), ...(r === 'admin' && b.mentes ? { tulaj } : {}) };
    }).sort((a, c) => c.letrehozva - a.letrehozva);
    return { szerep: r, feladatok };
  },

  async html(b) { const f = await betolt(b.id); return { html: f.tipus === 'html' ? await db('GET', kHtml(f.id)) : null }; },

  async ment(b, r, req) {
    const be = b.feladat || {};
    const uj = tisztit(be, req);
    if (typeof b.kulcs !== 'string' || b.kulcs.length < 16) throw new Hiba(400, 'Hiányzik a böngésző azonosítója. Töltse újra az oldalt.');
    let regi = null;
    if (be.id) {
      regi = await betolt(be.id);
      if (r !== 'admin' && regi.tulaj !== hash(b.kulcs)) throw new Hiba(403, 'Ezt a feladatot csak a készítője vagy az oldal gazdája módosíthatja.');
    } else if (await db('HLEN', K_LISTA) >= MAX_DB) throw new Hiba(400, 'Megtelt a polc: legfeljebb ' + MAX_DB + ' feladat fér el.');
    let html;
    if (uj.tipus === 'html' && !(b.html === undefined && regi && regi.tipus === 'html')) html = htmlEllenor(b.html);
    const most = Date.now();
    const f = { id: regi ? regi.id : crypto.randomBytes(8).toString('hex'), ...uj,
      letrehozva: regi ? regi.letrehozva : most, modositva: most, tulaj: regi ? regi.tulaj : hash(b.kulcs) };
    await tarol(f, html);
    return { id: f.id };
  },

  async torol(b, r) {
    const f = await betolt(b.id);
    if (r !== 'admin' && !(b.kulcs && f.tulaj === hash(b.kulcs))) throw new Hiba(403, 'Ezt a feladatot csak a készítője vagy az oldal gazdája törölheti.');
    await db('HDEL', K_LISTA, f.id);
    await db('DEL', kHtml(f.id));
    return {};
  },

  async ujkod(b, r) {
    if (r !== 'admin') throw new Hiba(403, 'Ezt csak az oldal gazdája teheti meg.');
    const k = kodAlak(b.uj);
    if (k.length < 6 || k.length > 40) throw new Hiba(400, 'A kód 6–40 karakter hosszú legyen.');
    if (k === kodAlak(ADMIN)) throw new Hiba(400, 'A kollégák kódja nem egyezhet meg a gazda jelszavával.');
    await db('SET', K_KOD, k);
    return { kodnev: k };
  },

  async kod(b, r) {
    if (r !== 'admin') throw new Hiba(403, 'Ezt csak az oldal gazdája teheti meg.');
    return { kodnev: await db('GET', K_KOD) };
  },

  async visszatolt(b, r, req) {
    if (r !== 'admin') throw new Hiba(403, 'Ezt csak az oldal gazdája teheti meg.');
    const be = b.feladat || {};
    if (!/^[a-z0-9]{8,20}$/.test(String(be.id || ''))) throw new Hiba(400, 'Hibás mentésfájl.');
    const f = { id: be.id, ...tisztit(be, req), letrehozva: Number(be.letrehozva) || Date.now(), modositva: Number(be.modositva) || Date.now(), tulaj: /^[a-f0-9]{64}$/.test(be.tulaj) ? be.tulaj : '' };
    await tarol(f, f.tipus === 'html' ? htmlEllenor(b.html) : undefined);
    return {};
  }
};

module.exports = async (req, res) => {
  const kuld = (status, adat, cache) => {
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', cache || 'no-store');
    res.end(JSON.stringify(adat));
  };
  try {
    const keres = new URL(req.url, 'http://x').searchParams;

    if (req.method === 'GET' && keres.has('f')) { // diákoknak: egyetlen feladat, kód nélkül
      if (!DB_URL || !DB_TOKEN) throw new Hiba(500, 'Az adatbázis még nincs összekötve az oldallal.');
      const f = await betolt(keres.get('f'));
      const ki = { cim: f.cim, tipus: f.tipus, url: f.url };
      if (f.tipus === 'html') ki.html = await db('GET', kHtml(f.id));
      return kuld(200, ki, 'public, max-age=0, s-maxage=60'); // egy osztály 30 gépe így egyetlen adatbázis-olvasás
    }

    if (req.method === 'GET') { // ellenőrzés + napi ébresztés, hogy az adatbázist ne archiválják
      let adatbazis = 'nincs összekötve';
      if (DB_URL && DB_TOKEN) { try { await db('SET', 'feladatpolc:ebren', String(Date.now())); adatbazis = 'működik'; } catch { adatbazis = 'hibát jelez'; } }
      return kuld(200, { oldal: 'Feladatpolc', adatbazis, adminjelszo: ADMIN.length >= 8 ? 'beállítva' : ADMIN ? 'túl rövid (legalább 8 karakter kell)' : 'hiányzik' });
    }

    if (req.method !== 'POST') throw new Hiba(405, 'Nem támogatott kérés.');
    if (!DB_URL || !DB_TOKEN) throw new Hiba(500, 'Az adatbázis még nincs összekötve az oldallal.');
    if (ADMIN.length < 8) throw new Hiba(500, 'Az ADMIN_JELSZO nincs beállítva, vagy 8 karakternél rövidebb.');
    let b = req.body;
    if (typeof b === 'string') b = JSON.parse(b);
    if (!b || typeof b !== 'object') throw new Hiba(400, 'Hibás kérés.');
    if (!Object.hasOwn(muveletek, b.op)) throw new Hiba(400, 'Ismeretlen művelet.');
    await fekez(req);
    const r = await szerep(req, b.kod);
    return kuld(200, await muveletek[b.op](b, r, req));
  } catch (e) {
    if (!e.status) console.error(e);
    return kuld(e.status || 500, { hiba: e.status ? e.message : 'Váratlan hiba történt a szerveren.' });
  }
};
