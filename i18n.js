// ============================================================ 🌍 I18N — runtime translation layer (loaded before main.js)
// The game is written in Turkish. Instead of touching thousands of strings in the code, every piece of text is translated
// when it is shown: DOM text nodes + placeholder/title/aria-label (MutationObserver) and canvas fillText/strokeText/measureText.
// Dictionaries live in i18n/<code>.json as { "Türkçe metin": "translation" }.
// Lookup order: exact → same text with numbers as {n} → longest known phrases replaced inside the text (word-bounded).
// Mark containers whose text must never be translated (player chat, names) with data-noi18n.
(function () {
  const NAMES = { tr: 'Türkçe', en: 'English', de: 'Deutsch', es: 'Español', fr: 'Français', ru: 'Русский', pt: 'Português' };
  const FLAGS = { tr: '🇹🇷', en: '🇬🇧', de: '🇩🇪', es: '🇪🇸', fr: '🇫🇷', ru: '🇷🇺', pt: '🇧🇷' };
  const SPEECH = { tr: 'tr-TR', en: 'en-US', de: 'de-DE', es: 'es-ES', fr: 'fr-FR', ru: 'ru-RU', pt: 'pt-BR' };
  const AVAIL = ['tr', 'en', 'de', 'es', 'pt', 'fr', 'ru'];   // languages whose i18n/<code>.json ships with the game
  for (const c of Object.keys(NAMES)) if (!AVAIL.includes(c)) delete NAMES[c];
  const KEY = 'vistabay_lang';
  const I = window.I18N = { lang: 'tr', ready: false, names: NAMES, flags: FLAGS, list: Object.keys(NAMES), map: null, nmap: null, rx: null, cache: new Map(), listeners: [] };
  const LETTER = /[A-Za-zÀ-ÿĀ-žА-я]/, NUM = /\d+(?:[.,:]\d+)*/g, WS = /^(\s*)([\s\S]*?)(\s*)$/;
  const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  function compute(s) {
    const m = WS.exec(s), t = m[2];
    if (!t || !LETTER.test(t)) return s;
    let v = I.map.get(t);
    if (v == null && I.umap && t === t.toLocaleUpperCase('tr')) v = I.umap.get(t);
    if (v == null) {
      const nums = []; const k = t.replace(NUM, x => (nums.push(x), '{n}'));
      if (nums.length) { const nv = I.nmap.get(k); if (nv != null) { let i = 0; v = nv.replace(/\{n\}/g, () => nums[i++] ?? ''); } }
    }
    if (v == null && I.rx) { const r = phReplace(I.rx, t); if (r !== t) v = r; }
    return v == null ? s : m[1] + v + m[3];
  }
  const T = I.t = function (s) {
    if (I.lang === 'tr' || !I.map || typeof s !== 'string' || !s) return s;
    let r = I.cache.get(s); if (r !== undefined) return r;
    r = compute(s); if (I.cache.size > 30000) I.cache.clear(); I.cache.set(s, r); return r;
  };
  I.speech = () => SPEECH[I.lang] || 'tr-TR';

  function setPack(dict) {
    I.cache.clear();
    if (!dict) { I.map = I.nmap = I.umap = I.rx = null; return; }
    I.map = new Map(); I.nmap = new Map(); I.umap = new Map(); const ph = [];
    for (const k in dict) {
      const v = dict[k]; if (typeof v !== 'string' || !v) continue;
      const kt = k.trim(); I.map.set(kt, v.trim());
      const ku = kt.toLocaleUpperCase('tr'); if (ku !== kt && !dict[ku]) I.umap.set(ku, v.trim().toLocaleUpperCase(I.pending || 'en'));
      const kn = kt.match(NUM); if (kn) { const vn = v.match(NUM); if (vn && vn.length === kn.length) I.nmap.set(kt.replace(NUM, '{n}'), v.trim().replace(NUM, '{n}')); }
      if (kt.length >= 3 && (/[A-Za-zÀ-ÿĀ-ž]{3}/.test(kt) || /^[A-Za-zÀ-ÿĀ-ž]{1,3}[./][A-Za-zÀ-ÿĀ-ž]{0,3}$/.test(kt)) && !/[{}]/.test(kt)) ph.push(kt);
    }
    ph.sort((a, b) => b.length - a.length);
    // word boundaries only on the sides that start/end with a letter or digit ("%12 indirim", "'ya büyüt" still match inside sentences)
    // (same result as one /(?<![\p{L}\p{N}])k1(?![\p{L}\p{N}])|k2|…/gu alternation, without compiling thousands of phrases into one RegExp)
    I.rx = ph.length ? phIndex(ph) : null;
  }
  // phrases (longest first) bucketed by their first 3 UTF-16 units; inside a bucket the order stays longest-first → same pick as the alternation
  const PW = /[\p{L}\p{N}]/u;
  function phIndex(ph) {
    const idx = new Map();
    for (const k of ph) { const p = k.slice(0, 3); let a = idx.get(p); if (!a) idx.set(p, a = []); a.push({ k, b0: PW.test(k[0]), b1: PW.test(k[k.length - 1]) }); }
    return idx;
  }
  function phReplace(idx, t) {
    const n = t.length; let out = null, last = 0;
    const wAt = i => { if (i >= n) return false; const c = t.charCodeAt(i); return PW.test(c >= 0xD800 && c <= 0xDBFF && i + 1 < n ? t.slice(i, i + 2) : t[i]); };
    const wBefore = i => { if (i <= 0) return false; const c = t.charCodeAt(i - 1); if (c >= 0xDC00 && c <= 0xDFFF && i > 1) { const h = t.charCodeAt(i - 2); if (h >= 0xD800 && h <= 0xDBFF) return PW.test(t.slice(i - 2, i)); } return PW.test(t[i - 1]); };
    for (let i = 0; i + 3 <= n;) {
      const a = idx.get(t.substr(i, 3)); let hit = null;
      if (a) for (const e of a) { const L = e.k.length; if (i + L > n || !t.startsWith(e.k, i) || (e.b0 && wBefore(i)) || (e.b1 && wAt(i + L))) continue; hit = e; break; }
      if (hit) { const v = I.map.get(hit.k); out = (out === null ? '' : out) + t.slice(last, i) + (v ?? hit.k); i += hit.k.length; last = i; }
      else { const c = t.charCodeAt(i); i += c >= 0xD800 && c <= 0xDBFF ? 2 : 1; }
    }
    return out === null ? t : out + t.slice(last);
  }

  // ---------------- DOM
  const SRC = new WeakMap();           // text node → { src (Turkish original), out (what we wrote) }
  const ASRC = new WeakMap();          // element → { attr: { src, out } }
  const ATTRS = ['placeholder', 'title', 'aria-label'];
  const skip = el => { for (let e = el; e; e = e.parentElement) { if (e.nodeType === 1 && (e.hasAttribute('data-noi18n') || e.tagName === 'SCRIPT' || e.tagName === 'STYLE' || e.tagName === 'TEXTAREA' || e.isContentEditable)) return true; } return false; };
  function doText(n) {
    const cur = n.nodeValue; const o = SRC.get(n);
    const src = o && o.out === cur ? o.src : cur;
    if (!o && (I.lang === 'tr' || !LETTER.test(cur))) return;
    const out = I.lang === 'tr' ? src : T(src);
    SRC.set(n, { src, out }); if (out !== cur) n.nodeValue = out;
  }
  function doAttrs(el) {
    let rec = ASRC.get(el);
    for (const a of ATTRS) {
      if (!el.hasAttribute(a)) continue; const cur = el.getAttribute(a), o = rec && rec[a];
      const src = o && o.out === cur ? o.src : cur; const out = I.lang === 'tr' ? src : T(src);
      if (!rec) ASRC.set(el, rec = {}); rec[a] = { src, out }; if (out !== cur) el.setAttribute(a, out);
    }
  }
  function walk(root) {
    if (!root) return;
    if (root.nodeType === 3) { if ((SRC.has(root) || LETTER.test(root.nodeValue)) && !skip(root.parentElement)) doText(root); return; }
    if (root.nodeType !== 1 && root.nodeType !== 9 && root.nodeType !== 11) return;
    if (root.nodeType === 1 && skip(root)) return;
    if (root.nodeType === 1) doAttrs(root);
    const w = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, { acceptNode: n => n.nodeType === 1 && (n.hasAttribute('data-noi18n') || n.tagName === 'SCRIPT' || n.tagName === 'STYLE' || n.tagName === 'TEXTAREA') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT });
    for (let n = w.nextNode(); n; n = w.nextNode()) { if (n.nodeType === 3) doText(n); else doAttrs(n); }
  }
  I.apply = () => { if (document.body) walk(document.body); document.documentElement.lang = I.lang; document.title = T('Vista Bay'); };
  let obs = null;
  function observe() {
    if (obs || !document.body) return;
    obs = new MutationObserver(muts => {
      if (I.lang === 'tr' && !I.wasOther) return;
      for (const m of muts) {
        if (m.type === 'characterData') { const n = m.target; if ((SRC.has(n) || LETTER.test(n.nodeValue)) && !skip(n.parentElement)) doText(n); }
        else if (m.type === 'attributes') { if (!skip(m.target)) doAttrs(m.target); }
        else for (const n of m.addedNodes) walk(n);
      }
    });
    obs.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ATTRS });
  }

  // ---------------- canvas (minimap, big map, signs, phone screens drawn on canvas)
  const C = CanvasRenderingContext2D.prototype;
  for (const fn of ['fillText', 'strokeText']) {
    const orig = C[fn];
    C[fn] = function (t, x, y, w) { const s = I.lang === 'tr' ? t : T(String(t)); return arguments.length > 3 ? orig.call(this, s, x, y, w) : orig.call(this, s, x, y); };
  }
  { const orig = C.measureText; C.measureText = function (t) { return orig.call(this, I.lang === 'tr' ? t : T(String(t))); }; }
  // native dialogs
  for (const fn of ['alert', 'confirm', 'prompt']) { const orig = window[fn]; if (orig) window[fn] = function (m, ...a) { return orig.call(window, T(String(m ?? '')), ...a); }; }

  // ---------------- loading / switching
  async function load(code) {
    if (code === 'tr') { setPack(null); return true; }
    try { const r = await fetch('i18n/' + code + '.json', { cache: 'no-cache' }); if (!r.ok) throw new Error(r.status); I.pending = code; setPack(await r.json()); return true; }
    catch (e) { console.warn('i18n: pack missing', code, e); return false; }
  }
  I.set = async function (code, save = true) {
    if (!NAMES[code]) code = 'tr';
    const ok = await load(code); if (!ok) code = 'tr';
    if (I.lang !== 'tr' || code !== 'tr') I.wasOther = true;
    I.lang = code; I.ready = true;
    if (save) { try { localStorage.setItem(KEY, code); } catch (e) { } }
    I.apply(); for (const f of I.listeners) { try { f(code); } catch (e) { } }
    return code;
  };
  I.onChange = f => I.listeners.push(f);
  let want = null;
  try { want = localStorage.getItem(KEY); } catch (e) { }
  if (!want) { const nav = (navigator.languages || [navigator.language || 'tr']).map(l => String(l).slice(0, 2).toLowerCase()); want = nav.find(l => NAMES[l]) || (nav[0] === 'tr' ? 'tr' : 'en'); }
  const start = () => { observe(); I.set(want, false); };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
