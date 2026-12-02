// Straßennetz für die Bots (Testmodus).
// Lädt begehbare Wege aus OpenStreetMap (Overpass API), baut daraus einen Graphen
// und lässt Bots nur entlang dieser Wege laufen – nicht quer über Wiesen.

// Mehrere öffentliche Server – ist einer überlastet, wird der nächste probiert.
const OVERPASS = [
  'https://overpass-api.de/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
];
// Straßen, Gehwege, Fußgängerzonen, Treppen. Bewusst NICHT: path/track/bridleway (Trampelpfade, Feldwege),
// motorway/trunk (Autobahn, Schnellstraße).
const WALKABLE = 'footway|pedestrian|living_street|residential|service|unclassified|tertiary|tertiary_link|secondary|secondary_link|primary|primary_link|steps|cycleway';
const MAX_QUERY_RADIUS = 2000; // Meter – größere Gebiete wären fürs Handy zu viele Daten

function dist(a, b) {
  const R = 6371000, rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad, dLng = (b.lng - a.lng) * rad;
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
}

export async function loadRoadGraph(center, radius) {
  const r = Math.min(Math.round(radius * 1.1) + 50, MAX_QUERY_RADIUS);
  const q = `[out:json][timeout:25];way["highway"~"^(${WALKABLE})$"]["access"!~"^(private|no)$"]["foot"!="no"]["area"!="yes"](around:${r},${center.lat},${center.lng});(._;>;);out skel qt;`;
  let data = null, lastErr = null;
  for (const url of OVERPASS) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        body: `data=${encodeURIComponent(q)}`,
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        signal: AbortSignal.timeout ? AbortSignal.timeout(20000) : undefined,
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      data = await res.json();
      break;
    } catch (e) {
      lastErr = e;
    }
  }
  if (!data) throw lastErr || new Error('Keine Straßendaten');
  const g = buildGraph(data);
  if (g.nodes.size < 2) throw new Error('Keine begehbaren Wege in der Zone gefunden');
  return g;
}

function buildGraph(data) {
  const all = new Map();
  for (const el of data.elements) {
    if (el.type === 'node') all.set(el.id, { id: el.id, lat: el.lat, lng: el.lon, adj: new Set() });
  }
  for (const el of data.elements) {
    if (el.type !== 'way') continue;
    for (let i = 1; i < el.nodes.length; i++) {
      const a = all.get(el.nodes[i - 1]), b = all.get(el.nodes[i]);
      if (a && b && a !== b) { a.adj.add(b.id); b.adj.add(a.id); }
    }
  }
  // Nur das größte zusammenhängende Netz behalten (keine isolierten Wegstücke)
  const seen = new Set();
  let best = [];
  for (const n of all.values()) {
    if (seen.has(n.id) || !n.adj.size) continue;
    const comp = [], stack = [n.id];
    seen.add(n.id);
    while (stack.length) {
      const id = stack.pop();
      comp.push(id);
      for (const nb of all.get(id).adj) if (!seen.has(nb)) { seen.add(nb); stack.push(nb); }
    }
    if (comp.length > best.length) best = comp;
  }
  const nodes = new Map();
  for (const id of best) {
    const n = all.get(id);
    nodes.set(id, { id, lat: n.lat, lng: n.lng, adj: [...n.adj] });
  }
  return new RoadGraph(nodes);
}

class MinHeap {
  constructor() { this.a = []; }
  get size() { return this.a.length; }
  push(id, p) {
    const a = this.a;
    a.push([p, id]);
    let i = a.length - 1;
    while (i > 0) {
      const j = (i - 1) >> 1;
      if (a[j][0] <= a[i][0]) break;
      [a[i], a[j]] = [a[j], a[i]];
      i = j;
    }
  }
  pop() {
    const a = this.a, top = a[0], last = a.pop();
    if (a.length) {
      a[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1, r = l + 1;
        let m = i;
        if (l < a.length && a[l][0] < a[m][0]) m = l;
        if (r < a.length && a[r][0] < a[m][0]) m = r;
        if (m === i) break;
        [a[i], a[m]] = [a[m], a[i]];
        i = m;
      }
    }
    return top[1];
  }
}

export class RoadGraph {
  constructor(nodes) { this.nodes = nodes; }

  nearest(p) {
    let best = null, bd = Infinity;
    for (const n of this.nodes.values()) {
      const d = dist(p, n);
      if (d < bd) { bd = d; best = n; }
    }
    return best;
  }

  // Kürzester Weg (A*) – Liste von Knoten-IDs inkl. Start und Ziel
  path(start, goal) {
    if (start === goal) return [goal];
    const goalN = this.nodes.get(goal);
    const g = new Map([[start, 0]]), came = new Map(), closed = new Set(), heap = new MinHeap();
    heap.push(start, dist(this.nodes.get(start), goalN));
    while (heap.size) {
      const cur = heap.pop();
      if (cur === goal) {
        const p = [cur];
        let c = cur;
        while (came.has(c)) { c = came.get(c); p.push(c); }
        return p.reverse();
      }
      if (closed.has(cur)) continue;
      closed.add(cur);
      const cn = this.nodes.get(cur);
      for (const nb of cn.adj) {
        if (closed.has(nb)) continue;
        const nn = this.nodes.get(nb), ng = g.get(cur) + dist(cn, nn);
        if (ng < (g.get(nb) ?? Infinity)) {
          g.set(nb, ng);
          came.set(nb, cur);
          heap.push(nb, ng + dist(nn, goalN));
        }
      }
    }
    return null;
  }
}

