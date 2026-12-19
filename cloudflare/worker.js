// Vista Bay hesap sunucusu — Cloudflare Workers + D1 sürümü (server/server.js ile aynı API)
// Kurulum: README.md → "Hesap sunucusu: Cloudflare ile kurulum". Tablolar ilk istekte otomatik oluşturulur.
//
// Bağlamalar (Worker → Settings):
//   D1 veritabanı      DB               (zorunlu)
//   Secret             ADMIN_PASSWORD   (zorunlu — admin hesabının şifresi)
//   Secret             TICKET_SECRET    (zorunlu — uzun rastgele bir metin)
//   Değişken           ADMIN_USER       (isteğe bağlı, varsayılan "admin")
//   Değişken           ALLOWED_ORIGINS  (isteğe bağlı, örn "https://vista.serli.net", varsayılan "*")
//   Değişken           ART_AUCTION_MIN  (isteğe bağlı, tablo açık artırma süresi dakika, varsayılan 30)
//   Değişken           CAR_AUCTION_MIN  (isteğe bağlı, araç müzayedesi süresi dakika, varsayılan 20)
//   Değişken           CITY_CYCLE_HOURS (isteğe bağlı, belediye seçim döngüsü, varsayılan 48 saat)
const TOKEN_TTL = 30 * 24 * 3600 * 1000, TICKET_TTL = 15 * 60 * 1000, MAX_SAVE = 256 * 1024, PBKDF2_ITER = 20000;
const NAME_RE = /^[a-zA-Z0-9_ğüşıöçĞÜŞİÖÇ]{3,14}$/;
const enc = new TextEncoder();
const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
const randHex = n => hex(crypto.getRandomValues(new Uint8Array(n)));
const b64u = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const b64uStr = s => b64u(enc.encode(s));
const unb64u = s => new TextDecoder().decode(Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0)));
function safeEq(a, b) { if (a.length !== b.length) return false; let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i); return r === 0; }
async function hashPass(pass, salt = randHex(16)) {
  const key = await crypto.subtle.importKey('raw', enc.encode(pass), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode(salt), iterations: PBKDF2_ITER }, key, 256);
  return { salt, hash: hex(bits) };
}
async function checkPass(u, pass) { return safeEq((await hashPass(pass, u.salt)).hash, u.hash); }
async function hmac(secret, body) { const k = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']); return b64u(await crypto.subtle.sign('HMAC', k, enc.encode(body))); }
// ---------------- database
let schemaReady = false;
async function schema(db) {
  if (schemaReady) return;
  await db.batch([
    db.prepare('CREATE TABLE IF NOT EXISTS users (k TEXT PRIMARY KEY, name TEXT, salt TEXT, hash TEXT, role TEXT, banned INTEGER DEFAULT 0, data TEXT, created INTEGER, saved INTEGER)'),
    db.prepare('CREATE TABLE IF NOT EXISTS tokens (t TEXT PRIMARY KEY, k TEXT, exp INTEGER)'),
    db.prepare('CREATE TABLE IF NOT EXISTS graves (id INTEGER PRIMARY KEY AUTOINCREMENT, k TEXT, name TEXT, words TEXT, cause TEXT, died INTEGER, flowers INTEGER DEFAULT 0)'),
    db.prepare('CREATE TABLE IF NOT EXISTS gflowers (gid INTEGER, k TEXT, day INTEGER, PRIMARY KEY (gid, k, day))'),
    db.prepare('CREATE TABLE IF NOT EXISTS city (k TEXT PRIMARY KEY, v TEXT)'),
    db.prepare('CREATE TABLE IF NOT EXISTS cands (cycle INTEGER, k TEXT, name TEXT, slogan TEXT, t INTEGER, PRIMARY KEY (cycle, k))'),
    db.prepare('CREATE TABLE IF NOT EXISTS votes (cycle INTEGER, k TEXT, cand TEXT, PRIMARY KEY (cycle, k))'),
    db.prepare('CREATE TABLE IF NOT EXISTS museum (id TEXT PRIMARY KEY, k TEXT, name TEXT, t INTEGER)'),
    db.prepare('CREATE TABLE IF NOT EXISTS art (id INTEGER PRIMARY KEY AUTOINCREMENT, k TEXT, seller TEXT, title TEXT, img TEXT, start INTEGER, bid INTEGER DEFAULT 0, bk TEXT, bidder TEXT, ends INTEGER, settled INTEGER DEFAULT 0, owner TEXT, collected INTEGER DEFAULT 1)'),
    db.prepare('CREATE TABLE IF NOT EXISTS credits (k TEXT PRIMARY KEY, amount INTEGER)'),
    db.prepare('CREATE TABLE IF NOT EXISTS lb (k TEXT PRIMARY KEY, name TEXT, s TEXT, t INTEGER)'),
    db.prepare('CREATE TABLE IF NOT EXISTS cars (id INTEGER PRIMARY KEY AUTOINCREMENT, k TEXT, seller TEXT, car TEXT, start INTEGER, bid INTEGER DEFAULT 0, bk TEXT, bidder TEXT, ends INTEGER, settled INTEGER DEFAULT 0, owner TEXT, collected INTEGER DEFAULT 1)'),
  ]);
  schemaReady = true;
}
const getUser = (db, k) => db.prepare('SELECT * FROM users WHERE k = ?').bind(k).first();
async function newToken(db, k) { const t = randHex(32); await db.prepare('INSERT INTO tokens (t, k, exp) VALUES (?, ?, ?)').bind(t, k, Date.now() + TOKEN_TTL).run(); return t; }
async function userFromReq(req, db) {
  const m = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.get('Authorization') || ''); if (!m) return null;
  const t = await db.prepare('SELECT * FROM tokens WHERE t = ?').bind(m[1]).first(); if (!t || t.exp < Date.now()) return null;
  const u = await getUser(db, t.k); if (!u || u.banned) return null;
  return { key: t.k, u, token: m[1] };
}
const profile = (k, u) => ({ user: u.name || k, role: u.role || 'player', data: u.data ? JSON.parse(u.data) : null, created: u.created });
// admin account is kept in sync with the ADMIN_PASSWORD secret
async function ensureAdmin(env, db) {
  const k = (env.ADMIN_USER || 'admin').toLowerCase(), u = await getUser(db, k);
  const h = await hashPass(env.ADMIN_PASSWORD);
  if (u) await db.prepare('UPDATE users SET salt = ?, hash = ?, role = ?, banned = 0 WHERE k = ?').bind(h.salt, h.hash, 'admin', k).run();
  else await db.prepare('INSERT INTO users (k, name, salt, hash, role, banned, data, created) VALUES (?, ?, ?, ?, ?, 0, NULL, ?)').bind(k, k, h.salt, h.hash, 'admin', Date.now()).run();
}
// best-effort rate limit (per Worker instance)
const hits = new Map();
// keyed by IP and, where known, by account: many friends on one Wi-Fi / mobile carrier share an IP
function limited(req, group, max, who = '') {
  const ip = req.headers.get('CF-Connecting-IP') || 'x', k = group + '|' + ip + '|' + who, now = Date.now();
  let h = hits.get(k); if (!h || h.t < now) { h = { n: 0, t: now + 60000 }; hits.set(k, h); }
  if (hits.size > 5000) hits.clear();
  return ++h.n > max;
}
async function body(req, max = MAX_SAVE + 4096) {
  const txt = await req.text(); if (txt.length > max) throw new Error('Veri çok büyük');
  try { return txt ? JSON.parse(txt) : {}; } catch (e) { throw new Error('Geçersiz veri'); }
}
// ---------------- routes
const routes = {
  'GET /api/health': async (req, env, db) => [200, { ok: true, name: 'vista-bay', platform: 'cloudflare' }],
  'POST /api/register': async (req, env, db) => {
    if (limited(req, 'reg', 40)) return [429, { error: 'Çok fazla deneme, biraz bekle' }];
    const { user, pass } = await body(req, 4096);
    if (typeof user !== 'string' || !NAME_RE.test(user)) return [400, { error: 'Kullanıcı adı 3-14 harf/rakam olmalı' }];
    if (typeof pass !== 'string' || pass.length < 4 || pass.length > 64) return [400, { error: 'Şifre 4-64 karakter olmalı' }];
    const k = user.toLowerCase();
    if (k === (env.ADMIN_USER || 'admin').toLowerCase() || await getUser(db, k)) return [409, { error: 'Bu kullanıcı adı alınmış' }];
    const h = await hashPass(pass);
    await db.prepare('INSERT INTO users (k, name, salt, hash, role, banned, data, created) VALUES (?, ?, ?, ?, ?, 0, NULL, ?)').bind(k, user, h.salt, h.hash, 'player', Date.now()).run();
    return [200, { token: await newToken(db, k), user, role: 'player', data: null }];
  },
  'POST /api/login': async (req, env, db) => {
    const { user, pass } = await body(req, 4096), k = String(user || '').toLowerCase();
    if (limited(req, 'login', 10, k) || limited(req, 'loginip', 150)) return [429, { error: 'Çok fazla deneme, biraz bekle' }];
    if (k === (env.ADMIN_USER || 'admin').toLowerCase()) {        // admin: compared with the secret directly (one hash at most)
      if (typeof pass !== 'string' || !safeEq(pass, String(env.ADMIN_PASSWORD))) return [401, { error: 'Kullanıcı adı ya da şifre yanlış' }];
      let u = await getUser(db, k);
      if (!u || u.role !== 'admin') { await ensureAdmin(env, db); u = await getUser(db, k); }
      return [200, { token: await newToken(db, k), ...profile(k, u) }];
    }
    const u = await getUser(db, k);
    if (!u || typeof pass !== 'string' || !await checkPass(u, pass)) return [401, { error: 'Kullanıcı adı ya da şifre yanlış' }];
    if (u.banned) return [403, { error: 'Bu hesap yasaklandı' }];
    return [200, { token: await newToken(db, k), ...profile(k, u) }];
  },
  'POST /api/logout': async (req, env, db) => { const a = await userFromReq(req, db); if (a) await db.prepare('DELETE FROM tokens WHERE t = ?').bind(a.token).run(); return [200, { ok: true }]; },
  'GET /api/me': async (req, env, db) => { const a = await userFromReq(req, db); return a ? [200, profile(a.key, a.u)] : [401, { error: 'Oturum geçersiz' }]; },
  'POST /api/save': async (req, env, db) => {
    const a = await userFromReq(req, db); if (!a) return [401, { error: 'Oturum geçersiz' }];
    if (limited(req, 'save', 30, a.key)) return [429, { error: 'Çok sık kayıt' }];
    const { data } = await body(req);
    if (!data || typeof data !== 'object') return [400, { error: 'Kayıt verisi yok' }];
    const now = Date.now(); await db.prepare('UPDATE users SET data = ?, saved = ? WHERE k = ?').bind(JSON.stringify(data), now, a.key).run();
    await db.prepare('INSERT OR REPLACE INTO lb (k, name, s, t) VALUES (?, ?, ?, ?)').bind(a.key, a.u.name || a.key, JSON.stringify(lbStats(data)), now).run();
    return [200, { ok: true, saved: now }];
  },
  'POST /api/ticket': async (req, env, db) => {
    const a = await userFromReq(req, db); if (!a) return [401, { error: 'Oturum geçersiz' }];
    const { aud } = await body(req, 1024);
    const b = b64uStr(JSON.stringify({ user: a.u.name || a.key, key: a.key, role: a.u.role || 'player', aud: String(aud || '').slice(0, 40), exp: Date.now() + TICKET_TTL }));
    return [200, { ticket: b + '.' + await hmac(env.TICKET_SECRET, b) }];
  },
  'POST /api/verify': async (req, env, db) => {
    if (limited(req, 'verify', 600)) return [429, { error: 'rate' }];
    const { ticket, aud } = await body(req, 2048);
    if (typeof ticket !== 'string' || ticket.length > 600) return [200, { ok: false }];
    const [b, sig] = ticket.split('.'); if (!b || !sig || !safeEq(await hmac(env.TICKET_SECRET, b), sig)) return [200, { ok: false }];
    let p; try { p = JSON.parse(unb64u(b)); } catch (e) { return [200, { ok: false }]; }
    if (!(p.exp > Date.now())) return [200, { ok: false }];
    if (aud !== undefined && p.aud !== String(aud)) return [200, { ok: false, reason: 'aud' }];
    const u = await getUser(db, p.key); if (!u) return [200, { ok: false }];
    return [200, { ok: !u.banned, banned: !!u.banned, user: u.name || p.key, role: u.role || 'player' }];
  },
  // ---------------- cemetery: permanent gravestones shared by every player
  'GET /api/graves': async (req, env, db) => {
    if (limited(req, 'graves', 300)) return [429, { error: 'rate' }];
    const { results } = await db.prepare('SELECT id, name, words, cause, died, flowers FROM graves ORDER BY id DESC LIMIT 120').all();
    return [200, { graves: results }];
  },
  'POST /api/graves': async (req, env, db) => {
    const a = await userFromReq(req, db); if (!a) return [401, { error: 'Oturum geçersiz' }];
    if (limited(req, 'grave', 4, a.key)) return [429, { error: 'Çok sık' }];
    const last = await db.prepare('SELECT MAX(died) AS t FROM graves WHERE k = ?').bind(a.key).first();
    if (last && last.t && Date.now() - last.t < 60000) return [429, { error: 'Çok sık' }];
    const { words, cause } = await body(req, 2048);
    const clean = (v, n) => String(v || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, n);
    const g = { name: a.u.name || a.key, words: clean(words, 60), cause: clean(cause, 40), died: Date.now(), flowers: 0 };
    const res = await db.prepare('INSERT INTO graves (k, name, words, cause, died, flowers) VALUES (?, ?, ?, ?, ?, 0)').bind(a.key, g.name, g.words, g.cause, g.died).run();
    g.id = res.meta && res.meta.last_row_id;
    await db.prepare('DELETE FROM graves WHERE k = ? AND id NOT IN (SELECT id FROM graves WHERE k = ? ORDER BY id DESC LIMIT 3)').bind(a.key, a.key).run();
    return [200, { grave: g }];
  },
  'POST /api/graves/flower': async (req, env, db) => {
    const a = await userFromReq(req, db); if (!a) return [401, { error: 'Oturum geçersiz' }];
    if (limited(req, 'flower', 30, a.key)) return [429, { error: 'rate' }];
    const { id } = await body(req, 512), gid = Math.floor(+id), day = Math.floor(Date.now() / 86400000);
    const g = await db.prepare('SELECT id, flowers FROM graves WHERE id = ?').bind(gid).first(); if (!g) return [404, { error: 'Mezar yok' }];
    const ins = await db.prepare('INSERT OR IGNORE INTO gflowers (gid, k, day) VALUES (?, ?, ?)').bind(gid, a.key, day).run();
    if (ins.meta && ins.meta.changes) { await db.prepare('UPDATE graves SET flowers = flowers + 1 WHERE id = ?').bind(gid).run(); await db.prepare('DELETE FROM gflowers WHERE day < ?').bind(day - 1).run(); return [200, { flowers: g.flowers + 1 }]; }
    return [200, { flowers: g.flowers }];
  },
  'POST /api/admin/grave': async (req, env, db) => {
    const a = await userFromReq(req, db); if (!a || a.u.role !== 'admin') return [403, { error: 'Yetki yok' }];
    const { id } = await body(req, 512); await db.prepare('DELETE FROM graves WHERE id = ?').bind(Math.floor(+id)).run(); return [200, { ok: true }];
  },
  'GET /api/admin/users': async (req, env, db) => {
    const a = await userFromReq(req, db); if (!a || a.u.role !== 'admin') return [403, { error: 'Yetki yok' }];
    const { results } = await db.prepare('SELECT k, name, role, banned, data, saved FROM users ORDER BY created DESC LIMIT 500').all();
    return [200, { users: results.map(u => ({ user: u.name || u.k, role: u.role, banned: !!u.banned, money: u.data ? (JSON.parse(u.data).money || 0) : 0, saved: u.saved })) }];
  },
  'POST /api/admin/ban': async (req, env, db) => {
    const a = await userFromReq(req, db); if (!a || a.u.role !== 'admin') return [403, { error: 'Yetki yok' }];
    const { user, ban } = await body(req, 1024), k = String(user || '').toLowerCase(), u = await getUser(db, k);
    if (!u) return [404, { error: 'Böyle bir hesap yok' }];
    if (u.role === 'admin') return [400, { error: 'Admin yasaklanamaz' }];
    await db.prepare('UPDATE users SET banned = ? WHERE k = ?').bind(ban ? 1 : 0, k).run();
    if (ban) await db.prepare('DELETE FROM tokens WHERE k = ?').bind(k).run();
    return [200, { ok: true, user: u.name, banned: !!ban }];
  },
  'POST /api/admin/edit': async (req, env, db) => {
    const a = await userFromReq(req, db); if (!a || a.u.role !== 'admin') return [403, { error: 'Yetki yok' }];
    if (limited(req, 'admedit', 60, a.key)) return [429, { error: 'Çok sık' }];
    const { user, op, amount } = await body(req, 1024), k = String(user || '').toLowerCase(), u = await getUser(db, k), amt = Math.round(+amount || 0);
    if (!u) return [404, { error: 'Böyle bir hesap yok' }];
    if (!ADM_OPS.includes(op)) return [400, { error: 'Bilinmeyen işlem' }];
    if (u.role === 'admin' && op === 'wipe' && k !== a.key) return [400, { error: 'Başka bir adminin kaydı silinemez' }];
    if (!Number.isFinite(amt) || Math.abs(amt) > 1e9) return [400, { error: 'Geçersiz miktar' }];
    let data = u.data ? JSON.parse(u.data) : null;
    if (op !== 'summary') {
      data = admApply(data, op, amt); const now = Date.now();
      await db.prepare('UPDATE users SET data = ?, saved = ? WHERE k = ?').bind(data ? JSON.stringify(data) : null, now, k).run();
      if (data) await db.prepare('INSERT OR REPLACE INTO lb (k, name, s, t) VALUES (?, ?, ?, ?)').bind(k, u.name || k, JSON.stringify(lbStats(data)), now).run(); else await db.prepare('DELETE FROM lb WHERE k = ?').bind(k).run();
    }
    return [200, { ok: true, user: u.name || k, op, sum: admSummary(data) }];
  },
  'POST /api/admin/money': async (req, env, db) => {
    const a = await userFromReq(req, db); if (!a || a.u.role !== 'admin') return [403, { error: 'Yetki yok' }];
    const { user, amount } = await body(req, 1024), k = String(user || '').toLowerCase(), u = await getUser(db, k), amt = Math.round(+amount);
    if (!u) return [404, { error: 'Böyle bir hesap yok' }];
    if (!Number.isFinite(amt) || Math.abs(amt) > 1e9) return [400, { error: 'Geçersiz miktar' }];
    const data = u.data ? JSON.parse(u.data) : {}; data.money = Math.max(0, (data.money || 0) + amt);
    await db.prepare('UPDATE users SET data = ? WHERE k = ?').bind(JSON.stringify(data), k).run();
    return [200, { ok: true, money: data.money }];
  },
};
// ---------------- 🏛 mayor elections: a 48 h cycle in real time — 12 h candidacy, 24 h voting, 12 h results.
// Same rules as server/server.js. The count happens lazily on the first request after voting closes.
const CITY = { maxCands: 10, minAge: 10 * 60 * 1000, taxes: [0, 5, 10, 15], defTax: 5, taxCd: 3600 * 1000, festCd: 6 * 3600 * 1000, festLen: 20 * 60 * 1000 };
const cityLen = env => (+env.CITY_CYCLE_HOURS || 48) * 3600 * 1000;
const cleanText = (v, n) => String(v || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, n);
function cityClock(env, now = Date.now()) {
  const L = cityLen(env), cycle = Math.floor(now / L), t = now - cycle * L, runEnd = L * 0.25, voteEnd = L * 0.75;
  const phase = t < runEnd ? 'run' : t < voteEnd ? 'vote' : 'result';
  return { cycle, phase, endsAt: cycle * L + (phase === 'run' ? runEnd : phase === 'vote' ? voteEnd : L), now, L, voteEnd };
}
async function cityState(env, db) {
  const row = await db.prepare("SELECT v FROM city WHERE k = 'state'").first();
  const S = row ? JSON.parse(row.v) : { counted: -1, mayor: null, tax: CITY.defTax };
  const C = cityClock(env), done = C.phase === 'result' ? C.cycle : C.cycle - 1;
  let dirty = !row;
  if (S.counted < done) {
    const { results: list } = await db.prepare('SELECT k, name, slogan, t FROM cands WHERE cycle = ? ORDER BY t').bind(done).all();
    const { results: tally } = await db.prepare('SELECT cand, COUNT(*) AS n FROM votes WHERE cycle = ? GROUP BY cand').bind(done).all();
    const n = {}; let total = 0; for (const r of tally) { n[r.cand] = r.n; total += r.n; }
    const best = list.slice().sort((a, b) => (n[b.k] || 0) - (n[a.k] || 0) || a.t - b.t)[0];
    if (best && (n[best.k] || 0) > 0) { S.mayor = { k: best.k, name: best.name, since: done * C.L + C.voteEnd, votes: n[best.k], total, slogan: best.slogan }; S.tax = CITY.defTax; S.festT = 0; }
    S.counted = done; S.result = { cycle: done, total, list: list.map(c => ({ name: c.name, slogan: c.slogan, votes: n[c.k] || 0 })) };
    await db.batch([db.prepare('DELETE FROM cands WHERE cycle < ?').bind(done - 2), db.prepare('DELETE FROM votes WHERE cycle < ?').bind(done - 2)]);
    dirty = true;
  }
  if (S.festival && S.festival.until < Date.now()) { S.festival = null; dirty = true; }
  if (dirty) await saveCity(db, S);
  return S;
}
const saveCity = (db, S) => db.prepare("INSERT INTO city (k, v) VALUES ('state', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").bind(JSON.stringify(S)).run();
async function cityView(env, db, a) {
  const S = await cityState(env, db), C = cityClock(env);
  const { results: list } = await db.prepare('SELECT k, name, slogan FROM cands WHERE cycle = ? ORDER BY t').bind(C.cycle).all();
  const mine = a ? await db.prepare('SELECT cand FROM votes WHERE cycle = ? AND k = ?').bind(C.cycle, a.key).first() : null;
  return {
    now: C.now, cycle: C.cycle, phase: C.phase, endsAt: C.endsAt,
    candidates: C.phase === 'result' ? [] : list.map(c => ({ name: c.name, slogan: c.slogan })),
    result: S.result || null, mayor: S.mayor ? { name: S.mayor.name, since: S.mayor.since, votes: S.mayor.votes, total: S.mayor.total, slogan: S.mayor.slogan || '' } : null,
    tax: S.tax ?? CITY.defTax, festival: S.festival || null, note: S.note || null,
    me: a ? { candidate: list.some(c => c.k === a.key), voted: mine ? (list.find(c => c.k === mine.cand) || {}).name || true : null, mayor: !!(S.mayor && S.mayor.k === a.key), taxReadyIn: Math.max(0, (S.taxT || 0) + CITY.taxCd - Date.now()), festReadyIn: Math.max(0, (S.festT || 0) + CITY.festCd - Date.now()) } : null,
  };
}
async function mayorOnly(req, env, db) { const a = await userFromReq(req, db), S = await cityState(env, db); return a && S.mayor && S.mayor.k === a.key ? [a, S] : [null, S]; }
const cityRoutes = {
  'GET /api/city': async (req, env, db) => [200, await cityView(env, db, await userFromReq(req, db))],
  'POST /api/city/run': async (req, env, db) => {
    const a = await userFromReq(req, db); if (!a) return [401, { error: 'Aday olmak için giriş yap' }];
    if (limited(req, 'city', 30, a.key)) return [429, { error: 'Çok sık' }];
    const C = cityClock(env); if (C.phase !== 'run') return [400, { error: 'Adaylık dönemi değil' }];
    const cnt = await db.prepare('SELECT COUNT(*) AS n FROM cands WHERE cycle = ?').bind(C.cycle).first();
    if (await db.prepare('SELECT 1 FROM cands WHERE cycle = ? AND k = ?').bind(C.cycle, a.key).first()) return [400, { error: 'Zaten adaysın' }];
    if (cnt && cnt.n >= CITY.maxCands) return [400, { error: 'Aday listesi dolu' }];
    const { slogan } = await body(req, 1024);
    await db.prepare('INSERT INTO cands (cycle, k, name, slogan, t) VALUES (?, ?, ?, ?, ?)').bind(C.cycle, a.key, a.u.name || a.key, cleanText(slogan, 60), Date.now()).run();
    return [200, await cityView(env, db, a)];
  },
  'POST /api/city/vote': async (req, env, db) => {
    const a = await userFromReq(req, db); if (!a) return [401, { error: 'Oy vermek için giriş yap' }];
    if (limited(req, 'city', 30, a.key)) return [429, { error: 'Çok sık' }];
    const C = cityClock(env); if (C.phase !== 'vote') return [400, { error: 'Oylama dönemi değil' }];
    if (Date.now() - (a.u.created || 0) < CITY.minAge) return [400, { error: 'Yeni hesaplar 10 dakika sonra oy verebilir' }];
    const { name } = await body(req, 512);
    const c = await db.prepare('SELECT k FROM cands WHERE cycle = ? AND (name = ? OR k = ?)').bind(C.cycle, String(name || ''), String(name || '').toLowerCase()).first();
    if (!c) return [404, { error: 'Böyle bir aday yok' }];
    const ins = await db.prepare('INSERT OR IGNORE INTO votes (cycle, k, cand) VALUES (?, ?, ?)').bind(C.cycle, a.key, c.k).run();
    if (!(ins.meta && ins.meta.changes)) return [400, { error: 'Bu seçimde oyunu kullandın' }];
    return [200, await cityView(env, db, a)];
  },
  'POST /api/city/tax': async (req, env, db) => {
    const [a, S] = await mayorOnly(req, env, db); if (!a) return [403, { error: 'Sadece belediye başkanı' }];
    const { rate } = await body(req, 256), r = Math.round(+rate);
    if (!CITY.taxes.includes(r)) return [400, { error: 'Geçersiz oran' }];
    if (Date.now() - (S.taxT || 0) < CITY.taxCd) return [429, { error: 'Vergi oranı saatte bir değişebilir' }];
    S.tax = r; S.taxT = Date.now(); await saveCity(db, S); return [200, await cityView(env, db, a)];
  },
  'POST /api/city/festival': async (req, env, db) => {
    const [a, S] = await mayorOnly(req, env, db); if (!a) return [403, { error: 'Sadece belediye başkanı' }];
    if (Date.now() - (S.festT || 0) < CITY.festCd) return [429, { error: 'Festival 6 saatte bir düzenlenebilir' }];
    S.festT = Date.now(); S.festival = { until: Date.now() + CITY.festLen, by: S.mayor.name }; await saveCity(db, S); return [200, await cityView(env, db, a)];
  },
  'POST /api/city/note': async (req, env, db) => {
    const [a, S] = await mayorOnly(req, env, db); if (!a) return [403, { error: 'Sadece belediye başkanı' }];
    if (limited(req, 'citynote', 6, a.key)) return [429, { error: 'Çok sık' }];
    const { text } = await body(req, 512); S.note = { text: cleanText(text, 90), t: Date.now() }; await saveCity(db, S); return [200, await cityView(env, db, a)];
  },
  'POST /api/admin/city': async (req, env, db) => {
    const a = await userFromReq(req, db); if (!a || a.u.role !== 'admin') return [403, { error: 'Yetki yok' }];
    const { user } = await body(req, 512), S = await cityState(env, db);
    if (user === '' || user == null) { S.mayor = null; await saveCity(db, S); return [200, await cityView(env, db, a)]; }
    const k = String(user).toLowerCase(), u = await getUser(db, k); if (!u) return [404, { error: 'Böyle bir hesap yok' }];
    S.mayor = { k, name: u.name || k, since: Date.now(), votes: 0, total: 0, appointed: true }; S.tax = CITY.defTax; await saveCity(db, S); return [200, await cityView(env, db, a)];
  },
};
Object.assign(routes, cityRoutes);
// ---------------- 🏆 leaderboards: computed from each cloud save (same rules in server/server.js and cloudflare/worker.js)
const LB_CATS = { money: 1, heist: 1, heists: 1, story: 1, police: 1, duel: 1, side: 1, treasure: 1, rec_jewel: -1, rec_casino: -1, rec_convoy: -1, rec_museum: -1, rec_cargo: -1, rec_finale: -1 };
const lbNum = (v, max) => { v = +v; return Number.isFinite(v) && v > 0 ? Math.min(Math.round(v), max) : 0; };
function lbStats(d) {
  const o = d || {}, h = o.life23 || {}, med = (o.life24 && o.life24.med) || {}, rec = h.rec || {}, side = (o.life25 && o.life25.done) || {}, l26 = o.life26 || {};
  const s = { money: lbNum(o.money, 1e9), heist: lbNum(h.best, 1e6), heists: lbNum(h.total, 1e5), story: lbNum(o.story, 99) * 100 + Math.min(99, Object.values(med).filter(v => v >= 3).length),
    police: lbNum(o.life22 && o.life22.xp, 1e7), duel: lbNum(l26.duW, 1e5), side: Object.values(side).reduce((a, v) => a + lbNum(v, 9), 0), treasure: lbNum(l26.found, 1e5) };
  for (const k of ['jewel', 'casino', 'convoy', 'museum', 'cargo', 'finale']) { const t = lbNum(rec[k], 36000); if (t >= 20) s['rec_' + k] = t; }
  return s;
}
// ---------------- 🛡 admin save editing (same operations in server/server.js and cloudflare/worker.js)
const ADM_OPS = ['summary', 'money_set', 'money_add', 'adult', 'unjail', 'divorce', 'unpet', 'story_reset', 'heist_reset', 'police_reset', 'wipe'];
function admSummary(d) {
  if (!d) return { empty: true };
  return { money: d.money || 0, story: d.story || 0, baby: d.baby ? Math.round(d.baby.grow || 0) : null, jail: !!d.jail, spouse: d.spouse ? d.spouse.name || '?' : null, family: !!d.family,
    pet: d.pet ? d.pet.name || d.pet.breed || 'evcil' : null, heists: d.life23 ? d.life23.total || 0 : 0, police: d.life22 ? d.life22.xp || 0 : 0, rank: d.life22 ? d.life22.rank || 0 : 0 };
}
function admApply(d, op, amt) {
  if (op === 'wipe') return null;
  d = d || {};
  if (op === 'money_set') d.money = Math.max(0, Math.min(1e9, amt));
  else if (op === 'money_add') d.money = Math.max(0, Math.min(1e9, (d.money || 0) + amt));
  else if (op === 'adult') d.baby = null;
  else if (op === 'unjail') d.jail = null;
  else if (op === 'divorce') { d.spouse = null; d.family = false; d.spouseHomes = {}; }
  else if (op === 'unpet') { d.pet = null; }
  else if (op === 'story_reset') { d.story = 0; d.life24 = null; d.life25 = null; }
  else if (op === 'heist_reset') d.life23 = null;
  else if (op === 'police_reset') d.life22 = null;
  return d;
}
async function lbView(db, c, a) {
  const dir = LB_CATS[c]; if (!dir) return null; const path = '$.' + c, ord = dir > 0 ? 'DESC' : 'ASC';
  const { results } = await db.prepare(`SELECT l.k AS k, l.name AS name, json_extract(l.s, ?) AS v FROM lb l JOIN users u ON u.k = l.k WHERE u.banned = 0 AND json_extract(l.s, ?) > 0 ORDER BY v ${ord} LIMIT 20`).bind(path, path).all();
  const total = (await db.prepare('SELECT COUNT(*) AS n FROM lb l JOIN users u ON u.k = l.k WHERE u.banned = 0 AND json_extract(l.s, ?) > 0').bind(path).first()).n;
  const top = results.map((r, i) => ({ r: i + 1, name: r.name, v: r.v, me: !!(a && r.k === a.key) }));
  let me = null;
  if (a) { const mine = await db.prepare('SELECT json_extract(s, ?) AS v FROM lb WHERE k = ?').bind(path, a.key).first(); if (mine && mine.v > 0) { const better = await db.prepare(`SELECT COUNT(*) AS n FROM lb l JOIN users u ON u.k = l.k WHERE u.banned = 0 AND json_extract(l.s, ?) ${dir > 0 ? '>' : '<'} ? AND json_extract(l.s, ?) > 0`).bind(path, mine.v, path).first(); me = { r: better.n + 1, v: mine.v }; } }
  return { c, total, top, me };
}
// ---------------- 🏛 museum donations & 🎨 painting auctions (same rules as server/server.js)
const ARTIFACT_IDS = ['trex', 'amonit', 'mamut', 'pterodaktil', 'sikke', 'amfora', 'migfer', 'mozaik', 'sandik', 'kadeh', 'mucevher', 'pusula'];
const artLen = env => (+env.ART_AUCTION_MIN || 30) * 60000;
const artPublic = o => ({ id: o.id, seller: o.seller, title: o.title, start: o.start, bid: o.bid, bidder: o.bidder, ends: o.ends, settled: !!o.settled });
async function addCredit(db, k, amt) { await db.prepare('INSERT INTO credits (k, amount) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET amount = amount + excluded.amount').bind(k, amt).run(); }
async function settleArt(db) {
  const now = Date.now(), { results } = await db.prepare('SELECT * FROM art WHERE settled = 0 AND ends <= ?').bind(now).all();
  for (const o of results) {
    if (o.bk) { await addCredit(db, o.k, o.bid); await db.prepare('UPDATE art SET settled = 1, owner = ?, collected = 0 WHERE id = ?').bind(o.bk, o.id).run(); }
    else await db.prepare('UPDATE art SET settled = 1, owner = ?, collected = 0 WHERE id = ?').bind(o.k, o.id).run();
  }
}
async function museumItems(db) { const { results } = await db.prepare('SELECT id, name, t FROM museum').all(); const o = {}; for (const r of results) o[r.id] = { name: r.name, t: r.t }; return o; }
const artRoutes = {
  'GET /api/lb': async (req, env, db) => { if (limited(req, 'lb', 60)) return [429, { error: 'Çok sık' }]; const c = new URL(req.url).searchParams.get('c') || 'money', v = await lbView(db, c, await userFromReq(req, db)); return v ? [200, v] : [400, { error: 'Bilinmeyen kategori' }]; },
  'GET /api/museum': async (req, env, db) => [200, { items: await museumItems(db) }],
  'POST /api/museum/donate': async (req, env, db) => {
    const a = await userFromReq(req, db); if (!a) return [401, { error: 'Bağış için giriş yap' }];
    if (limited(req, 'museum', 20, a.key)) return [429, { error: 'Çok sık' }];
    const { id } = await body(req, 256); if (!ARTIFACT_IDS.includes(id)) return [400, { error: 'Bilinmeyen eser' }];
    const ins = await db.prepare('INSERT OR IGNORE INTO museum (id, k, name, t) VALUES (?, ?, ?, ?)').bind(id, a.key, a.u.name || a.key, Date.now()).run();
    const items = await museumItems(db);
    return [200, { first: !!(ins.meta && ins.meta.changes), by: items[id] && items[id].name, items }];
  },
  'GET /api/art': async (req, env, db) => { await settleArt(db); const now = Date.now(), { results } = await db.prepare('SELECT id, seller, title, start, bid, bidder, ends, settled FROM art WHERE ends > ? ORDER BY ends').bind(now - 3600000).all(); return [200, { now, list: results.map(artPublic) }]; },
  'GET /api/art/img': async (req, env, db) => { const id = +new URL(req.url).searchParams.get('id'), o = await db.prepare('SELECT img FROM art WHERE id = ?').bind(id).first(); return o ? [200, { id, img: o.img }] : [404, { error: 'yok' }]; },
  'POST /api/art/list': async (req, env, db) => {
    const a = await userFromReq(req, db); if (!a) return [401, { error: 'Açık artırma için giriş yap' }];
    if (limited(req, 'artlist', 6, a.key)) return [429, { error: 'Çok sık' }];
    const { title, img, start } = await body(req, 90000), now = Date.now();
    if (typeof img !== 'string' || !/^data:image\/(jpeg|png);base64,[A-Za-z0-9+/=]+$/.test(img) || img.length > 80000) return [400, { error: 'Geçersiz resim' }];
    const act = await db.prepare('SELECT COUNT(*) AS n FROM art WHERE k = ? AND ends > ?').bind(a.key, now).first(); if (act && act.n >= 3) return [400, { error: 'Aynı anda en fazla 3 tablo' }];
    const o = { k: a.key, seller: a.u.name || a.key, title: cleanText(title, 40) || 'İsimsiz', img, start: Math.max(50, Math.min(1e6, Math.round(+start) || 100)), ends: now + artLen(env) };
    const r = await db.prepare('INSERT INTO art (k, seller, title, img, start, bid, ends, settled, collected) VALUES (?, ?, ?, ?, ?, 0, ?, 0, 1)').bind(o.k, o.seller, o.title, o.img, o.start, o.ends).run();
    o.id = r.meta && r.meta.last_row_id; o.bid = 0; o.bidder = null; o.settled = 0;
    await db.prepare('DELETE FROM art WHERE settled = 1 AND collected = 1 AND ends < ?').bind(now - 7 * 86400000).run();
    return [200, { item: artPublic(o) }];
  },
  'POST /api/art/bid': async (req, env, db) => {
    const a = await userFromReq(req, db); if (!a) return [401, { error: 'Teklif için giriş yap' }];
    if (limited(req, 'artbid', 30, a.key)) return [429, { error: 'Çok sık' }];
    await settleArt(db);
    const { id, amount } = await body(req, 512), amt = Math.round(+amount), o = await db.prepare('SELECT * FROM art WHERE id = ?').bind(Math.floor(+id)).first();
    if (!o || o.ends <= Date.now()) return [400, { error: 'Açık artırma bitti' }];
    if (o.k === a.key) return [400, { error: 'Kendi tablona teklif veremezsin' }];
    const min = o.bid ? Math.ceil(o.bid * 1.05) : o.start; if (!(amt >= min) || amt > 1e8) return [400, { error: `En az $${min}` }];
    // only succeeds if nobody else bid in between
    const up = await db.prepare('UPDATE art SET bid = ?, bk = ?, bidder = ?, ends = MAX(ends, ?) WHERE id = ? AND bid = ?').bind(amt, a.key, a.u.name || a.key, Date.now() + Math.min(60000, artLen(env) / 6), o.id, o.bid).run();
    if (!(up.meta && up.meta.changes)) return [409, { error: 'Bu arada başka teklif geldi, tekrar dene' }];
    if (o.bk) await addCredit(db, o.bk, o.bid);
    const n = await db.prepare('SELECT id, seller, title, start, bid, bidder, ends, settled FROM art WHERE id = ?').bind(o.id).first();
    return [200, { item: artPublic(n) }];
  },
  'GET /api/art/me': async (req, env, db) => {
    const a = await userFromReq(req, db); if (!a) return [401, { error: 'Giriş yap' }]; await settleArt(db);
    const c = await db.prepare('SELECT amount FROM credits WHERE k = ?').bind(a.key).first(), { results } = await db.prepare('SELECT id, title FROM art WHERE owner = ? AND collected = 0').bind(a.key).all();
    return [200, { credits: c ? c.amount : 0, pending: results }];
  },
  'POST /api/art/claim': async (req, env, db) => {
    const a = await userFromReq(req, db); if (!a) return [401, { error: 'Giriş yap' }]; await settleArt(db);
    const c = await db.prepare('SELECT amount FROM credits WHERE k = ?').bind(a.key).first(); await db.prepare('DELETE FROM credits WHERE k = ?').bind(a.key).run();
    const { results } = await db.prepare('SELECT id, title, img, k FROM art WHERE owner = ? AND collected = 0').bind(a.key).all();
    await db.prepare('UPDATE art SET collected = 1 WHERE owner = ? AND collected = 0').bind(a.key).run();
    return [200, { credits: c ? c.amount : 0, items: results.map(o => ({ id: o.id, title: o.title, img: o.img, sold: o.k !== a.key })) }];
  },
};
Object.assign(routes, artRoutes);
// ---------------- 🚗 used-car auctions (same rules as server/server.js)
const carLen = env => (+env.CAR_AUCTION_MIN || 20) * 60000;
const CAR_KINDS = ['sedan', 'sport', 'suv', 'pickup', 'van', 'super', 'bike', 'taxi', 'armored', 'stunt', 'ev', 'bus', 'cargo'];
const CAR_UP_KEYS = ['engine', 'grip', 'armor', 'turbo', 'nitro', 'kit', 'neon', 'rim', 'paint', 'charge', 'plate', 'winter'];
function cleanCar(c) {
  if (!c || typeof c !== 'object') return null;
  const kind = String(c.kind || ''), hex = String(c.hex || '').toLowerCase();
  if (!CAR_KINDS.includes(kind) || !/^[0-9a-f]{6}$/.test(hex)) return null;
  const up = {};
  for (const k of CAR_UP_KEYS) { const v = c.up && c.up[k]; if (typeof v === 'number' && isFinite(v)) up[k] = Math.max(-10, Math.min(1000, Math.round(v * 100) / 100)); else if (typeof v === 'string' && v.length <= 24 && /^[#\w -]*$/.test(v)) up[k] = v; else if (typeof v === 'boolean') up[k] = v; }
  return { kind, hex, up, name: cleanText(c.name, 32) || kind, km: Math.max(0, Math.min(1e6, Math.round(+c.km || 0))) };
}
const carPublic = o => ({ id: o.id, seller: o.seller, car: typeof o.car === 'string' ? JSON.parse(o.car) : o.car, start: o.start, bid: o.bid, bidder: o.bidder, ends: o.ends, settled: !!o.settled });
async function settleCars(db) {
  const now = Date.now(), { results } = await db.prepare('SELECT * FROM cars WHERE settled = 0 AND ends <= ?').bind(now).all();
  for (const o of results) {
    if (o.bk) { await addCredit(db, o.k, o.bid); await db.prepare('UPDATE cars SET settled = 1, owner = ?, collected = 0 WHERE id = ? AND settled = 0').bind(o.bk, o.id).run(); }
    else await db.prepare('UPDATE cars SET settled = 1, owner = ?, collected = 0 WHERE id = ? AND settled = 0').bind(o.k, o.id).run();
  }
}
Object.assign(routes, {
  'GET /api/cars': async (req, env, db) => { await settleCars(db); const now = Date.now(), { results } = await db.prepare('SELECT id, seller, car, start, bid, bidder, ends, settled FROM cars WHERE ends > ? ORDER BY ends').bind(now - 1800000).all(); return [200, { now, list: results.map(carPublic) }]; },
  'POST /api/cars/list': async (req, env, db) => {
    const a = await userFromReq(req, db); if (!a) return [401, { error: 'Müzayede için giriş yap' }];
    if (limited(req, 'carlist', 6, a.key)) return [429, { error: 'Çok sık' }];
    const { car, start } = await body(req, 4096), now = Date.now(), c = cleanCar(car);
    if (!c) return [400, { error: 'Geçersiz araç' }];
    const act = await db.prepare('SELECT COUNT(*) AS n FROM cars WHERE k = ? AND ends > ?').bind(a.key, now).first(); if (act && act.n >= 2) return [400, { error: 'Aynı anda en fazla 2 araç' }];
    const o = { k: a.key, seller: a.u.name || a.key, car: c, start: Math.max(500, Math.min(5e6, Math.round(+start) || 5000)), ends: now + carLen(env) };
    const r = await db.prepare('INSERT INTO cars (k, seller, car, start, bid, ends, settled, collected) VALUES (?, ?, ?, ?, 0, ?, 0, 1)').bind(o.k, o.seller, JSON.stringify(c), o.start, o.ends).run();
    o.id = r.meta && r.meta.last_row_id; o.bid = 0; o.bidder = null; o.settled = 0;
    await db.prepare('DELETE FROM cars WHERE settled = 1 AND collected = 1 AND ends < ?').bind(now - 7 * 86400000).run();
    return [200, { item: carPublic(o) }];
  },
  'POST /api/cars/bid': async (req, env, db) => {
    const a = await userFromReq(req, db); if (!a) return [401, { error: 'Teklif için giriş yap' }];
    if (limited(req, 'carbid', 30, a.key)) return [429, { error: 'Çok sık' }];
    await settleCars(db);
    const { id, amount } = await body(req, 512), amt = Math.round(+amount), o = await db.prepare('SELECT * FROM cars WHERE id = ?').bind(Math.floor(+id)).first();
    if (!o || o.ends <= Date.now()) return [400, { error: 'Müzayede bitti' }];
    if (o.k === a.key) return [400, { error: 'Kendi aracına teklif veremezsin' }];
    const min = o.bid ? Math.ceil(o.bid * 1.05) : o.start; if (!(amt >= min) || amt > 1e8) return [400, { error: `En az $${min}` }];
    const up = await db.prepare('UPDATE cars SET bid = ?, bk = ?, bidder = ?, ends = MAX(ends, ?) WHERE id = ? AND bid = ? AND settled = 0').bind(amt, a.key, a.u.name || a.key, Date.now() + Math.min(60000, carLen(env) / 6), o.id, o.bid).run();
    if (!(up.meta && up.meta.changes)) return [409, { error: 'Bu arada başka teklif geldi, tekrar dene' }];
    if (o.bk) await addCredit(db, o.bk, o.bid);
    const n = await db.prepare('SELECT id, seller, car, start, bid, bidder, ends, settled FROM cars WHERE id = ?').bind(o.id).first();
    return [200, { item: carPublic(n) }];
  },
  'GET /api/cars/me': async (req, env, db) => {
    const a = await userFromReq(req, db); if (!a) return [401, { error: 'Giriş yap' }]; await settleCars(db);
    const c = await db.prepare('SELECT amount FROM credits WHERE k = ?').bind(a.key).first(), { results } = await db.prepare('SELECT id, car FROM cars WHERE owner = ? AND collected = 0').bind(a.key).all();
    return [200, { credits: c ? c.amount : 0, pending: results.map(o => ({ id: o.id, name: JSON.parse(o.car).name })) }];
  },
  'POST /api/cars/claim': async (req, env, db) => {
    const a = await userFromReq(req, db); if (!a) return [401, { error: 'Giriş yap' }]; await settleCars(db);
    const c = await db.prepare('SELECT amount FROM credits WHERE k = ?').bind(a.key).first(); await db.prepare('DELETE FROM credits WHERE k = ?').bind(a.key).run();
    const { results } = await db.prepare('SELECT id, car, k, bid FROM cars WHERE owner = ? AND collected = 0').bind(a.key).all();
    await db.prepare('UPDATE cars SET collected = 1 WHERE owner = ? AND collected = 0').bind(a.key).run();
    return [200, { credits: c ? c.amount : 0, items: results.map(o => ({ id: o.id, car: JSON.parse(o.car), sold: o.k !== a.key, price: o.bid })) }];
  },
});
function corsHeaders(req, env) {
  const o = req.headers.get('Origin'), list = String(env.ALLOWED_ORIGINS || '*').split(',').map(s => s.trim());
  const allow = list.includes('*') ? (o || '*') : (o && list.includes(o) ? o : list[0]);
  return { 'Access-Control-Allow-Origin': allow, 'Vary': 'Origin', 'Access-Control-Allow-Headers': 'Content-Type, Authorization', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS' };
}
export default {
  async fetch(req, env) {
    const cors = corsHeaders(req, env);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    const json = (code, obj) => new Response(JSON.stringify(obj), { status: code, headers: { ...cors, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
    if (!env.DB) return json(500, { error: 'D1 veritabanı bağlanmamış (DB)' });
    if (!env.ADMIN_PASSWORD || !env.TICKET_SECRET) return json(500, { error: 'ADMIN_PASSWORD ve TICKET_SECRET ayarlanmamış' });
    const url = new URL(req.url), fn = routes[`${req.method} ${url.pathname}`];
    if (!fn) return json(404, { error: 'not found' });
    try { await schema(env.DB); const [code, obj] = await fn(req, env, env.DB); return json(code, obj); }
    catch (e) { return json(400, { error: e.message || 'Hata' }); }
  },
};
