// Karten-Adapter: Google Maps (wenn API-Key gesetzt) oder Leaflet/OpenStreetMap als Fallback.
// Beide Varianten bieten dieselben Funktionen, damit der Rest der App sich nicht kümmern muss.

let googlePromise = null;

function loadGoogle(key) {
  if (window.google?.maps?.Map) return Promise.resolve();
  if (!googlePromise) {
    googlePromise = new Promise((resolve, reject) => {
      window.__jzGmapsReady = () => resolve();
      const s = document.createElement('script');
      s.src = `https://maps.googleapis.com/maps/api/js?key=${encodeURIComponent(key)}&v=weekly&callback=__jzGmapsReady`;
      s.async = true;
      s.onerror = () => reject(new Error('Google Maps konnte nicht geladen werden'));
      document.head.appendChild(s);
    });
  }
  return googlePromise;
}

export async function createMap(el, center, zoom, googleKey) {
  if (googleKey) {
    try {
      await loadGoogle(googleKey);
      return new GoogleView(el, center, zoom);
    } catch (e) {
      console.warn(e, '→ verwende OpenStreetMap');
    }
  }
  if (!window.L) throw new Error('Kartenbibliothek konnte nicht geladen werden');
  return new LeafletView(el, center, zoom);
}

const ZONE_COLOR = '#ff453a';
const ll = (p) => ({ lat: Number(p.lat), lng: Number(p.lng) });

class LeafletView {
  constructor(el, center, zoom) {
    this.map = L.map(el, { zoomControl: true, attributionControl: true }).setView([center.lat, center.lng], zoom);
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '© OpenStreetMap',
    }).addTo(this.map);
    this.markers = new Map();
    this.lines = new Map();
    this.zone = null;
  }
  onClick(cb) {
    this.map.on('click', (e) => cb({ lat: e.latlng.lat, lng: e.latlng.lng }));
  }
  setZone(z) {
    if (!z) {
      this.zone?.remove();
      this.zone = null;
      return;
    }
    if (!this.zone) {
      this.zone = L.circle([z.lat, z.lng], {
        radius: z.radius, color: ZONE_COLOR, weight: 2, fillColor: ZONE_COLOR, fillOpacity: 0.07, interactive: false,
      }).addTo(this.map);
    } else {
      this.zone.setLatLng([z.lat, z.lng]);
      this.zone.setRadius(z.radius);
    }
  }
  fitZone(z) {
    this.map.fitBounds(L.latLng(z.lat, z.lng).toBounds(z.radius * 2), { padding: [12, 12] });
  }
  setMarker(id, p, o = {}) {
    const size = o.size || 8;
    const style = {
      radius: size, color: '#fff', weight: 2, fillColor: o.color || '#fff',
      fillOpacity: o.opacity ?? 1, opacity: o.opacity ?? 1,
    };
    let m = this.markers.get(id);
    if (!m) {
      m = L.circleMarker([p.lat, p.lng], { ...style, interactive: !!o.onClick, bubblingMouseEvents: false }).addTo(this.map);
      m.on('click', () => m._jzClick?.());
      this.markers.set(id, m);
    } else {
      m.setLatLng([p.lat, p.lng]);
      m.setStyle(style);
    }
    if (o.label) {
      if (m.getTooltip()) m.setTooltipContent(o.label);
      else m.bindTooltip(o.label, { permanent: true, direction: 'top', offset: [0, -size], className: 'map-label' });
    } else if (m.getTooltip()) {
      m.unbindTooltip();
    }
    m._jzClick = o.onClick || null;
    if (o.z) m.bringToFront();
  }
  setLine(id, pts, o = {}) {
    const ll = pts.map((p) => [p.lat, p.lng]);
    const style = { color: o.color || '#fff', weight: 3, opacity: 0.85, dashArray: '6 6', interactive: false };
    let l = this.lines.get(id);
    if (!l) { l = L.polyline(ll, style).addTo(this.map); this.lines.set(id, l); l.bringToBack(); }
    else { l.setLatLngs(ll); l.setStyle(style); }
  }
  setCircle(id, c, o = {}) {
    const style = {
      radius: c.radius, color: o.color || '#ff9f0a', weight: 2, dashArray: o.dashed ? '6 6' : null,
      fillColor: o.color || '#ff9f0a', fillOpacity: o.fill ?? 0.12, interactive: false,
    };
    let l = this.lines.get(id);
    if (!l) { l = L.circle([c.lat, c.lng], style).addTo(this.map); this.lines.set(id, l); }
    else { l.setLatLng([c.lat, c.lng]); l.setRadius(c.radius); l.setStyle(style); }
  }
  fitPoints(pts) {
    if (pts.length === 1) { this.map.setView([pts[0].lat, pts[0].lng], 17); return; }
    this.map.fitBounds(L.latLngBounds(pts.map((p) => [p.lat, p.lng])).pad(0.25));
  }
  prune(keep) {
    for (const [id, m] of this.markers) {
      if (!keep.has(id)) { m.remove(); this.markers.delete(id); }
    }
    for (const [id, l] of this.lines) {
      if (!keep.has(id)) { l.remove(); this.lines.delete(id); }
    }
  }
  setView(p, zoom) {
    this.map.setView([p.lat, p.lng], zoom || this.map.getZoom());
  }
  invalidate() {
    this.map.invalidateSize();
  }
}

