import { firebaseConfig, googleMapsApiKey } from './config.js';
import { createMap } from './map.js';
import { loadRoadGraph, RoadMover, FreeMover, moveBy, bearing } from './roads.js';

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
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 3500);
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
  bots: {}, lastBotTick: 0, botWrites: {}, focus: null,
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
  if (pen) {
    const left = coarse ? `${Math.ceil((pen.until - t) / 60000)} min` : fmt(pen.until - t);
    return `Regelverstoß${pen.reason ? `: ${esc(pen.reason)}` : ''} · noch ${left}`;
  }
  return 'Regelverstoß';
}
function pingsOf(pid) {
  return Object.entries(S.game?.pings?.[pid] || {})
    .map(([key, p]) => ({ key, ...p }))
    .filter((p) => typeof p.t === 'number')
    .sort((a, b) => b.t - a.t);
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
    return `<li>${dot(p.id)}<span class="name">${g.hostId === p.id ? '👑 ' : ''}${p.bot ? '🤖 ' : ''}${esc(p.name)}${p.id === S.pid ? ' <span class="muted">(Du)</span>' : ''}</span>${roleEl}${kick}</li>`;
  }).join(''));

  $('#l-hostctl').hidden = !host;
  const hasBots = ps.some((p) => p.bot);
  if (host && hasBots && g.zone) ensureRoads();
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

function startProblems() {
  const ps = players(), h = ps.filter((p) => p.role === 'hunter').length, list = [];
  if (ps.length < MIN_PLAYERS) list.push(`Mindestens ${MIN_PLAYERS} Spieler nötig (aktuell ${ps.length})`);
  if (ps.length && h === 0) list.push('Mindestens 1 Jäger festlegen');
  if (ps.length && h === ps.length) list.push('Mindestens 1 Gejagter nötig');
  if (!S.game.zone) list.push('Spielzone auf der Karte festlegen');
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
    parts.push(`<div class="alert live-alert">🔴 <b>Strafe: Die Jäger sehen dich LIVE!</b><br>${liveLabel(null, pen, t)}</div>`);
  }
  if (!S.pos) {
    parts.push(`<div class="alert">📡 Kein GPS-Signal. Bitte erlaube den Standortzugriff – ohne Standort kann das Spiel nicht funktionieren.${S.geoErr ? `<br><span class="small">${esc(S.geoErr)}</span>` : ''}</div>`);
  } else if (g.zone) {
    const d = dist(S.pos, g.zone);
    parts.push(d <= g.zone.radius
      ? `<div class="ok">✅ In der Zone · noch ca. ${fmtDist(Math.floor((g.zone.radius - d) / 10) * 10)} bis zum Rand</div>`
      : `<div class="alert live-alert">🔴 <b>Du bist außerhalb der Zone!</b> ${head ? 'Ab Jagdstart sehen dich die Jäger LIVE' : 'Die Jäger sehen dich LIVE'}, bis du zurück in der Zone bist. (${fmtDist(Math.ceil((d - g.zone.radius) / 10) * 10)} zu weit)</div>`);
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
        const last = pingsOf(p.id)[0];
        status = last ? `📍 ${ago(last.t, t)}` : '<span class="muted">noch kein Ping</span>';
        if (pen) status += ' · <span class="warn">Strafe aktiv, wartet auf GPS</span>';
      }
      const own = S.game.pings?.[p.id] || {};
      if (k >= 0 && !own[`p${k}`] && t - (huntAt + k * iv) > 60000) status += ' · <span class="warn">⚠️ Ping überfällig</span>';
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

// Spielleiter ohne Jäger-Rolle bekommt hier die Strafen-Knöpfe (Jäger haben sie in ihrer Liste).
function hostTools(head, hunter) {
  let html = '';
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
  setHTML($('#e-list'), `<h3>Gejagte</h3><ul class="list">${rs}</ul><h3>Jäger</h3><ul class="list">${hs}</ul>`);
  setHTML($('#e-actions'), `${isHost() ? '<button class="btn primary big" data-act="again">Nochmal spielen (gleiche Gruppe)</button>' : '<p class="muted center">Der Spielleiter kann eine neue Runde starten.</p>'}
    <button class="btn ghost" data-act="leaveNow">Spiel verlassen</button>`);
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
  S.map.prune(keep);
}

