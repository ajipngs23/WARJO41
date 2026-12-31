// WARJO41 — Cloudflare Worker, mode SPLIT (2 database):
//   • Cloudflare D1 (warjo41-katalog): katalog publik (pengaturan, produk, iklan, hadiah, tarif) + file foto/video
//   • Supabase: login, member, pesanan, poin (sumber utama data; katalog disalin ke D1 lewat /api/sync & cron)
// Pengunjung yang buka katalog & foto tidak menyentuh Supabase sama sekali.
// Develop Program By (Fuad&Norman)
const SUPA = 'https://zjvhmgyafutqwdecmktb.supabase.co';
const ANON = 'sb_publishable_TskfsiiZ_h_dcHjrHVUxuw_cJw-xA9y';            // kunci publik (sama dengan di index.html)
const SUPA_LAMA_FOTO = 'https://cxudofsykdxrnowagwgb.supabase.co/storage/v1/object/public/foto/';
const SETAHUN = 'public, max-age=31536000, immutable';
const POTONG = 1500000;                  // D1 maks ~2 MB per baris → file dipecah per 1,5 MB
const TABEL = {                          // tabel katalog yang disalin Supabase → D1
  settings: ['key', 'value'],
  products: ['id', 'nama', 'kategori', 'deskripsi', 'harga', 'harga_slof', 'harga_ball', 'isi_slof', 'isi_ball', 'berat_gram', 'stok', 'foto_url', 'aktif', 'created_at'],
  popups: ['id', 'judul', 'gambar_url', 'link', 'teks_tombol', 'aktif', 'mulai', 'selesai', 'urutan', 'posisi', 'created_at'],
  rewards: ['id', 'nama', 'deskripsi', 'poin', 'stok', 'foto_url', 'aktif', 'created_at'],
  tarif_manual: ['id', 'kota', 'tarif_per_kg', 'etd'],
};

