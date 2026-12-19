// Vista Bay account server — zero dependencies (Node 18+)
// Accounts (scrypt-hashed passwords), cloud saves, admin role, bans, signed room tickets.
// Also serves the game's static files, so one deployment can host everything.
//
//   PORT=8787 ADMIN_USER=admin ADMIN_PASSWORD=admin node server/server.js
//
// Environment:
//   PORT              listen port (default 8787)
//   DATA_DIR          where db.json lives (default ./server/data)
//   ADMIN_USER        admin account name (default "admin")
//   ADMIN_PASSWORD    admin password (default "admin" — CHANGE THIS for a public server)
//   TICKET_SECRET     HMAC secret for room tickets (default: random per start)
//   CAR_AUCTION_MS    used-car auction length in ms (default 20 minutes)
//   ALLOWED_ORIGINS   comma separated CORS origins (default "*")
//   STATIC_DIR        folder with index.html (default: repository root); set to "" to disable
//   ART_AUCTION_MS    painting auction length (default 30 min; only change it for testing)
//   CITY_CYCLE_MS     length of one mayor election cycle (default 48 h; only change it for testing)
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = +process.env.PORT || 8787;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const ADMIN_USER = (process.env.ADMIN_USER || 'admin').toLowerCase();
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin';
const TICKET_SECRET = process.env.TICKET_SECRET || crypto.randomBytes(32).toString('hex');
const ORIGINS = (process.env.ALLOWED_ORIGINS || '*').split(',').map(s => s.trim()).filter(Boolean);
const STATIC_DIR = process.env.STATIC_DIR !== undefined ? process.env.STATIC_DIR : path.join(__dirname, '..');
const TOKEN_TTL = 30 * 24 * 3600 * 1000, TICKET_TTL = 15 * 60 * 1000, MAX_SAVE = 256 * 1024;
const NAME_RE = /^[a-zA-Z0-9_ğüşıöçĞÜŞİÖÇ]{3,14}$/;

