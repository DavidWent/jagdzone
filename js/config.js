// ============================================================
//  Jagdzone – Konfiguration
//  Anleitung: siehe README.md
// ============================================================

// 1) Firebase (Pflicht) – Echtzeit-Datenbank, über die sich die Handys austauschen.
//    Diese Werte sind kein Geheimnis und dürfen öffentlich im Code stehen.
export const firebaseConfig = {
  apiKey: "AIzaSyBnIlNeYvF24XFxPZaKYKK-wbCFr0q9VdU",
  authDomain: "jagdzone-eded2.firebaseapp.com",
  databaseURL: "https://jagdzone-eded2-default-rtdb.europe-west1.firebasedatabase.app",
  projectId: "jagdzone-eded2",
  storageBucket: "jagdzone-eded2.firebasestorage.app",
  messagingSenderId: "582697436012",
  appId: "1:582697436012:web:2d0f9e992406a77938e949",
};

// 2) Google Maps (optional) – API-Schlüssel für die "Maps JavaScript API".
//    Leer lassen = kostenlose OpenStreetMap-Karte wird verwendet.
export const googleMapsApiKey = "";