const json = (d, s = 200, cc = 'no-store') => new Response(JSON.stringify(d), { status: s, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': cc } });
const bool = r => { for (const k of ['aktif']) if (k in r) r[k] = !!r[k]; return r; };

// ---------- Auth: cek token login Supabase (dan admin bila perlu) ----------
async function siapa(request, perluAdmin) {
  const tok = (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  if (!tok || tok === ANON) return null;
  const h = { apikey: ANON, authorization: 'Bearer ' + tok };
  const u = await fetch(SUPA + '/auth/v1/user', { headers: h });
  if (!u.ok) return null;
  const user = await u.json();
  if (!perluAdmin) return user;
  const p = await fetch(`${SUPA}/rest/v1/profiles?select=role&id=eq.${user.id}`, { headers: h });
  const rows = p.ok ? await p.json() : [];
  return rows[0]?.role === 'admin' ? user : null;
}

// ---------- Sinkron katalog Supabase → D1 ----------
async function sinkron(env, hanya) {
  const nama = hanya ? [hanya] : Object.keys(TABEL);
  const hasil = {};
  for (const t of nama) {
    const kol = TABEL[t];
    const r = await fetch(`${SUPA}/rest/v1/${t}?select=${kol.join(',')}`, { headers: { apikey: ANON, authorization: 'Bearer ' + ANON } });
    if (!r.ok) throw new Error(`${t} ${r.status}`);
    const rows = await r.json();
    const ins = env.DB.prepare(`INSERT INTO ${t} (${kol.join(',')}) VALUES (${kol.map(() => '?').join(',')})`);
    await env.DB.batch([env.DB.prepare(`DELETE FROM ${t}`),
      ...rows.map(x => ins.bind(...kol.map(k => typeof x[k] === 'boolean' ? (x[k] ? 1 : 0) : (x[k] ?? null))))]);
    hasil[t] = rows.length;
  }
  await env.DB.prepare(`INSERT OR REPLACE INTO meta(key,value) VALUES ('sync_${hanya || 'semua'}', ?)`).bind(String(Date.now())).run();
  return hasil;
}

// ---------- Data publik dari D1 ----------
async function dataPublik(env) {
  const ada = await env.DB.prepare('SELECT COUNT(*) n FROM settings').first();
  if (!ada?.n) await sinkron(env);            // D1 masih kosong → isi pertama kali dari Supabase
  const q = s => env.DB.prepare(s).all().then(r => r.results.map(bool));
  const [settings, products, popups, rewards] = await Promise.all([
    q('SELECT key,value FROM settings'),
    q('SELECT * FROM products WHERE aktif=1 ORDER BY nama'),
    q('SELECT * FROM popups WHERE aktif=1 ORDER BY urutan'),
    q('SELECT * FROM rewards WHERE aktif=1 ORDER BY poin'),
  ]);
  return json({ t: Date.now(), settings, products, popups, rewards }, 200, 'public, max-age=20');
}

// ---------- File foto/video di D1 ----------
async function simpanFile(env, path, mime, buf) {
  const u8 = new Uint8Array(buf), st = [env.DB.prepare('DELETE FROM foto WHERE path=?').bind(path), env.DB.prepare('DELETE FROM foto_part WHERE path=?').bind(path)];
  const n = Math.max(1, Math.ceil(u8.length / POTONG));
  for (let i = 0; i < n; i++) st.push(env.DB.prepare('INSERT INTO foto_part(path,idx,data) VALUES (?,?,?)').bind(path, i, u8.subarray(i * POTONG, (i + 1) * POTONG)));
  st.push(env.DB.prepare('INSERT INTO foto(path,mime,size,parts) VALUES (?,?,?,?)').bind(path, mime, u8.length, n));
  await env.DB.batch(st);
}
async function ambilFile(env, path, range) {
  const f = await env.DB.prepare('SELECT mime,size,parts FROM foto WHERE path=?').bind(path).first();
  if (!f) return null;
  const parts = await env.DB.prepare('SELECT data FROM foto_part WHERE path=? ORDER BY idx').bind(path).all();
  const out = new Uint8Array(f.size); let o = 0;
  for (const p of parts.results) { const b = new Uint8Array(p.data); out.set(b, o); o += b.length; }
  const h = { 'content-type': f.mime, 'cache-control': SETAHUN, 'access-control-allow-origin': '*', 'accept-ranges': 'bytes' };
  const m = /bytes=(\d*)-(\d*)/.exec(range || '');
  if (m) {                                       // video di iPhone butuh potongan (206)
    const a = m[1] ? +m[1] : Math.max(0, f.size - +m[2]), b = m[1] && m[2] ? Math.min(+m[2], f.size - 1) : f.size - 1;
    return new Response(out.subarray(a, b + 1), { status: 206, headers: { ...h, 'content-range': `bytes ${a}-${b}/${f.size}` } });
  }
  return new Response(out, { headers: h });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url), P = url.pathname, M = request.method;
    try {
      if (P === '/img/ping') return new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } });

      if (P === '/api/publik' && M === 'GET') return await dataPublik(env);

      // admin: salin ulang katalog dari Supabase; member login: hanya stok produk (setelah order/batal)
      if (P === '/api/sync' && M === 'POST') {
        const t = { produk: 'products', hadiah: 'rewards' }[url.searchParams.get('t')];
        if (t) {
          if (!await siapa(request, false)) return json({ error: 'Silakan login' }, 401);
          const last = await env.DB.prepare('SELECT value FROM meta WHERE key=?').bind('sync_' + t).first();
          if (last && Date.now() - +last.value < 15000) return json({ ok: true, skip: true });
          return json({ ok: true, n: await sinkron(env, t) });
        }
        if (!await siapa(request, true)) return json({ error: 'Hanya admin' }, 403);
        return json({ ok: true, n: await sinkron(env) });
      }

      // admin: upload foto/video → D1. Body = isi file, ?path=produk/123-nama.jpg
      if (P === '/api/foto' && M === 'POST') {
        if (!await siapa(request, true)) return json({ error: 'Hanya admin' }, 403);
        const path = url.searchParams.get('path') || '';
        if (!/^[\w\-./]+$/.test(path) || path.includes('..')) return json({ error: 'Nama file tidak valid' }, 400);
        const buf = await request.arrayBuffer();
        if (buf.byteLength > 25e6) return json({ error: 'File maks 25 MB' }, 413);
        await simpanFile(env, path, request.headers.get('content-type') || 'application/octet-stream', buf);
        await caches.default.delete(new Request(url.origin + '/img/' + path));
        return json({ ok: true, url: '/img/' + path });
      }

      if (P.startsWith('/img/') && M === 'GET') {
        const path = decodeURIComponent(P.slice(5));
        if (!/^[\w\-./]+$/.test(path) || path.includes('..')) return new Response('Bad path', { status: 400 });
        const cache = caches.default, kunci = new Request(url.origin + '/img/' + path);
        const range = request.headers.get('range');
        if (range) { const r = await ambilFile(env, path, range); if (r) return r; }
        let res = await cache.match(kunci);
        if (res) {                                   // foto lama yang masih ada di cache Cloudflare → pindahkan ke D1
          ctx.waitUntil((async () => { if (!await env.DB.prepare('SELECT 1 FROM foto WHERE path=?').bind(path).first())
            await simpanFile(env, path, res.headers.get('content-type') || 'image/jpeg', await res.clone().arrayBuffer()); })().catch(() => {}));
          return res;
        }
        res = await ambilFile(env, path);
        if (!res) {                                  // cadangan: storage Supabase lama (kalau sudah aktif lagi)
          const asli = await fetch(SUPA_LAMA_FOTO + path).catch(() => null);
          if (!asli || !asli.ok) return new Response('Not found', { status: 404, headers: { 'cache-control': 'no-store' } });
          const buf = await asli.arrayBuffer(), mime = asli.headers.get('content-type') || 'image/jpeg';
          ctx.waitUntil(simpanFile(env, path, mime, buf).catch(() => {}));
          res = new Response(buf, { headers: { 'content-type': mime, 'cache-control': SETAHUN } });
        }
        ctx.waitUntil(cache.put(kunci, res.clone()));
        return res;
      }
    } catch (e) { return json({ error: String(e.message || e) }, 500); }
    return env.ASSETS.fetch(request);
  },
  async scheduled(ev, env, ctx) { ctx.waitUntil(sinkron(env).catch(() => {})); }   // jaga-jaga: salin ulang katalog berkala
};