function onMapClick(pt) {
  if (S.screen !== 'lobby' || !isHost()) return;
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
  const outside = !!(z && S.pos && dist(S.pos, z) > z.radius);
  const pen = activePenalty(S.pid, t);
  const reason = outside ? 'zone' : (pen ? 'penalty' : null);
  if (!reason) {
    if (S.isLive) { stopRunnerLive(); toast('✅ Live-Ping beendet – du bist wieder unsichtbar.'); }
    return;
  }
  const changed = reason !== S.liveReason;
  if (!S.isLive) {
    vibrate([400, 100, 400, 100, 400]);
    toast(reason === 'zone' ? '🔴 Zone verlassen – die Jäger sehen dich jetzt LIVE!' : '🔴 Regelverstoß – die Jäger sehen dich jetzt LIVE!');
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
    const due = huntAt + k * iv;
    S.fb.set(r(gp(`pings/${S.pid}/${key}`)), {
      lat: S.pos.lat, lng: S.pos.lng, acc: S.pos.acc, t: S.fb.serverTimestamp(), kind: 'regular', k, late: t - due > 60000,
    }).catch(() => S.sent.delete(key));
    vibrate([200, 100, 200]);
    toast('📍 Ping! Dein Standort wurde an die Jäger gesendet.');
  }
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
      toast(`🔴 ${nameOf(id)} ist jetzt LIVE sichtbar (${lv.reason === 'zone' ? 'Zone verlassen' : 'Regelverstoß'})`);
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
  const z = S.game?.zone;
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
      st.move(threat ? { type: 'flee', from: threat } : { type: 'wander' }, BOT_SPEED.runner * (threat ? 1.4 : 1) * dt, z);

      if (t >= huntAt && t < endAt) {
        const k = dueIndex(t), key = `p${k}`, sentKey = `${b.id}/${key}`;
        if (!S.game.pings?.[b.id]?.[key] && !S.sent.has(sentKey)) {
          S.sent.add(sentKey);
          S.fb.set(r(gp(`pings/${b.id}/${key}`)), {
            lat: st.lat, lng: st.lng, acc: 10, t: S.fb.serverTimestamp(), kind: 'regular', k, late: false,
          }).catch(() => S.sent.delete(sentKey));
        }
        // Live-Ping wie bei echten Gejagten: Zone verlassen oder Strafe wegen Regelverstoß
        const outside = dist(st, z) > z.radius;
        const reason = outside ? 'zone' : (activePenalty(b.id, t) ? 'penalty' : null);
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
    const intent = target ? { type: 'goto', pos: target.pos, key: `${target.id}@${target.pos.t}` } : { type: 'wander' };
    const arrived = st.move(intent, BOT_SPEED.hunter * dt, z);
    if (target && arrived) {
      const ap = actualPos(target.id);
      if (ap && dist(ap, st) < FINAL_APPROACH_M) moveBy(st, Math.min(BOT_SPEED.hunter * dt, dist(ap, st)), bearing(st, ap));
      else st.chased = intent.key; // Hinweis abgearbeitet, niemand da → weitersuchen
    }
    throttledBotWrite(`h-${b.id}`, 5000, () => S.fb.set(r(gp(`live/${b.id}`)), {
      lat: st.lat, lng: st.lng, acc: 10, t: S.fb.serverTimestamp(),
    }));

    for (const p of runners()) {
      const ap = actualPos(p.id);
      if (!p.caught && ap && dist(ap, st) < BOT_CATCH_M) {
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
      if (dist(S.pos, S.bots[b.id]) < HUMAN_CATCH_M) {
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
      S.bots = {}; S.botWrites = {}; S.focus = null;
      S.isLive = false; S.liveReason = null;
    }
    if (st === 'running' && S.map && S.game.zone) S.map.fitZone(S.game.zone);
    if (st === 'running' && S.lastStatus === 'lobby') vibrate([300, 100, 300]);
    S.lastStatus = st;
  }
  notifyHunterOfPings();
  render();
}

function subscribe(code) {
  S.code = code;
  store.set('jz.code', code);
  S.unsub?.();
  S.lastStatus = null;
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
    S.fb.update(r(gp()), { [`players/${id}`]: null, [`pings/${id}`]: null, [`live/${id}`]: null, [`livepos/${id}`]: null, [`penalties/${id}`]: null });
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
    const upd = { status: 'running', startAt: S.fb.serverTimestamp(), result: null, pings: null, live: null, livepos: null, penalties: null };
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
    const upd = { status: 'lobby', startAt: null, result: null, pings: null, live: null, livepos: null, penalties: null };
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
    const upd = { [`players/${pid}`]: null, [`pings/${pid}`]: null, [`live/${pid}`]: null, [`livepos/${pid}`]: null, [`penalties/${pid}`]: null };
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
