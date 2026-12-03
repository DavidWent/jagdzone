import { firebaseConfig, googleMapsApiKey } from './config.js';
import { createMap } from './map.js';
import { loadRoadGraph, RoadMover, FreeMover, moveBy, bearing } from './roads.js';
import {
  CHALLENGES, RUNNER_JOKERS, HUNTER_JOKERS, PHOTO_TASKS, X, mergeExtras, randomRunnerJoker, directionName, compressImage,
  PARTY_RULES, PARTY_UNITS, PARTY_TASKS, FINALE_ARRIVE_M, drinkLabel, mergeParty,
} from './extras.js';

const FB_VERSION = '10.12.2';
const MIN_PLAYERS = 4;
const COLORS = { hunter: '#0a84ff', runner: '#30d158', ping: '#ff453a', live: '#ff2d55' };
const DEFAULT_SETTINGS = { durationMin: 60, headStartMin: 5, pingIntervalMin: 5, penaltyMin: 5 };
const LIMITS = { durationMin: [5, 1440], headStartMin: [0, 60], pingIntervalMin: [1, 60], penaltyMin: [1, 60] };
// Jeder Spieler bekommt eine eigene Farbe (gut unterscheidbar auf der Karte)
const PALETTE = ['#ff453a', '#30d158', '#0a84ff', '#ff9f0a', '#bf5af2', '#64d2ff', '#ffd60a', '#ff375f', '#5e5ce6', '#a2845e', '#00c7be', '#ff6b9a'];
const LIVE_WRITE_MS = 3000;   // so oft sendet ein Gejagter im Live-Modus seinen Standort
const LIVE_STALE_MS = 30000;  // älter = "Signal weg"