class GoogleView {
  constructor(el, center, zoom) {
    this.map = new google.maps.Map(el, {
      center: ll(center), zoom, disableDefaultUI: true, zoomControl: true, clickableIcons: false, gestureHandling: 'greedy',
    });
    this.markers = new Map();
    this.lines = new Map();
    this.zone = null;
  }
  onClick(cb) {
    this.map.addListener('click', (e) => cb({ lat: e.latLng.lat(), lng: e.latLng.lng() }));
  }
  setZone(z) {
    if (!z) {
      this.zone?.setMap(null);
      this.zone = null;
      return;
    }
    const opts = { center: { lat: z.lat, lng: z.lng }, radius: z.radius };
    if (!this.zone) {
      this.zone = new google.maps.Circle({
        ...opts, map: this.map, strokeColor: ZONE_COLOR, strokeWeight: 2,
        fillColor: ZONE_COLOR, fillOpacity: 0.07, clickable: false,
      });
    } else {
      this.zone.setOptions(opts);
    }
  }
  fitZone(z) {
    const c = new google.maps.Circle({ center: { lat: z.lat, lng: z.lng }, radius: z.radius });
    this.map.fitBounds(c.getBounds(), 12);
  }
  setMarker(id, p, o = {}) {
    const icon = {
      path: google.maps.SymbolPath.CIRCLE, scale: o.size || 8, fillColor: o.color || '#fff',
      fillOpacity: o.opacity ?? 1, strokeColor: '#fff', strokeWeight: 2, strokeOpacity: o.opacity ?? 1,
      labelOrigin: new google.maps.Point(0, -2.8),
    };
    const label = o.label ? { text: o.label, color: '#111', fontSize: '12px', fontWeight: '700' } : null;
    let m = this.markers.get(id);
    if (!m) {
      m = new google.maps.Marker({ map: this.map, position: ll(p), icon, label, clickable: !!o.onClick, zIndex: o.z || 1 });
      m.addListener('click', () => m._jzClick?.());
      this.markers.set(id, m);
    } else {
      m.setPosition(ll(p));
      m.setIcon(icon);
      m.setLabel(label);
      m.setZIndex(o.z || 1);
      m.setClickable(!!o.onClick);
    }
    m._jzClick = o.onClick || null;
  }
  setLine(id, pts, o = {}) {
    const path = pts.map(ll);
    const dash = { path: 'M 0,-1 0,1', strokeOpacity: 0.9, strokeWeight: 3, scale: 3 };
    const opts = { path, strokeColor: o.color || '#fff', strokeOpacity: 0, icons: [{ icon: dash, offset: '0', repeat: '14px' }], clickable: false, zIndex: 0 };
    let l = this.lines.get(id);
    if (!l) { l = new google.maps.Polyline({ ...opts, map: this.map }); this.lines.set(id, l); }
    else l.setOptions(opts);
  }
  setCircle(id, c, o = {}) {
    const opts = {
      center: ll(c), radius: c.radius, strokeColor: o.color || '#ff9f0a', strokeWeight: 2, strokeOpacity: 0.9,
      fillColor: o.color || '#ff9f0a', fillOpacity: o.fill ?? 0.12, clickable: false, zIndex: 0,
    };
    let l = this.lines.get(id);
    if (!l) { l = new google.maps.Circle({ ...opts, map: this.map }); this.lines.set(id, l); }
    else l.setOptions(opts);
  }
  fitPoints(pts) {
    if (pts.length === 1) { this.map.setCenter(ll(pts[0])); this.map.setZoom(17); return; }
    const b = new google.maps.LatLngBounds();
    pts.forEach((p) => b.extend(ll(p)));
    this.map.fitBounds(b, 40);
  }
  prune(keep) {
    for (const [id, m] of this.markers) {
      if (!keep.has(id)) { m.setMap(null); this.markers.delete(id); }
    }
    for (const [id, l] of this.lines) {
      if (!keep.has(id)) { l.setMap(null); this.lines.delete(id); }
    }
  }
  setView(p, zoom) {
    this.map.setCenter(ll(p));
    if (zoom) this.map.setZoom(zoom);
  }
  invalidate() {}
}