// ---------------- storage (single JSON file, atomic writes)
let db = { users: {}, tokens: {} };
try { db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); } catch (e) { }
db.users = db.users || {}; db.tokens = db.tokens || {}; db.graves = db.graves || []; db.graveSeq = db.graveSeq || 0; db.gflowers = db.gflowers || {};
let saveTimer = null;
function persist() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = DB_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(db));
    fs.renameSync(tmp, DB_FILE);
  }, 300);
}
// ---------------- passwords
function hashPass(pass, salt = crypto.randomBytes(16).toString('hex')) { return { salt, hash: crypto.scryptSync(pass, salt, 64).toString('hex') }; }
function checkPass(u, pass) { const h = crypto.scryptSync(pass, u.salt, 64); return crypto.timingSafeEqual(h, Buffer.from(u.hash, 'hex')); }
// admin account is created / updated from the environment on every start
{
  const a = db.users[ADMIN_USER];
  if (!a || !checkPass(a, ADMIN_PASSWORD)) db.users[ADMIN_USER] = { ...(a || { data: null, created: Date.now() }), name: a ? a.name : ADMIN_USER, ...hashPass(ADMIN_PASSWORD), role: 'admin', banned: false };
  else a.role = 'admin';
  persist();
  if (ADMIN_PASSWORD === 'admin') console.warn('⚠  ADMIN_PASSWORD is the default "admin". Anyone who knows it gets admin powers — set ADMIN_PASSWORD before going public.');
}
// ---------------- tokens & tickets
function newToken(user) { const t = crypto.randomBytes(32).toString('hex'); db.tokens[t] = { user, exp: Date.now() + TOKEN_TTL }; persist(); return t; }
function userFromReq(req) {
  const m = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization || ''); if (!m) return null;
  const t = db.tokens[m[1]]; if (!t || t.exp < Date.now()) return null;
  const u = db.users[t.user]; if (!u || u.banned) return null;
  return { key: t.user, u, token: m[1] };
}
const b64 = s => Buffer.from(s).toString('base64url');
function signTicket(payload) { const body = b64(JSON.stringify(payload)); return body + '.' + crypto.createHmac('sha256', TICKET_SECRET).update(body).digest('base64url'); }
function readTicket(t) {
  if (typeof t !== 'string' || t.length > 600) return null;
  const [body, sig] = t.split('.'); if (!body || !sig) return null;
  const want = crypto.createHmac('sha256', TICKET_SECRET).update(body).digest('base64url');
  if (want.length !== sig.length || !crypto.timingSafeEqual(Buffer.from(want), Buffer.from(sig))) return null;
  try { const p = JSON.parse(Buffer.from(body, 'base64url').toString()); return p.exp > Date.now() ? p : null; } catch (e) { return null; }
}
const profile = (key, u) => ({ user: u.name || key, role: u.role || 'player', data: u.data || null, created: u.created });
// ---------------- rate limiting (per IP, per route group)
const hits = new Map();
// keyed by IP and, where known, by account: many friends on one Wi-Fi / mobile carrier share an IP
function limited(req, group, max, who = '', windowMs = 60000) {
  const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim(), k = group + '|' + ip + '|' + who, now = Date.now();
  let h = hits.get(k); if (!h || h.t < now) { h = { n: 0, t: now + windowMs }; hits.set(k, h); }
  return ++h.n > max;
}
setInterval(() => { const now = Date.now(); for (const [k, h] of hits) if (h.t < now) hits.delete(k); for (const t in db.tokens) if (db.tokens[t].exp < now) delete db.tokens[t]; }, 60000).unref();
// ---------------- http helpers
function cors(req, res) {
  const o = req.headers.origin;
  if (ORIGINS.includes('*')) res.setHeader('Access-Control-Allow-Origin', o || '*');
  else if (o && ORIGINS.includes(o)) res.setHeader('Access-Control-Allow-Origin', o);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
}
function send(res, code, obj) { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); }
function body(req, max = MAX_SAVE + 4096) {
  return new Promise((ok, fail) => {
    let n = 0; const chunks = [];
    req.on('data', c => { n += c.length; if (n > max) { fail(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { ok(chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {}); } catch (e) { fail(new Error('bad json')); } });
    req.on('error', fail);
  });
}
// ---------------- API
// ---------------- 🏛 mayor elections: a 48 h cycle in real time — 12 h candidacy, 24 h voting, 12 h results.
// The count happens lazily on the first request after voting closes. The winner governs until the next count.
const CITY = {
  cycle: +process.env.CITY_CYCLE_MS || 48 * 3600 * 1000, maxCands: 10, minAge: process.env.CITY_MIN_AGE_MS !== undefined ? +process.env.CITY_MIN_AGE_MS : 10 * 60 * 1000,
  taxes: [0, 5, 10, 15], defTax: 5, taxCd: 3600 * 1000, festCd: 6 * 3600 * 1000, festLen: 20 * 60 * 1000,
};
CITY.runEnd = CITY.cycle * 0.25; CITY.voteEnd = CITY.cycle * 0.75;
db.city = db.city || {}; db.city.state = db.city.state || { counted: -1, mayor: null, tax: CITY.defTax };
db.city.cands = db.city.cands || {}; db.city.votes = db.city.votes || {};
const cleanText = (v, n) => String(v || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, n);
function cityClock(now = Date.now()) {
  const cycle = Math.floor(now / CITY.cycle), t = now - cycle * CITY.cycle;
  const phase = t < CITY.runEnd ? 'run' : t < CITY.voteEnd ? 'vote' : 'result';
  return { cycle, phase, endsAt: cycle * CITY.cycle + (phase === 'run' ? CITY.runEnd : phase === 'vote' ? CITY.voteEnd : CITY.cycle), now };
}
const cityCands = cycle => (db.city.cands[cycle] = db.city.cands[cycle] || []);
function cityState() {
  const S = db.city.state, C = cityClock(), done = C.phase === 'result' ? C.cycle : C.cycle - 1;
  if (S.counted < done) {
    const list = db.city.cands[done] || [], votes = db.city.votes[done] || {}, n = {};
    for (const k in votes) n[votes[k]] = (n[votes[k]] || 0) + 1;
    const total = Object.keys(votes).length;
    const best = list.slice().sort((a, b) => (n[b.k] || 0) - (n[a.k] || 0) || a.t - b.t)[0];
    if (best && (n[best.k] || 0) > 0) { S.mayor = { k: best.k, name: best.name, since: done * CITY.cycle + CITY.voteEnd, votes: n[best.k], total, slogan: best.slogan }; S.tax = CITY.defTax; S.festT = 0; }
    S.counted = done; S.result = { cycle: done, total, list: list.map(c => ({ name: c.name, slogan: c.slogan, votes: n[c.k] || 0 })) };
    for (const k of Object.keys(db.city.cands)) if (+k < done - 2) { delete db.city.cands[k]; delete db.city.votes[k]; }
    persist();
  }
  if (S.festival && S.festival.until < Date.now()) S.festival = null;
  return S;
}
function cityView(a) {
  const S = cityState(), C = cityClock(), list = cityCands(C.cycle), votes = db.city.votes[C.cycle] || {};
  return {
    now: C.now, cycle: C.cycle, phase: C.phase, endsAt: C.endsAt,
    candidates: C.phase === 'result' ? [] : list.map(c => ({ name: c.name, slogan: c.slogan })),
    result: S.result || null, mayor: S.mayor ? { name: S.mayor.name, since: S.mayor.since, votes: S.mayor.votes, total: S.mayor.total, slogan: S.mayor.slogan || '' } : null,
    tax: S.tax ?? CITY.defTax, festival: S.festival || null, note: S.note || null,
    me: a ? { candidate: list.some(c => c.k === a.key), voted: votes[a.key] ? (list.find(c => c.k === votes[a.key]) || {}).name || true : null, mayor: !!(S.mayor && S.mayor.k === a.key), taxReadyIn: Math.max(0, (S.taxT || 0) + CITY.taxCd - Date.now()), festReadyIn: Math.max(0, (S.festT || 0) + CITY.festCd - Date.now()) } : null,
  };
}
// ---------------- 🏛 museum & 🎨 painting auctions
const ARTIFACT_IDS = ['trex', 'amonit', 'mamut', 'pterodaktil', 'sikke', 'amfora', 'migfer', 'mozaik', 'sandik', 'kadeh', 'mucevher', 'pusula'];
const ART_LEN = +process.env.ART_AUCTION_MS || 30 * 60 * 1000;
db.museum = db.museum || {}; db.art = db.art || []; db.artSeq = db.artSeq || 0; db.credits = db.credits || {};
const museumPublic = () => Object.fromEntries(Object.entries(db.museum).map(([id, o]) => [id, { name: o.name, t: o.t }]));
const artPublic = o => ({ id: o.id, seller: o.seller, title: o.title, start: o.start, bid: o.bid, bidder: o.bidder, ends: o.ends, settled: o.settled });
// ---------------- 🚗 used-car auctions (same credits as the art auction)
const CAR_LEN = +process.env.CAR_AUCTION_MS || 20 * 60 * 1000;
db.carAuc = db.carAuc || []; db.carSeq = db.carSeq || 0;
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
db.lb = db.lb || {};
for (const [k, u] of Object.entries(db.users)) if (u.data && !db.lb[k]) db.lb[k] = { name: u.name || k, s: lbStats(u.data), t: u.saved || 0 };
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
function lbView(c, a) {
  const dir = LB_CATS[c]; if (!dir) return null;
  const rows = Object.entries(db.lb).filter(([k, e]) => e.s && e.s[c] > 0 && db.users[k] && !db.users[k].banned).map(([k, e]) => ({ k, name: e.name, v: e.s[c] }));
  rows.sort((x, y) => dir > 0 ? y.v - x.v : x.v - y.v);
  const top = rows.slice(0, 20).map((r, i) => ({ r: i + 1, name: r.name, v: r.v, me: !!(a && r.k === a.key) }));
  let me = null; if (a) { const i = rows.findIndex(r => r.k === a.key); if (i >= 0) me = { r: i + 1, v: rows[i].v }; }
  return { c, total: rows.length, top, me };
}

const carPublic = o => ({ id: o.id, seller: o.seller, car: o.car, start: o.start, bid: o.bid, bidder: o.bidder, ends: o.ends, settled: o.settled });
// the car is stored as data only: kind, colour and the mod levels (whitelisted, clamped)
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
function settleCars() {
  const now = Date.now(); let ch = false;
  for (const o of db.carAuc) if (!o.settled && o.ends <= now) {
    o.settled = true; ch = true;
    if (o.bk) { db.credits[o.k] = (db.credits[o.k] || 0) + o.bid; o.owner = o.bk; }        // sold: money to the seller, car to the winner
    else o.owner = o.k;                                                                    // unsold: the car goes back
    o.collected = false;
  }
  if (ch) persist();
}
function settleArt() {
  const now = Date.now(); let ch = false;
  for (const o of db.art) if (!o.settled && o.ends <= now) {
    o.settled = true; ch = true;
    if (o.bk) { db.credits[o.k] = (db.credits[o.k] || 0) + o.bid; o.owner = o.bk; }      // sold: money to the seller, painting to the winner
    else o.owner = o.k;                                                                   // unsold: back to the painter
    o.collected = false;
  }
  if (ch) persist();
}
const routes = {
  'GET /api/health': async () => [200, { ok: true, name: 'vista-bay', users: Object.keys(db.users).length }],
  'POST /api/register': async (req) => {
    if (limited(req, 'reg', 40)) return [429, { error: 'Çok fazla deneme, biraz bekle' }];
    const { user, pass } = await body(req, 4096);
    if (typeof user !== 'string' || !NAME_RE.test(user)) return [400, { error: 'Kullanıcı adı 3-14 harf/rakam olmalı' }];
    if (typeof pass !== 'string' || pass.length < 4 || pass.length > 64) return [400, { error: 'Şifre 4-64 karakter olmalı' }];
    const key = user.toLowerCase();
    if (db.users[key]) return [409, { error: 'Bu kullanıcı adı alınmış' }];
    db.users[key] = { name: user, ...hashPass(pass), role: 'player', banned: false, data: null, created: Date.now() }; persist();
    return [200, { token: newToken(key), ...profile(key, db.users[key]) }];
  },
  'POST /api/login': async (req) => {
    const { user, pass } = await body(req, 4096);
    const key = String(user || '').toLowerCase(), u = db.users[key];
    if (limited(req, 'login', 10, key) || limited(req, 'loginip', 150)) return [429, { error: 'Çok fazla deneme, biraz bekle' }];
    if (!u || typeof pass !== 'string' || !checkPass(u, pass)) return [401, { error: 'Kullanıcı adı ya da şifre yanlış' }];
    if (u.banned) return [403, { error: 'Bu hesap yasaklandı' }];
    return [200, { token: newToken(key), ...profile(key, u) }];
  },
  'POST /api/logout': async (req) => { const a = userFromReq(req); if (a) { delete db.tokens[a.token]; persist(); } return [200, { ok: true }]; },
  'GET /api/me': async (req) => { const a = userFromReq(req); return a ? [200, profile(a.key, a.u)] : [401, { error: 'Oturum geçersiz' }]; },
  'POST /api/save': async (req) => {
    const a = userFromReq(req); if (!a) return [401, { error: 'Oturum geçersiz' }];
    if (limited(req, 'save', 30, a.key)) return [429, { error: 'Çok sık kayıt' }];
    const { data } = await body(req);
    if (!data || typeof data !== 'object') return [400, { error: 'Kayıt verisi yok' }];
    a.u.data = data; a.u.saved = Date.now(); db.lb[a.key] = { name: a.u.name || a.key, s: lbStats(data), t: a.u.saved }; persist();
    return [200, { ok: true, saved: a.u.saved }];
  },
  // a short-lived, signed proof of identity for one multiplayer room (aud = room code)
  'POST /api/ticket': async (req) => {
    const a = userFromReq(req); if (!a) return [401, { error: 'Oturum geçersiz' }];
    const { aud } = await body(req, 1024);
    return [200, { ticket: signTicket({ user: a.u.name || a.key, key: a.key, role: a.u.role || 'player', aud: String(aud || '').slice(0, 40), exp: Date.now() + TICKET_TTL }) }];
  },
  // room hosts verify the tickets of joining players / admin commands here
  'POST /api/verify': async (req) => {
    if (limited(req, 'verify', 600)) return [429, { error: 'rate' }];
    const { ticket, aud } = await body(req, 2048);
    const p = readTicket(ticket); if (!p) return [200, { ok: false }];
    const u = db.users[p.key];
    if (!u) return [200, { ok: false }];
    if (aud !== undefined && p.aud !== String(aud)) return [200, { ok: false, reason: 'aud' }];
    return [200, { ok: !u.banned, banned: !!u.banned, user: u.name || p.key, role: u.role || 'player' }];
  },
  // ---------------- cemetery: permanent gravestones shared by every player
  'GET /api/graves': async (req) => {
    if (limited(req, 'graves', 300)) return [429, { error: 'rate' }];
    return [200, { graves: db.graves.slice(-120).reverse().map(({ k, ...g }) => g) }];
  },
  'POST /api/graves': async (req) => {
    const a = userFromReq(req); if (!a) return [401, { error: 'Oturum geçersiz' }];
    if (limited(req, 'grave', 4, a.key)) return [429, { error: 'Çok sık' }];
    if (Date.now() - (a.u.lastGrave || 0) < 60000) return [429, { error: 'Çok sık' }];
    const { words, cause } = await body(req, 2048);
    const clean = (v, n) => String(v || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, n);
    const g = { id: ++db.graveSeq, k: a.key, name: a.u.name || a.key, words: clean(words, 60), cause: clean(cause, 40), died: Date.now(), flowers: 0 };
    a.u.lastGrave = g.died;
    const mine = db.graves.filter(o => o.k === a.key);
    if (mine.length >= 3) { const drop = new Set(mine.slice(0, mine.length - 2).map(o => o.id)); db.graves = db.graves.filter(o => !drop.has(o.id)); }
    db.graves.push(g); if (db.graves.length > 2000) db.graves.splice(0, db.graves.length - 2000);
    persist(); return [200, { grave: { ...g, k: undefined } }];
  },
  'POST /api/graves/flower': async (req) => {
    const a = userFromReq(req); if (!a) return [401, { error: 'Oturum geçersiz' }];
    if (limited(req, 'flower', 30, a.key)) return [429, { error: 'rate' }];
    const { id } = await body(req, 512), g = db.graves.find(o => o.id === +id); if (!g) return [404, { error: 'Mezar yok' }];
    const day = Math.floor(Date.now() / 86400000), key = `${g.id}|${a.key}|${day}`;
    if (!db.gflowers[key]) { db.gflowers[key] = day; g.flowers++; for (const k in db.gflowers) if (db.gflowers[k] < day - 1) delete db.gflowers[k]; persist(); }
    return [200, { flowers: g.flowers }];
  },
  'POST /api/admin/grave': async (req) => {
    const a = userFromReq(req); if (!a || a.u.role !== 'admin') return [403, { error: 'Yetki yok' }];
    const { id } = await body(req, 512); db.graves = db.graves.filter(o => o.id !== +id); persist(); return [200, { ok: true }];
  },
  // ---------------- 🏛 mayor elections (same rules as cloudflare/worker.js)
  'GET /api/city': async (req) => { const a = userFromReq(req); return [200, cityView(a)]; },
  'POST /api/city/run': async (req) => {
    const a = userFromReq(req); if (!a) return [401, { error: 'Aday olmak için giriş yap' }];
    if (limited(req, 'city', 30, a.key)) return [429, { error: 'Çok sık' }];
    const C = cityClock(); if (C.phase !== 'run') return [400, { error: 'Adaylık dönemi değil' }];
    const list = cityCands(C.cycle);
    if (list.some(c => c.k === a.key)) return [400, { error: 'Zaten adaysın' }];
    if (list.length >= CITY.maxCands) return [400, { error: 'Aday listesi dolu' }];
    const { slogan } = await body(req, 1024);
    list.push({ k: a.key, name: a.u.name || a.key, slogan: cleanText(slogan, 60), t: Date.now() }); persist();
    return [200, cityView(a)];
  },
  'POST /api/city/vote': async (req) => {
    const a = userFromReq(req); if (!a) return [401, { error: 'Oy vermek için giriş yap' }];
    if (limited(req, 'city', 30, a.key)) return [429, { error: 'Çok sık' }];
    const C = cityClock(); if (C.phase !== 'vote') return [400, { error: 'Oylama dönemi değil' }];
    if (Date.now() - (a.u.created || 0) < CITY.minAge) return [400, { error: 'Yeni hesaplar 10 dakika sonra oy verebilir' }];
    const { name } = await body(req, 512), c = cityCands(C.cycle).find(o => o.name === name || o.k === String(name || '').toLowerCase());
    if (!c) return [404, { error: 'Böyle bir aday yok' }];
    const v = db.city.votes[C.cycle] = db.city.votes[C.cycle] || {};
    if (v[a.key]) return [400, { error: 'Bu seçimde oyunu kullandın' }];
    v[a.key] = c.k; persist();
    return [200, cityView(a)];
  },
  'POST /api/city/tax': async (req) => {
    const a = userFromReq(req); const S = cityState(); if (!a || !S.mayor || S.mayor.k !== a.key) return [403, { error: 'Sadece belediye başkanı' }];
    const { rate } = await body(req, 256), r = Math.round(+rate);
    if (!CITY.taxes.includes(r)) return [400, { error: 'Geçersiz oran' }];
    if (Date.now() - (S.taxT || 0) < CITY.taxCd) return [429, { error: 'Vergi oranı saatte bir değişebilir' }];
    S.tax = r; S.taxT = Date.now(); persist(); return [200, cityView(a)];
  },
  'POST /api/city/festival': async (req) => {
    const a = userFromReq(req); const S = cityState(); if (!a || !S.mayor || S.mayor.k !== a.key) return [403, { error: 'Sadece belediye başkanı' }];
    if (Date.now() - (S.festT || 0) < CITY.festCd) return [429, { error: 'Festival 6 saatte bir düzenlenebilir' }];
    S.festT = Date.now(); S.festival = { until: Date.now() + CITY.festLen, by: S.mayor.name }; persist(); return [200, cityView(a)];
  },
  'POST /api/city/note': async (req) => {
    const a = userFromReq(req); const S = cityState(); if (!a || !S.mayor || S.mayor.k !== a.key) return [403, { error: 'Sadece belediye başkanı' }];
    if (limited(req, 'citynote', 6, a.key)) return [429, { error: 'Çok sık' }];
    const { text } = await body(req, 512); S.note = { text: cleanText(text, 90), t: Date.now() }; persist(); return [200, cityView(a)];
  },
  'POST /api/admin/city': async (req) => {
    const a = userFromReq(req); if (!a || a.u.role !== 'admin') return [403, { error: 'Yetki yok' }];
    const { user } = await body(req, 512), k = String(user || '').toLowerCase(), u = db.users[k], S = cityState();
    if (user === '' || user == null) { S.mayor = null; persist(); return [200, cityView(a)]; }
    if (!u) return [404, { error: 'Böyle bir hesap yok' }];
    S.mayor = { k, name: u.name || k, since: Date.now(), votes: 0, total: 0, appointed: true }; S.tax = CITY.defTax; persist(); return [200, cityView(a)];
  },
  // ---------------- 🏛 museum donations (first donor's name stays on the showcase) · 🎨 painting auctions
  // ---------------- 🏆 leaderboards
  'GET /api/lb': async (req) => { if (limited(req, 'lb', 60)) return [429, { error: 'Çok sık' }]; const c = new URL(req.url, 'http://x').searchParams.get('c') || 'money', v = lbView(c, userFromReq(req)); return v ? [200, v] : [400, { error: 'Bilinmeyen kategori' }]; },
  'GET /api/museum': async () => [200, { items: museumPublic() }],
  'POST /api/museum/donate': async (req) => {
    const a = userFromReq(req); if (!a) return [401, { error: 'Bağış için giriş yap' }];
    if (limited(req, 'museum', 20, a.key)) return [429, { error: 'Çok sık' }];
    const { id } = await body(req, 256);
    if (!ARTIFACT_IDS.includes(id)) return [400, { error: 'Bilinmeyen eser' }];
    if (db.museum[id]) return [200, { first: false, by: db.museum[id].name, items: museumPublic() }];
    db.museum[id] = { name: a.u.name || a.key, k: a.key, t: Date.now() }; persist();
    return [200, { first: true, items: museumPublic() }];
  },
  'GET /api/art': async () => { settleArt(); const now = Date.now(); return [200, { now, list: db.art.filter(o => o.ends > now - 3600000).map(artPublic) }]; },
  'GET /api/art/img': async (req) => { const id = +new URL(req.url, 'http://x').searchParams.get('id'), o = db.art.find(q => q.id === id); return o ? [200, { id, img: o.img }] : [404, { error: 'yok' }]; },
  'POST /api/art/list': async (req) => {
    const a = userFromReq(req); if (!a) return [401, { error: 'Açık artırma için giriş yap' }];
    if (limited(req, 'artlist', 6, a.key)) return [429, { error: 'Çok sık' }];
    settleArt();
    const { title, img, start } = await body(req, 90000), now = Date.now();
    if (typeof img !== 'string' || !/^data:image\/(jpeg|png);base64,[A-Za-z0-9+/=]+$/.test(img) || img.length > 80000) return [400, { error: 'Geçersiz resim' }];
    if (db.art.filter(o => o.k === a.key && o.ends > now).length >= 3) return [400, { error: 'Aynı anda en fazla 3 tablo' }];
    const o = { id: ++db.artSeq, k: a.key, seller: a.u.name || a.key, title: cleanText(title, 40) || 'İsimsiz', img, start: Math.max(50, Math.min(1e6, Math.round(+start) || 100)), bid: 0, bk: null, bidder: null, ends: now + ART_LEN, settled: false, owner: null, collected: true };
    db.art.push(o); db.art = db.art.filter(q => !q.settled || q.ends > now - 7 * 86400000 || !q.collected); persist();
    return [200, { item: artPublic(o) }];
  },
  'POST /api/art/bid': async (req) => {
    const a = userFromReq(req); if (!a) return [401, { error: 'Teklif için giriş yap' }];
    if (limited(req, 'artbid', 30, a.key)) return [429, { error: 'Çok sık' }];
    settleArt();
    const { id, amount } = await body(req, 512), o = db.art.find(q => q.id === +id), amt = Math.round(+amount);
    if (!o || o.ends <= Date.now()) return [400, { error: 'Açık artırma bitti' }];
    if (o.k === a.key) return [400, { error: 'Kendi tablona teklif veremezsin' }];
    const min = o.bid ? Math.ceil(o.bid * 1.05) : o.start; if (!(amt >= min) || amt > 1e8) return [400, { error: `En az $${min}` }];
    if (o.bk) db.credits[o.bk] = (db.credits[o.bk] || 0) + o.bid;              // the outbid player gets the money back
    o.bid = amt; o.bk = a.key; o.bidder = a.u.name || a.key; const ext = Math.min(60000, ART_LEN / 6); if (o.ends - Date.now() < ext) o.ends = Date.now() + ext;   // last-minute bids extend
    persist(); return [200, { item: artPublic(o) }];
  },
  'GET /api/art/me': async (req) => {
    const a = userFromReq(req); if (!a) return [401, { error: 'Giriş yap' }]; settleArt();
    return [200, { credits: db.credits[a.key] || 0, pending: db.art.filter(o => o.owner === a.key && !o.collected).map(o => ({ id: o.id, title: o.title })) }];
  },
  'POST /api/art/claim': async (req) => {
    const a = userFromReq(req); if (!a) return [401, { error: 'Giriş yap' }]; settleArt();
    const credits = db.credits[a.key] || 0; delete db.credits[a.key];
    const items = db.art.filter(o => o.owner === a.key && !o.collected).map(o => { o.collected = true; return { id: o.id, title: o.title, img: o.img, sold: o.k !== a.key }; });
    persist(); return [200, { credits, items }];
  },
  'GET /api/cars': async () => { settleCars(); const now = Date.now(); return [200, { now, list: db.carAuc.filter(o => o.ends > now - 1800000).map(carPublic) }]; },
  'POST /api/cars/list': async (req) => {
    const a = userFromReq(req); if (!a) return [401, { error: 'Müzayede için giriş yap' }];
    if (limited(req, 'carlist', 6, a.key)) return [429, { error: 'Çok sık' }];
    settleCars();
    const { car, start } = await body(req, 4096), now = Date.now(), c = cleanCar(car);
    if (!c) return [400, { error: 'Geçersiz araç' }];
    if (db.carAuc.filter(o => o.k === a.key && o.ends > now).length >= 2) return [400, { error: 'Aynı anda en fazla 2 araç' }];
    const o = { id: ++db.carSeq, k: a.key, seller: a.u.name || a.key, car: c, start: Math.max(500, Math.min(5e6, Math.round(+start) || 5000)), bid: 0, bk: null, bidder: null, ends: now + CAR_LEN, settled: false, owner: null, collected: true };
    db.carAuc.push(o); db.carAuc = db.carAuc.filter(q => !q.settled || q.ends > now - 7 * 86400000 || !q.collected); persist();
    return [200, { item: carPublic(o) }];
  },
  'POST /api/cars/bid': async (req) => {
    const a = userFromReq(req); if (!a) return [401, { error: 'Teklif için giriş yap' }];
    if (limited(req, 'carbid', 30, a.key)) return [429, { error: 'Çok sık' }];
    settleCars();
    const { id, amount } = await body(req, 512), o = db.carAuc.find(q => q.id === +id), amt = Math.round(+amount);
    if (!o || o.ends <= Date.now()) return [400, { error: 'Müzayede bitti' }];
    if (o.k === a.key) return [400, { error: 'Kendi aracına teklif veremezsin' }];
    const min = o.bid ? Math.ceil(o.bid * 1.05) : o.start; if (!(amt >= min) || amt > 1e8) return [400, { error: `En az $${min}` }];
    if (o.bk) db.credits[o.bk] = (db.credits[o.bk] || 0) + o.bid;              // the outbid player gets the money back
    o.bid = amt; o.bk = a.key; o.bidder = a.u.name || a.key; const ext = Math.min(60000, CAR_LEN / 6); if (o.ends - Date.now() < ext) o.ends = Date.now() + ext;
    persist(); return [200, { item: carPublic(o) }];
  },
  'GET /api/cars/me': async (req) => {
    const a = userFromReq(req); if (!a) return [401, { error: 'Giriş yap' }]; settleCars();
    return [200, { credits: db.credits[a.key] || 0, pending: db.carAuc.filter(o => o.owner === a.key && !o.collected).map(o => ({ id: o.id, name: o.car.name })) }];
  },
  'POST /api/cars/claim': async (req) => {
    const a = userFromReq(req); if (!a) return [401, { error: 'Giriş yap' }]; settleCars();
    const credits = db.credits[a.key] || 0; delete db.credits[a.key];
    const items = db.carAuc.filter(o => o.owner === a.key && !o.collected).map(o => { o.collected = true; return { id: o.id, car: o.car, sold: o.k !== a.key, price: o.bid }; });
    persist(); return [200, { credits, items }];
  },
  // ---------------- admin
  'GET /api/admin/users': async (req) => {
    const a = userFromReq(req); if (!a || a.u.role !== 'admin') return [403, { error: 'Yetki yok' }];
    return [200, { users: Object.entries(db.users).map(([k, u]) => ({ user: u.name || k, role: u.role, banned: !!u.banned, money: u.data && u.data.money || 0, saved: u.saved || null })) }];
  },
  'POST /api/admin/ban': async (req) => {
    const a = userFromReq(req); if (!a || a.u.role !== 'admin') return [403, { error: 'Yetki yok' }];
    const { user, ban } = await body(req, 1024), key = String(user || '').toLowerCase(), u = db.users[key];
    if (!u) return [404, { error: 'Böyle bir hesap yok' }];
    if (u.role === 'admin') return [400, { error: 'Admin yasaklanamaz' }];
    u.banned = !!ban; if (u.banned) for (const t in db.tokens) if (db.tokens[t].user === key) delete db.tokens[t];
    persist(); return [200, { ok: true, user: u.name, banned: u.banned }];
  },
  'POST /api/admin/edit': async (req) => {
    const a = userFromReq(req); if (!a || a.u.role !== 'admin') return [403, { error: 'Yetki yok' }];
    if (limited(req, 'admedit', 60, a.key)) return [429, { error: 'Çok sık' }];
    const { user, op, amount } = await body(req, 1024), key = String(user || '').toLowerCase(), u = db.users[key], amt = Math.round(+amount || 0);
    if (!u) return [404, { error: 'Böyle bir hesap yok' }];
    if (!ADM_OPS.includes(op)) return [400, { error: 'Bilinmeyen işlem' }];
    if (u.role === 'admin' && op === 'wipe' && key !== a.key) return [400, { error: 'Başka bir adminin kaydı silinemez' }];
    if (!Number.isFinite(amt) || Math.abs(amt) > 1e9) return [400, { error: 'Geçersiz miktar' }];
    if (op !== 'summary') { u.data = admApply(u.data, op, amt); u.saved = Date.now(); if (u.data) db.lb[key] = { name: u.name || key, s: lbStats(u.data), t: u.saved }; else delete db.lb[key]; persist(); }
    return [200, { ok: true, user: u.name || key, op, sum: admSummary(u.data) }];
  },
  'POST /api/admin/money': async (req) => {
    const a = userFromReq(req); if (!a || a.u.role !== 'admin') return [403, { error: 'Yetki yok' }];
    const { user, amount } = await body(req, 1024), u = db.users[String(user || '').toLowerCase()], amt = Math.round(+amount);
    if (!u) return [404, { error: 'Böyle bir hesap yok' }];
    if (!Number.isFinite(amt) || Math.abs(amt) > 1e9) return [400, { error: 'Geçersiz miktar' }];
    u.data = u.data || {}; u.data.money = Math.max(0, (u.data.money || 0) + amt); persist();
    return [200, { ok: true, money: u.data.money }];
  },
};
// ---------------- static files (the game itself)
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json' };
function serveStatic(req, res) {
  if (!STATIC_DIR) { send(res, 404, { error: 'not found' }); return; }
  let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (p.endsWith('/')) p += 'index.html';
  const root = path.resolve(STATIC_DIR), file = path.resolve(root, '.' + p);
  if (!file.startsWith(root + path.sep) || /[\\/](server|\.git)([\\/]|$)/.test(file.slice(root.length))) { send(res, 404, { error: 'not found' }); return; }
  fs.readFile(file, (err, buf) => {
    if (err) { send(res, 404, { error: 'not found' }); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' }); res.end(buf);
  });
}
const server = http.createServer(async (req, res) => {
  cors(req, res);
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
  const url = new URL(req.url, 'http://x'), fn = routes[`${req.method} ${url.pathname}`];
  if (fn) { try { const [code, obj] = await fn(req); send(res, code, obj); } catch (e) { send(res, 400, { error: e.message || 'Hata' }); } return; }
  if (url.pathname.startsWith('/api/')) { send(res, 404, { error: 'not found' }); return; }
  if (req.method === 'GET') serveStatic(req, res); else send(res, 405, { error: 'method' });
});
server.listen(PORT, () => console.log(`Vista Bay server on http://localhost:${PORT}  (accounts: ${Object.keys(db.users).length})`));