// ---------- kleine Helfer ----------
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* egal */ } },
  del(k) { try { localStorage.removeItem(k); } catch { /* egal */ } },
};
const vibrate = (p) => { try { navigator.vibrate?.(p); } catch { /* egal */ } };
const pad = (n) => String(n).padStart(2, '0');
function fmt(ms) {
  const s = Math.max(0, Math.ceil(ms / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return h ? `${h}:${pad(m)}:${pad(sec)}` : `${pad(m)}:${pad(sec)}`;
}
const clock = (t) => (t ? new Date(t).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' }) : '–');
const fmtDist = (m) => (m >= 1000 ? `${(m / 1000).toFixed(m >= 10000 ? 0 : 1).replace('.', ',')} km` : `${Math.round(m)} m`);
function ago(t, now) {
  const d = now - t;
  if (d < 60000) return 'gerade eben';
  return `vor ${Math.floor(d / 60000)} min`;
}
function dist(a, b) {
  const R = 6371000, rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad, dLng = (b.lng - a.lng) * rad;
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
}
function setHTML(el, html) {
  if (el && el.__html !== html) { el.innerHTML = html; el.__html = html; }
}
let toastTimer;
const toastQueue = [];
function toast(msg) {
  const t = $('#toast');
  if (!t.hidden) {
    if (t.textContent !== msg && !toastQueue.includes(msg) && toastQueue.length < 5) toastQueue.push(msg);
    return;
  }
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    t.hidden = true;
    const next = toastQueue.shift();
    if (next) setTimeout(() => toast(next), 150);
  }, 3000);
}
function randomId(n = 12) {
  const a = new Uint8Array(n);
  crypto.getRandomValues(a);
  return Array.from(a, (b) => 'abcdefghijklmnopqrstuvwxyz0123456789'[b % 36]).join('');
}

// ---------- Zustand ----------
const S = {
  db: null, fb: null,
  pid: store.get('jz.pid') || randomId(),
  code: null, game: null, unsub: null,
  serverOffset: 0,
  pos: null, geoErr: null, watchId: null,
  map: null, mapEl: null, mapPromise: null, centeredOnMe: false, fittedKey: null,
  previewZone: null,
  screen: null, lastStatus: null,
  sent: new Set(), warnedFor: null, lastLiveWrite: 0,
  isLive: false, liveReason: null, lastRunnerLive: 0,
  seenPing: {}, seenLive: new Set(), finishing: false,
  bots: {}, lastBotTick: 0, botWrites: {}, focus: null, botChoice: {},
  chProg: {}, chDone: new Set(), chClosing: null, chSpawning: false,
  posHist: [], radarUntil: 0, pickFake: null, pickSpeed: false, lastWarn: 0,
  seenEvents: null, seenJokers: null,
  seenDrinks: null, prevCaught: {}, prevLive: null, pickTarget: false,
  wake: null, wantWake: false,
};
store.set('jz.pid', S.pid);

const now = () => Date.now() + S.serverOffset;
const r = (path) => S.fb.ref(S.db, path);
const gp = (sub = '') => `games/${S.code}${sub ? '/' + sub : ''}`;

// ---------- abgeleitete Spieldaten ----------
const players = () => Object.entries(S.game?.players || {})
  .map(([id, p]) => ({ id, ...p }))
  .sort((a, b) => (a.joinedAt || 0) - (b.joinedAt || 0));
const runners = () => players().filter((p) => p.role === 'runner');
const hunters = () => players().filter((p) => p.role === 'hunter');
const me = () => S.game?.players?.[S.pid];
const isHost = () => S.game?.hostId === S.pid;
const nameOf = (id) => S.game?.players?.[id]?.name || 'Unbekannt';
function colorOf(id) {
  const p = S.game?.players?.[id];
  if (p?.color) return p.color;
  const i = players().findIndex((x) => x.id === id);
  return PALETTE[Math.max(0, i) % PALETTE.length];
}
function freeColor(game) {
  const used = new Set(Object.values(game?.players || {}).map((p) => p.color));
  return PALETTE.find((c) => !used.has(c)) || PALETTE[Math.floor(Math.random() * PALETTE.length)];
}
const dot = (id) => `<span class="dot" style="background:${colorOf(id)}"></span>`;

function times() {
  const g = S.game, s = { ...DEFAULT_SETTINGS, ...(g.settings || {}) };
  const startAt = g.startAt || now();
  const huntAt = startAt + s.headStartMin * 60000;
  const endAt = huntAt + s.durationMin * 60000;
  return { startAt, huntAt, endAt, iv: s.pingIntervalMin * 60000 };
}
function nextPingAt(t) {
  const { huntAt, endAt, iv } = times();
  if (t < huntAt) return huntAt;
  const at = huntAt + Math.ceil((t - huntAt) / iv) * iv;
  return at < endAt ? at : null;
}
function dueIndex(t) {
  const { huntAt, endAt, iv } = times();
  if (t < huntAt) return -1;
  const k = Math.floor((Math.min(t, endAt - 1) - huntAt) / iv);
  return k;
}
function activePenalty(pid, t) {
  const p = S.game?.penalties?.[pid];
  return p && t < p.until ? p : null;
}
// coarse = Restzeit nur in Minuten (für Listen mit Knöpfen, damit sie nicht jede Sekunde neu gebaut werden)
function liveLabel(lv, pen, t, coarse = false) {
  if (lv?.reason === 'zone') return 'Zone verlassen';
  const what = pen?.kind === 'meet' || lv?.reason === 'meet' ? 'Treffpunkt' : `Regelverstoß${pen?.reason ? `: ${esc(pen.reason)}` : ''}`;
  if (pen) {
    const left = coarse ? `${Math.ceil((pen.until - t) / 60000)} min` : fmt(pen.until - t);
    return `${what} · noch ${left}`;
  }
  return what;
}
// Pings mit Standort (ohne "Funkstille"-Einträge), neueste zuerst
function pingsOf(pid) {
  return Object.entries(S.game?.pings?.[pid] || {})
    .map(([key, p]) => ({ key, ...p }))
    .filter((p) => typeof p.t === 'number' && typeof p.lat === 'number')
    .sort((a, b) => b.t - a.t);
}
function lastPingAny(pid) {
  return Object.values(S.game?.pings?.[pid] || {}).filter((p) => typeof p.t === 'number').sort((a, b) => b.t - a.t)[0];
}

// ---------- Challenges & Joker: Helfer ----------
const extras = () => mergeExtras(S.game?.settings?.extras);
const effectsOf = (pid) => S.game?.effects?.[pid] || {};
const shieldLeft = (pid, t) => Math.max(0, (effectsOf(pid).shieldUntil || 0) - t);
const hunterJokerLeft = (type) => Math.max(0, (extras().hj[type] || 0) - (S.game?.hUsed?.[type] || 0));
const activeSpeed = (t) => (S.game?.speedhunt && t < S.game.speedhunt.until ? S.game.speedhunt : null);
const activeBearing = (t) => (S.game?.bearing && t < S.game.bearing.until ? S.game.bearing : null);
const activeCh = () => (S.game?.ch && CHALLENGES[S.game.ch.type] ? S.game.ch : null);
const graceLeft = (t) => Math.max(0, (S.game?.zoneGraceUntil || 0) - t);
// Wo war ich zum Zeitpunkt t? (für den Joker "Verzögerung")
function posAt(t) {
  let best = S.posHist[0] || S.pos;
  for (const h of S.posHist) if (h.t <= t) best = h;
  return best;
}
// Nachricht an alle / nur Gejagte ('runner') / nur Jäger ('hunter')
function announce(msg, to = 'all') {
  S.fb.push(r(gp('events')), { msg, to, at: now() }).catch(() => {});
}
function showEvents() {
  const evs = S.game?.events || {};
  if (!S.seenEvents) { S.seenEvents = new Set(Object.keys(evs)); return; }
  const role = me()?.role;
  for (const [k, e] of Object.entries(evs)) {
    if (S.seenEvents.has(k)) continue;
    S.seenEvents.add(k);
    if (e.to === 'all' || e.to === role) { toast(e.msg); vibrate(200); }
  }
}
function notifyJokers() {
  const mine = S.game?.jokers?.[S.pid] || {};
  const keys = Object.keys(mine);
  if (S.seenJokers) {
    for (const k of keys) {
      const c = RUNNER_JOKERS[mine[k].type];
      if (!S.seenJokers.has(k) && c) { toast(`🃏 Neuer Joker: ${c.icon} ${c.name}`); vibrate([100, 50, 100]); }
    }
  }
  S.seenJokers = new Set(keys);
}
function awardJokers(pid, n) {
  const ex = extras(), upd = {};
  for (let i = 0; i < n; i++) {
    const type = randomRunnerJoker(ex, partyOn());
    if (type) upd[`jokers/${pid}/${randomId(8)}`] = { type, at: now() };
  }
  if (Object.keys(upd).length) S.fb.update(r(gp()), upd).catch(() => {});
}
// Änderung an der laufenden Challenge – nur wenn es noch dieselbe ist
function chTx(chId, mutate) {
  return S.fb.runTransaction(r(gp('ch')), (cur) => (cur && cur.id === chId ? mutate(cur) : undefined));
}
function bearingInfo() {
  const g = S.game, br = g?.bearing;
  if (!br) return null;
  let best = null;
  for (const [id, p] of Object.entries(g.bearingResp || {})) {
    if (p.id !== br.id || g.players?.[id]?.caught) continue;
    const d = dist(br.from, p);
    if (!best || d < best.d) best = { d, p };
  }
  if (!best) return null;
  const dir = bearing(br.from, best.p);
  return { dir, name: directionName(dir) };
}
const hunterPositions = () => hunters().map((h) => S.game.live?.[h.id]).filter(Boolean);
function randomZonePoint(minF, maxF) {
  const z = S.game.zone;
  for (let i = 0; i < 25; i++) {
    const p = { lat: z.lat, lng: z.lng };
    moveBy(p, z.radius * (minF + Math.random() * (maxF - minF)), Math.random() * 2 * Math.PI);
    const graph = S.roads.graph;
    if (!graph) return p;
    const n = graph.nearest(p); // auf eine Straße legen
    if (dist(n, z) <= z.radius * 0.9) return { lat: n.lat, lng: n.lng };
  }
  return { lat: z.lat, lng: z.lng };
}

// ---------- Partymodus: Helfer ----------
const party = () => mergeParty(S.game?.settings?.party);
const partyOn = () => party().on;
const isImg = (s) => /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(s || '');
function finaleInfo(t) {
  const pa = party();
  if (!pa.on || !pa.target || !S.game?.startAt) return null;
  const { huntAt, endAt } = times();
  const at = Math.max(huntAt, endAt - pa.finaleMin * 60000);
  return { at, target: pa.target, active: t >= at && t < endAt };
}
const isFinale = (t) => !!finaleInfo(t)?.active;
const arrived = (pid) => !!S.game?.arrivals?.[pid];
const pitstopActive = (t) => { const ch = activeCh(); return ch?.type === 'pitstop' && t >= ch.startedAt && t < ch.endsAt; };
// Warum darf dieser Gejagte gerade nicht gefangen werden? (null = darf)
function catchBlock(pid, t) {
  const sl = shieldLeft(pid, t);
  if (sl > 0) return `🛡️ ${nameOf(pid)} hat ein Schutzschild (noch ${fmt(sl)}) – nicht fangbar!`;
  if (isFinale(t) && arrived(pid)) return `🪩 ${nameOf(pid)} ist schon am Zielort – dort ist man sicher!`;
  if (pitstopActive(t)) return '⛽ Tankstopp – gerade wird niemand gefangen!';
  return null;
}
function ruleAmt(key) {
  const pa = party();
  return pa.on && pa.rules[key] ? PARTY_RULES[key].amt[pa.unit] : 0;
}
// Trink-Befehl an einen Spieler (mit Wasser-Joker und Stunden-Limit)
async function giveDrink(pid, n, reason, from = null) {
  const pa = party();
  if (!pa.on || !n || !S.game?.players?.[pid]) return;
  const t = now();
  let water = false, why = '';
  if (effectsOf(pid).water) {
    water = true; why = 'Wasser-Joker';
    S.fb.remove(r(gp(`effects/${pid}/water`))).catch(() => {});
  }
  const lastHour = Object.values(S.game.drinkLog || {})
    .filter((d) => d.to === pid && !d.water && t - d.at < 3600000).reduce((a, d) => a + d.n, 0);
  if (!water && lastHour + n > pa.limit) { water = true; why = 'Stunden-Limit erreicht'; }
  await S.fb.push(r(gp('drinkLog')), { to: pid, n, reason, from, at: t, water, why, unit: pa.unit });
  if (!water) await S.fb.runTransaction(r(gp(`drinks/${pid}`)), (c) => (c || 0) + n);
}
function drinkRule(key, pid, reason) {
  const n = ruleAmt(key);
  if (n) giveDrink(pid, n, reason).catch(() => {});
}
// Regel, bei der jemand Schlücke verteilen darf. Bots verteilen zufällig.
function giveRule(key, giverId, reason, targets) {
  const n = ruleAmt(key), giver = S.game.players?.[giverId];
  if (!n || !giver) return;
  if (giver.bot) {
    const pool = (targets === 'hunters' ? hunters() : players()).filter((x) => x.id !== giverId);
    const to = pool[Math.floor(Math.random() * pool.length)];
    if (to) giveDrink(to.id, n, `${reason} – von ${giver.name}`, giverId).catch(() => {});
    return;
  }
  S.fb.push(r(gp(`give/${giverId}`)), { n, reason, targets, at: now() }).catch(() => {});
}
function notifyDrinks() {
  const log = S.game?.drinkLog || {}, keys = Object.keys(log);
  if (!S.seenDrinks) { S.seenDrinks = new Set(keys); return; }
  const pa = party();
  for (const k of keys) {
    if (S.seenDrinks.has(k)) continue;
    S.seenDrinks.add(k);
    const d = log[k], amount = drinkLabel(d.n, d.unit || pa.unit);
    if (d.to === S.pid) {
      toast(d.water ? `💧 ${amount} WASSER statt Alkohol (${d.why}) – ${d.reason}` : `🍺 ${amount} trinken${me()?.nonAlc ? ' (alkoholfrei)' : ''}! – ${d.reason}`);
      vibrate([300, 100, 300]);
    } else if (d.from === S.pid) {
      toast(`🍻 ${nameOf(d.to)} trinkt ${amount}`);
    }
  }
}

// ---------- Bildschirme ----------
function show(name) {
  if (S.screen === name) return;
  S.screen = name;
  document.querySelectorAll('.screen').forEach((el) => { el.hidden = el.id !== `screen-${name}`; });
  const slot = document.querySelector(`#screen-${name} .map-slot`);
  if (slot) {
    slot.appendChild(S.mapEl);
    ensureMap().then(() => setTimeout(() => { S.map?.invalidate(); updateMap(); }, 60));
  }
  window.scrollTo(0, 0);
}

function render() {
  const g = S.game;
  if (!g) return;
  if (!me()) { leaveLocal('Du bist nicht mehr in diesem Spiel.'); return; }
  if (g.result || g.status === 'ended') { show('end'); renderEnd(); return; }
  if (g.status === 'running') { show('game'); renderGame(); return; }
  show('lobby');
  renderLobby();
}

// ---------- Lobby ----------
function renderLobby() {
  const g = S.game, ps = players(), host = isHost();
  $('#l-code').textContent = S.code;
  const h = ps.filter((p) => p.role === 'hunter').length;
  $('#l-counts').textContent = `${ps.length} Spieler · ${h} Jäger · ${ps.length - h} Gejagte`;

  setHTML($('#l-players'), ps.map((p) => {
    const role = p.role === 'hunter' ? '🎯 Jäger' : '🏃 Gejagter';
    const roleEl = host
      ? `<button class="badge ${p.role}" data-act="toggleRole" data-id="${esc(p.id)}">${role} ⇄</button>`
      : `<span class="badge ${p.role}">${role}</span>`;
    const kick = host && p.id !== S.pid
      ? `<button class="icon-btn" data-act="kick" data-id="${esc(p.id)}" aria-label="Entfernen">✕</button>` : '';
    return `<li>${dot(p.id)}<span class="name">${g.hostId === p.id ? '👑 ' : ''}${p.bot ? '🤖 ' : ''}${esc(p.name)}${p.id === S.pid ? ' <span class="muted">(Du)</span>' : ''}${partyBadge(p)}</span>${roleEl}${kick}</li>`;
  }).join(''));

  $('#l-hostctl').hidden = !host;
  const hasBots = ps.some((p) => p.bot);
  const exl = extras();
  if (host && g.zone && (hasBots || exl.ch.checkpoint || exl.ch.meet)) ensureRoads(); // Straßen für Bots & Challenge-Punkte
  $('#l-botstatus').textContent = host && hasBots ? (g.zone ? roadsStatusText() : '🗺️ Leg die Zone fest – dann wird das Straßennetz für die Bots geladen.') : '';
  $('#l-zonectl').hidden = !host;
  const sel = $('#l-hunters');
  const opts = ps.length > 1 ? Array.from({ length: ps.length - 1 }, (_, i) => i + 1) : [1];
  const cur = Number(sel.value) || Math.max(1, Math.round(ps.length / 4));
  setHTML(sel, opts.map((n) => `<option value="${n}">${n} Jäger</option>`).join(''));
  sel.value = String(Math.min(cur, opts[opts.length - 1]));

  const zone = S.previewZone || g.zone;
  $('#l-zonehint').textContent = host
    ? (g.zone ? 'Tippe auf die Karte, um die Mitte zu verschieben. Mit dem Regler stellst du den Radius ein.'
      : 'Tippe auf die Karte, um die Mitte der Spielzone festzulegen.')
    : (g.zone ? `Spielzone: Radius ${fmtDist(g.zone.radius)}` : 'Der Spielleiter legt gleich die Spielzone fest …');
  const rad = $('#l-radius');
  if (document.activeElement !== rad && !S.previewZone) rad.value = String(g.zone?.radius || rad.value);
  $('#l-radius-label').textContent = fmtDist(zone?.radius || Number(rad.value));

  const s = { ...DEFAULT_SETTINGS, ...(g.settings || {}) };
  for (const k of Object.keys(DEFAULT_SETTINGS)) {
    const el = $(`#s-${k}`);
    if (document.activeElement !== el) el.value = String(s[k]);
    el.disabled = !host;
  }

  renderExtrasLobby(host);
  renderPartyLobby(host);

  if (host) {
    const probs = startProblems();
    setHTML($('#l-start'), `${probs.length ? `<ul class="todo">${probs.map((p) => `<li>${esc(p)}</li>`).join('')}</ul>` : ''}
      <button class="btn primary big" data-act="start" ${probs.length ? 'disabled' : ''}>Spiel starten</button>`);
  } else {
    setHTML($('#l-start'), '<p class="info center">Warte, bis der Spielleiter das Spiel startet …</p>');
  }

  if (!host && g.zone) {
    const key = `${g.zone.lat},${g.zone.lng},${g.zone.radius}`;
    if (S.map && S.fittedKey !== key) { S.fittedKey = key; S.map.fitZone(g.zone); }
  }
  updateMap();
}

// Auswahl der Challenges & Joker (Spielleiter) bzw. Übersicht (alle anderen)
function renderExtrasLobby(host) {
  const ex = extras();
  const body = (item, extra = '') => `<span class="xicon">${item.icon}</span><span class="xtext"><b>${esc(item.name)}${extra}</b><small>${esc(item.desc)}</small></span>`;
  const row = (group, key, item, on) => (host
    ? `<button class="xrow${on ? ' on' : ''}" data-act="toggleExtra" data-group="${group}" data-key="${key}">${body(item)}<span class="xcheck">${on ? '✓' : ''}</span></button>`
    : (on ? `<div class="xrow on">${body(item)}</div>` : ''));
  const hjRow = (key, item) => {
    const n = ex.hj[key] || 0;
    if (!host) return n ? `<div class="xrow on">${body(item, ` ×${n}`)}</div>` : '';
    return `<div class="xrow${n ? ' on' : ''}">${body(item)}<span class="stepper">
      <button class="btn small" data-act="hjCount" data-key="${key}" data-delta="-1" aria-label="weniger">−</button><b>${n}</b>
      <button class="btn small" data-act="hjCount" data-key="${key}" data-delta="1" aria-label="mehr">+</button></span></div>`;
  };
  const none = '<p class="muted small">– keine –</p>';
  const chs = Object.entries(CHALLENGES).filter(([, v]) => !v.party).map(([k, v]) => row('ch', k, v, ex.ch[k])).join('') || none;
  const rjs = Object.entries(RUNNER_JOKERS).filter(([, v]) => !v.party).map(([k, v]) => row('rj', k, v, ex.rj[k])).join('') || none;
  const hjs = Object.entries(HUNTER_JOKERS).map(([k, v]) => hjRow(k, v)).join('') || none;
  const anyCh = Object.values(ex.ch).some(Boolean), anyRj = Object.values(ex.rj).some(Boolean);
  const warn = host && anyCh && !anyRj ? '<p class="warn small">Ohne Gejagten-Joker gibt es für Challenges keine Belohnung (außer „Gefangenen befreien“).</p>' : '';
  setHTML($('#l-extras'), `
    <h4>🎯 Challenges für Gejagte${host ? ' <span class="muted small">– antippen zum An/Aus</span>' : ''}</h4>${chs}
    <h4>🃏 Joker für Gejagte <span class="muted small">– Belohnung, zufällig</span></h4>${rjs}${warn}
    <h4>🔍 Joker für Jäger <span class="muted small">– Anzahl fürs ganze Team</span></h4>${hjs}`);
  for (const k of ['everyMin', 'startJokers']) {
    const el = $(`#x-${k}`);
    if (document.activeElement !== el) el.value = String(ex[k]);
    el.disabled = !host;
  }
}

function partyBadge(p) {
  if (!partyOn() || p.bot) return '';
  return ` <span class="small">${p.adult ? '🔞✓' : '⏳'}${p.nonAlc ? ' 🧃' : ''}</span>`;
}

// Partymodus-Einstellungen in der Lobby
function renderPartyLobby(host) {
  const pa = party(), ex = extras(), m = me(), el = $('#l-party');
  if (!pa.on) {
    setHTML(el, host
      ? `<button class="xrow" data-act="partyToggle"><span class="xicon">🍻</span><span class="xtext"><b>Partymodus einschalten</b>
        <small>Trink-Regeln, Party-Challenges (z. B. Bar-Foto) und ein Afterparty-Finale an eurer Bar oder eurem Club. Nur für Erwachsene (18+).</small></span><span class="xcheck"></span></button>`
      : '<p class="muted small" style="margin:0">Partymodus ist aus.</p>');
    return;
  }
  const unit = pa.unit;
  const stepper = (key, label) => (host
    ? `<span class="stepper"><button class="btn small" data-act="partyNum" data-key="${key}" data-delta="-1">−</button><b>${label}</b><button class="btn small" data-act="partyNum" data-key="${key}" data-delta="1">+</button></span>`
    : `<b>${label}</b>`);
  const ruleRows = Object.entries(PARTY_RULES).map(([k, v]) => {
    const on = pa.rules[k], amt = v.amt[unit];
    const label = amt ? `${v.who}: ${drinkLabel(amt, unit)}` : `${v.who} – gilt nur im Schluck-Modus`;
    const inner = `<span class="xicon">${v.icon}</span><span class="xtext"><b>${esc(v.name)}</b><small>${esc(label)}</small></span>`;
    if (host) return `<button class="xrow${on && amt ? ' on' : ''}" data-act="partyRule" data-key="${k}">${inner}<span class="xcheck">${on && amt ? '✓' : ''}</span></button>`;
    return on && amt ? `<div class="xrow on">${inner}</div>` : '';
  }).join('');
  const xrow = (group, key, item, on) => {
    const inner = `<span class="xicon">${item.icon}</span><span class="xtext"><b>${esc(item.name)}</b><small>${esc(item.desc)}</small></span>`;
    if (host) return `<button class="xrow${on ? ' on' : ''}" data-act="toggleExtra" data-group="${group}" data-key="${key}">${inner}<span class="xcheck">${on ? '✓' : ''}</span></button>`;
    return on ? `<div class="xrow on">${inner}</div>` : '';
  };
  const pch = Object.entries(CHALLENGES).filter(([, v]) => v.party).map(([k, v]) => xrow('ch', k, v, ex.ch[k])).join('');
  const prj = Object.entries(RUNNER_JOKERS).filter(([, v]) => v.party).map(([k, v]) => xrow('rj', k, v, ex.rj[k])).join('');
  const finale = host
    ? `<button class="btn small" data-act="pickTarget">${S.pickTarget ? '👆 Tippe jetzt auf die Karte …' : (pa.target ? '🪩 Zielort ändern' : '🪩 Zielort auf der Karte setzen')}</button>
       <p class="muted small" style="margin:0">${pa.target ? '✅ Zielort gesetzt – nur du siehst ihn, bis das Finale beginnt.' : 'Ohne Zielort gibt es kein Finale.'}</p>`
    : `<p class="small" style="margin:0">${pa.target ? '🪩 Der Zielort ist festgelegt – er wird im Finale enthüllt.' : 'Kein Afterparty-Finale festgelegt.'}</p>`;
  setHTML(el, `
    ${host ? '<button class="xrow on" data-act="partyToggle"><span class="xicon">🍻</span><span class="xtext"><b>Partymodus ist an</b><small>Antippen zum Ausschalten</small></span><span class="xcheck">✓</span></button>' : ''}
    <div class="alert small">🔞 Nur ab 18. Im Partymodus wird <b>gegangen, nicht gerannt</b> – angetrunken durch den Verkehr zu sprinten ist gefährlich. Trinkt zwischendurch Wasser. Wer nicht trinken will, spielt alkoholfrei mit.</div>
    <div class="row">
      <button class="btn small${m.adult ? ' primary' : ''}" data-act="adultToggle">${m.adult ? '✅ Ich bin 18+' : '🔞 Ich bin 18+ bestätigen'}</button>
      <button class="btn small${m.nonAlc ? ' primary' : ''}" data-act="nonAlcToggle">${m.nonAlc ? '🧃 Ich trinke alkoholfrei ✓' : '🧃 Ich trinke alkoholfrei'}</button>
    </div>
    <div class="row between"><span>Einheit</span>${host
      ? `<span class="row"><button class="btn small${unit === 'sip' ? ' primary' : ''}" data-act="partyUnit" data-unit="sip">Schlücke</button><button class="btn small${unit === 'shot' ? ' primary' : ''}" data-act="partyUnit" data-unit="shot">Shots</button></span>`
      : `<b>${PARTY_UNITS[unit].many}</b>`}</div>
    <div class="row between"><span>Höchstens pro Stunde<br><span class="muted small">darüber gibt's Wasser</span></span>${stepper('limit', drinkLabel(pa.limit, unit))}</div>
    <h4>🍺 Trink-Regeln</h4>${ruleRows || '<p class="muted small">– keine –</p>'}
    <h4>🎉 Party-Challenges</h4>${pch || '<p class="muted small">– keine –</p>'}
    <h4>💧 Party-Joker</h4>${prj || '<p class="muted small">– keine –</p>'}
    <h4>🪩 Afterparty-Finale</h4>
    <p class="muted small" style="margin:0">In den letzten Minuten erscheint der Zielort (z. B. euer Club oder eure Bar) für alle. Gejagte sind dort sicher. Wer als Letzter ankommt, gibt eine Runde aus.</p>
    <div class="row between"><span>Finale dauert</span>${stepper('finaleMin', `${pa.finaleMin} min`)}</div>
    ${finale}`);
}

function startProblems() {
  const ps = players(), h = ps.filter((p) => p.role === 'hunter').length, list = [];
  if (ps.length < MIN_PLAYERS) list.push(`Mindestens ${MIN_PLAYERS} Spieler nötig (aktuell ${ps.length})`);
  if (ps.length && h === 0) list.push('Mindestens 1 Jäger festlegen');
  if (ps.length && h === ps.length) list.push('Mindestens 1 Gejagter nötig');
  if (!S.game.zone) list.push('Spielzone auf der Karte festlegen');
  if (partyOn()) {
    const open = ps.filter((p) => !p.bot && !p.adult).map((p) => p.name);
    if (open.length) list.push(`Partymodus: Noch nicht „18+“ bestätigt: ${open.join(', ')}`);
  }
  return list;
}

// ---------- Spiel ----------
function renderGame() {
  const m = me(), t = now(), { huntAt, endAt } = times();
  const head = t < huntAt;
  const hunter = m.role === 'hunter';

  const roleEl = $('#g-role');
  roleEl.textContent = hunter ? '🎯 Jäger' : (m.caught ? '❌ Gefangen' : '🏃 Gejagter');
  roleEl.className = `badge ${m.role}`;
  $('#g-phase').textContent = head ? 'Vorsprung' : 'Jagd läuft – Restzeit';
  $('#g-timer').textContent = fmt((head ? huntAt : endAt) - t);

  const np = nextPingAt(t);
  const pingBar = $('#g-ping');
  pingBar.textContent = np ? `📍 Nächster Ping in ${fmt(np - t)}` : '📍 Keine Pings mehr';
  pingBar.classList.toggle('soon', !!np && np - t <= 30000 && !(hunter && head));

  setHTML($('#g-info'), hunter ? hunterInfo(t, head) : runnerInfo(t, head));
  setHTML($('#g-status'), statusHTML(t, hunter, head));
  renderChallengeCard(t, head);
  setHTML($('#g-jokers'), head ? '' : (hunter ? hunterJokersHTML(t) : runnerJokersHTML()));
  setHTML($('#g-party'), partyPanelHTML(hunter));
  setHTML($('#g-actions'), hunter
    ? (head ? '' : '<button class="btn primary big" data-act="catch">🎯 Gefangen! Code eingeben</button>')
    : (m.caught ? '' : '<button class="btn ghost" data-act="selfCaught">Ich wurde gefangen</button>'));
  setHTML($('#g-host'), isHost() ? hostTools(head, hunter) : '');
  $('#g-wake').textContent = S.wake ? '🔆 Bildschirm bleibt an' : '🔅 Bildschirm anlassen';
  updateMap();
}

function runnerInfo(t, head) {
  const m = me(), g = S.game, rs = runners(), free = rs.filter((p) => !p.caught).length;
  if (m.caught) {
    return `<div class="card center"><h2>Du wurdest gefangen</h2>
      <p>${m.caughtBy ? `von ${esc(nameOf(m.caughtBy))} ` : ''}um ${clock(m.caughtAt)}</p>
      <p class="muted">Noch frei: ${free} von ${rs.length} Gejagten</p></div>`;
  }
  const parts = [];
  if (head) parts.push('<div class="info">🏃 <b>Vorsprung!</b> Lauf los und versteck dich – die Jäger starten, wenn der Timer abläuft.</div>');
  const pen = activePenalty(S.pid, t);
  if (pen && !head) {
    parts.push(`<div class="alert live-alert">🔴 <b>${pen.kind === 'meet' ? 'Treffpunkt' : 'Strafe'}: Die Jäger sehen dich LIVE!</b><br>${liveLabel(null, pen, t)}</div>`);
  }
  if (!S.pos) {
    parts.push(`<div class="alert">📡 Kein GPS-Signal. Bitte erlaube den Standortzugriff – ohne Standort kann das Spiel nicht funktionieren.${S.geoErr ? `<br><span class="small">${esc(S.geoErr)}</span>` : ''}</div>`);
  } else if (g.zone) {
    const d = dist(S.pos, g.zone);
    parts.push(d <= g.zone.radius
      ? `<div class="ok">✅ In der Zone · noch ca. ${fmtDist(Math.floor((g.zone.radius - d) / 10) * 10)} bis zum Rand</div>`
      : (graceLeft(t) > 0
        ? `<div class="alert">🔻 <b>Die Zone ist geschrumpft!</b> Du bist ${fmtDist(Math.ceil((d - g.zone.radius) / 10) * 10)} zu weit draußen. Komm in ${fmt(graceLeft(t))} zurück, sonst sehen dich die Jäger LIVE.</div>`
        : `<div class="alert live-alert">🔴 <b>Du bist außerhalb der Zone!</b> ${head ? 'Ab Jagdstart sehen dich die Jäger LIVE' : 'Die Jäger sehen dich LIVE'}, bis du zurück in der Zone bist. (${fmtDist(Math.ceil((d - g.zone.radius) / 10) * 10)} zu weit)</div>`));
  }
  parts.push(`<div class="card row between">
      <div><div class="muted small">Dein Fang-Code</div><div class="big-code">${esc(m.catchCode)}</div></div>
      <div class="muted small" style="max-width:55%">Wirst du berührt, zeigst du dem Jäger diesen Code.</div>
    </div>`);
  parts.push(`<p class="muted small center">Noch frei: ${free} von ${rs.length} Gejagten</p>`);
  return parts.join('');
}

function hunterInfo(t, head) {
  if (head) {
    return '<div class="info big-info">⏳ <b>Die Gejagten haben Vorsprung.</b><br>Bleib am Startpunkt – du darfst erst los, wenn der Timer abgelaufen ist. Der erste Ping kommt zum Jagdstart.</div>';
  }
  const { huntAt, iv } = times();
  const k = dueIndex(t);
  const rows = runners().map((p) => {
    let status, btn = '';
    if (p.caught) {
      status = `<span class="muted">gefangen ${clock(p.caughtAt)}</span>`;
    } else {
      const lv = S.game.livepos?.[p.id], pen = activePenalty(p.id, t);
      if (lv) {
        status = `<span class="live">🔴 LIVE</span> · ${liveLabel(lv, pen, t, true)}`;
        if (t - lv.t > LIVE_STALE_MS) status += ` · <span class="warn">Signal weg seit ${ago(lv.t, t).replace('vor ', '')}</span>`;
      } else {
        const last = pingsOf(p.id)[0], any = lastPingAny(p.id);
        status = last ? `📍 ${ago(last.t, t)}` : '<span class="muted">noch kein Ping</span>';
        if (any && any.kind === 'silent' && (!last || any.t > last.t)) status = `🤫 Funkstille ${ago(any.t, t)}${last ? ` · 📍 ${ago(last.t, t)}` : ''}`;
        if (pen) status += ' · <span class="warn">Strafe aktiv, wartet auf GPS</span>';
      }
      const own = S.game.pings?.[p.id] || {};
      if (k >= 0 && !own[`p${k}`] && t - (huntAt + k * iv) > 60000) status += ' · <span class="warn">⚠️ Ping überfällig</span>';
      if (shieldLeft(p.id, t) > 0) status += ' · 🛡️ <b>Schild</b>';
      btn = penaltyButton(p);
      if (p.bot) status += ` · <span class="muted">Test-Code ${esc(p.catchCode)}</span>`;
    }
    const focused = S.focus === p.id;
    const dimmed = S.focus && !focused;
    return `<li class="tap${focused ? ' focused' : ''}${dimmed ? ' dimmed' : ''}" data-act="focus" data-id="${esc(p.id)}" style="--c:${colorOf(p.id)}">${dot(p.id)}<div class="grow"><div class="name">${p.caught ? '❌' : (p.bot ? '🤖' : '🏃')} ${esc(p.name)}</div><div class="small">${status}</div></div>${btn}</li>`;
  }).join('');
  const head2 = S.focus
    ? `<div class="row between focusbar"><span>👁 Nur <b>${esc(nameOf(S.focus))}</b> + Bewegungsverlauf</span><button class="btn small" data-act="focus" data-id="">Alle anzeigen</button></div>`
    : '<p class="muted small" style="margin:0">Tippe auf einen Gejagten, um nur ihn und seinen Bewegungsverlauf zu sehen.</p>';
  return `${head2}<ul class="list">${rows}</ul>`;
}

function penaltyButton(p) {
  return `<button class="btn small ghost danger" data-act="penalty" data-id="${esc(p.id)}">⚠️ Verstoß</button>`;
}

// Laufende Effekte (nur Text, wird jede Sekunde aktualisiert – keine Knöpfe hier drin)
function statusHTML(t, hunter, head) {
  if (head) return '';
  const g = S.game, m = me(), out = [];
  const sh = activeSpeed(t), br = activeBearing(t), grace = graceLeft(t);
  if (pitstopActive(t)) out.push(`⛽ <b>Tankstopp!</b> Niemand wird gefangen – alle bleiben stehen und trinken einen (noch ${fmt(g.ch.endsAt - t)}).`);
  const fi = finaleInfo(t);
  if (fi?.active) {
    out.push(arrived(S.pid)
      ? '🪩 <b>Du bist am Zielort!</b>' + (m.role === 'runner' && !m.caught ? ' Hier bist du sicher.' : '')
      : `🪩 <b>Finale!</b> Ab zum Zielort${S.pos ? ` – noch ca. ${fmtDist(Math.round(dist(S.pos, fi.target) / 10) * 10)}` : ''}. Wer zuletzt ankommt, gibt eine Runde aus!`);
  }
  if (partyOn() && effectsOf(S.pid).water) out.push('💧 Wasser-Joker aktiv: Dein nächster Trink-Befehl ist Wasser.');
  if (grace > 0) out.push(`🔻 Zone geschrumpft – Gejagte müssen in ${fmt(grace)} drin sein.`);
  if (hunter) {
    if (sh) out.push(`⚡ Speedhunt auf <b>${esc(nameOf(sh.target))}</b>: noch ${fmt(sh.until - t)}`);
    if (br) {
      const bi = bearingInfo();
      out.push(bi ? `🧭 Peilung: nächster Gejagter Richtung <b>${bi.name}</b> (noch ${fmt(br.until - t)})` : `🧭 Peilung läuft … (noch ${fmt(br.until - t)})`);
    }
  } else if (!m.caught) {
    if (sh) out.push(`⚡ Speedhunt läuft – einer von euch wird alle 30 s geortet (noch ${fmt(sh.until - t)})`);
    const eff = effectsOf(S.pid);
    if (eff.silence) out.push('🤫 Funkstille: Dein nächster Ping wird nicht gesendet.');
    if (eff.fake) out.push('🎭 Dein nächster Ping zeigt den falschen Ort.');
    if (eff.delay) out.push('⏪ Dein nächster Ping zeigt, wo du vor 3 Minuten warst.');
    if ((eff.shieldUntil || 0) > t) out.push(`🛡️ Schutzschild: noch ${fmt(eff.shieldUntil - t)}`);
    if ((eff.warnUntil || 0) > t) out.push(`🚨 Frühwarnung aktiv: noch ${fmt(eff.warnUntil - t)}`);
    if (S.radarUntil > Date.now()) out.push(`📡 Radar: Jäger sichtbar – noch ${Math.ceil((S.radarUntil - Date.now()) / 1000)} s`);
  }
  return out.map((x) => `<div class="info small">${x}</div>`).join('');
}

// Karte der aktuellen Challenge (Timer & Fortschritt werden extra aktualisiert)
const PHOTO_TYPES = ['photo', 'cheers', 'barphoto'];
function renderChallengeCard(t, head) {
  const el = $('#g-challenge'), ch = activeCh(), m = me();
  if (!ch || head) { setHTML(el, ''); return; }
  const c = CHALLENGES[ch.type], hunter = m.role === 'hunter';
  let body, extra = '';
  if (ch.type === 'pitstop') {
    body = esc(c.desc);
  } else if (hunter) {
    body = {
      checkpoint: 'Die Gejagten laufen zu einem Checkpoint. Der gelbe Kreis zeigt ungefähr, wo er liegt.',
      rescue: 'Ein Gejagter will das Gefängnis 🔒 erreichen und einen Gefangenen befreien. Bewacht es!',
      barphoto: 'Die Gejagten sollen in einer Bar ein Foto von ihrem Getränk machen – das Foto bekommt ihr hier zu sehen.',
    }[ch.type] || 'Die Gejagten haben gerade eine Challenge.';
  } else if (m.caught) {
    body = 'Deine Mitspieler haben gerade eine Challenge.';
  } else {
    const done = ch.done?.[S.pid], skipped = ch.skipped?.[S.pid];
    body = ch.type === 'photo' ? `Fotografiere <b>${esc(ch.task)}</b>. Der Spielleiter bestätigt dein Foto.`
      : ch.type === 'truthdare' ? `Deine Aufgabe: <b>${esc(ch.tasks?.[S.pid] || 'Mach 10 Kniebeugen.')}</b>`
        : esc(c.desc);
    if (done) body += '<br>✅ <b>Geschafft!</b>';
    if (skipped) body += '<br>🍺 Verweigert – du hast getrunken.';
    if (PHOTO_TYPES.includes(ch.type) && !done) {
      extra = ch.type !== 'barphoto' && S.game.photos?.[S.pid]
        ? '<p class="muted small">📤 Foto gesendet – wartet auf den Spielleiter …</p>'
        : `<button class="btn small" data-act="photo">📸 ${ch.type === 'barphoto' ? 'Getränk fotografieren & an die Jäger schicken' : 'Foto aufnehmen'}</button>`;
    }
    if (ch.type === 'truthdare' && !done && !skipped) {
      extra = `<div class="row"><button class="btn small primary" data-act="tdDone">✅ Erledigt</button>
        <button class="btn small" data-act="tdSkip">🍺 Lieber trinken</button></div>`;
    }
  }
  setHTML(el, `<div class="card chcard"><div class="row between"><b>${c.icon} ${c.party ? 'Party-' : ''}Challenge: ${esc(c.name)}</b><span class="chtimer"></span></div>
    <p class="small" style="margin:6px 0 0">${body}</p><div class="small chprog"></div>${extra}</div>`);
  el.querySelector('.chtimer').textContent = `⏳ ${fmt(ch.endsAt - t)}`;
  el.querySelector('.chprog').textContent = hunter || m.caught ? '' : progressText(ch);
}

function progressText(ch) {
  if (ch.done?.[S.pid]) return '';
  const prog = S.chProg[`${ch.id}/${S.pid}`];
  const target = ch.type === 'rescue' ? S.game.prison : ch.point;
  switch (ch.type) {
    case 'distance': return `👟 ${Math.round(prog?.m || 0)} / ${X.DISTANCE_M} m`;
    case 'danger': return `☢️ ${fmt(prog?.ms || 0)} / ${fmt(X.DANGER_NEED_MS)} im Kreis${S.pos && ch.point && dist(S.pos, ch.point) <= ch.radius ? ' – du bist drin!' : ''}`;
    case 'meet': {
      const n = Object.entries(ch.present || {}).filter(([, at]) => now() - at < 15000).length;
      return `${S.pos && target ? `📏 noch ca. ${fmtDist(Math.round(dist(S.pos, target) / 10) * 10)} · ` : ''}Am Treffpunkt: ${n} von 2`;
    }
    case 'checkpoint': case 'rescue':
      return S.pos && target ? `📏 noch ca. ${fmtDist(Math.round(dist(S.pos, target) / 10) * 10)}` : '';
    default: return '';
  }
}

// Partymodus im Spiel: Schlücke verteilen, Bar-Fotos (Jäger), eigener Zähler
function partyPanelHTML(hunter) {
  const pa = party();
  if (!pa.on) return '';
  const g = S.game, m = me(), parts = [];
  for (const [gid, gv] of Object.entries(g.give?.[S.pid] || {})) {
    const pool = (gv.targets === 'hunters' ? hunters() : players()).filter((p) => p.id !== S.pid);
    parts.push(`<div class="card give"><b>🍻 Verteile ${drinkLabel(gv.n, pa.unit)}</b> <span class="muted small">– ${esc(gv.reason)}</span>
      <div class="row" style="margin-top:8px">${pool.map((p) => `<button class="btn small" data-act="giveTo" data-id="${esc(gid)}" data-to="${esc(p.id)}">${dot(p.id)} ${esc(p.name)}</button>`).join('')}</div></div>`);
  }
  if (hunter) {
    const shared = Object.values(g.shared || {}).filter((x) => isImg(x.img)).sort((a, b) => b.at - a.at).slice(0, 3);
    if (shared.length) {
      parts.push(`<h3>📸 Bar-Fotos der Gejagten</h3>${shared.map((x) => `<div class="card photo"><b>${esc(nameOf(x.pid))}</b> <span class="muted small">um ${clock(x.at)}</span><img src="${x.img}" alt="Bar-Foto von ${esc(nameOf(x.pid))}"></div>`).join('')}`);
    }
  }
  parts.push(`<p class="muted small center" style="margin:0">🍺 Du hast bisher ${drinkLabel(g.drinks?.[S.pid] || 0, pa.unit)} getrunken${m.nonAlc ? ' (alkoholfrei)' : ''}.</p>`);
  return parts.join('');
}

function runnerJokersHTML() {
  const m = me();
  if (m.caught) return '';
  const anyEnabled = Object.values(extras().rj).some(Boolean);
  const js = Object.entries(S.game.jokers?.[S.pid] || {}).filter(([, j]) => RUNNER_JOKERS[j.type]);
  if (!anyEnabled && !js.length) return '';
  let html = '';
  if (S.pickFake) {
    html += `<div class="alert">🎭 <b>Tippe auf die Karte</b>, wo dein falscher Ping erscheinen soll (max. ${X.FAKE_MAX_M} m von dir, in der Zone).</div>
      <button class="btn small ghost" data-act="cancelFake">Abbrechen</button>`;
  }
  html += '<h3>🃏 Deine Joker</h3>';
  html += js.length
    ? `<ul class="list">${js.map(([id, j]) => {
      const c = RUNNER_JOKERS[j.type];
      return `<li><span class="xicon">${c.icon}</span><div class="grow"><div class="name">${esc(c.name)}</div><div class="small muted">${esc(c.desc)}</div></div>
        <button class="btn small" data-act="useJoker" data-id="${esc(id)}">Einsetzen</button></li>`;
    }).join('')}</ul>`
    : '<p class="muted small" style="margin:0">Noch keine Joker – schaff eine Challenge!</p>';
  return html;
}

function hunterJokersHTML(t) {
  const ex = extras();
  const types = Object.entries(HUNTER_JOKERS).filter(([k]) => (ex.hj[k] || 0) > 0);
  if (!types.length) return '';
  if (S.pickSpeed) {
    return `<h3>⚡ Speedhunt auf wen?</h3><ul class="list">${runners().filter((p) => !p.caught).map((p) => `
      <li>${dot(p.id)}<span class="name">${esc(p.name)}</span><button class="btn small primary" data-act="speedTarget" data-id="${esc(p.id)}">⚡ Los</button></li>`).join('')}</ul>
      <button class="btn small ghost" data-act="speedTarget" data-id="">Abbrechen</button>`;
  }
  const btns = types.map(([k, c]) => {
    const left = hunterJokerLeft(k);
    const busy = (k === 'speedhunt' && activeSpeed(t)) || (k === 'bearing' && activeBearing(t));
    return `<button class="btn small jbtn" data-act="useHunterJoker" data-key="${k}" ${left && !busy ? '' : 'disabled'}>${c.icon} ${esc(c.name)} <span class="muted">×${left}</span></button>`;
  }).join('');
  return `<h3>🃏 Joker des Jäger-Teams</h3><div class="row">${btns}</div>`;
}

// Spielleiter ohne Jäger-Rolle bekommt hier die Strafen-Knöpfe (Jäger haben sie in ihrer Liste).
function hostTools(head, hunter) {
  let html = '';
  const photos = Object.entries(S.game.photos || {}).filter(([, ph]) => /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(ph.img || ''));
  if (photos.length) {
    html += `<h3>📸 Fotos prüfen</h3><p class="muted small" style="margin:0">Aufgabe: ${esc(S.game.ch?.type === 'cheers' ? 'Anstoßen mit einer fremden Person' : (S.game.ch?.task || '–'))}</p>${photos.map(([pid, ph]) => `
      <div class="card photo"><b>${esc(nameOf(pid))}</b><img src="${ph.img}" alt="Foto von ${esc(nameOf(pid))}">
      <div class="row"><button class="btn small primary" data-act="photoOk" data-id="${esc(pid)}">✓ Passt</button>
      <button class="btn small ghost danger" data-act="photoNo" data-id="${esc(pid)}">✗ Ablehnen</button></div></div>`).join('')}`;
  }
  if (!hunter && !head) {
    const others = runners().filter((p) => !p.caught && p.id !== S.pid);
    if (others.length) {
      html += `<h3>Spielleitung: Regelverstoß melden</h3><ul class="list">${others.map((p) => `<li><span class="name">${esc(p.name)}</span>${penaltyButton(p)}</li>`).join('')}</ul>`;
    }
  }
  return `${html}<button class="btn ghost small danger" data-act="abort">Spiel abbrechen</button>`;
}

// ---------- Ende ----------
function renderEnd() {
  const g = S.game, res = g.result || {};
  const title = {
    hunters: '🎯 Die Jäger gewinnen!',
    runners: '🏃 Die Gejagten gewinnen!',
    aborted: 'Spiel abgebrochen',
  }[res.winner] || 'Spiel beendet';
  $('#e-title').textContent = title;
  const { huntAt } = g.startAt ? times() : { huntAt: 0 };
  const rs = runners().map((p) => `<li><span class="name">${esc(p.name)}</span><span class="small">${
    p.caught ? `gefangen${huntAt && p.caughtAt ? ` nach ${fmt(Math.max(0, p.caughtAt - huntAt))}` : ''}${p.caughtBy ? ` von ${esc(nameOf(p.caughtBy))}` : ''}` : '✅ überlebt'
  }</span></li>`).join('');
  const hs = hunters().map((p) => `<li><span class="name">${esc(p.name)}</span><span class="small">${
    runners().filter((x) => x.caughtBy === p.id).length} gefangen</span></li>`).join('');
  setHTML($('#e-list'), `<h3>Gejagte</h3><ul class="list">${rs}</ul><h3>Jäger</h3><ul class="list">${hs}</ul>${partyEndHTML()}`);
  setHTML($('#e-actions'), `${isHost() ? '<button class="btn primary big" data-act="again">Nochmal spielen (gleiche Gruppe)</button>' : '<p class="muted center">Der Spielleiter kann eine neue Runde starten.</p>'}
    <button class="btn ghost" data-act="leaveNow">Spiel verlassen</button>`);
}

function partyEndHTML() {
  const pa = party(), g = S.game;
  if (!pa.on) return '';
  let html = '';
  if (pa.target) {
    const arr = players().map((p) => ({ p, at: g.arrivals?.[p.id] })).sort((a, b) => (a.at || Infinity) - (b.at || Infinity));
    const missing = arr.filter((x) => !x.at), last = missing.length ? missing : [arr[arr.length - 1]].filter(Boolean);
    html += `<h3>🪩 Afterparty-Finale</h3><ul class="list">${arr.map((x, i) => `<li>${dot(x.p.id)}<span class="name">${x.at ? `${i + 1}.` : '–'} ${esc(x.p.name)}</span><span class="small">${x.at ? `angekommen ${clock(x.at)}` : 'nicht angekommen'}</span></li>`).join('')}</ul>`;
    if (last.length) html += `<p class="winner small">🍻 ${last.map((x) => esc(x.p.name)).join(' & ')} ${last.length > 1 ? 'geben' : 'gibt'} eine Runde aus!</p>`;
  }
  const ranking = players().map((p) => ({ p, n: g.drinks?.[p.id] || 0 })).sort((a, b) => b.n - a.n);
  html += `<h3>🍺 Trinkwertung</h3><ul class="list">${ranking.map((x, i) => `<li>${dot(x.p.id)}<span class="name">${i === 0 && x.n ? '👑 ' : ''}${esc(x.p.name)}${x.p.nonAlc ? ' 🧃' : ''}</span><span class="small">${drinkLabel(x.n, pa.unit)}</span></li>`).join('')}</ul>`;
  return html;
}

// ---------- Karte ----------
async function ensureMap() {
  if (S.map) return S.map;
  if (!S.mapPromise) {
    const center = S.game?.zone || S.pos || { lat: 51.1657, lng: 10.4515 };
    const zoom = S.game?.zone || S.pos ? 15 : 6;
    S.mapPromise = createMap(S.mapEl, center, zoom, googleMapsApiKey).then((m) => {
      S.map = m;
      m.onClick(onMapClick);
      if (S.game?.zone) { m.fitZone(S.game.zone); } else if (S.pos) { S.centeredOnMe = true; }
      updateMap();
      return m;
    }).catch((e) => { toast(e.message); S.mapPromise = null; });
  }
  return S.mapPromise;
}

function updateMap() {
  if (!S.map || !S.game) return;
  const g = S.game, m = me(), t = now();
  if (!m) return;
  S.map.setZone(S.previewZone || g.zone || null);
  const keep = new Set();
  if (S.pos) {
    keep.add('me');
    S.map.setMarker('me', S.pos, { color: colorOf(S.pid), label: 'Du', size: 8, z: 10 });
  }
  if (g.status === 'running' && m.role === 'hunter') {
    for (const p of hunters()) {
      const live = g.live?.[p.id];
      if (p.id === S.pid || !live) continue;
      keep.add(`h-${p.id}`);
      S.map.setMarker(`h-${p.id}`, live, { color: colorOf(p.id), label: `🎯 ${p.name}`, size: 7, z: 5 });
    }
    // Challenge-Hinweise & Peilung für die Jäger
    const ch = activeCh();
    if (ch?.type === 'checkpoint' && ch.hint) { keep.add('ch-hint'); S.map.setCircle('ch-hint', ch.hint, { color: '#ffd60a', dashed: true, fill: 0.1 }); }
    if (ch?.type === 'rescue' && g.prison) { keep.add('ch-pt'); S.map.setMarker('ch-pt', g.prison, { color: '#8e8e93', label: '🔒 Gefängnis', size: 10, z: 7 }); }
    const bi = activeBearing(t) && bearingInfo();
    if (bi) {
      const end = { lat: g.bearing.from.lat, lng: g.bearing.from.lng };
      moveBy(end, 400, bi.dir);
      keep.add('bearing');
      S.map.setLine('bearing', [g.bearing.from, end], { color: '#ffd60a' });
    }
    if (S.focus && g.players?.[S.focus]?.caught) S.focus = null;
    for (const p of runners()) {
      if (p.caught) continue;
      if (S.focus && S.focus !== p.id) continue; // Fokus: nur diesen Gejagten zeigen
      const color = colorOf(p.id), focused = S.focus === p.id;
      const click = () => actions.focus({ id: p.id });
      const lv = g.livepos?.[p.id];
      const pings = pingsOf(p.id);
      if (lv) {
        keep.add(`lv-${p.id}`);
        const stale = t - lv.t > LIVE_STALE_MS;
        S.map.setMarker(`lv-${p.id}`, lv, { color, label: `🔴 ${p.name} LIVE${stale ? ' (?)' : ''}`, size: 11, z: 9, onClick: click });
      }
      // Fokus: alle Pings + Linie (Bewegungsverlauf), sonst nur der letzte (+4 blasse davor)
      const shown = focused ? pings : pings.slice(0, 5);
      shown.forEach((ping, i) => {
        const id = `r-${p.id}-${ping.key}`;
        keep.add(id);
        const newest = i === 0 && !lv;
        const oldest = focused && i === shown.length - 1 && i > 0;
        S.map.setMarker(id, ping, newest
          ? { color, label: `${p.name} · ${ago(ping.t, t)}`, size: 9, z: 8, onClick: click }
          : { color, label: oldest ? `Start ${clock(ping.t)}` : null, size: focused ? 5 : 4, opacity: focused ? 0.75 : 0.35, z: 2, onClick: click });
      });
      if (focused) {
        const path = pings.slice().reverse().map((x) => ({ lat: x.lat, lng: x.lng }));
        if (lv) path.push({ lat: lv.lat, lng: lv.lng });
        if (path.length > 1) {
          keep.add(`trail-${p.id}`);
          S.map.setLine(`trail-${p.id}`, path, { color });
        }
      }
    }
  }
  if (g.status === 'running' && m.role === 'runner' && !m.caught) {
    // Challenge-Ziele, Radar und Joker-Auswahl für Gejagte
    const ch = activeCh();
    if (ch && t >= times().huntAt) {
      if ((ch.type === 'checkpoint' || ch.type === 'meet') && ch.point) {
        keep.add('ch-pt');
        S.map.setMarker('ch-pt', ch.point, { color: '#ffd60a', label: ch.type === 'checkpoint' ? '⭐ Checkpoint' : '🤝 Treffpunkt', size: 10, z: 7 });
      }
      if (ch.type === 'rescue' && g.prison) { keep.add('ch-pt'); S.map.setMarker('ch-pt', g.prison, { color: '#8e8e93', label: '🔒 Gefängnis', size: 10, z: 7 }); }
      if (ch.type === 'danger' && ch.point) { keep.add('ch-circle'); S.map.setCircle('ch-circle', { ...ch.point, radius: ch.radius }, { color: '#ff9f0a' }); }
    }
    if (S.radarUntil > Date.now()) {
      for (const h of hunters()) {
        const lv = g.live?.[h.id];
        if (!lv) continue;
        keep.add(`rad-${h.id}`);
        S.map.setMarker(`rad-${h.id}`, lv, { color: colorOf(h.id), label: `🎯 ${h.name}`, size: 8, z: 6 });
      }
    }
    if (S.pickFake && S.pos) { keep.add('fake-range'); S.map.setCircle('fake-range', { lat: S.pos.lat, lng: S.pos.lng, radius: X.FAKE_MAX_M }, { color: '#bf5af2', dashed: true, fill: 0.05 }); }
    const fake = effectsOf(S.pid).fake;
    if (fake) { keep.add('fake-pt'); S.map.setMarker('fake-pt', fake, { color: '#bf5af2', label: '🎭 falscher Ping', size: 7, z: 4 }); }
  }
  // Afterparty-Zielort: in der Lobby nur für den Spielleiter, im Spiel für alle ab dem Finale
  const pa = party();
  if (pa.on && pa.target && ((g.status === 'lobby' && isHost()) || (g.status === 'running' && isFinale(t)))) {
    keep.add('finale');
    S.map.setMarker('finale', pa.target, { color: '#ff2d55', label: '🪩 Zielort', size: 11, z: 9 });
  }
  S.map.prune(keep);
}

function onMapClick(pt) {
  // Joker "Falscher Ping": Ort auf der Karte wählen
  if (S.pickFake && S.screen === 'game') {
    if (!S.pos) { toast('Kein GPS-Signal.'); return; }
    const d = dist(pt, S.pos), z = S.game.zone;
    if (d > X.FAKE_MAX_M) { toast(`Zu weit weg (${fmtDist(d)}) – max. ${X.FAKE_MAX_M} m von dir.`); return; }
    if (z && dist(pt, z) > z.radius) { toast('Der falsche Ping muss in der Zone liegen.'); return; }
    const id = S.pickFake;
    S.pickFake = null;
    S.fb.update(r(gp()), { [`jokers/${S.pid}/${id}`]: null, [`effects/${S.pid}/fake`]: { lat: pt.lat, lng: pt.lng } }).catch(() => {});
    drinkRule('joker', S.pid, 'Joker-Preis: Falscher Ping');
    toast('🎭 Falscher Ping gesetzt – er wird beim nächsten Ping gesendet.');
    renderGame();
    return;
  }
  if (S.screen !== 'lobby' || !isHost()) return;
  if (S.pickTarget) { // Afterparty-Zielort setzen
    S.pickTarget = false;
    S.fb.set(r(gp('settings/party/target')), { lat: pt.lat, lng: pt.lng }).catch(() => {});
    toast('🪩 Zielort gesetzt!');
    return;
  }
  const radius = S.game.zone?.radius || Number($('#l-radius').value) || 500;
  S.fb.set(r(gp('zone')), { lat: pt.lat, lng: pt.lng, radius });
}

// ---------- GPS ----------
function startGeo() {
  if (S.watchId != null) return;
  if (!navigator.geolocation) { S.geoErr = 'Dieses Gerät unterstützt kein GPS im Browser.'; return; }
  S.watchId = navigator.geolocation.watchPosition((p) => {
    S.pos = { lat: p.coords.latitude, lng: p.coords.longitude, acc: Math.round(p.coords.accuracy || 0) };
    S.geoErr = null;
    S.posHist.push({ t: now(), lat: S.pos.lat, lng: S.pos.lng });
    while (S.posHist.length && S.posHist[0].t < now() - 10 * 60000) S.posHist.shift();
    if (S.map && !S.centeredOnMe && !S.game?.zone) { S.centeredOnMe = true; S.map.setView(S.pos, 15); }
    writeHunterLive();
    if (S.isLive) writeRunnerLive();
    updateMap();
  }, (err) => {
    S.geoErr = err.code === 1 ? 'Standortzugriff wurde verweigert. Erlaube ihn in den Browser-Einstellungen.' : err.message;
    if (S.game) render();
  }, { enableHighAccuracy: true, maximumAge: 5000, timeout: 20000 });
}

function writeHunterLive() {
  const m = me();
  if (!S.pos || !m || m.role !== 'hunter' || S.game.status !== 'running') return;
  if (Date.now() - S.lastLiveWrite < 10000) return;
  S.lastLiveWrite = Date.now();
  S.fb.set(r(gp(`live/${S.pid}`)), { lat: S.pos.lat, lng: S.pos.lng, acc: S.pos.acc, t: S.fb.serverTimestamp() }).catch(() => {});
}

// ---------- Spiel-Takt (jede Sekunde) ----------
function tick() {
  const g = S.game;
  if (!g || g.status !== 'running' || !me()) return;
  const t = now(), { endAt } = times();
  runnerTick(t);
  botTick(t);
  extrasHostTick(t);
  partyClientTick(t);
  partyHostTick(t);
  if (!g.result && !S.finishing) {
    const rs = runners();
    if (t >= endAt) finish('runners');
    else if (rs.length && rs.every((p) => p.caught)) finish('hunters');
  }
  renderGame();
}

function writeRunnerLive(force = false) {
  if (!S.pos || (!force && Date.now() - S.lastRunnerLive < LIVE_WRITE_MS)) return;
  S.lastRunnerLive = Date.now();
  S.fb.set(r(gp(`livepos/${S.pid}`)), {
    lat: S.pos.lat, lng: S.pos.lng, acc: S.pos.acc, t: S.fb.serverTimestamp(), reason: S.liveReason,
  }).catch(() => {});
}

function stopRunnerLive() {
  if (!S.isLive) return;
  S.isLive = false;
  S.liveReason = null;
  S.fb.remove(r(gp(`livepos/${S.pid}`))).catch(() => {});
}

// Live-Ping: solange der Gejagte außerhalb der Zone ist oder eine Strafe läuft,
// sendet er alle paar Sekunden seinen Standort an die Jäger.
function updateRunnerLive(t) {
  const z = S.game.zone;
  const outside = !!(z && S.pos && dist(S.pos, z) > z.radius) && graceLeft(t) === 0 && !isFinale(t);
  const pen = activePenalty(S.pid, t);
  const reason = outside ? 'zone' : (pen ? (pen.kind === 'meet' ? 'meet' : 'penalty') : null);
  if (!reason) {
    if (S.isLive) { stopRunnerLive(); toast('✅ Live-Ping beendet – du bist wieder unsichtbar.'); }
    return;
  }
  const changed = reason !== S.liveReason;
  if (!S.isLive) {
    vibrate([400, 100, 400, 100, 400]);
    toast({ zone: '🔴 Zone verlassen – die Jäger sehen dich jetzt LIVE!', meet: '🤝 Treffpunkt – die Jäger sehen dich 1 Minute LIVE!' }[reason] || '🔴 Regelverstoß – die Jäger sehen dich jetzt LIVE!');
  }
  S.isLive = true;
  S.liveReason = reason;
  writeRunnerLive(changed);
}

function runnerTick(t) {
  const m = me();
  if (m.role !== 'runner') return;
  if (m.caught) { stopRunnerLive(); return; }
  const { huntAt, endAt, iv } = times();

  const next = nextPingAt(t);
  if (next && next - t <= 30000 && next - t > 0 && S.warnedFor !== next) {
    S.warnedFor = next;
    vibrate(300);
    toast('⏰ In 30 Sekunden wird dein Standort gesendet!');
  }
  if (t < huntAt || t >= endAt) { stopRunnerLive(); return; }
  updateRunnerLive(t);
  if (!S.pos) return;

  const k = dueIndex(t), key = `p${k}`;
  const mine = S.game.pings?.[S.pid] || {};
  if (!mine[key] && !S.sent.has(key)) {
    S.sent.add(key);
    const due = huntAt + k * iv, eff = effectsOf(S.pid);
    let data = { lat: S.pos.lat, lng: S.pos.lng, acc: S.pos.acc, t: S.fb.serverTimestamp(), kind: 'regular', k, late: t - due > 60000 };
    let msg = '📍 Ping! Dein Standort wurde an die Jäger gesendet.', used = null;
    if (eff.silence) {
      data = { t: S.fb.serverTimestamp(), kind: 'silent', k };
      used = 'silence'; msg = '🤫 Funkstille – dieser Ping wurde nicht gesendet.';
    } else if (eff.fake) {
      data.lat = eff.fake.lat; data.lng = eff.fake.lng;
      used = 'fake'; msg = '🎭 Falscher Ping gesendet!';
    } else if (eff.delay) {
      const old = posAt(t - X.DELAY_MS);
      data.lat = old.lat; data.lng = old.lng;
      used = 'delay'; msg = '⏪ Ping mit deinem Standort von vor 3 Minuten gesendet.';
    }
    S.fb.set(r(gp(`pings/${S.pid}/${key}`)), data).catch(() => S.sent.delete(key));
    if (used) S.fb.remove(r(gp(`effects/${S.pid}/${used}`))).catch(() => {});
    vibrate([200, 100, 200]);
    toast(msg);
  }

  runnerExtrasTick(S.pid, S.pos, t);

  // Joker "Frühwarnung"
  const eff = effectsOf(S.pid);
  if ((eff.warnUntil || 0) > t) {
    let near = null;
    for (const h of hunters()) {
      const lv = S.game.live?.[h.id];
      if (!lv || t - lv.t > 30000) continue;
      const d = dist(S.pos, lv);
      if (d < X.WARN_RADIUS_M && (near == null || d < near)) near = d;
    }
    if (near != null && Date.now() - S.lastWarn > 20000) {
      S.lastWarn = Date.now();
      vibrate([500, 100, 500, 100, 500]);
      toast(`🚨 Jäger in der Nähe! (ca. ${fmtDist(Math.round(near / 10) * 10)})`);
    }
  }
}

// Für einen Gejagten (du selbst oder ein Bot): Speedhunt-/Sofort-Pings, Peilung beantworten, Challenge prüfen
function runnerExtrasTick(pid, pos, t) {
  const g = S.game;
  const sh = activeSpeed(t);
  if (sh && sh.target === pid && t >= sh.startedAt) {
    const idx = Math.floor((t - sh.startedAt) / X.SPEED_EVERY_MS);
    sendExtraPing(pid, `s${sh.id}_${idx}`, pos, 'speed');
  }
  if (g.instant && t - g.instant.at < 120000) sendExtraPing(pid, `i${g.instant.id}`, pos, 'instant');
  const br = activeBearing(t);
  if (br) {
    const k = `b${br.id}/${pid}`;
    if (!S.sent.has(k)) {
      S.sent.add(k);
      S.fb.set(r(gp(`bearingResp/${pid}`)), { lat: pos.lat, lng: pos.lng, id: br.id }).catch(() => S.sent.delete(k));
    }
  }
  challengeCheck(pid, pos, t);
}

function sendExtraPing(pid, key, pos, kind) {
  const sk = `${pid}/${key}`;
  if (S.game.pings?.[pid]?.[key] || S.sent.has(sk)) return;
  S.sent.add(sk);
  S.fb.set(r(gp(`pings/${pid}/${key}`)), {
    lat: pos.lat, lng: pos.lng, acc: pos.acc || 10, t: S.fb.serverTimestamp(), kind,
  }).catch(() => S.sent.delete(sk));
}

// ---------- Challenges ----------
function challengeCheck(pid, pos, t) {
  const g = S.game, ch = activeCh();
  if (!ch || t < ch.startedAt || t >= ch.endsAt || g.players?.[pid]?.caught) return;
  const key = `${ch.id}/${pid}`;
  const prog = S.chProg[key] || (S.chProg[key] = { m: 0, ms: 0, last: null, lastT: Date.now() });
  const dtMs = Math.min(5000, Date.now() - prog.lastT);
  prog.lastT = Date.now();
  const name = nameOf(pid);
  switch (ch.type) {
    case 'checkpoint': case 'rescue': {
      const target = ch.type === 'checkpoint' ? ch.point : g.prison;
      if (!target || ch.winner || S.chDone.has(key) || dist(pos, target) > X.CHECKPOINT_M) return;
      S.chDone.add(key);
      chTx(ch.id, (cur) => (cur.winner ? undefined : { ...cur, winner: pid })).then((res) => {
        if (!res.committed) return;
        if (ch.type === 'checkpoint') {
          awardJokers(pid, 1);
          announce(`📍 ${name} hat den Checkpoint erreicht und bekommt einen Joker!`);
        } else {
          rescueSomeone(pid);
        }
      }).catch(() => S.chDone.delete(key));
      return;
    }
    case 'distance': {
      if (!prog.last) { prog.last = { lat: pos.lat, lng: pos.lng }; return; }
      const d = dist(prog.last, pos);
      if (d >= 3) { // kleines GPS-Zittern ignorieren
        if (d < 100) prog.m += d; // große Sprünge (GPS-Fehler) nicht zählen
        prog.last = { lat: pos.lat, lng: pos.lng };
      }
      if (prog.m >= X.DISTANCE_M) completeFor(pid, key, ch, 1, `👟 ${name} hat ${X.DISTANCE_M} m geschafft und bekommt einen Joker!`);
      return;
    }
    case 'danger': {
      if (ch.point && dist(pos, ch.point) <= ch.radius) prog.ms += dtMs;
      if (prog.ms >= X.DANGER_NEED_MS) completeFor(pid, key, ch, 2, `☢️ ${name} hat die Gefahrenzone überstanden und bekommt 2 Joker!`);
      return;
    }
    case 'meet': {
      const inside = ch.point && dist(pos, ch.point) <= X.MEET_M;
      const pk = `present-${key}`;
      if (inside) {
        throttledBotWrite(pk, 4000, () => chTx(ch.id, (cur) => ({ ...cur, present: { ...(cur.present || {}), [pid]: now() } })));
      } else if (ch.present?.[pid]) {
        S.botWrites[pk] = 0;
        chTx(ch.id, (cur) => {
          const present = { ...(cur.present || {}) };
          delete present[pid];
          return { ...cur, present };
        }).catch(() => {});
      }
      return;
    }
    case 'truthdare': {
      if (g.players?.[pid]?.bot && !ch.done?.[pid] && Math.random() < 0.004) { // Bots erledigen ihre Aufgabe irgendwann
        completeFor(pid, key, ch, 1, `🎲 ${name} hat die Pflicht-Aufgabe erledigt und bekommt einen Joker!`);
      }
      return;
    }
    default:
  }
}

function completeFor(pid, key, ch, n, msg) {
  if (ch.done?.[pid] || S.chDone.has(key)) return;
  S.chDone.add(key);
  chTx(ch.id, (cur) => (cur.done?.[pid] ? undefined : { ...cur, done: { ...(cur.done || {}), [pid]: now() } })).then((res) => {
    if (!res.committed) return;
    awardJokers(pid, n);
    announce(msg);
  }).catch(() => S.chDone.delete(key));
}

function rescueSomeone(byPid) {
  const caught = runners().filter((p) => p.caught).sort((a, b) => (a.caughtAt || 0) - (b.caughtAt || 0))[0];
  if (!caught) { announce(`🔓 ${nameOf(byPid)} hat das Gefängnis erreicht – aber niemand war gefangen.`); return; }
  S.fb.update(r(gp(`players/${caught.id}`)), { caught: false, caughtAt: null, caughtBy: null }).catch(() => {});
  announce(`🔓 ${nameOf(byPid)} hat ${caught.name} aus dem Gefängnis befreit!`);
}

// Der Spielleiter steuert die Challenges: neue starten, Treffpunkt auswerten, abgelaufene beenden
function extrasHostTick(t) {
  if (!isHost()) return;
  const g = S.game, { huntAt, endAt } = times();
  if (t < huntAt) return;
  const ex = extras();
  if (g.ch && !CHALLENGES[g.ch.type]) { S.fb.set(r(gp('ch')), null).catch(() => {}); return; } // kaputte Daten aufräumen
  const ch = activeCh();
  if (ch) {
    if (S.chClosing === ch.id) return;
    let result = null, winners = [];
    if ((ch.type === 'checkpoint' || ch.type === 'rescue') && ch.winner) { result = `${nameOf(ch.winner)} war erfolgreich`; winners = [ch.winner]; }
    if (ch.type === 'meet' && !result) {
      const fresh = Object.entries(ch.present || {})
        .filter(([id, at]) => t - at < 15000 && g.players?.[id] && !g.players[id].caught).map(([id]) => id);
      if (fresh.length >= 2) {
        const upd = {};
        for (const id of fresh) upd[`penalties/${id}`] = { until: t + X.MEET_LIVE_MS, by: null, reason: 'Treffpunkt', kind: 'meet' };
        S.fb.update(r(gp()), upd).catch(() => {});
        fresh.forEach((id) => awardJokers(id, 1));
        result = `${fresh.map(nameOf).join(' & ')} haben sich getroffen`;
        winners = fresh;
        announce(`🤝 ${fresh.map(nameOf).join(' & ')} haben sich getroffen – je 1 Joker, aber 1 Minute LIVE sichtbar!`);
      }
    }
    if (!result && t >= ch.endsAt) {
      const done = Object.keys(ch.done || {});
      winners = done;
      result = ch.type === 'pitstop' ? 'weiter geht’s!' : (done.length ? `geschafft: ${done.map(nameOf).join(', ')}` : 'niemand hat es geschafft');
      announce(`⌛ Challenge „${CHALLENGES[ch.type].name}“ ist vorbei – ${result}.`, 'runner');
    }
    if (result) {
      S.chClosing = ch.id;
      const upd = {
        ch: null,
        chNextAt: Math.max(ch.startedAt + ex.everyMin * 60000, t + 60000),
        [`chLog/${ch.id}`]: { type: ch.type, result, at: t },
      };
      if (ch.type === 'photo') upd.photos = null;
      S.fb.update(r(gp()), upd).catch(() => { S.chClosing = null; });
      partyOnChallengeClosed(ch, winners);
    }
    return;
  }
  if (isFinale(t)) return; // im Afterparty-Finale keine neuen Challenges
  const nextAt = g.chNextAt ?? huntAt + X.FIRST_CHALLENGE_MIN * 60000;
  const fin = finaleInfo(t);
  if (t >= nextAt && !S.chSpawning) spawnChallenge(t, ex, fin ? fin.at : endAt);
}

// Für jeden Spieler: am Afterparty-Zielort ankommen
function partyClientTick(t) {
  const fi = finaleInfo(t);
  if (!fi?.active || !S.pos || arrived(S.pid)) return;
  if (dist(S.pos, fi.target) > FINALE_ARRIVE_M || S.sent.has('arrived')) return;
  S.sent.add('arrived');
  S.fb.set(r(gp(`arrivals/${S.pid}`)), now()).catch(() => S.sent.delete('arrived'));
  toast('🪩 Angekommen am Zielort!');
  vibrate([200, 100, 200, 100, 400]);
}

// Spielleiter: Trink-Regeln auslösen, Finale starten, Bots ankommen lassen
function partyHostTick(t) {
  if (!isHost() || !partyOn()) return;
  const g = S.game;
  // Gefangen → Gefangener trinkt, Fänger verteilt
  for (const p of runners()) {
    const was = S.prevCaught[p.id];
    S.prevCaught[p.id] = !!p.caught;
    if (was === false && p.caught) {
      drinkRule('caught', p.id, 'Du wurdest gefangen');
      if (p.caughtBy && g.players?.[p.caughtBy]) giveRule('catcher', p.caughtBy, `${p.name} gefangen`, 'all');
    }
  }
  // Neu LIVE wegen Zone oder Regelverstoß → trinken
  const liveNow = new Set(Object.entries(g.livepos || {})
    .filter(([, lv]) => lv.reason === 'zone' || lv.reason === 'penalty').map(([id, lv]) => `${id}:${lv.reason}`));
  if (S.prevLive) {
    for (const k of liveNow) {
      if (S.prevLive.has(k)) continue;
      const [id, reason] = k.split(':');
      drinkRule('zone', id, reason === 'zone' ? 'Zone verlassen' : 'Regelverstoß');
    }
  }
  S.prevLive = liveNow;
  // Speedhunt vorbei → das Ziel trinkt (erst danach, damit es vorher geheim bleibt)
  const sh = g.speedhunt;
  if (sh && t >= sh.until && !sh.drunk) {
    S.fb.set(r(gp('speedhunt/drunk')), true).catch(() => {});
    drinkRule('speed', sh.target, 'Du warst das Speedhunt-Ziel');
  }
  // Finale
  const fi = finaleInfo(t);
  if (fi?.active) {
    if (!g.finaleAnnounced) {
      S.fb.set(r(gp('finaleAnnounced')), true).catch(() => {});
      announce('🪩 FINALE! Der Zielort ist jetzt auf der Karte – alle hin! Gejagte sind dort sicher. Wer zuletzt ankommt, gibt eine Runde aus!');
    }
    for (const b of players().filter((p) => p.bot)) {
      const st = S.bots[b.id];
      if (st && !arrived(b.id) && dist(st, fi.target) <= FINALE_ARRIVE_M && !S.sent.has(`arr-${b.id}`)) {
        S.sent.add(`arr-${b.id}`);
        S.fb.set(r(gp(`arrivals/${b.id}`)), t).catch(() => S.sent.delete(`arr-${b.id}`));
      }
    }
    const all = players();
    if (all.length && all.every((p) => arrived(p.id)) && !g.result && !S.finishing) {
      finish(runners().some((p) => !p.caught) ? 'runners' : 'hunters'); // alle da → Spiel vorbei
    }
  }
}

function partyOnChallengeClosed(ch, winners) {
  if (!partyOn() || ch.type === 'pitstop') return;
  const name = CHALLENGES[ch.type].name;
  for (const w of winners) giveRule('chWin', w, `Challenge „${name}“ geschafft`, 'hunters');
  if (!winners.length && ch.type !== 'truthdare') {
    for (const p of runners()) if (!p.caught) drinkRule('chFail', p.id, `Challenge „${name}“ nicht geschafft`);
  }
}

function spawnChallenge(t, ex, endAt) {
  const g = S.game, free = runners().filter((p) => !p.caught);
  const options = Object.keys(CHALLENGES)
    .filter((k) => ex.ch[k] && (!CHALLENGES[k].party || partyOn()) && t + CHALLENGES[k].durMin * 60000 <= endAt)
    .filter((k) => {
      if (k === 'rescue') return !!g.prison && free.length > 0 && runners().some((p) => p.caught);
      if (k === 'meet') return free.length >= 2;
      if (k === 'danger') return hunterPositions().length > 0;
      if (k === 'pitstop') return true;
      return free.length > 0;
    });
  if (!options.length) {
    if (Object.values(ex.ch).some(Boolean)) S.fb.set(r(gp('chNextAt')), t + 60000).catch(() => {}); // später nochmal versuchen
    else S.fb.set(r(gp('chNextAt')), endAt).catch(() => {});
    return;
  }
  S.chSpawning = true;
  const type = options[Math.floor(Math.random() * options.length)], c = CHALLENGES[type];
  const ch = { id: randomId(6), type, startedAt: t, endsAt: t + c.durMin * 60000 };
  if (type === 'checkpoint' || type === 'meet') ch.point = randomZonePoint(0.25, 0.8);
  if (type === 'checkpoint') {
    const h = { lat: ch.point.lat, lng: ch.point.lng };
    moveBy(h, Math.random() * (X.CHECKPOINT_HINT_M - 40), Math.random() * 2 * Math.PI);
    ch.hint = { lat: h.lat, lng: h.lng, radius: X.CHECKPOINT_HINT_M };
  }
  if (type === 'danger') {
    const hs = hunterPositions(), h = hs[Math.floor(Math.random() * hs.length)];
    ch.point = { lat: h.lat, lng: h.lng };
    ch.radius = X.DANGER_RADIUS_M;
  }
  if (type === 'photo') ch.task = PHOTO_TASKS[Math.floor(Math.random() * PHOTO_TASKS.length)];
  if (type === 'truthdare') ch.tasks = Object.fromEntries(free.map((p) => [p.id, PARTY_TASKS[Math.floor(Math.random() * PARTY_TASKS.length)]]));
  S.fb.update(r(gp()), { ch, chNextAt: null }).then(() => {
    if (type === 'pitstop') {
      announce('⛽ TANKSTOPP! 3 Minuten Waffenstillstand – alle bleiben stehen und trinken einen.');
      for (const p of players()) if (!(p.role === 'runner' && p.caught)) giveDrink(p.id, 1, '⛽ Tankstopp').catch(() => {});
      return;
    }
    announce(`${c.icon} Neue Challenge: ${c.name}!`, 'runner');
    announce(`🎲 Die Gejagten haben eine neue Challenge: ${c.name}`, 'hunter');
  }).catch(() => {}).finally(() => { S.chSpawning = false; });
}

function notifyHunterOfPings() {
  const m = me();
  if (!m || m.role !== 'hunter' || S.game.status !== 'running') return;
  for (const p of runners()) {
    const last = pingsOf(p.id)[0];
    if (!last) continue;
    if (S.seenPing[p.id] !== undefined && last.t > S.seenPing[p.id] && !p.caught && !S.game.livepos?.[p.id]) {
      vibrate(200);
      toast(`📍 Neuer Standort von ${p.name}`);
    }
    S.seenPing[p.id] = last.t;
  }
  const liveNow = new Set(Object.keys(S.game.livepos || {}).filter((id) => !S.game.players?.[id]?.caught));
  for (const id of liveNow) {
    if (!S.seenLive.has(id)) {
      vibrate([300, 100, 300]);
      const lv = S.game.livepos[id];
      toast(`🔴 ${nameOf(id)} ist jetzt LIVE sichtbar (${{ zone: 'Zone verlassen', meet: 'Treffpunkt' }[lv.reason] || 'Regelverstoß'})`);
    }
  }
  S.seenLive = liveNow;
}

// ---------- Testmodus: Bots ----------
// Bots werden nur auf dem Handy des Spielleiters simuliert (solange dort die App offen ist).
// Sie laufen auf echten Straßen/Gehwegen aus OpenStreetMap (siehe roads.js).
const BOT_SPEED = { runner: 1.5, hunter: 1.8 }; // Meter pro Sekunde (zügiges Gehen)
const BOT_CATCH_M = 12;       // so nah muss ein Bot-Jäger kommen, um zu fangen
const HUMAN_CATCH_M = 20;     // so nah musst du als Jäger an einen Bot-Gejagten
const BOT_FLEE_M = 80;        // ab dieser Nähe flieht ein Bot-Gejagter vor Jägern
const FINAL_APPROACH_M = 40;  // die letzten Meter darf ein Bot-Jäger direkt auf dich zulaufen

S.roads = { key: null, state: 'none', graph: null, error: null };

function throttledBotWrite(key, ms, fn) {
  if (Date.now() - (S.botWrites[key] || 0) < ms) return;
  S.botWrites[key] = Date.now();
  fn().catch(() => {});
}
// Was die Jäger über einen Gejagten wissen: Live-Position oder letzter Ping
function knownPos(id) {
  const lv = S.game.livepos?.[id];
  if (lv) return { lat: lv.lat, lng: lv.lng, t: lv.t };
  const p = pingsOf(id)[0];
  return p ? { lat: p.lat, lng: p.lng, t: p.t } : null;
}
// Tatsächliche Position (nur für Bots und dich selbst bekannt)
function actualPos(id) {
  if (id === S.pid) return S.pos;
  return S.bots[id] || null;
}

// Lädt das Straßennetz der aktuellen Zone (einmal pro Zone)
function ensureRoads() {
  const z = S.game?.zoneOrig || S.game?.zone;
  if (!z) return S.roads;
  const key = `${z.lat.toFixed(5)},${z.lng.toFixed(5)},${z.radius}`;
  if (S.roads.key === key) return S.roads;
  S.roads = { key, state: 'loading', graph: null, error: null };
  loadRoadGraph(z, z.radius).then((g) => {
    if (S.roads.key !== key) return;
    S.roads.state = 'ready';
    S.roads.graph = g;
    S.bots = {};
    if (S.game) render();
  }).catch((e) => {
    if (S.roads.key !== key) return;
    S.roads.state = 'failed';
    S.roads.error = e.message;
    toast('⚠️ Straßendaten nicht verfügbar – Bots laufen frei');
    if (S.game) render();
  });
  return S.roads;
}

function roadsStatusText() {
  const rs = S.roads;
  if (rs.state === 'loading') return '🗺️ Lade Straßennetz für die Bots …';
  if (rs.state === 'ready') return `🗺️ Bots laufen nur auf Straßen und Gehwegen (${rs.graph.nodes.size} Wegpunkte geladen)`;
  if (rs.state === 'failed') return `⚠️ Straßendaten nicht verfügbar (${rs.error}) – Bots laufen frei`;
  return '';
}

function botTick(t) {
  if (!isHost() || !S.game.zone) return;
  const bots = players().filter((p) => p.bot && !p.caught);
  if (!bots.length) return;
  const roads = ensureRoads();
  if (roads.state === 'loading') { S.lastBotTick = 0; return; } // warten, bis Straßen da sind
  const dt = Math.min(5, S.lastBotTick ? (Date.now() - S.lastBotTick) / 1000 : 1);
  S.lastBotTick = Date.now();
  const z = S.game.zone, { huntAt, endAt } = times();
  const start = S.pos || z;

  for (const b of bots) {
    let st = S.bots[b.id];
    if (!st) {
      let from = knownPos(b.id);
      if (!from) {
        // Gejagte starten 40–150 m verstreut um den Start, Jäger direkt am Start
        from = { lat: start.lat, lng: start.lng };
        if (b.role === 'runner') moveBy(from, 40 + Math.random() * 110, Math.random() * 2 * Math.PI);
      }
      st = S.bots[b.id] = roads.graph ? new RoadMover(roads.graph, from) : new FreeMover(from);
      st.chased = null;
    }

    if (b.role === 'runner') {
      // Weglaufen, wenn ein Jäger nah ist – sonst ziellos die Straßen entlang
      let threat = null;
      for (const h of hunters()) {
        const hp = actualPos(h.id);
        if (hp && dist(hp, st) < BOT_FLEE_M && (!threat || dist(hp, st) < dist(threat, st))) threat = hp;
      }
      let intent = { type: 'wander' };
      const ch = activeCh();
      const chTarget = ch && t >= huntAt ? (ch.type === 'rescue' ? S.game.prison : ch.point) : null;
      const wantsCh = chTarget && !ch.done?.[b.id]
        && (S.botChoice[`${ch.id}/${b.id}`] ??= Math.random() < 0.7); // nicht jeder Bot macht jede Challenge
      const fin = finaleInfo(t);
      if (fin?.active) intent = { type: 'goto', pos: fin.target, key: 'finale' }; // ab zur Afterparty
      else if (threat) intent = { type: 'flee', from: threat };
      else if (dist(st, z) > z.radius) intent = { type: 'goto', pos: z, key: `zone-${z.radius}` }; // zurück in die (geschrumpfte) Zone
      else if (wantsCh) intent = { type: 'goto', pos: chTarget, key: `ch-${ch.id}` };
      if (!pitstopActive(t)) st.move(intent, BOT_SPEED.runner * (threat ? 1.4 : 1) * dt, z); // Tankstopp: stehen bleiben

      if (t >= huntAt && t < endAt) {
        const k = dueIndex(t), key = `p${k}`, sentKey = `${b.id}/${key}`;
        if (!S.game.pings?.[b.id]?.[key] && !S.sent.has(sentKey)) {
          S.sent.add(sentKey);
          S.fb.set(r(gp(`pings/${b.id}/${key}`)), {
            lat: st.lat, lng: st.lng, acc: 10, t: S.fb.serverTimestamp(), kind: 'regular', k, late: false,
          }).catch(() => S.sent.delete(sentKey));
        }
        runnerExtrasTick(b.id, st, t);
        // Live-Ping wie bei echten Gejagten: Zone verlassen, Treffpunkt oder Strafe wegen Regelverstoß
        const outside = dist(st, z) > z.radius && graceLeft(t) === 0 && !isFinale(t);
        const pen = activePenalty(b.id, t);
        const reason = outside ? 'zone' : (pen ? (pen.kind === 'meet' ? 'meet' : 'penalty') : null);
        if (reason) {
          const changed = S.game.livepos?.[b.id]?.reason !== reason;
          throttledBotWrite(`lv-${b.id}`, changed ? 0 : LIVE_WRITE_MS, () => S.fb.set(r(gp(`livepos/${b.id}`)), {
            lat: st.lat, lng: st.lng, acc: 10, t: S.fb.serverTimestamp(), reason,
          }));
        } else if (S.game.livepos?.[b.id]) {
          S.fb.remove(r(gp(`livepos/${b.id}`))).catch(() => {});
        }
      }
      continue;
    }

    // Bot-Jäger: wartet während des Vorsprungs, läuft dann auf dem kürzesten Weg zum neuesten Hinweis
    if (t < huntAt) continue;
    let target = null;
    for (const p of runners()) {
      if (p.caught) continue;
      const kp = knownPos(p.id);
      if (kp && st.chased !== `${p.id}@${kp.t}` && (!target || dist(kp, st) < dist(target.pos, st))) target = { id: p.id, pos: kp };
    }
    const fin = finaleInfo(t);
    const intent = target ? { type: 'goto', pos: target.pos, key: `${target.id}@${target.pos.t}` }
      : (fin?.active ? { type: 'goto', pos: fin.target, key: 'finale' } : { type: 'wander' });
    const reached = st.move(intent, BOT_SPEED.hunter * (pitstopActive(t) ? 0 : 1) * dt, z);
    if (target && reached) {
      const ap = actualPos(target.id);
      if (ap && dist(ap, st) < FINAL_APPROACH_M) moveBy(st, Math.min(BOT_SPEED.hunter * dt, dist(ap, st)), bearing(st, ap));
      else st.chased = intent.key; // Hinweis abgearbeitet, niemand da → weitersuchen
    }
    throttledBotWrite(`h-${b.id}`, 5000, () => S.fb.set(r(gp(`live/${b.id}`)), {
      lat: st.lat, lng: st.lng, acc: 10, t: S.fb.serverTimestamp(),
    }));

    for (const p of runners()) {
      const ap = actualPos(p.id);
      if (!p.caught && ap && dist(ap, st) < BOT_CATCH_M && !catchBlock(p.id, t)) {
        S.fb.update(r(gp(`players/${p.id}`)), { caught: true, caughtAt: now(), caughtBy: b.id }).catch(() => {});
        p.caught = true;
        vibrate([300, 100, 300]);
        toast(p.id === S.pid ? `😱 ${b.name} hat dich gefangen!` : `🎯 ${b.name} hat ${p.name} gefangen`);
      }
    }
  }

  // Du als Jäger: Bot-Gejagte werden gefangen, wenn du nah genug dran bist
  const m = me();
  if (m.role === 'hunter' && S.pos && t >= huntAt) {
    for (const b of bots) {
      if (b.role !== 'runner' || b.caught || !S.bots[b.id]) continue;
      if (dist(S.pos, S.bots[b.id]) < HUMAN_CATCH_M && !catchBlock(b.id, t)) {
        S.fb.update(r(gp(`players/${b.id}`)), { caught: true, caughtAt: now(), caughtBy: S.pid }).catch(() => {});
        b.caught = true;
        vibrate([100, 50, 100, 50, 300]);
        toast(`🎯 Du hast ${b.name} gefangen!`);
      }
    }
  }
}

async function finish(winner) {
  S.finishing = true;
  try {
    const res = await S.fb.runTransaction(r(gp('result')), (cur) => (cur ? undefined : { winner, at: now() }));
    if (res.committed) await S.fb.update(r(gp()), { status: 'ended' });
  } catch (e) {
    console.warn(e);
  } finally {
    setTimeout(() => { S.finishing = false; }, 3000);
  }
}

// ---------- Verbindung zum Spiel ----------
function onGameChange() {
  const st = S.game.status;
  if (st !== S.lastStatus) {
    if (st === 'lobby') {
      S.sent.clear(); S.warnedFor = null; S.seenPing = {}; S.seenLive = new Set(); S.fittedKey = null;
      S.bots = {}; S.botWrites = {}; S.focus = null; S.botChoice = {};
      S.prevCaught = {}; S.prevLive = null; S.pickTarget = false;
      S.chProg = {}; S.chDone.clear(); S.chClosing = null; S.pickFake = null; S.pickSpeed = false; S.radarUntil = 0;
      S.isLive = false; S.liveReason = null;
    }
    if (st === 'running' && S.map && S.game.zone) S.map.fitZone(S.game.zone);
    if (st === 'running' && S.lastStatus === 'lobby') vibrate([300, 100, 300]);
    S.lastStatus = st;
  }
  notifyHunterOfPings();
  showEvents();
  notifyDrinks();
  notifyJokers();
  render();
}

function subscribe(code) {
  S.code = code;
  store.set('jz.code', code);
  S.unsub?.();
  S.lastStatus = null;
  S.seenEvents = null;
  S.seenJokers = null;
  S.seenDrinks = null;
  S.unsub = S.fb.onValue(r(gp()), (snap) => {
    const v = snap.val();
    if (!v) { leaveLocal('Dieses Spiel existiert nicht mehr.'); return; }
    S.game = v;
    onGameChange();
  }, (err) => toast(`Verbindungsfehler: ${err.message}`));
  startGeo();
}

function leaveLocal(msg) {
  S.unsub?.();
  S.unsub = null;
  S.game = null;
  S.code = null;
  store.del('jz.code');
  show('home');
  if (msg) toast(msg);
}

async function newCatchCode(game) {
  const used = new Set(Object.values(game?.players || {}).map((p) => p.catchCode));
  let c;
  do { c = String(1000 + Math.floor(Math.random() * 9000)); } while (used.has(c));
  return c;
}

function readName() {
  const name = $('#h-name').value.trim().slice(0, 20);
  if (!name) { toast('Bitte gib zuerst deinen Namen ein.'); $('#h-name').focus(); return null; }
  store.set('jz.name', name);
  return name;
}

// Alles, was Challenges & Joker während eines Spiels anlegen
const RESET_EXTRAS = {
  ch: null, chNextAt: null, chLog: null, jokers: null, effects: null, hUsed: null, speedhunt: null, instant: null,
  drinks: null, drinkLog: null, give: null, shared: null, arrivals: null, finaleAnnounced: null,
  bearing: null, bearingResp: null, zoneGraceUntil: null, zoneOrig: null, photos: null, events: null, prison: null,
};

async function consumeHunterJoker(key) {
  const max = extras().hj[key] || 0;
  const res = await S.fb.runTransaction(r(gp(`hUsed/${key}`)), (cur) => ((cur || 0) >= max ? undefined : (cur || 0) + 1));
  if (!res.committed) toast('Von diesem Joker ist keiner mehr übrig.');
  return res.committed;
}

// ---------- Aktionen ----------
const actions = {
  async create() {
    const name = readName();
    if (!name) return;
    const chars = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
    let code, exists = true;
    for (let i = 0; i < 10 && exists; i++) {
      code = Array.from({ length: 4 }, () => chars[Math.floor(Math.random() * chars.length)]).join('');
      exists = (await S.fb.get(S.fb.ref(S.db, `games/${code}`))).exists();
    }
    await S.fb.set(S.fb.ref(S.db, `games/${code}`), {
      hostId: S.pid, status: 'lobby', createdAt: S.fb.serverTimestamp(), settings: DEFAULT_SETTINGS,
      players: { [S.pid]: { name, role: 'runner', color: PALETTE[0], joinedAt: S.fb.serverTimestamp(), catchCode: await newCatchCode(null), caught: false } },
    });
    subscribe(code);
  },

  async join() {
    const name = readName();
    if (!name) return;
    const code = $('#h-code').value.trim().toUpperCase();
    if (code.length !== 4) { toast('Der Spiel-Code hat 4 Zeichen.'); return; }
    const snap = await S.fb.get(S.fb.ref(S.db, `games/${code}`));
    if (!snap.exists()) { toast('Kein Spiel mit diesem Code gefunden.'); return; }
    const g = snap.val();
    if (!g.players?.[S.pid]) {
      if (g.status !== 'lobby') { toast('Dieses Spiel läuft schon – Beitreten nicht mehr möglich.'); return; }
      await S.fb.set(S.fb.ref(S.db, `games/${code}/players/${S.pid}`), {
        name, role: 'runner', color: freeColor(g), joinedAt: S.fb.serverTimestamp(), catchCode: await newCatchCode(g), caught: false,
      });
    } else {
      await S.fb.update(S.fb.ref(S.db, `games/${code}/players/${S.pid}`), { name });
    }
    subscribe(code);
  },

  async share() {
    const url = `${location.origin}${location.pathname}?code=${S.code}`;
    const text = `Spiel mit bei Jagdzone! Code: ${S.code}`;
    try {
      if (navigator.share) { await navigator.share({ title: 'Jagdzone', text, url }); return; }
      await navigator.clipboard.writeText(`${text}\n${url}`);
      toast('Einladungslink kopiert!');
    } catch { /* abgebrochen */ }
  },

  toggleRole({ id }) {
    if (!isHost()) return;
    const p = S.game.players[id];
    S.fb.set(r(gp(`players/${id}/role`)), p.role === 'hunter' ? 'runner' : 'hunter');
  },

  kick({ id }) {
    if (!isHost() || !confirm(`${nameOf(id)} aus dem Spiel entfernen?`)) return;
    S.fb.update(r(gp()), {
      [`players/${id}`]: null, [`pings/${id}`]: null, [`live/${id}`]: null, [`livepos/${id}`]: null, [`penalties/${id}`]: null,
      [`jokers/${id}`]: null, [`effects/${id}`]: null, [`photos/${id}`]: null, [`bearingResp/${id}`]: null,
      [`drinks/${id}`]: null, [`give/${id}`]: null, [`arrivals/${id}`]: null,
    });
  },

  async addBot() {
    if (!isHost()) return;
    const n = players().filter((p) => p.bot).length + 1;
    const id = `bot_${randomId(8)}`;
    await S.fb.set(r(gp(`players/${id}`)), {
      name: `Bot ${n}`, role: 'runner', bot: true, color: freeColor(S.game), joinedAt: S.fb.serverTimestamp(),
      catchCode: await newCatchCode(S.game), caught: false,
    });
  },

  randomRoles() {
    if (!isHost()) return;
    const n = Number($('#l-hunters').value) || 1;
    const ids = players().map((p) => p.id);
    for (let i = ids.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [ids[i], ids[j]] = [ids[j], ids[i]];
    }
    const upd = {};
    ids.forEach((id, i) => { upd[`players/${id}/role`] = i < n ? 'hunter' : 'runner'; });
    S.fb.update(r(gp()), upd);
  },

  myLocZone() {
    if (!S.pos) { toast('Noch kein GPS-Signal.'); return; }
    const radius = S.game.zone?.radius || Number($('#l-radius').value) || 500;
    S.fb.set(r(gp('zone')), { lat: S.pos.lat, lng: S.pos.lng, radius });
    S.map?.fitZone({ ...S.pos, radius });
  },

  async start() {
    if (!isHost() || startProblems().length) return;
    if (partyOn() && !confirm('🍻 Partymodus: Bitte geht statt zu rennen, achtet auf den Verkehr und trinkt zwischendurch Wasser. Los geht’s?')) return;
    const g = S.game, ex = extras();
    // Start-Joker für jeden (echten) Gejagten
    const jokers = {};
    for (const p of runners().filter((x) => !x.bot)) {
      for (let i = 0; i < ex.startJokers; i++) {
        const type = randomRunnerJoker(ex, partyOn());
        if (type) (jokers[p.id] ||= {})[randomId(8)] = { type, at: Date.now() };
      }
    }
    const upd = {
      status: 'running', startAt: S.fb.serverTimestamp(), result: null, pings: null, live: null, livepos: null, penalties: null,
      ...RESET_EXTRAS,
      jokers: Object.keys(jokers).length ? jokers : null,
      prison: S.pos ? { lat: S.pos.lat, lng: S.pos.lng } : { lat: g.zone.lat, lng: g.zone.lng }, // Gefängnis = Startpunkt
    };
    for (const p of players()) {
      upd[`players/${p.id}/caught`] = false;
      upd[`players/${p.id}/caughtAt`] = null;
      upd[`players/${p.id}/caughtBy`] = null;
    }
    await S.fb.update(r(gp()), upd);
  },

  async catch() {
    const code = (prompt('Fang-Code des Gejagten eingeben:') || '').trim();
    if (!code) return;
    const target = runners().find((p) => !p.caught && String(p.catchCode) === code);
    if (!target) { toast('❌ Falscher Code – oder dieser Spieler ist schon gefangen.'); return; }
    const block = catchBlock(target.id, now());
    if (block) { toast(block); return; }
    await S.fb.update(r(gp(`players/${target.id}`)), { caught: true, caughtAt: now(), caughtBy: S.pid });
    vibrate([100, 50, 100, 50, 300]);
    toast(`🎯 ${target.name} gefangen!`);
  },

  focus({ id }) {
    S.focus = id && S.focus !== id ? id : null;
    if (S.focus && S.map) {
      const pts = pingsOf(S.focus).map((x) => ({ lat: x.lat, lng: x.lng }));
      const lv = S.game.livepos?.[S.focus];
      if (lv) pts.push({ lat: lv.lat, lng: lv.lng });
      if (pts.length) S.map.fitPoints(pts);
    }
    if (S.game?.status === 'running') renderGame();
  },

  partyToggle() {
    if (!isHost()) return;
    S.fb.set(r(gp('settings/party/on')), !partyOn());
  },

  partyUnit({ unit }) {
    if (!isHost() || !PARTY_UNITS[unit]) return;
    S.fb.update(r(gp('settings/party')), { unit, limit: PARTY_UNITS[unit].limit });
  },

  partyNum({ key, delta }) {
    if (!isHost()) return;
    const pa = party();
    if (key === 'limit') S.fb.set(r(gp('settings/party/limit')), Math.min(100, Math.max(1, pa.limit + Number(delta))));
    if (key === 'finaleMin') S.fb.set(r(gp('settings/party/finaleMin')), Math.min(60, Math.max(5, pa.finaleMin + Number(delta) * 5)));
  },

  partyRule({ key }) {
    if (!isHost() || !PARTY_RULES[key]) return;
    S.fb.set(r(gp(`settings/party/rules/${key}`)), !party().rules[key]);
  },

  adultToggle() {
    S.fb.set(r(gp(`players/${S.pid}/adult`)), !me()?.adult);
  },

  nonAlcToggle() {
    S.fb.set(r(gp(`players/${S.pid}/nonAlc`)), !me()?.nonAlc);
  },

  pickTarget() {
    if (!isHost()) return;
    S.pickTarget = !S.pickTarget;
    if (S.pickTarget) toast('👆 Tippe auf der Karte auf euren Club / eure Bar.');
    renderLobby();
  },

  async giveTo({ id, to }) {
    const gv = S.game.give?.[S.pid]?.[id];
    if (!gv || !S.game.players?.[to]) return;
    await S.fb.set(r(gp(`give/${S.pid}/${id}`)), null);
    await giveDrink(to, gv.n, `${gv.reason} – von ${nameOf(S.pid)}`, S.pid);
  },

  tdDone() {
    const ch = activeCh();
    if (ch?.type !== 'truthdare') return;
    if (!confirm('Aufgabe wirklich erledigt? (Ehrensache!)')) return;
    completeFor(S.pid, `${ch.id}/${S.pid}`, ch, 1, `🎲 ${nameOf(S.pid)} hat die Pflicht-Aufgabe erledigt und bekommt einen Joker!`);
  },

  async tdSkip() {
    const ch = activeCh();
    if (ch?.type !== 'truthdare') return;
    const res = await chTx(ch.id, (cur) => (cur.skipped?.[S.pid] || cur.done?.[S.pid] ? undefined : { ...cur, skipped: { ...(cur.skipped || {}), [S.pid]: now() } }));
    if (res.committed) giveDrink(S.pid, party().unit === 'shot' ? 1 : 2, 'Pflicht-Aufgabe verweigert').catch(() => {});
  },

  toggleExtra({ group, key }) {
    if (!isHost() || !['ch', 'rj'].includes(group)) return;
    S.fb.set(r(gp(`settings/extras/${group}/${key}`)), !extras()[group][key]);
  },

  hjCount({ key, delta }) {
    if (!isHost() || !HUNTER_JOKERS[key]) return;
    const n = Math.min(5, Math.max(0, (extras().hj[key] || 0) + Number(delta)));
    S.fb.set(r(gp(`settings/extras/hj/${key}`)), n);
  },

  async useJoker({ id }) {
    const m = me(), j = S.game.jokers?.[S.pid]?.[id];
    if (!j || m.caught || S.game.status !== 'running') return;
    const t = now(), c = RUNNER_JOKERS[j.type];
    if (!c) return;
    if (t < times().huntAt) { toast('Joker kannst du erst ab Jagdstart einsetzen.'); return; }
    if (j.type === 'fake') {
      if (!S.pos) { toast('Kein GPS-Signal.'); return; }
      S.pickFake = id;
      S.map?.fitPoints([S.pos, { lat: S.pos.lat + 0.0045, lng: S.pos.lng }, { lat: S.pos.lat - 0.0045, lng: S.pos.lng }]);
      renderGame();
      return;
    }
    if (!confirm(`${c.icon} ${c.name} einsetzen?\n\n${c.desc}`)) return;
    const upd = { [`jokers/${S.pid}/${id}`]: null };
    if (j.type === 'silence') upd[`effects/${S.pid}/silence`] = true;
    if (j.type === 'delay') upd[`effects/${S.pid}/delay`] = true;
    if (j.type === 'warn') upd[`effects/${S.pid}/warnUntil`] = t + X.WARN_MS;
    if (j.type === 'shield') upd[`effects/${S.pid}/shieldUntil`] = t + X.SHIELD_MS;
    await S.fb.update(r(gp()), upd);
    if (j.type === 'water') await S.fb.set(r(gp(`effects/${S.pid}/water`)), true);
    else drinkRule('joker', S.pid, `Joker-Preis: ${c.name}`);
    if (j.type === 'radar') { S.radarUntil = Date.now() + X.RADAR_MS; if (S.game.zone) S.map?.fitZone(S.game.zone); }
    if (j.type === 'shield') announce(`🛡️ ${nameOf(S.pid)} hat ein Schutzschild – 2 Minuten nicht fangbar!`, 'hunter');
    toast(`${c.icon} ${c.name} eingesetzt!`);
    renderGame();
  },

  cancelFake() {
    S.pickFake = null;
    renderGame();
  },

  async useHunterJoker({ key }) {
    const m = me(), t = now(), c = HUNTER_JOKERS[key];
    if (!c || m?.role !== 'hunter' || S.game.status !== 'running' || t < times().huntAt) return;
    if (hunterJokerLeft(key) <= 0) { toast('Von diesem Joker ist keiner mehr übrig.'); return; }
    if (key === 'speedhunt') {
      if (activeSpeed(t)) { toast('Es läuft schon ein Speedhunt.'); return; }
      S.pickSpeed = true;
      renderGame();
      return;
    }
    if (key === 'bearing' && !S.pos) { toast('Kein GPS-Signal – Peilung braucht deinen Standort.'); return; }
    if (!confirm(`${c.icon} ${c.name} einsetzen?\n\n${c.desc}`)) return;
    if (!(await consumeHunterJoker(key))) return;
    drinkRule('joker', S.pid, `Joker-Preis: ${c.name}`);
    if (key === 'instant') {
      await S.fb.set(r(gp('instant')), { id: randomId(6), at: t, by: S.pid });
      announce('📍 Sofort-Ping! Die Jäger sehen gleich eure Position.', 'runner');
      announce(`📍 ${nameOf(S.pid)} hat einen Sofort-Ping ausgelöst`, 'hunter');
    }
    if (key === 'bearing') {
      await S.fb.update(r(gp()), { bearing: { id: randomId(6), by: S.pid, from: { lat: S.pos.lat, lng: S.pos.lng }, until: t + X.BEARING_MS }, bearingResp: null });
      announce(`🧭 ${nameOf(S.pid)} hat eine Peilung gestartet`, 'hunter');
    }
    if (key === 'shrink') {
      const z = S.game.zone, nr = Math.max(50, Math.round(z.radius * X.SHRINK_FACTOR));
      await S.fb.update(r(gp()), { 'zone/radius': nr, zoneOrig: S.game.zoneOrig || z, zoneGraceUntil: t + X.SHRINK_GRACE_MS });
      announce(`🔻 Die Zone schrumpft auf ${fmtDist(nr)} Radius! Gejagte haben 3 Minuten, um hineinzukommen.`);
    }
  },

  async speedTarget({ id }) {
    S.pickSpeed = false;
    if (!id) { renderGame(); return; }
    const t = now();
    if (activeSpeed(t)) { toast('Es läuft schon ein Speedhunt.'); return; }
    if (!(await consumeHunterJoker('speedhunt'))) return;
    drinkRule('joker', S.pid, 'Joker-Preis: Speedhunt');
    await S.fb.set(r(gp('speedhunt')), { id: randomId(6), target: id, by: S.pid, startedAt: t, until: t + X.SPEED_MS });
    announce('⚡ Speedhunt! Einer von euch wird jetzt 3 Minuten lang alle 30 Sekunden geortet.', 'runner');
    announce(`⚡ Speedhunt auf ${nameOf(id)} gestartet`, 'hunter');
  },

  photo() {
    $('#photo-input').click();
  },

  async photoOk({ id }) {
    if (!isHost()) return;
    const ch = activeCh();
    await S.fb.set(r(gp(`photos/${id}`)), null);
    if (ch?.type === 'photo' || ch?.type === 'cheers') {
      const res = await chTx(ch.id, (cur) => (cur.done?.[id] ? undefined : { ...cur, done: { ...(cur.done || {}), [id]: now() } }));
      if (!res.committed) return;
    }
    awardJokers(id, 1);
    announce(`📸 Foto von ${nameOf(id)} akzeptiert – 1 Joker!`);
  },

  async photoNo({ id }) {
    if (!isHost()) return;
    await S.fb.set(r(gp(`photos/${id}`)), null);
    announce(`📸 Foto von ${nameOf(id)} wurde abgelehnt – versuch's nochmal!`, 'runner');
  },

  async penalty({ id }) {
    const m = me(), p = S.game.players?.[id];
    if (!m || !(m.role === 'hunter' || isHost()) || !p || p.caught) return;
    const mins = { ...DEFAULT_SETTINGS, ...(S.game.settings || {}) }.penaltyMin;
    const reason = prompt(`Regelverstoß von ${p.name}\n\n${p.name} ist danach ${mins} Minuten lang LIVE für alle Jäger sichtbar.\n\nWas ist passiert? (optional, z. B. „Fahrrad benutzt“)`, '');
    if (reason === null) return;
    const cur = activePenalty(id, now());
    const until = (cur ? cur.until : now()) + mins * 60000;
    await S.fb.set(r(gp(`penalties/${id}`)), { until, by: S.pid, reason: reason.trim().slice(0, 80) });
    toast(`🔴 ${p.name} ist jetzt ${cur ? 'länger' : `${mins} min`} LIVE sichtbar`);
  },

  async selfCaught() {
    if (!confirm('Wurdest du wirklich gefangen? Das kann nicht rückgängig gemacht werden.')) return;
    await S.fb.update(r(gp(`players/${S.pid}`)), { caught: true, caughtAt: now(), caughtBy: null });
  },

  abort() {
    if (!isHost() || !confirm('Spiel für alle abbrechen?')) return;
    finish('aborted');
  },

  async again() {
    if (!isHost()) return;
    const upd = { status: 'lobby', startAt: null, result: null, pings: null, live: null, livepos: null, penalties: null, ...RESET_EXTRAS };
    if (S.game.zoneOrig) upd.zone = S.game.zoneOrig; // geschrumpfte Zone zurücksetzen
    for (const p of players()) {
      upd[`players/${p.id}/caught`] = false;
      upd[`players/${p.id}/caughtAt`] = null;
      upd[`players/${p.id}/caughtBy`] = null;
    }
    await S.fb.update(r(gp()), upd);
  },

  leave() {
    if (!confirm('Spiel wirklich verlassen?')) return;
    actions.leaveNow();
  },

  async leaveNow() {
    const g = S.game, code = S.code, pid = S.pid;
    leaveLocal();
    if (!g || !code) return;
    const base = `games/${code}`;
    const others = Object.entries(g.players || {}).filter(([id, p]) => id !== pid && !p.bot)
      .sort((a, b) => (a[1].joinedAt || 0) - (b[1].joinedAt || 0));
    if (!others.length) { await S.fb.remove(S.fb.ref(S.db, base)); return; }
    const upd = {
      [`players/${pid}`]: null, [`pings/${pid}`]: null, [`live/${pid}`]: null, [`livepos/${pid}`]: null, [`penalties/${pid}`]: null,
      [`jokers/${pid}`]: null, [`effects/${pid}`]: null, [`photos/${pid}`]: null, [`bearingResp/${pid}`]: null,
      [`drinks/${pid}`]: null, [`give/${pid}`]: null, [`arrivals/${pid}`]: null,
    };
    if (g.hostId === pid) upd.hostId = others[0][0];
    await S.fb.update(S.fb.ref(S.db, base), upd);
  },

  async wake() {
    if (S.wake) {
      S.wantWake = false;
      await S.wake.release().catch(() => {});
      S.wake = null;
    } else {
      try {
        S.wake = await navigator.wakeLock.request('screen');
        S.wantWake = true;
        S.wake.addEventListener('release', () => { S.wake = null; });
      } catch {
        toast('Bildschirm-anlassen wird von diesem Browser nicht unterstützt.');
      }
    }
    if (S.game?.status === 'running') renderGame();
  },

  recenter() {
    if (!S.map) return;
    if (S.game?.zone) S.map.fitZone(S.game.zone);
    else if (S.pos) S.map.setView(S.pos, 16);
  },
};

// ---------- Start ----------
function bindEvents() {
  document.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-act]');
    if (!b || b.disabled) return;
    const fn = actions[b.dataset.act];
    if (!fn) return;
    b.disabled = true;
    try { await fn(b.dataset); } catch (err) { console.error(err); toast(`Fehler: ${err.message}`); } finally { b.disabled = false; }
  });

  const rad = $('#l-radius');
  rad.addEventListener('input', () => {
    $('#l-radius-label').textContent = fmtDist(Number(rad.value));
    if (S.game?.zone) {
      S.previewZone = { ...S.game.zone, radius: Number(rad.value) };
      S.map?.setZone(S.previewZone);
    }
  });
  rad.addEventListener('change', async () => {
    if (S.game?.zone && isHost()) {
      await S.fb.set(r(gp('zone/radius')), Number(rad.value));
      S.map?.fitZone({ ...S.game.zone, radius: Number(rad.value) });
    }
    S.previewZone = null;
  });

  for (const k of Object.keys(DEFAULT_SETTINGS)) {
    const el = $(`#s-${k}`);
    el.addEventListener('change', () => {
      if (!isHost()) return;
      const [lo, hi] = LIMITS[k];
      const v = Math.min(hi, Math.max(lo, Math.round(Number(el.value) || DEFAULT_SETTINGS[k])));
      el.value = String(v);
      S.fb.set(r(gp(`settings/${k}`)), v);
    });
  }

  for (const [k, lo, hi] of [['everyMin', 3, 60], ['startJokers', 0, 5]]) {
    const el = $(`#x-${k}`);
    el.addEventListener('change', () => {
      if (!isHost()) return;
      const v = Math.min(hi, Math.max(lo, Math.round(Number(el.value) || 0)));
      el.value = String(v);
      S.fb.set(r(gp(`settings/extras/${k}`)), v);
    });
  }

  $('#photo-input').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const img = await compressImage(file);
      const ch = activeCh();
      if (!ch || !PHOTO_TYPES.includes(ch.type)) { toast('Die Foto-Challenge ist schon vorbei.'); return; }
      if (ch.type === 'barphoto') {
        await S.fb.push(r(gp('shared')), { pid: S.pid, img, at: now() });
        completeFor(S.pid, `${ch.id}/${S.pid}`, ch, 1, `🍹 ${nameOf(S.pid)} hat ein Bar-Foto geschickt und bekommt einen Joker!`);
        announce(`📸 Neues Bar-Foto von ${nameOf(S.pid)} – schaut es euch an!`, 'hunter');
        toast('🍹 Foto an die Jäger geschickt – dein Joker kommt!');
      } else {
        await S.fb.set(r(gp(`photos/${S.pid}`)), { img, chId: ch.id, at: now() });
        toast('📤 Foto gesendet – der Spielleiter prüft es.');
      }
      renderGame();
    } catch (err) {
      toast(err.message);
    }
  });

  $('#h-code').addEventListener('input', (e) => { e.target.value = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ''); });

  document.addEventListener('visibilitychange', async () => {
    if (document.visibilityState === 'visible' && S.wantWake && !S.wake) {
      try { S.wake = await navigator.wakeLock.request('screen'); } catch { /* egal */ }
    }
  });
}

