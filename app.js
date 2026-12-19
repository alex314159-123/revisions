'use strict';
const VERSION = '1.4';
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const view = $('#view');

/* ---------- Dates ---------- */
const pad = n => String(n).padStart(2, '0');
const dstr = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const today = () => dstr(new Date());
const parseD = s => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
const addDays = (s, n) => { const d = parseD(s); d.setDate(d.getDate() + n); return dstr(d); };
const diffDays = (a, b) => Math.round((parseD(b) - parseD(a)) / 864e5);
const fmtDate = s => parseD(s).toLocaleDateString('fr-FR', { day: 'numeric', month: 'long' });

/* ---------- Stockage (IndexedDB) ---------- */
let _db;
function openDB() {
  return _db ??= new Promise((res, rej) => {
    const r = indexedDB.open('revisions', 1);
    r.onupgradeneeded = () => {
      const d = r.result;
      d.createObjectStore('kv');
      d.createObjectStore('photos', { keyPath: 'id', autoIncrement: true }).createIndex('key', 'key');
      d.createObjectStore('content', { keyPath: 'id' });
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
async function idb(store, mode, fn) {
  const d = await openDB();
  return new Promise((res, rej) => {
    const t = d.transaction(store, mode);
    const req = fn(t.objectStore(store));
    t.oncomplete = () => res(req && 'result' in req ? req.result : undefined);
    t.onerror = () => rej(t.error);
    t.onabort = () => rej(t.error);
  });
}

const DEFAULT = { progress: {}, cards: {}, plans: {}, newLog: {}, settings: { exPerDay: 3, essOnly: false }, lastBackup: null };
let S;
async function loadState() {
  const saved = await idb('kv', 'readonly', s => s.get('state'));
  S = Object.assign(structuredClone(DEFAULT), saved || {});
  S.settings = { ...DEFAULT.settings, ...(saved?.settings || {}) };
}
const save = () => idb('kv', 'readwrite', s => s.put(S, 'state'));

const photosFor = key => idb('photos', 'readonly', s => s.index('key').getAll(key)).then(r => r || []);
const addPhoto = (key, blob) => idb('photos', 'readwrite', s => s.add({ key, blob, date: today() }));
const delPhoto = id => idb('photos', 'readwrite', s => s.delete(id));

/* ---------- Contenu ---------- */
let CH = [], CORR = {}, EN = { themes: [] };
const getJSON = u => fetch(u).then(r => r.json()).catch(() => null);
async function loadContent() {
  let base = [];
  try {
    const idx = await fetch('data/index.json').then(r => r.json());
    base = await Promise.all(idx.map(f => fetch('data/' + f).then(r => r.json())));
    base.forEach(c => { c.pdf = `pdf/${c.id}.pdf`; });
  } catch (e) { console.warn('Contenu intégré indisponible', e); }
  [CORR, EN] = await Promise.all([getJSON('corr/index.json'), getJSON('data/anglais.json')]);
  CORR ||= {}; EN ||= { themes: [] };
  const imp = (await idb('content', 'readonly', s => s.getAll())) || [];
  const m = new Map();
  [...base, ...imp].forEach(c => m.set(c.id, c));
  // L'appli ne garde que les maths pour l'instant
  CH = [...m.values()].filter(c => c.matiere === 'maths').sort((a, b) => a.ordre - b.ordre);
  // Exemples du cours (cadres verts du PDF), traités comme des exercices faciles
  for (const c of CH) c.exemples = (c.exemples || []).filter(e => !e.exemple).map(e => ({
    ...e, num: 'E' + e.num, label: `Exemple ${e.num}`, titre: e.titre || `Exemple ${e.num}`, etoiles: 1, exemple: true, questions: e.questions || [],
  })).concat((c.exemples || []).filter(e => e.exemple));
}
const chap = id => CH.find(c => c.id === id);
const findItem = (ch, num) => ch?.exercices?.find(e => e.num === num) || ch?.exemples?.find(e => e.num === num);
const itemName = ex => ex.exemple ? ex.label : `Exercice ${ex.num}`;
const mathsChapters = () => CH.filter(c => c.matiere === 'maths');
// Exercices proposés : tous les chapitres de maths sauf les 2 derniers
const eligible = () => { const m = mathsChapters(); return m.slice(0, Math.max(0, m.length - 2)); };

/* ---------- Rendu texte + LaTeX ---------- */
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
function tex(t, display) {
  if (!window.katex) return esc(display ? `$$${t}$$` : `$${t}$`);
  // Dans le texte, sommes, produits, intégrales et fractions sont affichés en grand (bornes au-dessus et en dessous) : plus lisible
  if (!display && /\\(sum|prod|int|bigcup|bigcap|lim|frac|binom)(?![a-zA-Z])/.test(t)) t = '\\displaystyle ' + t;
  try { return katex.renderToString(t, { displayMode: display, throwOnError: false }); } catch { return esc(t); }
}
const md = s => esc(s).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>').replace(/\*([^*\n]+?)\*/g, '<i>$1</i>').replace(/(^|\n)- /g, '$1• ').replace(/\n/g, '<br>');
function rich(s = '') {
  let out = '', last = 0;
  for (const m of String(s).matchAll(/\$\$([\s\S]+?)\$\$|\$([^$\n]+?)\$/g)) {
    out += md(s.slice(last, m.index));
    out += m[1] !== undefined ? tex(m[1], true) : tex(m[2], false);
    last = m.index + m[0].length;
  }
  return out + md(s.slice(last));
}
const stars = n => `<span class="stars">${'★'.repeat(n)}</span>`;

/* ---------- Exercices : unités de révision ---------- */
// Un exercice de plus de 3 sous-questions est découpé : chaque sous-question est notée à part.
function units(ch, ex) {
  const qs = (ex.questions || []).map((q, i) => ({ ...q, i })).filter(q => !q.dur);
  if (qs.length > 3) return qs.map(q => ({ id: `${ch.id}|${ex.num}|${q.i}`, qs: [q] }));
  return [{ id: `${ch.id}|${ex.num}`, qs }];
}
const isSub = id => id.split('|').length === 3;
function ustate(id) {
  const p = S.progress[id];
  if (!p) return 'new';
  if (p.done) return 'done';
  return p.due <= today() ? 'due' : 'later';
}
function stLabel(id) {
  const st = ustate(id);
  if (st === 'new') return 'jamais fait';
  if (st === 'done') return 'maîtrisé';
  if (st === 'due') return 'à revoir';
  const n = diffDays(today(), S.progress[id].due);
  return `dans ${n} j`;
}
const shuffle = a => { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };

const RATINGS = [['rate', 'Raté'], ['difficile', 'Difficile'], ['bien', 'Bien'], ['parfait', 'Parfait']];
const EX_DELAY = { rate: 3, difficile: 7, bien: 21 };
function rateUnit(id, r) {
  const t = today();
  const p = S.progress[id] || { hist: [] };
  p.hist.push([t, r]); p.last = r; p.lastDate = t;
  if (r === 'parfait') { p.done = true; delete p.due; }
  else { p.done = false; p.due = addDays(t, EX_DELAY[r]); }
  S.progress[id] = p;
  save();
}

// Réussi = dernière note « Bien » ou « Parfait »
const succeeded = id => { const p = S.progress[id]; return !!p && (p.done || p.last === 'bien' || p.last === 'parfait'); };
// Niveau d'étoiles débloqué : ★/★★ d'abord ; quand tout ce qui est ≤ L est réussi, on passe à L+1 (jusqu'à 5).
function levelOf(items) {
  let L = 2;
  while (L < 5) {
    const us = items.filter(([, ex]) => ex.etoiles <= L).flatMap(([ch, ex]) => units(ch, ex));
    if (us.length && us.every(u => succeeded(u.id))) L++; else break;
  }
  return L;
}
const dayItems = () => eligible().flatMap(ch => (ch.exercices || []).map(ex => [ch, ex]));
const dayLevel = () => levelOf(dayItems());
const starsTxt = L => '★'.repeat(L);

function pickSlot(usedKeys, usedCh) {
  const cands = [], L = dayLevel();
  for (const ch of eligible()) for (const ex of ch.exercices || []) {
    if (!(ex.etoiles <= L)) continue;
    const key = `${ch.id}|${ex.num}`;
    if (usedKeys.has(key)) continue;
    const us = units(ch, ex);
    const due = us.filter(u => ustate(u.id) === 'due').sort((a, b) => S.progress[a.id].due.localeCompare(S.progress[b.id].due));
    const nw = shuffle(us.filter(u => ustate(u.id) === 'new'));
    if (!due.length && !nw.length) continue;
    cands.push({ ch, ex, key, split: us.some(u => isSub(u.id)), due, nw });
  }
  if (!cands.length) return null;
  // Priorité : exercices à revoir (les plus en retard d'abord), puis exercices jamais faits, en variant les chapitres.
  const dueC = cands.filter(c => c.due.length).sort((a, b) => S.progress[a.due[0].id].due.localeCompare(S.progress[b.due[0].id].due));
  const newC = shuffle(cands.filter(c => !c.due.length));
  const ordered = [...dueC, ...newC];
  const c = ordered.find(c => !usedCh.has(c.ch.id)) || ordered[0];
  const k = c.split ? (c.ex.etoiles === 1 ? 3 : c.ex.etoiles === 2 ? 2 : 1) : 1;
  return { key: c.key, units: [...c.due, ...c.nw].slice(0, k).map(u => u.id) };
}
function addSlot(p) {
  const keys = new Set(p.slots.map(s => s.key));
  const chs = new Set(p.slots.map(s => s.key.split('|')[0]));
  const s = pickSlot(keys, chs);
  if (s) p.slots.push(s);
  return !!s;
}
function todayPlan() {
  const t = today();
  let p = S.plans[t];
  if (!p) {
    p = S.plans[t] = { slots: [] };
    for (const d of Object.keys(S.plans)) if (diffDays(d, t) > 7) delete S.plans[d];
  }
  if (!p.slots.length && !p.filled) {
    for (let i = 0; i < S.settings.exPerDay; i++) addSlot(p);
    if (p.slots.length) p.filled = true;
    save();
  }
  return p;
}
const slotDone = s => s.units.every(u => S.progress[u]?.lastDate === today());

/* ---------- Flashcards ---------- */
function allCards(chId) {
  const out = [];
  for (const c of CH) {
    if (chId && c.id !== chId) continue;
    (c.cartes || []).forEach((k, i) => out.push({ ...k, id: `${c.id}#${k.id ?? i}`, ch: c }));
  }
  return out;
}
// Vocabulaire d'anglais : chaque mot donne 2 cartes (anglais → français et français → anglais)
function engCards(themeId) {
  const out = [];
  for (const th of EN.themes) {
    if (themeId && th.id !== themeId) continue;
    const g = { id: 'en-' + th.id, code: th.titre, titre: th.fr };
    th.mots.forEach(([en, fr], i) => {
      out.push({ id: `en|${th.id}|${i}|ef`, r: `**${en}**`, v: fr, ch: g, meta: `${th.titre} · anglais → français`, dir: 0 });
      out.push({ id: `en|${th.id}|${i}|fe`, r: `**${fr}**`, v: en, ch: g, meta: `${th.titre} · français → anglais`, dir: 1 });
    });
  }
  return out;
}
const cardsFor = scope => scope === 'en' ? engCards(null) : scope.startsWith('en:') ? engCards(scope.slice(3)) : allCards(scope === 'all' ? null : scope);
function cardQueue(scope) {
  const t = today();
  const cs = cardsFor(scope);
  const due = cs.filter(k => S.cards[k.id] && S.cards[k.id].due <= t)
    .sort((a, b) => S.cards[a.id].due.localeCompare(S.cards[b.id].due));
  let nw = cs.filter(k => !S.cards[k.id]);
  // Anglais : un mot nouveau est d'abord vu dans le sens anglais → français, le sens inverse vient après
  if (scope.startsWith('en')) nw.sort((a, b) => a.dir - b.dir);
  if (scope === 'all' || scope === 'en') {
    // Cartes jamais vues : toutes proposées (pas de limite), en alternant les chapitres
    const by = new Map();
    nw.forEach(k => { if (!by.has(k.ch.id)) by.set(k.ch.id, []); by.get(k.ch.id).push(k); });
    const lists = [...by.values()], mixed = [];
    while (lists.some(l => l.length)) for (const l of lists) if (l.length) mixed.push(l.shift());
    nw = mixed;
  }
  return [...due, ...nw];
}
const cardCounts = (scope = 'all') => {
  const t = today(), cs = cardsFor(scope);
  return { due: cs.filter(k => S.cards[k.id] && S.cards[k.id].due <= t).length, nw: cs.filter(k => !S.cards[k.id]).length };
};
function rateCard(id, r) {
  const t = today();
  const isNew = !S.cards[id];
  const c = S.cards[id] || { ivl: 0, hist: [] };
  const w = c.ivl;
  c.ivl = r === 'rate' ? 1 : r === 'difficile' ? Math.max(2, Math.round(w * 1.2))
    : r === 'bien' ? Math.max(4, Math.round(w * 2.5)) : Math.max(10, Math.round(w * 4));
  c.due = addDays(t, c.ivl);
  c.hist.push([t, r]);
  S.cards[id] = c;
  if (isNew) {
    S.newLog = { [t]: (S.newLog[t] || 0) + 1 };
  }
  save();
}

/* ---------- Petits composants ---------- */
function setHeader(title, back = false) {
  $('#title').textContent = title;
  $('#back').classList.toggle('hidden', !back);
}
function toast(msg) {
  const el = document.createElement('div');
  el.className = 'toast'; el.textContent = msg;
  document.body.append(el);
  setTimeout(() => el.remove(), 3500);
}
// Fenêtres (bas de l'écran) et visionneuse : bouton ✕ ; le bouton « retour » d'Android les ferme aussi.
const overlays = [];
function overlay(el) {
  document.body.append(el);
  const o = { el, closed: false };
  o.close = (fromPop = false) => {
    if (o.closed) return;
    o.closed = true; el.remove();
    overlays.splice(overlays.indexOf(o), 1);
    if (!fromPop) history.back();
  };
  overlays.push(o);
  history.pushState({ overlay: true }, '');
  return o;
}
window.addEventListener('popstate', () => { const o = overlays[overlays.length - 1]; if (o) o.close(true); });
function sheet(html) {
  const el = document.createElement('div');
  el.className = 'sheet-bg';
  el.innerHTML = `<div class="sheet"><button class="x" aria-label="Fermer">✕</button><div class="grab"></div>${html}</div>`;
  const o = overlay(el);
  el.addEventListener('click', e => { if (e.target === el) o.close(); });
  $('.x', el).onclick = () => o.close();
  return o;
}
function lightbox(url, cls = '') {
  const el = document.createElement('div');
  el.className = 'lightbox ' + cls;
  el.innerHTML = `<div class="lb-bar"><button class="lb-z" aria-label="Zoom">＋</button><button class="x" aria-label="Fermer">✕</button></div><div class="lb-in"><img src="${url}" alt=""></div>`;
  const o = overlay(el);
  $('.x', el).onclick = () => o.close();
  $('.lb-z', el).onclick = e => { const z = el.classList.toggle('zoom'); e.target.textContent = z ? '－' : '＋'; };
}
const row = (href, badge, title, sub, cls = '') =>
  `<a class="row ${cls}" href="${href}"><span class="check">${badge}</span><span class="grow"><span class="t">${title}</span>${sub ? `<span class="m">${sub}</span>` : ''}</span><span class="chev">›</span></a>`;

function pickFiles({ camera = false, multiple = false, accept = 'image/*' } = {}) {
  return new Promise(res => {
    const i = document.createElement('input');
    i.type = 'file'; i.accept = accept;
    if (multiple) i.multiple = true;
    if (camera) i.capture = 'environment';
    i.onchange = () => res([...i.files]);
    i.click();
  });
}
async function compress(file, max = 2000, q = 0.85) {
  try {
    const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
    const r = Math.min(1, max / Math.max(bmp.width, bmp.height));
    const c = document.createElement('canvas');
    c.width = Math.round(bmp.width * r); c.height = Math.round(bmp.height * r);
    c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
    return await new Promise(res => c.toBlob(res, 'image/jpeg', q));
  } catch { return file; }
}
const blobToDataURL = b => new Promise(res => { const r = new FileReader(); r.onload = () => res(r.result); r.readAsDataURL(b); });
function download(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name;
  document.body.append(a); a.click(); a.remove();
}

/* ---------- Vue : Aujourd'hui ---------- */
function vToday() {
  setHeader("Aujourd'hui");
  const p = todayPlan();
  const t = today();
  const dateTxt = new Date().toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long' });
  const L = dayLevel();
  let h = `<p class="date">${dateTxt}</p><h2 class="sec">Exercices${L > 2 ? ` <span class="lvl">jusqu'à ${starsTxt(L)} débloqué</span>` : ''}</h2>`;
  if (!p.slots.length) {
    h += `<div class="empty">${eligible().length
      ? 'Plus aucun exercice à revoir aujourd\'hui. Bravo !'
      : 'Les exercices arrivent dès qu\'il y a au moins 3 chapitres de maths (les 2 derniers ne sont pas proposés).'}</div>`;
  }
  p.slots.forEach((s, i) => {
    const [cid, exn] = s.key.split('|');
    const ch = chap(cid), ex = ch?.exercices?.find(e => e.num === exn);
    if (!ex) return;
    const done = slotDone(s);
    const qn = s.units.filter(isSub).map(u => +u.split('|')[2] + 1).sort((a, b) => a - b);
    const r = row(`#/ex/${cid}/${exn}?s=${i}`, done ? '✓' : i + 1, esc(ex.titre),
      `Ch. ${esc(ch.code)} · Ex. ${esc(exn)} ${stars(ex.etoiles)}${qn.length ? ` · questions ${qn.join(', ')}` : ''}`, done ? 'done' : '');
    // Un exercice ajouté avec « + Un exercice de plus » peut être retiré (s'il n'est pas encore noté)
    const extra = s.extra || i >= S.settings.exPerDay;
    const rated = s.units.some(u => S.progress[u]?.lastDate === t);
    h += extra && !rated ? `<div class="slot">${r}<button class="rm" data-rm="${i}" aria-label="Retirer cet exercice">✕</button></div>` : r;
  });
  if (p.slots.length) h += `<button class="link" id="more">+ Un exercice de plus</button>`;

  const { due, nw } = cardCounts();
  const n = due + nw;
  h += `<h2 class="sec">Flashcards</h2>`;
  h += n ? row('#/cards/all', '◆', `${n} carte${n > 1 ? 's' : ''} à revoir aujourd'hui`,
      [due ? `${due} à revoir` : '', nw ? `${nw} jamais vue${nw > 1 ? 's' : ''}` : ''].filter(Boolean).join(' · '))
    : `<div class="empty">Aucune carte à revoir aujourd'hui. Bravo !</div>`;

  const en = cardCounts('en');
  if (en.due + en.nw) {
    h += `<h2 class="sec">Anglais</h2>`;
    h += row('#/cards/en', 'EN', `${en.due + en.nw} carte${en.due + en.nw > 1 ? 's' : ''} de vocabulaire`,
      [en.due ? `${en.due} à revoir` : '', en.nw ? `${en.nw} jamais vue${en.nw > 1 ? 's' : ''}` : ''].filter(Boolean).join(' · '));
  }

  h += `<h2 class="sec">DS</h2>`;
  if (S.ds?.chapters?.length) {
    const st = dsState();
    h += row('#/ds', '✎', 'Réviser le DS', `Ch. ${S.ds.chapters.map(id => esc(chap(id)?.code ?? '?')).join(', ')} · niveau ${starsTxt(st.L)} · ${st.ok}/${st.total} réussis`);
  } else h += row('#/ds', '✎', 'Réviser un DS', 'Choisis les chapitres du DS');

  const hasData = Object.keys(S.progress).length || Object.keys(S.cards).length;
  if (hasData && (!S.lastBackup || diffDays(S.lastBackup, t) >= 7)) {
    h += `<a class="banner" href="#/settings">${S.lastBackup ? `Dernière sauvegarde il y a ${diffDays(S.lastBackup, t)} jours.` : 'Pense à sauvegarder tes progrès.'} Sauvegarder →</a>`;
  }
  view.innerHTML = h;
  $('#more')?.addEventListener('click', () => {
    if (addSlot(p)) { p.slots[p.slots.length - 1].extra = true; save(); render(); } else toast('Plus aucun exercice disponible.');
  });
  $$('[data-rm]', view).forEach(b => b.onclick = () => {
    p.slots.splice(+b.dataset.rm, 1);
    save(); render();
  });
}

/* ---------- Vue : exercice ---------- */
async function vEx(cid, exn, slotIdx, ds) {
  const ch = chap(cid), ex = findItem(ch, exn);
  if (!ex) return notFound();
  setHeader(itemName(ex), true);
  const t = today();
  const slot = slotIdx != null ? todayPlan().slots[slotIdx] : null;
  const inSlot = slot && slot.key === `${cid}|${exn}`;
  const us = units(ch, ex);
  // En mode DS, on note tout l'exercice (toutes ses parties)
  const shown = inSlot ? us.filter(u => slot.units.includes(u.id)) : ds ? us : [];
  const rating = inSlot || ds;
  const qs = inSlot ? shown.flatMap(u => u.qs) : (ex.questions || []).map((q, i) => ({ ...q, i }));

  let h = `<p class="meta">Chapitre ${esc(ch.code)} · ${esc(ch.titre)}${ds ? ' · révision DS' : ''}</p>
    <h2 class="extitle">${ex.exemple ? `${esc(ex.label)} <span class="m">· exemple du cours</span>` : `${esc(ex.titre)} ${stars(ex.etoiles)}`}</h2>`;
  if (ex.exemple) h += `<p class="m small">${rich(ex.titre)}</p>`;
  h += `<div class="enonce">${rich(ex.enonce)}</div>`;
  if (qs.length) {
    h += `<ol class="qs">${qs.map(q => `<li value="${q.i + 1}" class="${q.dur ? 'dur' : ''}">${q.dur ? '<span class="tag">✪</span> ' : ''}${rich(q.t)}</li>`).join('')}</ol>`;
  }
  const hints = [ex.indication ? rich(ex.indication) : '', ...qs.filter(q => q.ind).map(q => `<b>${q.i + 1}.</b> ${rich(q.ind)}`)].filter(Boolean);
  if (hints.length) h += `<details class="hint"><summary>Indication</summary><div>${hints.join('<br>')}</div></details>`;

  const photos = await photosFor(`${cid}|${exn}`);
  const prof = CORR[`${cid}|${exn}`];
  h += `<div class="actions">
      ${ex.lecture ? '' : `<button class="btn" id="ai">Corriger avec l'IA</button>`}
      <button class="btn ghost" id="corr">Ma correction (cours)${photos.length ? ` (${photos.length})` : ''}</button>
      ${prof ? `<button class="btn ghost" id="prof">Correction du prof</button>` : ''}
    </div>`;

  const L = dayLevel();
  if (rating) {
    h += `<h3 class="sec">Comment ça s'est passé ?</h3>`;
    for (const u of shown) {
      const cur = S.progress[u.id]?.lastDate === t ? S.progress[u.id].last : null;
      h += `<div class="rate" data-u="${esc(u.id)}">${isSub(u.id) ? `<span class="rl">Question ${u.qs[0].i + 1}</span>` : ''}
        <div class="rb">${RATINGS.map(([k, l]) => `<button data-r="${k}" class="r-${k}${cur === k ? ' on' : ''}">${l}</button>`).join('')}</div></div>`;
    }
    h += ds
      ? `<p class="hintline">Bien ou Parfait : réussi. Raté ou Difficile : il te sera reproposé avant le DS.</p>
        <div id="donebar" class="${shown.every(u => S.progress[u.id]?.lastDate === t) ? '' : 'hidden'}"><a class="btn wide" href="#/ds">Suivant →</a></div>`
      : `<p class="hintline">Raté : revient dans 3 jours · Difficile : 7 jours · Bien : 21 jours · Parfait : retiré</p>
        <div id="donebar" class="${slotDone(slot) ? '' : 'hidden'}"><a class="btn wide" href="#/today">Terminé ✓ Retour</a></div>`;
  } else if (ex.lecture) {
    h += `<p class="hintline">Exemple à connaître : il n'y a rien à rédiger, relis-le et retiens-le.</p>`;
  } else if (ex.exemple) {
    h += `<p class="hintline">Exemple du cours : proposé dans « Réviser un DS ».</p>`;
  } else if (ex.etoiles <= L) {
    h += `<h3 class="sec">Suivi</h3><div class="status">${us.map(u => {
      const st = ustate(u.id);
      return `<span class="chip st-${st}">${isSub(u.id) ? `Q${u.qs[0].i + 1}` : 'Exercice'} · ${stLabel(u.id)}</span>${st === 'done' ? `<button class="link sm" data-reset="${esc(u.id)}">remettre</button>` : ''}`;
    }).join('')}</div>`;
  } else {
    h += `<p class="hintline">Exercice ${ex.etoiles} étoiles : il arrivera dans les exercices du jour une fois tous les exercices jusqu'à ${starsTxt(ex.etoiles - 1)} réussis (Bien ou Parfait).</p>`;
  }
  view.innerHTML = h;

  $$('.rate', view).forEach(div => $$('button', div).forEach(b => b.onclick = () => {
    rateUnit(div.dataset.u, b.dataset.r);
    $$('button', div).forEach(x => x.classList.toggle('on', x === b));
    if (ds ? shown.every(u => S.progress[u.id]?.lastDate === t) : slotDone(slot)) $('#donebar').classList.remove('hidden');
  }));
  $$('[data-reset]', view).forEach(b => b.onclick = () => { delete S.progress[b.dataset.reset]; save(); render(); });
  if ($('#ai')) $('#ai').onclick = () => openAI(ch, ex, qs.filter(q => inSlot || !q.dur));
  $('#corr').onclick = () => openPhotos(`${cid}|${exn}`, `${itemName(ex)} · ${ex.titre}`, n => {
    $('#corr').textContent = `Ma correction (cours)${n ? ` (${n})` : ''}`;
  });
  if (prof) $('#prof').onclick = () => {
    const sh = sheet(`<h3>Correction du prof</h3><p class="m">${esc(itemName(ex))} · ${esc(ex.titre)} — touche l'image pour l'agrandir.</p>
      <img class="corr-img" src="${prof}" alt="Correction de l'exercice ${esc(exn)}">`);
    $('.corr-img', sh.el).onclick = e => lightbox(e.target.src);
  };
}

function aiPrompt(ch, ex, qs) {
  const lines = [
    "Je suis étudiant en MPSI. Voici la photo de ma copie pour l'exercice ci-dessous.",
    'Corrige-moi comme un professeur exigeant mais bienveillant :',
    '1. Dis-moi d\'abord si mes résultats sont justes.',
    '2. Signale chaque erreur précisément (calcul, raisonnement, rédaction) en citant ma ligne.',
    '3. Donne ensuite une correction rédigée et concise.',
    '4. Termine par le point clé à retenir.',
    '',
    ex.exemple ? `${ex.label} du cours — ${ex.titre} (chapitre ${ch.code} : ${ch.titre})`
      : `Exercice ${ex.num} — ${ex.titre} (chapitre ${ch.code} : ${ch.titre})`,
    ex.enonce || '',
    ...qs.map(q => `${q.i + 1}. ${q.t}`),
  ];
  return lines.join('\n');
}

function openAI(ch, ex, qs) {
  const files = [];
  const prompt = aiPrompt(ch, ex, qs);
  const sh = sheet(`<h3>Correction par l'IA</h3>
    <p class="m">Prends ta copie en photo (une ou plusieurs pages), puis envoie-la à Claude, ChatGPT ou Gemini.</p>
    <div class="thumbs" id="th"></div>
    <div class="actions"><button class="btn ghost" id="cam">Prendre une photo</button><button class="btn ghost" id="gal">Galerie</button></div>
    <button class="btn wide" id="send" disabled>Envoyer à l'IA</button>
    <p class="m small">La consigne (énoncé + demande de correction) est aussi copiée : si l'appli d'IA ne l'affiche pas, colle-la.</p>`);
  const th = $('#th', sh.el), send = $('#send', sh.el);
  const draw = () => { th.innerHTML = files.map(f => `<img src="${URL.createObjectURL(f)}" alt="">`).join(''); send.disabled = !files.length; };
  const add = async fs => {
    for (const f of fs) files.push(new File([await compress(f)], `copie-${files.length + 1}.jpg`, { type: 'image/jpeg' }));
    draw();
  };
  $('#cam', sh.el).onclick = async () => add(await pickFiles({ camera: true }));
  $('#gal', sh.el).onclick = async () => add(await pickFiles({ multiple: true }));
  send.onclick = async () => {
    navigator.clipboard?.writeText(prompt).catch(() => {});
    const all = files;
    const data = { files: all, text: prompt, title: itemName(ex) };
    try {
      if (navigator.canShare?.(data)) await navigator.share(data);
      else if (navigator.canShare?.({ files: all })) await navigator.share({ files: all });
      else toast("Partage indisponible ici : la consigne est copiée. Ouvre ton appli d'IA, colle-la et ajoute la photo.");
    } catch (e) { /* partage annulé */ }
  };
}

async function openPhotos(key, label, onChange) {
  const sh = sheet(`<h3>Ma correction (cours)</h3><p class="m">${esc(label)}</p>
    <div id="pl" class="plist"></div>
    <div class="actions"><button class="btn ghost" id="pcam">Prendre une photo</button><button class="btn ghost" id="pgal">Galerie</button></div>`);
  const draw = async () => {
    const ps = await photosFor(key);
    $('#pl', sh.el).innerHTML = ps.length
      ? ps.map(p => `<figure><img src="${URL.createObjectURL(p.blob)}" alt=""><button class="link sm" data-del="${p.id}">supprimer</button></figure>`).join('')
      : '<p class="m">Aucune photo pour cet exercice. Ajoute la correction prise en cours.</p>';
    $$('#pl img', sh.el).forEach(i => i.onclick = () => lightbox(i.src));
    $$('[data-del]', sh.el).forEach(b => b.onclick = async () => {
      if (!confirm('Supprimer cette photo ?')) return;
      await delPhoto(+b.dataset.del); draw();
    });
    onChange?.(ps.length);
  };
  const add = async fs => { for (const f of fs) await addPhoto(key, await compress(f, 2000, 0.8)); draw(); };
  $('#pcam', sh.el).onclick = async () => add(await pickFiles({ camera: true }));
  $('#pgal', sh.el).onclick = async () => add(await pickFiles({ multiple: true }));
  draw();
}

/* ---------- Vue : chapitres ---------- */
function mastery(c) {
  let total = 0, done = 0;
  for (const ex of c.exercices || []) {
    if (!(ex.etoiles <= 2)) continue;
    for (const u of units(c, ex)) { total++; if (ustate(u.id) === 'done') done++; }
  }
  return { total, done };
}
function vChapters() {
  setHeader('Chapitres');
  if (!CH.length) { view.innerHTML = `<div class="empty">Aucun chapitre pour l'instant.</div>`; return; }
  const elig = new Set(eligible().map(c => c.id));
  let h = '<div style="margin-top:14px"></div>';
  for (const c of CH) {
    const { done, total } = mastery(c);
    h += row(`#/chapter/${c.id}`, esc(c.code), esc(c.titre), `${done}/${total} maîtrisés${elig.has(c.id) ? '' : ' · pas encore proposé'}`);
  }
  view.innerHTML = h;
}
const pdfLink = c => c.pdf ? `<div class="pdf">${row(c.pdf, '⎙', 'Cours complet (PDF)', 'Ouvre le PDF du chapitre').replace('<a ', '<a target="_blank" rel="noopener" ')}</div>` : '';
function vChapter(id) {
  const c = chap(id);
  if (!c) return notFound();
  setHeader(`Chapitre ${c.code}`, true);
  let h = `<h2 class="extitle">${esc(c.titre)}</h2>`;
  if (c.fiche?.length) h += row(`#/fiche/${c.id}`, '◆', 'Fiche et flashcards', `${(c.cartes || []).length} cartes`);
  const L = dayLevel();
  if (c.exemples?.length) {
    h += `<h2 class="sec">Exemples du cours</h2>`;
    for (const ex of c.exemples) {
      const us = units(c, ex);
      const sub = ex.lecture ? 'à connaître · à lire'
        : us.every(u => succeeded(u.id)) ? 'réussi' : us.some(u => S.progress[u.id]) ? 'à retravailler' : 'jamais fait';
      h += row(`#/ex/${c.id}/${ex.num}`, esc(ex.num.slice(1)), esc(ex.titre), sub);
    }
  }
  h += `<h2 class="sec">Feuille de TD</h2>`;
  for (const ex of c.exercices || []) {
    const us = units(c, ex), sts = us.map(u => ustate(u.id));
    const dn = sts.filter(s => s === 'done').length;
    const sub = ex.etoiles > L ? 'pas encore dans les exercices du jour'
      : dn === us.length ? 'maîtrisé'
      : sts.includes('due') ? 'à revoir'
      : sts.every(s => s === 'new') ? 'jamais fait'
      : dn ? `${dn}/${us.length} maîtrisées` : 'en cours';
    h += row(`#/ex/${c.id}/${ex.num}`, esc(ex.num), esc(ex.titre), `${stars(ex.etoiles)} · ${sub}${CORR[`${c.id}|${ex.num}`] ? ' · corrigé' : ''}`);
  }
  view.innerHTML = h + pdfLink(c);
}

/* ---------- Vue : réviser un DS ---------- */
// Tous les exemples du cours et exercices des chapitres choisis. Les exemples comptent comme ★.
function dsItems() {
  return (S.ds?.chapters || []).map(chap).filter(Boolean)
    .flatMap(ch => [...(ch.exemples || []).filter(e => !e.lecture), ...(ch.exercices || [])].map(ex => [ch, ex]));
}
function dsState() {
  const items = dsItems(), L = levelOf(items);
  const pool = items.filter(([, ex]) => ex.etoiles <= L);
  const ok = pool.filter(([ch, ex]) => units(ch, ex).every(u => succeeded(u.id))).length;
  return { items, L, pool, ok, total: pool.length };
}
function dsQueue(st) {
  const t = today();
  const todo = st.pool.filter(([ch, ex]) => !units(ch, ex).every(u => succeeded(u.id)));
  const info = ([ch, ex]) => {
    const ps = units(ch, ex).map(u => S.progress[u.id]).filter(Boolean);
    const last = ps.map(p => p.lastDate).sort().pop() || '';
    return { tried: ps.length > 0, today: last === t, last };
  };
  // Ordre : jamais faits (exemples puis ★ puis ★★…, en alternant les chapitres), puis ratés les plus anciens, puis ceux faits aujourd'hui
  const order = new Map(S.ds.chapters.map((id, i) => [id, i]));
  const rank = new Map();
  todo.forEach(it => { const k = it[0].id + it[1].etoiles; rank.set(k, (rank.get(k) ?? -1) + 1); it.r = rank.get(k); });
  return todo.map(it => ({ it, ...info(it) })).sort((a, b) =>
    (a.today - b.today) || (a.tried - b.tried) || a.last.localeCompare(b.last)
    || ((a.it[1].exemple ? 0 : a.it[1].etoiles) - (b.it[1].exemple ? 0 : b.it[1].etoiles))
    || (a.it.r - b.it.r) || (order.get(a.it[0].id) - order.get(b.it[0].id)));
}
function vDS(edit) {
  setHeader('Réviser un DS', true);
  if (!S.ds?.chapters?.length || edit) {
    const cur = new Set(S.ds?.chapters || []);
    view.innerHTML = `<p class="m" style="margin-top:14px">Coche les chapitres du DS. Tu auras d'abord les exemples du cours et les exercices ★ et ★★ ; quand ils sont tous réussis (Bien ou Parfait), les ★★★ arrivent, puis les ★★★★, etc.</p>
      <div class="checks">${CH.map(c => `<label class="ck"><input type="checkbox" value="${esc(c.id)}" ${cur.has(c.id) ? 'checked' : ''}><span><b>${esc(c.code)}</b> · ${esc(c.titre)}</span></label>`).join('')}</div>
      <button class="btn wide" id="go" disabled>Commencer</button>
      ${S.ds?.chapters?.length ? `<button class="link" id="stop">Arrêter ce DS</button>` : ''}`;
    const upd = () => { $('#go').disabled = !$$('.ck input:checked', view).length; };
    $$('.ck input', view).forEach(i => i.onchange = upd); upd();
    $('#go').onclick = () => {
      const ids = $$('.ck input:checked', view).map(i => i.value);
      S.ds = { chapters: CH.map(c => c.id).filter(id => ids.includes(id)), since: today() };
      save();
      if (location.hash === '#/ds') render(); else go('/ds');
    };
    $('#stop')?.addEventListener('click', () => { if (confirm('Arrêter la révision de ce DS ? Tes notes sont gardées.')) { S.ds = null; save(); go('/today'); } });
    return;
  }
  const st = dsState(), q = dsQueue(st);
  let h = `<div class="dshead"><span>Ch. ${S.ds.chapters.map(id => esc(chap(id)?.code ?? '?')).join(', ')}</span><a class="link sm" href="#/ds/edit">modifier</a></div>
    <p class="meta">Niveau ${starsTxt(st.L)}${st.L === 2 ? ' (et exemples du cours)' : ''} · ${st.ok}/${st.total} réussis</p>
    <div class="prog"><div style="width:${st.total ? st.ok / st.total * 100 : 0}%"></div></div>`;
  if (!q.length) {
    h += `<div class="empty big">Tout est réussi, jusqu'aux ${starsTxt(st.L)} ! 🎉<br><br>Bonne chance pour le DS.</div>`;
  } else {
    h += `<h2 class="sec">À faire ensuite</h2>`;
    q.slice(0, 6).forEach(({ it: [ch, ex], tried, today: td }, i) => {
      const sub = `Ch. ${esc(ch.code)} · ${ex.exemple ? 'exemple du cours' : `Ex. ${esc(ex.num)} ${stars(ex.etoiles)}`}${td ? ' · refait aujourd\'hui' : tried ? ' · à retravailler' : ''}`;
      h += row(`#/ex/${ch.id}/${ex.num}?ds=1`, i + 1, ex.exemple ? `${esc(ex.label)} · ${esc(ex.titre)}` : esc(ex.titre), sub);
    });
    if (q.length > 6) h += `<p class="m small">… et encore ${q.length - 6} à ce niveau.</p>`;
  }
  view.innerHTML = h;
}

/* ---------- Vue : fiches ---------- */
function vFiches() {
  setHeader('Fiches');
  const n = cardQueue('all').length;
  let h = n ? `<div style="margin-top:12px">${row('#/cards/all', '◆', `Réviser ${n} carte${n > 1 ? 's' : ''}`, 'Tous les chapitres')}</div>` : '';
  const t = today();
  const cs = CH.filter(c => c.fiche?.length || c.cartes?.length);
  if (cs.length) h += `<h2 class="sec">Chapitres</h2>`;
  for (const c of cs) {
    const ks = allCards(c.id);
    const due = ks.filter(k => S.cards[k.id] && S.cards[k.id].due <= t).length;
    const seen = ks.filter(k => S.cards[k.id]).length;
    h += row(`#/fiche/${c.id}`, esc(c.code), esc(c.titre), `${seen}/${ks.length} cartes vues${due ? ` · ${due} à revoir` : ''}`);
  }
  view.innerHTML = h || `<div class="empty">Aucune fiche pour l'instant.</div>`;
}
function vFiche(id) {
  const c = chap(id);
  if (!c) return notFound();
  setHeader(`Chapitre ${c.code}`, true);
  const ess = S.settings.essOnly;
  let h = `<h2 class="extitle">${esc(c.titre)}</h2>`;
  if (c.cartes?.length) h += `<a class="btn wide" href="#/cards/${c.id}">Flashcards du chapitre</a>`;
  h += `<div class="seg"><button data-e="0" class="${ess ? '' : 'on'}">Tout</button><button data-e="1" class="${ess ? 'on' : ''}">Essentiel</button></div>`;
  for (const sec of c.fiche || []) {
    const els = (sec.elements || []).filter(e => !ess || e.importance === 1);
    if (!els.length) continue;
    h += `<h3 class="sec">${rich(sec.titre)}</h3>`;
    h += els.map(e => `<div class="el imp${e.importance}">
        <div class="eh"><span>${esc(e.type)}</span>${e.importance === 1 ? '<span class="ess">· essentiel</span>' : ''}</div>
        ${e.nom ? `<div class="en">${rich(e.nom)}</div>` : ''}
        <div class="ec">${rich(e.contenu)}</div></div>`).join('');
  }
  view.innerHTML = h + pdfLink(c);
  $$('.seg button', view).forEach(b => b.onclick = () => { S.settings.essOnly = b.dataset.e === '1'; save(); vFiche(id); });
}

/* ---------- Vue : anglais (vocabulaire de khôlle) ---------- */
function vAnglais() {
  setHeader('Anglais');
  const t = today();
  const all = cardCounts('en');
  let h = `<p class="m" style="margin-top:14px">Vocabulaire simple et réutilisable pour la khôlle, par thème. Chaque mot est demandé dans les deux sens : anglais → français, puis français → anglais.</p>`;
  if (all.due + all.nw) h += row('#/cards/en', 'EN', `Réviser ${all.due + all.nw} cartes`, `Tous les thèmes${all.due ? ` · ${all.due} à revoir` : ''}`);
  h += `<h2 class="sec">Thèmes</h2>`;
  for (const th of EN.themes) {
    const ks = engCards(th.id);
    const seen = ks.filter(k => S.cards[k.id]).length;
    const due = ks.filter(k => S.cards[k.id] && S.cards[k.id].due <= t).length;
    h += row(`#/cards/en:${th.id}`, th.mots.length, esc(th.titre), `${esc(th.fr)} · ${seen}/${ks.length} cartes vues${due ? ` · ${due} à revoir` : ''}`);
  }
  h += `<details class="hint" style="margin-top:22px"><summary>Rappel : méthode de la khôlle</summary><div>
    <b>Préparation (brouillon)</b> : ne pas tout écrire. Noter le vocabulaire clé, classer les idées par thème (society, economy, environment, science, politics), puis le plan.<br>
    <b>Intro</b> : accroche, source et date, titre du document, sujet principal, problématique.<br>
    <b>Compte rendu</b> : restitution structurée (pas linéaire) : causes / conséquences, avantages / inconvénients, solutions… avec chiffres et exemples. Reformuler, ne pas paraphraser.<br>
    <b>Transition</b> : « Now I am going to comment on… » puis annonce du plan.<br>
    <b>Commentaire</b> : enjeu du document, point de vue et ton du journaliste, culture générale et actualité, conclusion avec ouverture.<br>
    <b>À l'oral</b> : regarder l'examinateur, ne pas lire ses notes, mains posées, débit régulier.</div></details>`;
  view.innerHTML = h;
}

function vCards(scope) {
  setHeader('Flashcards', true);
  let q = cardQueue(scope), free = false;
  if (!q.length && scope !== 'all' && scope !== 'en') { q = shuffle(cardsFor(scope)); free = true; }
  if (!q.length) { view.innerHTML = `<div class="empty">Rien à revoir. Reviens demain !</div>`; return; }
  let i = 0;
  const again = new Set();
  const show = () => {
    if (i >= q.length) {
      view.innerHTML = `<div class="empty big">Session terminée ✓<br><br><a class="btn" href="#/${scope.startsWith('en') ? 'anglais' : 'today'}">Retour</a></div>`;
      return;
    }
    const k = q[i];
    view.innerHTML = `<div class="prog"><div style="width:${(i / q.length) * 100}%"></div></div>
      <p class="meta">${k.meta ? esc(k.meta) : `Ch. ${esc(k.ch.code)} · ${esc(k.ch.titre)}`}${free ? ' · révision libre' : ''} — ${i + 1}/${q.length}</p>
      <div class="card" id="card"><div class="recto">${rich(k.r)}</div><div class="verso hidden">${rich(k.v)}</div></div>
      <button class="btn wide" id="flip">Voir la réponse</button>
      <div class="rb hidden" id="rb">${RATINGS.map(([key, l]) => `<button data-r="${key}" class="r-${key}">${l}</button>`).join('')}</div>
      <p class="hintline hidden" id="rbh">Raté : revient demain (et en fin de séance) · Difficile : ~2 j · Bien : ~4 j · Parfait : ~10 j. Ensuite, chaque réussite allonge le délai.</p>`;
    const flip = () => { $('.verso', view).classList.remove('hidden'); $('#flip').classList.add('hidden'); $('#rb').classList.remove('hidden'); $('#rbh').classList.remove('hidden'); };
    $('#flip').onclick = flip;
    $('#card').onclick = flip;
    $$('#rb button').forEach(b => b.onclick = () => {
      rateCard(k.id, b.dataset.r);
      if (b.dataset.r === 'rate' && !again.has(k.id)) { again.add(k.id); q.push(k); }
      i++; show(); window.scrollTo(0, 0);
    });
  };
  show();
}

/* ---------- Réglages, sauvegarde, import ---------- */
const GEN_PROMPT = String.raw`Transforme le cours de prépa MPSI ci-joint en un fichier JSON pour mon application de révision. Réponds UNIQUEMENT avec le JSON, sans aucun texte autour.

Format :
{
  "id": "maths-12",
  "matiere": "maths",
  "ordre": 12  (numéro du chapitre),
  "code": "12",
  "titre": "Titre du chapitre",
  "exercices": [   (la feuille de TD, dans l'ordre)
    { "num": "12.1", "titre": "…", "etoiles": nombre d'étoiles pleines (1 à 5),
      "enonce": "énoncé commun",
      "questions": [ { "t": "sous-question", "dur": true si marquée ✪, "ind": "indication propre à la question" } ],
      "indication": "indication générale" }
  ],
  "fiche": [   (fiche de révision concise)
    { "titre": "Nom de la section",
      "elements": [ { "type": "Définition | Théorème | Proposition | Formule | Méthode", "nom": "…", "importance": 1 (essentiel) ou 2 (utile), "contenu": "…" } ] }
  ],
  "cartes": [ { "r": "question (recto)", "v": "réponse (verso)" } ]   (20 à 30 flashcards)
}

Règles :
- Maths en LaTeX entre $…$ (dans le texte) ou $$…$$ (centré). Dans le JSON, chaque antislash est doublé : \\frac, \\int, \\mathbb{R}…
- Gras : **texte**. Liste : lignes commençant par "- ". Retour à la ligne : \n.
- Fiche : ne garde que ce qui sert vraiment pour les exemples et les exercices (définitions, théorèmes, formules, méthodes). Supprime le superflu.
- Cartes : une notion par carte, réponse courte ; inclure les formules et définitions à connaître par cœur.
- Recopie fidèlement les énoncés et les indications du TD.`;

async function exportData() {
  const photos = (await idb('photos', 'readonly', s => s.getAll())) || [];
  const ph = await Promise.all(photos.map(async p => ({ key: p.key, date: p.date, data: await blobToDataURL(p.blob) })));
  const content = (await idb('content', 'readonly', s => s.getAll())) || [];
  const t = today();
  S.lastBackup = t;
  await save();
  const blob = new Blob([JSON.stringify({ app: 'revisions', version: 1, date: t, state: S, photos: ph, content })], { type: 'application/json' });
  download(blob, `revisions-sauvegarde-${t}.json`);
  toast('Sauvegarde téléchargée. Range-la sur ton Drive ou envoie-la-toi par mail.');
}
async function importBackup() {
  const [f] = await pickFiles({ accept: '.json,application/json' });
  if (!f) return;
  let data;
  try { data = JSON.parse(await f.text()); } catch { return toast('Fichier illisible.'); }
  if (data.app !== 'revisions' || !data.state) return toast("Ce fichier n'est pas une sauvegarde de l'appli.");
  if (!confirm(`Restaurer la sauvegarde du ${fmtDate(data.date)} ? Tes données actuelles seront remplacées.`)) return;
  await idb('photos', 'readwrite', s => s.clear());
  for (const p of data.photos || []) {
    const blob = await fetch(p.data).then(r => r.blob());
    await idb('photos', 'readwrite', s => s.add({ key: p.key, date: p.date, blob }));
  }
  await idb('content', 'readwrite', s => s.clear());
  for (const c of data.content || []) await idb('content', 'readwrite', s => s.put(c));
  S = Object.assign(structuredClone(DEFAULT), data.state);
  await save();
  await loadContent();
  toast('Sauvegarde restaurée.');
  go('/today');
}
async function importChapterText(txt) {
  txt = txt.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  let data;
  try { data = JSON.parse(txt); } catch (e) { toast('JSON invalide : ' + e.message); return false; }
  const list = Array.isArray(data) ? data : [data];
  for (const c of list) {
    if (!c.id || !c.titre) { toast('Il manque id ou titre.'); return false; }
    c.matiere = 'maths';
    c.ordre = Number(c.ordre) || 0;
    c.code = String(c.code ?? c.ordre);
    await idb('content', 'readwrite', s => s.put(c));
  }
  await loadContent();
  toast(list.length > 1 ? `${list.length} chapitres importés.` : `Chapitre « ${list[0].titre} » importé.`);
  return true;
}
async function vSettings() {
  setHeader('Réglages', true);
  const imported = (await idb('content', 'readonly', s => s.getAll())) || [];
  const opt = (vals, cur) => vals.map(n => `<option ${n === cur ? 'selected' : ''}>${n}</option>`).join('');
  view.innerHTML = `
    <h2 class="sec">Sauvegarde</h2>
    <p class="m">Tes progrès et tes photos sont stockés uniquement sur ce téléphone. Sauvegarde-les régulièrement (Drive, mail…).${S.lastBackup ? ` Dernière sauvegarde : ${fmtDate(S.lastBackup)}.` : ''}</p>
    <div class="actions"><button class="btn" id="exp">Sauvegarder</button><button class="btn ghost" id="imp">Restaurer</button></div>
    <h2 class="sec">Affichage</h2>
    <label class="field">Thème <select id="theme">${[['light', 'Clair'], ['dark', 'Sombre'], ['auto', 'Comme le téléphone']].map(([v, l]) => `<option value="${v}" ${v === (localStorage.getItem('theme') || 'light') ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
    <h2 class="sec">Rythme</h2>
    <label class="field">Exercices par jour <select id="epd">${opt([2, 3, 4, 5], S.settings.exPerDay)}</select></label>
    <h2 class="sec">Ajouter un chapitre</h2>
    <p class="m">1. Copie la consigne. 2. Donne-la à une IA (Claude, ChatGPT, Gemini) avec ton cours en PDF ou en photos. 3. Colle sa réponse ici, ou importe le fichier .json.</p>
    <div class="actions"><button class="btn ghost" id="cp">Copier la consigne</button><button class="btn ghost" id="impf">Importer un fichier</button></div>
    <textarea id="paste" placeholder="Colle ici le JSON produit par l'IA…"></textarea>
    <button class="btn wide" id="impt">Importer le texte collé</button>
    ${imported.length ? `<h2 class="sec">Chapitres importés</h2>${imported.map(c => `<div class="field">${esc(c.code)} · ${esc(c.titre)} <button class="link sm" data-delc="${esc(c.id)}">supprimer</button></div>`).join('')}` : ''}
    <p class="m small" style="margin-top:24px">Version ${VERSION}</p>`;
  $('#exp').onclick = exportData;
  $('#imp').onclick = importBackup;
  $('#epd').onchange = e => { S.settings.exPerDay = +e.target.value; save(); };
  $('#theme').onchange = e => { localStorage.setItem('theme', e.target.value); applyTheme(); };
  $('#cp').onclick = async () => { try { await navigator.clipboard.writeText(GEN_PROMPT); toast('Consigne copiée.'); } catch { toast('Copie impossible.'); } };
  $('#impf').onclick = async () => { const [f] = await pickFiles({ accept: '.json,.txt,application/json,text/plain' }); if (f && await importChapterText(await f.text())) vSettings(); };
  $('#impt').onclick = async () => { if (await importChapterText($('#paste').value)) vSettings(); };
  $$('[data-delc]').forEach(b => b.onclick = async () => {
    if (!confirm('Supprimer ce chapitre importé ? Ta progression est conservée.')) return;
    await idb('content', 'readwrite', s => s.delete(b.dataset.delc));
    await loadContent(); vSettings();
  });
}

function applyTheme() {
  let t = localStorage.getItem('theme') || 'light';
  if (t === 'auto') t = matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  document.documentElement.dataset.theme = t;
  $('meta[name=theme-color]').content = t === 'dark' ? '#1f1f1f' : '#ffffff';
}

/* ---------- Routeur ---------- */
function notFound() { setHeader('Introuvable', true); view.innerHTML = `<div class="empty">Cette page n'existe pas (ou plus).</div>`; }
function go(path) { location.hash = path; }
function render() {
  const h = location.hash.slice(1) || '/today';
  const [path, qs] = h.split('?');
  const parts = path.split('/').filter(Boolean).map(decodeURIComponent);
  const q = new URLSearchParams(qs || '');
  const [r, a, b] = parts;
  let tab = { today: 'today', ds: 'today', chapters: 'chapters', chapter: 'chapters', ex: 'chapters', fiches: 'fiches', fiche: 'fiches', cards: 'fiches' }[r] || '';
  if ((r === 'ex' && (q.has('s') || q.has('ds'))) || (r === 'cards' && a === 'all')) tab = 'today';
  if (r === 'anglais' || (r === 'cards' && a?.startsWith('en'))) tab = 'anglais';
  $$('#tabs button').forEach(x => x.classList.toggle('on', x.dataset.tab === tab));
  window.scrollTo(0, 0);
  switch (r) {
    case 'today': return vToday();
    case 'chapters': return vChapters();
    case 'chapter': return vChapter(a);
    case 'ex': return vEx(a, b, q.has('s') ? +q.get('s') : null, q.has('ds'));
    case 'ds': return vDS(a === 'edit');
    case 'anglais': return vAnglais();
    case 'fiches': return vFiches();
    case 'fiche': return vFiche(a);
    case 'cards': return vCards(a || 'all');
    case 'settings': return vSettings();
    default: return vToday();
  }
}

/* ---------- Démarrage ---------- */
(async () => {
  $('#btn-settings').onclick = () => go('/settings');
  $('#back').onclick = () => (history.length > 1 ? history.back() : go('/today'));
  $$('#tabs button').forEach(b => b.onclick = () => go('/' + b.dataset.tab));
  window.addEventListener('hashchange', render);
  await Promise.all([loadState(), loadContent()]);
  navigator.storage?.persist?.();
  render();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
})();
