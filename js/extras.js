// Katalog aller Challenges und Joker + kleine Helfer.
// Der Spielleiter wählt in der Lobby aus, was davon im Spiel vorkommt.

// ---------- Challenges (nur für Gejagte) ----------
export const CHALLENGES = {
  checkpoint: {
    icon: '📍', name: 'Checkpoint', durMin: 10, def: true,
    desc: 'Ein Punkt erscheint in der Zone. Wer ihn zuerst erreicht, bekommt einen zufälligen Joker. Die Jäger sehen ungefähr, wo er liegt.',
  },
  distance: {
    icon: '👟', name: 'Strecke machen', durMin: 8, def: true,
    desc: 'Lauf 500 m in 8 Minuten. Jeder, der es schafft, bekommt einen zufälligen Joker.',
  },
  rescue: {
    icon: '🔓', name: 'Gefangenen befreien', durMin: 10, def: false,
    desc: 'Erreiche das Gefängnis (Startpunkt), ohne gefangen zu werden. Dann ist der zuerst Gefangene wieder frei. Die Jäger sehen das Gefängnis.',
  },
  danger: {
    icon: '☢️', name: 'Gefahrenzone', durMin: 10, def: false,
    desc: 'Halte dich insgesamt 2 Minuten im Kreis um den Standort eines Jägers auf. Belohnung: 2 zufällige Joker.',
  },
  photo: {
    icon: '📸', name: 'Foto-Challenge', durMin: 10, def: false,
    desc: 'Fotografiere etwas Bestimmtes. Der Spielleiter bestätigt das Foto. Belohnung: 1 zufälliger Joker.',
  },
  meet: {
    icon: '🤝', name: 'Treffpunkt', durMin: 10, def: false,
    desc: 'Zwei Gejagte treffen sich gleichzeitig am Treffpunkt. Beide bekommen einen Joker, sind danach aber 1 Minute LIVE sichtbar.',
  },
};

// ---------- Joker für Gejagte (werden mit Challenges verdient, zufällig) ----------
export const RUNNER_JOKERS = {
  silence: { icon: '🤫', name: 'Funkstille', def: true, desc: 'Dein nächster Ping wird nicht gesendet.' },
  fake: { icon: '🎭', name: 'Falscher Ping', def: true, desc: 'Dein nächster Ping zeigt einen Ort, den du auf der Karte wählst (max. 500 m von dir).' },
  delay: { icon: '⏪', name: 'Verzögerung', def: false, desc: 'Dein nächster Ping zeigt, wo du vor 3 Minuten warst.' },
  radar: { icon: '📡', name: 'Radar', def: true, desc: 'Du siehst 20 Sekunden lang, wo alle Jäger sind.' },
  warn: { icon: '🚨', name: 'Frühwarnung', def: false, desc: '10 Minuten lang vibriert dein Handy, wenn ein Jäger näher als 150 m ist.' },
  shield: { icon: '🛡️', name: 'Schutzschild', def: true, desc: '2 Minuten lang kannst du nicht gefangen werden.' },
};

// ---------- Joker für Jäger (feste Anzahl fürs ganze Team) ----------
export const HUNTER_JOKERS = {
  speedhunt: { icon: '⚡', name: 'Speedhunt', def: 2, desc: '3 Minuten lang alle 30 Sekunden der Standort eines gewählten Gejagten. Alle Gejagten werden gewarnt, wissen aber nicht, wen es trifft.' },
  instant: { icon: '📍', name: 'Sofort-Ping', def: 1, desc: 'Sofort ein Ping von allen Gejagten.' },
  bearing: { icon: '🧭', name: 'Peilung', def: 0, desc: '30 Sekunden lang zeigt eine Linie die Richtung zum nächsten Gejagten – ohne Entfernung.' },
  shrink: { icon: '🔻', name: 'Zone schrumpfen', def: 0, desc: 'Die Zone wird 25 % kleiner. Die Gejagten haben 3 Minuten, um hineinzukommen.' },
};

export const PHOTO_TASKS = [
  'ein rotes Auto', 'einen Brunnen', 'ein Graffiti', 'einen Hund', 'eine Kirche oder einen Kirchturm',
  'ein Straßenschild mit dem Wort „Straße“', 'eine Bushaltestelle', 'einen Briefkasten', 'ein Fahrrad mit Korb',
  'eine Statue oder ein Denkmal', 'eine Ampel, die rot zeigt', 'einen Baum mit Blüten oder buntem Laub',
  'eine Hausnummer mit einer 7', 'ein Café oder eine Bäckerei', 'einen Spielplatz',
];

// Feste Werte der Challenges/Joker
export const X = {
  FIRST_CHALLENGE_MIN: 3,       // erste Challenge so viele Minuten nach Jagdstart
  CHECKPOINT_M: 25,             // so nah muss man an Checkpoint/Gefängnis
  CHECKPOINT_HINT_M: 150,       // Radius des ungefähren Bereichs für die Jäger
  DISTANCE_M: 500,
  DANGER_RADIUS_M: 300,
  DANGER_NEED_MS: 2 * 60000,
  MEET_M: 30,
  MEET_LIVE_MS: 60000,
  FAKE_MAX_M: 500,
  DELAY_MS: 3 * 60000,
  RADAR_MS: 20000,
  WARN_MS: 10 * 60000,
  WARN_RADIUS_M: 150,
  SHIELD_MS: 2 * 60000,
  SPEED_MS: 3 * 60000,
  SPEED_EVERY_MS: 30000,
  BEARING_MS: 30000,
  SHRINK_FACTOR: 0.75,
  SHRINK_GRACE_MS: 3 * 60000,
};

export function defaultExtras() {
  const pick = (cat, f) => Object.fromEntries(Object.entries(cat).map(([k, v]) => [k, f(v)]));
  return {
    ch: pick(CHALLENGES, (v) => v.def),
    rj: pick(RUNNER_JOKERS, (v) => v.def),
    hj: pick(HUNTER_JOKERS, (v) => v.def),
    everyMin: 12,
    startJokers: 1,
  };
}

// Gespeicherte Einstellungen mit Standardwerten auffüllen
export function mergeExtras(saved) {
  const d = defaultExtras();
  if (!saved) return d;
  return {
    ch: { ...d.ch, ...(saved.ch || {}) },
    rj: { ...d.rj, ...(saved.rj || {}) },
    hj: { ...d.hj, ...(saved.hj || {}) },
    everyMin: saved.everyMin ?? d.everyMin,
    startJokers: saved.startJokers ?? d.startJokers,
  };
}

export function randomRunnerJoker(ex) {
  const keys = Object.keys(RUNNER_JOKERS).filter((k) => ex.rj[k]);
  return keys.length ? keys[Math.floor(Math.random() * keys.length)] : null;
}

const DIRS = ['Norden', 'Nordosten', 'Osten', 'Südosten', 'Süden', 'Südwesten', 'Westen', 'Nordwesten'];
export function directionName(rad) {
  const deg = ((rad * 180 / Math.PI) % 360 + 360) % 360;
  return DIRS[Math.round(deg / 45) % 8];
}

// Foto verkleinern, damit es klein genug für die Echtzeit-Datenbank ist (~30–60 KB)
export function compressImage(file, maxSide = 520, quality = 0.55) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const f = Math.min(1, maxSide / Math.max(img.width, img.height));
      const c = document.createElement('canvas');
      c.width = Math.round(img.width * f);
      c.height = Math.round(img.height * f);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url);
      resolve(c.toDataURL('image/jpeg', quality));
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Foto konnte nicht gelesen werden')); };
    img.src = url;
  });
}