async function main() {
  S.mapEl = $('#map');
  bindEvents();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});

  const ready = firebaseConfig?.databaseURL && !/DEIN_/.test(JSON.stringify(firebaseConfig));
  if (!ready) { show('setup'); return; }

  try {
    const app = await import(`https://www.gstatic.com/firebasejs/${FB_VERSION}/firebase-app.js`);
    S.fb = await import(`https://www.gstatic.com/firebasejs/${FB_VERSION}/firebase-database.js`);
    S.db = S.fb.getDatabase(app.initializeApp(firebaseConfig));
  } catch (e) {
    console.error(e);
    $('#setup-msg').textContent = `Verbindung zu Firebase fehlgeschlagen: ${e.message}`;
    show('setup');
    return;
  }
  S.fb.onValue(r('.info/serverTimeOffset'), (s) => { S.serverOffset = s.val() || 0; });

  $('#h-name').value = store.get('jz.name') || '';
  const urlCode = new URLSearchParams(location.search).get('code');
  if (urlCode) $('#h-code').value = urlCode.toUpperCase().slice(0, 4);

  const saved = store.get('jz.code');
  if (saved) {
    try {
      const snap = await S.fb.get(S.fb.ref(S.db, `games/${saved}/players/${S.pid}`));
      if (snap.exists()) { subscribe(saved); setInterval(tick, 1000); return; }
    } catch { /* weiter zum Startbildschirm */ }
    store.del('jz.code');
  }
  show('home');
  setInterval(tick, 1000);
}

main();