// Bewegt einen Bot entlang des Straßennetzes.
// intent: { type: 'wander' } | { type: 'flee', from: {lat,lng} } | { type: 'goto', pos: {lat,lng}, key }
export class RoadMover {
  constructor(graph, pos) {
    const n = graph.nearest(pos);
    this.g = graph;
    this.lat = n.lat;
    this.lng = n.lng;
    this.from = n.id;   // letzter erreichter Knoten
    this.to = null;     // Knoten, zu dem der Bot gerade läuft (null = steht auf "from")
    this.prev = null;   // Knoten davor (um nicht sofort umzukehren)
    this.route = [];
    this.goalKey = null;
    this.goal = null;
  }

  move(intent, meters, zone) {
    if (intent.type === 'goto') {
      if (this.goalKey !== intent.key) {
        this.goalKey = intent.key;
        this.goal = this.g.nearest(intent.pos).id;
        const p = this.g.path(this.to ?? this.from, this.goal);
        this.route = p ? p.slice(1) : [];
      }
    } else if (this.goalKey !== null) {
      this.goalKey = null;
      this.route = [];
    }
    // Läuft der Bot gerade auf den Jäger zu, dreht er um – aber nicht in eine Sackgasse
    // und höchstens alle 5 Sekunden (sonst pendelt er hin und her).
    if (intent.type === 'flee' && this.to != null && Date.now() - (this.lastReverse || 0) > 5000) {
      const tn = this.g.nodes.get(this.to);
      const behind = this.g.nodes.get(this.from);
      if (dist(tn, intent.from) < dist(this, intent.from) && behind.adj.length > 1) {
        this.reverse();
        this.lastReverse = Date.now();
      }
    }
    const choose = intent.type === 'flee' ? this.fleeChoice(intent.from, zone)
      : intent.type === 'goto' ? () => null
        : this.wanderChoice(zone);
    this.step(meters, choose);
    return intent.type === 'goto' && this.to == null && !this.route.length && this.from === this.goal;
  }

  step(meters, choose) {
    for (let guard = 0; meters > 0 && guard < 100; guard++) {
      if (this.to == null) {
        const next = this.route.length ? this.route.shift() : choose(this.from, this.prev);
        if (next == null || next === this.from) return;
        this.to = next;
      }
      const tn = this.g.nodes.get(this.to);
      const d = dist(this, tn);
      if (d <= meters) {
        this.lat = tn.lat;
        this.lng = tn.lng;
        meters -= d;
        this.prev = this.from;
        this.from = this.to;
        this.to = null;
      } else {
        const f = meters / d;
        this.lat += (tn.lat - this.lat) * f;
        this.lng += (tn.lng - this.lng) * f;
        meters = 0;
      }
    }
  }

  reverse() {
    if (this.to == null) return;
    [this.from, this.to] = [this.to, this.from];
    this.prev = null;
    this.route = [];
  }

  // Ziellos laufen, möglichst in der Zone bleiben, nicht sofort umdrehen
  wanderChoice(zone) {
    return (at, prev) => {
      const adj = this.g.nodes.get(at).adj;
      let opts = adj.filter((id) => id !== prev);
      if (!opts.length) opts = adj;
      const inside = opts.filter((id) => dist(this.g.nodes.get(id), zone) <= zone.radius * 0.95);
      const pool = inside.length ? inside : opts;
      return pool[Math.floor(Math.random() * pool.length)];
    };
  }

  // Weg vom Jäger weg, aber in der Zone bleiben
  fleeChoice(threat, zone) {
    return (at, prev) => {
      let best = null, bs = -Infinity;
      for (const id of this.g.nodes.get(at).adj) {
        const n = this.g.nodes.get(id);
        const s = dist(n, threat)
          - (dist(n, zone) > zone.radius * 0.95 ? 1e6 : 0)
          - (id === prev ? 40 : 0)
          + Math.random() * 15;
        if (s > bs) { bs = s; best = id; }
      }
      return best;
    };
  }
}

// Fallback ohne Straßendaten: läuft frei (wie vorher)
export class FreeMover {
  constructor(pos) {
    this.lat = pos.lat;
    this.lng = pos.lng;
    this.dir = Math.random() * 2 * Math.PI;
  }

  move(intent, meters, zone) {
    if (intent.type === 'goto') {
      this.dir = bearing(this, intent.pos);
      if (dist(this, intent.pos) < 10) return true;
    } else if (intent.type === 'flee') {
      this.dir = bearing(intent.from, this) + (Math.random() - 0.5) * 0.5;
    } else {
      this.dir += (Math.random() - 0.5) * 0.6;
    }
    if (intent.type !== 'goto' && dist(this, zone) > zone.radius * 0.85) {
      this.dir = bearing(this, zone) + (Math.random() - 0.5) * 0.8;
    }
    moveBy(this, meters, this.dir);
    return false;
  }
}

export function moveBy(p, meters, dir) {
  p.lat += (meters * Math.cos(dir)) / 111320;
  p.lng += (meters * Math.sin(dir)) / (111320 * Math.cos(p.lat * Math.PI / 180));
}

export function bearing(a, b) {
  const dLat = b.lat - a.lat, dLng = (b.lng - a.lng) * Math.cos(a.lat * Math.PI / 180);
  return Math.atan2(dLng, dLat);
}
