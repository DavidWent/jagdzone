# Jagdzone

Ein Live-Fangspiel fürs Handy, inspiriert von „Manhunt“-Formaten. Es läuft im Browser: Link öffnen und loslegen, ohne App Store.

- **Gehostet auf:** GitHub Pages (kostenlos)
- **Echtzeit-Daten:** Firebase Realtime Database (kostenloser Tarif reicht)
- **Karte:** Google Maps, wenn ein API-Schlüssel eingetragen ist, sonst OpenStreetMap

Die Spielregeln stehen in [RULES.md](RULES.md).

---

## 1. Firebase einrichten (Pflicht, ca. 5 Minuten)

1. Öffne <https://console.firebase.google.com> und klicke auf **Projekt erstellen**. Google Analytics kannst du ausschalten.
2. Im Menü links: **Build → Realtime Database → Datenbank erstellen**.
   - Standort: **Belgien (europe-west1)**
   - Modus: **Im gesperrten Modus starten**
3. Öffne den Tab **Regeln**, ersetze den Inhalt durch den Inhalt von [`database.rules.json`](database.rules.json) und klicke auf **Veröffentlichen**.
4. Gehe zur Projektübersicht (Zahnrad → **Projekteinstellungen**). Klicke unter „Meine Apps“ auf das Web-Symbol **`</>`** und registriere eine App, z. B. mit dem Namen „jagdzone“. Firebase Hosting brauchst du **nicht**.
5. Firebase zeigt dir jetzt ein `firebaseConfig`-Objekt. Übertrage die Werte in [`js/config.js`](js/config.js).
   Achte darauf, dass `databaseURL` dabei ist. Fehlt der Wert, findest du die URL oben auf der Realtime-Database-Seite.

> Der `apiKey` von Firebase ist kein Geheimnis und darf öffentlich im Code stehen.
> Die Datenbankregeln erlauben jedem mit Spiel-Code den Zugriff auf `games/…`. Für Spiele unter Freunden reicht das. Später können wir eine Anmeldung ergänzen.

## 2. Google Maps (optional)

Ohne Schlüssel zeigt die App eine OpenStreetMap-Karte. Für Google Maps:

1. Öffne <https://console.cloud.google.com> und wähle **dasselbe Projekt** wie bei Firebase.
2. Gehe zu **APIs & Dienste → Bibliothek**, suche die **Maps JavaScript API** und aktiviere sie.
3. Gehe zu **APIs & Dienste → Anmeldedaten → Anmeldedaten erstellen → API-Schlüssel**.
4. Schränke den Schlüssel ein:
   - Anwendungseinschränkung: **Websites**, mit `https://DEIN-GITHUB-NAME.github.io/*` (und für lokale Tests `http://localhost:8000/*`)
   - API-Einschränkung: nur **Maps JavaScript API**
5. Trage den Schlüssel in `js/config.js` bei `googleMapsApiKey` ein.

> Google verlangt für die Maps API ein Rechnungskonto mit Zahlungsmittel. Das monatliche Gratis-Kontingent reicht für private Runden normalerweise locker aus. Lege zur Sicherheit ein Budget-Limit fest.

## 3. Auf GitHub veröffentlichen

1. Lege auf <https://github.com/new> ein **öffentliches** Repository an, z. B. `jagdzone`.
2. Lade alle Dateien aus diesem Ordner hoch. Das geht per „Add file → Upload files“ oder mit `git push`.
3. Gehe im Repository zu **Settings → Pages**. Wähle unter „Build and deployment“ als Quelle **Deploy from a branch**, dann Branch `main` und Ordner `/ (root)`, und speichere.
4. Nach ca. 1 Minute ist das Spiel erreichbar unter
   **`https://DEIN-GITHUB-NAME.github.io/jagdzone/`**

Diesen Link schickst du deinen Freunden. Über „Einladen“ in der Lobby kann man außerdem einen Link verschicken, in dem der Spiel-Code schon eingetragen ist.

### Wie eine App auf dem Homescreen

- **iPhone (Safari):** Teilen-Knopf → **Zum Home-Bildschirm**
- **Android (Chrome):** Menü ⋮ → **App installieren** / **Zum Startbildschirm hinzufügen**

## 4. Lokal testen

```bash
cd jagdzone
python3 -m http.server 8000
```

Öffne dann <http://localhost:8000>. Zum Ausprobieren kannst du mehrere Browserfenster nutzen, eines davon im Inkognito-Modus. Jedes Fenster ist dann ein eigener Spieler.
Auf dem Handy funktioniert GPS nur über **https**, also über den GitHub-Pages-Link.

## Wichtig beim Spielen

- **Die App muss geöffnet sein.** Browser senden den Standort nur, solange die Seite offen ist, vor allem auf dem iPhone. Gejagte werden 30 Sekunden vor jedem Ping gewarnt. Mit dem Knopf **„Bildschirm anlassen“** geht das Display nicht aus.
- Ein **Powerbank** einpacken: Dauerhaftes GPS kostet Akku.

## Projektaufbau

| Datei | Inhalt |
|---|---|
| `index.html` | Alle Bildschirme (Start, Lobby, Spiel, Ende) |
| `style.css` | Design |
| `js/app.js` | Spiellogik, Firebase, GPS, Pings |
| `js/map.js` | Karte (Google Maps oder OpenStreetMap) |
| `js/config.js` | Deine Schlüssel |
| `sw.js`, `manifest.webmanifest`, `icon.svg` | Damit es sich wie eine App installieren lässt |
| `database.rules.json` | Regeln für die Firebase-Datenbank |
